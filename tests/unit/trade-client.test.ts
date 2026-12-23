import { afterEach, describe, expect, it, vi } from "vitest";
import type { TradeApiErrorCode } from "@/lib/trade-api";
import type { TradeOfferDto } from "@/lib/trade";
import {
  TRADE_ERROR_MESSAGE_KEYS,
  isOfferGoneCode,
  postTradeJson,
  tradeBoardPath,
  tradeCreateFlowPath,
  tradeCreatePath,
  tradeErrorMessageKey,
  tradeLoginHref,
  tradeViewerKey,
  viewerSides,
} from "@/lib/trade-client";
import jaMessages from "../../messages/ja.json";
import enMessages from "../../messages/en.json";

/**
 * Every API error code, listed once more on purpose. `Record<TradeApiErrorCode, true>`
 * makes this list fail typecheck when a code is added/removed on the API side,
 * so the runtime assertions below always cover the complete code set.
 */
const ALL_CODES: Record<TradeApiErrorCode, true> = {
  UNAUTHORIZED: true,
  CSRF_TOKEN_INVALID: true,
  RATE_LIMIT_EXCEEDED: true,
  INVALID_REQUEST: true,
  UNSUPPORTED_MEDIA_TYPE: true,
  INTERNAL_ERROR: true,
  TRADE_DISABLED: true,
  TRADE_OFFER_NOT_FOUND: true,
  TRADE_COLLECTION_NOT_FOUND: true,
  TRADE_OFFER_NOT_OPEN: true,
  TRADE_OFFER_INVALID: true,
  TRADE_SELF_ACCEPT: true,
  TRADE_CARD_NOT_OWNED: true,
  TRADE_CARD_ALREADY_LISTED: true,
  TRADE_OFFER_LIMIT: true,
  TRADE_BUSY: true,
  TRADE_SAME_CARD: true,
  TRADE_WANTED_CARD_UNAVAILABLE: true,
  TRADE_WANTED_CARD_NOT_WANTABLE: true,
  TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: true,
  TRADE_OFFERED_CARD_INACTIVE: true,
  TRADE_OFFER_UNAVAILABLE: true,
  // #1791 auctions
  TRADE_AUCTION_UNAVAILABLE: true,
  TRADE_AUCTION_NOT_FOUND: true,
  TRADE_AUCTION_NOT_OPEN: true,
  TRADE_AUCTION_STILL_BIDDING: true,
  TRADE_AUCTION_EXPIRED: true,
  TRADE_AUCTION_HAS_BIDS: true,
  TRADE_AUCTION_SELF_BID: true,
  TRADE_AUCTION_BID_NOT_FOUND: true,
  TRADE_AUCTION_BID_NOT_ACTIVE: true,
  TRADE_AUCTION_BID_LOCKED: true,
  TRADE_AUCTION_BID_LIMIT: true,
  TRADE_AUCTION_BID_INVALID: true,
  TRADE_BID_CARD_UNAVAILABLE: true,
  TRADE_BID_CARD_NOT_WANTABLE: true,
  TRADE_BID_CARD_NOT_ALLOWED_FOR_OFFERED: true,
  TRADE_NOT_ENOUGH_CARDS: true,
  TRADE_AUCTION_QUANTITY_MISMATCH: true,
  // 20261222120000: trade requests
  TRADE_REQUEST_NOT_FOUND: true,
  TRADE_REQUEST_NOT_OPEN: true,
  TRADE_REQUEST_UNAVAILABLE: true,
  TRADE_REQUEST_LIMIT: true,
  TRADE_REQUEST_ID_CONFLICT: true,
  TRADE_REQUEST_SELF_ACTION: true,
  TRADE_REQUEST_BUSY: true,
  PROPOSAL_NOT_FOUND: true,
  PROPOSAL_NOT_ACTIVE: true,
  PROPOSAL_ALREADY_EXISTS: true,
  PROPOSAL_INVALID: true,
  PROPOSAL_LIMIT: true,
  // 20261224000000: direct offers
  DIRECT_OFFER_DISABLED: true,
  DIRECT_OFFER_NOT_READY: true,
  DIRECT_OFFER_NOT_FOUND: true,
  DIRECT_OFFER_NOT_OPEN: true,
  DIRECT_OFFER_UNAVAILABLE: true,
  DIRECT_OFFER_LIMIT: true,
  DIRECT_OFFER_ALREADY_SENT: true,
  DIRECT_OFFER_RECIPIENT_UNAVAILABLE: true,
  DIRECT_OFFER_CONFLICT: true,
};

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("trade error code → i18n key", () => {
  it("maps every API code to a key that exists in both ja and en", () => {
    for (const code of Object.keys(ALL_CODES) as TradeApiErrorCode[]) {
      const key = TRADE_ERROR_MESSAGE_KEYS[code];
      expect(key, code).toBeTruthy();
      expect(jaMessages.trade, `${code} → ${key} (ja)`).toHaveProperty(key);
      expect(enMessages.trade, `${code} → ${key} (en)`).toHaveProperty(key);
    }
    expect(Object.keys(TRADE_ERROR_MESSAGE_KEYS).sort()).toEqual(Object.keys(ALL_CODES).sort());
  });

  it("uses the specific copy for business errors (design doc §11.1)", () => {
    expect(tradeErrorMessageKey("TRADE_OFFER_NOT_OPEN")).toBe("errorTradeAlreadyCompletedOrInvalid");
    expect(tradeErrorMessageKey("TRADE_OFFER_INVALID")).toBe("errorTradeAlreadyCompletedOrInvalid");
    expect(tradeErrorMessageKey("TRADE_OFFER_UNAVAILABLE")).toBe("errorTradeOfferUnavailable");
    expect(tradeErrorMessageKey("TRADE_BUSY")).toBe("errorTradeBusy");
    expect(tradeErrorMessageKey("TRADE_OFFER_LIMIT")).toBe("errorTradeOfferLimit");
    expect(tradeErrorMessageKey("TRADE_DISABLED")).toBe("errorTradeDisabled");
    expect(tradeErrorMessageKey("RATE_LIMIT_EXCEEDED")).toBe("errorRateLimited");
  });

  it("falls back to the generic copy for unknown or missing codes", () => {
    expect(tradeErrorMessageKey("SOMETHING_NEW")).toBe("errorGeneric");
    expect(tradeErrorMessageKey(undefined)).toBe("errorGeneric");
    // Prototype keys must not be treated as known codes.
    expect(tradeErrorMessageKey("toString")).toBe("errorGeneric");
  });

  it("flags offers that are gone so the board refetches", () => {
    expect(isOfferGoneCode("TRADE_OFFER_NOT_OPEN")).toBe(true);
    expect(isOfferGoneCode("TRADE_OFFER_INVALID")).toBe(true);
    expect(isOfferGoneCode("TRADE_OFFER_UNAVAILABLE")).toBe(true);
    expect(isOfferGoneCode("TRADE_BUSY")).toBe(false);
    expect(isOfferGoneCode("TRADE_CARD_NOT_OWNED")).toBe(false);
    expect(isOfferGoneCode(undefined)).toBe(false);
  });
});

