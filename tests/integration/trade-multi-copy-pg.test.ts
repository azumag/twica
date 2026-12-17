// Real-PostgreSQL contract test for multi-copy trade listings (1〜200 offered
// copies on regular offers and auctions), 20261211000000_trade_multi_copy_listing.sql.
// Design: tasks/plans/trade-multi-copy-listing.md §5.2.
//
// The new RPCs are called with raw SQL: this suite pins the database contract,
// including the old signatures that the currently deployed app (and a rolled
// back one) keeps calling, so it must not depend on how src/lib/trade*.ts call
// them. The one app function used here (listTradeableOwnedCopies) checks that
// the current app already sees the extra copies as locked.
//
// Time boundaries are produced by moving ends_at / selection_deadline of a row
// into the past (the RPCs read clock_timestamp(), so nothing waits).
//
// Each test creates its own users and copies (twitch ids prefixed with "tmc-"),
// so tests are independent; the channel and card definitions are seeded once.
// Dedicated disposable PostgreSQL only (same policy as trade-auction-pg.test.ts).
// Without TRADE_TEST_DATABASE_URL the suite is skipped.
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

const sql = url ? postgres(url, { max: 4, onnotice: () => {} }) : null;
if (sql) handle.current = { db: drizzle(sql, { schema }), sql };

