// GET /api/card-exchange/[streamerId]/mosaic/[cardId]?v=<hash>
//
// 公式交換所のモザイク表示用画像。設計: tasks/plans/card-exchange-shop.md D6(変更履歴)。
//
// 配信者が「受け取りカードをモザイク表示」をオンにしたルールの受け取りカードについて、
// そのカードを1枚も持っていない視聴者へ配る極小画像(幅 16px の PNG)を、Cloudflare
// Images binding でサーバー側で生成する。元画像 URL は認可された対象カードでも
// レスポンスに含めず、元画像へのフォールバックもしない(fail-closed)。
//
// 認証は他の交換所の読み取り API と同じ(ログイン必須)。画像は1画面で複数回呼ばれる
// ため、レート制限は専用の cardExchangeMosaicRead を使う。

import type { NextRequest } from "next/server";

import {
  authorizeCardExchangeRead,
  cardExchangeErrorResponse,
} from "@/lib/card-exchange/api";
import {
  CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH,
  CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES,
  buildCardExchangeMosaicStorageKey,
  findMosaicSourceImage,
} from "@/lib/card-exchange/mosaic";
import { UPLOAD_CONFIG } from "@/lib/constants";
import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { logger } from "@/lib/logger.server";
import { readDerivedImage, writeDerivedImage } from "@/lib/r2-client";
import { rateLimits } from "@/lib/rate-limit";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

const NO_STORE = "private, no-store";
const SUCCESS_CACHE_CONTROL = "private, max-age=86400";
/**
 * 受け付ける元画像の形式(アップロードで許可している4種と同じ)。SVG は Cloudflare が
 * 変換せずに返すため、image/* をまとめて受けない。
 */
const SOURCE_CONTENT_TYPES: ReadonlySet<string> = new Set(UPLOAD_CONFIG.ALLOWED_TYPES);
/** 元画像の取得を待つ上限。応答しない外部ホストにリクエストを占有させない。 */
const SOURCE_FETCH_TIMEOUT_MS = 10_000;
/** 幅 16px の PNG として妥当な大きさの上限。これより大きければ縮小されていない。 */
const OUTPUT_MAX_BYTES = 64 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Cloudflare Images binding の、このルートで使う部分だけの最小型。
 * r2-client.ts と同じく @cloudflare/workers-types を tsconfig に要求しない。
 * 現行 API は input(stream) → transform({ width }) → output({ format, anim })、
 * output() は Promise<ImageTransformationResult> を返し、image() が
 * ReadableStream<Uint8Array> を返す(node_modules/@cloudflare/workers-types で確認)。
 */
type ImagesOutputLike = {
  output(options: { format: "image/png"; anim: false }): Promise<{
    image(): ReadableStream<Uint8Array>;
  }>;
};
type ImagesTransformerLike = {
  transform(transform: { width: number }): ImagesOutputLike;
};
type ImagesBindingLike = {
  input(stream: ReadableStream<Uint8Array>): ImagesTransformerLike;
};

/**
 * Workers の env.IMAGES を取得する。r2-client.ts と同じ動的 import で、
 * ローカル(next dev)や binding 未設定の環境では null を返す(呼び出し側で 503)。
 */
async function getImagesBinding(): Promise<ImagesBindingLike | null> {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const ctx = await getCloudflareContext({ async: true });
    const binding = (ctx.env as unknown as Record<string, unknown>).IMAGES as
      | ImagesBindingLike
      | undefined;
    if (!binding || typeof binding.input !== "function") return null;
    return binding;
  } catch {
    // Cloudflare Workers 環境ではない、または binding が無い。
    return null;
  }
}

