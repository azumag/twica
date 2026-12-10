import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import { getTableName, sql as drizzleSql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { getDb } from "@/lib/db/client";
import { cards, tradeOffers } from "@/lib/db/schema";
import { withDbRetry } from "@/lib/db/retry";
import { logger } from "@/lib/logger.server";

// Route prelude for the #2061 boundary test below. The service itself is the
// real module (only the DB is mocked), so that test exercises the exact path
// that used to return 200 for a same-card offer when the client sent an
// uppercase wantedCardId.
const routeMocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  validateCSRFToken: vi.fn(),
  checkRateLimit: vi.fn(),
  validateContentType: vi.fn(),
  recordApiError: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: vi.fn(),
}));
vi.mock("@/lib/session", () => ({ getSession: routeMocks.getSession }));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: routeMocks.validateCSRFToken }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: routeMocks.checkRateLimit,
  getRateLimitIdentifier: vi.fn().mockResolvedValue("user:viewer-1"),
  rateLimits: { tradeWrite: { name: "tradeWrite" }, tradeRead: { name: "tradeRead" } },
}));
vi.mock("@/lib/request-validation", () => ({
  validateContentType: routeMocks.validateContentType,
}));
vi.mock("@/lib/error-handler", () => ({ recordApiError: routeMocks.recordApiError }));
vi.mock("@/lib/logger.server", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
/** Render a captured Drizzle condition/field to parameterized SQL text. */
function render(fragment: unknown) {
  return new PgDialect().sqlToQuery(drizzleSql`${fragment as SQL}`);
}

vi.mock("@/lib/db/retry", () => ({
  withDbRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

interface ResponseStep {
  rows?: Array<Record<string, unknown>>;
  error?: unknown;
}

function createDbMock(config: {
  selects?: ResponseStep[];
  inserts?: ResponseStep[];
  updates?: ResponseStep[];
} = {}) {
  let selectIndex = 0;
  let insertIndex = 0;
  let updateIndex = 0;
  const selectCalls: Array<Record<string, unknown>> = [];
  const insertCalls: Array<Record<string, unknown>> = [];
  const updateCalls: Array<Record<string, unknown>> = [];

  function resolve(step: ResponseStep | undefined) {
    if (step?.error) return Promise.reject(step.error);
    return Promise.resolve(step?.rows ?? []);
  }

  const db: any = {
    select: vi.fn((fields?: Record<string, unknown>) => {
      const call: Record<string, unknown> = { fields };
      selectCalls.push(call);
      const step = (config.selects ?? [])[selectIndex++] ?? { rows: [] };
      const builder: any = {
        from: vi.fn((table) => {
          call.from = table;
          return builder;
        }),
        innerJoin: vi.fn((table, on) => {
          call.innerJoin = { table, on };
          return builder;
        }),
        leftJoin: vi.fn((table, on) => {
          const joins = (call.leftJoins as Array<{ table: unknown; on: unknown }> | undefined) ?? [];
          joins.push({ table, on });
          call.leftJoins = joins;
          return builder;
        }),
        where: vi.fn((where) => {
          call.where = where;
          return builder;
        }),
        orderBy: vi.fn((...orderBy) => {
          call.orderBy = orderBy;
          return builder;
        }),
        limit: vi.fn((limit) => {
          call.limit = limit;
          return builder;
        }),
        offset: vi.fn((offset) => {
          call.offset = offset;
          return builder;
        }),
        then: (onFulfilled: any, onRejected: any) =>
          resolve(step).then(onFulfilled, onRejected),
      };
      return builder;
    }),
    insert: vi.fn((table) => {
      const call: Record<string, unknown> = { table };
      insertCalls.push(call);
      const step = (config.inserts ?? [])[insertIndex++] ?? { rows: [] };
      const builder: any = {
        values: vi.fn((values) => {
          call.values = values;
          return builder;
        }),
        returning: vi.fn(() => resolve(step)),
      };
      return builder;
    }),
    update: vi.fn((table) => {
      const call: Record<string, unknown> = { table };
      updateCalls.push(call);
      const step = (config.updates ?? [])[updateIndex++] ?? { rows: [] };
      const builder: any = {
        set: vi.fn((set) => {
          call.set = set;
          return builder;
        }),
        where: vi.fn((where) => {
          call.where = where;
          return builder;
        }),
        returning: vi.fn(() => resolve(step)),
      };
      return builder;
    }),
  };

  return { db, selectCalls, insertCalls, updateCalls };
}

function primeDb(mock: ReturnType<typeof createDbMock>) {
  vi.mocked(getDb).mockResolvedValue({ db: mock.db, sql: {} } as never);
}

/**
 * Round-trip budget (see "Round-trip budget" in src/lib/trade.ts). Every
 * statement goes through withDbRetry and nothing runs in parallel, so the
 * number of withDbRetry calls equals the number of sequential DB round trips
 * of the call under test. Pinned per API so a regression that re-introduces
 * a follow-up query fails here.
 */
function roundTrips() {
  return vi.mocked(withDbRetry).mock.calls.length;
}

/** Alias names of the LEFT JOINed tables of a captured select. */
function joinedAliases(call: Record<string, unknown>) {
  const joins = (call.leftJoins as Array<{ table: unknown }> | undefined) ?? [];
  return joins.map((join) => getTableName(join.table as never));
}

const OFFER = {
  id: "10000000-0000-4000-8000-000000000001",
  offerer_user_id: "20000000-0000-4000-8000-000000000001",
  offered_user_card_id: "30000000-0000-4000-8000-000000000001",
  offered_card_id: "40000000-0000-4000-8000-000000000001",
  offered_streamer_id: "50000000-0000-4000-8000-000000000001",
  wanted_card_id: "40000000-0000-4000-8000-000000000002",
  wanted_streamer_id: "50000000-0000-4000-8000-000000000001",
  offered_card_snapshot: { name: "Offer", rarity: "rare", imageUrl: "https://example.test/a.png" },
  wanted_card_snapshot: { name: "Want", rarity: "epic", imageUrl: "https://example.test/b.png" },
  offered_quantity: 1,
  wanted_quantity: 1,
  is_cross_channel: false,
  status: "open",
  accepted_by_user_id: null,
  accepted_user_card_id: null,
  completed_at: null,
  request_id: "60000000-0000-4000-8000-000000000001",
  accepted_request_id: null,
  created_at: "2026-10-04T00:00:00.000Z",
  updated_at: "2026-10-04T00:00:00.000Z",
};

/**
 * 読み取り時のマスク（maskTradeCards）は deny-by-default。DB ダブルが
 * 可視性クエリに何も返さない既定では、名前・画像・番号がすべて落ちる。
 * `offer` の等値比較はこの形を使う。
 */
function maskedSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  return { ...snapshot, name: "", imageUrl: null, collectionNumber: null };
}

function maskedOffer<T extends { offered_card_snapshot: Record<string, unknown>; wanted_card_snapshot: Record<string, unknown> }>(
  offer: T,
): T {
  return {
    ...offer,
    offered_card_snapshot: maskedSnapshot(offer.offered_card_snapshot),
    wanted_card_snapshot: maskedSnapshot(offer.wanted_card_snapshot),
  };
}

/**
 * createTradeOffer の ok 応答（offer 行 + ルートが返す DTO スナップショット）。
 * mask が失敗した場合も同じ形（fail-closed）。
 */
function maskedOk(
  offer: { offered_card_snapshot: Record<string, unknown>; wanted_card_snapshot: Record<string, unknown> },
  idempotentReplay: boolean,
): Record<string, unknown> {
  const masked = maskedOffer(offer);
  return {
    kind: "ok",
    offer: masked,
    offeredCard: masked.offered_card_snapshot,
    wantedCard: masked.wanted_card_snapshot,
    idempotentReplay,
  };
}

const VIEWER_ID = "20000000-0000-4000-8000-000000000099";
const STREAMER_ID = OFFER.offered_streamer_id;

/** Row of the single create-time check statement (createTradeOffer). */
function checkRow(overrides: Record<string, unknown> = {}) {
  return {
    userId: OFFER.offerer_user_id,
    replay: null,
    offeredUserCardId: OFFER.offered_user_card_id,
    offeredCardId: OFFER.offered_card_id,
    offeredStreamerId: OFFER.offered_streamer_id,
    offeredName: "Offer",
    offeredRarity: "rare",
    offeredImageUrl: "https://example.test/a.png",
    offeredIsActive: true,
    wantedCardId: OFFER.wanted_card_id,
    wantedStreamerId: OFFER.wanted_streamer_id,
    wantedName: "Want",
    wantedRarity: "epic",
    wantedImageUrl: "https://example.test/b.png",
    wantedWantable: true,
    wantedAllowed: true,
    offeredTradeEnabled: true,
    offeredCrossEnabled: false,
    wantedTradeEnabled: true,
    wantedCrossEnabled: false,
    offeredCopyListed: false,
    openOfferCount: 0,
    ...overrides,
  };
}

const CHANNEL = {
  id: OFFER.offered_streamer_id,
  twitchUsername: "channel",
  twitchDisplayName: "Channel",
  twitchProfileImageUrl: null,
};
const OFFERER = {
  id: OFFER.offerer_user_id,
  twitchUsername: "offerer",
  twitchDisplayName: "Offerer",
  twitchProfileImageUrl: null,
};
/** Drizzle's shape of a LEFT JOINed nested object without a matching row. */
const NO_USER = { id: null, twitchUsername: null, twitchDisplayName: null, twitchProfileImageUrl: null };

/** Row of the single listing statement (board and /mine). */
function listRow(
  offer: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    offer,
    viewerUserId: null,
    offeredStreamer: CHANNEL,
    wantedStreamer: CHANNEL,
    offerer: OFFERER,
    acceptedBy: NO_USER,
    acceptState: null,
    ...overrides,
  };
}

describe("trade service (#723)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns a requestId replay before mutable ownership/gate validation", async () => {
    // Every other check would fail; the replay still wins.
    const pg = createDbMock({
      selects: [{
        rows: [checkRow({
          replay: OFFER,
          offeredIsActive: false,
          offeredTradeEnabled: false,
          offeredCopyListed: true,
        })],
      }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    const result = await createTradeOffer({
      twitchUserId: "viewer-1",
      offered: { kind: "copy", userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    });

    expect(result).toEqual(maskedOk(OFFER, true));
    // 1 check + 1 image mask (#2070): the replay row is masked too.
    expect(roundTrips()).toBe(2);
    expect(pg.insertCalls).toHaveLength(0);
  });

  it("derives snapshots and streamer ids from owned/current cards before INSERT in 2 round trips", async () => {
    const pg = createDbMock({
      selects: [{ rows: [checkRow()] }],
      inserts: [{ rows: [OFFER] }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    const result = await createTradeOffer({
      twitchUserId: "viewer-1",
      offered: { kind: "copy", userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    });

    expect(result.kind).toBe("ok");
    // Round-trip budget: 1 check statement + 1 INSERT + 1 image mask (#2070;
    // the mask is skipped only when neither snapshot has an imageUrl).
    expect(roundTrips()).toBe(3);
    expect(pg.selectCalls).toHaveLength(2);
    expect(pg.insertCalls).toHaveLength(1);
    expect(pg.insertCalls[0].values).toMatchObject({
      offerer_user_id: OFFER.offerer_user_id,
      offered_user_card_id: OFFER.offered_user_card_id,
      offered_card_id: OFFER.offered_card_id,
      offered_streamer_id: OFFER.offered_streamer_id,
      wanted_card_id: OFFER.wanted_card_id,
      wanted_streamer_id: OFFER.wanted_streamer_id,
      offered_card_snapshot: {
        name: "Offer",
        rarity: "rare",
        imageUrl: "https://example.test/a.png",
      },
      wanted_card_snapshot: {
        name: "Want",
        rarity: "epic",
        imageUrl: "https://example.test/b.png",
      },
      request_id: OFFER.request_id,
    });
  });

  it("resolves the user and every check in one statement keyed by twitch_user_id", async () => {
    const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ rows: [OFFER] }] });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    await createTradeOffer({
      twitchUserId: "viewer-1",
      offered: { kind: "copy", userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    });

    const call = pg.selectCalls[0];
    expect(getTableName(call.from as never)).toBe("users");
    expect(render(call.where).params).toEqual(["viewer-1"]);
    expect(joinedAliases(call)).toEqual([
      "replay_offer",
      "offered_copy",
      "offered_card",
      "wanted_card",
      "offered_gate",
      "wanted_gate",
    ]);
    const joins = call.leftJoins as Array<{ on: unknown }>;
    // Replay is scoped to the user + requestId (unique index).
    expect(render(joins[0].on).params).toEqual([OFFER.request_id]);
    // The offered copy must belong to the same user.
    expect(render(joins[1].on).sql).toContain('"offered_copy"."user_id" = "users"."id"');
    // Inactive wanted cards never join (→ TRADE_WANTED_CARD_UNAVAILABLE).
    expect(render(joins[3].on).sql).toContain('"wanted_card"."is_active" = $');
    // Visibility is part of the wanted-card JOIN condition, so hidden card
    // names/images are never read into the Worker (Refs #1749 item 1).
    expect(render(joins[3].on).sql).toContain('visible_card.id = "wanted_card"."id"');
    expect(render(joins[3].on).sql).toContain('visible_owned.user_id = "users"."id"');

    const fields = call.fields as Record<string, unknown>;
    // #1791: "listed" is the DB's copy-lock rule (open offer, auction
    // listing or active bid) and the limit counts auction listings too.
    expect(render(fields.offeredCopyListed).sql).toContain("public.trade_copy_locked(");
    expect(render(fields.offeredCopyListed).params).toEqual([OFFER.offered_user_card_id]);
    expect(render(fields.openOfferCount).sql).toContain('open_offer.offerer_user_id = "users"."id"');
    expect(render(fields.openOfferCount).sql).toContain('open_auction.seller_user_id = "users"."id"');
    expect(render(fields.openOfferCount).sql).toContain("public.trade_auction_holds_cards(open_auction.id)");
  });

  it.each([
    ["unknown user", { selects: [{ rows: [] }] }, "TRADE_CARD_NOT_OWNED"],
    ["copy not owned", { selects: [{ rows: [checkRow({ offeredUserCardId: null, offeredCardId: null, offeredStreamerId: null })] }] }, "TRADE_CARD_NOT_OWNED"],
    ["same card", { selects: [{ rows: [checkRow({ offeredCardId: OFFER.wanted_card_id })] }] }, "TRADE_SAME_CARD"],
    ["offered channel disabled", { selects: [{ rows: [checkRow({ offeredTradeEnabled: null })] }] }, "TRADE_DISABLED"],
    ["cross channel without cross permission", {
      selects: [{
        rows: [checkRow({
          wantedStreamerId: "50000000-0000-4000-8000-000000000002",
          offeredCrossEnabled: true,
          wantedCrossEnabled: false,
        })],
      }],
    }, "TRADE_DISABLED"],
    // #1790: checked after the channel gates and before the listing checks.
    ["wanted card not wantable", { selects: [{ rows: [checkRow({ wantedWantable: false, offeredCopyListed: true, openOfferCount: 10 })] }] }, "TRADE_WANTED_CARD_NOT_WANTABLE"],
    ["wanted card wantable flag NULL (fail closed)", { selects: [{ rows: [checkRow({ wantedWantable: null })] }] }, "TRADE_WANTED_CARD_NOT_WANTABLE"],
    // Exchange-target list of the offered card's streamer: checked right after
    // the wantable check and before the listing checks; only an explicit TRUE passes.
    ["wanted card outside the streamer's list", { selects: [{ rows: [checkRow({ wantedAllowed: false, offeredCopyListed: true, openOfferCount: 10 })] }] }, "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED"],
    ["allowlist flag NULL (fail closed)", { selects: [{ rows: [checkRow({ wantedAllowed: null })] }] }, "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED"],
    ["not wantable wins over outside the list", { selects: [{ rows: [checkRow({ wantedWantable: false, wantedAllowed: false })] }] }, "TRADE_WANTED_CARD_NOT_WANTABLE"],
    ["hidden card wins over outside the list", { selects: [{ rows: [checkRow({ wantedCardId: null, wantedStreamerId: null, wantedAllowed: false })] }] }, "TRADE_WANTED_CARD_UNAVAILABLE"],
    ["channel disabled wins over outside the list", { selects: [{ rows: [checkRow({ wantedAllowed: false, wantedTradeEnabled: false })] }] }, "TRADE_DISABLED"],
    ["channel disabled wins over not wantable", { selects: [{ rows: [checkRow({ wantedWantable: false, wantedTradeEnabled: false })] }] }, "TRADE_DISABLED"],
    ["copy already listed", { selects: [{ rows: [checkRow({ offeredCopyListed: true, openOfferCount: 10 })] }] }, "TRADE_CARD_ALREADY_LISTED"],
    ["open-offer limit", { selects: [{ rows: [checkRow({ openOfferCount: 10 })] }] }, "TRADE_OFFER_LIMIT"],
  ])("rejects %s without INSERT (1 round trip)", async (_label, config, code) => {
    const pg = createDbMock(config);
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer({
      twitchUserId: "viewer-1",
      offered: { kind: "copy", userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    })).resolves.toEqual({ kind: "error", code });
    expect(roundTrips()).toBe(1);
    expect(pg.insertCalls).toHaveLength(0);
  });

  // #2061: createTradeOffer compares the offered card id (read back from the
  // DB in lowercase) with the wantedCardId exactly as received. Before the
  // boundary fix an uppercase client value slipped past TRADE_SAME_CARD and
  // created the offer; the route must normalize first. This test runs the real
  // route against the real service (only the DB and the request prelude are
  // mocked) so it fails on the pre-fix code with 200 instead of 400.
  it("POST /api/trades rejects a same-card offer when wantedCardId is uppercase (#2061)", async () => {
    // A real hex id (the OFFER fixture uses digits only, which do not change
    // under toUpperCase()).
    const sameCardId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    routeMocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
    routeMocks.validateContentType.mockReturnValue(null);
    routeMocks.validateCSRFToken.mockResolvedValue({ valid: true });
    routeMocks.checkRateLimit.mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60_000,
    });
    routeMocks.recordApiError.mockResolvedValue(undefined);

    const pg = createDbMock({
      selects: [{ rows: [checkRow({ offeredCardId: sameCardId, wantedCardId: sameCardId })] }],
      inserts: [{ rows: [OFFER] }],
    });
    primeDb(pg);

    const { POST } = await import("@/app/api/trades/route");
    const response = await POST(new NextRequest("http://localhost/api/trades", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        offeredUserCardId: OFFER.offered_user_card_id,
        wantedCardId: sameCardId.toUpperCase(),
        requestId: OFFER.request_id,
      }),
    }));

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("TRADE_SAME_CARD");
    expect(pg.insertCalls).toHaveLength(0);
  });

  it("recovers a post-COMMIT 23505 by requestId as an idempotent replay", async () => {
    const pg = createDbMock({
      selects: [{ rows: [checkRow()] }, { rows: [OFFER] }],
      inserts: [{
        error: {
          code: "23505",
          constraint: "idx_trade_offers_offerer_request",
        },
      }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    const result = await createTradeOffer({
      twitchUserId: "viewer-1",
      offered: { kind: "copy", userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    });

    expect(result).toEqual(maskedOk(OFFER, true));
    expect(pg.insertCalls).toHaveLength(1);
    // The recovery lookup uses the users.id resolved by the check statement.
    expect(render(pg.selectCalls[1].where).params).toEqual([
      OFFER.offerer_user_id,
      OFFER.request_id,
    ]);
  });

  // Devin Review on #2073: the INSERT is already committed when the image mask
  // runs, so a failure of that follow-up read must not surface as a 500 (the
  // offer would be published while the UI reports a failure, and the copy
  // would stay locked). The create path must fail CLOSED like
  // acceptTradeOffer: keep the offer, hide both images. These tests fail on
  // the pre-fix code because the mask rejection escapes createTradeOffer.
  describe("createTradeOffer image mask failure after COMMIT (#2070 review)", () => {
    const MASK_ERROR = new Error("image visibility SELECT failed");
    const input = {
      twitchUserId: "viewer-1",
      offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
      wantedCardId: OFFER.wanted_card_id!,
      requestId: OFFER.request_id!,
    };
    /**
     * マスク失敗時の fail-closed 応答。名前・画像・番号は証明できないので
     * 空/null、rarity だけは常に公開なので残る。
     */
    const hiddenOffer = {
      ...OFFER,
      offered_card_snapshot: { name: "", rarity: "rare", imageUrl: null, collectionNumber: null },
      wanted_card_snapshot: { name: "", rarity: "epic", imageUrl: null, collectionNumber: null },
    };

    it("returns the committed offer with both images hidden when the post-INSERT mask fails", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }, { error: MASK_ERROR }],
        inserts: [{ rows: [OFFER] }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      const result = await createTradeOffer(input);

      expect(result).toEqual({
        kind: "ok",
        offer: hiddenOffer,
        offeredCard: hiddenOffer.offered_card_snapshot,
        wantedCard: hiddenOffer.wanted_card_snapshot,
        idempotentReplay: false,
      });
      // The committed INSERT is not rolled back or repeated by the failed read.
      expect(pg.insertCalls).toHaveLength(1);
      expect(roundTrips()).toBe(3);
      // One warning carrying only the error (never the snapshots / image URLs).
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
        expect.stringContaining("card mask"),
        { error: MASK_ERROR },
      );
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain("example.test");
    });

    it("returns the replayed offer with both images hidden when the replay mask fails", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow({ replay: OFFER })] }, { error: MASK_ERROR }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      const result = await createTradeOffer(input);

      expect(result).toEqual({
        kind: "ok",
        offer: hiddenOffer,
        offeredCard: hiddenOffer.offered_card_snapshot,
        wantedCard: hiddenOffer.wanted_card_snapshot,
        idempotentReplay: true,
      });
      expect(pg.insertCalls).toHaveLength(0);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    });

    it("returns the 23505-recovered offer with both images hidden when its mask fails", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }, { rows: [OFFER] }, { error: MASK_ERROR }],
        inserts: [{
          error: {
            code: "23505",
            constraint: "idx_trade_offers_offerer_request",
          },
        }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      const result = await createTradeOffer(input);

      expect(result).toEqual({
        kind: "ok",
        offer: hiddenOffer,
        offeredCard: hiddenOffer.offered_card_snapshot,
        wantedCard: hiddenOffer.wanted_card_snapshot,
        idempotentReplay: true,
      });
      expect(pg.insertCalls).toHaveLength(1);
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
    });

    it("keeps the name/image when the mask proves them visible, and adds #N", async () => {
      const pg = createDbMock({
        selects: [
          { rows: [checkRow()] },
          {
            rows: [
              {
                cardId: OFFER.offered_card_id,
                streamerId: OFFER.offered_streamer_id,
                nameVisible: true,
                imageVisible: true,
              },
              {
                cardId: OFFER.wanted_card_id,
                streamerId: OFFER.wanted_streamer_id,
                nameVisible: true,
                imageVisible: true,
              },
            ],
          },
          {
            // その配信者の全カード（無効化含む）から #N を作る。
            rows: [
              {
                id: OFFER.offered_card_id,
                streamerId: OFFER.offered_streamer_id,
                cardNumber: 4,
                createdAt: "2026-01-01T00:00:00.000Z",
              },
              {
                id: OFFER.wanted_card_id,
                streamerId: OFFER.wanted_streamer_id,
                cardNumber: null,
                createdAt: "2026-01-02T00:00:00.000Z",
              },
            ],
          },
        ],
        inserts: [{ rows: [OFFER] }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      const result = await createTradeOffer(input);

      const offeredCard = { ...OFFER.offered_card_snapshot, collectionNumber: 4 };
      const wantedCard = { ...OFFER.wanted_card_snapshot, collectionNumber: 1 };
      expect(result).toEqual({
        kind: "ok",
        offer: {
          ...OFFER,
          offered_card_snapshot: offeredCard,
          wanted_card_snapshot: wantedCard,
        },
        offeredCard,
        wantedCard,
        idempotentReplay: false,
      });
      expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    });
  });

  it("maps canAccept from the per-row SQL state for other people's offers only", async () => {
    const second = { ...OFFER, id: "10000000-0000-4000-8000-000000000002" };
    const third = { ...OFFER, id: "10000000-0000-4000-8000-000000000003" };
    const own = { ...OFFER, id: "10000000-0000-4000-8000-000000000004", offerer_user_id: VIEWER_ID };

    const pg = createDbMock({
      selects: [{
        rows: [
          listRow(OFFER, { viewerUserId: VIEWER_ID, acceptState: "not_owned" }),
          listRow(second, { viewerUserId: VIEWER_ID, acceptState: "all_listed" }),
          listRow(third, { viewerUserId: VIEWER_ID, acceptState: "yes" }),
          listRow(own, { viewerUserId: VIEWER_ID, acceptState: "yes" }),
        ],
      }],
    });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    const result = await listTradeOffers({
      streamerId: OFFER.offered_streamer_id,
      scope: "in_channel",
      page: 1,
      twitchUserId: "viewer-2",
    });

    expect(result.offers.map((offer) => offer.canAccept)).toEqual([
      "not_owned",
      "all_listed",
      "yes",
      undefined,
    ]);
    // The board never reports tradeability: /mine owns that flag (#1754).
    expect(result.offers[0]).not.toHaveProperty("tradeable");
    expect((pg.selectCalls[0].fields as Record<string, unknown>).tradeableState).toBeUndefined();
    // Round-trip budget: page + image mask (was user + page + metadata + canAccept).
    expect(roundTrips()).toBe(2);
  });

  it("cancel is an open-state CAS keyed by the resolved owner and reports an owned completed offer as conflict", async () => {
    const pg = createDbMock({
      selects: [{ rows: [{ status: "completed" }] }],
      updates: [{ rows: [] }],
    });
    primeDb(pg);

    const { cancelTradeOffer } = await import("@/lib/trade");
    const result = await cancelTradeOffer({
      twitchUserId: "viewer-1",
      tradeOfferId: OFFER.id,
    });

    expect(result).toEqual({ kind: "error", code: "TRADE_OFFER_NOT_OPEN" });
    expect(pg.updateCalls[0].set).toEqual({ status: "cancelled" });
    const where = render(pg.updateCalls[0].where);
    expect(where.sql).toMatch(/"trade_offers"\."offerer_user_id" = \(\s*SELECT viewer\.id/);
    expect(where.params).toEqual([OFFER.id, "viewer-1", "open"]);
    // CAS + state read only on the failure path.
    expect(roundTrips()).toBe(2);
  });

  it("cancel succeeds in a single round trip", async () => {
    const pg = createDbMock({ updates: [{ rows: [{ id: OFFER.id }] }] });
    primeDb(pg);

    const { cancelTradeOffer } = await import("@/lib/trade");
    await expect(cancelTradeOffer({ twitchUserId: "viewer-1", tradeOfferId: OFFER.id }))
      .resolves.toEqual({ kind: "ok", id: OFFER.id });
    expect(roundTrips()).toBe(1);
    expect(pg.selectCalls).toHaveLength(0);
  });

  it("cancel by an unknown user ends as TRADE_OFFER_NOT_FOUND", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }], updates: [{ rows: [] }] });
    primeDb(pg);

    const { cancelTradeOffer } = await import("@/lib/trade");
    await expect(cancelTradeOffer({ twitchUserId: "ghost", tradeOfferId: OFFER.id }))
      .resolves.toEqual({ kind: "error", code: "TRADE_OFFER_NOT_FOUND" });
  });
});

