// Real-PostgreSQL contract test for trade requests (20261222120000_trade_requests.sql).
// Design: tasks/plans/trade-requests.md v4.
//
// Dedicated disposable PostgreSQL only (same policy as the other *-pg.test.ts
// suites). Without TRADE_TEST_DATABASE_URL the suite is skipped.
import { randomUUID } from "node:crypto";

import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schema from "@/lib/db/schema";

const url = process.env.TRADE_TEST_DATABASE_URL;
const handle = vi.hoisted(() => ({
  current: null as null | { db: unknown; sql: unknown },
}));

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

const sql = url ? postgres(url, { max: 8, onnotice: () => {} }) : null;
if (sql) handle.current = { db: drizzle(sql, { schema }), sql };

// Deterministic streamers/cards (prefix 7e300000… reserved for this suite).
const id = (n: number) => `7e300000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const S1 = id(1);
const S2 = id(2);
const A = id(11);
const B = id(12);
const C = id(13);
const D = id(14);
const E = id(15);
const USER_PREFIX = "trq-";

type User = { id: string; twitch: string };

async function newUser(label: string): Promise<User> {
  const twitch = `${USER_PREFIX}${label}-${randomUUID().slice(0, 8)}`;
  const rows = await sql!`
    INSERT INTO users (twitch_user_id, twitch_username, twitch_display_name)
    VALUES (${twitch}, ${twitch}, ${label}) RETURNING id`;
  return { id: rows[0].id as string, twitch };
}

async function giveCopies(user: User, cardId: string, n: number): Promise<string[]> {
  const rows = await sql!`
    WITH inserted AS (
      INSERT INTO user_cards (user_id, card_id, obtained_at)
      SELECT ${user.id}::uuid, ${cardId}::uuid, now() - make_interval(secs => 1000 + ${n}::int - g)
      FROM generate_series(1, ${n}::int) AS g
      RETURNING id, obtained_at
    )
    SELECT id FROM inserted ORDER BY obtained_at, id`;
  return rows.map((row) => row.id as string);
}

async function cleanup() {
  if (!sql) return;
  const users = sql`SELECT id FROM users WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}`;
  await sql`DELETE FROM trade_requests WHERE requester_user_id IN (${users})`;
  await sql`DELETE FROM trade_request_proposals WHERE proposer_user_id IN (${users})`;
  await sql`DELETE FROM trade_offers WHERE offerer_user_id IN (${users}) OR accepted_by_user_id IN (${users})`;
  await sql`DELETE FROM user_cards WHERE user_id IN (${users})`;
  await sql`DELETE FROM users WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}`;
  await sql`DELETE FROM cards WHERE streamer_id IN (
    SELECT id FROM streamers WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}
  )`;
  await sql`DELETE FROM streamers WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}`;
}

async function seed() {
  const s = sql!;
  const streamer = (sid: string, label: string) => s`
    INSERT INTO streamers (
      id, twitch_user_id, twitch_username, twitch_display_name,
      trade_enabled, cross_channel_trade_enabled, show_unowned_cards,
      show_unowned_card_details, show_unowned_card_name, show_unowned_card_image,
      show_unowned_card_description
    ) VALUES (
      ${sid}, ${`trq-${label}`}, ${`trq-${label}`}, ${`TRQ ${label}`},
      true, true, true, true, true, true, true
    )`;
  await streamer(S1, "one");
  await streamer(S2, "two");
  for (const [cardId, streamerId, name] of [
    [A, S1, "Card A"],
    [B, S1, "Card B"],
    [C, S1, "Card C"],
    [D, S2, "Card D"],
    [E, S1, "Card E"],
  ] as const) {
    await s`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
      VALUES (${cardId}, ${streamerId}, ${name}, 'common', 0.1, true)`;
  }
}

async function locked(cardId: string): Promise<boolean> {
  const rows = await sql!`SELECT public.trade_copy_locked(${cardId}::uuid) AS v`;
  return rows[0].v === true;
}

async function ownerOf(userCardId: string): Promise<string> {
  const rows = await sql!`SELECT user_id FROM user_cards WHERE id = ${userCardId}::uuid`;
  return rows[0].user_id as string;
}

async function waitForLockWait(
  pid: number,
  blockingPid?: number,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = blockingPid === undefined
      ? await sql!`
          SELECT 1 FROM pg_stat_activity
          WHERE pid = ${pid} AND wait_event_type = 'Lock'
        `
      : await sql!`
          SELECT 1 FROM pg_stat_activity
          WHERE pid = ${pid}
            AND ${blockingPid}::int = ANY(pg_blocking_pids(${pid}::int))
        `;
    if (rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for lock wait on pid ${pid}`);
}

beforeAll(async () => {
  if (!sql) return;
  await cleanup();
  await seed();
});

afterAll(async () => {
  if (!sql) return;
  await cleanup();
  await sql.end({ timeout: 5 });
});

