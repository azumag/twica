import { NextResponse } from "next/server";

import {
  isDirectOfferSchemaMissing,
  type DirectOfferErrorCode,
  type DirectOfferResult,
} from "@/lib/trade-direct-offers";
import { tradeErrorResponse, tradeInternalErrorResponse } from "@/lib/trade-api";

/**
 * オファーの業務エラー → HTTP ステータス。/api/trades/direct-offers/** で共有し、
 * 同じコードがどのルートでも同じステータスになるようにする。
 */
const DIRECT_OFFER_ERROR_STATUS: Record<DirectOfferErrorCode, number> = {
  UNAUTHORIZED: 401,
  INVALID_REQUEST: 400,
  TRADE_BUSY: 503,
  TRADE_CARD_NOT_OWNED: 409,
  TRADE_SAME_CARD: 400,
  TRADE_NOT_ENOUGH_CARDS: 409,
  TRADE_WANTED_CARD_UNAVAILABLE: 409,
  TRADE_WANTED_CARD_NOT_WANTABLE: 409,
  TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: 409,
  TRADE_OFFERED_CARD_INACTIVE: 409,
  DIRECT_OFFER_DISABLED: 403,
  DIRECT_OFFER_NOT_READY: 503,
  DIRECT_OFFER_NOT_FOUND: 404,
  DIRECT_OFFER_NOT_OPEN: 409,
  DIRECT_OFFER_UNAVAILABLE: 409,
  DIRECT_OFFER_LIMIT: 409,
  DIRECT_OFFER_ALREADY_SENT: 409,
  DIRECT_OFFER_RECIPIENT_UNAVAILABLE: 409,
  DIRECT_OFFER_CONFLICT: 409,
};

export function directOfferErrorResponse(code: DirectOfferErrorCode) {
  return tradeErrorResponse(code, DIRECT_OFFER_ERROR_STATUS[code]);
}

export function directOfferResponse(result: DirectOfferResult) {
  return result.ok
    ? NextResponse.json({ success: true, id: result.offerId })
    : directOfferErrorResponse(result.code);
}

/** migration 未適用の窓は「準備中」(503)、それ以外の想定外は記録して 500。 */
export function directOfferUnexpectedResponse(error: unknown, context: string) {
  return isDirectOfferSchemaMissing(error)
    ? directOfferErrorResponse("DIRECT_OFFER_NOT_READY")
    : tradeInternalErrorResponse(error, context);
}
