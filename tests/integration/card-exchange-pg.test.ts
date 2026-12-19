// Real-PostgreSQL contract test for the official card exchange shop.
//
// Drives the RPC execute_card_exchange and the two triggers on
// card_exchange_rules (20261210000000_add_card_exchange_shop.sql) against a
// database with the PlanetScale baseline + every migration applied.
// Design: tasks/plans/card-exchange-shop.md §8. The RPC and triggers are called
// with SQL directly; the last tests drive the data layers against the same
// database: streamer side (src/lib/card-exchange/streamer-rules.ts) and viewer
// side (viewer.ts / exchange.ts / history.ts).
// Scenarios that need two connections interleaving are in
// tests/fixtures/card-exchange-concurrency.sh.
//
// Every test creates its own channel, cards and viewers (twitch ids prefixed
// with "cx-it-"), so the per-channel rule set of one test never affects another.
// Dedicated disposable PostgreSQL only. Without CARD_EXCHANGE_TEST_DATABASE_URL
// the suite is skipped.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { executeCardExchange } from "@/lib/card-exchange/exchange";
import {
  listCardExchangeHistory,
  parseCardExchangeHistoryCursor,
} from "@/lib/card-exchange/history";
import {
  getCardExchangeRuleSettings,
  saveCardExchangeRules,
} from "@/lib/card-exchange/streamer-rules";
import type {
  CardExchangeRequest,
  CardExchangeRuleDraft,
  CardExchangeRuleTerms,
} from "@/lib/card-exchange/validation";
import { getCardExchangeShop } from "@/lib/card-exchange/viewer";
import * as schema from "@/lib/db/schema";

const url = process.env.CARD_EXCHANGE_TEST_DATABASE_URL;
const sql = url ? postgres(url, { max: 4, onnotice: () => {} }) : null;
// The data layer gets its own client with the production setting
// (src/lib/db/client.ts: fetch_types false).
const appSql = url ? postgres(url, { max: 2, onnotice: () => {}, fetch_types: false }) : null;

const appHandle = vi.hoisted(() => ({ current: null as null | { db: unknown; sql: unknown } }));
vi.mock("@/lib/db/client", () => ({
  getDb: async () => {
    if (!appHandle.current) throw new Error("CARD_EXCHANGE_TEST_DATABASE_URL handle not initialised");
    return appHandle.current;
  },
}));
vi.mock("@/lib/db/retry", () => ({
  withDbRetry: async (fn: () => Promise<unknown>) => fn(),
}));
if (appSql) appHandle.current = { db: drizzle(appSql, { schema }), sql: appSql };

const PREFIX = "cx-it-";

async function cleanup() {
  if (!sql) return;
  const like = `${PREFIX}%`;
  const users = sql`SELECT id FROM users WHERE twitch_user_id LIKE ${like}`;
  await sql`DELETE FROM trade_auctions WHERE seller_user_id IN (${users})`;
  await sql`DELETE FROM trade_offers WHERE offerer_user_id IN (${users})`;
  await sql`DELETE FROM user_cards WHERE user_id IN (${users})`;
  await sql`DELETE FROM users WHERE twitch_user_id LIKE ${like}`;
  // cards, rules, exchange history and reward settings cascade from streamers.
  await sql`DELETE FROM streamers WHERE twitch_user_id LIKE ${like}`;
}

async function newChannel() {
  const twitch = `${PREFIX}ch-${randomUUID()}`;
  const [row] = await sql!`
    INSERT INTO streamers (twitch_user_id, twitch_username, twitch_display_name, trade_enabled)
    VALUES (${twitch}, ${twitch}, 'CX channel', true) RETURNING id`;
  return row.id as string;
}

async function newCard(
  streamerId: string,
  options: { rarity?: string; active?: boolean; max?: number | null; name?: string } = {},
) {
  const [row] = await sql!`
    INSERT INTO cards (streamer_id, name, rarity, drop_rate, is_active, max_issuance_count)
    VALUES (
      ${streamerId}, ${options.name ?? "CX card"}, ${options.rarity ?? "common"}, 0.1,
      ${options.active ?? true}, ${options.max ?? null}
    ) RETURNING id`;
  return row.id as string;
}

async function newViewer() {
  const twitch = `${PREFIX}u-${randomUUID()}`;
  const [row] = await sql!`
    INSERT INTO users (twitch_user_id, twitch_username, twitch_display_name)
    VALUES (${twitch}, ${twitch}, 'CX viewer') RETURNING id`;
  return { twitch, id: row.id as string };
}

/** `n` copies of `cardId`, returned oldest first. */
async function giveCopies(userId: string, cardId: string, n: number) {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const [row] = await sql!`
      INSERT INTO user_cards (user_id, card_id, obtained_at)
      VALUES (${userId}, ${cardId}, now() - make_interval(secs => ${10000 - i}))
      RETURNING id`;
    ids.push(row.id as string);
  }
  return ids;
}

async function countCopies(userId: string, cardId: string) {
  const [row] = await sql!`
    SELECT count(*)::int AS n FROM user_cards WHERE user_id = ${userId} AND card_id = ${cardId}`;
  return row.n as number;
}

/** card_owner_stats must equal the real copy count (no row at all for zero). */
async function expectOwnerStats(viewer: { twitch: string }, cardId: string, expected: number) {
  const rows = await sql!`
    SELECT owned_count FROM card_owner_stats
    WHERE card_id = ${cardId} AND user_twitch_id = ${viewer.twitch}`;
  expect(rows.map((row) => row.owned_count)).toEqual(expected === 0 ? [] : [expected]);
}

interface Rule {
  id: string;
  ruleType: "rarity" | "card";
  inputRarity: string | null;
  inputCardId: string | null;
  inputQuantity: number;
  outputCardId: string;
  outputQuantity: number;
}

async function insertRule(
  streamerId: string,
  rule: Omit<Rule, "id"> & { enabled?: boolean },
  db: postgres.Sql = sql!,
): Promise<Rule> {
  const [row] = await db`
    INSERT INTO card_exchange_rules (
      streamer_id, rule_type, input_rarity, input_card_id, input_quantity,
      output_card_id, output_quantity, enabled
    ) VALUES (
      ${streamerId}, ${rule.ruleType}, ${rule.inputRarity}, ${rule.inputCardId},
      ${rule.inputQuantity}, ${rule.outputCardId}, ${rule.outputQuantity}, ${rule.enabled ?? true}
    ) RETURNING id`;
  return { ...rule, id: row.id as string };
}

function rarityRule(
  streamerId: string,
  inputRarity: string,
  inputQuantity: number,
  outputCardId: string,
  outputQuantity: number,
  enabled = true,
) {
  return insertRule(streamerId, {
    ruleType: "rarity", inputRarity, inputCardId: null,
    inputQuantity, outputCardId, outputQuantity, enabled,
  });
}

