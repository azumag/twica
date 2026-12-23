import { type NextRequest, NextResponse } from "next/server";

import { ERROR_MESSAGES } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { recordApiError } from "@/lib/error-handler";
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from "@/lib/rate-limit";
import { validateContentType } from "@/lib/request-validation";
import { getSession, type Session } from "@/lib/session";
import {
  TRADE_MAX_OFFERED_QUANTITY,
  type TradeAcceptPrecheckError,
  type TradeOfferedSelection,
  type TradeServiceErrorCode,
} from "@/lib/trade";
import type { TradeAuctionErrorCode, TradeAuctionServiceErrorCode } from "@/lib/trade-auction";
import type { DirectOfferErrorCode } from "@/lib/trade-direct-offers";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

// -----------------------------------------------------------------------------
// Shared HTTP contract for /api/trades/** (#726/#727)
//
// Every error response of the trade API has the shape
//   { error: <human readable message, kept for existing clients>, code: <TradeApiErrorCode> }
// so the viewer UI can choose localized copy from `code` alone (design doc §5
// error table / §11 i18n table). HTTP statuses of pre-existing errors are
// unchanged from #723/#724, with two deliberate exceptions: malformed JSON is
// now 400 INVALID_REQUEST (was an unhandled 500), and PR-C adds new errors
// (409 TRADE_OFFERED_CARD_INACTIVE / 409 TRADE_OFFER_UNAVAILABLE). `code`
// separates cases that share a status (e.g. 403 CSRF vs 403 TRADE_DISABLED,
// the 409s of accept).
//
// Error codes are stable API surface: rename only together with the UI map.
// -----------------------------------------------------------------------------

/** Codes produced by the accept route (RPC codes are normalized to TRADE_*). */
export type TradeAcceptApiErrorCode =
  | "TRADE_OFFER_NOT_FOUND"
  | "TRADE_OFFER_NOT_OPEN"
  | "TRADE_SELF_ACCEPT"
  | "TRADE_OFFER_INVALID"
  | "TRADE_DISABLED"
  | "TRADE_CARD_NOT_OWNED"
  | "TRADE_BUSY"
  | TradeAcceptPrecheckError;

/** Request-level (non-business) failures shared by every trade route. */
export type TradeRequestErrorCode =
  | "UNAUTHORIZED"
  | "CSRF_TOKEN_INVALID"
  | "RATE_LIMIT_EXCEEDED"
  | "INVALID_REQUEST"
  | "UNSUPPORTED_MEDIA_TYPE"
  | "INTERNAL_ERROR";

export type TradeApiErrorCode =
  | TradeRequestErrorCode
  | TradeServiceErrorCode
  | TradeAcceptApiErrorCode
  | TradeAuctionErrorCode
  | TradeRequestActionApiErrorCode
  | DirectOfferErrorCode;

/** Codes produced by the trade-request endpoints (20261222120000). */
export type TradeRequestActionApiErrorCode =
  | "TRADE_REQUEST_NOT_FOUND"
  | "TRADE_REQUEST_NOT_OPEN"
  | "TRADE_REQUEST_UNAVAILABLE"
  | "TRADE_REQUEST_LIMIT"
  | "TRADE_REQUEST_ID_CONFLICT"
  | "TRADE_REQUEST_SELF_ACTION"
  | "TRADE_REQUEST_BUSY"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_NOT_ACTIVE"
  | "PROPOSAL_ALREADY_EXISTS"
  | "PROPOSAL_INVALID"
  | "PROPOSAL_LIMIT";

/**
 * HTTP status per auction service code (#1791). One table shared by every
 * /api/trades/auctions/** route so a code keeps the same status everywhere:
 *   400 malformed / self / same-card requests, 401 unknown user,
 *   403 channel settings, 404 hidden or missing rows, 409 state conflicts,
 *   503 transient (deadlock retry exhausted) or the migration deploy window
 *   (TRADE_AUCTION_UNAVAILABLE: the UI hides the auction entry points).
 * Existing codes keep the statuses of the regular offer routes.
 */
