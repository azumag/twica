// 使い捨ての PostgreSQL 専用。全 migration を適用した DB で実行する。
// TRADE_TEST_DATABASE_URL に共有 DB を指定しないこと。
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { getTradeBoardStreamer, listWantableCards, maskTradeCards } from "@/lib/trade";
import {
  getTradeUnownedDisplay,
  pinTradeUnownedDisplay,
  saveTradeUnownedDisplay,
} from "@/lib/trade-unowned-display";

const app = vi.hoisted(() => ({ db: null as unknown, sql: null as unknown }));
vi.mock("@/lib/db/client", () => ({ getDb: async () => app }));

const url = process.env.TRADE_TEST_DATABASE_URL;
const sql = url ? postgres(url, { max: 2, fetch_types: false }) : null;
app.sql = sql;
app.db = sql ? drizzle(sql) : null;

// 7e1b… はこの suite 専用。
const id = (n: number) => `7e1b0000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const STREAMER = id(1);
const VIEWER = id(2);
const CARD = id(3);
const OWNED = id(4);

async function cleanup() {
  await sql!`DELETE FROM user_cards WHERE user_id = ${VIEWER}::uuid`;
  await sql!`DELETE FROM cards WHERE streamer_id = ${STREAMER}::uuid`;
  await sql!`DELETE FROM streamers WHERE id = ${STREAMER}::uuid`;
  await sql!`DELETE FROM users WHERE id = ${VIEWER}::uuid`;
}

async function setDisplay(showUnowned: boolean, display: string | null) {
  await sql!`
    UPDATE streamers SET show_unowned_cards = ${showUnowned}, trade_unowned_display = ${display}
    WHERE id = ${STREAMER}::uuid`;
}

const visible = async (cardId: string) => {
  const [row] = await sql!`
    SELECT public.trade_request_card_visible(${VIEWER}::uuid, ${cardId}::uuid) AS visible`;
  return row.visible;
};

describe.skipIf(!sql)("trade-only unowned card display on PostgreSQL", () => {
  beforeAll(async () => {
    await cleanup();
    await sql!`
      INSERT INTO streamers (id, twitch_user_id, twitch_username, twitch_display_name)
      VALUES (${STREAMER}::uuid, 'tud-s', 'tud-s', 'TUD')`;
    await sql!`
      INSERT INTO users (id, twitch_user_id, twitch_username, twitch_display_name)
      VALUES (${VIEWER}::uuid, 'tud-v', 'tud-v', 'Viewer')`;
    await sql!`
      INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active, image_url) VALUES
        (${CARD}::uuid, ${STREAMER}::uuid, 'Unowned', 'rare', 0.1, TRUE, 'https://example.com/u.png'),
        (${OWNED}::uuid, ${STREAMER}::uuid, 'Owned', 'rare', 0.1, TRUE, 'https://example.com/o.png')`;
    await sql!`INSERT INTO user_cards (user_id, card_id) VALUES (${VIEWER}::uuid, ${OWNED}::uuid)`;
  });
  beforeEach(() => setDisplay(false, null));
  afterAll(async () => {
    if (!sql) return;
    await cleanup();
    await sql.end();
  });

  it("follows the collection setting while the trade setting is unset", async () => {
    expect(await visible(CARD)).toBe(false);
    await setDisplay(true, null);
    expect(await visible(CARD)).toBe(true);
  });

  it("uses only the trade setting once it is set", async () => {
    await setDisplay(true, "hidden");
    expect(await visible(CARD)).toBe(false);
    for (const display of ["number", "text", "image_only", "image"]) {
      await setDisplay(false, display);
      expect(await visible(CARD), display).toBe(true);
    }
  });

  it("always lets the viewer trade for a card they own", async () => {
    await setDisplay(false, "hidden");
    expect(await visible(OWNED)).toBe(true);
  });

  it("applies the trade setting to the picker, the mask and the board flags", async () => {
    const snapshot = { name: "Unowned", rarity: "rare", imageUrl: "u", collectionNumber: null };
    const cases = [
      ["hidden", false, false],
      ["number", false, false],
      ["text", true, false],
      ["image_only", false, true],
      ["image", true, true],
    ] as const;
    for (const [display, name, image] of cases) {
      // コレクション側は常に反対の設定にして、混ざっていないことを確かめる。
      await sql!`
        UPDATE streamers SET show_unowned_cards = ${display === "hidden"},
          show_unowned_card_name = ${!name}, show_unowned_card_image = ${!image},
          trade_unowned_display = ${display}
        WHERE id = ${STREAMER}::uuid`;
      const picked = (await listWantableCards("tud-v", STREAMER)).find((c) => c.cardId === CARD);
      expect(Boolean(picked), display).toBe(display !== "hidden");
      if (picked) {
        expect([picked.name !== "", picked.imageUrl !== null], display).toEqual([name, image]);
      }
      const [masked] = await maskTradeCards([{ cardId: CARD, snapshot }], VIEWER);
      expect([masked.name !== "", masked.imageUrl !== null], display).toEqual([name, image]);
      expect(await getTradeBoardStreamer(STREAMER)).toMatchObject({
        revealsUnownedCards: display !== "hidden",
        revealsUnownedCardNames: name,
        revealsUnownedCardImages: image,
      });
    }
  });

  it("pins the current look before the collection changes, and never overwrites a choice", async () => {
    const cases = [
      [false, true, true, "hidden"],
      [true, false, false, "number"],
      [true, true, false, "text"],
      [true, false, true, "image_only"],
      [true, true, true, "image"],
    ] as const;
    for (const [show, name, image, expected] of cases) {
      await sql!`
        UPDATE streamers SET show_unowned_cards = ${show}, show_unowned_card_name = ${name},
          show_unowned_card_image = ${image}, trade_unowned_display = NULL
        WHERE id = ${STREAMER}::uuid`;
      expect(await getTradeUnownedDisplay(STREAMER)).toBe(expected);
      await pinTradeUnownedDisplay(STREAMER);
      await sql!`UPDATE streamers SET show_unowned_cards = ${!show} WHERE id = ${STREAMER}::uuid`;
      expect(await getTradeUnownedDisplay(STREAMER)).toBe(expected);
    }
    expect(await saveTradeUnownedDisplay("tud-s", "text")).toBe(true);
    await pinTradeUnownedDisplay(STREAMER);
    expect(await getTradeUnownedDisplay(STREAMER)).toBe("text");
    expect(await saveTradeUnownedDisplay("tud-missing", "text")).toBe(false);
  });

  it("rejects an unknown value", async () => {
    await expect(setDisplay(true, "everything")).rejects.toMatchObject({ code: "23514" });
  });
});