// -----------------------------------------------------------------------------
// #715 PR-C: visibility / is_active rules, /mine paging, viewer UI helpers.
//
// These tests pin the *structure* of the SQL (rendered with PgDialect) because
// Drizzle is mocked here. Row-level correctness of the same predicates is
// proven against real PostgreSQL in tests/integration/trade-visibility-pg.test.ts.
// -----------------------------------------------------------------------------

describe("listTradeOffers visibility (#715 PR-C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("filters both sides by visibility in SQL, keeps own offers, and gates is_active for everyone", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    const result = await listTradeOffers({
      streamerId: STREAMER_ID,
      scope: "in_channel",
      page: 3,
      twitchUserId: "viewer-2",
    });

    expect(result).toEqual({ offers: [], page: 3, pageSize: 20, hasMore: false });
    expect(roundTrips()).toBe(1);
    const listCall = pg.selectCalls[0];
    // Pagination is applied by SQL over the already-filtered set.
    expect(listCall.limit).toBe(21);
    expect(listCall.offset).toBe(40);
    // Display metadata is joined in the same statement.
    expect(joinedAliases(listCall)).toEqual([
      "offered_streamer",
      "wanted_streamer",
      "offerer_user",
      "acceptor_user",
    ]);

    const where = render(listCall.where);
    // Own offers bypass only the reveal rule; the viewer is resolved in SQL.
    expect(where.sql).toMatch(
      /\("trade_offers"\."offerer_user_id" = \(\s*SELECT viewer\.id[\s\S]*?\) or \(EXISTS/,
    );
    expect(where.sql).toContain("viewer.twitch_user_id = $");
    expect(where.sql).toContain('visible_card.id = "trade_offers"."offered_card_id"');
    expect(where.sql).toContain('visible_card.id = "trade_offers"."wanted_card_id"');
    expect(where.sql).toContain("visible_streamer.show_unowned_cards = TRUE");
    // 行の可視性はマスタースイッチ OR 所持。名前/画像の項目別公開は
    // 行の WHERE ではなく読み取り時マスク（maskTradeCards）が担当する。
    expect(where.sql).not.toContain("show_unowned_card_details");
    expect(where.sql).toMatch(/visible_owned\.user_id = \(\s*SELECT viewer\.id/);
    // is_active is a separate AND condition (applies to own offers too).
    expect(where.sql).toContain('active_card.id = "trade_offers"."offered_card_id"');
    expect(where.sql).toContain('active_card.id = "trade_offers"."wanted_card_id"');
    // Existing trade_enabled gates are still present.
    expect(where.sql).toContain("trade_gate.trade_enabled = TRUE");
    // own-offer bypass + two ownership branches
    expect(where.params.filter((param) => param === "viewer-2")).toHaveLength(3);
  });

  it("anonymous viewers have no ownership branch and no own-offer bypass", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    await listTradeOffers({
      streamerId: STREAMER_ID,
      scope: "cross_channel",
      wantedCardId: OFFER.wanted_card_id,
      offeredCardId: OFFER.offered_card_id,
      page: 1,
    });

    expect(roundTrips()).toBe(1);
    const where = render(pg.selectCalls[0].where);
    expect(where.sql).not.toContain("offerer_user_id");
    expect(where.sql).not.toContain("visible_owned");
    expect(where.sql).not.toContain("viewer.");
    expect(where.sql).toContain("OR FALSE");
    expect(where.sql).toContain("cross_gate.cross_channel_trade_enabled = TRUE");
    // Card filters are part of the same WHERE (cannot probe hidden offers).
    expect(where.params).toContain(OFFER.wanted_card_id);
    expect(where.params).toContain(OFFER.offered_card_id);
    const fields = pg.selectCalls[0].fields as Record<string, unknown>;
    expect(render(fields.viewerUserId).sql).toBe("NULL::uuid");
    expect(render(fields.acceptState).sql).toBe("NULL");
  });

  it("exposes offeredUserCardId only for the viewer's own offers and acceptedBy for every row", async () => {
    const own = { ...OFFER, id: "10000000-0000-4000-8000-000000000010", offerer_user_id: VIEWER_ID };
    const pg = createDbMock({
      selects: [{
        rows: [
          listRow(OFFER, { viewerUserId: VIEWER_ID, acceptState: "not_owned" }),
          // Drizzle may also return a non-matching LEFT JOIN as null.
          listRow(own, { viewerUserId: VIEWER_ID, acceptState: "yes", acceptedBy: null }),
        ],
      }],
    });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    const { offers } = await listTradeOffers({
      streamerId: STREAMER_ID,
      scope: "in_channel",
      page: 1,
      twitchUserId: "viewer-2",
    });

    expect(offers[0]).not.toHaveProperty("offeredUserCardId");
    expect(offers[0]).toMatchObject({
      isOwnOffer: false,
      canAccept: "not_owned",
      acceptedBy: null,
      offerer: { twitchUsername: "offerer", twitchDisplayName: "Offerer", twitchProfileImageUrl: null },
      offeredStreamer: CHANNEL,
      wantedStreamer: CHANNEL,
    });
    expect(offers[0].offerer).not.toHaveProperty("id");
    expect(offers[1]).toMatchObject({
      isOwnOffer: true,
      offeredUserCardId: own.offered_user_card_id,
      acceptedBy: null,
    });
    expect(offers[1]).not.toHaveProperty("canAccept");
  });

  it("treats an unknown twitch user (viewer id NULL) like an anonymous viewer in the DTO", async () => {
    const pg = createDbMock({ selects: [{ rows: [listRow(OFFER, { acceptState: "not_owned" })] }] });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    const { offers } = await listTradeOffers({
      streamerId: STREAMER_ID,
      scope: "in_channel",
      page: 1,
      twitchUserId: "ghost",
    });
    expect(offers[0]).not.toHaveProperty("isOwnOffer");
    expect(offers[0]).not.toHaveProperty("canAccept");
    expect(offers[0]).not.toHaveProperty("offeredUserCardId");
  });

  it("computes canAccept with the RPC's listed-copy exclusion on aliased inner rows", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    await listTradeOffers({
      streamerId: STREAMER_ID,
      scope: "in_channel",
      page: 1,
      twitchUserId: "viewer-2",
    });

    const fields = pg.selectCalls[0].fields as Record<string, unknown>;
    const state = render(fields.acceptState);
    expect(state.sql).toContain('accept_owned.card_id = "trade_offers"."wanted_card_id"');
    // #1792 item 3: ONE pass over the viewer's copies yields both counts, so
    // the second per-state scan (accept_free) no longer exists.
    expect(state.sql).not.toContain("accept_free");
    expect(state.sql.match(/FROM "user_cards" AS accept_owned/g)).toHaveLength(1);
    expect(state.sql).toContain("count(*) FILTER");
    // #1791: same exclusion rule as the accept RPC, which now picks payment
    // copies with NOT trade_copy_locked(id) (open offer, auction listing or
    // active bid). Refs #1749 item 3 for the original "own open offers" rule.
    expect(state.sql).toContain("NOT public.trade_copy_locked(accept_owned.id)");
    // The viewer id is bound once: accept_owned.user_id. Before #1792 the
    // owned count was a separate scalar subquery used by two CASE branches,
    // so it was bound (and evaluated) more often.
    expect(state.params).toEqual(["viewer-2"]);
    // The CASE reads the single pair of counts by name instead of repeating
    // a count(*) subquery per branch.
    expect(state.sql.match(/count\(\*\)/g)).toHaveLength(2);
    expect(state.sql).toContain("counts.owned = 0");
    expect(state.sql).toContain("counts.owned < ");
    expect(state.sql).toContain("counts.free < ");
  });
});