export const TRADE_AUCTION_ERROR_STATUS: Record<TradeAuctionServiceErrorCode, number> = {
  UNAUTHORIZED: 401,
  INVALID_REQUEST: 400,
  TRADE_BUSY: 503,
  TRADE_DISABLED: 403,
  TRADE_CARD_NOT_OWNED: 400,
  TRADE_CARD_ALREADY_LISTED: 409,
  TRADE_OFFER_LIMIT: 409,
  TRADE_OFFERED_CARD_INACTIVE: 409,
  TRADE_SAME_CARD: 400,
  TRADE_AUCTION_UNAVAILABLE: 503,
  TRADE_AUCTION_NOT_FOUND: 404,
  TRADE_AUCTION_NOT_OPEN: 409,
  TRADE_AUCTION_STILL_BIDDING: 409,
  TRADE_AUCTION_EXPIRED: 409,
  TRADE_AUCTION_HAS_BIDS: 409,
  TRADE_AUCTION_SELF_BID: 400,
  TRADE_AUCTION_BID_NOT_FOUND: 404,
  TRADE_AUCTION_BID_NOT_ACTIVE: 409,
  TRADE_AUCTION_BID_LOCKED: 409,
  TRADE_AUCTION_BID_LIMIT: 409,
  TRADE_AUCTION_BID_INVALID: 409,
  TRADE_BID_CARD_UNAVAILABLE: 400,
  TRADE_BID_CARD_NOT_WANTABLE: 409,
  TRADE_BID_CARD_NOT_ALLOWED_FOR_OFFERED: 409,
  TRADE_NOT_ENOUGH_CARDS: 409,
  TRADE_AUCTION_QUANTITY_MISMATCH: 409,
};

export function tradeAuctionErrorResponse(code: TradeAuctionServiceErrorCode) {
  return tradeErrorResponse(code, TRADE_AUCTION_ERROR_STATUS[code]);
}

/**
 * Message per code. CSRF keeps the historical "Forbidden" text so existing
 * clients that match on `error` see no change. UNSUPPORTED_MEDIA_TYPE keeps
 * the detailed message produced by validateContentType (see below).
 */
