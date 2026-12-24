// GET/PUT /api/streamer/card-exchange-mosaic/[cardId]
//
// 公式交換所のモザイク画像を、配信者本人のブラウザで作るための管理ルート。
// 設計: tasks/plans/card-exchange-shop.md D6(変更履歴)。
//
// - 認証は配信者向けルートと同じ(session + canUseStreamerFeatures)。streamerId は
//   セッションの twitchUserId から streamers を引いて解決し、body や URL からは受け取らない。
//   カードは自分のもの(streamer_id 一致)だけを対象にし、他人のカードや不明な id は 404。
// - GET: 現在の元画像に対するモザイクが R2 に保存済みなら 204。未保存(または壊れている)
//   なら元画像を同一オリジンで返す。ブラウザの canvas へ描くために元画像を配る必要が
//   あるが、配信者本人にしか返さない。返す元画像には元 route.ts と同じ制限
//   (https のみ・認証情報入り URL 拒否・redirect manual・10秒 timeout・
//   UPLOAD_CONFIG.ALLOWED_TYPES のみ・10MB 上限)をかける。
// - PUT ?v=<元URLのSHA-256先頭16桁>: CSRF 検証必須。body は PNG(64KB で打ち切り、
//   署名・IHDR・幅1〜16・高さ1〜64・64KB以下を検証)。v が現在の元画像と違うときは 409
//   (GET 後にカード画像が差し替わった場合に古い絵を保存しないため)。
// - 保存キーは mosaic/w16/{streamerId}/{元URLのSHA-256}.png。配信者ごとに分けて、
//   同じ外部 URL を使う別配信者のモザイクを上書きしない。
// - 応答はすべて private, no-store と nosniff。GET は元URLハッシュ先頭16桁を
//   X-Mosaic-Version で返し、クライアントはその値を PUT の v に使う。
//
// レート制限は配信者設定の1画面を想定した専用バケット。モザイク ON の対象カード
// (受け取りカードと、カード個別ルールの入力カード)は最大100ルール × 2 = 200枚で、
// 初回作成(GET + PUT)と保存時の確認(GET)を合わせて最大 200×3 回
// (余裕を含めて 800回/分)。

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import {
  CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES,
  CARD_EXCHANGE_MOSAIC_VERSION_LENGTH,
  buildCardExchangeMosaicStorageKeyFromHash,
  cardExchangeMosaicSourceHash,
  parseCardExchangeMosaicSourceUrl,
  readCardExchangeMosaicPng,
} from "@/lib/card-exchange/mosaic";
import { ERROR_MESSAGES, UPLOAD_CONFIG } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { getDb } from "@/lib/db/client";
import { isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import {
  cards as cardsTable,
  streamers as streamersTable,
} from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from "@/lib/rate-limit";
import { readDerivedImage, writeDerivedImage } from "@/lib/r2-client";
import { canUseStreamerFeatures, getSession, type Session } from "@/lib/session";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

const NO_STORE = "private, no-store";
/**
 * 受け付ける元画像の形式(アップロードで許可している4種と同じ)。SVG は変換せずに
 * 返すことになるため、image/* をまとめて受けず allowlist で判定する。
 */
const SOURCE_CONTENT_TYPES: ReadonlySet<string> = new Set(UPLOAD_CONFIG.ALLOWED_TYPES);
/** 元画像の取得を待つ上限。応答しない外部ホストにリクエストを占有させない。 */
const SOURCE_FETCH_TIMEOUT_MS = 10_000;

function noStoreHeaders(extra?: HeadersInit): Headers {
  const headers = new Headers(extra);
  headers.set("Cache-Control", NO_STORE);
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function errorResponse(status: number, message: string): NextResponse {
  return NextResponse.json({ error: message }, { status, headers: noStoreHeaders() });
}

/** 認証・専用レート制限。順序は card-exchange-rules ルートに合わせる。 */
async function authorizeStreamerRequest(
  request: NextRequest,
): Promise<{ ok: true; session: Session } | { ok: false; response: NextResponse }> {
  const session = await getSession();
  const limit = await checkRateLimit(
    rateLimits.cardExchangeMosaicWrite,
    await getRateLimitIdentifier(request, session?.twitchUserId),
  );
  if (!limit.success) {
    return { ok: false, response: errorResponse(429, ERROR_MESSAGES.RATE_LIMIT_EXCEEDED) };
  }
  if (!session || !canUseStreamerFeatures(session)) {
    return { ok: false, response: errorResponse(401, ERROR_MESSAGES.UNAUTHORIZED) };
  }
  return { ok: true, session };
}

type OwnedMosaicCard = {
  streamerId: string;
  imageUrl: string | null;
};

/**
 * セッションの配信者が所有するカードだけを返す。他人のカード・存在しないカードは
 * 区別せず null(呼び出し側で 404)。
 */
async function findOwnedMosaicCard(
  cardId: string,
  twitchUserId: string,
): Promise<OwnedMosaicCard | null> {
  return withDbRetry(
    async () => {
      const { db } = await getDb();
      const [streamer] = await db
        .select({ id: streamersTable.id })
        .from(streamersTable)
        .where(eq(streamersTable.twitch_user_id, twitchUserId))
        .limit(1);
      if (!streamer) return null;
      const [card] = await db
        .select({ imageUrl: cardsTable.image_url })
        .from(cardsTable)
        .where(and(eq(cardsTable.id, cardId), eq(cardsTable.streamer_id, streamer.id)))
        .limit(1);
      if (!card) return null;
      return { streamerId: streamer.id, imageUrl: card.imageUrl };
    },
    "card-exchange:mosaic-card",
    { idempotent: true },
  );
}

/** DB の失敗を応答へ変換する。詳細は返さない。 */
function dbErrorResponse(error: unknown, context: string): NextResponse {
  if (isPgMissingTableError(error)) {
    return NextResponse.json(
      { error: "Card exchange is not available yet", unavailable: true },
      { status: 503, headers: noStoreHeaders() },
    );
  }
  logger.error(context, { error });
  return errorResponse(500, ERROR_MESSAGES.INTERNAL_ERROR);
}

/**
 * 元画像のストリームを上限バイト数まで読む。Content-Length が無い・偽られていても
 * 実バイト数が上限を超えた時点で読み取りを打ち切って null を返す。途中まで Response に
 * 流すとステータスを変えられないため、ここで読み切ってから応答にする(上限10MB)。
 */
async function readBoundedSourceBytes(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ cardId: string }> },
) {
  const auth = await authorizeStreamerRequest(request);
  if (!auth.ok) return auth.response;

  const cardId = normalizeCanonicalUuid((await params).cardId);
  if (!cardId) return errorResponse(400, ERROR_MESSAGES.INVALID_REQUEST);

  let card: OwnedMosaicCard | null;
  try {
    card = await findOwnedMosaicCard(cardId, auth.session.twitchUserId);
  } catch (error) {
    return dbErrorResponse(error, "GET /api/streamer/card-exchange-mosaic failed");
  }
  if (!card) return errorResponse(404, "Not found");
  // 画像が未登録(null・空文字)のカードは、作るものが無いので完了(204)にする。失敗に
  // すると、何度保存しても直らない「作れなかった」の案内が出続ける。
  if (!card.imageUrl) return new Response(null, { status: 204, headers: noStoreHeaders() });
  // 元画像 URL として不正(http・認証情報入り)なら取得もキー生成もしない。
  if (!parseCardExchangeMosaicSourceUrl(card.imageUrl)) {
    return errorResponse(404, "Not found");
  }

  const sourceHash = await cardExchangeMosaicSourceHash(card.imageUrl);
  const version = sourceHash.slice(0, CARD_EXCHANGE_MOSAIC_VERSION_LENGTH);
  const storageKey = buildCardExchangeMosaicStorageKeyFromHash(card.streamerId, sourceHash);

  // 保存済みなら中身まで検証して 204。壊れた保存内容は未保存として扱い、元画像を返す
  // (クライアントが作り直す)。R2 の読み取り失敗も未保存として扱う。
  let stored: Uint8Array<ArrayBuffer> | null = null;
  try {
    const stream = await readDerivedImage(storageKey);
    stored = stream ? await readCardExchangeMosaicPng(stream) : null;
  } catch (error) {
    logger.warn("Card exchange mosaic stored read failed", { error });
  }
  if (stored) {
    return new Response(null, {
      status: 204,
      headers: noStoreHeaders({ "X-Mosaic-Version": version }),
    });
  }

  let upstream: Response;
  try {
    // redirect: "manual" で転送に追従しない。https の URL でも転送先が http や
    // 想定外のホストになりうるため、3xx は失敗として扱う(fail-closed)。
    upstream = await fetch(card.imageUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(SOURCE_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn("Card exchange mosaic source fetch failed", { error });
    return errorResponse(503, "Service unavailable");
  }
  if (!upstream.ok) return errorResponse(404, "Not found");
  const contentType = (upstream.headers.get("content-type") ?? "")
    .split(";")[0]
    ?.trim()
    .toLowerCase() ?? "";
  if (!SOURCE_CONTENT_TYPES.has(contentType)) return errorResponse(404, "Not found");
  const contentLength = upstream.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (
      !Number.isFinite(declared)
      || declared < 0
      || declared > CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES
    ) {
      return errorResponse(404, "Not found");
    }
  }
  if (!upstream.body) return errorResponse(404, "Not found");

  let bytes: Uint8Array<ArrayBuffer> | null;
  try {
    bytes = await readBoundedSourceBytes(upstream.body, CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES);
  } catch (error) {
    logger.warn("Card exchange mosaic source body read failed", { error });
    return errorResponse(503, "Service unavailable");
  }
  if (!bytes) return errorResponse(404, "Not found");

  return new Response(bytes, {
    status: 200,
    headers: noStoreHeaders({
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
      "X-Mosaic-Version": version,
    }),
  });
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ cardId: string }> },
) {
  // 書き込みなので CSRF を最初に検証する(不正なら DB も body も読まない)。
  const csrf = await validateCSRFToken(request);
  if (!csrf.valid) return errorResponse(403, ERROR_MESSAGES.FORBIDDEN);

  const auth = await authorizeStreamerRequest(request);
  if (!auth.ok) return auth.response;

  const cardId = normalizeCanonicalUuid((await params).cardId);
  if (!cardId) return errorResponse(400, ERROR_MESSAGES.INVALID_REQUEST);

  let card: OwnedMosaicCard | null;
  try {
    card = await findOwnedMosaicCard(cardId, auth.session.twitchUserId);
  } catch (error) {
    return dbErrorResponse(error, "PUT /api/streamer/card-exchange-mosaic failed");
  }
  if (!card || !card.imageUrl) return errorResponse(404, "Not found");
  if (!parseCardExchangeMosaicSourceUrl(card.imageUrl)) {
    return errorResponse(404, "Not found");
  }

  const sourceHash = await cardExchangeMosaicSourceHash(card.imageUrl);
  const version = sourceHash.slice(0, CARD_EXCHANGE_MOSAIC_VERSION_LENGTH);
  const requestedVersion = request.nextUrl.searchParams.get("v");
  if (!requestedVersion) return errorResponse(400, ERROR_MESSAGES.INVALID_REQUEST);
  // GET 後にカード画像が差し替わった場合は、古い絵を新しいバージョンとして保存しない。
  if (requestedVersion !== version) return errorResponse(409, "Conflict");

  // body は 64KB を超えた時点で打ち切り、PNG の検証に通ったものだけを保存する。
  let png: Uint8Array<ArrayBuffer> | null;
  try {
    png = await readCardExchangeMosaicPng(request.body);
  } catch {
    png = null;
  }
  if (!png) return errorResponse(400, ERROR_MESSAGES.INVALID_REQUEST);

  const storageKey = buildCardExchangeMosaicStorageKeyFromHash(card.streamerId, sourceHash);
  try {
    await writeDerivedImage(storageKey, png, "image/png");
  } catch (error) {
    logger.error("Card exchange mosaic save failed", { error });
    return errorResponse(503, "Service unavailable");
  }
  return new Response(null, {
    status: 204,
    headers: noStoreHeaders({ "X-Mosaic-Version": version }),
  });
}
