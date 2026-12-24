import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  validateCSRFToken: vi.fn(),
  checkRateLimit: vi.fn(),
  validateContentType: vi.fn(),
  recordApiError: vi.fn(),
  listTradeRequests: vi.fn(),
  listMyTradeRequests: vi.fn(),
  createTradeRequest: vi.fn(),
  cancelTradeRequest: vi.fn(),
  getTradeRequestDetail: vi.fn(),
  acceptTradeRequestChoice: vi.fn(),
  createTradeRequestProposal: vi.fn(),
  withdrawTradeRequestProposal: vi.fn(),
  acceptTradeRequestProposal: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: mocks.validateCSRFToken }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: vi.fn().mockResolvedValue("user:viewer-1"),
  rateLimits: { tradeWrite: {}, tradeRead: {} },
}));
vi.mock("@/lib/request-validation", () => ({
  validateContentType: mocks.validateContentType,
}));
vi.mock("@/lib/error-handler", () => ({ recordApiError: mocks.recordApiError }));
vi.mock("@/lib/trade-requests", () => ({
  listTradeRequests: mocks.listTradeRequests,
  listMyTradeRequests: mocks.listMyTradeRequests,
  createTradeRequest: mocks.createTradeRequest,
  cancelTradeRequest: mocks.cancelTradeRequest,
  getTradeRequestDetail: mocks.getTradeRequestDetail,
  acceptTradeRequestChoice: mocks.acceptTradeRequestChoice,
  createTradeRequestProposal: mocks.createTradeRequestProposal,
  withdrawTradeRequestProposal: mocks.withdrawTradeRequestProposal,
  acceptTradeRequestProposal: mocks.acceptTradeRequestProposal,
}));

const SESSION = {
  twitchUserId: "viewer-1",
  twitchUsername: "viewer",
  twitchDisplayName: "Viewer",
  twitchProfileImageUrl: null,
  broadcasterType: "",
  expiresAt: Date.now() + 60_000,
  version: 1,
};
const REQUEST_ID = "22222222-2222-4222-8222-222222222222";
const PROPOSAL_ID = "33333333-3333-4333-8333-333333333333";
const CARD_A = "44444444-4444-4444-8444-444444444444";
const CARD_B = "55555555-5555-4555-8555-555555555555";
const CARD_C = "66666666-6666-4666-8666-666666666666";

function jsonRequest(url: string, method: string, body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue(SESSION);
  mocks.validateCSRFToken.mockResolvedValue({ valid: true });
  mocks.checkRateLimit.mockResolvedValue({
    success: true,
    limit: 10,
    remaining: 9,
    reset: Date.now() + 60_000,
  });
  mocks.validateContentType.mockReturnValue(null);
  mocks.recordApiError.mockResolvedValue(undefined);
});