const TRADE_API_ERROR_MESSAGES: Record<TradeApiErrorCode, string> = {
  UNAUTHORIZED: ERROR_MESSAGES.UNAUTHORIZED,
  CSRF_TOKEN_INVALID: ERROR_MESSAGES.FORBIDDEN,
  RATE_LIMIT_EXCEEDED: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
  INVALID_REQUEST: ERROR_MESSAGES.INVALID_REQUEST,
  UNSUPPORTED_MEDIA_TYPE: ERROR_MESSAGES.CONTENT_TYPE_MISSING,
  INTERNAL_ERROR: ERROR_MESSAGES.INTERNAL_ERROR,
  TRADE_DISABLED: ERROR_MESSAGES.TRADE_DISABLED,
  TRADE_OFFER_NOT_FOUND: ERROR_MESSAGES.TRADE_OFFER_NOT_FOUND,
  TRADE_COLLECTION_NOT_FOUND: ERROR_MESSAGES.TRADE_COLLECTION_NOT_FOUND,
  TRADE_OFFER_NOT_OPEN: ERROR_MESSAGES.TRADE_OFFER_NOT_OPEN,
  TRADE_OFFER_INVALID: ERROR_MESSAGES.TRADE_OFFER_INVALID,
  TRADE_SELF_ACCEPT: ERROR_MESSAGES.TRADE_SELF_ACCEPT,
  TRADE_CARD_NOT_OWNED: ERROR_MESSAGES.TRADE_CARD_NOT_OWNED,
  TRADE_CARD_ALREADY_LISTED: ERROR_MESSAGES.TRADE_CARD_ALREADY_LISTED,
  TRADE_OFFER_LIMIT: ERROR_MESSAGES.TRADE_OFFER_LIMIT,
  TRADE_BUSY: ERROR_MESSAGES.TRADE_BUSY,
  TRADE_SAME_CARD: ERROR_MESSAGES.TRADE_SAME_CARD,
  TRADE_WANTED_CARD_UNAVAILABLE: ERROR_MESSAGES.TRADE_WANTED_CARD_UNAVAILABLE,
  TRADE_WANTED_CARD_NOT_WANTABLE: ERROR_MESSAGES.TRADE_WANTED_CARD_NOT_WANTABLE,
  TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: ERROR_MESSAGES.TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED,
  TRADE_OFFERED_CARD_INACTIVE: ERROR_MESSAGES.TRADE_OFFERED_CARD_INACTIVE,
  TRADE_OFFER_UNAVAILABLE: ERROR_MESSAGES.TRADE_OFFER_UNAVAILABLE,
  TRADE_AUCTION_UNAVAILABLE: ERROR_MESSAGES.TRADE_AUCTION_UNAVAILABLE,
  TRADE_AUCTION_NOT_FOUND: ERROR_MESSAGES.TRADE_AUCTION_NOT_FOUND,
  TRADE_AUCTION_NOT_OPEN: ERROR_MESSAGES.TRADE_AUCTION_NOT_OPEN,
  TRADE_AUCTION_STILL_BIDDING: ERROR_MESSAGES.TRADE_AUCTION_STILL_BIDDING,
  TRADE_AUCTION_EXPIRED: ERROR_MESSAGES.TRADE_AUCTION_EXPIRED,
  TRADE_AUCTION_HAS_BIDS: ERROR_MESSAGES.TRADE_AUCTION_HAS_BIDS,
  TRADE_AUCTION_SELF_BID: ERROR_MESSAGES.TRADE_AUCTION_SELF_BID,
  TRADE_AUCTION_BID_NOT_FOUND: ERROR_MESSAGES.TRADE_AUCTION_BID_NOT_FOUND,
  TRADE_AUCTION_BID_NOT_ACTIVE: ERROR_MESSAGES.TRADE_AUCTION_BID_NOT_ACTIVE,
  TRADE_AUCTION_BID_LOCKED: ERROR_MESSAGES.TRADE_AUCTION_BID_LOCKED,
  TRADE_AUCTION_BID_LIMIT: ERROR_MESSAGES.TRADE_AUCTION_BID_LIMIT,
  TRADE_AUCTION_BID_INVALID: ERROR_MESSAGES.TRADE_AUCTION_BID_INVALID,
  TRADE_BID_CARD_UNAVAILABLE: ERROR_MESSAGES.TRADE_BID_CARD_UNAVAILABLE,
  TRADE_BID_CARD_NOT_WANTABLE: ERROR_MESSAGES.TRADE_BID_CARD_NOT_WANTABLE,
  TRADE_BID_CARD_NOT_ALLOWED_FOR_OFFERED: ERROR_MESSAGES.TRADE_BID_CARD_NOT_ALLOWED_FOR_OFFERED,
  TRADE_NOT_ENOUGH_CARDS: ERROR_MESSAGES.TRADE_NOT_ENOUGH_CARDS,
  TRADE_AUCTION_QUANTITY_MISMATCH: ERROR_MESSAGES.TRADE_AUCTION_QUANTITY_MISMATCH,
  TRADE_REQUEST_NOT_FOUND: ERROR_MESSAGES.TRADE_REQUEST_NOT_FOUND,
  TRADE_REQUEST_NOT_OPEN: ERROR_MESSAGES.TRADE_REQUEST_NOT_OPEN,
  TRADE_REQUEST_UNAVAILABLE: ERROR_MESSAGES.TRADE_REQUEST_UNAVAILABLE,
  TRADE_REQUEST_LIMIT: ERROR_MESSAGES.TRADE_REQUEST_LIMIT,
  TRADE_REQUEST_ID_CONFLICT: ERROR_MESSAGES.TRADE_REQUEST_ID_CONFLICT,
  TRADE_REQUEST_SELF_ACTION: ERROR_MESSAGES.TRADE_REQUEST_SELF_ACTION,
  TRADE_REQUEST_BUSY: ERROR_MESSAGES.TRADE_REQUEST_BUSY,
  PROPOSAL_NOT_FOUND: ERROR_MESSAGES.PROPOSAL_NOT_FOUND,
  PROPOSAL_NOT_ACTIVE: ERROR_MESSAGES.PROPOSAL_NOT_ACTIVE,
  PROPOSAL_ALREADY_EXISTS: ERROR_MESSAGES.PROPOSAL_ALREADY_EXISTS,
  PROPOSAL_INVALID: ERROR_MESSAGES.PROPOSAL_INVALID,
  PROPOSAL_LIMIT: ERROR_MESSAGES.PROPOSAL_LIMIT,
  DIRECT_OFFER_DISABLED: ERROR_MESSAGES.DIRECT_OFFER_DISABLED,
  DIRECT_OFFER_NOT_READY: ERROR_MESSAGES.DIRECT_OFFER_NOT_READY,
  DIRECT_OFFER_NOT_FOUND: ERROR_MESSAGES.DIRECT_OFFER_NOT_FOUND,
  DIRECT_OFFER_NOT_OPEN: ERROR_MESSAGES.DIRECT_OFFER_NOT_OPEN,
  DIRECT_OFFER_UNAVAILABLE: ERROR_MESSAGES.DIRECT_OFFER_UNAVAILABLE,
  DIRECT_OFFER_LIMIT: ERROR_MESSAGES.DIRECT_OFFER_LIMIT,
  DIRECT_OFFER_ALREADY_SENT: ERROR_MESSAGES.DIRECT_OFFER_ALREADY_SENT,
  DIRECT_OFFER_RECIPIENT_UNAVAILABLE: ERROR_MESSAGES.DIRECT_OFFER_RECIPIENT_UNAVAILABLE,
  DIRECT_OFFER_CONFLICT: ERROR_MESSAGES.DIRECT_OFFER_CONFLICT,
};

