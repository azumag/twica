import { beforeEach, describe, expect, it, vi } from "vitest";

import { sql as drizzleSql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { getDb } from "@/lib/db/client";

vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/db/retry", () => ({
  withDbRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

const TRADE_ID = "11111111-1111-4111-8111-111111111111";
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const RECEIVED_CARD_ID = "33333333-3333-4333-8333-333333333333";
const GIVEN_CARD_ID = "44444444-4444-4444-8444-444444444444";

function rpcSuccess(overrides: Record<string, unknown> = {}) {
  return {
    success: true,
    tradeOfferId: TRADE_ID,
    receivedUserCardId: RECEIVED_CARD_ID,
    receivedUserCardIds: [RECEIVED_CARD_ID],
    offeredQuantity: 1,
    givenUserCardId: GIVEN_CARD_ID,
    offeredCardSnapshot: { name: "Offered", rarity: "rare", imageUrl: null },
    wantedCardSnapshot: { name: "Wanted", rarity: "common", imageUrl: null },
    completedAt: "2026-10-04T00:00:00.000Z",
    idempotentReplay: false,
    ...overrides,
  };
}

/**
 * 成功応答は読み取り時マスク（maskTradeCards）を通る。DB ダブルが可視性
 * クエリに何も返さない既定では、名前・画像・番号がすべて落ちる
 * （deny-by-default / fail-closed）。
 */
function maskedRpcSuccess(result: Record<string, unknown> = rpcSuccess()): Record<string, unknown> {
  const mask = (snapshot: unknown) => ({
    ...(snapshot as Record<string, unknown>),
    name: "",
    imageUrl: null,
    collectionNumber: null,
  });
  return {
    ...result,
    offeredCardSnapshot: mask(result.offeredCardSnapshot),
    wantedCardSnapshot: mask(result.wantedCardSnapshot),
  };
}

const ACCEPTOR_ID = "55555555-5555-4555-8555-555555555555";
const OFFERER_ID = "66666666-6666-4666-8666-666666666666";
const OFFERED_CARD_ID = "77777777-7777-4777-8777-777777777777";
const WANTED_CARD_ID = "88888888-8888-4888-8888-888888888888";

/** Precheck row of an open offer that passes every API-layer rule. */
function precheckRow(overrides: Record<string, unknown> = {}) {
  return {
    // Resolved in the same statement from the session's twitch_user_id.
    acceptorUserId: ACCEPTOR_ID,
    status: "open",
    offererUserId: OFFERER_ID,
    acceptedByUserId: null,
    acceptedRequestId: null,
    offeredCardId: OFFERED_CARD_ID,
    wantedCardId: WANTED_CARD_ID,
    offeredActive: true,
    wantedActive: true,
    wantedWantable: true,
    wantedAllowed: true,
    offeredVisible: true,
    ...overrides,
  };
}

/**
 * Drizzle select-chain mock. Each db.select() consumes the next rows entry.
 * The precheck is ONE statement (offer row + acceptor id resolved in SQL),
 * so a normal accept consumes exactly one entry.
 */
type SelectStep = Array<Record<string, unknown>> | { error: unknown };

function createSelectDb(selectRows: SelectStep[]) {
  let index = 0;
  const calls: Array<{ fields: unknown; where?: unknown }> = [];
  const db = {
    select: vi.fn((fields: unknown) => {
      const call: { fields: unknown; where?: unknown } = { fields };
      calls.push(call);
      const step = selectRows[index++] ?? [];
      const builder: Record<string, unknown> = {};
      builder.from = () => builder;
      builder.where = (where: unknown) => {
        call.where = where;
        return builder;
      };
      builder.limit = () => builder;
      builder.then = (onFulfilled: (value: unknown) => unknown, onRejected: (reason: unknown) => unknown) =>
        (Array.isArray(step) ? Promise.resolve(step) : Promise.reject(step.error)).then(onFulfilled, onRejected);
      return builder;
    }),
  };
  return { db, calls };
}

function primeSql(
  sqlMock: ReturnType<typeof vi.fn>,
  selectRows: SelectStep[] = [[precheckRow()]],
) {
  const selectDb = createSelectDb(selectRows);
  vi.mocked(getDb).mockResolvedValue({ db: selectDb.db, sql: sqlMock } as never);
  return selectDb;
}

const ACCEPT_INPUT = {
  twitchUserId: "viewer-1",
  tradeOfferId: TRADE_ID,
  requestId: REQUEST_ID,
};

/** Text and bound values of the n-th tagged-template call of the sql mock. */
function sqlCall(sqlMock: ReturnType<typeof vi.fn>, n: number) {
  const [strings, ...values] = sqlMock.mock.calls[n] as [readonly string[], ...unknown[]];
  return { text: strings.join("?"), values };
}

describe("acceptTradeOffer (#724)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  it("returns the RPC success payload with the name/image/number mask applied", async () => {
    const result = rpcSuccess();
    const sqlMock = vi.fn().mockResolvedValue([{ result }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        twitchUserId: "viewer-1",
        tradeOfferId: TRADE_ID,
        requestId: REQUEST_ID,
      }),
    ).resolves.toEqual(maskedRpcSuccess(result));
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  // #2061: PostgreSQL's uuid output is lowercase, while isCanonicalUuid also
  // accepts the uppercase spelling a client may send. The RPC already
  // committed the transfer by the time this payload is validated, so an
  // exact-string comparison would turn a successful accept into a 500. The
  // id comparison alone must ignore case.
  it("accepts a lowercase RPC result when the caller supplied an uppercase offer id (#2061)", async () => {
    // A real hex id: the TRADE_ID fixture is digits only, which do not change
    // under toUpperCase().
    const hexTradeId = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d";
    const result = rpcSuccess({ tradeOfferId: hexTradeId });
    const sqlMock = vi.fn().mockResolvedValue([{ result }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        ...ACCEPT_INPUT,
        tradeOfferId: hexTradeId.toUpperCase(),
      }),
    ).resolves.toEqual(maskedRpcSuccess(result));
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["missing success fields", { success: true }],
    ["mismatched trade offer", rpcSuccess({ tradeOfferId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })],
    ["invalid received card id", rpcSuccess({ receivedUserCardId: "not-a-uuid" })],
    ["missing received card id list", rpcSuccess({ receivedUserCardIds: undefined })],
    ["received list shorter than offeredQuantity", rpcSuccess({ offeredQuantity: 2 })],
    ["received list without the representative copy", rpcSuccess({ receivedUserCardIds: [GIVEN_CARD_ID] })],
    ["non-uuid in the received list", rpcSuccess({ offeredQuantity: 2, receivedUserCardIds: [RECEIVED_CARD_ID, "x"] })],
    ["invalid completion timestamp", rpcSuccess({ completedAt: "not-a-date" })],
    ["invalid replay flag", rpcSuccess({ idempotentReplay: "false" })],
    ["unknown failure code", { success: false, error: "FUTURE_UNKNOWN_ERROR" }],
  ])("fails closed on %s RPC payload", async (_description, result) => {
    const sqlMock = vi.fn().mockResolvedValue([{ result }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        twitchUserId: "viewer-1",
        tradeOfferId: TRADE_ID,
        requestId: REQUEST_ID,
      }),
    ).rejects.toThrow("accept_trade_offer returned an invalid response");
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("retries SQLSTATE 40P01 exactly once with the same requestId", async () => {
    const success = rpcSuccess({ idempotentReplay: true });
    const sqlMock = vi.fn()
      .mockRejectedValueOnce({ code: "40P01" })
      .mockResolvedValueOnce([{ result: success }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        twitchUserId: "viewer-1",
        tradeOfferId: TRADE_ID,
        requestId: REQUEST_ID,
      }),
    ).resolves.toEqual(maskedRpcSuccess(success));

    expect(sqlMock).toHaveBeenCalledTimes(2);
    expect(sqlMock.mock.calls[0].slice(1)).toEqual(sqlMock.mock.calls[1].slice(1));
  });

  it("maps a second 40P01 to TRADE_BUSY instead of retrying forever", async () => {
    const sqlMock = vi.fn()
      .mockRejectedValueOnce({ code: "40P01" })
      .mockRejectedValueOnce({ code: "40P01" });
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        twitchUserId: "viewer-1",
        tradeOfferId: TRADE_ID,
        requestId: REQUEST_ID,
      }),
    ).resolves.toEqual({ success: false, error: "TRADE_BUSY" });
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-deadlock database errors", async () => {
    const error = Object.assign(new Error("connection failed"), { code: "08006" });
    const sqlMock = vi.fn().mockRejectedValue(error);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(
      acceptTradeOffer({
        twitchUserId: "viewer-1",
        tradeOfferId: TRADE_ID,
        requestId: REQUEST_ID,
      }),
    ).rejects.toBe(error);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("calls the 4-argument RPC with the viewer's expected quantity cast to smallint (#1789)", async () => {
    const sqlMock = vi.fn().mockResolvedValue([{ result: rpcSuccess() }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await acceptTradeOffer({ ...ACCEPT_INPUT, expectedQuantity: 3 });

    expect(sqlMock).toHaveBeenCalledTimes(1);
    const call = sqlCall(sqlMock, 0);
    expect(call.text).toContain("public.accept_trade_offer(");
    expect(call.text).toContain("::uuid");
    expect(call.text).toContain("::smallint");
    expect(call.values).toEqual(["viewer-1", TRADE_ID, REQUEST_ID, 3, 1]);
  });

  it("defaults the expected quantity to 1 (#1789)", async () => {
    const sqlMock = vi.fn().mockResolvedValue([{ result: rpcSuccess() }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await acceptTradeOffer(ACCEPT_INPUT);

    expect(sqlCall(sqlMock, 0).values).toEqual(["viewer-1", TRADE_ID, REQUEST_ID, 1, 1]);
  });

  it("passes the expected offered quantity as the fifth argument and accepts a matching list", async () => {
    const received = [RECEIVED_CARD_ID, GIVEN_CARD_ID, TRADE_ID];
    const success = rpcSuccess({ offeredQuantity: 3, receivedUserCardIds: received });
    const sqlMock = vi.fn().mockResolvedValue([{ result: success }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer({ ...ACCEPT_INPUT, expectedOfferedQuantity: 3 }))
      .resolves.toEqual(maskedRpcSuccess(success));

    expect(sqlCall(sqlMock, 0).values).toEqual(["viewer-1", TRADE_ID, REQUEST_ID, 1, 3]);
  });

  it("passes WANTED_CARD_NOT_WANTABLE through as a known RPC error (#1790)", async () => {
    // The precheck saw a wantable card, but the streamer switched it off
    // before the RPC ran: the RPC's answer is a known code, not a 500.
    const notWantable = { success: false, error: "WANTED_CARD_NOT_WANTABLE" };
    const sqlMock = vi.fn().mockResolvedValue([{ result: notWantable }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(notWantable);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("passes WANTED_CARD_NOT_ALLOWED_FOR_OFFERED through as a known RPC error", async () => {
    // The precheck saw an allowed pair, but the streamer changed the exchange-target
    // restriction before the RPC ran: the RPC's answer is a known code, not a 500.
    const notAllowed = { success: false, error: "WANTED_CARD_NOT_ALLOWED_FOR_OFFERED" };
    const sqlMock = vi.fn().mockResolvedValue([{ result: notAllowed }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(notAllowed);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("rollback: a pre-#1790 app does not know WANTED_CARD_NOT_WANTABLE and fails closed with 500 (#1801)", async () => {
    // アプリを #1790 の前へロールバックしたときの挙動を固定する（レビュー任意指摘:
    // コメントだけで説明されていた点のテスト化）。
    //
    // 旧アプリ（#1789 時点）の結果検証は現行と同じ「既知コードだけを受け付ける」
    // ロジック（isValidTradeAcceptRpcResult）で、その既知集合は 20261011120000 時点
    // の下記 7 コード。RPC は指定不可の求めるカードを
    // { success: false, error: "WANTED_CARD_NOT_WANTABLE" } として、どの行ロック・
    // 書き込みよりも前に返す（実 PostgreSQL で trade-visibility-pg.test.ts が固定）。
    // 旧アプリはこのコードを知らないため、この describe の
    // 「fails closed on unknown failure code」と同じ経路で throw し、API は
    // 500 INTERNAL_ERROR を返す = 何も移転しない fail-closed。
    // （旧アプリには trade_wantable を false にする経路がなく、この分岐に達するのは
    // ロールバック時だけ。さらに前の pre-#1789 アプリは3引数版ラッパーが
    // OFFER_NOT_OPEN へ読み替えるため、こちらは 500 にならない。）
    const pre1790AppKnownErrors = new Set([
      "TRADE_OFFER_NOT_FOUND",
      "OFFER_NOT_OPEN",
      "SELF_ACCEPT_FORBIDDEN",
      "OFFER_INVALID",
      "TRADE_DISABLED",
      "CARD_NOT_OWNED",
      "QUANTITY_MISMATCH",
    ]);
    // ロールバック先のアプリはこのコードを結果検証で拒否する（= 500 fail-closed）。
    expect(pre1790AppKnownErrors.has("WANTED_CARD_NOT_WANTABLE")).toBe(false);
    // 現行アプリはこのコードを既知として受け入れ、API 層が 409
    // TRADE_OFFER_UNAVAILABLE へ写像する（上の passes-through テストと
    // trade-accept-api.test.ts で固定）。既知集合の差分が #1790 の1追加だけである
    // ことも固定する: accept 系の新しい RPC コードを足すとき、このテストが
    // ロールバック契約の再検討を強制する。
    const { TRADE_ACCEPT_RPC_ERRORS } = await import("@/lib/trade");
    //
    // 交換対象の制限（20261124000000）の WANTED_CARD_NOT_ALLOWED_FOR_OFFERED も同じ契約:
    // ロールバック先のアプリ（#1790 版を含む）はこのコードを知らず、結果検証が例外にして
    // 500 を返す = 何も移転しない fail-closed。旧アプリにはルールを作る経路が無いので、
    // 到達するのはロールバック時だけ。3引数ラッパーは OFFER_NOT_OPEN へ読み替える
    // （tests/unit/trade-wanted-restriction-migration.test.ts で固定）。
    expect(pre1790AppKnownErrors.has("WANTED_CARD_NOT_ALLOWED_FOR_OFFERED")).toBe(false);
    expect([...TRADE_ACCEPT_RPC_ERRORS].sort()).toEqual(
      [
        ...pre1790AppKnownErrors,
        "WANTED_CARD_NOT_WANTABLE",
        "WANTED_CARD_NOT_ALLOWED_FOR_OFFERED",
      ].sort(),
    );
  });

  it("deploy window: the precheck retries with every card wantable when cards.trade_wantable is missing (#1790)", async () => {
    const missing = { code: "42703", message: "column wantable_card.trade_wantable does not exist" };
    const sqlMock = vi.fn().mockResolvedValue([{ result: rpcSuccess() }]);
    const { calls } = primeSql(sqlMock, [{ error: missing }, [precheckRow()]]);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(maskedRpcSuccess());
    // precheck + retried precheck + the read-time mask statement.
    expect(calls).toHaveLength(3);
    const dialect = new PgDialect();
    const first = (calls[0].fields as Record<string, SQL>).wantedWantable;
    const retry = (calls[1].fields as Record<string, SQL>).wantedWantable;
    expect(dialect.sqlToQuery(drizzleSql`${first}`).sql).toContain("trade_wantable");
    expect(dialect.sqlToQuery(drizzleSql`${retry}`).sql).toBe("TRUE");
  });

  it("passes QUANTITY_MISMATCH through as a known RPC error (#1789)", async () => {
    const mismatch = { success: false, error: "QUANTITY_MISMATCH" };
    const sqlMock = vi.fn().mockResolvedValue([{ result: mismatch }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(mismatch);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("retries SQLSTATE 40P01 with the same call again, keeping the expected quantities (#1789)", async () => {
    const success = rpcSuccess();
    const sqlMock = vi.fn()
      .mockRejectedValueOnce({ code: "40P01" })
      .mockResolvedValueOnce([{ result: success }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer({ ...ACCEPT_INPUT, expectedQuantity: 2 }))
      .resolves.toEqual(maskedRpcSuccess(success));

    expect(sqlMock).toHaveBeenCalledTimes(2);
    for (const n of [0, 1]) {
      expect(sqlCall(sqlMock, n).text).toContain("::smallint");
      expect(sqlCall(sqlMock, n).values).toEqual(["viewer-1", TRADE_ID, REQUEST_ID, 2, 1]);
    }
  });

  it("prechecks once before the first RPC attempt, not again on the 40P01 retry", async () => {
    const success = rpcSuccess({ idempotentReplay: true });
    const sqlMock = vi.fn()
      .mockRejectedValueOnce({ code: "40P01" })
      .mockResolvedValueOnce([{ result: success }]);
    const { db } = primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(maskedRpcSuccess(success));
    // Round-trip budget: one precheck statement + one mask statement (the
    // number query is skipped when the mask returns no streamer).
    expect(db.select).toHaveBeenCalledTimes(2);
    expect(sqlMock).toHaveBeenCalledTimes(2);
  });
});

describe("acceptTradeOffer visibility / is_active precheck (#715 PR-C)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  it.each([
    ["offered card hidden from the acceptor", { offeredVisible: false }],
    ["offered card inactive", { offeredActive: false, offeredVisible: false }],
    ["wanted card inactive", { wantedActive: false }],
    // #1790: the board hides such offers; an API call must not complete one.
    ["wanted card no longer wantable", { wantedWantable: false }],
    // The offered card's streamer restricted its exchange targets and the wanted card is not in its list.
    ["wanted card outside the streamer's exchange-target list", { wantedAllowed: false }],
    ["allowlist flag NULL (fail closed)", { wantedAllowed: null }],
    ["is_active NULL is treated as inactive", { offeredActive: null }],
  ])("rejects an open offer whose %s with TRADE_OFFER_UNAVAILABLE and never calls the RPC", async (_label, overrides) => {
    const sqlMock = vi.fn();
    primeSql(sqlMock, [[precheckRow(overrides)]]);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual({
      success: false,
      error: "TRADE_OFFER_UNAVAILABLE",
    });
    expect(sqlMock).not.toHaveBeenCalled();
  });

  it("skips validation for an idempotent replay even if the cards became inactive/hidden", async () => {
    const replay = rpcSuccess({ idempotentReplay: true });
    const sqlMock = vi.fn().mockResolvedValue([{ result: replay }]);
    primeSql(sqlMock, [
      [precheckRow({
        status: "completed",
        acceptedByUserId: ACCEPTOR_ID,
        acceptedRequestId: REQUEST_ID,
        offeredActive: false,
        wantedActive: false,
        offeredVisible: false,
      })],
    ]);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(maskedRpcSuccess(replay));
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["offer not found", [] as Array<Record<string, unknown>>],
    ["completed by someone else (RPC answers OFFER_NOT_OPEN)", [precheckRow({
      status: "completed",
      acceptedByUserId: OFFERER_ID,
      acceptedRequestId: REQUEST_ID,
      offeredVisible: false,
    })]],
    ["cancelled", [precheckRow({ status: "cancelled", offeredActive: false })]],
    ["self accept (RPC answers SELF_ACCEPT_FORBIDDEN)", [precheckRow({
      offererUserId: ACCEPTOR_ID,
      offeredActive: false,
    })]],
    ["deleted card definition (RPC cancels + OFFER_INVALID)", [precheckRow({
      offeredCardId: null,
      offeredActive: false,
      offeredVisible: false,
    })]],
  ])("delegates %s to the RPC unchanged", async (_label, offerRows) => {
    const rpcError = { success: false, error: "OFFER_NOT_OPEN" };
    const sqlMock = vi.fn().mockResolvedValue([{ result: rpcError }]);
    primeSql(sqlMock, [offerRows]);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).resolves.toEqual(rpcError);
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });

  it("delegates an unknown acceptor to the RPC (USER_NOT_FOUND contract) even when the offer would fail the precheck", async () => {
    const error = new Error("USER_NOT_FOUND");
    const sqlMock = vi.fn().mockRejectedValue(error);
    // Unknown twitch user → acceptor subquery is NULL. The flags would reject
    // a known acceptor; an unknown one must still reach the RPC unchanged.
    const { db } = primeSql(sqlMock, [[precheckRow({ acceptorUserId: null, offeredVisible: false })]]);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).rejects.toBe(error);
    expect(db.select).toHaveBeenCalledTimes(1);
  });

  it("evaluates active/visibility flags in SQL against the acceptor resolved in the same statement", async () => {
    const sqlMock = vi.fn().mockResolvedValue([{ result: rpcSuccess() }]);
    const { calls } = primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await acceptTradeOffer(ACCEPT_INPUT);

    // precheck + the read-time mask statement (names/images/number).
    expect(calls).toHaveLength(2);
    const fields = calls[0].fields as Record<string, SQL>;
    const dialect = new PgDialect();
    const acceptor = dialect.sqlToQuery(drizzleSql`${fields.acceptorUserId}`);
    expect(acceptor.sql).toContain("viewer.twitch_user_id = $1");
    expect(acceptor.params).toEqual(["viewer-1"]);
    const visible = dialect.sqlToQuery(drizzleSql`${fields.offeredVisible}`);
    expect(visible.sql).toContain('visible_card.id = "trade_offers"."offered_card_id"');
    expect(visible.sql).toContain(
      `COALESCE("visible_streamer"."trade_unowned_display" <> 'hidden', "visible_streamer"."show_unowned_cards" = TRUE)`,
    );
    expect(visible.sql).toMatch(/visible_owned\.user_id = \(\s*SELECT viewer\.id/);
    expect(visible.params).toEqual(["viewer-1"]);
    const wantedActive = dialect.sqlToQuery(drizzleSql`${fields.wantedActive}`);
    expect(wantedActive.sql).toContain('active_card.id = "trade_offers"."wanted_card_id"');
    expect(wantedActive.sql).toContain("active_card.is_active = TRUE");
    const wantedWantable = dialect.sqlToQuery(drizzleSql`${fields.wantedWantable}`);
    expect(wantedWantable.sql).toContain('wantable_card.id = "trade_offers"."wanted_card_id"');
    expect(wantedWantable.sql).toContain("wantable_card.trade_wantable = TRUE");
    // Exchange-target list of the OFFERED card's streamer: resolved through
    // cards.streamer_id; no rule = allowed; a rule with an empty set allows nothing.
    const wantedAllowed = dialect.sqlToQuery(drizzleSql`${fields.wantedAllowed}`);
    expect(wantedAllowed.sql).toMatch(
      /NOT EXISTS \(\s*SELECT 1\s+FROM "cards" AS restriction_offered_card\s+JOIN "trade_wanted_allowlist_rules" AS restriction_rule\s+ON restriction_rule\.streamer_id = restriction_offered_card\.streamer_id\s+WHERE restriction_offered_card\.id = "trade_offers"\."offered_card_id"\s*\)/,
    );
    expect(wantedAllowed.sql).toMatch(
      /OR EXISTS \(\s*SELECT 1\s+FROM "cards" AS restriction_offered_card\s+JOIN "trade_wanted_allowlist_items" AS restriction_item\s+ON restriction_item\.streamer_id = restriction_offered_card\.streamer_id\s+WHERE restriction_offered_card\.id = "trade_offers"\."offered_card_id"\s+AND restriction_item\.wanted_card_id = "trade_offers"\."wanted_card_id"\s*\)/,
    );
  });
});

describe("acceptTradeOffer: accepts call the 5-argument RPC directly (#1789, #1792 item 5)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(Math, "random").mockReturnValue(0);
  });

  it("the RPC is always called with both expected quantities (::smallint), no shorter-signature retry", async () => {
    const success = rpcSuccess();
    const sqlMock = vi.fn().mockResolvedValueOnce([{ result: success }]);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer({ ...ACCEPT_INPUT, expectedQuantity: 3 }))
      .resolves.toEqual(maskedRpcSuccess(success));

    expect(sqlMock).toHaveBeenCalledTimes(1);
    expect(sqlCall(sqlMock, 0).text).toContain("::smallint");
    expect(sqlCall(sqlMock, 0).values).toEqual(["viewer-1", TRADE_ID, REQUEST_ID, 3, 1]);
  });

  it("a 42883 for a missing function is no longer a deploy window and surfaces as-is", async () => {
    // 20261011120000 is applied on production and preview (#1792 measurement);
    // a 42883 about the RPC itself must not be swallowed into a silent
    // 1-copy accept anymore.
    const FUNCTION_MISSING = { code: "42883", message: "function public.accept_trade_offer(text, uuid, uuid, smallint, smallint) does not exist" };
    const sqlMock = vi.fn().mockRejectedValue(FUNCTION_MISSING);
    primeSql(sqlMock);

    const { acceptTradeOffer } = await import("@/lib/trade");
    await expect(acceptTradeOffer(ACCEPT_INPUT)).rejects.toBe(FUNCTION_MISSING);
    // Exactly one attempt: nothing was transferred.
    expect(sqlMock).toHaveBeenCalledTimes(1);
  });
});