describe("postTradeJson", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("issues the CSRF cookie and retries once with the same body (same requestId)", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { error: "Forbidden", code: "CSRF_TOKEN_INVALID" }))
      .mockResolvedValueOnce(jsonResponse(200, { authenticated: true }))
      .mockResolvedValueOnce(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await postTradeJson("/api/trades/o1/accept", { requestId: "req-1" });

    expect(result).toEqual({ ok: true, data: { success: true } });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1][0]).toBe("/api/session");
    const firstBody = (fetchMock.mock.calls[0][1] as RequestInit).body;
    const retryBody = (fetchMock.mock.calls[2][1] as RequestInit).body;
    expect(retryBody).toBe(firstBody);
    expect(JSON.parse(retryBody as string)).toEqual({ requestId: "req-1" });
  });

  it("does not retry when the CSRF retry is impossible and reports the code", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(403, { code: "CSRF_TOKEN_INVALID" }))
      .mockResolvedValueOnce(jsonResponse(500, {}));
    vi.stubGlobal("fetch", fetchMock);

    const result = await postTradeJson("/api/trades", {});
    expect(result).toEqual({ ok: false, code: "CSRF_TOKEN_INVALID" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry a business 403 (TRADE_DISABLED)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(jsonResponse(403, { code: "TRADE_DISABLED" }));
    vi.stubGlobal("fetch", fetchMock);

    const result = await postTradeJson("/api/trades", {});
    expect(result).toEqual({ ok: false, code: "TRADE_DISABLED" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces the maintenance guard message instead of TRADE_BUSY copy", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        jsonResponse(503, {
          error: { code: "maintenance_read_only", message: "maintenance now", retryable: true },
        }),
      ),
    );
    const result = await postTradeJson("/api/trades", {});
    expect(result).toEqual({ ok: false, maintenanceMessage: "maintenance now" });
  });

  it("reports network failures separately", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new TypeError("offline")));
    expect(await postTradeJson("/api/trades", {})).toEqual({ ok: false, networkError: true });
  });
});

