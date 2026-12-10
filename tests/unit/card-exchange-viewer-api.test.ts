import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

// 公式交換所の視聴者向け API 3本: 認可・検証・エラー写像・40P01 の再試行。
// 設計: tasks/plans/card-exchange-shop.md §5.2〜§5.4 / §7。
//
// POST は executeCardExchange を本物のまま通し、DB(ルールの持ち主の確認と RPC)だけを
// 差し替える。SQL そのもの(交換所の読み取り・RPC の引数の型・履歴のページ送り)は
// 実 PostgreSQL の tests/integration/card-exchange-pg.test.ts で検証する。

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  validateCSRFToken: vi.fn(),
  validateContentType: vi.fn(),
  checkRateLimit: vi.fn(),
  recordApiError: vi.fn(),
  selectRuleOwner: vi.fn(),
  rpc: vi.fn(),
  waitForTradeRetry: vi.fn(),
  getCardExchangeShop: vi.fn(),
  listCardExchangeHistory: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: mocks.validateCSRFToken }));
vi.mock("@/lib/request-validation", () => ({ validateContentType: mocks.validateContentType }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: vi.fn().mockResolvedValue("user:viewer-1"),
  rateLimits: { cardExchangeRead: "read-bucket", cardExchangeWrite: "write-bucket" },
}));
vi.mock("@/lib/error-handler", () => ({ recordApiError: mocks.recordApiError }));
vi.mock("@/lib/db/retry", () => ({ withDbRetry: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/db/client", () => ({
  getDb: async () => ({
    db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.selectRuleOwner }) }) }) },
    sql: mocks.rpc,
  }),
}));
vi.mock("@/lib/trade", () => ({
  waitForTradeRetry: mocks.waitForTradeRetry,
  viewerUserIdOf: vi.fn(),
}));
vi.mock("@/lib/card-exchange/viewer", () => ({ getCardExchangeShop: mocks.getCardExchangeShop }));
vi.mock("@/lib/card-exchange/history", async (importOriginal) => ({
  // カーソルの解析は本物を使い、DB を読む関数だけ差し替える。
  ...(await importOriginal<typeof import("@/lib/card-exchange/history")>()),
  listCardExchangeHistory: mocks.listCardExchangeHistory,
}));
vi.mock("@/lib/logger.server", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { GET as getShop } from "@/app/api/card-exchange/[streamerId]/route";
import { POST } from "@/app/api/card-exchange/[streamerId]/exchanges/route";
import { GET as getHistory } from "@/app/api/card-exchange/[streamerId]/history/route";
import { hasEnabledCardExchangeRules } from "@/lib/card-exchange/entry";
import { CARD_EXCHANGE_RPC_ERROR_STATUS } from "@/lib/card-exchange/errors";
import {
  formatCardExchangeHistoryCursor,
  parseCardExchangeHistoryCursor,
} from "@/lib/card-exchange/history";
import { parseConsumedItems, parseSnapshotCard } from "@/lib/card-exchange/snapshot";
import { logger } from "@/lib/logger.server";

const STREAMER_ID = "11111111-1111-4111-8111-111111111111";
const RULE_ID = "22222222-2222-4222-8222-222222222222";
const REQUEST_ID = "33333333-3333-4333-8333-333333333333";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const X = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const BODY = {
  ruleId: RULE_ID,
  expected: {
    ruleType: "rarity",
    inputRarity: "common",
    inputQuantity: 5,
    outputCardId: X,
    outputQuantity: 1,
  },
  items: [{ cardId: A, quantity: 3 }, { cardId: B, quantity: 2 }],
  requestId: REQUEST_ID,
};

const RPC_SUCCESS = {
  success: true,
  transactionId: "44444444-4444-4444-8444-444444444444",
  sets: 1,
  grantedCount: 1,
  outputCard: { id: X, name: "X", rarity: "rare", image_url: null, image_padding_color: null },
  consumedItems: [{ cardId: A, name: "A", rarity: "common", quantity: 3 }],
  idempotentReplay: false,
};

const pgError = (code: string) => Object.assign(new Error("secret db detail"), { code });

const context = (streamerId = STREAMER_ID) => ({ params: Promise.resolve({ streamerId }) });
const get = (path = "") =>
  new NextRequest(`http://localhost/api/card-exchange/${STREAMER_ID}${path}`);
function post(body: unknown = BODY) {
  return new NextRequest(`http://localhost/api/card-exchange/${STREAMER_ID}/exchanges`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

/** すべての応答(エラーを含む)が共有キャッシュに残らないこと。 */
async function expectResponse(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response.json();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.rpc.mockReset();
  mocks.validateContentType.mockReturnValue(null);
  mocks.validateCSRFToken.mockResolvedValue({ valid: true });
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
  mocks.selectRuleOwner.mockResolvedValue([{ streamerId: STREAMER_ID }]);
  mocks.rpc.mockResolvedValue([{ result: RPC_SUCCESS }]);
  mocks.waitForTradeRetry.mockResolvedValue(undefined);
  mocks.getCardExchangeShop.mockResolvedValue({
    rules: [], eligibleByRarity: {}, eligibleByCard: {}, outputUsage: {},
  });
  mocks.listCardExchangeHistory.mockResolvedValue({ entries: [], nextCursor: null });
});

describe.each([
  ["GET /api/card-exchange/[streamerId]", () => getShop(get(), context()), mocks.getCardExchangeShop],
  [
    "GET /api/card-exchange/[streamerId]/history",
    () => getHistory(get("/history"), context()),
    mocks.listCardExchangeHistory,
  ],
])("%s", (_name, call, dataLayer) => {
  it("returns the data of the logged-in viewer and is not cacheable", async () => {
    await expectResponse(await call(), 200);
    expect(dataLayer).toHaveBeenCalledTimes(1);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith("read-bucket", "user:viewer-1");
  });

  it("requires a session", async () => {
    mocks.getSession.mockResolvedValue(null);
    expect(await expectResponse(await call(), 401)).toMatchObject({ code: "UNAUTHORIZED" });
    expect(dataLayer).not.toHaveBeenCalled();
  });

  it("is rate limited", async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 100, remaining: 0, reset: 0 });
    expect(await expectResponse(await call(), 429)).toMatchObject({ code: "RATE_LIMIT_EXCEEDED" });
    expect(dataLayer).not.toHaveBeenCalled();
  });

  it("answers 503 while the tables do not exist yet, without recording an error", async () => {
    dataLayer.mockRejectedValue(pgError("42P01"));
    expect(await expectResponse(await call(), 503)).toMatchObject({ code: "EXCHANGE_UNAVAILABLE" });
    expect(mocks.recordApiError).not.toHaveBeenCalled();
  });

  it("answers 500 for an unexpected failure without leaking details", async () => {
    dataLayer.mockRejectedValue(pgError("XX000"));
    const body = await expectResponse(await call(), 500);
    expect(body.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(body)).not.toContain("secret db detail");
    expect(mocks.recordApiError).toHaveBeenCalledTimes(1);
  });
});