export function tradeErrorResponse(
  code: TradeApiErrorCode,
  status: number,
  init: { headers?: Record<string, string>; message?: string } = {},
) {
  return NextResponse.json(
    { error: init.message ?? TRADE_API_ERROR_MESSAGES[code], code },
    { status, headers: init.headers },
  );
}

/**
 * Log/record an unexpected failure (same sink as handleApiError) and answer
 * with the coded 500 body.
 */
export async function tradeInternalErrorResponse(error: unknown, context: string) {
  await recordApiError(error, context);
  return tradeErrorResponse("INTERNAL_ERROR", 500);
}

function tradeRateLimitResponse(rate: {
  limit?: number;
  remaining?: number;
  reset?: number;
}) {
  return tradeErrorResponse("RATE_LIMIT_EXCEEDED", 429, {
    headers: {
      "X-RateLimit-Limit": String(rate.limit ?? 0),
      "X-RateLimit-Remaining": String(rate.remaining ?? 0),
      "X-RateLimit-Reset": String(rate.reset ?? Date.now() + 60_000),
    },
  });
}

/**
 * Rate limit a read endpoint. `twitchUserId` is optional because the public
 * board is readable without login (bucket falls back to the client IP).
 */
export async function limitTradeRead(
  request: NextRequest,
  twitchUserId: string | undefined,
): Promise<NextResponse | null> {
  const identifier = await getRateLimitIdentifier(request, twitchUserId);
  const rate = await checkRateLimit(rateLimits.tradeRead, identifier);
  return rate.success ? null : tradeRateLimitResponse(rate);
}

/**
 * Common prelude of every mutating trade route, in the established order
 * (Content-Type → CSRF → session → rate limit; design doc §5). Returns either
 * the error response to send, or the authenticated session plus the
 * rate-limit identifier (the accept route logs it for abuse forensics).
 */
