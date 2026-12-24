// GET /api/card-exchange/[streamerId]/mosaic/[cardId]?v=<hash>
//
// 公式交換所のモザイク表示用画像。設計: tasks/plans/card-exchange-shop.md D6(変更履歴)。
//
// 配信者が「受け取りカードをモザイク表示」(mosaic_output)または「交換に出すカードを
// モザイク表示」(mosaic_input、カード個別ルール限定)をオンにしたルールの対象カードに
// ついて、そのカードを1枚も持っていない視聴者へ配る極小画像(幅 16px の PNG)を返す。
// 対象カードの集合は有効ルールの受け取り側と入力側の和集合で、履歴・交換所応答・
// 交換成功応答と同じ集合(認可は findMosaicSourceImage → listEnabledMosaicCardIds)。
// 元画像 URL は認可された対象カードでもレスポンスに含めず、元画像へのフォールバックも
// しない(fail-closed)。
//
// モザイク画像は配信者本人のブラウザが生成して R2 に保存する
// (PUT /api/streamer/card-exchange-mosaic/[cardId])。このルートは保存済みの画像を
// 中身まで検証して返すだけで、元画像の取得も変換も一切しない。保存済みの画像が無い・
// 壊れている場合は 404(元画像は絶対に返さない)。
//
// 認証は他の交換所の読み取り API と同じ(ログイン必須)。画像は1画面で複数回呼ばれる
// ため、レート制限は専用の cardExchangeMosaicRead を使う。

import type { NextRequest } from "next/server";

import {
  authorizeCardExchangeRead,
  cardExchangeErrorResponse,
} from "@/lib/card-exchange/api";
import {
  buildCardExchangeMosaicStorageKey,
  findMosaicSourceImage,
  parseCardExchangeMosaicSourceUrl,
  readCardExchangeMosaicPng,
} from "@/lib/card-exchange/mosaic";
import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { logger } from "@/lib/logger.server";
import { readDerivedImage } from "@/lib/r2-client";
import { rateLimits } from "@/lib/rate-limit";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

const NO_STORE = "private, no-store";
const SUCCESS_CACHE_CONTROL = "private, max-age=86400";

/** 失敗応答。本文に元画像も詳細も含めない(404: 対象外/未生成、503: DB 障害)。 */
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
 * 保存済みのモザイクを読む。保存した内容も中身を確かめ直し、読めない・壊れている
 * ときは null を返す(ここで fail-closed に倒し、元画像へはフォールバックしない)。
 */
async function readStoredMosaic(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    const stored = await readDerivedImage(key);
    return stored ? await readCardExchangeMosaicPng(stored) : null;
  } catch (error) {
    logger.warn("Card exchange mosaic cache read failed", { error });
    return null;
  }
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

  // 対象カードは、その配信者の有効なルールのモザイク対象集合(受け取りカードの
  // mosaic_output と、カード個別ルールの入力カードの mosaic_input の和集合)に含まれる
  // カードだけ。ルールの無効化・両方のモザイク OFF・カード削除ですぐ 404 になる
  // (fail-closed)。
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
  // http や認証情報入り URL には保存キーを作らない(保存側でも同じ判定を通す)。
  if (!parseCardExchangeMosaicSourceUrl(source.imageUrl)) return failure(404);

  // 配信者ごとに分けたキーから保存済みの画像を読む。認可の確認より後に読むので、
  // モザイクをオフにしたルールの画像はここから配られない。
  const storageKey = await buildCardExchangeMosaicStorageKey(streamerId, source.imageUrl);
  const stored = await readStoredMosaic(storageKey);
  if (!stored) return failure(404);
  return mosaicResponse(stored);
}