describe("getTradeOfferAuditParticipants (#1792 item 2: transferred copy ids)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reconstructs every given copy in ONE statement via the obtained_at = completed_at join", async () => {
    const ids = ["c0000000-0000-4000-8000-000000000001", "c0000000-0000-4000-8000-000000000002"];
    const pg = createDbMock({
      selects: [{
        rows: ids.map((givenUserCardId) => ({ offererTwitchUserId: "offerer-tw", givenUserCardId })),
      }],
    });
    primeDb(pg);

    const { getTradeOfferAuditParticipants } = await import("@/lib/trade");
    const result = await getTradeOfferAuditParticipants(OFFER.id);

    expect(result).toEqual({ offererTwitchUserId: "offerer-tw", givenUserCardIds: ids });
    // Still a single round trip: the copies ride along in the audit read.
    expect(roundTrips()).toBe(1);
    const call = pg.selectCalls[0];
    const joins = call.leftJoins as Array<{ on: unknown }>;
    expect(joins).toHaveLength(1);
    const on = render(joins[0].on).sql;
    expect(on).toContain('"user_cards"."user_id" = "trade_offers"."offerer_user_id"');
    expect(on).toContain('"user_cards"."card_id" = "trade_offers"."wanted_card_id"');
    expect(on).toContain('"user_cards"."obtained_at" = "trade_offers"."completed_at"');
  });

  it("returns no ids (and still the offerer) when no copy matches the completion time", async () => {
    const pg = createDbMock({
      selects: [{ rows: [{ offererTwitchUserId: "offerer-tw", givenUserCardId: null }] }],
    });
    primeDb(pg);

    const { getTradeOfferAuditParticipants } = await import("@/lib/trade");

    await expect(getTradeOfferAuditParticipants(OFFER.id)).resolves.toEqual({
      offererTwitchUserId: "offerer-tw",
      givenUserCardIds: [],
    });
  });

  it("returns a null offerer and no ids for an unknown offer", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { getTradeOfferAuditParticipants } = await import("@/lib/trade");

    await expect(getTradeOfferAuditParticipants(OFFER.id)).resolves.toEqual({
      offererTwitchUserId: null,
      givenUserCardIds: [],
    });
  });
});