function cardRule(
  streamerId: string,
  inputCardId: string,
  inputQuantity: number,
  outputCardId: string,
  outputQuantity: number,
  enabled = true,
) {
  return insertRule(streamerId, {
    ruleType: "card", inputRarity: null, inputCardId,
    inputQuantity, outputCardId, outputQuantity, enabled,
  });
}

/** Call the RPC. `rule` is also what the viewer "saw" (the expected_* args). */
async function exchange(
  twitch: string,
  rule: Rule,
  items: Array<[cardId: string, quantity: number]>,
  requestId: string = randomUUID(),
) {
  // Array literals as text: the server casts them to the declared types.
  const cardIds = `{${items.map(([cardId]) => cardId).join(",")}}`;
  const quantities = `{${items.map(([, quantity]) => quantity).join(",")}}`;
  const [row] = await sql!`
    SELECT public.execute_card_exchange(
      ${twitch}::text, ${rule.id}::uuid, ${rule.ruleType}::text, ${rule.inputRarity}::text,
      ${rule.inputCardId}::uuid, ${rule.inputQuantity}::smallint, ${rule.outputCardId}::uuid,
      ${rule.outputQuantity}::smallint, ${cardIds}::uuid[], ${quantities}::smallint[],
      ${requestId}::uuid
    ) AS result`;
  return row.result as Record<string, unknown>;
}

const failure = (error: string) => ({ success: false, error });

async function ruleCount(streamerId: string) {
  const [row] = await sql!`
    SELECT count(*)::int AS n FROM card_exchange_rules WHERE streamer_id = ${streamerId}`;
  return row.n as number;
}

