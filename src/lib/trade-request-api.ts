import { type NextResponse } from "next/server";

import type { TradeApiErrorCode } from "@/lib/trade-api";
import { tradeErrorResponse } from "@/lib/trade-api";
import {
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_CHOICE_QUANTITY,
  TRADE_REQUEST_MAX_WANTED,
} from "@/lib/trade-request-limits";
import type {
  TradeRequestChoiceInput,
  TradeRequestServiceErrorCode,
} from "@/lib/trade-requests";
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
 * `choices` of a request create: optional array of up to 5 candidates, each
 * `{ cardId, quantity }` with a distinct canonical UUID card and quantity
 * 1..200. Order = candidate position order. null when invalid.
 */
export function parseTradeRequestChoices(value: unknown): TradeRequestChoiceInput[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > TRADE_REQUEST_MAX_CHOICES) return null;
  const choices: TradeRequestChoiceInput[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const record = item as Record<string, unknown>;
    const cardId = parseTradeRequestUuid(record.cardId);
    const quantity = record.quantity === undefined ? 1 : record.quantity;
    if (
      !cardId
      || typeof quantity !== "number"
      || !Number.isInteger(quantity)
      || quantity < 1
      || quantity > TRADE_REQUEST_MAX_CHOICE_QUANTITY
      || choices.some((choice) => choice.cardId === cardId)
    ) {
      return null;
    }
    choices.push({ cardId, quantity });
  }
  return choices;
}

/**
 * `otherWantedCardIds` of a listing create: the second and later wanted cards
 * (optional; the first one is `wantedCardId`). Distinctness is checked by the
 * service together with the first card. null when invalid.
 */
export function parseTradeRequestOtherWanted(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length >= TRADE_REQUEST_MAX_WANTED) return null;
  const cardIds = value.map(parseTradeRequestUuid);
  return cardIds.every((cardId) => cardId !== null) ? cardIds : null;
}

/** `chosenPosition` of a choice accept: integer 1..5, else null. */
export function parseTradeRequestChosenPosition(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  if (value < 1 || value > 5) return null;
  return value;
}