describe("GET shop / history parameters", () => {
  it("passes the streamer from the path and the viewer from the session", async () => {
    await getShop(get(), context());
    expect(mocks.getCardExchangeShop).toHaveBeenCalledWith(STREAMER_ID, "viewer-1");
  });

  it.each([
    ["shop", () => getShop(get(), context("not-a-uuid"))],
    ["history", () => getHistory(get("/history"), context("not-a-uuid"))],
  ])("400 for a malformed streamer id (%s)", async (_label, call) => {
    await expectResponse(await call(), 400);
    expect(mocks.getCardExchangeShop).not.toHaveBeenCalled();
    expect(mocks.listCardExchangeHistory).not.toHaveBeenCalled();
  });

  it("reads the first page without a cursor and the next one with it", async () => {
    await getHistory(get("/history"), context());
    expect(mocks.listCardExchangeHistory).toHaveBeenLastCalledWith({
      twitchUserId: "viewer-1", streamerId: STREAMER_ID, cursor: null,
    });

    const cursor = { createdAt: "2026-12-10T01:02:03.456789Z", id: RULE_ID };
    const query = encodeURIComponent(formatCardExchangeHistoryCursor(cursor));
    await getHistory(get(`/history?cursor=${query}`), context());
    expect(mocks.listCardExchangeHistory).toHaveBeenLastCalledWith({
      twitchUserId: "viewer-1", streamerId: STREAMER_ID, cursor,
    });
  });

  it.each(["", "abc", `2026-02-30T00:00:00.000000Z_${RULE_ID}`])(
    "400 for an unreadable cursor %j",
    async (cursor) => {
      const response = await getHistory(
        get(`/history?cursor=${encodeURIComponent(cursor)}`),
        context(),
      );
      await expectResponse(response, 400);
      expect(mocks.listCardExchangeHistory).not.toHaveBeenCalled();
    },
  );
});

