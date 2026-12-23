// 公式交換所の交換履歴の読み取り(サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §4.2 / §5.4。
//
// 表示はすべて交換した時点のスナップショット(rule_snapshot / consumed_items)から
// 組み立てる。ルールやカードがその後変わったり削除されたりしても、履歴は変わらない。
//
// user_cards の id の配列(consumed_user_card_ids / granted_user_card_ids)は読まない。
// 画面に要らないうえ、本番の postgres.js(fetch_types:false)は配列の列を正しく返せない。

import { and, desc, eq, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { cardExchangeTransactions as transactionsTable } from "@/lib/db/schema";
import { viewerUserIdOf } from "@/lib/trade";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

import {
  listEnabledMosaicCardIds,
  maskMosaicCardViews,
} from "./mosaic";
import { asJsonRecord, parseConsumedItems, parseSnapshotCard } from "./snapshot";
import type { CardExchangeHistoryEntry, CardExchangeHistoryPage } from "./viewer-types";

export const CARD_EXCHANGE_HISTORY_PAGE_SIZE = 20;

/**
 * ページ送りのカーソル(keyset)。直前のページの最後の行の (created_at, id)。
 *
 * OFFSET ではなく keyset にするのは、読んでいる間に交換が増えても行が重複・欠落
 * しないため。created_at は DB が書いたマイクロ秒の文字列のまま持ち回る。Date に
 * 変換するとミリ秒へ丸まり、ページの境目の行を取りこぼす。
 */
export type CardExchangeHistoryCursor = { createdAt: string; id: string };

const CURSOR_PATTERN = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.\d{6}Z_(.{36})$/;

export function formatCardExchangeHistoryCursor(cursor: CardExchangeHistoryCursor): string {
  return `${cursor.createdAt}_${cursor.id}`;
}

/** クエリの cursor を解析する。形か日時か UUID が不正なら null(API は 400)。 */
export function parseCardExchangeHistoryCursor(raw: string): CardExchangeHistoryCursor | null {
  const match = CURSOR_PATTERN.exec(raw);
  if (!match) return null;
  const [, seconds, rawId] = match;
  // 13月や2月30日は、そのまま DB へ渡すと 500 になる。往復して同じ値になることで確かめる。
  const parsed = new Date(`${seconds}Z`);
  if (Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(seconds)) return null;
  if (seconds.startsWith("0000")) return null;
  const id = normalizeCanonicalUuid(rawId);
  if (!id) return null;
  return { createdAt: raw.slice(0, raw.indexOf("_")), id };
}

function toEntry(row: {
  id: string;
  createdAt: string;
  sets: number;
  ruleSnapshot: unknown;
  consumedItems: unknown;
}): CardExchangeHistoryEntry {
  const snapshot = asJsonRecord(row.ruleSnapshot);
  const outputCard = parseSnapshotCard(snapshot?.outputCard);
  const consumedItems = parseConsumedItems(row.consumedItems);
  const outputQuantity = snapshot?.outputQuantity;
  if (!outputCard || !consumedItems || typeof outputQuantity !== "number") {
    throw new Error(`card exchange transaction ${row.id} has an invalid snapshot`);
  }
  return {
    id: row.id,
    createdAt: row.createdAt,
    sets: row.sets,
    receivedCount: row.sets * outputQuantity,
    outputCard,
    consumedItems,
  };
}

/** 本人の、この配信者での交換履歴を新しい順に1ページ分返す。 */
export async function listCardExchangeHistory(input: {
  twitchUserId: string;
  streamerId: string;
  cursor: CardExchangeHistoryCursor | null;
}): Promise<CardExchangeHistoryPage> {
  const { twitchUserId, streamerId, cursor } = input;
  const { entries, hasMore } = await withDbRetry(
    async () => {
      const { db } = await getDb();
      const rows = await db
        .select({
          id: transactionsTable.id,
          createdAt: sql<string>`to_char(
            ${transactionsTable.created_at} AT TIME ZONE 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
          )`,
          sets: transactionsTable.sets,
          ruleSnapshot: transactionsTable.rule_snapshot,
          consumedItems: transactionsTable.consumed_items,
        })
        .from(transactionsTable)
        .where(
          and(
            eq(transactionsTable.user_id, viewerUserIdOf(twitchUserId)),
            eq(transactionsTable.streamer_id, streamerId),
            cursor
              ? sql`(${transactionsTable.created_at}, ${transactionsTable.id})
                  < (${cursor.createdAt}::text::timestamptz, ${cursor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(transactionsTable.created_at), desc(transactionsTable.id))
        // 1件多く読んで、次のページがあるかを判定する。
        .limit(CARD_EXCHANGE_HISTORY_PAGE_SIZE + 1);
      const pageEntries = rows.slice(0, CARD_EXCHANGE_HISTORY_PAGE_SIZE).map(toEntry);
      if (pageEntries.length === 0) {
        return { entries: pageEntries, hasMore: rows.length > CARD_EXCHANGE_HISTORY_PAGE_SIZE };
      }

      // 履歴は交換時点のスナップショットから組み立てるため、現在のカード定義の公開設定に
      // 依存しない。ただし有効なルールのモザイク対象集合(受け取りカードの mosaic_output と、
      // カード個別ルールの入力カードの mosaic_input の和集合)に入っているカードについては、
      // 今そのカードを1枚も持っていない視聴者へ元画像 URL を返さない(スナップショットにも
      // 元 URL が保存されているため、ここで差し替える)。受け取りカードが別ルールの入力
      // カードとして対象になっている場合も、同じ集合で隠す。ルールが無効・OFF なら従来どおり。
      // 集合の作り方は交換所応答・交換成功応答・モザイクルートと共通(listEnabledMosaicCardIds)。
      const mosaicCardIds = await listEnabledMosaicCardIds(db, streamerId);
      if (mosaicCardIds.size > 0) {
        const masked = await maskMosaicCardViews({
          db,
          streamerId,
          twitchUserId,
          cards: pageEntries.map((entry) => entry.outputCard),
          mosaicCardIds,
        });
        if (masked.size > 0) {
          for (const entry of pageEntries) {
            const replacement = masked.get(entry.outputCard.id);
            // 差し替えるのは画像だけ。名前・レアリティは各行の交換時点のものを残す。
            if (replacement) {
              entry.outputCard = {
                ...entry.outputCard,
                imageUrl: replacement.imageUrl,
                mosaic: true,
              };
            }
          }
        }
      }
      return { entries: pageEntries, hasMore: rows.length > CARD_EXCHANGE_HISTORY_PAGE_SIZE };
    },
    "card-exchange:history",
    { idempotent: true },
  );

  const last = entries.at(-1);
  return {
    entries,
    nextCursor: hasMore && last
      ? formatCardExchangeHistoryCursor({ createdAt: last.createdAt, id: last.id })
      : null,
  };
}