describe("GET/POST /api/trades/requests", () => {
  it("GET requires a session and returns the viewer's request list", async () => {
    const { GET } = await import("@/app/api/trades/requests/route");
    mocks.getSession.mockResolvedValueOnce(null);
    const unauthorized = await GET(jsonRequest("http://localhost/api/trades/requests", "GET"));
    expect(unauthorized.status).toBe(401);
    expect(mocks.listTradeRequests).not.toHaveBeenCalled();

    mocks.listTradeRequests.mockResolvedValue({
      requests: [],
      page: 1,
      pageSize: 20,
      hasMore: false,
    });
    const ok = await GET(
      jsonRequest("http://localhost/api/trades/requests?streamerId=11111111-1111-4111-8111-111111111111&page=2", "GET"),
    );
    expect(ok.status).toBe(200);
    expect(mocks.listTradeRequests).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      streamerId: "11111111-1111-4111-8111-111111111111",
      page: 2,
    });
  });

  it.each([
    ["?page=0", "bad page"],
    ["?page=x", "malformed page"],
    ["?streamerId=bad", "malformed streamerId"],
  ])("GET rejects %s with 400", async (query) => {
    const { GET } = await import("@/app/api/trades/requests/route");
    const response = await GET(jsonRequest(`http://localhost/api/trades/requests${query}`, "GET"));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("INVALID_REQUEST");
  });

  it("POST creates a request with normalized ids and forwards ordered choices", async () => {
    mocks.createTradeRequest.mockResolvedValue({
      kind: "ok",
      request: { id: REQUEST_ID, mode: "choice", choices: [] },
    });
    const { POST } = await import("@/app/api/trades/requests/route");
    const response = await POST(
      jsonRequest("http://localhost/api/trades/requests", "POST", {
        wantedCardId: CARD_A.toUpperCase(),
        choices: [
          { cardId: CARD_B.toUpperCase(), quantity: 2 },
          { cardId: CARD_C },
        ],
        requestId: REQUEST_ID.toUpperCase(),
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.createTradeRequest).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      wantedCardId: CARD_A,
      choices: [
        { cardId: CARD_B, quantity: 2 },
        { cardId: CARD_C, quantity: 1 },
      ],
      requestId: REQUEST_ID,
    });
    expect((await response.json()).success).toBe(true);
  });

  it("POST forwards the second and later wanted cards", async () => {
    mocks.createTradeRequest.mockResolvedValue({
      kind: "ok",
      request: { id: REQUEST_ID, mode: "choice", choices: [] },
    });
    const { POST } = await import("@/app/api/trades/requests/route");
    const response = await POST(
      jsonRequest("http://localhost/api/trades/requests", "POST", {
        wantedCardId: CARD_A.toUpperCase(),
        otherWantedCardIds: [CARD_C.toUpperCase()],
        choices: [{ cardId: CARD_B, quantity: 1 }],
        requestId: REQUEST_ID,
      }),
    );
    expect(response.status).toBe(200);
    expect(mocks.createTradeRequest).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      wantedCardId: CARD_A,
      otherWantedCardIds: [CARD_C],
      choices: [{ cardId: CARD_B, quantity: 1 }],
      requestId: REQUEST_ID,
    });
  });

  it.each([
    [{ wantedCardId: "bad", requestId: REQUEST_ID }, "bad wanted card"],
    [{ wantedCardId: CARD_A }, "missing requestId"],
    [{ wantedCardId: CARD_A, requestId: REQUEST_ID, choices: "x" }, "non-array choices"],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [
          { cardId: CARD_B, quantity: 1 },
          { cardId: CARD_B, quantity: 1 },
        ],
      },
      "duplicate choices",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [{ cardId: CARD_B, quantity: 0 }],
      },
      "zero quantity",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [{ cardId: CARD_B, quantity: 201 }],
      },
      "quantity above 200",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [{ cardId: CARD_B, quantity: 1.5 }],
      },
      "fractional quantity",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [{ quantity: 1 }],
      },
      "missing cardId",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: ["bad"],
      },
      "non-object choice",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        choices: [
          { cardId: CARD_B, quantity: 1 },
          { cardId: CARD_C, quantity: 1 },
          { cardId: CARD_B, quantity: 1 },
          { cardId: CARD_C, quantity: 1 },
          { cardId: CARD_B, quantity: 1 },
          { cardId: CARD_C, quantity: 1 },
        ],
      },
      "more than 5 choices",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        otherWantedCardIds: "x",
        choices: [{ cardId: CARD_B, quantity: 1 }],
      },
      "non-array other wanted cards",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        otherWantedCardIds: [CARD_B, CARD_C, CARD_A, CARD_B, CARD_C],
        choices: [{ cardId: CARD_C, quantity: 1 }],
      },
      "more than 4 other wanted cards",
    ],
    [
      {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
        otherWantedCardIds: ["bad"],
        choices: [{ cardId: CARD_B, quantity: 1 }],
      },
      "malformed other wanted card",
    ],
  ])("POST answers 400 INVALID_REQUEST for %s", async (_label, body) => {
    const { POST } = await import("@/app/api/trades/requests/route");
    const response = await POST(jsonRequest("http://localhost/api/trades/requests", "POST", body));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("INVALID_REQUEST");
    expect(mocks.createTradeRequest).not.toHaveBeenCalled();
  });

  it("POST rejects malformed JSON with 400 (not 500)", async () => {
    const { POST } = await import("@/app/api/trades/requests/route");
    const response = await POST(jsonRequest("http://localhost/api/trades/requests", "POST", "{"));
    expect(response.status).toBe(400);
    expect(mocks.recordApiError).not.toHaveBeenCalled();
  });

  it.each([
    ["TRADE_REQUEST_LIMIT", 409],
    ["TRADE_REQUEST_UNAVAILABLE", 409],
    ["TRADE_REQUEST_ID_CONFLICT", 409],
    ["TRADE_CARD_NOT_OWNED", 409],
    ["TRADE_SAME_CARD", 400],
    ["TRADE_DISABLED", 403],
    ["TRADE_WANTED_CARD_NOT_WANTABLE", 409],
    ["TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED", 409],
    ["INVALID_REQUEST", 400],
  ])("POST maps service error %s to HTTP %d", async (code, status) => {
    mocks.createTradeRequest.mockResolvedValue({ kind: "error", code });
    const { POST } = await import("@/app/api/trades/requests/route");
    const response = await POST(
      jsonRequest("http://localhost/api/trades/requests", "POST", {
        wantedCardId: CARD_A,
        requestId: REQUEST_ID,
      }),
    );
    expect(response.status).toBe(status);
    expect((await response.json()).code).toBe(code);
  });
});