describe("history cursor", () => {
  it("keeps the microseconds (rounding would skip rows at a page boundary)", () => {
    const raw = `2026-12-10T01:02:03.000001Z_${RULE_ID}`;
    expect(parseCardExchangeHistoryCursor(raw)).toEqual({
      createdAt: "2026-12-10T01:02:03.000001Z", id: RULE_ID,
    });
  });

  it.each([
    ["millisecond precision", `2026-12-10T01:02:03.456Z_${RULE_ID}`],
    ["month 13", `2026-13-01T00:00:00.000000Z_${RULE_ID}`],
    ["hour 24", `2026-12-10T24:00:00.000000Z_${RULE_ID}`],
    ["year zero", `0000-01-01T00:00:00.000000Z_${RULE_ID}`],
    ["bad uuid", `2026-12-10T01:02:03.456789Z_${"z".repeat(36)}`],
    ["trailing text", `2026-12-10T01:02:03.456789Z_${RULE_ID};DROP`],
  ])("rejects %s", (_label, raw) => {
    expect(parseCardExchangeHistoryCursor(raw)).toBeNull();
  });
});

describe("snapshot parsing", () => {
  it("maps the stored card and rejects incomplete JSON", () => {
    expect(parseSnapshotCard({ id: X, name: "X", rarity: "rare", image_url: "u" })).toEqual({
      id: X, name: "X", rarity: "rare", imageUrl: "u", imagePaddingColor: null,
    });
    expect(parseSnapshotCard({ id: X, name: "X" })).toBeNull();
    expect(parseSnapshotCard([])).toBeNull();
    expect(parseConsumedItems([{ cardId: A, name: "A", rarity: "common" }])).toBeNull();
    expect(parseConsumedItems({})).toBeNull();
  });
});

// 入口ボタンの判定。クエリの形(select → from → where → limit)はルールの持ち主の確認と
// 同じなので、同じモックで結果を差し替える。
describe("hasEnabledCardExchangeRules", () => {
  it("is true only when an enabled rule exists", async () => {
    mocks.selectRuleOwner.mockResolvedValue([{ id: RULE_ID }]);
    await expect(hasEnabledCardExchangeRules(STREAMER_ID)).resolves.toBe(true);
    mocks.selectRuleOwner.mockResolvedValue([]);
    await expect(hasEnabledCardExchangeRules(STREAMER_ID)).resolves.toBe(false);
  });

  it.each([
    ["the table does not exist yet", "42P01", 0],
    ["the query fails", "08006", 1],
  ])("hides the button instead of breaking the page when %s", async (_label, code, logged) => {
    mocks.selectRuleOwner.mockRejectedValue(pgError(code));
    await expect(hasEnabledCardExchangeRules(STREAMER_ID)).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledTimes(logged);
  });
});

