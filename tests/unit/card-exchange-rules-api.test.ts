import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// PUT /api/streamer/card-exchange-rules: 認可・検証・エラー写像。
// db.transaction を差し替え、saveCardExchangeRules は本物を通す(COMMIT で投げられる
// SQLSTATE が応答へ変換されることまで確かめるため)。差分更新の SQL そのものは実
// PostgreSQL の tests/integration/card-exchange-pg.test.ts で検証する。

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  canUseStreamerFeatures: vi.fn(),
  validateCSRFToken: vi.fn(),
  validateContentType: vi.fn(),
  checkRateLimit: vi.fn(),
  selectStreamer: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getSession: mocks.getSession,
  canUseStreamerFeatures: mocks.canUseStreamerFeatures,
}));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: mocks.validateCSRFToken }));
vi.mock("@/lib/request-validation", () => ({ validateContentType: mocks.validateContentType }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: vi.fn().mockResolvedValue("ip:test"),
  rateLimits: { streamerSettings: {} },
}));
vi.mock("@/lib/db/retry", () => ({ withDbRetry: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/db/client", () => ({
  getDb: async () => ({
    db: {
      select: () => ({ from: () => ({ where: () => ({ limit: mocks.selectStreamer }) }) }),
      transaction: mocks.transaction,
    },
  }),
}));
vi.mock("@/lib/logger.server", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { PUT } from "@/app/api/streamer/card-exchange-rules/route";

const STREAMER_ID = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = { twitchUserId: "streamer-1", broadcasterType: "partner" };

const RULE = {
  ruleType: "card",
  inputCardId: A,
  inputQuantity: 10,
  outputCardId: B,
  outputQuantity: 1,
  enabled: true,
};

function put(body: unknown) {
  return new NextRequest("http://localhost/api/streamer/card-exchange-rules", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const pgError = (code: string) => Object.assign(new Error("db detail"), { code });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.validateContentType.mockReturnValue(null);
  mocks.validateCSRFToken.mockResolvedValue({ valid: true });
  mocks.getSession.mockResolvedValue(SESSION);
  mocks.canUseStreamerFeatures.mockReturnValue(true);
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 });
  mocks.selectStreamer.mockResolvedValue([{ id: STREAMER_ID }]);
  mocks.transaction.mockResolvedValue({ kind: "ok", rules: [] });
});

describe("PUT /api/streamer/card-exchange-rules", () => {
  it("returns the saved rules (with ids) and is not cacheable", async () => {
    const saved = [{ ...RULE, id: STREAMER_ID, inputRarity: null }];
    mocks.transaction.mockResolvedValue({ kind: "ok", rules: saved });

    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, rules: saved });
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });

  it.each([
    ["CSRF failure", () => mocks.validateCSRFToken.mockResolvedValue({ valid: false }), 403],
    ["no session", () => mocks.getSession.mockResolvedValue(null), 401],
    ["not a streamer", () => mocks.canUseStreamerFeatures.mockReturnValue(false), 401],
    ["rate limited", () => mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 10, remaining: 0, reset: 0 }), 429],
    ["no streamer row", () => mocks.selectStreamer.mockResolvedValue([]), 401],
  ])("rejects: %s", async (_label, arrange, status) => {
    arrange();
    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));
    expect(response.status).toBe(status);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid JSON", "{nope", {}],
    ["rules missing", {}, { code: "INVALID_REQUEST" }],
    ["deleteRuleIds missing", { rules: [] }, { code: "INVALID_REQUEST" }],
    ["self loop", { rules: [{ ...RULE, outputCardId: A }], deleteRuleIds: [] }, { code: "EXCHANGE_RULE_SELF_LOOP", ruleIndex: 0 }],
    ["duplicate pair", { rules: [RULE, RULE], deleteRuleIds: [] }, { code: "EXCHANGE_RULE_DUPLICATE", ruleIndex: 1 }],
    [
      "mosaicOutput is not boolean",
      { rules: [{ ...RULE, mosaicOutput: "true" }], deleteRuleIds: [] },
      { code: "INVALID_REQUEST", ruleIndex: 0 },
    ],
    [
      "mosaicInput is not boolean",
      { rules: [{ ...RULE, mosaicInput: "true" }], deleteRuleIds: [] },
      { code: "INVALID_REQUEST", ruleIndex: 0 },
    ],
    [
      "mosaicInput is true on a rarity rule",
      {
        rules: [{
          ruleType: "rarity",
          inputRarity: "common",
          inputQuantity: 1,
          outputCardId: B,
          outputQuantity: 1,
          enabled: true,
          mosaicInput: true,
        }],
        deleteRuleIds: [],
      },
      { code: "INVALID_REQUEST", ruleIndex: 0 },
    ],
  ])("400 for an invalid body: %s", async (_label, body, detail) => {
    const response = await PUT(put(body));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject(detail);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("accepts mosaicOutput and mosaicInput independently on a card rule", async () => {
    const response = await PUT(
      put({ rules: [{ ...RULE, mosaicOutput: true, mosaicInput: true }], deleteRuleIds: [] }),
    );
    expect(response.status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("passes the rules forming a cycle through so the UI can mark the rows", async () => {
    const cycle = [{ ruleIndex: 0, id: null }, { ruleIndex: 1, id: null }];
    mocks.transaction.mockResolvedValue({
      kind: "invalid",
      failure: { ok: false, code: "EXCHANGE_RULE_CYCLE", cycle },
    });

    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "EXCHANGE_RULE_CYCLE", cycle });
  });

  it("answers 404 for a card that is not the streamer's", async () => {
    mocks.transaction.mockResolvedValue({
      kind: "invalid",
      failure: { ok: false, code: "EXCHANGE_RULE_FOREIGN_CARD", ruleIndex: 0 },
    });

    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ code: "EXCHANGE_RULE_FOREIGN_CARD", ruleIndex: 0 });
  });

  // P0752 / P0753 は遅延トリガーから COMMIT で投げられる = transaction() の reject になる。
  it.each([
    ["P0750", 400, "EXCHANGE_RULE_IMMUTABLE"],
    ["P0751", 404, "EXCHANGE_RULE_FOREIGN_CARD"],
    ["P0752", 400, "EXCHANGE_RULE_LIMIT"],
    ["P0753", 409, "EXCHANGE_RULE_CYCLE"],
    ["40P01", 409, "EXCHANGE_RULE_SAVE_CONFLICT"],
  ])("maps SQLSTATE %s from the transaction to %i %s without retrying", async (sqlState, status, code) => {
    mocks.transaction.mockRejectedValue(pgError(sqlState));

    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));

    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.code).toBe(code);
    expect(JSON.stringify(body)).not.toContain("db detail");
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
  });

  it("answers 503 (never a fake success) while the tables are missing", async () => {
    mocks.transaction.mockRejectedValue(pgError("42P01"));
    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));
    expect(response.status).toBe(503);
    expect((await response.json()).unavailable).toBe(true);
  });

  it("answers 500 without internal details for any other failure", async () => {
    mocks.transaction.mockRejectedValue(new Error("secret db detail"));
    const response = await PUT(put({ rules: [RULE], deleteRuleIds: [] }));
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("secret");
  });
});
