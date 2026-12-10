// 配信者別コレクションの「交換所」ボタンを出すかの判定(サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §6.2 / §6.3 / §9。
//
// viewer.ts とは別のモジュールにしてある。コレクションページはこの1クエリだけが
// 必要で、viewer.ts が使うトレードの拘束判定(src/lib/trade.ts)まで読み込む理由が無い。

import { and, eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { cardExchangeRules as rulesTable } from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";

/**
 * この配信者に有効な交換ルールが1本でもあるか。
 *
 * 入口ボタンの表示だけに使うので、失敗しても例外を投げず false(ボタンを出さない)に
 * する。コレクションページ全体を落とす理由にはならない。migration 前でテーブルが無い
 * 場合(デプロイ窓)は想定内なのでログも出さない。
 */
export async function hasEnabledCardExchangeRules(streamerId: string): Promise<boolean> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ id: rulesTable.id })
          .from(rulesTable)
          .where(and(eq(rulesTable.streamer_id, streamerId), eq(rulesTable.enabled, true)))
          .limit(1);
      },
      "card-exchange:entry",
      { idempotent: true },
    );
    return rows.length > 0;
  } catch (error) {
    if (!isPgMissingTableError(error)) {
      logger.error("hasEnabledCardExchangeRules failed", { error });
    }
    return false;
  }
}
