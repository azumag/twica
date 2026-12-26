// オファー（20261224010000_trade_direct_offers.sql）を実 PostgreSQL に対して検証する。
// 設計: tasks/plans/trade-direct-offers.md。
//
// 使い捨ての PostgreSQL 専用（ほかの *-pg.test.ts と同じ）。TRADE_TEST_DATABASE_URL が
// 無ければ skip する。
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";
import * as offers from "@/lib/trade-direct-offers";
import { sealHolderRef } from "@/lib/trade-offer-ref";

const url = process.env.TRADE_TEST_DATABASE_URL;
const handle = vi.hoisted(() => ({ current: null as null | { db: unknown; sql: unknown } }));
vi.mock("@/lib/db/client", () => ({
  getDb: async () => {
    if (!handle.current) throw new Error("TRADE_TEST_DATABASE_URL handle not initialised");
    return handle.current;
  },
}));
vi.mock("@/lib/db/retry", () => ({
  withDbRetry: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/logger.server", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const sql = url ? postgres(url, { max: 6, onnotice: () => {} }) : null;
if (sql) handle.current = { db: drizzle(sql, { schema }), sql };

// この suite 専用の固定 ID（prefix 7e400000…）。
const id = (n: number) => `7e400000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const S1 = id(1);
const S2 = id(2);
const [A, B, C, D] = [id(11), id(12), id(13), id(14)];
const OTHER = id(21);
const PREFIX = "tdo-";

type User = { id: string; twitch: string };

async function newUser(label: string): Promise<User> {
  const twitch = `${PREFIX}${label}-${randomUUID().slice(0, 8)}`;
  const [row] = await sql!`
    INSERT INTO users (twitch_user_id, twitch_username, twitch_display_name, twitch_profile_image_url)
    VALUES (${twitch}, ${twitch}, ${label}, ${`https://img/${label}.png`}) RETURNING id`;
  return { id: row.id as string, twitch };
}

async function give(user: User, cardId: string, n = 1): Promise<string[]> {
  const rows = await sql!`
    INSERT INTO user_cards (user_id, card_id, obtained_at)
    SELECT ${user.id}::uuid, ${cardId}::uuid, now() - make_interval(secs => 1000 - g)
    FROM generate_series(1, ${n}::int) AS g RETURNING id`;
  return rows.map((row) => row.id as string);
}

async function owners(cardIds: string[]): Promise<string[]> {
  const rows = await sql!`SELECT id, user_id FROM user_cards WHERE id = ANY (${cardIds}::uuid[])`;
  return cardIds.map((cardId) => rows.find((row) => row.id === cardId)?.user_id as string);
}

async function locked(userCardId: string): Promise<boolean> {
  const [row] = await sql!`SELECT public.trade_copy_locked(${userCardId}::uuid) AS v`;
  return row.v === true;
}

async function send(
  from: User,
  to: User,
  options: { wanted?: string; choices?: string[]; requestId?: string } = {},
) {
  const wantedCardId = options.wanted ?? A;
  return offers.createDirectOffer({
    twitchUserId: from.twitch,
    holderRef: await sealHolderRef({
      holderUserId: to.id,
      viewerTwitchUserId: from.twitch,
      wantedCardId,
    }),
    wantedCardId,
    choiceCardIds: options.choices ?? [B],
    requestId: options.requestId ?? randomUUID(),
  });
}

async function sendOk(...args: Parameters<typeof send>): Promise<string> {
  const result = await send(...args);
  if (!result.ok) throw new Error(`create failed: ${result.code}`);
  return result.offerId;
}

const accept = (user: User, offerId: string, position = 1, requestId: string = randomUUID()) =>
  offers.acceptDirectOffer({ twitchUserId: user.twitch, offerId, position, requestId });

const flow = (viewer: User, extra: Partial<Parameters<typeof offers.loadDirectOfferFlow>[0]> = {}) =>
  offers.loadDirectOfferFlow({
    twitchUserId: viewer.twitch,
    streamerId: S1,
    wantedCardId: null,
    holderRef: null,
    page: 1,
    ...extra,
  });

const setStreamer = (settings: Partial<offers.DirectOfferStreamerSettings>) =>
  offers.saveDirectOfferStreamerSettings(`${PREFIX}s1`, {
    enabled: true,
    cardDisplay: "number",
    namesAllowed: true,
    ...settings,
  });

/** 利用者とその持ち物・取引だけを消す（カードと配信者は suite の間残す）。 */
async function cleanupUsers() {
  const users = sql!`SELECT id FROM users WHERE twitch_user_id LIKE ${`${PREFIX}%`}`;
  await sql!`DELETE FROM trade_requests WHERE requester_user_id IN (${users})`;
  await sql!`DELETE FROM trade_offers WHERE offerer_user_id IN (${users})`;
  await sql!`DELETE FROM user_cards WHERE user_id IN (${users})`;
  await sql!`DELETE FROM users WHERE twitch_user_id LIKE ${`${PREFIX}%`}`;
}

async function cleanup() {
  await cleanupUsers();
  await sql!`DELETE FROM cards WHERE streamer_id IN (${S1}, ${S2})`;
  await sql!`DELETE FROM streamers WHERE id IN (${S1}, ${S2})`;
}

beforeAll(async () => {
  if (!sql) return;
  vi.stubEnv("SESSION_COOKIE_SECRET", "trade-direct-offers-pg");
  await cleanup();
  for (const [sid, label] of [[S1, "s1"], [S2, "s2"]] as const) {
    // show_unowned_cards は OFF。オファーの見せ方はこの設定から独立している。
    await sql`
      INSERT INTO streamers (id, twitch_user_id, twitch_username, twitch_display_name,
        trade_enabled, cross_channel_trade_enabled, show_unowned_cards)
      VALUES (${sid}, ${PREFIX + label}, ${PREFIX + label}, ${label}, true, true, false)`;
  }
  for (const [cardId, streamerId, name, rarity] of [
    [A, S1, "Card A", "legendary"],
    [B, S1, "Card B", "common"],
    [C, S1, "Card C", "rare"],
    [D, S1, "Card D", "epic"],
    [OTHER, S2, "Other", "common"],
  ] as const) {
    await sql`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active, image_url)
      VALUES (${cardId}, ${streamerId}, ${name}, ${rarity}, 0.1, true, ${`https://img/${name}`})`;
  }
});

beforeEach(async () => {
  if (!sql) return;
  await cleanupUsers();
  await sql`UPDATE cards SET is_active = true, trade_wantable = true WHERE streamer_id = ${S1}`;
  await sql`UPDATE streamers SET trade_enabled = true WHERE id = ${S1}`;
  await setStreamer({});
});

afterAll(async () => {
  vi.unstubAllEnvs();
  if (!sql) return;
  await cleanup();
  await sql.end({ timeout: 5 });
});

describe.skipIf(!url)("trade direct offers (20261224010000)", () => {
  it("送る → 候補が拘束される → 受け手が1つ選ぶ → その2枚だけが入れ替わる", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    const [b1, b2] = await give(alice, B, 2);
    const [c1] = await give(alice, C);
    const [a1] = await give(bob, A);
    const requestId = randomUUID();
    const offerId = await sendOk(alice, bob, { choices: [B, C], requestId });

    // 送信の再送は同じオファーを返し、内容が違えば拒否する
    expect(await send(alice, bob, { choices: [B, C], requestId })).toEqual({ ok: true, offerId });
    expect(await send(alice, bob, { choices: [B], requestId })).toEqual({
      ok: false,
      code: "DIRECT_OFFER_CONFLICT",
    });
    expect([await locked(b1!), await locked(b2!), await locked(c1!), await locked(a1!)]).toEqual([
      true,
      false,
      true,
      false,
    ]);
    expect(await offers.countPendingDirectOffers(bob.twitch)).toBe(1);

    const acceptId = randomUUID();
    expect(await accept(bob, offerId, 2, acceptId)).toEqual({ ok: true, offerId });
    expect(await accept(bob, offerId, 2, acceptId)).toEqual({ ok: true, offerId });
    expect(await accept(bob, offerId, 1, acceptId)).toEqual({ ok: false, code: "DIRECT_OFFER_CONFLICT" });
    expect(await owners([a1!, c1!, b1!, b2!])).toEqual([alice.id, bob.id, alice.id, alice.id]);
    expect(await locked(b1!)).toBe(false);
    expect(await offers.countPendingDirectOffers(bob.twitch)).toBe(0);

    // 実名が出る既存の履歴に残さず、旧アプリが読む成立相手の列も空のまま
    const [row] = await sql!`SELECT status, accepted_by_user_id FROM trade_requests WHERE id = ${offerId}`;
    expect(row).toEqual({ status: "completed", accepted_by_user_id: null });
    const [history] = await sql!`
      SELECT count(*)::int AS n FROM trade_offers WHERE offerer_user_id IN (${alice.id}, ${bob.id})`;
    expect(history.n).toBe(0);
    const [sent] = (await offers.listMyDirectOffers(alice.twitch)).sent;
    expect(sent).toMatchObject({ status: "completed", role: "sent" });
    expect(sent.choices.map((choice) => choice.chosen)).toEqual([false, true]);
  });

  it("受け手以外は成立も辞退もできず、送り手以外は取り消せない", async () => {
    const [alice, bob, eve] = [await newUser("alice"), await newUser("bob"), await newUser("eve")];
    await give(alice, B);
    await give(bob, A);
    await give(eve, A);
    const offerId = await sendOk(alice, bob);
    const notFound = { ok: false, code: "DIRECT_OFFER_NOT_FOUND" };
    for (const outsider of [eve, alice]) {
      expect(await accept(outsider, offerId)).toEqual(notFound);
      expect(await offers.declineDirectOffer({ twitchUserId: outsider.twitch, offerId })).toEqual(notFound);
    }
    for (const outsider of [eve, bob]) {
      expect((await offers.cancelDirectOffer({ twitchUserId: outsider.twitch, offerId })).ok).toBe(false);
    }
    const listed = await offers.listMyDirectOffers(eve.twitch);
    expect(listed).toEqual({ received: [], sent: [] });
  });

  it("募集の一覧・詳細・応諾・提案からは扱えない", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B);
    await give(bob, A);
    const offerId = await sendOk(alice, bob);
    const requests = await import("@/lib/trade-requests");
    for (const user of [alice, bob]) {
      const page = await requests.listTradeRequests({ twitchUserId: user.twitch, page: 1 });
      expect(page.requests.some((request) => request.id === offerId)).toBe(false);
      expect((await requests.listMyTradeRequests(user.twitch)).requests).toEqual([]);
      expect(await requests.getTradeRequestDetail({ requestId: offerId, twitchUserId: user.twitch })).toBeNull();
    }
    const accepted = await requests.acceptTradeRequestChoice({
      twitchUserId: bob.twitch,
      requestId: offerId,
      chosenPosition: 1,
      requestIdempotency: randomUUID(),
    });
    expect(accepted.kind).toBe("error");
  });

  it("辞退・取消で候補の拘束が解け、終わったオファーは成立できない", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    const [b1] = await give(alice, B);
    await give(bob, A);

    const declined = await sendOk(alice, bob);
    const decline = () => offers.declineDirectOffer({ twitchUserId: bob.twitch, offerId: declined });
    expect(await decline()).toEqual({ ok: true, offerId: declined });
    expect(await decline()).toEqual({ ok: true, offerId: declined });
    expect(await locked(b1!)).toBe(false);
    expect(await accept(bob, declined)).toEqual({ ok: false, code: "DIRECT_OFFER_NOT_OPEN" });

    const cancelled = await sendOk(alice, bob);
    expect(await offers.cancelDirectOffer({ twitchUserId: alice.twitch, offerId: cancelled })).toEqual({
      ok: true,
      offerId: cancelled,
    });
    expect(await locked(b1!)).toBe(false);
    const { received } = await offers.listMyDirectOffers(bob.twitch);
    expect(new Map(received.map((offer) => [offer.id, offer.status]))).toEqual(
      new Map([[declined, "declined"], [cancelled, "cancelled"]]),
    );
  });

  it("送れない条件を、それぞれの理由で拒否する", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B, 2);
    await give(alice, OTHER);
    const fail = (code: string) => ({ ok: false, code });

    expect(await send(alice, bob)).toEqual(fail("DIRECT_OFFER_RECIPIENT_UNAVAILABLE")); // 持っていない
    await give(bob, A);
    expect(await send(alice, bob, { choices: [C] })).toEqual(fail("TRADE_CARD_NOT_OWNED"));
    expect(await send(alice, bob, { choices: [OTHER] })).toEqual(fail("INVALID_REQUEST")); // 別コレクション
    await give(alice, A);
    expect(await send(alice, bob, { choices: [A] })).toEqual(fail("TRADE_SAME_CARD"));
    expect((await send(alice, alice)).ok).toBe(false);

    await sql!`UPDATE cards SET trade_wantable = false WHERE id = ${A}`;
    expect(await send(alice, bob)).toEqual(fail("TRADE_WANTED_CARD_NOT_WANTABLE"));
    await sql!`UPDATE cards SET trade_wantable = true WHERE id = ${A}`;
    await setStreamer({ enabled: false });
    expect(await send(alice, bob)).toEqual(fail("DIRECT_OFFER_DISABLED"));
    await setStreamer({});
    await sql!`UPDATE streamers SET trade_enabled = false WHERE id = ${S1}`;
    expect(await send(alice, bob)).toEqual(fail("DIRECT_OFFER_DISABLED"));
    await sql!`UPDATE streamers SET trade_enabled = true WHERE id = ${S1}`;

    await sendOk(alice, bob);
    expect(await send(alice, bob)).toEqual(fail("DIRECT_OFFER_ALREADY_SENT"));
  });

  it("候補の空きが足りなければ送れず、進行中は合計10件まで", async () => {
    const alice = await newUser("alice");
    const holders = await Promise.all(Array.from({ length: 11 }, (_, i) => newUser(`h${i}`)));
    for (const holder of holders) await give(holder, A);
    await give(alice, B, 1);
    await sendOk(alice, holders[0]!);
    expect(await send(alice, holders[1]!)).toEqual({ ok: false, code: "TRADE_NOT_ENOUGH_CARDS" });
    await give(alice, B, 10);
    for (const holder of holders.slice(1, 10)) await sendOk(alice, holder);
    expect(await send(alice, holders[10]!)).toEqual({ ok: false, code: "DIRECT_OFFER_LIMIT" });
  });

  it("配信者がオフにすると成立できず、オンに戻すと再開する。辞退はいつでもできる", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B);
    await give(bob, A);
    const offerId = await sendOk(alice, bob);
    await setStreamer({ enabled: false });
    expect(await accept(bob, offerId)).toEqual({ ok: false, code: "DIRECT_OFFER_DISABLED" });
    expect((await offers.listMyDirectOffers(bob.twitch)).received[0]!.acceptState).toBe("unavailable");
    await setStreamer({});
    expect((await offers.listMyDirectOffers(bob.twitch)).received[0]!.acceptState).toBe("ok");
    await setStreamer({ enabled: false });
    expect((await offers.declineDirectOffer({ twitchUserId: bob.twitch, offerId })).ok).toBe(true);
  });

  it("受け手の1枚を2件のオファーが同時に求めても、成立するのは1件だけ", async () => {
    const [alice, carol, bob] = [await newUser("alice"), await newUser("carol"), await newUser("bob")];
    await give(alice, B);
    await give(carol, C);
    await give(bob, A);
    const ids = [await sendOk(alice, bob), await sendOk(carol, bob, { choices: [C] })];
    const results = await Promise.all(ids.map((offerId) => accept(bob, offerId)));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    const [held] = await sql!`
      SELECT count(*)::int AS n FROM user_cards WHERE user_id = ${bob.id} AND card_id = ${A}`;
    expect(held.n).toBe(0);
  });

  it("コレクションの選択には、カードを持っていてオファーがオンの配信者だけが出る", async () => {
    const alice = await newUser("alice");
    await give(alice, OTHER);
    expect(await offers.listDirectOfferCollections(alice.twitch)).toEqual({
      collections: [],
      hasDisabled: true, // S2 は設定の行が無い = オフ
      ownChannelDisabled: false,
    });
    await give(alice, B);
    const listed = await offers.listDirectOfferCollections(alice.twitch);
    expect(listed.collections.map((streamer) => streamer.id)).toEqual([S1]);
    // 配信者本人には、自分のチャネルがオフであることを伝える
    expect((await offers.listDirectOfferCollections(`${PREFIX}s2`)).ownChannelDisabled).toBe(true);
    expect((await offers.listDirectOfferCollections(`${PREFIX}s1`)).ownChannelDisabled).toBe(false);
    // 1枚も持っていない人には画面自体を出さない
    expect(await flow(await newUser("nobody"))).toBeNull();
    await setStreamer({ enabled: false });
    expect(await flow(alice)).toBeNull();
  });

  it("見せる範囲: 持っていないカードだけを、配信者の設定どおりに伏せる", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B);
    await give(bob, A);
    await give(bob, B);
    const show = async () => {
      const cards = (await flow(alice))!.wantedCards;
      return new Map(cards.map(({ card }) => [card.cardId, card]));
    };
    let cards = await show();
    expect([...cards.keys()].sort()).toEqual([A, B]);
    expect(cards.get(A)).toMatchObject({ name: "", rarity: "", imageUrl: null });
    expect(cards.get(A)!.collectionNumber).toEqual(expect.any(Number));
    expect(cards.get(B)).toMatchObject({ name: "Card B", imageUrl: "https://img/Card B" });
    await setStreamer({ cardDisplay: "text" });
    cards = await show();
    expect(cards.get(A)).toMatchObject({ name: "Card A", rarity: "legendary", imageUrl: null });
    await setStreamer({ cardDisplay: "image" });
    cards = await show();
    expect(cards.get(A)).toMatchObject({ name: "Card A", imageUrl: "https://img/Card A" });

    // 受け取ったオファーの候補にも同じ設定が効く（bob は C を持っていない）
    await setStreamer({ cardDisplay: "number" });
    await give(alice, C);
    await sendOk(alice, bob, { choices: [B, C] });
    const [received] = (await offers.listMyDirectOffers(bob.twitch)).received;
    expect(received!.choices.map((choice) => choice.card.name)).toEqual(["Card B", ""]);
    expect(JSON.stringify(received)).not.toContain("Card C");
  });

  it("名前: 既定は匿名。本人が選び、かつ配信者が許したときだけ出る", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B);
    await give(bob, A);
    const partner = async () => (await flow(alice, { wantedCardId: A }))!.holders!.items[0]!.partner;
    expect(await offers.getDirectOfferShowName(bob.twitch)).toBe(false);
    expect(await partner()).toBeNull();
    // 匿名の間は、画面へ渡すデータのどこにも本人の手掛かりが無い
    const anonymous = JSON.stringify(await flow(alice, { wantedCardId: A }));
    for (const secret of [bob.id, bob.twitch, "bob.png"]) expect(anonymous).not.toContain(secret);

    await offers.saveDirectOfferShowName(bob.twitch, true);
    expect(await partner()).toEqual({ displayName: "bob", profileImageUrl: "https://img/bob.png" });
    await setStreamer({ namesAllowed: false });
    expect(await partner()).toBeNull();
    await setStreamer({});

    await sendOk(alice, bob);
    expect((await offers.listMyDirectOffers(alice.twitch)).sent[0]!.partner?.displayName).toBe("bob");
    expect((await offers.listMyDirectOffers(bob.twitch)).received[0]!.partner).toBeNull();
  });

  it("相手を選ぶと持っているカードと候補が出て、相手が持っていないものがおすすめになる", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B, 2);
    await give(alice, C, 2);
    await give(bob, A);
    await give(bob, B);
    const holderRef = (await flow(alice, { wantedCardId: A }))!.holders!.items[0]!.ref;
    const selected = (await flow(alice, { wantedCardId: A, holderRef }))!;
    expect(selected.holders).toBeNull();
    // 匿名の相手でも、持っているカードは全部出し、おすすめもその全部から決める
    expect(selected.target!.partner).toBeNull();
    expect(selected.target!.heldCards.map((card) => card.cardId)).toEqual([A, B]);
    expect(
      selected.target!.candidates.map((c) => [c.cardId, c.freeCount, c.recommended, c.preselected]),
    ).toEqual([
      [C, 2, true, true],
      [B, 2, false, false],
    ]);
    // 送ったあとは、同じ相手を同じカードの一覧に出さない
    await sendOk(alice, bob);
    expect((await flow(alice, { wantedCardId: A }))!.holders!.items).toEqual([]);
    // 参照が使えなければ相手の選択に戻る
    const retry = (await flow(alice, { wantedCardId: A, holderRef: "x".repeat(60) }))!;
    expect(retry.target).toBeNull();
    expect(retry.holders).not.toBeNull();
  });

  it("相手の一覧では、匿名でも欲しいカードを先頭に4枚まで見せる", async () => {
    const alice = await newUser("alice");
    await give(alice, B);
    for (let i = 0; i < 8; i++) {
      const holder = await newUser(`h${i}`);
      for (const cardId of [A, B, C, D]) await give(holder, cardId);
    }
    const seen = async (wantedCardId: string) => {
      const { items } = (await flow(alice, { wantedCardId }))!.holders!;
      return items.map((item) => item.cards.map((card) => card.cardId));
    };
    const [fromA, fromC] = [await seen(A), await seen(C)];
    // 欲しいカードが必ず先頭に入る
    expect(fromA.map((cards) => cards.length)).toEqual(Array(8).fill(4));
    expect(fromA.every((cards) => cards[0] === A)).toBe(true);
    expect(fromC.every((cards) => cards[0] === C)).toBe(true);
  });

  it("制約: オファーの行に、成立相手の列や不正な受け手を書けない", async () => {
    const [alice, bob] = [await newUser("alice"), await newUser("bob")];
    await give(alice, B);
    await give(bob, A);
    const offerId = await sendOk(alice, bob);
    await accept(bob, offerId);
    await expect(
      sql!`UPDATE trade_requests SET accepted_by_user_id = ${bob.id} WHERE id = ${offerId}`,
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql!`UPDATE trade_requests SET recipient_user_id = requester_user_id WHERE id = ${offerId}`,
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("新しい関数と表は service_role だけが使え、schema.ts の定義が実 DB と一致する", async () => {
    for (const [role, allowed] of [["anon", false], ["authenticated", false], ["service_role", true]] as const) {
      const [row] = await sql!`
        SELECT
          has_function_privilege(${role}::name, 'public.create_trade_direct_offer(text, uuid, uuid, uuid[], uuid)', 'EXECUTE') AS rpc,
          has_table_privilege(${role}::name, 'public.trade_offer_streamer_settings', 'SELECT') AS streamer,
          has_table_privilege(${role}::name, 'public.trade_offer_user_settings', 'SELECT') AS viewer`;
      expect(row).toEqual({ rpc: allowed, streamer: allowed, viewer: allowed });
    }
    const { parseSchemaFile, diffSchemas } = createRequire(import.meta.url)(
      "../../scripts/verify-db-schema.js",
    );
    const names = [
      "trade_offer_streamer_settings",
      "trade_offer_user_settings",
      "trade_request_wanted_options",
    ];
    const parsed = parseSchemaFile(readFileSync(join(process.cwd(), "src/lib/db/schema.ts"), "utf8"));
    const rows = await sql!`
      SELECT table_name, column_name, data_type, is_nullable, udt_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name IN ${sql!(names)}`;
    const actual = new Map<string, Map<string, unknown>>(names.map((name) => [name, new Map()]));
    for (const row of rows) {
      actual.get(row.table_name)!.set(row.column_name, {
        dataType: row.data_type,
        udtName: row.udt_name,
        notNull: row.is_nullable === "NO",
      });
    }
    expect(diffSchemas(new Map(names.map((name) => [name, parsed.get(name)])), actual)).toEqual([]);
  });

  it("updates only the streamer settings that were sent", async () => {
    await setStreamer({ enabled: true, cardDisplay: "image", namesAllowed: false });
    await offers.saveDirectOfferStreamerSettings(`${PREFIX}s1`, { cardDisplay: "text" });
    const [{ id }] = await sql!`SELECT id FROM streamers WHERE twitch_user_id = ${`${PREFIX}s1`}`;
    expect(await offers.getDirectOfferStreamerSettings(id)).toEqual({
      enabled: true,
      cardDisplay: "text",
      namesAllowed: false,
    });
  });
});
