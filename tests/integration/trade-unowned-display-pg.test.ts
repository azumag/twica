// 使い捨ての PostgreSQL 専用。全 migration を適用した DB で実行する。
// TRADE_TEST_DATABASE_URL に共有 DB を指定しないこと。
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const url = process.env.TRADE_TEST_DATABASE_URL;
const sql = url ? postgres(url, { max: 2, fetch_types: false }) : null;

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

  it("rejects an unknown value", async () => {
    await expect(setDisplay(true, "everything")).rejects.toMatchObject({ code: "23514" });
  });
});