describe("POST /api/card-exchange/[streamerId]/exchanges", () => {
  it("calls the RPC with the viewer, what the viewer saw and the requestId", async () => {
    const body = await expectResponse(await POST(post(), context()), 200);

    expect(body).toEqual({
      success: true,
      transactionId: RPC_SUCCESS.transactionId,
      sets: 1,
      grantedCount: 1,
      outputCard: { id: X, name: "X", rarity: "rare", imageUrl: null, imagePaddingColor: null },
      consumedItems: RPC_SUCCESS.consumedItems,
      idempotentReplay: false,
    });
    // タグ付きテンプレート: 先頭は SQL の断片、残りがバインドする値。配列は
    // fetch_types:false でバインドできないので、配列リテラルの文字列で渡す。
    const [, ...values] = mocks.rpc.mock.calls[0];
    expect(values).toEqual([
      "viewer-1", RULE_ID, "rarity", "common", null, 5, X, 1, `{${A},${B}}`, "{3,2}", REQUEST_ID,
    ]);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith("write-bucket", "user:viewer-1");
  });

  it.each([
    ["CSRF failure", () => mocks.validateCSRFToken.mockResolvedValue({ valid: false }), 403],
    ["no session", () => mocks.getSession.mockResolvedValue(null), 401],
    [
      "rate limited",
      () => mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: 0 }),
      429,
    ],
    [
      "wrong Content-Type",
      () => mocks.validateContentType.mockReturnValue(NextResponse.json({}, { status: 415 })),
      415,
    ],
  ])("rejects before touching the DB: %s", async (_label, arrange, status) => {
    arrange();
    await expectResponse(await POST(post(), context()), status);
    expect(mocks.selectRuleOwner).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", "{nope", "INVALID_REQUEST"],
    ["missing requestId", { ...BODY, requestId: undefined }, "INVALID_REQUEST"],
    ["not a multiple of N", { ...BODY, items: [{ cardId: A, quantity: 4 }] }, "INVALID_QUANTITY"],
    ["over the limit", { ...BODY, items: [{ cardId: A, quantity: 205 }] }, "LIMIT_EXCEEDED"],
  ])("400 without calling the RPC: %s", async (_label, body, code) => {
    expect(await expectResponse(await POST(post(body), context()), 400)).toMatchObject({ code });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it.each(Object.entries(CARD_EXCHANGE_RPC_ERROR_STATUS))(
    "passes the RPC code %s through with status %i",
    async (code, status) => {
      mocks.rpc.mockResolvedValue([{ result: { success: false, error: code } }]);
      expect(await expectResponse(await POST(post(), context()), status)).toMatchObject({ code });
    },
  );

  it("includes the remaining stock when sold out", async () => {
    mocks.rpc.mockResolvedValue([
      { result: { success: false, error: "OUTPUT_SOLD_OUT", remaining: 2 } },
    ]);
    expect(await expectResponse(await POST(post(), context()), 409))
      .toMatchObject({ code: "OUTPUT_SOLD_OUT", remaining: 2 });
  });

  it("does not run a rule that belongs to another streamer than the path", async () => {
    mocks.selectRuleOwner.mockResolvedValue([{ streamerId: B }]);
    expect(await expectResponse(await POST(post(), context()), 409))
      .toMatchObject({ code: "RULE_NOT_FOUND" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("lets the RPC decide when the rule is gone, so a replay still succeeds", async () => {
    mocks.selectRuleOwner.mockResolvedValue([]);
    mocks.rpc.mockResolvedValue([{ result: { ...RPC_SUCCESS, idempotentReplay: true } }]);
    expect(await expectResponse(await POST(post(), context()), 200))
      .toMatchObject({ success: true, idempotentReplay: true });
  });

  it("retries a deadlock once with the same arguments", async () => {
    mocks.rpc.mockRejectedValueOnce(pgError("40P01"));
    await expectResponse(await POST(post(), context()), 200);
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc.mock.calls[1].slice(1)).toEqual(mocks.rpc.mock.calls[0].slice(1));
    expect(mocks.waitForTradeRetry).toHaveBeenCalledTimes(1);
  });

  it("answers busy after a second deadlock", async () => {
    mocks.rpc.mockRejectedValue(pgError("40P01"));
    expect(await expectResponse(await POST(post(), context()), 503))
      .toMatchObject({ code: "EXCHANGE_BUSY" });
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
  });

  it("does not retry other failures", async () => {
    mocks.rpc.mockRejectedValue(pgError("08006"));
    await expectResponse(await POST(post(), context()), 500);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("answers 503 while the tables do not exist yet", async () => {
    mocks.selectRuleOwner.mockRejectedValue(pgError("42P01"));
    expect(await expectResponse(await POST(post(), context()), 503))
      .toMatchObject({ code: "EXCHANGE_UNAVAILABLE" });
  });

  it.each([
    ["an unknown code", { success: false, error: "SOMETHING_NEW" }],
    ["a success without the card", { ...RPC_SUCCESS, outputCard: null }],
    ["nothing", undefined],
  ])("500 when the RPC returns %s", async (_label, result) => {
    mocks.rpc.mockResolvedValue([{ result }]);
    await expectResponse(await POST(post(), context()), 500);
    expect(mocks.recordApiError).toHaveBeenCalledTimes(1);
  });
});