describe("trade URLs", () => {
  it("encodes the whole returnTo including ?scope=cross as one parameter", () => {
    const href = tradeLoginHref(tradeBoardPath("s-1", "cross_channel"));
    expect(href).toBe("/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Fs-1%3Fscope%3Dcross");
    const url = new URL(href, "https://example.test");
    expect(url.searchParams.get("returnTo")).toBe("/trade/s-1?scope=cross");
    expect(url.searchParams.get("scope")).toBeNull();
  });

  it("builds board/create paths per scope", () => {
    expect(tradeBoardPath("s-1", "in_channel")).toBe("/trade/s-1");
    // #2080: the unified flow encodes the scope as give/want instead of a tab.
    expect(tradeCreatePath("s-1", "in_channel")).toBe(
      "/trade/new?kind=offer&give=s-1&want=s-1",
    );
    // Cross: the wanted collection is picked in step 3, so it is not preset.
    expect(tradeCreatePath("s-1", "cross_channel")).toBe("/trade/new?kind=offer&give=s-1");
  });

  it("builds the unified flow URL from the selected steps", () => {
    expect(tradeCreateFlowPath({ kind: "offer" })).toBe("/trade/new?kind=offer");
    expect(tradeCreateFlowPath({ kind: "auction", give: "s-1" })).toBe(
      "/trade/new?kind=auction&give=s-1",
    );
    expect(
      tradeCreateFlowPath({ kind: "offer", give: "s-1", want: "s-2", offered: "card-1" }),
    ).toBe("/trade/new?kind=offer&give=s-1&want=s-2&offered=card-1");
  });
});

describe("tradeViewerKey (#1754 browser cache namespace)", () => {
  it("is 'anon' without a session", async () => {
    await expect(tradeViewerKey(null)).resolves.toBe("anon");
  });

  it("is stable per user, differs between users and does not contain the raw id", async () => {
    const a = await tradeViewerKey("123456789");
    expect(a).toMatch(/^u:[0-9a-f]{16}$/);
    expect(a).not.toContain("123456789");
    await expect(tradeViewerKey("123456789")).resolves.toBe(a);
    expect(await tradeViewerKey("987654321")).not.toBe(a);
    // A logged-in viewer can never collide with the anonymous namespace.
    expect(a).not.toBe("anon");
  });
});

describe("viewerSides (#1789)", () => {
  const card = (name: string) => ({ name, rarity: "rare", imageUrl: null }) as TradeOfferDto["offeredCard"];
  const offer = (overrides: Partial<TradeOfferDto>) =>
    ({
      offeredCard: card("Offered"),
      wantedCard: card("Wanted"),
      offeredCardId: "card-offered",
      wantedCardId: "card-wanted",
      offeredQuantity: 1,
      wantedQuantity: 3,
      offerer: { twitchUsername: "offerer" },
      acceptedBy: { twitchUsername: "acceptor" },
      mineRole: "offerer",
      ...overrides,
    }) as unknown as TradeOfferDto;

  it("offerer gives offeredQuantity copies of the offered card and gets wantedQuantity copies of the wanted card", () => {
    const sides = viewerSides(offer({ mineRole: "offerer" }));
    expect(sides.give).toMatchObject({ card: card("Offered"), deleted: false, quantity: 1 });
    expect(sides.get).toMatchObject({ card: card("Wanted"), deleted: false, quantity: 3 });
  });

  it("acceptor gives wantedQuantity copies of the wanted card and gets offeredQuantity copies of the offered card", () => {
    const sides = viewerSides(offer({ mineRole: "acceptor" }));
    expect(sides.give).toMatchObject({ card: card("Wanted"), deleted: false, quantity: 3 });
    expect(sides.get).toMatchObject({ card: card("Offered"), deleted: false, quantity: 1 });
  });

  it("carries a multi-copy listing's offeredQuantity to the offered side of both roles", () => {
    expect(viewerSides(offer({ mineRole: "offerer", offeredQuantity: 5 }))).toMatchObject({
      give: { card: card("Offered"), quantity: 5 },
      get: { card: card("Wanted"), quantity: 3 },
    });
    expect(viewerSides(offer({ mineRole: "acceptor", offeredQuantity: 5 }))).toMatchObject({
      give: { card: card("Wanted"), quantity: 3 },
      get: { card: card("Offered"), quantity: 5 },
    });
  });

  it("keeps quantity 1 on both sides for a classic 1:1 offer", () => {
    for (const mineRole of ["offerer", "acceptor"] as const) {
      const sides = viewerSides(offer({ mineRole, wantedQuantity: 1 }));
      expect(sides.give.quantity).toBe(1);
      expect(sides.get.quantity).toBe(1);
    }
  });
});