// Deterministic ids for the shared seed (prefix 7e200000… is reserved for this suite).
const id = (n: number) => `7e200000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const STREAMER = id(1);
const MAIN = id(11);
const COIN = id(12);
const GEM = id(13);
const USER_PREFIX = "tmc-";

/** The union of the keys returned by the trade RPCs used here. */
type RpcResult = {
  success: boolean;
  error?: string;
  idempotentReplay?: boolean;
  offer?: { id: string; offered_user_card_id: string; offered_quantity: number; wanted_quantity: number };
  auction?: { id: string; offered_user_card_id: string; offered_quantity: number };
  bid?: { id: string };
  offeredUserCardIds?: string[];
  receivedUserCardId?: string;
  receivedUserCardIds?: string[];
  givenUserCardId?: string;
  givenUserCardIds?: string[];
  offeredQuantity?: number;
  quantity?: number;
};

type User = { twitch: string; id: string };

/** uuid text order equals PostgreSQL uuid order, so this matches ORDER BY id. */
const sorted = (ids: string[]) => [...ids].sort();

async function cleanup() {
  if (!sql) return;
  const users = sql`SELECT id FROM users WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}`;
  // The extra-copy rows go with their parent listing (ON DELETE CASCADE).
  await sql`DELETE FROM trade_auctions WHERE seller_user_id IN (${users})`;
  await sql`DELETE FROM trade_auction_bids WHERE bidder_user_id IN (${users})`;
  await sql`DELETE FROM trade_offers WHERE offerer_user_id IN (${users}) OR accepted_by_user_id IN (${users})`;
  await sql`DELETE FROM user_cards WHERE user_id IN (${users})`;
  await sql`DELETE FROM users WHERE twitch_user_id LIKE ${`${USER_PREFIX}%`}`;
  await sql`DELETE FROM cards WHERE streamer_id = ${STREAMER}`;
  await sql`DELETE FROM streamers WHERE id = ${STREAMER}`;
}

async function seed() {
  const s = sql!;
  await s`
    INSERT INTO streamers (
      id, twitch_user_id, twitch_username, twitch_display_name,
      trade_enabled, cross_channel_trade_enabled, show_unowned_cards,
      show_unowned_card_details, show_unowned_card_name, show_unowned_card_image,
      show_unowned_card_description
    ) VALUES (
      ${STREAMER}, 'tmc-streamer', 'tmc-streamer', 'TMC streamer',
      true, true, true, true, true, true, true
    )`;
  for (const [cardId, name] of [[MAIN, "Main"], [COIN, "Coin"], [GEM, "Gem"]]) {
    await s`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
      VALUES (${cardId}, ${STREAMER}, ${name}, 'common', 0.1, true)`;
  }
}

async function newUser(label: string): Promise<User> {
  const twitch = `${USER_PREFIX}${label}-${randomUUID().slice(0, 8)}`;
  const rows = await sql!`
    INSERT INTO users (twitch_user_id, twitch_username, twitch_display_name)
    VALUES (${twitch}, ${twitch}, ${label}) RETURNING id`;
  return { twitch, id: rows[0].id as string };
}

/** `n` copies of `cardId` for `userId`, returned oldest first. */
async function giveCopies(userId: string, cardId: string, n: number): Promise<string[]> {
  const rows = await sql!`
    WITH inserted AS (
      INSERT INTO user_cards (user_id, card_id, obtained_at)
      SELECT ${userId}::uuid, ${cardId}::uuid, now() - make_interval(secs => 1000 + ${n}::int - g)
      FROM generate_series(1, ${n}::int) AS g
      RETURNING id, obtained_at
    )
    SELECT id FROM inserted ORDER BY obtained_at, id`;
  return rows.map((row) => row.id as string);
}

async function ownedCount(userCardIds: string[], userId: string): Promise<number> {
  const rows = await sql!`
    SELECT count(*)::int AS n FROM user_cards
    WHERE id IN ${sql!(userCardIds)} AND user_id = ${userId}`;
  return rows[0].n as number;
}

async function lockedCount(userCardIds: string[]): Promise<number> {
  const rows = await sql!`
    SELECT count(*)::int AS n FROM user_cards
    WHERE id IN ${sql!(userCardIds)} AND public.trade_copy_locked(id)`;
  return rows[0].n as number;
}

async function offerExtraCopies(offerId: string): Promise<string[]> {
  const rows = await sql!`
    SELECT user_card_id FROM trade_offer_extra_copies WHERE offer_id = ${offerId} ORDER BY user_card_id`;
  return rows.map((row) => row.user_card_id as string);
}

async function auctionExtraCopies(auctionId: string): Promise<string[]> {
  const rows = await sql!`
    SELECT user_card_id FROM trade_auction_extra_copies WHERE auction_id = ${auctionId} ORDER BY user_card_id`;
  return rows.map((row) => row.user_card_id as string);
}

async function offerStatus(offerId: string): Promise<string> {
  const rows = await sql!`SELECT status FROM trade_offers WHERE id = ${offerId}`;
  return rows[0].status as string;
}

async function listingCount(userId: string): Promise<number> {
  const rows = await sql!`
    SELECT (SELECT count(*) FROM trade_offers WHERE offerer_user_id = ${userId})::int
         + (SELECT count(*) FROM trade_auctions WHERE seller_user_id = ${userId})::int AS n`;
  return rows[0].n as number;
}

/** Bidding ended a minute ago; the selection window is still open. */
async function endBidding(auctionId: string) {
  await sql!`
    UPDATE trade_auctions
    SET ends_at = clock_timestamp() - interval '1 minute',
        selection_deadline = clock_timestamp() + interval '1 hour'
    WHERE id = ${auctionId}`;
}

/** Both the bidding and the selection window are over (the auction lapsed). */
async function endSelection(auctionId: string) {
  await sql!`
    UPDATE trade_auctions
    SET ends_at = clock_timestamp() - interval '2 hours',
        selection_deadline = clock_timestamp() - interval '1 minute'
    WHERE id = ${auctionId}`;
}

// --- RPC calls ---------------------------------------------------------------

async function createOffer(
  user: User,
  offeredCardId: string,
  offeredQuantity: number,
  wantedCardId: string,
  wantedQuantity = 1,
  requestId: string = randomUUID(),
) {
  const rows = await sql!`
    SELECT create_trade_offer(
      ${user.twitch}::text, ${offeredCardId}::uuid, ${offeredQuantity}::smallint,
      ${wantedCardId}::uuid, ${wantedQuantity}::smallint, ${requestId}::uuid
    ) AS result`;
  return rows[0].result as RpcResult;
}

async function createOfferOk(
  user: User,
  offeredCardId: string,
  offeredQuantity: number,
  wantedCardId: string,
  wantedQuantity = 1,
) {
  const result = await createOffer(user, offeredCardId, offeredQuantity, wantedCardId, wantedQuantity);
  if (!result.success) throw new Error(`create offer failed: ${result.error}`);
  return result.offer!.id;
}

/** New 5-argument accept: the acceptor states both quantities. */
async function accept(user: User, offerId: string, wanted: number, offered: number, requestId: string = randomUUID()) {
  const rows = await sql!`
    SELECT accept_trade_offer(
      ${user.twitch}::text, ${offerId}::uuid, ${requestId}::uuid, ${wanted}::smallint, ${offered}::smallint
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** Old 4-argument accept (currently deployed app). */
async function accept4(user: User, offerId: string, wanted: number) {
  const rows = await sql!`
    SELECT accept_trade_offer(
      ${user.twitch}::text, ${offerId}::uuid, ${randomUUID()}::uuid, ${wanted}::smallint
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** Oldest 3-argument accept. */
async function accept3(user: User, offerId: string) {
  const rows = await sql!`
    SELECT accept_trade_offer(${user.twitch}::text, ${offerId}::uuid, ${randomUUID()}::uuid) AS result`;
  return rows[0].result as RpcResult;
}

/** New 5-argument create (card + quantity). */
async function createAuction(user: User, cardId: string, quantity: number, requestId: string = randomUUID()) {
  const rows = await sql!`
    SELECT create_trade_auction(
      ${user.twitch}::text, ${cardId}::uuid, ${quantity}::smallint, 24::integer, ${requestId}::uuid
    ) AS result`;
  return rows[0].result as RpcResult;
}

async function createAuctionOk(user: User, cardId: string, quantity: number) {
  const result = await createAuction(user, cardId, quantity);
  if (!result.success) throw new Error(`create auction failed: ${result.error}`);
  return result.auction!.id;
}

/** Old 4-argument create (one specific copy). */
async function createAuctionByCopy(user: User, userCardId: string) {
  const rows = await sql!`
    SELECT create_trade_auction(
      ${user.twitch}::text, ${userCardId}::uuid, 24::integer, ${randomUUID()}::uuid
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** New 6-argument bid: the bidder states how many copies the auction offers. */
async function bid(user: User, auctionId: string, cardId: string, quantity: number, expectedOffered: number) {
  const rows = await sql!`
    SELECT place_trade_auction_bid(
      ${user.twitch}::text, ${auctionId}::uuid, ${cardId}::uuid, ${quantity}::smallint,
      ${randomUUID()}::uuid, ${expectedOffered}::smallint
    ) AS result`;
  return rows[0].result as RpcResult;
}

async function bidOk(user: User, auctionId: string, cardId: string, quantity: number, expectedOffered: number) {
  const result = await bid(user, auctionId, cardId, quantity, expectedOffered);
  if (!result.success) throw new Error(`bid failed: ${result.error}`);
  return result.bid!.id;
}

/** Old 5-argument bid. */
async function bid5(user: User, auctionId: string, cardId: string, quantity: number) {
  const rows = await sql!`
    SELECT place_trade_auction_bid(
      ${user.twitch}::text, ${auctionId}::uuid, ${cardId}::uuid, ${quantity}::smallint, ${randomUUID()}::uuid
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** New 5-argument settle. */
async function settle(
  user: User,
  auctionId: string,
  bidId: string,
  expectedOffered: number,
  requestId: string = randomUUID(),
) {
  const rows = await sql!`
    SELECT settle_trade_auction(
      ${user.twitch}::text, ${auctionId}::uuid, ${bidId}::uuid, ${requestId}::uuid, ${expectedOffered}::smallint
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** Old 4-argument settle. */
async function settle4(user: User, auctionId: string, bidId: string, requestId: string = randomUUID()) {
  const rows = await sql!`
    SELECT settle_trade_auction(
      ${user.twitch}::text, ${auctionId}::uuid, ${bidId}::uuid, ${requestId}::uuid
    ) AS result`;
  return rows[0].result as RpcResult;
}

/** INSERT a one-copy offer directly, like the currently deployed app does. */
async function insertOfferDirectly(offererId: string, userCardId: string, offeredCardId: string, wantedCardId: string) {
  const rows = await sql!`
    INSERT INTO trade_offers (
      offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
      wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
    ) VALUES (
      ${offererId}, ${userCardId}, ${offeredCardId}, ${STREAMER}, ${wantedCardId}, ${STREAMER},
      '{"name":"x","rarity":"common","imageUrl":null}'::jsonb,
      '{"name":"y","rarity":"common","imageUrl":null}'::jsonb
    ) RETURNING id`;
  return rows[0].id as string;
}

describe.skipIf(!sql)("multi-copy trade listings on actual PostgreSQL", () => {
  beforeAll(async () => {
    await cleanup();
    await seed();
  });
  afterAll(async () => {
    await cleanup();
    await sql?.end();
  });

  describe("create_trade_offer", () => {
    it("lists the N oldest free copies: the oldest is the representative, the rest are extra copies", async () => {
      const seller = await newUser("seller");
      const copies = await giveCopies(seller.id, MAIN, 5);
      const requestId = randomUUID();

      const created = await createOffer(seller, MAIN, 3, COIN, 2, requestId);
      expect(created).toMatchObject({
        success: true,
        idempotentReplay: false,
        offer: { offered_user_card_id: copies[0], offered_quantity: 3, wanted_quantity: 2 },
      });
      expect(created.offeredUserCardIds).toEqual(sorted(copies.slice(0, 3)));
      expect(await offerExtraCopies(created.offer!.id)).toEqual(sorted(copies.slice(1, 3)));
      expect(await lockedCount(copies)).toBe(3);

      const replay = await createOffer(seller, MAIN, 3, COIN, 2, requestId);
      expect(replay).toMatchObject({ success: true, idempotentReplay: true, offer: { id: created.offer!.id } });
      expect(replay.offeredUserCardIds).toEqual(created.offeredUserCardIds);
      expect(await listingCount(seller.id)).toBe(1);
    });

    it("writes nothing when there are not enough free copies or the input is out of range", async () => {
      const seller = await newUser("seller");
      const copies = await giveCopies(seller.id, MAIN, 3);

      expect(await createOffer(seller, MAIN, 4, COIN)).toMatchObject({ success: false, error: "NOT_ENOUGH_CARDS" });
      expect(await createOffer(seller, MAIN, 0, COIN)).toMatchObject({ success: false, error: "INVALID_QUANTITY" });
      expect(await createOffer(seller, MAIN, 201, COIN)).toMatchObject({ success: false, error: "INVALID_QUANTITY" });
      expect(await createOffer(seller, MAIN, 1, COIN, 11)).toMatchObject({ success: false, error: "INVALID_QUANTITY" });
      expect(await createOffer(seller, MAIN, 1, MAIN)).toMatchObject({ success: false, error: "SAME_CARD" });
      expect(await createAuction(seller, MAIN, 4)).toMatchObject({ success: false, error: "NOT_ENOUGH_CARDS" });
      expect(await createAuction(seller, MAIN, 201)).toMatchObject({ success: false, error: "INVALID_QUANTITY" });

      expect(await listingCount(seller.id)).toBe(0);
      expect(await lockedCount(copies)).toBe(0);
    });

    // The auction RPC is called without a TypeScript precheck, so it alone must
    // keep a non-owner from telling a retired card id from an unknown one.
    it("answers CARD_NOT_OWNED to an auction by a non-owner, whatever the state of the card id", async () => {
      const stranger = await newUser("stranger");
      const retired = id(14);
      await sql!`INSERT INTO cards (id, streamer_id, name, rarity, drop_rate, is_active)
        VALUES (${retired}, ${STREAMER}, 'Retired', 'common', 0.1, false)`;
      const notOwned = { success: false, error: "CARD_NOT_OWNED" };

      for (const cardId of [MAIN, retired, randomUUID()]) {
        expect(await createAuction(stranger, cardId, 1)).toEqual(notOwned);
      }
      expect(await listingCount(stranger.id)).toBe(0);
    });

    it("counts listings, not copies, against the open-listing limit", async () => {
      const seller = await newUser("seller");
      await giveCopies(seller.id, MAIN, 15);

      await createOfferOk(seller, MAIN, 3, COIN);
      for (let i = 0; i < 9; i += 1) await createOfferOk(seller, MAIN, 1, COIN);

      expect(await createOffer(seller, MAIN, 1, COIN)).toMatchObject({ success: false, error: "OFFER_LIMIT" });
      expect(await createAuction(seller, MAIN, 1)).toMatchObject({ success: false, error: "OFFER_LIMIT" });
    });
  });

  describe("copy locks on extra copies", () => {
    it.each(["offer", "auction"] as const)(
      "every other path treats the extra copies of a multi-copy %s as locked",
      async (kind) => {
        const holder = await newUser("holder");
        const coins = await giveCopies(holder.id, COIN, 3);
        let extras: string[];
        if (kind === "offer") {
          extras = await offerExtraCopies(await createOfferOk(holder, COIN, 3, GEM));
        } else {
          extras = await auctionExtraCopies(await createAuctionOk(holder, COIN, 3));
        }
        expect(extras).toHaveLength(2);
        expect(await lockedCount(coins)).toBe(3);

        // The currently deployed listing form (reads trade_copy_locked).
        const { listTradeableOwnedCopies } = await import("@/lib/trade");
        const listed = await listTradeableOwnedCopies(holder.twitch, STREAMER);
        expect(listed.map((copy) => copy.isListed)).toEqual([true, true, true]);

        // Currently deployed app: direct INSERT (trigger) and the by-copy auction.
        await expect(insertOfferDirectly(holder.id, extras[0], COIN, MAIN)).rejects.toThrow("TRADE_CARD_LOCKED");
        expect(await createAuctionByCopy(holder, extras[0])).toMatchObject({
          success: false,
          error: "CARD_ALREADY_LISTED",
        });

        // New creation paths.
        expect(await createOffer(holder, COIN, 1, MAIN)).toMatchObject({ success: false, error: "NOT_ENOUGH_CARDS" });
        expect(await createAuction(holder, COIN, 1)).toMatchObject({ success: false, error: "NOT_ENOUGH_CARDS" });

        // Bidding with, and paying with, those copies.
        const seller = await newUser("seller");
        await giveCopies(seller.id, MAIN, 2);
        const offerId = await createOfferOk(seller, MAIN, 1, COIN);
        const auctionId = await createAuctionOk(seller, MAIN, 1);
        expect(await bid(holder, auctionId, COIN, 1, 1)).toMatchObject({ success: false, error: "NOT_ENOUGH_CARDS" });
        expect(await accept(holder, offerId, 1, 1)).toMatchObject({ success: false, error: "CARD_NOT_OWNED" });
        expect(await ownedCount(coins, holder.id)).toBe(3);
      },
    );

    it("releases every copy when an offer or auction is cancelled, or an auction lapses", async () => {
      const seller = await newUser("seller");
      const copies = await giveCopies(seller.id, MAIN, 3);

      const offerId = await createOfferOk(seller, MAIN, 3, COIN);
      expect(await lockedCount(copies)).toBe(3);
      await sql!`UPDATE trade_offers SET status = 'cancelled' WHERE id = ${offerId}`;
      expect(await lockedCount(copies)).toBe(0);

      const cancelled = await createAuctionOk(seller, MAIN, 3);
      expect(await lockedCount(copies)).toBe(3);
      await sql!`SELECT cancel_trade_auction(${seller.twitch}::text, ${cancelled}::uuid)`;
      expect(await lockedCount(copies)).toBe(0);

      const lapsed = await createAuctionOk(seller, MAIN, 3);
      expect(await lockedCount(copies)).toBe(3);
      await endSelection(lapsed);
      expect(await lockedCount(copies)).toBe(0);
    });
  });

  describe("accept_trade_offer with N offered and M wanted copies", () => {
    it.each([
      [200, 10],
      [3, 1],
      [1, 10],
    ])("moves %i offered and %i wanted copies in both directions", async (n, m) => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const offered = await giveCopies(offerer.id, MAIN, n);
      // One spare copy: exactly m (the oldest) must move.
      const wanted = await giveCopies(acceptor.id, COIN, m + 1);
      const offerId = await createOfferOk(offerer, MAIN, n, COIN, m);
      const requestId = randomUUID();

      const result = await accept(acceptor, offerId, m, n, requestId);
      expect(result).toMatchObject({ success: true, offeredQuantity: n, idempotentReplay: false });
      expect(result.receivedUserCardIds).toEqual(sorted(offered));
      expect(sorted(result.givenUserCardIds!)).toEqual(sorted(wanted.slice(0, m)));
      expect(await ownedCount(offered, acceptor.id)).toBe(n);
      expect(await ownedCount(wanted.slice(0, m), offerer.id)).toBe(m);
      expect(await ownedCount([wanted[m]], acceptor.id)).toBe(1);
      expect(await lockedCount(offered)).toBe(0);
      expect(await offerStatus(offerId)).toBe("completed");

      const replay = await accept(acceptor, offerId, m, n, requestId);
      expect(replay).toMatchObject({ success: true, offeredQuantity: n, idempotentReplay: true });
      expect(replay.receivedUserCardIds).toEqual(result.receivedUserCardIds);
      expect(replay).not.toHaveProperty("givenUserCardIds");
    });

    it("moves nothing when either quantity differs from what the acceptor agreed to", async () => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const offered = await giveCopies(offerer.id, MAIN, 3);
      const wanted = await giveCopies(acceptor.id, COIN, 2);
      const offerId = await createOfferOk(offerer, MAIN, 3, COIN, 2);

      expect(await accept(acceptor, offerId, 1, 3)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });
      expect(await accept(acceptor, offerId, 2, 2)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });

      expect(await offerStatus(offerId)).toBe("open");
      expect(await ownedCount(offered, offerer.id)).toBe(3);
      expect(await ownedCount(wanted, acceptor.id)).toBe(2);
    });

    it.each(["deleted", "moved"] as const)(
      "cancels the offer and moves nothing when one extra copy was %s",
      async (how) => {
        const offerer = await newUser("offerer");
        const acceptor = await newUser("acceptor");
        const offered = await giveCopies(offerer.id, MAIN, 3);
        const wanted = await giveCopies(acceptor.id, COIN, 1);
        const offerId = await createOfferOk(offerer, MAIN, 3, COIN);
        const victim = (await offerExtraCopies(offerId))[0];
        if (how === "deleted") {
          await sql!`DELETE FROM user_cards WHERE id = ${victim}`;
        } else {
          const other = await newUser("other");
          await sql!`UPDATE user_cards SET user_id = ${other.id} WHERE id = ${victim}`;
        }

        expect(await accept(acceptor, offerId, 1, 3)).toMatchObject({ success: false, error: "OFFER_INVALID" });

        expect(await offerStatus(offerId)).toBe("cancelled");
        expect(await ownedCount(offered, offerer.id)).toBe(2);
        expect(await ownedCount(wanted, acceptor.id)).toBe(1);
      },
    );

    it("cancels the offer when one of its copies is also held by another listing", async () => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const offered = await giveCopies(offerer.id, MAIN, 3);
      const wanted = await giveCopies(acceptor.id, COIN, 1);
      const offerId = await createOfferOk(offerer, MAIN, 2, COIN);
      const auctionId = await createAuctionOk(offerer, MAIN, 1);
      // No RPC can produce this double hold; write it directly to exercise the
      // defensive check.
      const [shared] = await offerExtraCopies(offerId);
      await sql!`INSERT INTO trade_auction_extra_copies (auction_id, user_card_id) VALUES (${auctionId}, ${shared})`;
      await sql!`UPDATE trade_auctions SET offered_quantity = 2 WHERE id = ${auctionId}`;

      expect(await accept(acceptor, offerId, 1, 2)).toMatchObject({ success: false, error: "OFFER_INVALID" });

      expect(await ownedCount(offered, offerer.id)).toBe(3);
      expect(await ownedCount(wanted, acceptor.id)).toBe(1);
    });
  });

  describe("old signatures (currently deployed app)", () => {
    it("rejects a multi-copy offer without moving anything", async () => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const offered = await giveCopies(offerer.id, MAIN, 2);
      const wanted = await giveCopies(acceptor.id, COIN, 1);
      const offerId = await createOfferOk(offerer, MAIN, 2, COIN);

      expect(await accept4(acceptor, offerId, 1)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });
      expect(await accept3(acceptor, offerId)).toMatchObject({ success: false, error: "OFFER_NOT_OPEN" });

      expect(await offerStatus(offerId)).toBe("open");
      expect(await ownedCount(offered, offerer.id)).toBe(2);
      expect(await ownedCount(wanted, acceptor.id)).toBe(1);
    });

    it.each([
      ["4-argument", (user: User, offerId: string) => accept4(user, offerId, 1)],
      ["3-argument", accept3],
    ])("accepts a single-copy offer through the %s accept", async (_label, oldAccept) => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const [offered] = await giveCopies(offerer.id, MAIN, 1);
      const [wanted] = await giveCopies(acceptor.id, COIN, 1);
      const offerId = await createOfferOk(offerer, MAIN, 1, COIN);

      expect(await oldAccept(acceptor, offerId)).toMatchObject({
        success: true,
        receivedUserCardId: offered,
        givenUserCardId: wanted,
      });
      expect(await ownedCount([offered], acceptor.id)).toBe(1);
      expect(await ownedCount([wanted], offerer.id)).toBe(1);
    });

    it("rejects bids and settlement of a multi-copy auction as AUCTION_NOT_OPEN", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      const offered = await giveCopies(seller.id, MAIN, 2);
      const coins = await giveCopies(bidder.id, COIN, 1);
      const auctionId = await createAuctionOk(seller, MAIN, 2);

      expect(await bid5(bidder, auctionId, COIN, 1)).toMatchObject({ success: false, error: "AUCTION_NOT_OPEN" });
      expect(await lockedCount(coins)).toBe(0);

      const bidId = await bidOk(bidder, auctionId, COIN, 1, 2);
      await endBidding(auctionId);
      expect(await settle4(seller, auctionId, bidId)).toMatchObject({ success: false, error: "AUCTION_NOT_OPEN" });
      expect(await ownedCount(offered, seller.id)).toBe(2);
      expect(await ownedCount(coins, bidder.id)).toBe(1);
    });

    it("runs a single-copy auction through the old create, bid and settle", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      const [offered] = await giveCopies(seller.id, MAIN, 1);
      const [coin] = await giveCopies(bidder.id, COIN, 1);

      const created = await createAuctionByCopy(seller, offered);
      expect(created).toMatchObject({ success: true, auction: { offered_quantity: 1 } });
      const auctionId = created.auction!.id;
      const placed = await bid5(bidder, auctionId, COIN, 1);
      expect(placed).toMatchObject({ success: true });
      await endBidding(auctionId);

      const requestId = randomUUID();
      const settled = await settle4(seller, auctionId, placed.bid!.id, requestId);
      expect(settled).toMatchObject({
        success: true,
        givenUserCardId: offered,
        givenUserCardIds: [offered],
        offeredQuantity: 1,
        quantity: 1,
      });
      expect(await ownedCount([offered], bidder.id)).toBe(1);
      expect(await ownedCount([coin], seller.id)).toBe(1);
      expect(await settle4(seller, auctionId, placed.bid!.id, requestId)).toMatchObject({
        success: true,
        idempotentReplay: true,
      });
    });
  });

  describe("multi-copy auctions", () => {
    it("creates, takes a bid and settles N offered copies for M bid copies", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      const copies = await giveCopies(seller.id, MAIN, 5);
      const coins = await giveCopies(bidder.id, COIN, 3);
      const createRequestId = randomUUID();

      const created = await createAuction(seller, MAIN, 3, createRequestId);
      expect(created).toMatchObject({
        success: true,
        idempotentReplay: false,
        auction: { offered_user_card_id: copies[0], offered_quantity: 3 },
      });
      expect(created.offeredUserCardIds).toEqual(sorted(copies.slice(0, 3)));
      const auctionId = created.auction!.id;
      expect(await auctionExtraCopies(auctionId)).toEqual(sorted(copies.slice(1, 3)));
      expect(await createAuction(seller, MAIN, 3, createRequestId)).toMatchObject({
        success: true,
        idempotentReplay: true,
        auction: { id: auctionId },
      });

      expect(await bid(bidder, auctionId, COIN, 2, 1)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });
      const bidId = await bidOk(bidder, auctionId, COIN, 2, 3);
      await endBidding(auctionId);
      expect(await settle(seller, auctionId, bidId, 1)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });

      const requestId = randomUUID();
      const settled = await settle(seller, auctionId, bidId, 3, requestId);
      expect(settled).toMatchObject({ success: true, quantity: 2, offeredQuantity: 3, idempotentReplay: false });
      expect(settled.givenUserCardIds).toEqual(sorted(copies.slice(0, 3)));
      expect(settled.receivedUserCardIds).toEqual(sorted(coins.slice(0, 2)));
      expect(await ownedCount(copies.slice(0, 3), bidder.id)).toBe(3);
      expect(await ownedCount(copies.slice(3), seller.id)).toBe(2);
      expect(await ownedCount(coins.slice(0, 2), seller.id)).toBe(2);
      expect(await lockedCount([...copies, ...coins])).toBe(0);

      const replay = await settle(seller, auctionId, bidId, 3, requestId);
      expect(replay).toMatchObject({ success: true, offeredQuantity: 3, idempotentReplay: true });
      expect(replay.givenUserCardIds).toEqual(settled.givenUserCardIds);
    });

    it("cannot settle once an extra copy is gone, and lets the bidder withdraw", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      const offered = await giveCopies(seller.id, MAIN, 3);
      const coins = await giveCopies(bidder.id, COIN, 1);
      const auctionId = await createAuctionOk(seller, MAIN, 3);
      const bidId = await bidOk(bidder, auctionId, COIN, 1, 3);
      const [victim] = await auctionExtraCopies(auctionId);
      await sql!`DELETE FROM user_cards WHERE id = ${victim}`;

      // A new bid is refused while the auction is still accepting bids.
      const late = await newUser("late");
      await giveCopies(late.id, COIN, 1);
      expect(await bid(late, auctionId, COIN, 1, 3)).toMatchObject({ success: false, error: "AUCTION_NOT_OPEN" });

      await endBidding(auctionId);
      const reason = await sql!`SELECT trade_auction_bid_unsettleable_reason(${bidId}::uuid) AS reason`;
      expect(reason[0].reason).toBe("AUCTION_BID_INVALID");
      expect(await settle(seller, auctionId, bidId, 3)).toMatchObject({ success: false, error: "AUCTION_BID_INVALID" });
      expect(await ownedCount(offered, seller.id)).toBe(2);
      expect(await ownedCount(coins, bidder.id)).toBe(1);

      const withdrawn = await sql!`SELECT withdraw_trade_auction_bid(${bidder.twitch}::text, ${bidId}::uuid) AS result`;
      expect(withdrawn[0].result).toMatchObject({ success: true });
      expect(await lockedCount(coins)).toBe(0);
    });
  });

  describe("rows without extra copies (created before the migration or by the old app)", () => {
    it("are treated as single-copy offers", async () => {
      const offerer = await newUser("offerer");
      const acceptor = await newUser("acceptor");
      const [offered] = await giveCopies(offerer.id, MAIN, 1);
      await giveCopies(acceptor.id, COIN, 1);
      const offerId = await insertOfferDirectly(offerer.id, offered, MAIN, COIN);

      const rows = await sql!`
        SELECT offered_quantity::int AS quantity, to_jsonb(trade_offer_copy_ids(id)) AS copy_ids
        FROM trade_offers WHERE id = ${offerId}`;
      expect(rows[0]).toMatchObject({ quantity: 1, copy_ids: [offered] });

      expect(await accept(acceptor, offerId, 1, 1)).toMatchObject({
        success: true,
        offeredQuantity: 1,
        receivedUserCardIds: [offered],
      });
    });
  });

  // Design §5.2: the two statements that collect and lock the accept targets
  // must be able to use indexes on user_cards (the largest table). The test
  // database is tiny, so sequential scans are disabled: a plan that still
  // contains one has no usable index path.
  it("collects and locks the accept targets without a sequential scan of user_cards", async () => {
    const owner = await newUser("planner");
    const [first, second] = await giveCopies(owner.id, COIN, 2);
    const ids = `ARRAY['${first}', '${second}']::uuid[]`;
    const plans: string[] = [];

    await sql!.begin(async (tx) => {
      await tx.unsafe("SET LOCAL enable_seqscan = off");
      const collect = await tx.unsafe(`
        EXPLAIN (FORMAT JSON)
        SELECT array_agg(lock_target.id)
        FROM (
          SELECT unnest(${ids}) AS id
          UNION
          SELECT uc.id FROM public.user_cards uc
          WHERE uc.user_id = '${owner.id}' AND uc.card_id = '${COIN}'
            AND NOT public.trade_copy_locked(uc.id)
        ) AS lock_target`);
      const lock = await tx.unsafe(`
        EXPLAIN (FORMAT JSON)
        SELECT 1 FROM public.user_cards WHERE id = ANY (${ids}) ORDER BY id FOR UPDATE`);
      plans.push(JSON.stringify(collect), JSON.stringify(lock));
    });

    expect(plans).toHaveLength(2);
    for (const plan of plans) {
      expect(plan).toContain("user_cards");
      expect(plan).not.toContain("Seq Scan");
    }
  });
  describe("review follow-ups: information-hiding order (20261217120000)", () => {
    // QUANTITY_MISMATCH は非公開オークションの存在確認より後で判定される。
    // expected を振り分けた応答の違いから、ボードに出ないオークションの存在と
    // 出品枚数を探れないことを固定する。
    it("hides a closed auction's quantity behind AUCTION_NOT_OPEN", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      await giveCopies(seller.id, MAIN, 3);
      await giveCopies(bidder.id, COIN, 1);
      const auctionId = await createAuctionOk(seller, MAIN, 3);
      await endBidding(auctionId);
      // 正しい枚数(3)でも間違った枚数(1)でも、応答は AUCTION_NOT_OPEN で同じ。
      expect(await bid(bidder, auctionId, COIN, 1, 1)).toMatchObject({ success: false, error: "AUCTION_NOT_OPEN" });
      expect(await bid(bidder, auctionId, COIN, 1, 3)).toMatchObject({ success: false, error: "AUCTION_NOT_OPEN" });
    });

    it("hides a delisted-card auction's quantity behind AUCTION_NOT_FOUND", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      await giveCopies(seller.id, MAIN, 3);
      await giveCopies(bidder.id, COIN, 1);
      const auctionId = await createAuctionOk(seller, MAIN, 3);
      await sql!`UPDATE cards SET is_active = false WHERE id = ${MAIN}`;
      try {
        expect(await bid(bidder, auctionId, COIN, 1, 1)).toMatchObject({ success: false, error: "AUCTION_NOT_FOUND" });
        expect(await bid(bidder, auctionId, COIN, 1, 3)).toMatchObject({ success: false, error: "AUCTION_NOT_FOUND" });
      } finally {
        await sql!`UPDATE cards SET is_active = true WHERE id = ${MAIN}`;
      }
    });

    it("still reports QUANTITY_MISMATCH for an open auction", async () => {
      const seller = await newUser("seller");
      const bidder = await newUser("bidder");
      await giveCopies(seller.id, MAIN, 3);
      await giveCopies(bidder.id, COIN, 1);
      const auctionId = await createAuctionOk(seller, MAIN, 3);
      expect(await bid(bidder, auctionId, COIN, 1, 1)).toMatchObject({ success: false, error: "QUANTITY_MISMATCH" });
    });

    // create_trade_offer の所有確認はカード定義の判定より前。1枚も持たない利用者には
    // 有効・無効・存在しないカードの区別がつかない(すべて CARD_NOT_OWNED)。
    it("hides card existence and active state from non-owners in create_trade_offer", async () => {
      const nobody = await newUser("nobody");
      await sql!`UPDATE cards SET is_active = false WHERE id = ${GEM}`;
      try {
        expect(await createOffer(nobody, MAIN, 1, COIN)).toMatchObject({ success: false, error: "CARD_NOT_OWNED" });
        expect(await createOffer(nobody, GEM, 1, COIN)).toMatchObject({ success: false, error: "CARD_NOT_OWNED" });
        expect(await createOffer(nobody, randomUUID(), 1, COIN)).toMatchObject({ success: false, error: "CARD_NOT_OWNED" });
      } finally {
        await sql!`UPDATE cards SET is_active = true WHERE id = ${GEM}`;
      }
    });

    it("still reports OFFERED_CARD_INACTIVE to an actual owner", async () => {
      const owner = await newUser("owner");
      await giveCopies(owner.id, GEM, 1);
      await sql!`UPDATE cards SET is_active = false WHERE id = ${GEM}`;
      try {
        expect(await createOffer(owner, GEM, 1, COIN)).toMatchObject({ success: false, error: "OFFERED_CARD_INACTIVE" });
      } finally {
        await sql!`UPDATE cards SET is_active = true WHERE id = ${GEM}`;
      }
    });
  });

});
