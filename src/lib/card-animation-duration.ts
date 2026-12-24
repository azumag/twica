// -----------------------------------------------------------------------------
// cards.animation_duration_ms（#1025, 20261221130000_card_animation_duration.sql）の
// 読み書きヘルパー。
//
// animation_duration_ms = GIF アニメーション 1 ループ分の総再生時間（ミリ秒）。
// アップロード時にサーバーが GIF バイナリを一度だけ解析し、カード作成・編集で
// 保存する。overlay はこの値を見て固定表示秒数を max(通常, GIF時間) へ延長する
// （延長のみ・短縮しない。上限は表示側の既存上限 15 秒）。
//
// 列は cards 本体の Drizzle 定義ではなく schema.ts の cardAnimationDuration にある
// （理由は schema.ts のコメント参照）。そのため GET /api/cards 等の無指定 select は
// この列を返さず、ここで別に読み書きする。
//
// デプロイ窓（migration 未適用、issue #788）では列が無く 42703 になる:
//   - 読み取り: 「延長情報なし」（migration 前は実際に全カードが固定秒数表示で、
//     列の NULL 既定とも一致するため近似ではなく正確）。
//   - 書き込み: 保存できないので false を返し、呼び出し側はカード作成・編集自体を
//     失敗させずにスキップする（collectionNameSkippedDeployWindow と同じ扱い）。
// -----------------------------------------------------------------------------

import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { isPgMissingNamedColumnError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { cardAnimationDuration } from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";

/** 保存を許容する値の上限。GIF 1 ループとして異常な長さ（5分超）は保存しない */
export const MAX_ANIMATION_DURATION_MS = 300_000;

export function isMissingAnimationDurationColumnError(error: unknown): boolean {
  return isPgMissingNamedColumnError(error, ["animation_duration_ms"]);
}

/**
 * クライアント・パーサ由来の値を保存可能な整数へ正規化する。
 * 不正値（非数・負数・過大・小数）は null（= 延長情報なし）へ丸める。
 * 上限を超える値は clamp ではなく null にする: 異常に長い GIF の表示時間を
 * キューが占有し続けることを防ぐため、延長そのものを諦める方が安全側。
 */
export function normalizeAnimationDurationMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  if (value <= 0 || value > MAX_ANIMATION_DURATION_MS) return null;
  return value;
}

/**
 * カード1件の animation_duration_ms を更新する。
 * 呼び出し側で所有確認は済んでいるが、カード更新系の他の文と同じく streamer_id も
 * 条件に含め、呼び出しを間違えても他の配信者のカードを書き換えないようにする。
 * デプロイ窓では false を返す（呼び出し側はスキップとして扱う）。
 */
export async function writeCardAnimationDurationMs(
  cardId: string,
  streamerId: string,
  durationMs: number | null,
): Promise<boolean> {
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .update(cardAnimationDuration)
          .set({ animation_duration_ms: durationMs })
          .where(and(
            eq(cardAnimationDuration.id, cardId),
            eq(cardAnimationDuration.streamer_id, streamerId),
          ));
      },
      "writeCardAnimationDurationMs",
    );
    return true;
  } catch (error) {
    if (isMissingAnimationDurationColumnError(error)) return false;
    throw error;
  }
}

/**
 * 複数カードの animation_duration_ms を id → 値の Map で返す。
 * デプロイ窓を含め、読み取りに失敗したときは空 Map を返す（= 全カード延長情報なし）。
 *
 * この値は表示秒数を延ばすためだけの補足情報で、呼び出し側（overlay の publish と
 * 履歴 poll）は既に確定したガチャ結果を配信する経路にある。ここで throw すると、
 * 補足情報の失敗だけで結果の配信そのものが止まるため、固定秒数へ縮退させる。
 * 同じ理由で再試行も1回に絞り、配信を長く待たせない。
 * overlay の publisher など、表示経路がカード id 束を既に持っている箇所で使う。
 */
export async function readCardAnimationDurations(
  cardIds: string[],
): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  if (cardIds.length === 0) return result;
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: cardAnimationDuration.id,
            animation_duration_ms: cardAnimationDuration.animation_duration_ms,
          })
          .from(cardAnimationDuration)
          .where(inArray(cardAnimationDuration.id, cardIds));
      },
      "readCardAnimationDurations",
      { idempotent: true, maxRetries: 1 },
    );
    for (const row of rows) {
      result.set(row.id, row.animation_duration_ms);
    }
    return result;
  } catch (error) {
    // 列の欠落はデプロイ窓の想定内なので記録しない。それ以外は縮退したことを残す。
    if (!isMissingAnimationDurationColumnError(error)) {
      logger.warn("Failed to read card animation durations; using the fixed display time", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return result;
  }
}
