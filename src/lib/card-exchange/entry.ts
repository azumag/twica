// 交換所の入口を出すかの判定(サーバー専用)。配信者別コレクションの「交換所」ボタンと、
// トレードハブ(/trade?tab=exchange)の配信者一覧が使う。
// 設計の正本: tasks/plans/card-exchange-shop.md §6.2 / §6.3 / §9。
//
// viewer.ts とは別のモジュールにしてある。入口のページはこれらの1クエリだけが
// 必要で、viewer.ts が使うトレードの拘束判定(src/lib/trade.ts)まで読み込む理由が無い。

import { and, asc, eq, sql } from "drizzle-orm";

import { collectedStreamerIdsSubquery } from "@/lib/collected-streamers";
import { getDb } from "@/lib/db/client";
import { isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import {
  cardExchangeRules as rulesTable,
  streamers as streamersTable,
} from "@/lib/db/schema";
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

/** トレードハブの「交換所」タブに並べる配信者1件。 */
export type ExchangeShopStreamer = {
  id: string;
  twitchDisplayName: string;
  twitchProfileImageUrl: string | null;
};

/**
 * 閲覧者がカードを持っている配信者のうち、有効な交換ルールが1本以上ある配信者を返す。
 *
 * - 「持っている」の定義はトレードハブと同じ collectedStreamerIdsSubquery を使う。
 *   片方のタブに出るコレクションが、定義の違いでもう片方から消えないようにするため。
 * - ルールの有無は EXISTS で同じ1文に含める。配信者ごとに
 *   hasEnabledCardExchangeRules() を呼ぶと、所持コレクション数だけクエリが増える(N+1)。
 *   JOIN ではなく EXISTS なので、ルールが複数あっても配信者は重複しない。
 * - 並びは listViewerTradeCollections(src/lib/trade-create-flow.ts)と同じ表示名順。
 *   id を第2キーにして、同名でも描画のたびに順番が入れ替わらないようにする。
 * - 読む列は id・表示名・アイコンだけで、デプロイ窓で欠落しうる streamers の列は
 *   含まないため、安全列へのフォールバックは要らない。
 *
 * migration 前でテーブルが無い場合(デプロイ窓)は、交換所がまだ1件も無いのと同じなので
 * 空配列にする。それ以外の失敗は投げる。DB 障害を「交換所はありません」と表示すると、
 * 閲覧者に誤った情報を伝えることになるため。
 */
export async function listViewerExchangeShopStreamers(
  twitchUserId: string,
): Promise<ExchangeShopStreamer[]> {
  try {
    return await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            twitchDisplayName: streamersTable.twitch_display_name,
            twitchProfileImageUrl: streamersTable.twitch_profile_image_url,
          })
          .from(streamersTable)
          .where(
            and(
              sql`${streamersTable.id} IN ${collectedStreamerIdsSubquery(twitchUserId)}`,
              sql`EXISTS (
                SELECT 1 FROM ${rulesTable}
                WHERE ${rulesTable.streamer_id} = ${streamersTable.id}
                  AND ${rulesTable.enabled} = TRUE
              )`,
            ),
          )
          .orderBy(asc(streamersTable.twitch_display_name), asc(streamersTable.id));
      },
      "card-exchange:hub-streamers",
      { idempotent: true },
    );
  } catch (error) {
    if (isPgMissingTableError(error)) return [];
    throw error;
  }
}