describe("createTradeOffer visibility / is_active (#715 PR-C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const input = {
    twitchUserId: "viewer-1",
    offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };

  it.each([false, null])("rejects an offered card with is_active=%s before any other validation", async (isActive) => {
    const pg = createDbMock({
      selects: [{
        rows: [checkRow({
          offeredIsActive: isActive,
          offeredCardId: OFFER.wanted_card_id,
          offeredTradeEnabled: false,
        })],
      }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual({
      kind: "error",
      code: "TRADE_OFFERED_CARD_INACTIVE",
    });
    expect(roundTrips()).toBe(1);
    expect(pg.insertCalls).toHaveLength(0);
  });

  it.each([
    ["hidden from the offerer", {
      wantedCardId: null,
      wantedStreamerId: null,
      wantedName: null,
      wantedRarity: null,
      wantedImageUrl: null,
      wantedTradeEnabled: null,
      wantedCrossEnabled: null,
    }],
    ["missing or inactive", {
      wantedCardId: null,
      wantedStreamerId: null,
      wantedName: null,
      wantedTradeEnabled: null,
      wantedCrossEnabled: null,
    }],
  ])("answers TRADE_WANTED_CARD_UNAVAILABLE when the wanted card is %s, before the streamer gates", async (_label, overrides) => {
    // The gates would answer TRADE_DISABLED; the visibility decision comes
    // first so the response cannot confirm that a hidden card id exists.
    // Visibility is enforced in the wanted-card JOIN condition, so a hidden
    // card joins to NULL exactly like a missing/inactive one (Refs #1749).
    const pg = createDbMock({
      selects: [{ rows: [checkRow({ ...overrides, offeredTradeEnabled: false })] }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual({
      kind: "error",
      code: "TRADE_WANTED_CARD_UNAVAILABLE",
    });
    expect(pg.insertCalls).toHaveLength(0);

    // The wanted-card JOIN condition carries the board's visibility predicate,
    // so hidden names/images are never selected into the Worker.
    const joins = pg.selectCalls[0].leftJoins as Array<{ on: unknown }>;
    const wantedOn = render(joins[3].on);
    expect(wantedOn.sql).toContain('visible_card.id = "wanted_card"."id"');
    // Ownership branch is evaluated for the outer users row of this statement.
    expect(wantedOn.sql).toContain('visible_owned.user_id = "users"."id"');
  });

  it("replays by requestId before the is_active / visibility checks", async () => {
    const pg = createDbMock({
      selects: [{ rows: [checkRow({ replay: OFFER, offeredIsActive: false })] }],
    });
    primeDb(pg);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual(maskedOk(OFFER, true));
    expect(roundTrips()).toBe(2);
  });
});

describe("listMyTradeOffers status filter / paging (#715 PR-C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const ACCEPTOR_ID = "20000000-0000-4000-8000-000000000077";

  it("filters by status in SQL, pages at 20 and resolves acceptedBy in one statement", async () => {
    const completed = {
      ...OFFER,
      status: "completed",
      accepted_by_user_id: ACCEPTOR_ID,
      completed_at: "2026-10-04T01:00:00.000Z",
    };
    const rows = Array.from({ length: 21 }, (_, index) => listRow(
      {
        ...completed,
        id: `10000000-0000-4000-8000-0000000001${String(index).padStart(2, "0")}`,
      },
      {
        viewerUserId: OFFER.offerer_user_id,
        acceptedBy: {
          id: ACCEPTOR_ID,
          twitchUsername: "a",
          twitchDisplayName: "Acceptor",
          twitchProfileImageUrl: "https://example.test/a.png",
        },
      },
    ));
    const pg = createDbMock({ selects: [{ rows }] });
    primeDb(pg);

    const { listMyTradeOffers } = await import("@/lib/trade");
    const result = await listMyTradeOffers("viewer-1", { status: "completed", page: 2 });

    expect(result.page).toBe(2);
    expect(result.pageSize).toBe(20);
    expect(result.hasMore).toBe(true);
    expect(result.offers).toHaveLength(20);
    expect(result.offers[0]).toMatchObject({
      mineRole: "offerer",
      isOwnOffer: true,
      offeredUserCardId: OFFER.offered_user_card_id,
      acceptedBy: {
        twitchUsername: "a",
        twitchDisplayName: "Acceptor",
        twitchProfileImageUrl: "https://example.test/a.png",
      },
    });
    expect(result.offers[0]).not.toHaveProperty("canAccept");
    // Round-trip budget: page + image mask (was user + page + metadata).
    expect(roundTrips()).toBe(2);

    const listCall = pg.selectCalls[0];
    expect(listCall.limit).toBe(21);
    expect(listCall.offset).toBe(20);
    expect(joinedAliases(listCall)).toEqual([
      "offered_streamer",
      "wanted_streamer",
      "offerer_user",
      "acceptor_user",
    ]);
    const where = render(listCall.where);
    expect(where.sql).toContain('"trade_offers"."status" = $');
    expect(where.params).toContain("completed");
    expect(where.sql).toMatch(/"trade_offers"\."offerer_user_id" = \(\s*SELECT viewer\.id/);
    expect(where.sql).toMatch(/"trade_offers"\."accepted_by_user_id" = \(\s*SELECT viewer\.id/);
    expect(where.params.filter((param) => param === "viewer-1")).toHaveLength(2);
  });

  it("reports tradeability for open offers in the same statement as the page (#1754 item 4)", async () => {
    const open = { ...OFFER, id: "10000000-0000-4000-8000-000000000011" };
    const notTradeable = { ...OFFER, id: "10000000-0000-4000-8000-000000000012" };
    const completed = {
      ...OFFER,
      id: "10000000-0000-4000-8000-000000000013",
      status: "completed",
      accepted_by_user_id: ACCEPTOR_ID,
    };
    const pg = createDbMock({
      selects: [{
        rows: [
          listRow(open, { viewerUserId: OFFER.offerer_user_id, tradeableState: true }),
          listRow(notTradeable, { viewerUserId: OFFER.offerer_user_id, tradeableState: false }),
          // A finished offer is not acceptable, whatever the gate state is.
          listRow(completed, { viewerUserId: OFFER.offerer_user_id, tradeableState: true }),
        ],
      }],
    });
    primeDb(pg);

    const { listMyTradeOffers } = await import("@/lib/trade");
    const { offers } = await listMyTradeOffers("viewer-1", { status: "open" });

    expect(offers.map((offer) => offer.tradeable)).toEqual([true, false, false]);
    // Round-trip budget: the flag rides along in the page statement; the
    // image mask is the one extra statement (#2070).
    expect(roundTrips()).toBe(2);

    // The gates mirror the board's SQL predicates (an active card definition
    // on both sides, trade_enabled on both channels, and — for cross-channel
    // offers — cross_channel_trade_enabled on both).
    const state = render((pg.selectCalls[0].fields as Record<string, unknown>).tradeableState);
    expect(state.params).toEqual([]);
    expect(state.sql).toMatch(
      /"cards" AS active_card\s+WHERE active_card\.id = "trade_offers"\."offered_card_id"\s+AND active_card\.is_active = TRUE/,
    );
    expect(state.sql).toMatch(
      /"cards" AS active_card\s+WHERE active_card\.id = "trade_offers"\."wanted_card_id"\s+AND active_card\.is_active = TRUE/,
    );
    expect(state.sql).toMatch(
      /"streamers" AS trade_gate\s+WHERE trade_gate\.id = "trade_offers"\."offered_streamer_id"\s+AND trade_gate\.trade_enabled = TRUE/,
    );
    expect(state.sql).toMatch(
      /"streamers" AS trade_gate\s+WHERE trade_gate\.id = "trade_offers"\."wanted_streamer_id"\s+AND trade_gate\.trade_enabled = TRUE/,
    );
    expect(state.sql).toMatch(
      /"streamers" AS cross_gate\s+WHERE cross_gate\.id = "trade_offers"\."offered_streamer_id"\s+AND cross_gate\.cross_channel_trade_enabled = TRUE/,
    );
    expect(state.sql).toMatch(
      /"streamers" AS cross_gate\s+WHERE cross_gate\.id = "trade_offers"\."wanted_streamer_id"\s+AND cross_gate\.cross_channel_trade_enabled = TRUE/,
    );
    expect(state.sql).toContain('"trade_offers"."is_cross_channel" IS NOT TRUE');
  });

  it("marks offers the viewer accepted as acceptor rows", async () => {
    const accepted = { ...OFFER, status: "completed", accepted_by_user_id: VIEWER_ID };
    const pg = createDbMock({ selects: [{ rows: [listRow(accepted, { viewerUserId: VIEWER_ID })] }] });
    primeDb(pg);

    const { listMyTradeOffers } = await import("@/lib/trade");
    const { offers } = await listMyTradeOffers("viewer-2", { status: "completed" });
    expect(offers[0]).toMatchObject({
      mineRole: "acceptor",
      isOwnOffer: false,
      // Every /mine row keeps the copy id (the viewer received it).
      offeredUserCardId: OFFER.offered_user_card_id,
    });
  });

  it("omits the status condition when no status is given and returns an empty page for unknown users", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { listMyTradeOffers } = await import("@/lib/trade");
    await expect(listMyTradeOffers("viewer-1")).resolves.toEqual({
      offers: [],
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    expect(render(pg.selectCalls[0].where).sql).not.toContain('"status"');

    vi.clearAllMocks();
    const unknown = createDbMock({ selects: [{ rows: [] }] });
    primeDb(unknown);
    await expect(listMyTradeOffers("ghost", { status: "open", page: 3 })).resolves.toEqual({
      offers: [],
      page: 3,
      pageSize: 20,
      hasMore: false,
    });
    expect(roundTrips()).toBe(1);
  });
});

describe("viewer UI server helpers (#715 PR-C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const streamerRow = (overrides: Record<string, unknown> = {}) => ({
    id: STREAMER_ID,
    twitchUsername: "channel",
    twitchDisplayName: "Channel",
    twitchProfileImageUrl: null,
    showUnownedCards: true,
    showUnownedCardDetails: true,
    tradeEnabled: true,
    crossChannelTradeEnabled: true,
    ...overrides,
  });

  describe("getTradeBoardStreamer", () => {
    it("returns null for a malformed id without touching the database", async () => {
      const pg = createDbMock();
      primeDb(pg);
      const { getTradeBoardStreamer } = await import("@/lib/trade");
      await expect(getTradeBoardStreamer("nope")).resolves.toBeNull();
      expect(pg.selectCalls).toHaveLength(0);
    });

    it.each([
      // unowned, details, name, image, description,
      // rows, revealsUnownedCardNames, revealsUnownedCardImages
      //
      // 新3列が取得できない（undefined）ときは規則 b: 旧 details から導出。
      [true, true, undefined, undefined, undefined, true, true, true],
      // 部分公開: 名前だけ / 画像だけを独立に扱う。
      [true, false, true, false, false, true, true, false],
      [true, false, false, true, false, true, false, true],
      // 全非公開でも行は出る（#N だけで選べる）。
      [true, false, false, false, false, true, false, false],
      // 規則 c: details=false かつ新3列すべて true は旧アプリ OFF の
      // 取りこぼしなので全非公開へ倒す。
      [true, false, true, true, true, true, false, false],
      // マスタースイッチ OFF は項目別設定より常に優先。
      [false, true, true, true, true, false, false, false],
    ])(
      "unowned=%s details=%s name=%s image=%s description=%s → rows=%s names=%s images=%s",
      async (unowned, details, name, image, description, rows, names, images) => {
        const pg = createDbMock({
          selects: [{
            rows: [streamerRow({
              showUnownedCards: unowned,
              showUnownedCardDetails: details,
              showUnownedCardName: name,
              showUnownedCardImage: image,
              showUnownedCardDescription: description,
            })],
          }],
        });
        primeDb(pg);
        const { getTradeBoardStreamer } = await import("@/lib/trade");
        await expect(getTradeBoardStreamer(STREAMER_ID)).resolves.toEqual({
          id: STREAMER_ID,
          twitchUsername: "channel",
          twitchDisplayName: "Channel",
          twitchProfileImageUrl: null,
          tradeEnabled: true,
          crossChannelTradeEnabled: true,
          revealsUnownedCards: rows,
          revealsUnownedCardNames: names,
          revealsUnownedCardImages: images,
        });
        expect(roundTrips()).toBe(1);
      },
    );

    it("fails closed when trade columns are missing during the deploy window", async () => {
      const pg = createDbMock({
        selects: [
          { error: { code: "42703", message: 'column "trade_enabled" does not exist' } },
          { rows: [streamerRow({ tradeEnabled: false, crossChannelTradeEnabled: false })] },
        ],
      });
      primeDb(pg);
      const { getTradeBoardStreamer } = await import("@/lib/trade");
      await expect(getTradeBoardStreamer(STREAMER_ID)).resolves.toMatchObject({
        tradeEnabled: false,
        crossChannelTradeEnabled: false,
      });
      const retryFields = pg.selectCalls[1].fields as Record<string, unknown>;
      expect(render(retryFields.tradeEnabled).sql).toBe("FALSE");
      expect(render(retryFields.crossChannelTradeEnabled).sql).toBe("FALSE");
      // 項目別公開の新3列も安全列には無いので NULL へ fail-closed し、
      // resolveUnownedCardVisibility の規則 b が旧 details から導出する。
      expect(render(retryFields.showUnownedCardName).sql).toBe("NULL");
      expect(render(retryFields.showUnownedCardImage).sql).toBe("NULL");
      expect(render(retryFields.showUnownedCardDescription).sql).toBe("NULL");
    });
  });

  describe("listTradeableOwnedCopies", () => {
    it("returns [] for malformed ids or unknown users", async () => {
      const pg = createDbMock({ selects: [{ rows: [] }] });
      primeDb(pg);
      const { listTradeableOwnedCopies } = await import("@/lib/trade");
      await expect(listTradeableOwnedCopies("viewer-1", "bad")).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(0);
      await expect(listTradeableOwnedCopies("ghost", STREAMER_ID)).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(1);
    });

    it("selects only the viewer's active copies of the channel in one statement and maps counts/flags", async () => {
      const pg = createDbMock({
        selects: [
          {
            rows: [{
              userCardId: OFFER.offered_user_card_id,
              cardId: OFFER.offered_card_id,
              name: "Offer",
              rarity: "rare",
              imageUrl: null,
              obtainedAt: "2026-10-01T00:00:00.000Z",
              isListed: true,
              ownedCount: "2",
            }],
          },
        ],
      });
      primeDb(pg);
      const { listTradeableOwnedCopies } = await import("@/lib/trade");
      await expect(listTradeableOwnedCopies("viewer-2", STREAMER_ID)).resolves.toEqual([{
        userCardId: OFFER.offered_user_card_id,
        cardId: OFFER.offered_card_id,
        name: "Offer",
        rarity: "rare",
        imageUrl: null,
        obtainedAt: "2026-10-01T00:00:00.000Z",
        isListed: true,
        ownedCount: 2,
      }]);
      expect(roundTrips()).toBe(1);

      const call = pg.selectCalls[0];
      const where = render(call.where);
      expect(where.sql).toMatch(/"user_cards"\."user_id" = \(\s*SELECT viewer\.id/);
      expect(where.sql).toContain('"cards"."streamer_id" = $');
      expect(where.sql).toContain('"cards"."is_active" = $');
      expect(where.params).toEqual(["viewer-2", STREAMER_ID, true]);
      const fields = call.fields as Record<string, unknown>;
      // #1791: the DB copy-lock rule on the outer row (qualified id).
      expect(render(fields.isListed).sql).toContain(
        'public.trade_copy_locked("user_cards"."id")',
      );
      expect(render(fields.ownedCount).sql).toContain("OVER (PARTITION BY");
    });
  });

  describe("listWantableCards", () => {
    it("anonymous: no user lookup and only revealed cards (no ownership branch)", async () => {
      const pg = createDbMock({ selects: [{ rows: [] }] });
      primeDb(pg);
      const { listWantableCards } = await import("@/lib/trade");
      await expect(listWantableCards(null, STREAMER_ID)).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(1);
      const where = render(pg.selectCalls[0].where);
      expect(where.sql).toContain('visible_card.id = "cards"."id"');
      expect(where.sql).toContain("OR FALSE");
      expect(where.sql).not.toContain("visible_owned");
      const fields = pg.selectCalls[0].fields as Record<string, unknown>;
      expect(render(fields.isOwned).sql).toBe("FALSE");
    });

    it("logged in: visibility includes the viewer's ownership (resolved in SQL) and maps items + #N", async () => {
      const pg = createDbMock({
        selects: [
          {
            rows: [{
              cardId: OFFER.wanted_card_id,
              name: "Want",
              rarity: "epic",
              rarityOrder: 3,
              imageUrl: null,
              isOwned: true,
              // 所持（または名前公開）と画像公開を別々に解決した結果。
              nameVisible: true,
              imageVisible: false,
            }],
          },
          {
            // その配信者の全カード（無効化含む）から #N を作る。既存の
            // 無効化カードが先に採番されることを確かめる。
            rows: [
              {
                id: "99999999-9999-4999-8999-999999999999",
                streamerId: STREAMER_ID,
                cardNumber: null,
                createdAt: "2025-01-01T00:00:00.000Z",
              },
              {
                id: OFFER.wanted_card_id,
                streamerId: STREAMER_ID,
                cardNumber: null,
                createdAt: "2025-02-01T00:00:00.000Z",
              },
            ],
          },
        ],
      });
      primeDb(pg);
      const { listWantableCards } = await import("@/lib/trade");
      await expect(listWantableCards("viewer-2", STREAMER_ID)).resolves.toEqual([
        {
          cardId: OFFER.wanted_card_id,
          name: "Want",
          rarity: "epic",
          imageUrl: null,
          collectionNumber: 2,
          isOwned: true,
        },
      ]);
      // 1 statement for the cards + 1 for the number table.
      expect(roundTrips()).toBe(2);
      const where = render(pg.selectCalls[0].where);
      expect(where.sql).toMatch(/visible_owned\.user_id = \(\s*SELECT viewer\.id/);
      expect(where.params).toContain("viewer-2");
      const fields = pg.selectCalls[0].fields as Record<string, unknown>;
      const isOwned = render(fields.isOwned);
      expect(isOwned.sql).toContain('wanted_owned.card_id = "cards"."id"');
      expect(isOwned.params).toEqual(["viewer-2"]);
      // 並びは名前順ではない（ORDER BY name は名前を漏らす）。SQL では
      // 並べず、JS で rarity_order → collectionNumber → cardId にする。
      expect((pg.selectCalls[0] as Record<string, unknown>).orderBy).toBeUndefined();
    });

    it("returns [] for a malformed streamer id without querying", async () => {
      const pg = createDbMock();
      primeDb(pg);
      const { listWantableCards } = await import("@/lib/trade");
      await expect(listWantableCards("viewer-2", "bad")).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(0);
    });
  });

  describe("listCrossTradePartnerStreamers", () => {
    it("returns [] for a malformed base id without querying", async () => {
      const pg = createDbMock();
      primeDb(pg);
      const { listCrossTradePartnerStreamers } = await import("@/lib/trade");
      await expect(listCrossTradePartnerStreamers("viewer-2", "bad")).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(0);
    });

    it("selects active-owned ∩ trade+cross channels, excluding the base, gated on the base in the same statement", async () => {
      const partner = {
        id: "50000000-0000-4000-8000-000000000002",
        twitchUsername: "partner",
        twitchDisplayName: "Partner",
        twitchProfileImageUrl: null,
      };
      const pg = createDbMock({ selects: [{ rows: [partner] }] });
      primeDb(pg);
      const { listCrossTradePartnerStreamers } = await import("@/lib/trade");
      await expect(listCrossTradePartnerStreamers("viewer-2", STREAMER_ID)).resolves.toEqual([partner]);
      // Round-trip budget: one statement (was base streamer + user + partners).
      expect(roundTrips()).toBe(1);

      const where = render(pg.selectCalls[0].where);
      expect(where.sql).toContain('"streamers"."id" <> $');
      expect(where.sql).toContain('"streamers"."trade_enabled" = $');
      expect(where.sql).toContain('"streamers"."cross_channel_trade_enabled" = $');
      // A base channel without trade or cross permission yields no rows.
      expect(where.sql).toContain("base_streamer.trade_enabled = TRUE");
      expect(where.sql).toContain("base_streamer.cross_channel_trade_enabled = TRUE");
      expect(where.sql).toContain('partner_card.streamer_id = "streamers"."id"');
      expect(where.sql).toContain("partner_card.is_active = TRUE");
      expect(where.sql).toMatch(/partner_owned\.user_id = \(\s*SELECT viewer\.id/);
      expect(where.params).toEqual([STREAMER_ID, true, true, STREAMER_ID, "viewer-2"]);
    });

    it("fails closed to [] when the trade columns are missing during the deploy window", async () => {
      const pg = createDbMock({
        selects: [{ error: { code: "42703", message: 'column "cross_channel_trade_enabled" does not exist' } }],
      });
      primeDb(pg);
      const { listCrossTradePartnerStreamers } = await import("@/lib/trade");
      await expect(listCrossTradePartnerStreamers("viewer-2", STREAMER_ID)).resolves.toEqual([]);
    });

    it("rethrows unrelated database errors", async () => {
      const error = Object.assign(new Error("boom"), { code: "08006" });
      const pg = createDbMock({ selects: [{ error }] });
      primeDb(pg);
      const { listCrossTradePartnerStreamers } = await import("@/lib/trade");
      await expect(listCrossTradePartnerStreamers("viewer-2", STREAMER_ID)).rejects.toBe(error);
    });
  });
});

// -----------------------------------------------------------------------------
// #1789: wanted quantity ("give 1 specific copy ⇄ want card × N")
// -----------------------------------------------------------------------------
describe("trade wanted quantity (#1789)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** What Postgres raises while 20261011120000 is not applied yet. */
  const createInput = {
    twitchUserId: "viewer-1",
    offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };
  const listInput = {
    streamerId: STREAMER_ID,
    scope: "in_channel" as const,
    page: 1,
    twitchUserId: "viewer-2",
  };
  /** Fields of the `offer` / `replay` object that carry the quantity. */
  const quantityOf = (fields: unknown) => render((fields as { wanted_quantity: unknown }).wanted_quantity).sql;

  it("keeps TRADE_MAX_WANTED_QUANTITY in sync with the migration CHECK range", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { TRADE_MAX_WANTED_QUANTITY } = await import("@/lib/trade");
    const migration = readFileSync(
      join(process.cwd(), "db/planetscale/migrations/20261011120000_trade_wanted_quantity.sql"),
      "utf8",
    );
    expect(TRADE_MAX_WANTED_QUANTITY).toBe(10);
    expect(migration).toContain(`CHECK (wanted_quantity BETWEEN 1 AND ${TRADE_MAX_WANTED_QUANTITY})`);
  });

  describe("createTradeOffer", () => {
    it("inserts wanted_quantity into trade_offers and returns the stored row for N > 1", async () => {
      const stored = { ...OFFER, wanted_quantity: 3 };
      const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ rows: [stored] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      const result = await createTradeOffer({ ...createInput, wantedQuantity: 3 });

      expect(result).toEqual(maskedOk(stored, false));
      // Normal path: 1 check + 1 INSERT + 1 image mask (#2070).
      expect(roundTrips()).toBe(3);
      expect(pg.insertCalls).toHaveLength(1);
      expect(pg.insertCalls[0].table).toBe(tradeOffers);
      expect(pg.insertCalls[0].values).toMatchObject({
        wanted_card_id: OFFER.wanted_card_id,
        wanted_quantity: 3,
      });
      // The replay row of the check statement reads the real column.
      const replay = (pg.selectCalls[0].fields as { replay: unknown }).replay;
      expect(quantityOf(replay)).toBe('"replay_offer"."wanted_quantity"');
    });

    it("defaults to a 1-copy offer when wantedQuantity is omitted", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ rows: [OFFER] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await createTradeOffer(createInput);

      expect(pg.insertCalls[0].table).toBe(tradeOffers);
      expect(pg.insertCalls[0].values).toMatchObject({ wanted_quantity: 1 });
    });

    it("normal path: the 23505 recovery lookup reads the real column", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }, { rows: [{ ...OFFER, wanted_quantity: 4 }] }],
        inserts: [{ error: { code: "23505", constraint: "idx_trade_offers_offerer_request" } }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await createTradeOffer({ ...createInput, wantedQuantity: 4 });
      expect(quantityOf(pg.selectCalls[1].fields)).toBe('"trade_offers"."wanted_quantity"');
    });
  });

  describe("listTradeOffers", () => {
    it("maps wantedQuantity and not_enough into the DTO", async () => {
      const pg = createDbMock({
        selects: [{
          rows: [
            listRow({ ...OFFER, wanted_quantity: 3 }, { viewerUserId: VIEWER_ID, acceptState: "not_enough" }),
            listRow(
              { ...OFFER, id: "10000000-0000-4000-8000-000000000002", wanted_quantity: 1 },
              { viewerUserId: VIEWER_ID, acceptState: "yes" },
            ),
          ],
        }],
      });
      primeDb(pg);

      const { listTradeOffers } = await import("@/lib/trade");
      const { offers } = await listTradeOffers(listInput);

      expect(offers.map((offer) => offer.wantedQuantity)).toEqual([3, 1]);
      expect(offers.map((offer) => offer.canAccept)).toEqual(["not_enough", "yes"]);
      // 1 page + 1 image mask (#2070).
      expect(roundTrips()).toBe(2);
      // The page statement selects the real column.
      expect(quantityOf((pg.selectCalls[0].fields as { offer: unknown }).offer))
        .toBe('"trade_offers"."wanted_quantity"');
    });

    it("compares owned / unlisted copy COUNTS with wanted_quantity (not_owned → not_enough → all_listed → yes)", async () => {
      const pg = createDbMock({ selects: [{ rows: [] }] });
      primeDb(pg);

      const { listTradeOffers } = await import("@/lib/trade");
      await listTradeOffers(listInput);

      const { sql } = render((pg.selectCalls[0].fields as Record<string, unknown>).acceptState);
      expect(sql).toContain("count(*) AS owned");
      expect(sql).toContain("count(*) FILTER");
      expect(sql).toContain("'not_enough'");
      expect(sql).toContain('"trade_offers"."wanted_quantity"');
      const order = ["'not_owned'", "'not_enough'", "'all_listed'", "'yes'"].map((label) => sql.indexOf(label));
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    });

    it("does not retry an unrelated 42703", async () => {
      const unrelated = { code: "42703", message: 'column "trade_enabled" does not exist' };
      const pg = createDbMock({ selects: [{ error: unrelated }, { rows: [] }] });
      primeDb(pg);

      const { listTradeOffers } = await import("@/lib/trade");
      await expect(listTradeOffers(listInput)).rejects.toBe(unrelated);
      expect(pg.selectCalls).toHaveLength(1);
    });
  });

  describe("listMyTradeOffers", () => {
    it("maps wantedQuantity into the DTO", async () => {
      const pg = createDbMock({
        selects: [{
          rows: [listRow({ ...OFFER, wanted_quantity: 5 }, { viewerUserId: OFFER.offerer_user_id, tradeableState: true })],
        }],
      });
      primeDb(pg);

      const { listMyTradeOffers } = await import("@/lib/trade");
      const { offers } = await listMyTradeOffers("viewer-1", { status: "open" });

      expect(offers[0].wantedQuantity).toBe(5);
      expect(roundTrips()).toBe(2);
    });

    it("does not retry an unrelated 42703", async () => {
      const unrelated = { code: "42703", message: 'column "other" does not exist' };
      const pg = createDbMock({ selects: [{ error: unrelated }, { rows: [] }] });
      primeDb(pg);

      const { listMyTradeOffers } = await import("@/lib/trade");
      await expect(listMyTradeOffers("viewer-1", {})).rejects.toBe(unrelated);
      expect(pg.selectCalls).toHaveLength(1);
    });
  });
});

// -----------------------------------------------------------------------------
// #1790: cards.trade_wantable (「求に指定できる」). The SQL shape of each
// statement and the deploy-window retry are pinned here; the row semantics
// (hidden from the board, refused by the RPC, revived when switched back) are
// proven on real PostgreSQL by tests/integration/trade-visibility-pg.test.ts.
// -----------------------------------------------------------------------------
describe("trade wantable restriction (#1790)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** What Postgres raises while 20261014100000 is not applied yet. */
  const MISSING_WANTABLE_COLUMN = {
    code: "42703",
    message: "column wantable_card.trade_wantable does not exist",
  };
  const createInput = {
    twitchUserId: "viewer-1",
    offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };
  const listInput = {
    streamerId: STREAMER_ID,
    scope: "in_channel" as const,
    page: 1,
    twitchUserId: "viewer-2",
  };
  const WANTABLE_WANTED_OFFER =
    /"cards" AS wantable_card\s+WHERE wantable_card\.id = "trade_offers"\."wanted_card_id"\s+AND wantable_card\.trade_wantable = TRUE/;

  describe("createTradeOffer", () => {
    it("reads the wanted card's flag in the same check statement (no extra round trip)", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ rows: [OFFER] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toMatchObject({ kind: "ok" });
      expect(roundTrips()).toBe(3);
      const wantable = render((pg.selectCalls[0].fields as Record<string, unknown>).wantedWantable);
      expect(wantable.sql).toMatch(
        /"cards" AS wantable_card\s+WHERE wantable_card\.id = "wanted_card"\."id"\s+AND wantable_card\.trade_wantable = TRUE/,
      );
    });

    it("reads the exchange-target list of the OFFERED card's streamer in the same statement", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ rows: [OFFER] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await createTradeOffer(createInput);
      const allowed = render((pg.selectCalls[0].fields as Record<string, unknown>).wantedAllowed);
      // ルールは出品カードの配信者(cards.streamer_id)に紐づく。カードの物理削除で
      // ルールが外れないよう、規則の親子は cards を経由してだけ引く。
      expect(allowed.sql).toMatch(
        /NOT EXISTS \(\s*SELECT 1\s+FROM "cards" AS restriction_offered_card\s+JOIN "trade_wanted_allowlist_rules" AS restriction_rule\s+ON restriction_rule\.streamer_id = restriction_offered_card\.streamer_id\s+WHERE restriction_offered_card\.id = "offered_card"\."id"\s*\)/,
      );
      expect(allowed.sql).toMatch(
        /OR EXISTS \(\s*SELECT 1\s+FROM "cards" AS restriction_offered_card\s+JOIN "trade_wanted_allowlist_items" AS restriction_item\s+ON restriction_item\.streamer_id = restriction_offered_card\.streamer_id\s+WHERE restriction_offered_card\.id = "offered_card"\."id"\s+AND restriction_item\.wanted_card_id = "wanted_card"\."id"\s*\)/,
      );
    });

    it("rejects a wanted card outside the streamer's list without INSERT", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ wantedAllowed: false })] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toEqual({
        kind: "error",
        code: "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED",
      });
      expect(pg.insertCalls).toHaveLength(0);
    });

    it("replays by requestId before the allowlist check", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ replay: OFFER, wantedAllowed: false })] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toEqual(maskedOk(OFFER, true));
    });

    it("rejects a non-wantable wanted card without INSERT", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ wantedWantable: false })] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toEqual({
        kind: "error",
        code: "TRADE_WANTED_CARD_NOT_WANTABLE",
      });
      expect(pg.insertCalls).toHaveLength(0);
    });

    it("keeps answering TRADE_WANTED_CARD_UNAVAILABLE for a hidden card even if it is also not wantable", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow({ wantedCardId: null, wantedStreamerId: null, wantedWantable: false })] }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toEqual({
        kind: "error",
        code: "TRADE_WANTED_CARD_UNAVAILABLE",
      });
    });

    it("replays by requestId before the wantable check", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ replay: OFFER, wantedWantable: false })] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toEqual(maskedOk(OFFER, true));
    });

    it("deploy window: retries the check with every card wantable, for any quantity", async () => {
      const pg = createDbMock({
        selects: [{ error: MISSING_WANTABLE_COLUMN }, { rows: [checkRow()] }],
        inserts: [{ rows: [{ ...OFFER, wanted_quantity: 3 }] }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer({ ...createInput, wantedQuantity: 3 })).resolves.toMatchObject({ kind: "ok" });
      // 1 failed check + 1 retried check + 1 image mask (#2070).
      expect(pg.selectCalls).toHaveLength(3);
      expect(render((pg.selectCalls[0].fields as Record<string, unknown>).wantedWantable).sql)
        .toContain("trade_wantable");
      expect(render((pg.selectCalls[1].fields as Record<string, unknown>).wantedWantable).sql).toBe("TRUE");
      // The quantity column exists, so the INSERT keeps using it.
      expect(pg.insertCalls[0].table).toBe(tradeOffers);
    });

    it("does not retry a wantable message that is not SQLSTATE 42703", async () => {
      const other = { code: "XX000", message: "column wantable_card.trade_wantable does not exist" };
      const pg = createDbMock({ selects: [{ error: other }, { rows: [checkRow()] }] });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).rejects.toBe(other);
      expect(pg.selectCalls).toHaveLength(1);
    });
  });

  describe("listTradeOffers", () => {
    it("hides offers whose wanted card is not wantable, for every viewer, in the SQL WHERE", async () => {
      const pg = createDbMock({ selects: [{ rows: [] }] });
      primeDb(pg);

      const { listTradeOffers } = await import("@/lib/trade");
      await listTradeOffers(listInput);
      await listTradeOffers({ ...listInput, twitchUserId: undefined });

      for (const call of pg.selectCalls) {
        expect(render(call.where).sql).toMatch(WANTABLE_WANTED_OFFER);
      }
      // Only the wanted side is restricted (giving a card is never limited).
      expect(render(pg.selectCalls[0].where).sql).not.toMatch(
        /wantable_card\.id = "trade_offers"\."offered_card_id"/,
      );
      expect(roundTrips()).toBe(2);
    });

    it("deploy window: retries once without the wantable condition", async () => {
      const pg = createDbMock({
        selects: [
          { error: MISSING_WANTABLE_COLUMN },
          { rows: [listRow(OFFER, { viewerUserId: VIEWER_ID, acceptState: "yes" })] },
        ],
      });
      primeDb(pg);

      const { listTradeOffers } = await import("@/lib/trade");
      const { offers } = await listTradeOffers(listInput);
      expect(offers).toHaveLength(1);
      // 1 failed page + 1 retried page + 1 image mask (#2070).
      expect(pg.selectCalls).toHaveLength(3);
      expect(render(pg.selectCalls[1].where).sql).not.toContain("trade_wantable");
    });
  });

  describe("listMyTradeOffers", () => {
    it("counts a non-wantable wanted card as not tradeable (same statement)", async () => {
      const pg = createDbMock({
        selects: [{ rows: [listRow(OFFER, { viewerUserId: OFFER.offerer_user_id, tradeableState: false })] }],
      });
      primeDb(pg);

      const { listMyTradeOffers } = await import("@/lib/trade");
      const { offers } = await listMyTradeOffers("viewer-1", { status: "open" });
      expect(offers[0].tradeable).toBe(false);
      expect(roundTrips()).toBe(2);
      const state = render((pg.selectCalls[0].fields as Record<string, unknown>).tradeableState);
      expect(state.sql).toMatch(WANTABLE_WANTED_OFFER);
      // The listing itself is not filtered: the offerer must still find it.
      expect(render(pg.selectCalls[0].where).sql).not.toContain("trade_wantable");
    });

    it("deploy window: retries once with every card wantable", async () => {
      const pg = createDbMock({
        selects: [
          { error: MISSING_WANTABLE_COLUMN },
          { rows: [listRow(OFFER, { viewerUserId: OFFER.offerer_user_id, tradeableState: true })] },
        ],
      });
      primeDb(pg);

      const { listMyTradeOffers } = await import("@/lib/trade");
      const { offers } = await listMyTradeOffers("viewer-1", { status: "open" });
      expect(offers[0].tradeable).toBe(true);
      // 1 failed page + 1 retried page + 1 image mask (#2070).
      expect(pg.selectCalls).toHaveLength(3);
      const retryState = render((pg.selectCalls[1].fields as Record<string, unknown>).tradeableState);
      expect(retryState.sql).not.toContain("trade_wantable");
    });
  });

  describe("listWantableCards", () => {
    it("drops non-wantable cards in the SQL WHERE", async () => {
      const pg = createDbMock({ selects: [{ rows: [] }] });
      primeDb(pg);

      const { listWantableCards } = await import("@/lib/trade");
      await listWantableCards("viewer-2", STREAMER_ID);
      expect(render(pg.selectCalls[0].where).sql).toMatch(
        /"cards" AS wantable_card\s+WHERE wantable_card\.id = "cards"\."id"\s+AND wantable_card\.trade_wantable = TRUE/,
      );
      expect(roundTrips()).toBe(1);
    });

    it("deploy window: retries once with every card wantable", async () => {
      const pg = createDbMock({
        selects: [
          { error: MISSING_WANTABLE_COLUMN },
          { rows: [{
            cardId: OFFER.wanted_card_id,
            name: "Want",
            rarity: "epic",
            rarityOrder: 1,
            imageUrl: null,
            isOwned: false,
            nameVisible: true,
            imageVisible: true,
          }] },
        ],
      });
      primeDb(pg);

      const { listWantableCards } = await import("@/lib/trade");
      await expect(listWantableCards(null, STREAMER_ID)).resolves.toHaveLength(1);
      // failed query + retried query + the #N number-table query (rows exist).
      expect(pg.selectCalls).toHaveLength(3);
      expect(render(pg.selectCalls[1].where).sql).not.toContain("trade_wantable");
    });
  });
});