describe.skipIf(!sql)("card exchange shop on actual PostgreSQL", () => {
  beforeAll(async () => {
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await sql?.end();
    await appSql?.end();
  });

  // ---------------------------------------------------------------------------
  // Successful exchanges
  // ---------------------------------------------------------------------------
  it("rarity rule: mixes cards, runs several sets, records history and keeps card_owner_stats", async () => {
    const channel = await newChannel();
    const p = await newCard(channel, { name: "P" });
    const q = await newCard(channel, { name: "Q" });
    const x = await newCard(channel, { rarity: "rare", name: "X" });
    const rule = await rarityRule(channel, "common", 5, x, 2);
    const viewer = await newViewer();
    const pCopies = await giveCopies(viewer.id, p, 7);
    const qCopies = await giveCopies(viewer.id, q, 4);

    const result = await exchange(viewer.twitch, rule, [[p, 6], [q, 4]]);
    expect(result).toMatchObject({
      success: true,
      sets: 2,
      grantedCount: 4,
      idempotentReplay: false,
      outputCard: { id: x, name: "X", rarity: "rare", image_url: null, image_padding_color: null },
      consumedItems: [
        { cardId: p, name: "P", rarity: "common", quantity: 6 },
        { cardId: q, name: "Q", rarity: "common", quantity: 4 },
      ],
    });
    expect(await countCopies(viewer.id, p)).toBe(1);
    expect(await countCopies(viewer.id, q)).toBe(0);
    expect(await countCopies(viewer.id, x)).toBe(4);
    await expectOwnerStats(viewer, p, 1);
    await expectOwnerStats(viewer, q, 0);
    await expectOwnerStats(viewer, x, 4);

    const [history] = await sql!`
      SELECT * FROM card_exchange_transactions WHERE id = ${result.transactionId as string}`;
    expect(history).toMatchObject({
      user_id: viewer.id, streamer_id: channel, rule_id: rule.id, output_card_id: x, sets: 2,
    });
    expect(history.rule_snapshot).toMatchObject({
      ruleType: "rarity", inputRarity: "common", inputQuantity: 5, outputQuantity: 2,
      outputCard: { id: x },
    });
    const [granted] = await sql!`
      SELECT count(*)::int AS n FROM user_cards uc
      JOIN card_exchange_transactions t ON uc.id = ANY (t.granted_user_card_ids)
      WHERE t.id = ${history.id}`;
    expect(granted.n).toBe(4);
    const [consumed] = await sql!`
      SELECT cardinality(consumed_user_card_ids) AS n,
             consumed_user_card_ids @> ${`{${qCopies.join(",")}}`}::uuid[] AS all_q,
             consumed_user_card_ids @> ${`{${pCopies[0]}}`}::uuid[] AS oldest_p
      FROM card_exchange_transactions WHERE id = ${history.id}`;
    expect(consumed).toEqual({ n: 10, all_q: true, oldest_p: false });
    // The exchange never shows up in gacha statistics.
    const [gacha] = await sql!`SELECT count(*)::int AS n FROM gacha_history WHERE streamer_id = ${channel}`;
    expect(gacha.n).toBe(0);
  });

  it("card rule: consumes only the specified card and snapshots it", async () => {
    const channel = await newChannel();
    const a = await newCard(channel, { name: "A" });
    const z = await newCard(channel, { rarity: "epic", name: "Z" });
    const rule = await cardRule(channel, a, 3, z, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 7);

    const result = await exchange(viewer.twitch, rule, [[a, 6]]);
    expect(result).toMatchObject({ success: true, sets: 2, grantedCount: 2 });
    expect(await countCopies(viewer.id, a)).toBe(1);
    expect(await countCopies(viewer.id, z)).toBe(2);
    await expectOwnerStats(viewer, a, 1);
    await expectOwnerStats(viewer, z, 2);
    const [history] = await sql!`
      SELECT rule_snapshot FROM card_exchange_transactions WHERE id = ${result.transactionId as string}`;
    expect(history.rule_snapshot).toMatchObject({ ruleType: "card", inputCard: { id: a, name: "A" } });
  });

  it("two steps: commons → inactive currency card → limited card", async () => {
    const channel = await newChannel();
    const common = await newCard(channel);
    const coin = await newCard(channel, { active: false, name: "Coin" });
    const z = await newCard(channel, { active: false, rarity: "legendary", name: "Z" });
    const toCoin = await rarityRule(channel, "common", 1, coin, 1);
    const toZ = await cardRule(channel, coin, 10, z, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, common, 10);

    await expect(exchange(viewer.twitch, toCoin, [[common, 10]]))
      .resolves.toMatchObject({ success: true, grantedCount: 10 });
    await expect(exchange(viewer.twitch, toZ, [[coin, 10]]))
      .resolves.toMatchObject({ success: true, grantedCount: 1 });
    expect(await countCopies(viewer.id, common)).toBe(0);
    expect(await countCopies(viewer.id, coin)).toBe(0);
    expect(await countCopies(viewer.id, z)).toBe(1);
  });

  it("consumes the newest copies first, so the first obtained copy stays", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const rule = await cardRule(channel, a, 1, x, 1);
    const viewer = await newViewer();
    const [oldest] = await giveCopies(viewer.id, a, 3);

    await expect(exchange(viewer.twitch, rule, [[a, 2]])).resolves.toMatchObject({ success: true });
    const rows = await sql!`SELECT id FROM user_cards WHERE user_id = ${viewer.id} AND card_id = ${a}`;
    expect(rows.map((row) => row.id)).toEqual([oldest]);
  });

  it("accepts exactly 200 in and 200 out", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const rule = await cardRule(channel, a, 1, x, 1);
    const viewer = await newViewer();
    await sql!`
      INSERT INTO user_cards (user_id, card_id)
      SELECT ${viewer.id}::uuid, ${a}::uuid FROM generate_series(1, 200)`;

    await expect(exchange(viewer.twitch, rule, [[a, 200]]))
      .resolves.toMatchObject({ success: true, sets: 200, grantedCount: 200 });
    await expectOwnerStats(viewer, a, 0);
    await expectOwnerStats(viewer, x, 200);
  });

  // ---------------------------------------------------------------------------
  // Owned copies and locks
  // ---------------------------------------------------------------------------
  it("allows the last copy, but not copies locked by a listing or an auction", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const b = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const rule = await rarityRule(channel, "common", 1, x, 1);
    const viewer = await newViewer();
    const [listed, free] = await giveCopies(viewer.id, a, 2);
    const [auctioned] = await giveCopies(viewer.id, b, 1);
    await sql!`
      INSERT INTO trade_offers (
        offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
        wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
      ) VALUES (
        ${viewer.id}, ${listed}, ${a}, ${channel}, ${x}, ${channel},
        '{"name":"a","rarity":"common","imageUrl":null}'::jsonb,
        '{"name":"x","rarity":"rare","imageUrl":null}'::jsonb
      )`;
    const [auction] = await sql!`
      SELECT public.create_trade_auction(${viewer.twitch}, ${auctioned}::uuid, 24, ${randomUUID()}::uuid) AS result`;
    expect(auction.result.success).toBe(true);

    // b's only copy is locked.
    await expect(exchange(viewer.twitch, rule, [[b, 1]])).resolves.toEqual(failure("NOT_ENOUGH_COPIES"));
    // a has two copies, one of them listed.
    await expect(exchange(viewer.twitch, rule, [[a, 2]])).resolves.toEqual(failure("NOT_ENOUGH_COPIES"));
    // One short card fails the whole request: nothing is consumed.
    await expect(exchange(viewer.twitch, rule, [[a, 1], [b, 1]]))
      .resolves.toEqual(failure("NOT_ENOUGH_COPIES"));
    expect(await countCopies(viewer.id, a)).toBe(2);

    // The free copy is the newer one; the listed (older) copy survives.
    await expect(exchange(viewer.twitch, rule, [[a, 1]])).resolves.toMatchObject({ success: true });
    const rows = await sql!`SELECT id FROM user_cards WHERE user_id = ${viewer.id} AND card_id = ${a}`;
    expect(rows.map((row) => row.id)).toEqual([listed]);
    expect(rows.map((row) => row.id)).not.toContain(free);

    // Without any lock the very last copy can be exchanged (no copy is reserved).
    const other = await newViewer();
    await giveCopies(other.id, a, 1);
    await expect(exchange(other.twitch, rule, [[a, 1]])).resolves.toMatchObject({ success: true });
    expect(await countCopies(other.id, a)).toBe(0);
    await expectOwnerStats(other, a, 0);
  });

  // ---------------------------------------------------------------------------
  // (I1) and issuance limits
  // ---------------------------------------------------------------------------
  it("(I1) never accepts any rule's output card as rarity input, but a card rule may consume it", async () => {
    const channel = await newChannel();
    const x = await newCard(channel); // output of the rule under test
    const fromDisabled = await newCard(channel); // output of a disabled rarity rule
    const fromCardRule = await newCard(channel); // output of a card rule
    const source = await newCard(channel, { rarity: "epic" });
    const y = await newCard(channel, { rarity: "rare" });
    const rule = await rarityRule(channel, "common", 1, x, 1);
    await rarityRule(channel, "rare", 1, fromDisabled, 1, false);
    await cardRule(channel, source, 1, fromCardRule, 1);
    const spend = await cardRule(channel, fromDisabled, 1, y, 1);
    const viewer = await newViewer();
    for (const card of [x, fromDisabled, fromCardRule]) await giveCopies(viewer.id, card, 1);

    for (const card of [x, fromDisabled, fromCardRule]) {
      await expect(exchange(viewer.twitch, rule, [[card, 1]])).resolves.toEqual(failure("INVALID_SELECTION"));
      expect(await countCopies(viewer.id, card)).toBe(1);
    }
    await expect(exchange(viewer.twitch, spend, [[fromDisabled, 1]])).resolves.toMatchObject({ success: true });
  });

  it("changing an output card's rarity to the input rarity does not create a loop", async () => {
    const channel = await newChannel();
    const z = await newCard(channel, { rarity: "rare" });
    const rule = await rarityRule(channel, "common", 1, z, 2);
    const viewer = await newViewer();
    await giveCopies(viewer.id, z, 1);
    await sql!`UPDATE cards SET rarity = 'common' WHERE id = ${z}`;

    await expect(exchange(viewer.twitch, rule, [[z, 1]])).resolves.toEqual(failure("INVALID_SELECTION"));
    expect(await countCopies(viewer.id, z)).toBe(1);
  });

  it("rejects selections that do not match the rule's input", async () => {
    const channel = await newChannel();
    const otherChannel = await newChannel();
    const common = await newCard(channel);
    const rare = await newCard(channel, { rarity: "rare" });
    const foreign = await newCard(otherChannel);
    const x = await newCard(channel, { rarity: "epic" });
    const byRarity = await rarityRule(channel, "common", 1, x, 1);
    const byCard = await cardRule(channel, common, 1, x, 1);
    const viewer = await newViewer();
    for (const card of [common, rare, foreign]) await giveCopies(viewer.id, card, 2);

    await expect(exchange(viewer.twitch, byRarity, [[rare, 1]])).resolves.toEqual(failure("INVALID_SELECTION"));
    await expect(exchange(viewer.twitch, byRarity, [[foreign, 1]])).resolves.toEqual(failure("INVALID_SELECTION"));
    await expect(exchange(viewer.twitch, byRarity, [[common, 1], [rare, 1]]))
      .resolves.toEqual(failure("INVALID_SELECTION"));
    await expect(exchange(viewer.twitch, byCard, [[rare, 1]])).resolves.toEqual(failure("INVALID_SELECTION"));
    await expect(exchange(viewer.twitch, byCard, [[common, 1], [rare, 1]]))
      .resolves.toEqual(failure("INVALID_SELECTION"));
    expect(await countCopies(viewer.id, common)).toBe(2);
  });

  it("consumes cards with an issuance limit as input, by rarity and by card", async () => {
    const channel = await newChannel();
    const limited = await newCard(channel, { max: 100 });
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const byRarity = await rarityRule(channel, "common", 1, x, 1);
    const byCard = await cardRule(channel, a, 1, x, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, limited, 1);
    await giveCopies(viewer.id, a, 1);

    // The limit is added after the rule was saved.
    await sql!`UPDATE cards SET max_issuance_count = 1 WHERE id = ${a}`;

    // The shop offers what the RPC accepts.
    const shop = await getCardExchangeShop(channel, viewer.twitch);
    expect(shop.rules).toMatchObject([
      { id: byRarity.id, available: true },
      { id: byCard.id, available: true },
    ]);
    expect(shop.eligibleByRarity.common.map((card) => card.cardId).sort()).toEqual([limited, a].sort());
    expect(shop.eligibleByCard[a]).toEqual({ cardId: a, ownedCount: 1, availableCount: 1 });

    await expect(exchange(viewer.twitch, byRarity, [[limited, 1]])).resolves.toMatchObject({ success: true });
    const result = await exchange(viewer.twitch, byCard, [[a, 1]]);
    expect(result).toMatchObject({ success: true });
    expect(await countCopies(viewer.id, limited)).toBe(0);
    expect(await countCopies(viewer.id, a)).toBe(0);
    expect(await countCopies(viewer.id, x)).toBe(2);
    // The history snapshot still records the input card of a card rule.
    const [row] = await sql!`
      SELECT rule_snapshot -> 'inputCard' ->> 'id' AS input_card_id
      FROM card_exchange_transactions WHERE id = ${result.transactionId as string}`;
    expect(row.input_card_id).toBe(a);
  });

  // ---------------------------------------------------------------------------
  // Rejections that must not write anything
  // ---------------------------------------------------------------------------
  it("RULE_CHANGED when any expected field differs, RULE_DISABLED when switched off", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const other = await newCard(channel, { rarity: "rare" });
    const rule = await rarityRule(channel, "common", 2, x, 3);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 4);

    for (const stale of [
      { inputQuantity: 1 },
      { outputQuantity: 4 },
      { outputCardId: other },
      { inputRarity: "rare" },
      { ruleType: "card" as const, inputRarity: null, inputCardId: a },
    ]) {
      await expect(exchange(viewer.twitch, { ...rule, ...stale }, [[a, 2]]))
        .resolves.toEqual(failure("RULE_CHANGED"));
    }
    // The streamer changes the rate after the viewer loaded the page.
    await sql!`UPDATE card_exchange_rules SET input_quantity = 4 WHERE id = ${rule.id}`;
    await expect(exchange(viewer.twitch, rule, [[a, 2]])).resolves.toEqual(failure("RULE_CHANGED"));

    await sql!`UPDATE card_exchange_rules SET input_quantity = 2, enabled = false WHERE id = ${rule.id}`;
    await expect(exchange(viewer.twitch, rule, [[a, 2]])).resolves.toEqual(failure("RULE_DISABLED"));
    expect(await countCopies(viewer.id, a)).toBe(4);
    expect(await countCopies(viewer.id, x)).toBe(0);
  });

  it("RULE_NOT_FOUND for an unknown rule and after the input or output card is deleted", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const b = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const y = await newCard(channel, { rarity: "rare" });
    const inputGone = await cardRule(channel, a, 1, x, 1);
    const outputGone = await cardRule(channel, b, 1, y, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 1);
    await giveCopies(viewer.id, b, 1);

    await expect(exchange(viewer.twitch, { ...inputGone, id: randomUUID() }, [[a, 1]]))
      .resolves.toEqual(failure("RULE_NOT_FOUND"));
    await sql!`DELETE FROM cards WHERE id = ${a}`;
    await expect(exchange(viewer.twitch, inputGone, [[a, 1]])).resolves.toEqual(failure("RULE_NOT_FOUND"));
    await sql!`DELETE FROM cards WHERE id = ${y}`;
    await expect(exchange(viewer.twitch, outputGone, [[b, 1]])).resolves.toEqual(failure("RULE_NOT_FOUND"));
    expect(await countCopies(viewer.id, b)).toBe(1);
  });

  it("D2: the output card's issuance limit works as stock (all or nothing)", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare", max: 3 });
    const pair = await cardRule(channel, a, 1, x, 2);
    const holder = await newViewer();
    await giveCopies(holder.id, x, 2);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 3);

    await expect(exchange(viewer.twitch, pair, [[a, 1]]))
      .resolves.toEqual({ success: false, error: "OUTPUT_SOLD_OUT", remaining: 1 });
    expect(await countCopies(viewer.id, a)).toBe(3);

    await sql!`UPDATE card_exchange_rules SET output_quantity = 1 WHERE id = ${pair.id}`;
    const single = { ...pair, outputQuantity: 1 };
    await expect(exchange(viewer.twitch, single, [[a, 1]])).resolves.toMatchObject({ success: true });
    await expect(exchange(viewer.twitch, single, [[a, 1]]))
      .resolves.toEqual({ success: false, error: "OUTPUT_SOLD_OUT", remaining: 0 });
    expect(await countCopies(viewer.id, x)).toBe(1);
    expect(await countCopies(viewer.id, a)).toBe(2);
  });

  it("OUTPUT_UNAVAILABLE for a pack completion reward card; the reward card may still be consumed", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const reward = await newCard(channel, { rarity: "legendary", active: false });
    const y = await newCard(channel, { rarity: "rare" });
    const toReward = await cardRule(channel, a, 1, reward, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 1);
    await sql!`
      INSERT INTO pack_completion_rewards (streamer_id, collection_name, reward_card_id)
      VALUES (${channel}, '__default__', ${reward})`;

    await expect(exchange(viewer.twitch, toReward, [[a, 1]])).resolves.toEqual(failure("OUTPUT_UNAVAILABLE"));
    expect(await countCopies(viewer.id, a)).toBe(1);

    // As input it is allowed (E4). Drop the rule that makes it an output first.
    await sql!`DELETE FROM card_exchange_rules WHERE id = ${toReward.id}`;
    const fromReward = await cardRule(channel, reward, 1, y, 1);
    await giveCopies(viewer.id, reward, 1);
    await expect(exchange(viewer.twitch, fromReward, [[reward, 1]])).resolves.toMatchObject({ success: true });
  });

  it("INVALID_QUANTITY and LIMIT_EXCEEDED are returned before any write", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const y = await newCard(channel, { rarity: "rare" });
    const hundredIn = await cardRule(channel, a, 100, x, 1);
    const hundredOut = await cardRule(channel, a, 1, y, 100);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 3);

    await expect(exchange(viewer.twitch, hundredIn, [[a, 3]])).resolves.toEqual(failure("INVALID_QUANTITY"));
    await expect(exchange(viewer.twitch, hundredIn, [[a, 300]])).resolves.toEqual(failure("LIMIT_EXCEEDED"));
    await expect(exchange(viewer.twitch, hundredOut, [[a, 3]])).resolves.toEqual(failure("LIMIT_EXCEEDED"));
    expect(await countCopies(viewer.id, a)).toBe(3);
  });

  it("raises on malformed arguments and unknown viewers", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const rule = await cardRule(channel, a, 1, x, 1);
    const viewer = await newViewer();
    const invalid = { message: "INVALID_ARGUMENTS" };

    await expect(exchange(viewer.twitch, rule, [])).rejects.toMatchObject(invalid);
    await expect(exchange(viewer.twitch, rule, [[a, 0]])).rejects.toMatchObject(invalid);
    await expect(exchange(viewer.twitch, rule, [[a, 1], [a, 1]])).rejects.toMatchObject(invalid);
    await expect(exchange(viewer.twitch, { ...rule, inputRarity: "common" }, [[a, 1]]))
      .rejects.toMatchObject(invalid);
    await expect(exchange(`${PREFIX}nobody`, rule, [[a, 1]]))
      .rejects.toMatchObject({ message: "USER_NOT_FOUND" });
  });

  // ---------------------------------------------------------------------------
  // Idempotency
  // ---------------------------------------------------------------------------
  it("replays the same requestId without consuming twice, even after the rule is gone", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const rule = await cardRule(channel, a, 2, x, 3);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 4);
    const requestId = randomUUID();

    const first = await exchange(viewer.twitch, rule, [[a, 2]], requestId);
    expect(first).toMatchObject({ success: true, idempotentReplay: false });
    await expect(exchange(viewer.twitch, rule, [[a, 2]], requestId))
      .resolves.toEqual({ ...first, idempotentReplay: true });
    await sql!`DELETE FROM card_exchange_rules WHERE id = ${rule.id}`;
    await expect(exchange(viewer.twitch, rule, [[a, 2]], requestId))
      .resolves.toEqual({ ...first, idempotentReplay: true });

    expect(await countCopies(viewer.id, a)).toBe(2);
    expect(await countCopies(viewer.id, x)).toBe(3);
    const history = await sql!`SELECT rule_id FROM card_exchange_transactions WHERE user_id = ${viewer.id}`;
    expect(history).toHaveLength(1);
    expect(history[0].rule_id).toBeNull(); // ON DELETE SET NULL
  });

  // ---------------------------------------------------------------------------
  // Rule constraints and triggers
  // ---------------------------------------------------------------------------
  it("D5/E2: several rules per input, but one per (input, output) pair", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel, { rarity: "rare" });
    const y = await newCard(channel, { rarity: "rare" });
    await rarityRule(channel, "common", 1, x, 1);
    await rarityRule(channel, "common", 5, y, 1);
    await cardRule(channel, a, 1, x, 1);
    await cardRule(channel, a, 5, y, 1);

    await expect(rarityRule(channel, "common", 10, x, 12))
      .rejects.toMatchObject({ code: "23505", constraint_name: "uq_card_exchange_rules_rarity" });
    await expect(cardRule(channel, a, 10, x, 12))
      .rejects.toMatchObject({ code: "23505", constraint_name: "uq_card_exchange_rules_card" });
    expect(await ruleCount(channel)).toBe(4);
  });

  it("rejects cycles among card rules at commit (disabled rules count as edges)", async () => {
    const channel = await newChannel();
    const [a, b, c, d] = [
      await newCard(channel), await newCard(channel), await newCard(channel), await newCard(channel),
    ];
    const cycle = { code: "P0753", message: "EXCHANGE_RULE_CYCLE" };
    await cardRule(channel, a, 1, b, 1, false);
    await expect(cardRule(channel, b, 1, a, 1)).rejects.toMatchObject(cycle); // 2-cycle
    await cardRule(channel, b, 1, c, 1);
    await expect(cardRule(channel, c, 1, a, 1)).rejects.toMatchObject(cycle); // 3-cycle
    await expect(cardRule(channel, c, 1, a, 1, false)).rejects.toMatchObject(cycle);
    // A diamond (two paths to the same card) is not a cycle.
    await cardRule(channel, a, 1, d, 1);
    await cardRule(channel, c, 1, d, 1);
    expect(await ruleCount(channel)).toBe(4);

    // Both halves of a cycle inside one transaction.
    const fresh = await newChannel();
    const [p, q] = [await newCard(fresh), await newCard(fresh)];
    await expect(
      sql!.begin(async (tx) => {
        const db = tx as unknown as postgres.Sql;
        await insertRule(fresh, { ruleType: "card", inputRarity: null, inputCardId: p, inputQuantity: 1, outputCardId: q, outputQuantity: 1 }, db);
        await insertRule(fresh, { ruleType: "card", inputRarity: null, inputCardId: q, inputQuantity: 1, outputCardId: p, outputQuantity: 1 }, db);
      }),
    ).rejects.toMatchObject(cycle);
    expect(await ruleCount(fresh)).toBe(0);
  });

  it("judges the state at commit: deleting the new edge in the same transaction is fine", async () => {
    const channel = await newChannel();
    const [a, x] = [await newCard(channel), await newCard(channel)];
    const existing = await cardRule(channel, x, 1, a, 1);

    // The deferred trigger still fires for the deleted row. Without its
    // "row is gone" early return it would find the path X → A and raise.
    await sql!.begin(async (tx) => {
      const db = tx as unknown as postgres.Sql;
      const added = await insertRule(channel, { ruleType: "card", inputRarity: null, inputCardId: a, inputQuantity: 1, outputCardId: x, outputQuantity: 1 }, db);
      await tx`DELETE FROM card_exchange_rules WHERE id = ${added.id}`;
    });
    const rows = await sql!`SELECT id FROM card_exchange_rules WHERE streamer_id = ${channel}`;
    expect(rows.map((row) => row.id)).toEqual([existing.id]);
  });

  it("judges the state at commit: deleting the old edge in the same transaction is fine", async () => {
    const channel = await newChannel();
    const [a, b] = [await newCard(channel), await newCard(channel)];
    const old = await cardRule(channel, a, 1, b, 1);

    await sql!.begin(async (tx) => {
      const db = tx as unknown as postgres.Sql;
      await insertRule(channel, { ruleType: "card", inputRarity: null, inputCardId: b, inputQuantity: 1, outputCardId: a, outputQuantity: 1 }, db);
      await tx`DELETE FROM card_exchange_rules WHERE id = ${old.id}`;
    });
    const rows = await sql!`SELECT input_card_id FROM card_exchange_rules WHERE streamer_id = ${channel}`;
    expect(rows.map((row) => row.input_card_id)).toEqual([b]);
  });

  it("limits a channel to 100 rules", async () => {
    const channel = await newChannel();
    const x = await newCard(channel, { rarity: "rare" });
    const y = await newCard(channel, { rarity: "rare" });
    const insertMany = (n: number) => sql!`
      INSERT INTO card_exchange_rules (
        streamer_id, rule_type, input_rarity, input_quantity, output_card_id, output_quantity
      )
      SELECT ${channel}::uuid, 'rarity', 'r' || i, 1, ${x}::uuid, 1 FROM generate_series(1, ${n}::int) AS i`;
    const limit = { code: "P0752", message: "EXCHANGE_RULE_LIMIT" };

    await expect(insertMany(101)).rejects.toMatchObject(limit);
    expect(await ruleCount(channel)).toBe(0);
    await insertMany(100);
    await expect(rarityRule(channel, "common", 1, y, 1)).rejects.toMatchObject(limit);
    // Card rules share the same budget.
    const a = await newCard(channel);
    await expect(cardRule(channel, a, 1, y, 1)).rejects.toMatchObject(limit);
    expect(await ruleCount(channel)).toBe(100);
  });

  it("rejects self loops, mismatched shapes and other channels' cards", async () => {
    const channel = await newChannel();
    const otherChannel = await newChannel();
    const a = await newCard(channel);
    const x = await newCard(channel);
    const foreign = await newCard(otherChannel);
    const foreignCard = { code: "P0751", message: "EXCHANGE_RULE_FOREIGN_CARD" };

    await expect(cardRule(channel, a, 1, a, 1))
      .rejects.toMatchObject({ code: "23514", constraint_name: "card_exchange_rules_no_self_loop" });
    await expect(
      insertRule(channel, { ruleType: "rarity", inputRarity: "common", inputCardId: a, inputQuantity: 1, outputCardId: x, outputQuantity: 1 }),
    ).rejects.toMatchObject({ code: "23514", constraint_name: "card_exchange_rules_input_shape" });
    await expect(rarityRule(channel, "common", 101, x, 1)).rejects.toMatchObject({ code: "23514" });
    await expect(rarityRule(channel, "common", 1, x, 0)).rejects.toMatchObject({ code: "23514" });
    await expect(rarityRule(channel, "common", 1, foreign, 1)).rejects.toMatchObject(foreignCard);
    await expect(cardRule(channel, foreign, 1, x, 1)).rejects.toMatchObject(foreignCard);
    expect(await ruleCount(channel)).toBe(0);
  });

  it("only lets quantities and enabled change on an existing rule", async () => {
    const channel = await newChannel();
    const otherChannel = await newChannel();
    const [a, b, x, y] = [
      await newCard(channel), await newCard(channel), await newCard(channel), await newCard(channel),
    ];
    const byCard = await cardRule(channel, a, 1, x, 1);
    const byRarity = await rarityRule(channel, "common", 1, x, 1);
    const immutable = { code: "P0750", message: "EXCHANGE_RULE_IMMUTABLE" };

    await expect(sql!`UPDATE card_exchange_rules SET input_card_id = ${b} WHERE id = ${byCard.id}`)
      .rejects.toMatchObject(immutable);
    await expect(sql!`UPDATE card_exchange_rules SET output_card_id = ${y} WHERE id = ${byCard.id}`)
      .rejects.toMatchObject(immutable);
    await expect(sql!`UPDATE card_exchange_rules SET input_rarity = 'rare' WHERE id = ${byRarity.id}`)
      .rejects.toMatchObject(immutable);
    await expect(sql!`
      UPDATE card_exchange_rules SET rule_type = 'card', input_rarity = NULL, input_card_id = ${b}
      WHERE id = ${byRarity.id}`).rejects.toMatchObject(immutable);
    await expect(sql!`UPDATE card_exchange_rules SET streamer_id = ${otherChannel} WHERE id = ${byRarity.id}`)
      .rejects.toMatchObject(immutable);

    await sql!`
      UPDATE card_exchange_rules SET input_quantity = 7, output_quantity = 8, enabled = false
      WHERE id = ${byCard.id}`;
  });

  // ---------------------------------------------------------------------------
  // Privileges and the Drizzle definition
  // ---------------------------------------------------------------------------
  it("is reachable by service_role only", async () => {
    const signature =
      "public.execute_card_exchange(text,uuid,text,text,uuid,smallint,uuid,smallint,uuid[],smallint[],uuid)";
    for (const [role, allowed] of [["anon", false], ["authenticated", false], ["service_role", true]] as const) {
      const [row] = await sql!`
        SELECT has_function_privilege(${role}::name, ${signature}::text, 'EXECUTE') AS rpc,
               has_table_privilege(${role}::name, 'public.card_exchange_rules', 'SELECT') AS rules,
               has_table_privilege(${role}::name, 'public.card_exchange_transactions', 'SELECT') AS history`;
      expect(row).toEqual({ rpc: allowed, rules: allowed, history: allowed });
    }
  });

  it("src/lib/db/schema.ts matches the migrated tables", async () => {
    // scripts/verify-db-schema.js is not a CI gate, so run its comparison here.
    const { parseSchemaFile, diffSchemas } = createRequire(import.meta.url)(
      "../../scripts/verify-db-schema.js",
    );
    const names = ["card_exchange_rules", "card_exchange_transactions"];
    const parsed = parseSchemaFile(readFileSync(join(process.cwd(), "src/lib/db/schema.ts"), "utf8"));
    const rows = await sql!`
      SELECT table_name, column_name, data_type, is_nullable, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ${sql!(names)}`;
    const actual = new Map<string, Map<string, unknown>>(names.map((name) => [name, new Map()]));
    for (const row of rows) {
      actual.get(row.table_name)!.set(row.column_name, {
        dataType: row.data_type, udtName: row.udt_name, notNull: row.is_nullable === "NO",
      });
    }
    expect(diffSchemas(new Map(names.map((name) => [name, parsed.get(name)])), actual)).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // Streamer-side data layer (settings page and PUT /api/streamer/card-exchange-rules)
  // ---------------------------------------------------------------------------
  const rarityDraft = (
    outputCardId: string,
    overrides: Partial<{ id: string | null; inputQuantity: number }> = {},
  ): CardExchangeRuleDraft => ({
    id: null, ruleType: "rarity", inputRarity: "common", inputCardId: null,
    inputQuantity: 1, outputCardId, outputQuantity: 1, enabled: true, ...overrides,
  });
  const cardDraft = (
    inputCardId: string,
    outputCardId: string,
    id: string | null = null,
  ): CardExchangeRuleDraft => ({
    id, ruleType: "card", inputRarity: null, inputCardId,
    inputQuantity: 10, outputCardId, outputQuantity: 1, enabled: true,
  });

  it("save: inserts in order, then applies delete / update / insert while keeping unchanged ids", async () => {
    const channel = await newChannel();
    const a = await newCard(channel, { name: "A" });
    const b = await newCard(channel, { name: "B" });
    const c = await newCard(channel, { name: "C" });

    const first = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(a), rarityDraft(b), cardDraft(a, c)],
      deleteRuleIds: [],
    });
    if (first.kind !== "ok") throw new Error(`unexpected result: ${first.kind}`);
    expect(first.rules.map((rule) => rule.outputCardId)).toEqual([a, b, c]);
    const [toA, toB, aToC] = first.rules;

    const second = await saveCardExchangeRules({
      streamerId: channel,
      // toA is changed, toB is removed (explicitly), aToC is unchanged, one rule is added.
      rules: [rarityDraft(a, { id: toA.id, inputQuantity: 3 }), cardDraft(a, c, aToC.id), rarityDraft(c)],
      deleteRuleIds: [toB.id],
    });
    if (second.kind !== "ok") throw new Error(`unexpected result: ${second.kind}`);
    expect(second.rules.map((rule) => rule.id)).toEqual([toA.id, aToC.id, expect.any(String)]);
    expect(second.rules[0].inputQuantity).toBe(3);
    expect(second.rules.map((rule) => rule.id)).not.toContain(toB.id);
    expect(await ruleCount(channel)).toBe(3);
  });

  it("save: a stale tab's save does not silently delete rules added in another tab", async () => {
    // レビュー指摘(Refs #2150): 保存が全置換だった頃は、古いタブで保存すると
    // 他のタブで追加したルールが黙って消えた。削除は deleteRuleIds だけに行う。
    const channel = await newChannel();
    const a = await newCard(channel, { name: "A" });
    const b = await newCard(channel, { name: "B" });

    // タブを開いた時点ではルールは1つ。その後、別のタブで1つ追加される。
    const first = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(a)],
      deleteRuleIds: [],
    });
    if (first.kind !== "ok") throw new Error(`unexpected result: ${first.kind}`);
    const [original] = first.rules;

    const addedElsewhere = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(a, { id: original.id }), rarityDraft(b)],
      deleteRuleIds: [],
    });
    if (addedElsewhere.kind !== "ok") throw new Error(`unexpected result: ${addedElsewhere.kind}`);
    const elsewhereRule = addedElsewhere.rules.find((rule) => rule.outputCardId === b)!;

    // 古いタブが、追加を知らないまま内容を変えて保存する。削除を指定していないので
    // 別タブのルールは残り、応答にも含まれる(画面が新しい全体へ追従できる)。
    const staleSave = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(a, { id: original.id, inputQuantity: 2 })],
      deleteRuleIds: [],
    });
    if (staleSave.kind !== "ok") throw new Error(`unexpected result: ${staleSave.kind}`);
    expect(staleSave.rules.map((rule) => rule.id).sort()).toEqual([original.id, elsewhereRule.id].sort());
    expect(await ruleCount(channel)).toBe(2);

    // 削除したいときは id を指定すれば消える。先に消えている id を送っても失敗しない。
    const explicitDelete = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(a, { id: original.id, inputQuantity: 2 })],
      deleteRuleIds: [elsewhereRule.id, randomUUID()],
    });
    if (explicitDelete.kind !== "ok") throw new Error(`unexpected result: ${explicitDelete.kind}`);
    expect(explicitDelete.rules.map((rule) => rule.id)).toEqual([original.id]);
    expect(await ruleCount(channel)).toBe(1);
  });

  it("save: accepts a card with an issuance limit as the input card", async () => {
    const channel = await newChannel();
    const limited = await newCard(channel, { max: 1 });
    const x = await newCard(channel, { rarity: "rare" });

    const saved = await saveCardExchangeRules({
      streamerId: channel,
      rules: [cardDraft(limited, x)],
      deleteRuleIds: [],
    });
    expect(saved).toMatchObject({ kind: "ok", rules: [{ inputCardId: limited, outputCardId: x }] });
  });

  it("save: rejects a cycle and another channel's card without writing anything", async () => {
    const channel = await newChannel();
    const a = await newCard(channel);
    const b = await newCard(channel);
    const foreign = await newCard(await newChannel());

    const cycle = await saveCardExchangeRules({
      streamerId: channel,
      rules: [cardDraft(a, b), cardDraft(b, a)],
      deleteRuleIds: [],
    });
    expect(cycle).toMatchObject({ kind: "invalid", failure: { code: "EXCHANGE_RULE_CYCLE" } });
    const other = await saveCardExchangeRules({
      streamerId: channel,
      rules: [rarityDraft(foreign)],
      deleteRuleIds: [],
    });
    expect(other).toMatchObject({ kind: "invalid", failure: { code: "EXCHANGE_RULE_FOREIGN_CARD" } });
    expect(await ruleCount(channel)).toBe(0);
  });

  it("settings: returns rules, rarities and per-card flags including remaining stock", async () => {
    const channel = await newChannel();
    const limited = await newCard(channel, { name: "L", max: 3, active: false });
    const plain = await newCard(channel, { name: "N" });
    await giveCopies((await newViewer()).id, limited, 2);
    await rarityRule(channel, "common", 5, limited, 1);

    const settings = await getCardExchangeRuleSettings(channel);
    expect(settings?.rarities).toEqual(expect.arrayContaining(["common", "rare", "epic", "legendary"]));
    expect(settings?.rules).toMatchObject([{ ruleType: "rarity", inputRarity: "common", outputCardId: limited }]);
    const byId = new Map(settings?.cards.map((card) => [card.id, card]));
    expect(byId.get(limited)).toMatchObject({
      isActive: false, maxIssuanceCount: 3, remainingStock: 1, isCompletionReward: false,
    });
    expect(byId.get(plain)).toMatchObject({
      isActive: true, maxIssuanceCount: null, remainingStock: null,
    });
  });

  // ---------------------------------------------------------------------------
  // Viewer-side data layer (the three /api/card-exchange routes)
  // ---------------------------------------------------------------------------
  /** What POST .../exchanges passes on after parsing the body. */
  const requestFor = (
    { id, ...terms }: Rule,
    items: Array<[cardId: string, quantity: number]>,
  ): CardExchangeRequest => ({
    ruleId: id,
    expected: terms as CardExchangeRuleTerms,
    items: items.map(([cardId, quantity]) => ({ cardId, quantity })),
    requestId: randomUUID(),
  });

  it("shop: lists enabled rules and only the copies the RPC would accept", async () => {
    const channel = await newChannel();
    const p = await newCard(channel, { name: "P" });
    const q = await newCard(channel, { name: "Q" });
    const capped = await newCard(channel, { name: "Capped", max: 10 });
    const disabledOutput = await newCard(channel, { name: "Disabled output" });
    // The currency card is common too, but as an output it never feeds a rarity rule.
    const coin = await newCard(channel, { name: "Coin", active: false });
    const z = await newCard(channel, { name: "Z", rarity: "legendary", max: 5 });
    const toCoin = await rarityRule(channel, "common", 2, coin, 1);
    const toZ = await cardRule(channel, coin, 3, z, 1);
    await rarityRule(channel, "epic", 1, disabledOutput, 1, false);
    // Only there to be asked for by the listing below.
    const wanted = await newCard(channel, { name: "W", rarity: "rare" });

    const viewer = await newViewer();
    const [listed] = await giveCopies(viewer.id, p, 3);
    await giveCopies(viewer.id, q, 1);
    await giveCopies(viewer.id, capped, 1);
    await giveCopies(viewer.id, disabledOutput, 1);
    await giveCopies(viewer.id, coin, 4);
    await giveCopies((await newViewer()).id, z, 2);
    await sql!`
      INSERT INTO trade_offers (
        offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
        wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
      ) VALUES (
        ${viewer.id}, ${listed}, ${p}, ${channel}, ${wanted}, ${channel},
        '{"name":"P","rarity":"common","imageUrl":null}'::jsonb,
        '{"name":"W","rarity":"rare","imageUrl":null}'::jsonb
      )`;

    const shop = await getCardExchangeShop(channel, viewer.twitch);

    expect(shop.rules).toMatchObject([
      { id: toCoin.id, ruleType: "rarity", available: true, outputCard: { id: coin, remainingStock: null } },
      { id: toZ.id, ruleType: "card", available: true, inputCard: { id: coin }, outputCard: { id: z, remainingStock: 3 } },
    ]);
    expect(shop.rules).toHaveLength(2);
    // Ordered by card name. The card with an issuance limit is offered like any other.
    expect(
      shop.eligibleByRarity.common.map((card) => [card.cardId, card.ownedCount, card.availableCount]),
    ).toEqual([[capped, 1, 1], [p, 3, 2], [q, 1, 1]]);
    expect(Object.keys(shop.eligibleByRarity)).toEqual(["common"]);
    expect(shop.eligibleByCard).toEqual({
      [coin]: { cardId: coin, ownedCount: 4, availableCount: 4 },
    });
    expect(shop.outputUsage).toEqual({ [coin]: [toZ.id] });

    // A viewer who owns nothing (or has no users row yet) still sees the rules.
    const stranger = await getCardExchangeShop(channel, `${PREFIX}nobody-${randomUUID()}`);
    expect(stranger.rules).toHaveLength(2);
    expect(stranger.eligibleByRarity.common).toEqual([]);
    expect(stranger.eligibleByCard[coin]).toEqual({ cardId: coin, ownedCount: 0, availableCount: 0 });
  });

  it("execute: binds the item arrays with the production client and replays the same requestId", async () => {
    const channel = await newChannel();
    const a = await newCard(channel, { name: "A" });
    const b = await newCard(channel, { name: "B" });
    const x = await newCard(channel, { name: "X", rarity: "rare" });
    const rule = await rarityRule(channel, "common", 3, x, 1);
    const viewer = await newViewer();
    await giveCopies(viewer.id, a, 2);
    await giveCopies(viewer.id, b, 2);
    const request = requestFor(rule, [[a, 2], [b, 1]]);

    // The path's streamer must own the rule.
    await expect(
      executeCardExchange({ twitchUserId: viewer.twitch, streamerId: await newChannel(), request }),
    ).resolves.toEqual({ kind: "rejected", code: "RULE_NOT_FOUND" });
    expect(await countCopies(viewer.id, a)).toBe(2);

    const input = { twitchUserId: viewer.twitch, streamerId: channel, request };
    const first = await executeCardExchange(input);
    expect(first).toMatchObject({
      kind: "ok",
      result: { sets: 1, grantedCount: 1, outputCard: { id: x, name: "X" }, idempotentReplay: false },
    });
    expect(await countCopies(viewer.id, a)).toBe(0);
    expect(await countCopies(viewer.id, b)).toBe(1);

    const replay = await executeCardExchange(input);
    expect(replay).toMatchObject({ kind: "ok", result: { idempotentReplay: true } });
    expect(await countCopies(viewer.id, x)).toBe(1);
  });

  it("history: pages by (created_at, id) without skipping rows a microsecond apart", async () => {
    const channel = await newChannel();
    const a = await newCard(channel, { name: "A" });
    const x = await newCard(channel, { name: "X", rarity: "rare" });
    const rule = await cardRule(channel, a, 1, x, 2);
    const viewer = await newViewer();
    const other = await newViewer();
    await giveCopies(viewer.id, a, 23);
    await giveCopies(other.id, a, 1);
    const ids: string[] = [];
    for (let i = 0; i < 23; i += 1) {
      const result = await exchange(viewer.twitch, rule, [[a, 1]]);
      ids.push(result.transactionId as string);
    }
    await exchange(other.twitch, rule, [[a, 1]]);
    // Pairs share a timestamp (id breaks the tie) and neighbouring pairs differ by 1µs.
    // With 23 rows the newest is alone, so the 20th and 21st rows are a pair: the
    // page boundary falls inside a tie.
    for (const [i, id] of ids.entries()) {
      await sql!`
        UPDATE card_exchange_transactions
        SET created_at = '2026-01-01T00:00:00Z'::timestamptz
          + ${Math.floor(i / 2)}::int * interval '1 microsecond'
        WHERE id = ${id}`;
    }
    const expected = await sql!`
      SELECT id FROM card_exchange_transactions
      WHERE user_id = ${viewer.id} ORDER BY created_at DESC, id DESC`;

    const input = { twitchUserId: viewer.twitch, streamerId: channel };
    const first = await listCardExchangeHistory({ ...input, cursor: null });
    expect(first.entries).toHaveLength(20);
    expect(first.entries[0]).toMatchObject({
      createdAt: "2026-01-01T00:00:00.000011Z",
      sets: 1,
      receivedCount: 2,
      outputCard: { id: x, name: "X" },
      consumedItems: [{ cardId: a, name: "A", quantity: 1 }],
    });
    expect(first.entries[19].createdAt).toBe("2026-01-01T00:00:00.000001Z");
    const cursor = parseCardExchangeHistoryCursor(first.nextCursor!);
    expect(cursor).not.toBeNull();
    const second = await listCardExchangeHistory({ ...input, cursor });
    expect(second.nextCursor).toBeNull();
    expect([...first.entries, ...second.entries].map((entry) => entry.id))
      .toEqual(expected.map((row) => row.id));

    // Nothing from another streamer's shop.
    await expect(
      listCardExchangeHistory({ twitchUserId: viewer.twitch, streamerId: await newChannel(), cursor: null }),
    ).resolves.toEqual({ entries: [], nextCursor: null });
  });
});
