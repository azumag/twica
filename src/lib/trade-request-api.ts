import { type NextResponse } from "next/server";

import type { TradeApiErrorCode } from "@/lib/trade-api";
import { tradeErrorResponse } from "@/lib/trade-api";
import type { TradeRequestServiceErrorCode } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/**
 * HTTP status and API code for every trade-request service error.
 * Kept in one place so every endpoint (create / cancel / accept / proposal)
 * answers the same code with the same status.
 */
const TRADE_REQUEST_ERROR_STATUS: Record<
  TradeRequestServiceErrorCode,
  { code: TradeApiErrorCode; status: number }
> = {
  TRADE_REQUEST_NOT_FOUND: { code: "TRADE_REQUEST_NOT_FOUND", status: 404 },
  TRADE_REQUEST_NOT_OPEN: { code: "TRADE_REQUEST_NOT_OPEN", status: 409 },
  TRADE_REQUEST_UNAVAILABLE: { code: "TRADE_REQUEST_UNAVAILABLE", status: 409 },
  TRADE_REQUEST_LIMIT: { code: "TRADE_REQUEST_LIMIT", status: 409 },
  TRADE_REQUEST_ID_CONFLICT: { code: "TRADE_REQUEST_ID_CONFLICT", status: 409 },
  TRADE_REQUEST_SELF_ACTION: { code: "TRADE_REQUEST_SELF_ACTION", status: 400 },
  TRADE_REQUEST_BUSY: { code: "TRADE_REQUEST_BUSY", status: 503 },
  TRADE_REQUEST_UNAUTHORIZED: { code: "UNAUTHORIZED", status: 401 },
  PROPOSAL_NOT_FOUND: { code: "PROPOSAL_NOT_FOUND", status: 404 },
  PROPOSAL_NOT_ACTIVE: { code: "PROPOSAL_NOT_ACTIVE", status: 409 },
  PROPOSAL_ALREADY_EXISTS: { code: "PROPOSAL_ALREADY_EXISTS", status: 409 },
  PROPOSAL_INVALID: { code: "PROPOSAL_INVALID", status: 409 },
  PROPOSAL_LIMIT: { code: "PROPOSAL_LIMIT", status: 409 },
  TRADE_DISABLED: { code: "TRADE_DISABLED", status: 403 },
  TRADE_CARD_NOT_OWNED: { code: "TRADE_CARD_NOT_OWNED", status: 409 },
  TRADE_SAME_CARD: { code: "TRADE_SAME_CARD", status: 400 },
  TRADE_WANTED_CARD_UNAVAILABLE: { code: "TRADE_WANTED_CARD_UNAVAILABLE", status: 400 },
  TRADE_WANTED_CARD_NOT_WANTABLE: { code: "TRADE_WANTED_CARD_NOT_WANTABLE", status: 409 },
  TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: {
    code: "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED",
    status: 409,
  },
  TRADE_OFFERED_CARD_INACTIVE: { code: "TRADE_OFFERED_CARD_INACTIVE", status: 409 },
  TRADE_NOT_ENOUGH_CARDS: { code: "TRADE_NOT_ENOUGH_CARDS", status: 409 },
  INVALID_REQUEST: { code: "INVALID_REQUEST", status: 400 },
};

export function tradeRequestErrorResponse(code: TradeRequestServiceErrorCode): NextResponse {
  const mapped = TRADE_REQUEST_ERROR_STATUS[code] ?? {
    code: "INVALID_REQUEST" as const,
    status: 400,
  };
  return tradeErrorResponse(mapped.code, mapped.status);
}

/** Path/body UUID normalization: null for an invalid or missing value. */
export function parseTradeRequestUuid(value: unknown): string | null {
  return typeof value === "string" ? normalizeCanonicalUuid(value) : null;
}

/**
 * `choiceCardIds` of a request create: optional array of up to 5 distinct
 * canonical UUIDs (ordered = candidate position order). null when invalid.
 */
export function parseTradeRequestChoiceCardIds(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) return null;
  const ids: string[] = [];
  for (const item of value) {
    const id = parseTradeRequestUuid(item);
    if (!id) return null;
    if (ids.includes(id)) return null;
    ids.push(id);
  }
  return ids;
}

/** `chosenPosition` of a choice accept: integer 1..5, else null. */
export function parseTradeRequestChosenPosition(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 1 || value > 5) return null;
  return value;
}