describe.skipIf(!url)("trade requests (20261222120000)", () => {
  it("choice: create → list/detail → accept → history row and idempotent replay", async () => {
    const u1 = await newUser("choice-u1");
    const u2 = await newUser("choice-u2");
    const u3 = await newUser("choice-u3");
    const [b1, b2] = await giveCopies(u1, B, 2);
    const [c1] = await giveCopies(u1, C, 1);
    const [a1, a2] = await giveCopies(u2, A, 2);
    const [a3] = await giveCopies(u3, A, 1);

    const { createTradeRequest, listTradeRequests, getTradeRequestDetail, acceptTradeRequestChoice } =
      await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: randomUUID(),
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    expect(created.request.mode).toBe("choice");
    expect(created.request.choices.map((choice) => choice.position)).toEqual([1, 2]);
    expect(created.request.choices[0]?.card.name).toBe("Card B");
    expect(created.request.isOwnRequest).toBe(true);

    // The oldest copy of each candidate is locked; same-card free copies stay free.
    expect(await locked(b1!)).toBe(true);
    expect(await locked(b2!)).toBe(false);
    expect(await locked(c1!)).toBe(true);
    expect(await locked(a1!)).toBe(false);

    const listForU2 = await listTradeRequests({ twitchUserId: u2.twitch, page: 1 });
    const rowU2 = listForU2.requests.find((request) => request.id === requestId);
    expect(rowU2).toMatchObject({
      mode: "choice",
      isOwnRequest: false,
      canAccept: "yes",
      wantedOwnedCount: 2,
    });
    const listForU3 = await listTradeRequests({ twitchUserId: u3.twitch, page: 1 });
    expect(listForU3.requests.find((request) => request.id === requestId)).toMatchObject({
      canAccept: "yes",
      wantedOwnedCount: 1,
    });

    const detailU2 = await getTradeRequestDetail({ requestId, twitchUserId: u2.twitch });
    expect(detailU2?.request.id).toBe(requestId);
    expect(detailU2?.proposals).toEqual([]);
    const detailU1 = await getTradeRequestDetail({ requestId, twitchUserId: u1.twitch });
    expect(detailU1?.request.isOwnRequest).toBe(true);
    expect(detailU1?.request.wantedOwnedCount).toBeUndefined();

    // Self accept is rejected.
    const self = await acceptTradeRequestChoice({
      twitchUserId: u1.twitch,
      requestId,
      chosenPosition: 1,
      requestIdempotency: randomUUID(),
    });
    expect(self).toEqual({ kind: "error", code: "TRADE_REQUEST_SELF_ACTION" });

    const acceptKey = randomUUID();
    const accepted = await acceptTradeRequestChoice({
      twitchUserId: u2.twitch,
      requestId,
      chosenPosition: 1,
      requestIdempotency: acceptKey,
    });
    expect(accepted.kind).toBe("ok");
    if (accepted.kind !== "ok") throw new Error("accept failed");
    // 応諾者（u2）視点: 選んだ候補 B を受け取り、A を渡す。
    expect(accepted.data.receivedCard.name).toBe("Card B");
    expect(accepted.data.givenCard.name).toBe("Card A");
    expect(await ownerOf(b1!)).toBe(u2.id);
    expect(await ownerOf(a1!)).toBe(u1.id);
    expect(await locked(b2!)).toBe(false);
    expect(await locked(c1!)).toBe(false);
    expect(await locked(a2!)).toBe(false);

    // History row is visible to both sides via /trade/mine offers.
    const { listMyTradeOffers } = await import("@/lib/trade");
    const mineU1 = await listMyTradeOffers(u1.twitch, { status: "completed", page: 1 });
    expect(mineU1.offers.some((offer) => offer.id === accepted.data.tradeRequestId || offer.offeredCard.name === "Card B")).toBe(true);
    const mineU2 = await listMyTradeOffers(u2.twitch, { status: "completed", page: 1 });
    expect(mineU2.offers.length).toBeGreaterThanOrEqual(1);

    // Idempotent replay returns the same success; a different position conflicts.
    const replay = await acceptTradeRequestChoice({
      twitchUserId: u2.twitch,
      requestId,
      chosenPosition: 1,
      requestIdempotency: acceptKey,
    });
    expect(replay.kind).toBe("ok");
    if (replay.kind === "ok") {
      expect(replay.data.idempotentReplay).toBe(true);
      expect(replay.data.receivedCard.name).toBe("Card B");
      expect(replay.data.givenCard.name).toBe("Card A");
    }
    const conflict = await acceptTradeRequestChoice({
      twitchUserId: u2.twitch,
      requestId,
      chosenPosition: 2,
      requestIdempotency: acceptKey,
    });
    expect(conflict).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });

    // Another user can no longer accept a completed request.
    const late = await acceptTradeRequestChoice({
      twitchUserId: u3.twitch,
      requestId,
      chosenPosition: 2,
      requestIdempotency: randomUUID(),
    });
    expect(late).toEqual({ kind: "error", code: "TRADE_REQUEST_NOT_OPEN" });
    expect(await ownerOf(a3!)).toBe(u3.id);
  });

  it("multi-candidate listings share the board, my trades and collection lists with regular offers", async () => {
    const seller = await newUser("merge-seller");
    const buyer = await newUser("merge-buyer");
    await giveCopies(seller, B, 30);
    await giveCopies(seller, C, 5);
    await giveCopies(buyer, A, 2);
    const { createTradeRequest, acceptTradeRequestChoice, listTradeRequests } =
      await import("@/lib/trade-requests");
    const { listTradeBoardListings, listMyTradeListings, listTradeListingsByCollection } =
      await import("@/lib/trade-listings");

    const created = await createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 2 }, { cardId: C, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const listingId = created.request.id;
    // 通常出品25件を直接入れ、候補つき出品を2ページ目（新しい順で23番目）に置く。
    // 出品の件数上限は RPC が見るもので、一覧の並びとページ分けの検証には関係しない。
    const copies = await sql!`
      SELECT id FROM user_cards
      WHERE user_id = ${seller.id}::uuid AND card_id = ${B}::uuid
        AND NOT public.trade_copy_locked(id)
      ORDER BY obtained_at, id LIMIT 25`;
    // drizzle() が同じクライアントの json 変換を素通しに差し替えるので、sql.json は使えない。
    const snapshot = JSON.stringify({ name: "Card", rarity: "common", imageUrl: null });
    for (const [index, copy] of copies.entries()) {
      await sql!`
        INSERT INTO trade_offers (
          offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
          wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot,
          status, created_at
        ) VALUES (
          ${seller.id}, ${copy.id as string}, ${B}, ${S1}, ${A}, ${S1},
          ${snapshot}::text::jsonb, ${snapshot}::text::jsonb,
          'open', now() + interval '1 hour' - make_interval(mins => ${index}::int)
        )`;
    }
    await sql!`
      UPDATE trade_requests SET created_at = now() + interval '1 hour' - interval '21 minutes 30 seconds'
      WHERE id = ${listingId}::uuid`;

    const board = (page: number, filter: { offeredCardId?: string } = {}) =>
      listTradeBoardListings({
        streamerId: S1,
        scope: "in_channel",
        page,
        twitchUserId: buyer.twitch,
        ...filter,
      });
    const isNewestFirst = (offers: Array<{ createdAt: string }>) =>
      offers.every((offer, i) => i === 0 || Date.parse(offers[i - 1]!.createdAt) >= Date.parse(offer.createdAt));
    const first = await board(1);
    const second = await board(2);
    expect(first.offers).toHaveLength(20);
    expect(first.hasMore).toBe(true);
    expect(first.offers.some((offer) => offer.id === listingId)).toBe(false);
    expect(second.offers.map((offer) => offer.id).indexOf(listingId)).toBe(2);
    expect(isNewestFirst([...first.offers, ...second.offers])).toBe(true);
    const ids = [...first.offers, ...second.offers].map((offer) => offer.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(second.offers.find((offer) => offer.id === listingId)).toMatchObject({
      wantedQuantity: 1,
      canAccept: "yes",
      isOwnOffer: false,
      isCrossChannel: false,
      candidates: [
        { position: 1, cardId: B, quantity: 2 },
        { position: 2, cardId: C, quantity: 1 },
      ],
    });
    // 渡すカードの絞り込みは、2番目以降の候補にも当たる。
    expect((await board(1, { offeredCardId: C })).offers.map((offer) => offer.id)).toEqual([listingId]);
    // 別チャネルのボードとクロスチャネルのタブには出ない。
    const cross = await listTradeBoardListings({ streamerId: S1, scope: "cross_channel", page: 1 });
    expect(cross.offers.some((offer) => offer.id === listingId)).toBe(false);

    // 配信者が未所持カードを非公開にしても、出品者本人の候補つき出品はボードから消えない
    // （通常出品と同じ例外）。所持していない第三者には見えないまま。
    const stranger = await newUser("merge-stranger");
    await sql!`UPDATE streamers SET show_unowned_cards = FALSE WHERE id = ${S1}::uuid`;
    const ownBoard = await listTradeBoardListings({
      streamerId: S1,
      scope: "in_channel",
      page: 2,
      twitchUserId: seller.twitch,
    });
    expect(ownBoard.offers.map((offer) => offer.id)).toContain(listingId);
    const strangerBoard = await listTradeBoardListings({
      streamerId: S1,
      scope: "in_channel",
      page: 2,
      twitchUserId: stranger.twitch,
    });
    expect(strangerBoard.offers.some((offer) => offer.id === listingId)).toBe(false);
    await sql!`UPDATE streamers SET show_unowned_cards = TRUE WHERE id = ${S1}::uuid`;

    const mine = await listMyTradeListings(seller.twitch, { status: "open", page: 2 });
    expect(mine.offers).toHaveLength(6);
    expect(mine.hasMore).toBe(false);
    expect(mine.offers.find((offer) => offer.id === listingId)).toMatchObject({
      mineRole: "offerer",
      isOwnOffer: true,
      tradeable: true,
    });

    const [group] = await listTradeListingsByCollection({ twitchUserId: buyer.twitch, streamerId: S1, page: 2 });
    expect(group?.total).toBe(26);
    expect(group?.offers.some((offer) => offer.id === listingId)).toBe(true);
    const preview = await listTradeListingsByCollection({ twitchUserId: buyer.twitch });
    expect(preview.find((item) => item.streamer.id === S1)).toMatchObject({ total: 26 });

    // 募集タブ（mode='open'）には出さない。
    const requests = await listTradeRequests({ twitchUserId: buyer.twitch, page: 1, mode: "open" });
    expect(requests.requests.some((request) => request.id === listingId)).toBe(false);

    const accepted = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId: listingId,
      chosenPosition: 2,
      requestIdempotency: randomUUID(),
    });
    expect(accepted.kind).toBe("ok");
    expect((await board(2)).offers.some((offer) => offer.id === listingId)).toBe(false);
    // 成立後の履歴は、選ばれた候補だけの1行になる。
    const history = await listMyTradeListings(seller.twitch, { status: "completed", page: 1 });
    expect(history.offers).toHaveLength(1);
    expect(history.offers[0]).toMatchObject({ offeredCardId: C, wantedCardId: A });
    expect(history.offers[0]?.candidates).toBeUndefined();

    // 取り消した出品は「キャンセル」タブに、候補ごと残る。
    const another = await createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (another.kind !== "ok") throw new Error("second create failed");
    const { cancelTradeRequest } = await import("@/lib/trade-requests");
    await cancelTradeRequest({ twitchUserId: seller.twitch, requestId: another.request.id });
    const cancelled = await listMyTradeListings(seller.twitch, { status: "cancelled", page: 1 });
    expect(cancelled.offers.map((offer) => offer.id)).toEqual([another.request.id]);
    expect(cancelled.offers[0]?.candidates).toHaveLength(2);

    // 後続のテストの一覧に影響しないよう、直接入れた出品を消す。
    await sql!`DELETE FROM trade_offers WHERE offerer_user_id = ${seller.id}::uuid AND status = 'open'`;
  });

  it("choice: lists several wanted cards, accepts one of them and records the actual cards", async () => {
    const seller = await newUser("multi-wanted-seller");
    const buyer = await newUser("multi-wanted-buyer");
    await giveCopies(seller, B, 5);
    await giveCopies(buyer, A, 1);
    await giveCopies(buyer, E, 1);
    const {
      createTradeRequest,
      acceptTradeRequestChoice,
      getTradeRequestDetail,
      cancelTradeRequest,
    } = await import("@/lib/trade-requests");
    const { listTradeBoardListings, listMyTradeListings } = await import("@/lib/trade-listings");

    const created = await createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: A,
      otherWantedCardIds: [E],
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    expect(created.request.wantedOptions?.map((option) => option.cardId)).toEqual([A, E]);

    // 一覧・詳細では、応じる人が渡せる欲しいカードを2種類とも返す。
    const board = await listTradeBoardListings({
      streamerId: S1,
      scope: "in_channel",
      page: 1,
      twitchUserId: buyer.twitch,
    });
    const row = board.offers.find((offer) => offer.id === requestId);
    expect(row).toMatchObject({
      wantedCardId: A,
      canAccept: "yes",
      wantedOptions: [
        { cardId: A, canAccept: "yes", ownedCount: 1 },
        { cardId: E, canAccept: "yes", ownedCount: 1 },
      ],
    });
    // 欲しいカードの絞り込みは、2種類目以降にも当たる。
    expect(
      (
        await listTradeBoardListings({
          streamerId: S1,
          scope: "in_channel",
          page: 1,
          twitchUserId: buyer.twitch,
          wantedCardId: E,
        })
      ).offers.map((offer) => offer.id),
    ).toContain(requestId);

    const detail = await getTradeRequestDetail({ requestId, twitchUserId: buyer.twitch });
    expect(detail?.request.wantedOptions?.map((option) => option.cardId)).toEqual([A, E]);

    // 1種類目ではなく2種類目（E）を渡して応じる。
    const acceptKey = randomUUID();
    const accepted = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId,
      chosenPosition: 1,
      givenCardId: E,
      requestIdempotency: acceptKey,
    });
    expect(accepted.kind).toBe("ok");
    if (accepted.kind === "ok") {
      expect(accepted.data.receivedCard.name).toBe("Card B");
      expect(accepted.data.givenCard.name).toBe("Card E");
    }
    const sellerOwnsE = await sql!`
      SELECT count(*)::int AS n FROM user_cards
      WHERE user_id = ${seller.id}::uuid AND card_id = ${E}::uuid`;
    const buyerOwnsB = await sql!`
      SELECT count(*)::int AS n FROM user_cards
      WHERE user_id = ${buyer.id}::uuid AND card_id = ${B}::uuid`;
    const buyerOwnsA = await sql!`
      SELECT count(*)::int AS n FROM user_cards
      WHERE user_id = ${buyer.id}::uuid AND card_id = ${A}::uuid`;
    expect(sellerOwnsE[0].n).toBe(1);
    expect(buyerOwnsB[0].n).toBe(1);
    expect(buyerOwnsA[0].n).toBe(1);

    // 履歴には実際に渡された E が残る（募集の代表 A ではない）。
    const history = await listMyTradeListings(seller.twitch, { status: "completed", page: 1 });
    expect(history.offers[0]).toMatchObject({ offeredCardId: B, wantedCardId: E });

    const replay = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId,
      chosenPosition: 1,
      givenCardId: E,
      requestIdempotency: acceptKey,
    });
    expect(replay.kind).toBe("ok");
    if (replay.kind === "ok") expect(replay.data.idempotentReplay).toBe(true);
    const differentGiven = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId,
      chosenPosition: 1,
      givenCardId: A,
      requestIdempotency: acceptKey,
    });
    expect(differentGiven).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });

    // 取り消した出品は、欲しいカードの候補ごとマイトレードに残る。
    const cancelledCreate = await createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: A,
      otherWantedCardIds: [E],
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (cancelledCreate.kind !== "ok") throw new Error("second create failed");
    await cancelTradeRequest({ twitchUserId: seller.twitch, requestId: cancelledCreate.request.id });
    const cancelled = await listMyTradeListings(seller.twitch, { status: "cancelled", page: 1 });
    expect(cancelled.offers.find((offer) => offer.id === cancelledCreate.request.id)?.wantedOptions)
      .toHaveLength(2);
  });

  it("choice: validates multi-wanted creation and rolls back a failed accept", async () => {
    const seller = await newUser("mw-valid-seller");
    const buyer = await newUser("mw-valid-buyer");
    const stranger = await newUser("mw-valid-stranger");
    await giveCopies(seller, B, 5);
    await giveCopies(seller, C, 1);
    await giveCopies(buyer, A, 1);
    await giveCopies(buyer, E, 1);
    const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");

    const base = {
      twitchUserId: seller.twitch,
      choices: [{ cardId: B, quantity: 1 }],
    };
    expect(
      await createTradeRequest({
        ...base,
        wantedCardId: A,
        otherWantedCardIds: [A],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    expect(
      await createTradeRequest({
        ...base,
        wantedCardId: A,
        otherWantedCardIds: [D],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    expect(
      await createTradeRequest({
        ...base,
        wantedCardId: A,
        otherWantedCardIds: [B],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "TRADE_SAME_CARD" });
    expect(
      await createTradeRequest({
        twitchUserId: seller.twitch,
        wantedCardId: A,
        otherWantedCardIds: [E],
        choices: [],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    // 同じ requestId で欲しいカードの集合だけ違う再送は衝突になる。
    const requestId = randomUUID();
    const created = await createTradeRequest({
      ...base,
      wantedCardId: A,
      otherWantedCardIds: [E],
      requestId,
    });
    if (created.kind !== "ok") throw new Error("create failed");
    expect(
      await createTradeRequest({
        ...base,
        wantedCardId: A,
        otherWantedCardIds: [C],
        requestId,
      }),
    ).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });

    // 候補に無いカードを渡そうとしても拒否される。
    expect(
      await acceptTradeRequestChoice({
        twitchUserId: buyer.twitch,
        requestId: created.request.id,
        chosenPosition: 1,
        givenCardId: C,
        requestIdempotency: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "TRADE_REQUEST_UNAVAILABLE" });

    // 所持していない欲しいカードを指定した応諾は失敗し、入れ替えも残さない。
    // option 内（E）と option 外（C）で同じ応答コードになり、所属を探れない。
    for (const givenCardId of [E, C]) {
      expect(
        await acceptTradeRequestChoice({
          twitchUserId: stranger.twitch,
          requestId: created.request.id,
          chosenPosition: 1,
          givenCardId,
          requestIdempotency: randomUUID(),
        }),
      ).toEqual({ kind: "error", code: "TRADE_REQUEST_UNAVAILABLE" });
    }
    const row = await sql!`
      SELECT status, wanted_card_id FROM trade_requests WHERE id = ${created.request.id}::uuid`;
    expect(row[0]).toMatchObject({ status: "open", wanted_card_id: A });
    const options = await sql!`
      SELECT card_id FROM trade_request_wanted_options
      WHERE request_id = ${created.request.id}::uuid ORDER BY position`;
    expect(options.map((option) => option.card_id)).toEqual([E]);

    // 1種類目（A）を指定した5引数応諾は、既存の4引数応諾へ委譲される。
    const acceptedPrimary = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId: created.request.id,
      chosenPosition: 1,
      givenCardId: A,
      requestIdempotency: randomUUID(),
    });
    expect(acceptedPrimary.kind).toBe("ok");
    if (acceptedPrimary.kind === "ok") {
      expect(acceptedPrimary.data.givenCard.name).toBe("Card A");
    }
  });

  it("choice: hides non-visible wanted options from filters and resolves the default given card", async () => {
    const seller = await newUser("mw-hidden-seller");
    const buyer = await newUser("mw-hidden-buyer");
    const stranger = await newUser("mw-hidden-stranger");
    await giveCopies(seller, A, 1);
    await giveCopies(seller, E, 1);
    await giveCopies(seller, B, 2);
    // buyer は候補の B と欲しい E を所持する（A は未所持で、配信者が未所持カードを非公開にする）。
    await giveCopies(buyer, B, 1);
    await giveCopies(buyer, E, 1);
    await sql!`UPDATE streamers SET show_unowned_cards = FALSE WHERE id = ${S1}::uuid`;
    try {
      const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");
      const { listTradeBoardListings } = await import("@/lib/trade-listings");
      const created = await createTradeRequest({
        twitchUserId: seller.twitch,
        wantedCardId: A,
        otherWantedCardIds: [E],
        choices: [{ cardId: B, quantity: 1 }],
        requestId: randomUUID(),
      });
      if (created.kind !== "ok") throw new Error("create failed");
      const requestId = created.request.id;

      const board = (twitchUserId: string, wantedCardId: string) =>
        listTradeBoardListings({
          streamerId: S1,
          scope: "in_channel",
          page: 1,
          twitchUserId,
          wantedCardId,
        });
      // 非表示の A を指定しても、buyer には出品が見えない（存在を探れない）。
      expect((await board(buyer.twitch, A)).offers.some((offer) => offer.id === requestId)).toBe(false);
      // 自分が所持・閲覧できる E では見つかり、代表も E になる。
      const visible = (await board(buyer.twitch, E)).offers.find((offer) => offer.id === requestId);
      expect(visible).toMatchObject({
        wantedCardId: E,
        canAccept: "yes",
        wantedOwnedCount: 1,
      });
      expect(visible?.wantedOptions).toBeUndefined();
      // 出品者本人は両方のカードを見られる。
      expect((await board(seller.twitch, A)).offers.some((offer) => offer.id === requestId)).toBe(true);
      expect((await board(seller.twitch, E)).offers.some((offer) => offer.id === requestId)).toBe(true);

      // 閲覧できない option を指定しても、存在を探る応答差を返さず募集も変えない。
      expect(
        await acceptTradeRequestChoice({
          twitchUserId: stranger.twitch,
          requestId,
          chosenPosition: 1,
          givenCardId: E,
          requestIdempotency: randomUUID(),
        }),
      ).toEqual({ kind: "error", code: "TRADE_REQUEST_UNAVAILABLE" });
      const stillOpen = await sql!`
        SELECT status, wanted_card_id FROM trade_requests WHERE id = ${requestId}::uuid`;
      expect(stillOpen[0]).toMatchObject({ status: "open", wanted_card_id: A });

      // givenCardId を送らない古い呼び出しでも、代表 E を渡して応諾できる。
      const accepted = await acceptTradeRequestChoice({
        twitchUserId: buyer.twitch,
        requestId,
        chosenPosition: 1,
        requestIdempotency: randomUUID(),
      });
      expect(accepted.kind).toBe("ok");
      if (accepted.kind === "ok") {
        expect(accepted.data.receivedCard.name).toBe("Card B");
      }
      const completed = await sql!`
        SELECT status, wanted_card_id FROM trade_requests WHERE id = ${requestId}::uuid`;
      expect(completed[0]).toMatchObject({ status: "completed", wanted_card_id: E });
      const sellerOwnsE = await sql!`
        SELECT count(*)::int AS n FROM user_cards
        WHERE user_id = ${seller.id}::uuid AND card_id = ${E}::uuid`;
      expect(sellerOwnsE[0].n).toBe(2);
      const buyerOwnsE = await sql!`
        SELECT count(*)::int AS n FROM user_cards
        WHERE user_id = ${buyer.id}::uuid AND card_id = ${E}::uuid`;
      expect(buyerOwnsE[0].n).toBe(0);
    } finally {
      await sql!`UPDATE streamers SET show_unowned_cards = TRUE WHERE id = ${S1}::uuid`;
    }
  });

  it("choice: rejects an explicit givenCardId that is not the single wanted card", async () => {
    const seller = await newUser("mw-single-seller");
    const buyer = await newUser("mw-single-buyer");
    const stranger = await newUser("mw-single-stranger");
    await giveCopies(seller, B, 2);
    await giveCopies(buyer, A, 1);
    await giveCopies(buyer, E, 1);
    const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;

    // 5引数経路でも、単一募集で位置1以外のカードを指定すれば拒否される。
    expect(
      await acceptTradeRequestChoice({
        twitchUserId: buyer.twitch,
        requestId,
        chosenPosition: 1,
        givenCardId: E,
        requestIdempotency: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "TRADE_REQUEST_UNAVAILABLE" });
    // 未所持の指定も同じ拒否コードにそろう。
    expect(
      await acceptTradeRequestChoice({
        twitchUserId: stranger.twitch,
        requestId,
        chosenPosition: 1,
        givenCardId: A,
        requestIdempotency: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "TRADE_REQUEST_UNAVAILABLE" });
    const stillOpen = await sql!`
      SELECT status, wanted_card_id FROM trade_requests WHERE id = ${requestId}::uuid`;
    expect(stillOpen[0]).toMatchObject({ status: "open", wanted_card_id: A });

    const accepted = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId,
      chosenPosition: 1,
      givenCardId: A,
      requestIdempotency: randomUUID(),
    });
    expect(accepted.kind).toBe("ok");
  });

  it("choice: keeps a multi-wanted listing open when its first wanted card is deleted", async () => {
    const seller = await newUser("mw-deleted-seller");
    const buyer = await newUser("mw-deleted-buyer");
    const tempStreamer = randomUUID();
    const tempLabel = `trq-mw-del-${tempStreamer.slice(0, 8)}`;
    const [P1, P2, P3] = [randomUUID(), randomUUID(), randomUUID()];
    await sql!`
      INSERT INTO streamers (id, twitch_user_id, twitch_username, twitch_display_name,
        trade_enabled, cross_channel_trade_enabled, show_unowned_cards,
        show_unowned_card_details, show_unowned_card_name, show_unowned_card_image,
        show_unowned_card_description)
      VALUES (${tempStreamer}::uuid, ${tempLabel}, ${tempLabel}, 'MW Del',
        true, true, true, true, true, true, true)`;
    for (const [cardId, name] of [[P1, "P1"], [P2, "P2"], [P3, "P3"]] as const) {
      await sql!`
        INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
        VALUES (${cardId}::uuid, ${tempStreamer}::uuid, ${name}, 'common', 0.1, true)`;
    }
    await giveCopies(seller, P1, 1);
    await giveCopies(seller, P2, 1);
    await giveCopies(seller, P3, 3);
    await giveCopies(buyer, P2, 1);

    const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");
    const create = () => createTradeRequest({
      twitchUserId: seller.twitch,
      wantedCardId: P1,
      otherWantedCardIds: [P2],
      choices: [{ cardId: P3, quantity: 1 }],
      requestId: randomUUID(),
    });
    const first = await create();
    const second = await create();
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("create failed");
    // 位置1のカード定義を削除すると trade_requests.wanted_card_id が NULL になる。
    await sql!`DELETE FROM cards WHERE id = ${P1}::uuid`;

    // 旧4引数RPCを直接呼んでも、残りの選択肢がある出品をキャンセルしない。
    const legacy = await sql!`
      SELECT public.accept_trade_request_choice(
        ${buyer.twitch}::text, ${second.request.id}::uuid, ${randomUUID()}::uuid, 1::smallint
      ) AS result`;
    expect(legacy[0].result).toMatchObject({ success: false, error: "REQUEST_INVALID" });
    const stillOpen = await sql!`
      SELECT status, wanted_card_id FROM trade_requests WHERE id = ${second.request.id}::uuid`;
    expect(stillOpen[0]).toMatchObject({ status: "open", wanted_card_id: null });

    // 新しいサービスは givenCardId なしでも残りの選択肢 P2 を選んで応諾する。
    const accepted = await acceptTradeRequestChoice({
      twitchUserId: buyer.twitch,
      requestId: first.request.id,
      chosenPosition: 1,
      requestIdempotency: randomUUID(),
    });
    expect(accepted.kind).toBe("ok");
    if (accepted.kind === "ok") {
      expect(accepted.data.receivedCard.name).toBe("P3");
      expect(accepted.data.givenCard.name).toBe("P2");
    }
    const completed = await sql!`
      SELECT status, wanted_card_id FROM trade_requests WHERE id = ${first.request.id}::uuid`;
    expect(completed[0]).toMatchObject({ status: "completed", wanted_card_id: P2 });
  });

  it("choice: candidate quantities lock and transfer multiple copies and record history ×N", async () => {
    const u1 = await newUser("qty-u1");
    const u2 = await newUser("qty-u2");
    const [b1, b2, b3] = await giveCopies(u1, B, 3);
    const [c1] = await giveCopies(u1, C, 1);
    const [a1, a2] = await giveCopies(u2, A, 2);

    const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");
    const { listMyTradeOffers } = await import("@/lib/trade");

    // Quantity validation at the app boundary and insufficient free copies in the RPC.
    expect(
      await createTradeRequest({
        twitchUserId: u1.twitch,
        wantedCardId: A,
        choices: [{ cardId: B, quantity: 201 }],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    expect(
      await createTradeRequest({
        twitchUserId: u1.twitch,
        wantedCardId: A,
        choices: [{ cardId: B, quantity: 4 }],
        requestId: randomUUID(),
      }),
    ).toEqual({ kind: "error", code: "TRADE_NOT_ENOUGH_CARDS" });

    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [
        { cardId: B, quantity: 2 },
        { cardId: C, quantity: 1 },
      ],
      requestId: randomUUID(),
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    expect(created.request.choices.map((choice) => choice.quantity)).toEqual([2, 1]);
    expect(await locked(b1!)).toBe(true);
    expect(await locked(b2!)).toBe(true);
    expect(await locked(b3!)).toBe(false);
    expect(await locked(c1!)).toBe(true);

    const key = randomUUID();
    const accepted = await acceptTradeRequestChoice({
      twitchUserId: u2.twitch,
      requestId,
      chosenPosition: 1,
      requestIdempotency: key,
    });
    expect(accepted.kind).toBe("ok");
    if (accepted.kind !== "ok") throw new Error("accept failed");
    expect(accepted.data).toMatchObject({
      receivedQuantity: 2,
      givenQuantity: 1,
    });
    expect(accepted.data.receivedCard.name).toBe("Card B");
    expect(accepted.data.givenCard.name).toBe("Card A");
    expect(await ownerOf(b1!)).toBe(u2.id);
    expect(await ownerOf(b2!)).toBe(u2.id);
    expect(await ownerOf(b3!)).toBe(u1.id);
    expect(await ownerOf(a1!)).toBe(u1.id);
    expect(await ownerOf(a2!)).toBe(u2.id);

    const historyRows = await sql!`
      SELECT offered_quantity, wanted_quantity, offered_user_card_id, accepted_user_card_id
      FROM trade_offers WHERE accepted_request_id = ${key}::uuid`;
    expect(historyRows).toHaveLength(1);
    expect(historyRows[0]).toMatchObject({
      offered_quantity: 2,
      wanted_quantity: 1,
      offered_user_card_id: b1,
      accepted_user_card_id: a1,
    });
    const extraRows = await sql!`
      SELECT user_card_id FROM trade_offer_extra_copies
      WHERE offer_id = (SELECT id FROM trade_offers WHERE accepted_request_id = ${key}::uuid)`;
    expect(extraRows.map((row) => row.user_card_id)).toEqual([b2]);

    const replay = await acceptTradeRequestChoice({
      twitchUserId: u2.twitch,
      requestId,
      chosenPosition: 1,
      requestIdempotency: key,
    });
    expect(replay.kind).toBe("ok");
    if (replay.kind === "ok") {
      expect(replay.data.idempotentReplay).toBe(true);
      expect(replay.data.receivedQuantity).toBe(2);
      expect(replay.data.givenQuantity).toBe(1);
      expect(replay.data.receivedCard.name).toBe("Card B");
      expect(replay.data.givenCard.name).toBe("Card A");
    }

    const mineU2 = await listMyTradeOffers(u2.twitch, { status: "completed", page: 1 });
    expect(mineU2.offers.some((offer) => offer.offeredQuantity === 2)).toBe(true);
  });

  it("choice: validation, same card, ownership, request id conflict", async () => {
    const u1 = await newUser("choiceval-u1");
    const u2 = await newUser("choiceval-u2");
    // Two copies each: the first open request locks one of each, leaving one
    // free pair for the set-key / reordered replay checks below.
    await giveCopies(u1, B, 2);
    await giveCopies(u1, C, 2);
    await giveCopies(u2, A, 1);

    const { createTradeRequest } = await import("@/lib/trade-requests");
    const duplicate = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    expect(duplicate).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    const notOwned = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: E, quantity: 1 }],
      requestId: randomUUID(),
    });
    expect(notOwned).toEqual({ kind: "error", code: "TRADE_CARD_NOT_OWNED" });
    // Candidate includes the same card as wanted.
    const same = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: B,
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    expect(same).toEqual({ kind: "error", code: "TRADE_SAME_CARD" });

    const key = randomUUID();
    const ok = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: key,
    });
    expect(ok.kind).toBe("ok");
    const replay = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: key,
    });
    expect(replay.kind).toBe("ok");
    const conflict = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }],
      requestId: key,
    });
    expect(conflict).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });
    // Same set in a different order is the same request (set comparison);
    // changing only the quantity conflicts.
    const setKey = randomUUID();
    const setCreated = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [
        { cardId: C, quantity: 1 },
        { cardId: B, quantity: 1 },
      ],
      requestId: setKey,
    });
    expect(setCreated.kind).toBe("ok");
    const reordered = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [
        { cardId: B, quantity: 1 },
        { cardId: C, quantity: 1 },
      ],
      requestId: setKey,
    });
    expect(reordered.kind).toBe("ok");
    if (reordered.kind === "ok") {
      expect(reordered.request.id).toBe(setCreated.kind === "ok" ? setCreated.request.id : "");
    }
    const quantityConflict = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [
        { cardId: B, quantity: 2 },
        { cardId: C, quantity: 1 },
      ],
      requestId: setKey,
    });
    expect(quantityConflict).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });

    // Direct RPC validation of the quantity array (invalid ranges / mismatched
    // lengths / NULL array) all answer INVALID_REQUEST, not an exception.
    const rpcInvalid: Array<{ ids: string; quantities: string | null }> = [
      { ids: `{${B},${C}}`, quantities: "{0,1}" },
      { ids: `{${B},${C}}`, quantities: "{201,1}" },
      { ids: `{${B},${C}}`, quantities: "{1}" },
      { ids: `{${B}}`, quantities: null },
      { ids: `{${B}}`, quantities: "{NULL}" },
    ];
    for (const input of rpcInvalid) {
      const quantitiesFragment = input.quantities === null
        ? sql!`NULL::smallint[]`
        : sql!`${input.quantities}::text::smallint[]`;
      const result = await sql!`
        SELECT public.create_trade_request(
          ${u1.twitch}::text,
          ${A}::uuid,
          ${input.ids}::text::uuid[],
          ${quantitiesFragment},
          ${randomUUID()}::uuid
        ) AS result`;
      expect(result[0].result).toMatchObject({ success: false, error: "INVALID_REQUEST" });
    }
  });

  it("open: proposal create → detail → accept → loser released + history row", async () => {
    const u1 = await newUser("open-u1");
    const u2 = await newUser("open-u2");
    const u3 = await newUser("open-u3");
    const [d1, d2] = await giveCopies(u1, D, 2);
    const [a1] = await giveCopies(u2, A, 1);
    const [a2] = await giveCopies(u3, A, 1);
    await giveCopies(u2, E, 1);

    const {
      createTradeRequest,
      createTradeRequestProposal,
      getTradeRequestDetail,
      acceptTradeRequestProposal,
      withdrawTradeRequestProposal,
    } = await import("@/lib/trade-requests");

    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [],
      requestId: randomUUID(),
    });
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    expect(created.request.mode).toBe("open");
    expect(created.request.choices).toEqual([]);

    // U2 proposes A for D (D is owned by U1); U3 proposes A for D too.
    const propKey = randomUUID();
    const prop2 = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId,
      wantedCardId: D,
      requestIdempotency: propKey,
    });
    expect(prop2.kind).toBe("ok");
    if (prop2.kind !== "ok") throw new Error("proposal failed");
    expect(await locked(a1!)).toBe(true);
    expect(await locked(a2!)).toBe(false);
    const propReplay = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId,
      wantedCardId: D,
      requestIdempotency: propKey,
    });
    expect(propReplay).toEqual({ kind: "ok", proposalId: prop2.proposalId });
    const propConflict = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId,
      wantedCardId: E,
      requestIdempotency: propKey,
    });
    expect(propConflict).toEqual({ kind: "error", code: "TRADE_REQUEST_ID_CONFLICT" });
    const second = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId,
      wantedCardId: E,
      requestIdempotency: randomUUID(),
    });
    expect(second).toEqual({ kind: "error", code: "PROPOSAL_ALREADY_EXISTS" });

    const prop3 = await createTradeRequestProposal({
      twitchUserId: u3.twitch,
      requestId,
      wantedCardId: D,
      requestIdempotency: randomUUID(),
    });
    expect(prop3.kind).toBe("ok");
    if (prop3.kind !== "ok") throw new Error("proposal 3 failed");

    // Requester sees both proposals with canAccept (owns 2 D copies); others see only their own.
    const detailU1 = await getTradeRequestDetail({ requestId, twitchUserId: u1.twitch });
    expect(detailU1?.proposals).toHaveLength(2);
    for (const proposal of detailU1!.proposals) {
      expect(proposal.canAccept).toBe("yes");
      expect(proposal.wantedOwnedCount).toBe(2);
    }
    const detailU2 = await getTradeRequestDetail({ requestId, twitchUserId: u2.twitch });
    expect(detailU2?.proposals.map((proposal) => proposal.id)).toEqual([prop2.proposalId]);
    expect(detailU2?.proposals[0]?.canAccept).toBeUndefined();
    // Anonymous / uninvolved viewers see no proposals.
    const detailAnon = await getTradeRequestDetail({ requestId });
    expect(detailAnon?.proposals).toEqual([]);

    // Proposer cannot withdraw someone else's proposal; requester cannot either.
    expect(await withdrawTradeRequestProposal({
      twitchUserId: u1.twitch,
      requestId,
      proposalId: prop2.proposalId,
    })).toEqual({ kind: "error", code: "PROPOSAL_NOT_FOUND" });

    const acceptKey = randomUUID();
    const accepted = await acceptTradeRequestProposal({
      twitchUserId: u1.twitch,
      requestId,
      proposalId: prop2.proposalId,
      requestIdempotency: acceptKey,
    });
    expect(accepted.kind).toBe("ok");
    if (accepted.kind !== "ok") throw new Error("accept proposal failed");
    expect(accepted.data.receivedCard.name).toBe("Card A");
    expect(accepted.data.givenCard.name).toBe("Card D");
    expect(await ownerOf(a1!)).toBe(u1.id);
    expect(await ownerOf(d1!)).toBe(u2.id);
    // Losing proposal A copy is released (a2 remains U3), D copy stays with U1.
    expect(await locked(a2!)).toBe(false);
    expect(await ownerOf(a2!)).toBe(u3.id);
    expect(await ownerOf(d2!)).toBe(u1.id);

    const proposalStatuses = await sql!`
      SELECT id, status FROM trade_request_proposals
      WHERE request_id = ${requestId}::uuid ORDER BY status`;
    expect(proposalStatuses.map((row) => row.status).sort()).toEqual(["lost", "won"]);

    // Accepted proposer user can be deleted: completion CHECK does not require accepted_by_user_id.
    await sql!`DELETE FROM users WHERE id = ${u2.id}::uuid`;
    const requestRow = await sql!`SELECT status, accepted_by_user_id FROM trade_requests WHERE id = ${requestId}::uuid`;
    expect(requestRow[0].status).toBe("completed");
    expect(requestRow[0].accepted_by_user_id).toBeNull();

    const replay = await acceptTradeRequestProposal({
      twitchUserId: u1.twitch,
      requestId,
      proposalId: prop2.proposalId,
      requestIdempotency: acceptKey,
    });
    expect(replay.kind).toBe("ok");
    if (replay.kind === "ok") expect(replay.data.idempotentReplay).toBe(true);
  });

  it("open: proposal rejected when wanted card is not visible to requester", async () => {
    const u1 = await newUser("vis-u1");
    const u2 = await newUser("vis-u2");
    await giveCopies(u2, A, 1);
    await giveCopies(u2, E, 1);
    // Private streamer: no owned card by u1 and show_unowned_cards=false.
    const privStreamer = randomUUID();
    const privCard = randomUUID();
    await sql!`
      INSERT INTO streamers (id, twitch_user_id, twitch_username, twitch_display_name,
        trade_enabled, cross_channel_trade_enabled, show_unowned_cards)
      VALUES (${privStreamer}::uuid, ${`trq-vis-${privStreamer.slice(0, 8)}`}, ${`trq-vis-${privStreamer.slice(0, 8)}`}, 'Private', true, true, false)`;
    await sql!`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
      VALUES (${privCard}::uuid, ${privStreamer}::uuid, 'Secret', 'common', 0.1, true)`;

    const { createTradeRequest, createTradeRequestProposal } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const rejected = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId: created.request.id,
      wantedCardId: privCard,
      requestIdempotency: randomUUID(),
    });
    expect(rejected).toEqual({ kind: "error", code: "TRADE_WANTED_CARD_UNAVAILABLE" });
  });

  it("cancel and withdraw release candidate/proposal copies", async () => {
    const u1 = await newUser("cancel-u1");
    const u2 = await newUser("cancel-u2");
    const [b1] = await giveCopies(u1, B, 1);
    const [a1] = await giveCopies(u2, A, 1);
    await giveCopies(u1, C, 1);

    const {
      createTradeRequest,
      createTradeRequestProposal,
      cancelTradeRequest,
      withdrawTradeRequestProposal,
    } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    expect(await cancelTradeRequest({ twitchUserId: u2.twitch, requestId })).toEqual({
      kind: "error",
      code: "TRADE_REQUEST_NOT_FOUND",
    });
    expect(await cancelTradeRequest({ twitchUserId: u1.twitch, requestId })).toEqual({
      kind: "ok",
      id: requestId,
    });
    expect(await locked(b1!)).toBe(false);
    expect(await cancelTradeRequest({ twitchUserId: u1.twitch, requestId })).toEqual({
      kind: "error",
      code: "TRADE_REQUEST_NOT_OPEN",
    });

    // Withdraw proposal releases its offered copy.
    const open = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [],
      requestId: randomUUID(),
    });
    if (open.kind !== "ok") throw new Error("open create failed");
    const proposal = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId: open.request.id,
      wantedCardId: B,
      requestIdempotency: randomUUID(),
    });
    if (proposal.kind !== "ok") throw new Error("proposal failed");
    expect(await locked(a1!)).toBe(true);
    const withdrawn = await withdrawTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId: open.request.id,
      proposalId: proposal.proposalId,
    });
    expect(withdrawn).toEqual({ kind: "ok", proposalId: proposal.proposalId });
    expect(await locked(a1!)).toBe(false);
    const replay = await withdrawTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId: open.request.id,
      proposalId: proposal.proposalId,
    });
    expect(replay).toEqual({ kind: "ok", proposalId: proposal.proposalId });
  });

  it("candidate and proposal copies are excluded from existing trade accept", async () => {
    const u1 = await newUser("lock-u1");
    const u2 = await newUser("lock-u2");
    const [b1] = await giveCopies(u1, B, 1);
    await giveCopies(u2, A, 2);
    await giveCopies(u2, C, 1);

    const { createTradeRequest } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    expect(await locked(b1!)).toBe(true);

    // u2 offers A wanting B; accepting would need u1's only B copy which is locked.
    const offerRows = await sql!`
      SELECT create_trade_offer(${u2.twitch}::text, ${A}::uuid, 1::smallint, ${B}::uuid, 1::smallint, ${randomUUID()}::uuid) AS result`;
    const offer = offerRows[0].result as { success: boolean; offer?: { id: string } };
    expect(offer.success).toBe(true);
    expect(offer.offer?.id).toBeTruthy();
    const acceptRows = await sql!`
      SELECT accept_trade_offer(${u1.twitch}::text, ${offer.offer!.id}::uuid, ${randomUUID()}::uuid, 1::smallint, 1::smallint) AS result`;
    const accepted = acceptRows[0].result as { success: boolean; error?: string };
    expect(accepted).toEqual({ success: false, error: "CARD_NOT_OWNED" });
  });

  it("only one of two concurrent choice accepts succeeds", async () => {
    const u1 = await newUser("race-u1");
    const u2 = await newUser("race-u2");
    const u3 = await newUser("race-u3");
    await giveCopies(u1, B, 1);
    await giveCopies(u1, C, 1);
    const [a2] = await giveCopies(u2, A, 1);
    const [a3] = await giveCopies(u3, A, 1);

    const { createTradeRequest, acceptTradeRequestChoice } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }, { cardId: C, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;

    const [r2, r3] = await Promise.all([
      acceptTradeRequestChoice({
        twitchUserId: u2.twitch,
        requestId,
        chosenPosition: 1,
        requestIdempotency: randomUUID(),
      }),
      acceptTradeRequestChoice({
        twitchUserId: u3.twitch,
        requestId,
        chosenPosition: 2,
        requestIdempotency: randomUUID(),
      }),
    ]);
    const successes = [r2, r3].filter((result) => result.kind === "ok");
    expect(successes).toHaveLength(1);
    expect([r2, r3].some((result) => result.kind === "error")).toBe(true);
    // Only one of the two A copies moved to u1; loser keeps their copy.
    const aOwners = await Promise.all([ownerOf(a2!), ownerOf(a3!)]);
    expect(aOwners.filter((owner) => owner === u1.id)).toHaveLength(1);
  });

  it("detail visibility: hidden candidates or disabled channel deny third parties but keep parties", async () => {
    const u1 = await newUser("hiddendetail-u1");
    const u2 = await newUser("hiddendetail-u2");
    const privStreamer = randomUUID();
    const privA = randomUUID();
    const privB = randomUUID();
    const privKey = `${USER_PREFIX}priv-${privStreamer.slice(0, 8)}`;
    await sql!`
      INSERT INTO streamers (id, twitch_user_id, twitch_username, twitch_display_name,
        trade_enabled, cross_channel_trade_enabled, show_unowned_cards)
      VALUES (${privStreamer}::uuid, ${privKey}, ${privKey}, 'Private Detail', true, true, false)`;
    await sql!`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
      VALUES (${privA}::uuid, ${privStreamer}::uuid, 'Private A', 'common', 0.1, true),
             (${privB}::uuid, ${privStreamer}::uuid, 'Private B', 'common', 0.1, true)`;
    await giveCopies(u1, privA, 1);
    await giveCopies(u1, privB, 1);
    await giveCopies(u1, B, 1);

    const { createTradeRequest, getTradeRequestDetail, cancelTradeRequest } =
      await import("@/lib/trade-requests");
    const hidden = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: privA,
      choices: [{ cardId: privB, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (hidden.kind !== "ok") throw new Error("hidden create failed");
    // 第三者は非公開カードの募集詳細を取得できない（募集主は取得できる）。
    expect(await getTradeRequestDetail({ requestId: hidden.request.id, twitchUserId: u2.twitch }))
      .toBeNull();
    expect(await getTradeRequestDetail({ requestId: hidden.request.id })).toBeNull();
    expect(
      (await getTradeRequestDetail({ requestId: hidden.request.id, twitchUserId: u1.twitch }))
        ?.request.id,
    ).toBe(hidden.request.id);

    // チャネルのトレード設定をオフにすると、公開カードの募集でも第三者は見えない。
    const publicRequest = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [{ cardId: B, quantity: 1 }],
      requestId: randomUUID(),
    });
    if (publicRequest.kind !== "ok") throw new Error("public create failed");
    expect(
      (await getTradeRequestDetail({
        requestId: publicRequest.request.id,
        twitchUserId: u2.twitch,
      }))?.request.id,
    ).toBe(publicRequest.request.id);
    await sql!`UPDATE streamers SET trade_enabled = false WHERE id = ${S1}::uuid`;
    try {
      expect(
        await getTradeRequestDetail({
          requestId: publicRequest.request.id,
          twitchUserId: u2.twitch,
        }),
      ).toBeNull();
      expect(
        (await getTradeRequestDetail({
          requestId: publicRequest.request.id,
          twitchUserId: u1.twitch,
        }))?.request.id,
      ).toBe(publicRequest.request.id);
    } finally {
      await sql!`UPDATE streamers SET trade_enabled = true WHERE id = ${S1}::uuid`;
    }

    // キャンセル済みの募集は当事者以外に見えない。
    expect(
      await cancelTradeRequest({
        twitchUserId: u1.twitch,
        requestId: publicRequest.request.id,
      }),
    ).toEqual({ kind: "ok", id: publicRequest.request.id });
    expect(
      await getTradeRequestDetail({
        requestId: publicRequest.request.id,
        twitchUserId: u2.twitch,
      }),
    ).toBeNull();
    expect(
      (await getTradeRequestDetail({
        requestId: publicRequest.request.id,
        twitchUserId: u1.twitch,
      }))?.request.status,
    ).toBe("cancelled");
  });

  it("deleting a proposal's wanted card cancels only that proposal, not the request", async () => {
    const u1 = await newUser("delb-u1");
    const u2 = await newUser("delb-u2");
    const u3 = await newUser("delb-u3");
    await giveCopies(u1, D, 1);
    await giveCopies(u1, E, 1);
    const [a2] = await giveCopies(u2, A, 1);
    const [a3] = await giveCopies(u3, A, 1);
    const extraCard = randomUUID();
    await sql!`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
      VALUES (${extraCard}::uuid, ${S2}::uuid, 'Delete Me', 'common', 0.1, true)`;
    await giveCopies(u1, extraCard, 1);

    const {
      createTradeRequest,
      createTradeRequestProposal,
      acceptTradeRequestProposal,
      getTradeRequestDetail,
    } = await import("@/lib/trade-requests");
    const created = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [],
      requestId: randomUUID(),
    });
    if (created.kind !== "ok") throw new Error("create failed");
    const requestId = created.request.id;
    const p2 = await createTradeRequestProposal({
      twitchUserId: u2.twitch,
      requestId,
      wantedCardId: extraCard,
      requestIdempotency: randomUUID(),
    });
    if (p2.kind !== "ok") throw new Error("proposal 2 failed");
    const p3 = await createTradeRequestProposal({
      twitchUserId: u3.twitch,
      requestId,
      wantedCardId: D,
      requestIdempotency: randomUUID(),
    });
    if (p3.kind !== "ok") throw new Error("proposal 3 failed");

    // Delete only the wanted card B of p2. Deleting cards may cascade user_cards;
    // remove the copies first so the test focuses on the proposal handling.
    await sql!`DELETE FROM user_cards WHERE card_id = ${extraCard}::uuid`;
    await sql!`DELETE FROM cards WHERE id = ${extraCard}::uuid`;

    const result = await acceptTradeRequestProposal({
      twitchUserId: u1.twitch,
      requestId,
      proposalId: p2.proposalId,
      requestIdempotency: randomUUID(),
    });
    expect(result).toEqual({ kind: "error", code: "PROPOSAL_INVALID" });
    const rows = await sql!`
      SELECT status FROM trade_requests WHERE id = ${requestId}::uuid`;
    expect(rows[0].status).toBe("open");
    const proposals = await sql!`
      SELECT id, status FROM trade_request_proposals WHERE request_id = ${requestId}::uuid`;
    expect(proposals.find((row) => row.id === p2.proposalId)?.status).toBe("cancelled");
    expect(proposals.find((row) => row.id === p3.proposalId)?.status).toBe("active");
    // Other proposal is still acceptable.
    const detail = await getTradeRequestDetail({ requestId, twitchUserId: u1.twitch });
    expect(detail?.proposals.some((proposal) => proposal.id === p3.proposalId)).toBe(true);
    expect(await ownerOf(a2!)).toBe(u2.id);
    expect(await ownerOf(a3!)).toBe(u3.id);
    const accepted = await acceptTradeRequestProposal({
      twitchUserId: u1.twitch,
      requestId,
      proposalId: p3.proposalId,
      requestIdempotency: randomUUID(),
    });
    expect(accepted.kind).toBe("ok");
  });

  it("active requests/proposals stay visible even when more than 50 ended rows exist", async () => {
    const u1 = await newUser("order-u1");
    const u2 = await newUser("order-u2");
    const u3 = await newUser("order-u3");
    await giveCopies(u1, D, 1);
    const [a2] = await giveCopies(u2, A, 1);
    const [a3] = await giveCopies(u3, A, 1);

    const { createTradeRequest, createTradeRequestProposal, getTradeRequestDetail, listMyTradeRequests } =
      await import("@/lib/trade-requests");
    const open = await createTradeRequest({
      twitchUserId: u1.twitch,
      wantedCardId: A,
      choices: [],
      requestId: randomUUID(),
    });
    if (open.kind !== "ok") throw new Error("open create failed");
    const active = await createTradeRequestProposal({
      twitchUserId: u3.twitch,
      requestId: open.request.id,
      wantedCardId: D,
      requestIdempotency: randomUUID(),
    });
    if (active.kind !== "ok") throw new Error("active proposal failed");

    // Insert 60 older-ended-looking (but newer created_at) withdrawn proposals
    // after the active one, which used to push the active proposal out of the
    // limit(50) result.
    for (let i = 0; i < 60; i += 1) {
      await sql!`
        INSERT INTO trade_request_proposals (
          request_id, proposer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
          offered_card_snapshot, wanted_card_id, wanted_streamer_id, wanted_card_snapshot,
          status, request_idempotency, created_at, updated_at
        ) VALUES (
          ${open.request.id}::uuid, ${u2.id}::uuid, ${a2!}::uuid, ${A}::uuid, ${S1}::uuid,
          '{"name":"Card A","rarity":"common","imageUrl":null}'::jsonb,
          ${D}::uuid, ${S2}::uuid, '{"name":"Card D","rarity":"common","imageUrl":null}'::jsonb,
          'withdrawn', ${randomUUID()}::uuid, now() + make_interval(secs => ${100 + i}), now()
        )`;
    }
    const detail = await getTradeRequestDetail({
      requestId: open.request.id,
      twitchUserId: u1.twitch,
    });
    expect(detail?.proposals.some((proposal) => proposal.id === active.proposalId)).toBe(true);
    expect(detail?.proposals).toHaveLength(50);

    // listMyTradeRequests for the proposer also keeps the active proposal ahead
    // of 60 newer withdrawn own proposals.
    for (let i = 0; i < 60; i += 1) {
      await sql!`
        INSERT INTO trade_request_proposals (
          request_id, proposer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
          offered_card_snapshot, wanted_card_id, wanted_streamer_id, wanted_card_snapshot,
          status, request_idempotency, created_at, updated_at
        ) VALUES (
          ${open.request.id}::uuid, ${u3.id}::uuid, ${a3!}::uuid, ${A}::uuid, ${S1}::uuid,
          '{"name":"Card A","rarity":"common","imageUrl":null}'::jsonb,
          ${D}::uuid, ${S2}::uuid, '{"name":"Card D","rarity":"common","imageUrl":null}'::jsonb,
          'withdrawn', ${randomUUID()}::uuid, now() + make_interval(secs => ${200 + i}), now()
        )`;
    }
    const mineU3 = await listMyTradeRequests(u3.twitch);
    expect(mineU3.proposals.some((proposal) => proposal.id === active.proposalId)).toBe(true);
    expect(mineU3.proposals).toHaveLength(50);

    // Own open request stays first even with 60 newer cancelled requests.
    for (let i = 0; i < 60; i += 1) {
      await sql!`
        INSERT INTO trade_requests (
          requester_user_id, wanted_card_id, wanted_streamer_id, wanted_card_snapshot,
          mode, request_id, status, created_at, updated_at
        ) VALUES (
          ${u1.id}::uuid, ${A}::uuid, ${S1}::uuid, '{"name":"Card A","rarity":"common","imageUrl":null}'::jsonb,
          'open', ${randomUUID()}::uuid, 'cancelled', now() + make_interval(secs => ${300 + i}), now()
        )`;
    }
    const mineU1 = await listMyTradeRequests(u1.twitch);
    expect(mineU1.requests.some((request) => request.id === open.request.id)).toBe(true);
  });

  it("concurrent candidate-copy locking does not double-lock a new copy", async () => {
    const u1 = await newUser("raceqty-u1");
    const [b1] = await giveCopies(u1, B, 1);
    const [c1] = await giveCopies(u1, C, 1);
    // B1 is already listed in a committed open offer (so it is not a free candidate).
    const listed = await sql!`
      SELECT public.create_trade_offer(
        ${u1.twitch}::text, ${B}::uuid, 1::smallint, ${A}::uuid, 1::smallint, ${randomUUID()}::uuid
      ) AS result`;
    expect(listed[0].result).toMatchObject({ success: true });
    expect(await locked(b1!)).toBe(true);

    // T3 holds a row lock on C1 (simulating an uncommitted listing of C).
    const conn3 = await sql!.reserve();
    const conn1 = await sql!.reserve();
    const conn2 = await sql!.reserve();
    let t1Promise: Promise<unknown> | null = null;
    try {
      await conn3`BEGIN`;
      await conn3`SELECT 1 FROM user_cards WHERE id = ${c1!}::uuid FOR UPDATE`;

      const pid1Rows = await conn1`SELECT pg_backend_pid() AS pid`;
      const pid1 = Number(pid1Rows[0].pid);
      // T1 creates a choice request B×1, C×1. Its first lock blocks on C1.
      t1Promise = conn1`
        SELECT public.create_trade_request(
          ${u1.twitch}::text, ${A}::uuid,
          ARRAY[${B}::uuid, ${C}::uuid], ARRAY[1, 1]::smallint[],
          ${randomUUID()}::uuid
        ) AS result`.then((rows) => rows[0].result as { success: boolean; error?: string });
      // Swallow potential early rejection until awaited below.
      void t1Promise.catch(() => {});
      await waitForLockWait(pid1);

      // A new free copy X of B arrives while T1 is parked on the C1 lock.
      const xRows = await sql!`
        INSERT INTO user_cards (user_id, card_id, obtained_at)
        VALUES (${u1.id}::uuid, ${B}::uuid, now())
        RETURNING id`;
      const xId = xRows[0].id as string;

      // T2 starts listing X (locks X FOR UPDATE; the offer row is uncommitted).
      await conn2`BEGIN`;
      const pid2Rows = await conn2`SELECT pg_backend_pid() AS pid`;
      const pid2 = Number(pid2Rows[0].pid);
      const t2Listing = await conn2`
        SELECT public.create_trade_offer(
          ${u1.twitch}::text, ${B}::uuid, 1::smallint, ${A}::uuid, 1::smallint, ${randomUUID()}::uuid
        ) AS result`;
      expect(t2Listing[0].result).toMatchObject({ success: true });

      // Release T3: T1 resumes, sees X as free in the fresh snapshot, selects it,
      // then blocks on the re-lock of X held by T2.
      await conn3`COMMIT`;
      await waitForLockWait(pid1, pid2);
      await conn2`COMMIT`;

      const result = await t1Promise;
      expect(result).toEqual({ success: false, error: "NOT_ENOUGH_CARDS" });
      // X is locked only by T2's open offer; no request/choices were written.
      expect(await locked(xId)).toBe(true);
      const offers = await sql!`
        SELECT count(*)::int AS n FROM trade_offers
        WHERE offered_user_card_id = ${xId}::uuid AND status = 'open'`;
      expect(offers[0].n).toBe(1);
      const choices = await sql!`
        SELECT count(*)::int AS n FROM trade_request_choices
        WHERE user_card_id = ${xId}::uuid`;
      expect(choices[0].n).toBe(0);
      const requests = await sql!`
        SELECT count(*)::int AS n FROM trade_requests
        WHERE requester_user_id = ${u1.id}::uuid`;
      expect(requests[0].n).toBe(0);
    } finally {
      // Release the held row locks first so a still-blocked T1 can finish;
      // rolling back conn1 while it waits would stall until the test timeout.
      await conn3`ROLLBACK`.catch(() => {});
      await conn2`ROLLBACK`.catch(() => {});
      await conn1`ROLLBACK`.catch(() => {});
      conn1.release();
      conn2.release();
      conn3.release();
      if (t1Promise) await t1Promise.catch(() => {});
    }
  });
});