// -----------------------------------------------------------------------------
// #1791: copy locks shared with auctions, and the deploy window of
// 20261018030000_trade_auctions.sql. The lock rule itself (trade_copy_locked,
// trigger, accept) is proven on real PostgreSQL by
// tests/integration/trade-auction-pg.test.ts.
// -----------------------------------------------------------------------------
describe("trade copy locks / auction deploy window (#1791)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** What PostgreSQL raises while 20261018030000 is not applied yet. */
  const MISSING_LOCK_FUNCTION = {
    code: "42883",
    message: "function public.trade_copy_locked(uuid) does not exist",
  };
  const MISSING_AUCTION_TABLE = {
    code: "42P01",
    message: 'relation "public.trade_auctions" does not exist',
  };
  /** Drizzle wraps the driver error; the SQL text mentions every name. */
  function drizzleWrapped(cause: Record<string, unknown>) {
    return Object.assign(
      new Error('Failed query: select public.trade_copy_locked($1) ... from "public"."trade_auctions"'),
      { cause },
    );
  }
  const createInput = {
    twitchUserId: "viewer-1",
    offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };

  describe("isTradeAuctionSchemaMissingError", () => {
    it.each([
      ["missing lock function (42883)", MISSING_LOCK_FUNCTION, true],
      ["missing auction table (42P01)", MISSING_AUCTION_TABLE, true],
      ["missing RPC", { code: "42883", message: "function public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid) does not exist" }, true],
      ["another missing table", { code: "42P01", message: 'relation "public.something_else" does not exist' }, false],
      ["another missing function", { code: "42883", message: "function public.accept_trade_offer(text, uuid, uuid, smallint) does not exist" }, false],
      ["auction name with another SQLSTATE", { code: "42703", message: "column trade_auctions.foo does not exist" }, false],
    ])("%s → %s", async (_label, cause, expected) => {
      const { isTradeAuctionSchemaMissingError } = await import("@/lib/trade");
      expect(isTradeAuctionSchemaMissingError(drizzleWrapped(cause))).toBe(expected);
      expect(isTradeAuctionSchemaMissingError(cause)).toBe(expected);
    });

    it("does not match when the code and the name are on different layers", async () => {
      const { isTradeAuctionSchemaMissingError } = await import("@/lib/trade");
      // The top-level SQL text names the auction objects, but the real cause
      // is an unrelated missing table.
      expect(isTradeAuctionSchemaMissingError(drizzleWrapped({
        code: "42P01",
        message: 'relation "public.unrelated" does not exist',
      }))).toBe(false);
    });
  });

  describe("createTradeOffer", () => {
    it("deploy window: retries the check with the pre-auction lock rule and the offers-only limit", async () => {
      const pg = createDbMock({
        selects: [{ error: drizzleWrapped(MISSING_LOCK_FUNCTION) }, { rows: [checkRow()] }],
        inserts: [{ rows: [OFFER] }],
      });
      primeDb(pg);

      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toMatchObject({ kind: "ok" });
      // 1 failed check + 1 retried check + 1 image mask (#2070).
      expect(pg.selectCalls).toHaveLength(3);
      const first = pg.selectCalls[0].fields as Record<string, unknown>;
      const second = pg.selectCalls[1].fields as Record<string, unknown>;
      expect(render(first.offeredCopyListed).sql).toContain("trade_copy_locked");
      expect(render(second.offeredCopyListed).sql).not.toContain("trade_copy_locked");
      expect(render(second.offeredCopyListed).sql).toContain("open_listing.status = 'open'");
      expect(render(second.openOfferCount).sql).not.toContain("trade_auctions");
    });

    it("deploy window: a missing table converges the same way", async () => {
      const pg = createDbMock({
        selects: [{ error: drizzleWrapped(MISSING_AUCTION_TABLE) }, { rows: [checkRow()] }],
        inserts: [{ rows: [OFFER] }],
      });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).resolves.toMatchObject({ kind: "ok" });
      // 1 failed check + 1 retried check + 1 image mask (#2070).
      expect(pg.selectCalls).toHaveLength(3);
    });

    it("rethrows an unrelated missing relation without retrying", async () => {
      const unrelated = drizzleWrapped({ code: "42P01", message: 'relation "public.unrelated" does not exist' });
      const pg = createDbMock({ selects: [{ error: unrelated }] });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).rejects.toBe(unrelated);
      expect(pg.selectCalls).toHaveLength(1);
    });

    it("rejects a copy locked by an auction/bid (precheck) without INSERT", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ offeredCopyListed: true })] }] });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput))
        .resolves.toEqual({ kind: "error", code: "TRADE_CARD_ALREADY_LISTED" });
      expect(pg.insertCalls).toHaveLength(0);
    });

    it("counts auction listings against the shared limit", async () => {
      const pg = createDbMock({ selects: [{ rows: [checkRow({ openOfferCount: 10 })] }] });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput))
        .resolves.toEqual({ kind: "error", code: "TRADE_OFFER_LIMIT" });
    });

    it("maps the trigger's TRADE_CARD_LOCKED (P0001) to TRADE_CARD_ALREADY_LISTED without follow-up reads", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }],
        inserts: [{ error: drizzleWrapped({ code: "P0001", message: "TRADE_CARD_LOCKED" }) }],
      });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput))
        .resolves.toEqual({ kind: "error", code: "TRADE_CARD_ALREADY_LISTED" });
      // No 23505 recovery lookups.
      expect(pg.selectCalls).toHaveLength(1);
    });

    it("maps the trigger's TRADE_CARD_NOT_OWNED (P0001) to TRADE_CARD_NOT_OWNED", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }],
        inserts: [{ error: { code: "P0001", message: "TRADE_CARD_NOT_OWNED" } }],
      });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput))
        .resolves.toEqual({ kind: "error", code: "TRADE_CARD_NOT_OWNED" });
    });

    it("rethrows other P0001 errors", async () => {
      const other = { code: "P0001", message: "SOMETHING_ELSE" };
      const pg = createDbMock({ selects: [{ rows: [checkRow()] }], inserts: [{ error: other }] });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).rejects.toBe(other);
    });

    it("keeps the existing 23505 replay recovery", async () => {
      const pg = createDbMock({
        selects: [{ rows: [checkRow()] }, { rows: [OFFER] }],
        inserts: [{ error: { code: "23505", constraint_name: "idx_trade_offers_offerer_request" } }],
      });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput))
        .resolves.toEqual(maskedOk(OFFER, true));
    });
  });

  describe("listTradeOffers / listTradeableOwnedCopies", () => {
    it("listTradeOffers: deploy window retries canAccept with the pre-auction rule", async () => {
      const pg = createDbMock({
        selects: [{ error: drizzleWrapped(MISSING_LOCK_FUNCTION) }, { rows: [] }],
      });
      primeDb(pg);
      const { listTradeOffers } = await import("@/lib/trade");
      await listTradeOffers({ streamerId: STREAMER_ID, scope: "in_channel", page: 1, twitchUserId: "viewer-2" });
      expect(pg.selectCalls).toHaveLength(2);
      const state = render((pg.selectCalls[1].fields as Record<string, unknown>).acceptState);
      expect(state.sql).not.toContain("trade_copy_locked");
      expect(state.sql).toContain("open_listing.offered_user_card_id = accept_owned.id");
    });

    it("listTradeableOwnedCopies: deploy window retries isListed with the pre-auction rule", async () => {
      const pg = createDbMock({
        selects: [{ error: drizzleWrapped(MISSING_AUCTION_TABLE) }, { rows: [] }],
      });
      primeDb(pg);
      const { listTradeableOwnedCopies } = await import("@/lib/trade");
      await expect(listTradeableOwnedCopies("viewer-2", STREAMER_ID)).resolves.toEqual([]);
      expect(pg.selectCalls).toHaveLength(2);
      expect(render((pg.selectCalls[1].fields as Record<string, unknown>).isListed).sql)
        .toContain('open_listing.offered_user_card_id = "user_cards"."id"');
    });
  });

  // ---------------------------------------------------------------------------
  // Card visibility (security): a card hidden from the viewer must behave like a
  // non-existent card, both when creating an offer and on the public board.
  //
  // Regression: createTradeOffer used to look the wanted card up by id +
  // is_active only, so any signed-in user could read the name/rarity/image of a
  // card whose streamer hides unowned cards (the snapshot is echoed back by
  // POST /api/trades), and listTradeOffers returned snapshots of such cards.
  //
  // These are mock-based like the rest of this file: they pin the SQL the
  // service sends. (The correlated-EXISTS resolution itself was verified on a
  // real PostgreSQL; see the PR description.)
  // ---------------------------------------------------------------------------
  const render = (where: unknown) => new PgDialect().sqlToQuery(where as SQL);

  it("list: an anonymous viewer owns nothing, so there is no ownership branch", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);

    const { listTradeOffers } = await import("@/lib/trade");
    await listTradeOffers({
      streamerId: OFFER.offered_streamer_id,
      scope: "in_channel",
      page: 1,
    });

    const where = render(pg.selectCalls[0].where);
    expect(where.sql).toContain('visible_card.id = "trade_offers"."offered_card_id"');
    expect(where.sql).toContain('visible_card.id = "trade_offers"."wanted_card_id"');
    expect(where.sql).toContain("visible_streamer.show_unowned_cards = TRUE");
    expect(where.sql).not.toContain("visible_owned");
  });
});


