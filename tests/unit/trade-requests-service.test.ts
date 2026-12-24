import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("@/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/db/retry", () => ({
  withDbRetry: async (fn: () => Promise<unknown>) => fn(),
}));
vi.mock("@/lib/logger.server", () => ({
  logger: { info: vi.fn(), warn: mocks.warn, error: vi.fn() },
}));

const REQUEST_KEY = "11111111-1111-4111-8111-111111111111";
const WANTED_CARD = "22222222-2222-4222-8222-222222222222";
const CHOICE_B = "33333333-3333-4333-8333-333333333333";
const CHOICE_C = "44444444-4444-4444-8444-444444444444";
const STREAMER = "55555555-5555-4555-8555-555555555555";
const USER = "66666666-6666-4666-8666-666666666666";

const RPC_REQUEST = {
  id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  requester_user_id: USER,
  wanted_card_id: WANTED_CARD,
  wanted_streamer_id: STREAMER,
  wanted_card_snapshot: { name: "Secret A", rarity: "epic", imageUrl: "https://secret/a.png" },
  mode: "choice",
  offered_streamer_id: STREAMER,
  status: "open",
  request_id: REQUEST_KEY,
  accepted_by_user_id: null,
  accepted_request_id: null,
  accepted_choice_position: null,
  accepted_proposal_id: null,
  accepted_user_card_id: null,
  completed_at: null,
  created_at: "2026-12-22T00:00:00.000Z",
  updated_at: "2026-12-22T00:00:00.000Z",
};

const RPC_CHOICES = [
  {
    request_id: RPC_REQUEST.id,
    position: 1,
    user_card_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    card_id: CHOICE_B,
    streamer_id: STREAMER,
    card_snapshot: { name: "Secret B", rarity: "common", imageUrl: "https://secret/b.png" },
    quantity: 1,
  },
  {
    request_id: RPC_REQUEST.id,
    position: 2,
    user_card_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    card_id: CHOICE_C,
    streamer_id: STREAMER,
    card_snapshot: { name: "Secret C", rarity: "rare", imageUrl: "https://secret/c.png" },
    quantity: 2,
  },
];

function primeDb(options: {
  rpcResult?: unknown;
  maskFailure?: boolean;
}) {
  const sqlTag = vi.fn().mockResolvedValue([
    { result: options.rpcResult ?? { success: true, request: RPC_REQUEST, choices: RPC_CHOICES, idempotentReplay: false } },
  ]);
  const db = {
    select: vi.fn(() => {
      if (options.maskFailure) {
        throw new Error("mask read failed");
      }
      throw new Error("unexpected select in unit double");
    }),
  };
  mocks.getDb.mockResolvedValue({ db, sql: sqlTag });
  return { sqlTag, db };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createTradeRequest post-commit masking", () => {
  it("returns ok with blank names/images when the post-commit mask read fails", async () => {
    const { sqlTag } = primeDb({ maskFailure: true });
    const { createTradeRequest } = await import("@/lib/trade-requests");
    const result = await createTradeRequest({
      twitchUserId: "viewer-1",
      wantedCardId: WANTED_CARD,
      choices: [
        { cardId: CHOICE_B, quantity: 1 },
        { cardId: CHOICE_C, quantity: 2 },
      ],
      requestId: REQUEST_KEY,
    });

    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.request.id).toBe(RPC_REQUEST.id);
    expect(result.request.wantedCard).toEqual({
      name: "",
      rarity: "epic",
      imageUrl: null,
      collectionNumber: null,
    });
    expect(result.request.choices.map((choice) => choice.card)).toEqual([
      { name: "", rarity: "common", imageUrl: null, collectionNumber: null },
      { name: "", rarity: "rare", imageUrl: null, collectionNumber: null },
    ]);
    expect(result.request.choices.map((choice) => choice.cardId)).toEqual([CHOICE_B, CHOICE_C]);
    expect(result.request.choices.map((choice) => choice.quantity)).toEqual([1, 2]);
    expect(result.request.choices.map((choice) => choice.position)).toEqual([1, 2]);
    expect(result.request.isOwnRequest).toBe(true);
    // RPC still received the ordered UUID array literal.
    expect(sqlTag).toHaveBeenCalledTimes(1);
    const values = sqlTag.mock.calls[0]!.slice(1);
    expect(values).toContain(`{${CHOICE_B},${CHOICE_C}}`);
    expect(values).toContain("{1,2}");
    expect(mocks.warn).toHaveBeenCalledTimes(1);
  });

  it("maps RPC business errors to service codes", async () => {
    primeDb({ rpcResult: { success: false, error: "REQUEST_LIMIT" } });
    const { createTradeRequest } = await import("@/lib/trade-requests");
    const result = await createTradeRequest({
      twitchUserId: "viewer-1",
      wantedCardId: WANTED_CARD,
      choices: [],
      requestId: REQUEST_KEY,
    });
    expect(result).toEqual({ kind: "error", code: "TRADE_REQUEST_LIMIT" });
    expect(mocks.getDb).toHaveBeenCalled();
  });

  it("rejects invalid inputs before calling the RPC", async () => {
    const { getDb } = await import("@/lib/db/client");
    const { createTradeRequest } = await import("@/lib/trade-requests");
    const invalid = await createTradeRequest({
      twitchUserId: "viewer-1",
      wantedCardId: WANTED_CARD,
      choices: [
        { cardId: CHOICE_B, quantity: 1 },
        { cardId: CHOICE_B, quantity: 1 },
      ],
      requestId: REQUEST_KEY,
    });
    expect(invalid).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    const tooMany = await createTradeRequest({
      twitchUserId: "viewer-1",
      wantedCardId: WANTED_CARD,
      choices: Array.from({ length: 6 }, (_, i) => ({
        cardId: `00000000-0000-4000-8000-00000000000${i}`,
        quantity: 1,
      })),
      requestId: REQUEST_KEY,
    });
    expect(tooMany).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    expect(getDb).not.toHaveBeenCalled();
  });

  it("rejects invalid multi-wanted inputs before calling the RPC", async () => {
    const { getDb } = await import("@/lib/db/client");
    const { createTradeRequest } = await import("@/lib/trade-requests");
    const other = "77777777-7777-4777-8777-777777777777";
    for (const input of [
      {
        wantedCardId: WANTED_CARD,
        otherWantedCardIds: [WANTED_CARD],
        choices: [{ cardId: CHOICE_B, quantity: 1 }],
      },
      {
        wantedCardId: WANTED_CARD,
        otherWantedCardIds: [other, other],
        choices: [{ cardId: CHOICE_B, quantity: 1 }],
      },
      {
        wantedCardId: WANTED_CARD,
        otherWantedCardIds: Array.from(
          { length: 5 },
          (_, i) => `00000000-0000-4000-8000-00000000000${i}`,
        ),
        choices: [{ cardId: CHOICE_B, quantity: 1 }],
      },
      {
        wantedCardId: WANTED_CARD,
        otherWantedCardIds: [other],
        choices: [],
      },
    ]) {
      expect(
        await createTradeRequest({
          twitchUserId: "viewer-1",
          ...input,
          requestId: REQUEST_KEY,
        }),
      ).toEqual({ kind: "error", code: "INVALID_REQUEST" });
    }
    expect(getDb).not.toHaveBeenCalled();
  });
});