export async function authorizeTradeWrite(
  request: NextRequest,
): Promise<
  | { ok: false; response: NextResponse }
  | { ok: true; session: Session; rateLimitIdentifier: string }
> {
  const contentTypeError = validateContentType(request, "application/json");
  if (contentTypeError) {
    // Reuse the detailed message (expected/received type) of the shared
    // validator and only attach the machine-readable code.
    const body = (await contentTypeError.json().catch(() => null)) as
      | { error?: unknown }
      | null;
    return {
      ok: false,
      response: tradeErrorResponse("UNSUPPORTED_MEDIA_TYPE", contentTypeError.status, {
        message: typeof body?.error === "string" ? body.error : undefined,
      }),
    };
  }

  const csrf = await validateCSRFToken(request);
  if (!csrf.valid) {
    return { ok: false, response: tradeErrorResponse("CSRF_TOKEN_INVALID", 403) };
  }

  const session = await getSession();
  if (!session) {
    return { ok: false, response: tradeErrorResponse("UNAUTHORIZED", 401) };
  }

  const rateLimitIdentifier = await getRateLimitIdentifier(request, session.twitchUserId);
  const rate = await checkRateLimit(rateLimits.tradeWrite, rateLimitIdentifier);
  if (!rate.success) {
    return { ok: false, response: tradeRateLimitResponse(rate) };
  }

  return { ok: true, session, rateLimitIdentifier };
}

/**
 * Parse a JSON body. Malformed JSON is a client error (400 INVALID_REQUEST),
 * not an internal error, so it must not reach the 500 path / error recorder.
 */
export async function readTradeJsonBody(
  request: NextRequest,
): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; response: NextResponse }> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return { ok: false, response: tradeErrorResponse("INVALID_REQUEST", 400) };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, response: tradeErrorResponse("INVALID_REQUEST", 400) };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

/**
 * `offeredQuantity` of a request body: an integer in
 * 1..TRADE_MAX_OFFERED_QUANTITY, or null when invalid. Omitted means 1: a
 * bundle that predates the field has only ever shown "1 copy", so the
 * compare-and-set of accept / bid / settle then refuses a multi-copy listing
 * instead of moving copies nobody agreed to.
 */
export function parseTradeOfferedQuantity(value: unknown): number | null {
  if (value === undefined) return 1;
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 1 || value > TRADE_MAX_OFFERED_QUANTITY) return null;
  return value;
}

/**
 * The offered side of a create request (offers and auctions). Exactly one of
 * `offeredCardId` (+ `offeredQuantity`) or the legacy `offeredUserCardId` is
 * accepted; the legacy form names one copy, so a quantity above 1 with it is
 * contradictory and rejected. Returns null for every invalid combination.
 */
export function parseTradeOfferedSelection(
  body: Record<string, unknown>,
): TradeOfferedSelection | null {
  const hasCard = body.offeredCardId !== undefined;
  const hasCopy = body.offeredUserCardId !== undefined;
  if (hasCard === hasCopy) return null;
  const quantity = parseTradeOfferedQuantity(body.offeredQuantity);
  if (quantity === null) return null;
  const rawId = hasCard ? body.offeredCardId : body.offeredUserCardId;
  // #2061: the DB returns lowercase uuids; the services compare them as strings.
  const id = normalizeCanonicalUuid(typeof rawId === "string" ? rawId : "");
  if (!id) return null;
  if (hasCard) return { kind: "card", cardId: id, quantity };
  return quantity === 1 ? { kind: "copy", userCardId: id } : null;
}

/** Strict `page` query parsing shared by the board and /mine (1..100000). */
export function parseTradePage(raw: string | null): number | null {
  const value = raw ?? "1";
  if (!/^[1-9]\d*$/.test(value)) return null;
  const page = Number(value);
  if (!Number.isSafeInteger(page) || page > 100_000) return null;
  return page;
}