// -----------------------------------------------------------------------------
// 未所持カードの項目別可視性（#2070 フォローアップ）
//
// 規則の根拠:
//   * 行レベル（行を返す）= is_active AND (所持 OR show_unowned_cards)。
//     マスタースイッチを落とすと、コレクション画面では非公開なのにトレード板
//     だけが side channel になる。名前/画像の公開可否は行の存在に影響しない
//     （全項目非公開でも #N で選べる）。
//   * 名前 = 所持 OR resolveUnownedCardVisibility(...).name
//   * 画像 = 所持 OR resolveUnownedCardVisibility(...).image
//   * 旧 trade_unowned_card_names_visible (#2070) は廃止。コードは参照しない。
//   * 新3列の 42703 は withUnownedCardItemColumnFallback が旧 details 規則で
//     1回だけ再試行する。
// -----------------------------------------------------------------------------
describe("trade unowned card item visibility (follow-up of #2070)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const createInput = {
    twitchUserId: "viewer-1",
    offered: { kind: "copy" as const, userCardId: OFFER.offered_user_card_id },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };
  const listInput = {
    streamerId: STREAMER_ID,
    scope: "in_channel" as const,
    page: 1,
    twitchUserId: "viewer-2",
  };
  const MISSING_ITEM_COLUMN = {
    code: "42703",
    message: "column name_streamer.show_unowned_card_name does not exist",
  };

  it("row visibility is ownership OR show_unowned_cards, with is_active, and never the item columns", async () => {
    const { cardVisibleTo } = await import("@/lib/trade");
    // 閲覧者あり: 所持の分岐（visible_owned）と show_unowned_cards の OR。
    const viewer = render(cardVisibleTo(cards.id, drizzleSql`${VIEWER_ID}::uuid`));
    expect(viewer.sql).toContain("visible_streamer.show_unowned_cards = TRUE");
    expect(viewer.sql).toContain("visible_owned.user_id");
    // 匿名閲覧者: 所持の分岐を持たず（FALSE）、マスタースイッチだけで決まる。
    const anonymous = render(cardVisibleTo(cards.id, null));
    expect(anonymous.sql).toContain("visible_streamer.show_unowned_cards = TRUE");
    expect(anonymous.sql).not.toContain("visible_owned");

    for (const rendered of [viewer, anonymous]) {
      // is_active は従来どおり必須。
      expect(rendered.sql).toContain("visible_card.is_active = TRUE");
      // 旧 details / 旧 trade-only 設定 / 新3列は行の可視性に現れない。
      expect(rendered.sql).not.toContain("show_unowned_card_details");
      expect(rendered.sql).not.toContain("trade_unowned_card_names_visible");
      expect(rendered.sql).not.toContain("show_unowned_card_name");
    }
  });

  // SQL 断片は drizzle の列オブジェクト（別名 streamers）を使うため
  // `"name_streamer"."..."` と引用符付きで描画される。判定用に引用符を落とす。
  const unquoted = (fragment: unknown) => render(fragment).sql.replace(/"/g, "");
  const occurrences = (text: string, needle: string) =>
    text.split(needle).length - 1;

  it("name visibility uses the resolved name flag (rule a/c/d) and never is_active", async () => {
    const { cardNameVisibleTo } = await import("@/lib/trade");
    const sql = unquoted(cardNameVisibleTo(cards.id, drizzleSql`${VIEWER_ID}::uuid`));
    expect(sql).toContain("name_streamer.show_unowned_cards = TRUE");
    // 対象列は「項目の判定」と「ガード c」の2回、他の項目列はガード c の1回だけ。
    expect(occurrences(sql, "name_streamer.show_unowned_card_name = TRUE")).toBe(2);
    expect(occurrences(sql, "name_streamer.show_unowned_card_image = TRUE")).toBe(1);
    // ガード c: details=false かつ3列すべて true のときだけ全非公開へ倒す。
    expect(sql).toContain("name_streamer.show_unowned_card_details = FALSE");
    expect(sql).toContain("name_streamer.show_unowned_card_description = TRUE");
    expect(sql).toContain("name_owned.user_id");
    expect(sql).not.toContain("trade_unowned_card_names_visible");
    expect(sql).not.toContain("is_active");
  });

  it("image visibility uses the resolved image flag only (name-only and image-only are independent)", async () => {
    const { cardImageVisibleTo } = await import("@/lib/trade");
    const sql = unquoted(cardImageVisibleTo(cards.id, drizzleSql`${VIEWER_ID}::uuid`));
    expect(sql).toContain("image_streamer.show_unowned_cards = TRUE");
    // 画像の項目列が2回（項目 + ガード c）、名前の項目列はガード c の1回だけ。
    expect(occurrences(sql, "image_streamer.show_unowned_card_image = TRUE")).toBe(2);
    expect(occurrences(sql, "image_streamer.show_unowned_card_name = TRUE")).toBe(1);
    expect(sql).not.toContain("trade_unowned_card_names_visible");
    expect(sql).not.toContain("is_active");
    expect(sql).toContain("image_owned.user_id");
  });

  it("the board WHERE uses the row rule only (item masking happens at read time)", async () => {
    const pg = createDbMock({ selects: [{ rows: [] }] });
    primeDb(pg);
    const { listTradeOffers } = await import("@/lib/trade");
    await listTradeOffers(listInput);
    const where = render(pg.selectCalls[0].where).sql;
    expect(where).toContain("visible_streamer.show_unowned_cards = TRUE");
    expect(where).not.toContain("show_unowned_card_name");
    expect(where).not.toContain("trade_unowned_card_names_visible");
  });

  // ---------------------------------------------------------------------------
  // 列欠落の縮退: 新3列の 42703 を検知したら、旧 details 規則でもう一度だけ
  // 実行され、成功する。42703 以外は再試行しない。
  //
  // 画像/名前マスク自身のフォールバックは
  // tests/unit/trade-image-mask.test.ts、オークション側は
  // tests/unit/trade-auction-service.test.ts に置く。
  // ---------------------------------------------------------------------------
  describe("deploy window: the three item columns are missing", () => {
    it("listWantableCards retries with the legacy details rule", async () => {
      const pg = createDbMock({
        selects: [{ error: MISSING_ITEM_COLUMN }, { rows: [] }],
      });
      primeDb(pg);
      const { listWantableCards } = await import("@/lib/trade");
      await expect(listWantableCards("viewer-2", STREAMER_ID)).resolves.toEqual([]);
      // 項目別公開の SQL は WHERE ではなく SELECT の nameVisible/imageVisible。
      const before = render(
        (pg.selectCalls[0].fields as Record<string, unknown>).nameVisible,
      ).sql;
      const after = render(
        (pg.selectCalls[1].fields as Record<string, unknown>).nameVisible,
      ).sql;
      expect(before).toContain("show_unowned_card_name");
      expect(after).not.toContain("show_unowned_card_name");
      expect(after).toContain("show_unowned_card_details");
    });

    it("getTradeBoardStreamer selects NULL item flags in the safe-column retry and resolves via details", async () => {
      const pg = createDbMock({
        selects: [
          { error: MISSING_ITEM_COLUMN },
          {
            rows: [{
              id: STREAMER_ID,
              twitchUsername: "channel",
              twitchDisplayName: "Channel",
              twitchProfileImageUrl: null,
              showUnownedCards: true,
              showUnownedCardDetails: true,
              tradeEnabled: true,
              crossChannelTradeEnabled: true,
            }],
          },
        ],
      });
      primeDb(pg);
      const { getTradeBoardStreamer } = await import("@/lib/trade");
      const board = await getTradeBoardStreamer(STREAMER_ID);
      // 規則 b: 新3列が取れない → 旧 details=true で名前・画像とも公開。
      expect(board).toMatchObject({
        revealsUnownedCards: true,
        revealsUnownedCardNames: true,
        revealsUnownedCardImages: true,
      });
      const safeFields = pg.selectCalls[1].fields as Record<string, unknown>;
      expect(render(safeFields.showUnownedCardName).sql).toBe("NULL");
      expect(render(safeFields.showUnownedCardImage).sql).toBe("NULL");
      expect(render(safeFields.showUnownedCardDescription).sql).toBe("NULL");
    });

    it("rethrows an unrelated 42703 without retrying", async () => {
      const other = { code: "42703", message: 'column streamers.some_other_column does not exist' };
      const pg = createDbMock({ selects: [{ error: other }, { rows: [checkRow()] }] });
      primeDb(pg);
      const { createTradeOffer } = await import("@/lib/trade");
      await expect(createTradeOffer(createInput)).rejects.toBe(other);
      expect(pg.selectCalls).toHaveLength(1);
    });
  });
});

