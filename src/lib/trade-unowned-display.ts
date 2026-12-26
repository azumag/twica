import { and, eq, isNull, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { streamerTradeDisplay } from "@/lib/db/schema";
import { displayFromVisibility } from "@/lib/unowned-card-visibility";
import { parseUnownedDisplay, type UnownedDisplay } from "@/lib/unowned-display";

/**
 * トレード（出品・募集・オークション）で未所持カードをどこまで見せるかの読み書き。
 *
 * 列が NULL の配信者はまだ分けておらず、コレクション公開設定に従う。設定画面には
 * そのとき実際に効いている値を見せる。
 */
export async function getTradeUnownedDisplay(streamerId: string): Promise<UnownedDisplay> {
  const [row] = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select()
        .from(streamerTradeDisplay)
        .where(eq(streamerTradeDisplay.id, streamerId))
        .limit(1);
    },
    "trade-unowned-display:get",
    { idempotent: true },
  );
  if (!row) throw new Error("Streamer row not found");
  return parseUnownedDisplay(row.trade_unowned_display) ?? displayFromVisibility(row);
}

/** 配信者はセッションから解決する。配信者行が無ければ false。 */
export async function saveTradeUnownedDisplay(
  twitchUserId: string,
  display: UnownedDisplay,
): Promise<boolean> {
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .update(streamerTradeDisplay)
        .set({ trade_unowned_display: display })
        .where(eq(streamerTradeDisplay.twitch_user_id, twitchUserId))
        .returning({ id: streamerTradeDisplay.id });
    },
    "trade-unowned-display:save",
    { idempotent: true },
  );
  return rows.length > 0;
}

/**
 * まだ分けていない配信者のトレードの見せ方を、いま効いている値で固定する。
 *
 * コレクション公開設定を書き換える直前に呼ぶ。呼ばないと、コレクションだけを変えた
 * つもりの操作でトレードの見え方も変わる。後続のコレクション側の保存が失敗しても、
 * 固定した値は現在の見え方と同じなので害はない。CASE は displayFromVisibility() と同じ規則。
 */
export async function pinTradeUnownedDisplay(streamerId: string): Promise<void> {
  const t = streamerTradeDisplay;
  await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .update(t)
        .set({
          trade_unowned_display: sql`CASE
            WHEN NOT ${t.show_unowned_cards} THEN 'hidden'
            WHEN ${t.show_unowned_card_name} AND ${t.show_unowned_card_image} THEN 'image'
            WHEN ${t.show_unowned_card_name} THEN 'text'
            WHEN ${t.show_unowned_card_image} THEN 'image_only'
            ELSE 'number'
          END`,
        })
        .where(and(eq(t.id, streamerId), isNull(t.trade_unowned_display)));
    },
    "trade-unowned-display:pin",
    { idempotent: true },
  );
}