/** 失敗応答。本文に元画像も詳細も含めない(404: 対象外/取得不可、503: 生成不能)。 */
function failure(status: 404 | 503): Response {
  return new Response(null, {
    status,
    headers: {
      "Cache-Control": NO_STORE,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * 元画像 URL として fetch してよい形かを確かめる。https のみを許可し、
 * 認証情報入り URL(user:pass@...)は拒否する。http へのフォールバックはしない。
 */
function parseSourceUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * 元画像のレスポンスストリームに 10MB の上限を付ける。Content-Length が無い・
 * 偽られていても、実バイト数が上限を超えた時点でストリームをエラーにする。
 * Images binding はこのストリームを直接読み、失敗時は 503 を返す(元画像は返さない)。
 */
function boundSourceStream(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES) {
          controller.error(new Error("source image exceeds size limit"));
          return;
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

/**
 * 変換結果が本当に「幅 16px 以下の PNG」かを中身で確かめてから返す。Cloudflare は
 * SVG や巨大なアニメーションを変換せずそのまま返すことがあり、content-type の申告は
 * 画像を置いた側が決められる。確かめずに返すと元画像が未所持の視聴者に届くため、
 * 署名・IHDR の幅・全体の大きさのどれかが合わなければ null(呼び出し側で 503)。
 */
async function readVerifiedMosaic(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > OUTPUT_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  // PNG は署名 8 バイトの直後が IHDR で、幅は先頭から 16〜19 バイト目(big endian)。
  if (total < 24) return null;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return null;
  const width = new DataView(bytes.buffer).getUint32(16);
  return width >= 1 && width <= CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH ? bytes : null;
}

function mosaicResponse(mosaic: Uint8Array<ArrayBuffer>): Response {
  return new Response(mosaic, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      // ログイン必須の応答なので共有キャッシュには載せない(private)。
      // 同じ閲覧者・同じ元 URL なら1日再利用し、元 URL が変わると v が変わる。
      "Cache-Control": SUCCESS_CACHE_CONTROL,
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * 保存済みのモザイクを読む。保存した内容も中身を確かめ直し、読めない・壊れている
 * ときは null を返して作り直す(保存先の不調でモザイク表示を止めない)。
 */
async function readStoredMosaic(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const stored = await readDerivedImage(key);
    return stored ? await readVerifiedMosaic(stored) : null;
  } catch (error) {
    logger.warn("Card exchange mosaic cache read failed", { error });
    return null;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ streamerId: string; cardId: string }> },
) {
  // 認証とレート制限は他の交換所の読み取りと同じ順序(ログイン → 専用バケット)。
  const auth = await authorizeCardExchangeRead(request, rateLimits.cardExchangeMosaicRead);
  if (!auth.ok) return auth.response;

  const rawParams = await params;
  const streamerId = normalizeCanonicalUuid(rawParams.streamerId);
  const cardId = normalizeCanonicalUuid(rawParams.cardId);
  if (!streamerId || !cardId) return cardExchangeErrorResponse("INVALID_REQUEST");

  // 対象カードは、その配信者の「有効かつ mosaic_output=true」のルールの受け取りカード
  // だけ。ルールの無効化・モザイク OFF・カード削除ですぐ 404 になる(fail-closed)。
  let source: { eligible: boolean; imageUrl: string | null };
  try {
    source = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return findMosaicSourceImage(db, streamerId, cardId);
      },
      "card-exchange:mosaic-source",
      { idempotent: true },
    );
  } catch (error) {
    // デプロイ窓のテーブル未作成を含む DB 失敗。元画像を返さず 503 にする。
    logger.error("Card exchange mosaic source lookup failed", { error });
    return failure(503);
  }
  if (!source.eligible || !source.imageUrl) return failure(404);
  const sourceUrl = parseSourceUrl(source.imageUrl);
  if (!sourceUrl) return failure(404);

  // 生成済みなら元画像の取得も変換もしない。認可の確認より後に読むので、モザイクを
  // オフにしたルールの画像はここから配られない。
  const storageKey = await buildCardExchangeMosaicStorageKey(source.imageUrl);
  const stored = await readStoredMosaic(storageKey);
  if (stored) return mosaicResponse(stored);

  // binding が無い環境では元画像を fetch せず 503(画面は伏せ絵を出す)。
  const binding = await getImagesBinding();
  if (!binding) return failure(503);

  let response: Response;
  try {
    // redirect: "manual" で転送に追従しない。https の URL でも転送先が http や
    // 想定外のホストになりうるため、3xx は失敗として扱う(fail-closed)。
    response = await fetch(sourceUrl.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn("Card exchange mosaic source fetch failed", { error });
    return failure(503);
  }
  if (!response.ok) return failure(404);
  const contentType = (response.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() ?? "";
  if (!SOURCE_CONTENT_TYPES.has(contentType)) return failure(404);
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (
      !Number.isFinite(declared)
      || declared < 0
      || declared > CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES
    ) {
      return failure(404);
    }
  }
  const body = response.body;
  if (!body) return failure(404);

  try {
    const transformed = await binding
      .input(boundSourceStream(body))
      .transform({ width: CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH })
      .output({ format: "image/png", anim: false });
    const mosaic = await readVerifiedMosaic(transformed.image());
    if (!mosaic) {
      logger.warn("Card exchange mosaic output was not a downscaled PNG", { cardId });
      return failure(503);
    }
    // 保存に失敗しても表示はできる(次のリクエストで作り直す)。
    try {
      await writeDerivedImage(storageKey, mosaic, "image/png");
    } catch (error) {
      logger.warn("Card exchange mosaic cache write failed", { error });
    }
    return mosaicResponse(mosaic);
  } catch (error) {
    // 変換失敗(壊れた画像・未対応形式・10MB 超過など)。元画像へフォールバックせず 503。
    logger.warn("Card exchange mosaic transform failed", { error });
    return failure(503);
  }
}