/**
 * Multi-copy listing: a "card" selection goes through the create_trade_offer
 * RPC (which locks and picks the copies) instead of the single-row INSERT. The
 * copy-path tests above keep their own round-trip budget unchanged.
 */
describe("createTradeOffer with a card selection (multi-copy listing)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // 40P01 retry delay is jittered; pin it to 0 ms.
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  const input = {
    twitchUserId: "viewer-1",
    offered: { kind: "card" as const, cardId: OFFER.offered_card_id, quantity: 3 },
    wantedCardId: OFFER.wanted_card_id!,
    requestId: OFFER.request_id!,
  };
  const STORED = { ...OFFER, offered_quantity: 3 };
  /** The card selection joins no single copy; it counts the viewer's copies. */
  const cardCheck = (overrides: Record<string, unknown> = {}) =>
    checkRow({ offeredUserCardId: null, offeredOwnedCount: 5, offeredFreeCount: 5, ...overrides });
  const rpcOk = (idempotentReplay = false) => [{
    result: { success: true, offer: STORED, offeredUserCardIds: [STORED.offered_user_card_id], idempotentReplay },
  }];
  function prime(config: Parameters<typeof createDbMock>[0], sqlMock: ReturnType<typeof vi.fn>) {
    const pg = createDbMock(config);
    vi.mocked(getDb).mockResolvedValue({ db: pg.db, sql: sqlMock } as never);
    return pg;
  }

  it("calls the RPC with the card and quantity, reads the row back and never INSERTs", async () => {
    const sqlMock = vi.fn().mockResolvedValue(rpcOk());
    const pg = prime({ selects: [{ rows: [cardCheck()] }, { rows: [STORED] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer({ ...input, wantedQuantity: 2 })).resolves.toEqual(maskedOk(STORED, false));

    expect(pg.insertCalls).toHaveLength(0);
    expect(sqlMock).toHaveBeenCalledTimes(1);
    const [strings, ...values] = sqlMock.mock.calls[0] as [readonly string[], ...unknown[]];
    expect(strings.join("?")).toContain("public.create_trade_offer(");
    expect(values).toEqual(["viewer-1", OFFER.offered_card_id, 3, OFFER.wanted_card_id, 2, OFFER.request_id]);
    // check + read-back + image mask go through withDbRetry; the RPC does not.
    expect(roundTrips()).toBe(3);
  });

  it.each([
    // Owning no copy is answered before anything about the card (here: that it
    // is inactive) so it cannot be probed.
    ["no copy owned", { offeredOwnedCount: 0, offeredFreeCount: 0, offeredIsActive: false }, "TRADE_CARD_NOT_OWNED"],
    ["fewer free copies than requested", { offeredFreeCount: 2 }, "TRADE_NOT_ENOUGH_CARDS"],
    ["inactive card", { offeredIsActive: false }, "TRADE_OFFERED_CARD_INACTIVE"],
  ])("answers %s without calling the RPC", async (_label, overrides, code) => {
    const sqlMock = vi.fn();
    prime({ selects: [{ rows: [cardCheck(overrides)] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual({ kind: "error", code });
    expect(sqlMock).not.toHaveBeenCalled();
  });

  it.each([
    ["NOT_ENOUGH_CARDS", "TRADE_NOT_ENOUGH_CARDS"],
    ["OFFER_LIMIT", "TRADE_OFFER_LIMIT"],
    ["CARD_NOT_OWNED", "TRADE_CARD_NOT_OWNED"],
    ["OFFERED_CARD_INACTIVE", "TRADE_OFFERED_CARD_INACTIVE"],
    ["SAME_CARD", "TRADE_SAME_CARD"],
    ["WANTED_CARD_UNAVAILABLE", "TRADE_WANTED_CARD_UNAVAILABLE"],
    ["INVALID_QUANTITY", "INVALID_REQUEST"],
  ])("maps the RPC error %s to %s", async (error, code) => {
    const sqlMock = vi.fn().mockResolvedValue([{ result: { success: false, error } }]);
    prime({ selects: [{ rows: [cardCheck()] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual({ kind: "error", code });
  });

  it.each([
    ["an unknown error", { success: false, error: "SOMETHING_NEW" }],
    ["a success without an offer row", { success: true }],
  ])("throws on %s instead of reporting success", async (_label, result) => {
    const sqlMock = vi.fn().mockResolvedValue([{ result }]);
    prime({ selects: [{ rows: [cardCheck()] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).rejects.toThrow("create_trade_offer returned");
  });

  it("retries a deadlock (40P01) once with the same requestId", async () => {
    const sqlMock = vi.fn().mockRejectedValueOnce({ code: "40P01" }).mockResolvedValueOnce(rpcOk(true));
    prime({ selects: [{ rows: [cardCheck()] }, { rows: [STORED] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual(maskedOk(STORED, true));
    expect(sqlMock).toHaveBeenCalledTimes(2);
    expect(sqlMock.mock.calls[1].slice(1)).toEqual(sqlMock.mock.calls[0].slice(1));
  });

  it("answers TRADE_BUSY when the retry deadlocks too", async () => {
    const sqlMock = vi.fn().mockRejectedValue({ code: "40P01" });
    prime({ selects: [{ rows: [cardCheck()] }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    await expect(createTradeOffer(input)).resolves.toEqual({ kind: "error", code: "TRADE_BUSY" });
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it("still reports the committed offer, names and images blanked, when the read-back fails", async () => {
    const sqlMock = vi.fn().mockResolvedValue(rpcOk());
    prime({ selects: [{ rows: [cardCheck()] }, { error: new Error("read-back failed") }] }, sqlMock);

    const { createTradeOffer } = await import("@/lib/trade");
    const result = await createTradeOffer(input);

    expect(result).toMatchObject({
      kind: "ok",
      idempotentReplay: false,
      offer: { id: STORED.id, offered_quantity: 3 },
      offeredCard: { name: "", imageUrl: null },
      wantedCard: { name: "", imageUrl: null },
    });
    expect(JSON.stringify(result)).not.toContain("example.test");
  });
});