describe("GET /api/trades/requests/mine", () => {
  it("requires login and returns both lists", async () => {
    const { GET } = await import("@/app/api/trades/requests/mine/route");
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(jsonRequest("http://localhost/api/trades/requests/mine", "GET"))).status)
      .toBe(401);
    mocks.listMyTradeRequests.mockResolvedValue({ requests: [], proposals: [] });
    const response = await GET(jsonRequest("http://localhost/api/trades/requests/mine", "GET"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ requests: [], proposals: [] });
  });
});

describe("GET /api/trades/requests/[id]", () => {
  it("returns detail for session/no session and 404 for hidden/missing", async () => {
    const { GET } = await import("@/app/api/trades/requests/[id]/route");
    mocks.getTradeRequestDetail.mockResolvedValue({ request: { id: REQUEST_ID }, proposals: [] });
    const ok = await GET(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}`, "GET"),
      { params: Promise.resolve({ id: REQUEST_ID.toUpperCase() }) },
    );
    expect(ok.status).toBe(200);
    expect(mocks.getTradeRequestDetail).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      twitchUserId: "viewer-1",
    });

    mocks.getTradeRequestDetail.mockResolvedValueOnce(null);
    const missing = await GET(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}`, "GET"),
      { params: Promise.resolve({ id: REQUEST_ID }) },
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("TRADE_REQUEST_NOT_FOUND");

    mocks.getSession.mockResolvedValueOnce(null);
    const anon = await GET(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}`, "GET"),
      { params: Promise.resolve({ id: REQUEST_ID }) },
    );
    expect(anon.status).toBe(200);
    expect(mocks.getTradeRequestDetail).toHaveBeenLastCalledWith({
      requestId: REQUEST_ID,
      twitchUserId: undefined,
    });
  });

  it("rejects malformed id with 400", async () => {
    const { GET } = await import("@/app/api/trades/requests/[id]/route");
    const response = await GET(
      jsonRequest("http://localhost/api/trades/requests/bad", "GET"),
      { params: Promise.resolve({ id: "bad" }) },
    );
    expect(response.status).toBe(400);
  });
});

describe("write endpoints for trade requests", () => {
  it("cancel normalizes id and maps not found/not open", async () => {
    const { POST } = await import("@/app/api/trades/requests/[id]/cancel/route");
    mocks.cancelTradeRequest.mockResolvedValue({ kind: "ok", id: REQUEST_ID });
    const ok = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/cancel`, "POST", {}),
      { params: Promise.resolve({ id: REQUEST_ID.toUpperCase() }) },
    );
    expect(ok.status).toBe(200);
    expect(mocks.cancelTradeRequest).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      requestId: REQUEST_ID,
    });
    mocks.cancelTradeRequest.mockResolvedValueOnce({ kind: "error", code: "TRADE_REQUEST_NOT_FOUND" });
    const missing = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/cancel`, "POST", {}),
      { params: Promise.resolve({ id: REQUEST_ID }) },
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("TRADE_REQUEST_NOT_FOUND");
  });

  it("choice accept validates chosenPosition/requestId and forwards them", async () => {
    const { POST } = await import("@/app/api/trades/requests/[id]/accept/route");
    const params = { params: Promise.resolve({ id: REQUEST_ID }) };
    for (const body of [
      { requestId: REQUEST_ID },
      { requestId: REQUEST_ID, chosenPosition: 0 },
      { requestId: REQUEST_ID, chosenPosition: 6 },
      { requestId: REQUEST_ID, chosenPosition: 1.5 },
      { chosenPosition: 1 },
      { requestId: "bad", chosenPosition: 1 },
      { requestId: REQUEST_ID, chosenPosition: 1, givenCardId: "bad" },
    ]) {
      const response = await POST(
        jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/accept`, "POST", body),
        params,
      );
      expect(response.status).toBe(400);
    }
    expect(mocks.acceptTradeRequestChoice).not.toHaveBeenCalled();

    mocks.acceptTradeRequestChoice.mockResolvedValue({
      kind: "ok",
      data: {
        tradeRequestId: REQUEST_ID,
        receivedCard: { name: "Card B", rarity: "common", imageUrl: null, collectionNumber: null },
        givenCard: { name: "Card A", rarity: "common", imageUrl: null, collectionNumber: null },
        receivedQuantity: 2,
        givenQuantity: 1,
        idempotentReplay: false,
      },
    });
    const response = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/accept`, "POST", {
        requestId: REQUEST_ID.toUpperCase(),
        chosenPosition: 2,
      }),
      params,
    );
    expect(response.status).toBe(200);
    expect(mocks.acceptTradeRequestChoice).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      requestId: REQUEST_ID,
      chosenPosition: 2,
      requestIdempotency: REQUEST_ID,
    });
    expect(await response.json()).toMatchObject({
      success: true,
      receivedCard: { name: "Card B" },
      givenCard: { name: "Card A" },
    });
  });

  it("choice accept forwards the card the acceptor gives", async () => {
    const { POST } = await import("@/app/api/trades/requests/[id]/accept/route");
    mocks.acceptTradeRequestChoice.mockResolvedValue({
      kind: "ok",
      data: {
        tradeRequestId: REQUEST_ID,
        receivedCard: { name: "Card B", rarity: "common", imageUrl: null, collectionNumber: null },
        givenCard: { name: "Card C", rarity: "common", imageUrl: null, collectionNumber: null },
        receivedQuantity: 1,
        givenQuantity: 1,
        idempotentReplay: false,
      },
    });
    const response = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/accept`, "POST", {
        requestId: REQUEST_ID,
        chosenPosition: 1,
        givenCardId: CARD_C.toUpperCase(),
      }),
      { params: Promise.resolve({ id: REQUEST_ID }) },
    );
    expect(response.status).toBe(200);
    expect(mocks.acceptTradeRequestChoice).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      requestId: REQUEST_ID,
      chosenPosition: 1,
      givenCardId: CARD_C,
      requestIdempotency: REQUEST_ID,
    });
  });

  it("proposal create validates ids and returns the proposal id", async () => {
    const { POST } = await import("@/app/api/trades/requests/[id]/proposals/route");
    const params = { params: Promise.resolve({ id: REQUEST_ID }) };
    const bad = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/proposals`, "POST", {
        wantedCardId: CARD_B,
      }),
      params,
    );
    expect(bad.status).toBe(400);
    mocks.createTradeRequestProposal.mockResolvedValue({ kind: "ok", proposalId: PROPOSAL_ID });
    const ok = await POST(
      jsonRequest(`http://localhost/api/trades/requests/${REQUEST_ID}/proposals`, "POST", {
        wantedCardId: CARD_B,
        requestId: REQUEST_ID,
      }),
      params,
    );
    expect(ok.status).toBe(200);
    expect(mocks.createTradeRequestProposal).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      requestId: REQUEST_ID,
      wantedCardId: CARD_B,
      requestIdempotency: REQUEST_ID,
    });
    expect(await ok.json()).toEqual({ success: true, proposalId: PROPOSAL_ID });
  });

  it("proposal withdraw validates proposal id and maps errors", async () => {
    const { POST } = await import(
      "@/app/api/trades/requests/[id]/proposals/[proposalId]/withdraw/route"
    );
    const params = { params: Promise.resolve({ id: REQUEST_ID, proposalId: PROPOSAL_ID }) };
    mocks.withdrawTradeRequestProposal.mockResolvedValue({
      kind: "ok",
      proposalId: PROPOSAL_ID,
    });
    const ok = await POST(
      jsonRequest(
        `http://localhost/api/trades/requests/${REQUEST_ID}/proposals/${PROPOSAL_ID}/withdraw`,
        "POST",
        {},
      ),
      params,
    );
    expect(ok.status).toBe(200);
    mocks.withdrawTradeRequestProposal.mockResolvedValueOnce({
      kind: "error",
      code: "PROPOSAL_NOT_FOUND",
    });
    const missing = await POST(
      jsonRequest(
        `http://localhost/api/trades/requests/${REQUEST_ID}/proposals/${PROPOSAL_ID}/withdraw`,
        "POST",
        {},
      ),
      params,
    );
    expect(missing.status).toBe(404);
    expect((await missing.json()).code).toBe("PROPOSAL_NOT_FOUND");
  });

  it.each([
    ["TRADE_REQUEST_NOT_FOUND", 404],
    ["PROPOSAL_NOT_FOUND", 404],
    ["TRADE_REQUEST_NOT_OPEN", 409],
    ["TRADE_REQUEST_UNAVAILABLE", 409],
    ["TRADE_REQUEST_SELF_ACTION", 400],
    ["TRADE_REQUEST_ID_CONFLICT", 409],
    ["PROPOSAL_NOT_ACTIVE", 409],
    ["PROPOSAL_ALREADY_EXISTS", 409],
    ["PROPOSAL_INVALID", 409],
    ["PROPOSAL_LIMIT", 409],
    ["TRADE_REQUEST_BUSY", 503],
    ["TRADE_REQUEST_UNAUTHORIZED", 401],
  ])("proposal accept maps service error %s to HTTP %d", async (code, status) => {
    const { POST } = await import(
      "@/app/api/trades/requests/[id]/proposals/[proposalId]/accept/route"
    );
    mocks.acceptTradeRequestProposal.mockResolvedValue({ kind: "error", code });
    const response = await POST(
      jsonRequest(
        `http://localhost/api/trades/requests/${REQUEST_ID}/proposals/${PROPOSAL_ID}/accept`,
        "POST",
        { requestId: REQUEST_ID },
      ),
      { params: Promise.resolve({ id: REQUEST_ID, proposalId: PROPOSAL_ID }) },
    );
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.code).toBe(code === "TRADE_REQUEST_UNAUTHORIZED" ? "UNAUTHORIZED" : code);
  });
});
