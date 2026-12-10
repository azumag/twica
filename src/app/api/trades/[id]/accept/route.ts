import { type NextRequest, NextResponse } from "next/server";

import { logger } from "@/lib/logger.server";
import {
  acceptTradeOffer,
  getTradeOfferAuditParticipants,
  TRADE_MAX_WANTED_QUANTITY,
  type TradeAcceptPrecheckError,
  type TradeAcceptRpcError,
} from "@/lib/trade";
import {
  authorizeTradeWrite,
  parseTradeOfferedQuantity,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
  type TradeAcceptApiErrorCode,
} from "@/lib/trade-api";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

type AcceptError = TradeAcceptRpcError | TradeAcceptPrecheckError | "TRADE_BUSY";

/**
 * RPC/service error → { API code, HTTP status }. The RPC's internal names
 * (OFFER_NOT_OPEN, CARD_NOT_OWNED, ...) are normalized to the TRADE_* codes
 * used by every other trade endpoint so the UI keeps one code table. Statuses
 * are unchanged from #724.
 *
 * Recorded limitation (#1749 item 7, no behavior change): for a known
 * trade-offer UUID the status code distinguishes "an open offer exists that
 * this viewer may not see" (409 TRADE_OFFER_UNAVAILABLE, decided by
 * precheckTradeAccept) from "no open offer with that id" (404
 * TRADE_OFFER_NOT_FOUND, decided by the RPC). Nothing about the offer leaks
 * beyond that bit — no card name, no offerer — and the same bit was already
 * inferable from the pre-existing accept endpoint before the visibility
 * precheck existed, so it is accepted rather than remapped to a single code.
 */
const ACCEPT_ERRORS: Record<AcceptError, { code: TradeAcceptApiErrorCode; status: number }> = {
  TRADE_OFFER_NOT_FOUND: { code: "TRADE_OFFER_NOT_FOUND", status: 404 },
  OFFER_NOT_OPEN: { code: "TRADE_OFFER_NOT_OPEN", status: 409 },
  SELF_ACCEPT_FORBIDDEN: { code: "TRADE_SELF_ACCEPT", status: 400 },
  OFFER_INVALID: { code: "TRADE_OFFER_INVALID", status: 409 },
  TRADE_DISABLED: { code: "TRADE_DISABLED", status: 403 },
  CARD_NOT_OWNED: { code: "TRADE_CARD_NOT_OWNED", status: 409 },
  // #1789: the viewer agreed to a different quantity than the offer asks for
  // or gives (stale row / old bundle). Same "this row is outdated" code as the
  // precheck, so the board drops the dialog's offer and refetches.
  QUANTITY_MISMATCH: { code: "TRADE_OFFER_UNAVAILABLE", status: 409 },
  // #1790: the wanted card was switched to "cannot be requested" between the
  // API precheck and the RPC (the precheck answers the same code for the
  // common case). The offer stays open but is hidden from the board, so the
  // client treats it as gone and refetches.
  WANTED_CARD_NOT_WANTABLE: { code: "TRADE_OFFER_UNAVAILABLE", status: 409 },
  // The offered card's exchange-target restriction no longer includes the wanted
  // card (same "this row is outdated" answer as the precheck).
  WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: { code: "TRADE_OFFER_UNAVAILABLE", status: 409 },
  // Card retired or offered card hidden from this acceptor (API precheck).
  TRADE_OFFER_UNAVAILABLE: { code: "TRADE_OFFER_UNAVAILABLE", status: 409 },
  TRADE_BUSY: { code: "TRADE_BUSY", status: 503 },
};

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  const { session, rateLimitIdentifier: identifier } = auth;

  // #2061: PostgreSQL prints uuid values in lowercase. Normalizing at the
  // boundary keeps the service, the RPC result check, and the post-commit
  // audit lookup on the same spelling as the DB row.
  const { id: rawId } = await params;
  const id = normalizeCanonicalUuid(rawId);
  if (!id) {
    return tradeErrorResponse("INVALID_REQUEST", 400);
  }

  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    // requestId is a client-generated UUID and is also used as a SQL uuid
    // argument / idempotency key; pass it in the DB's lowercase form too.
    const rawRequestId =
      typeof parsed.body.requestId === "string" ? parsed.body.requestId : "";
    const requestId = normalizeCanonicalUuid(rawRequestId);
    // #1789: the quantity the viewer was shown and agreed to. A bundle that
    // predates the field sends none and has only ever shown "1 copy", so the
    // default 1 makes the RPC refuse a ×N offer instead of transferring N.
    const wantedQuantity =
      parsed.body.wantedQuantity === undefined ? 1 : parsed.body.wantedQuantity;
    // The same for the quantity the viewer was shown as receiving.
    const offeredQuantity = parseTradeOfferedQuantity(parsed.body.offeredQuantity);
    if (
      !requestId
      || offeredQuantity === null
      || typeof wantedQuantity !== "number"
      || !Number.isInteger(wantedQuantity)
      || wantedQuantity < 1
      || wantedQuantity > TRADE_MAX_WANTED_QUANTITY
    ) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }

    const result = await acceptTradeOffer({
      twitchUserId: session.twitchUserId,
      tradeOfferId: id,
      requestId,
      expectedQuantity: wantedQuantity,
      expectedOfferedQuantity: offeredQuantity,
    });

    if (!result.success) {
      const mapped = ACCEPT_ERRORS[result.error as AcceptError];
      // acceptTradeOffer validates RPC payloads (unknown codes throw), so an
      // unmapped value here is a programming error: fail as 500, not 200.
      if (!mapped) throw new Error(`Unmapped trade accept error: ${String(result.error)}`);
      return tradeErrorResponse(mapped.code, mapped.status);
    }

    // Audit-only lookup must never make a committed ownership transfer appear
    // failed. If participant metadata cannot be read, keep the success response
    // and leave a warning for operators.
    let offererTwitchUserId: string | null = null;
    let lookedUpUserCardIds: string[] = [];
    try {
      const participants = await getTradeOfferAuditParticipants(id);
      offererTwitchUserId = participants.offererTwitchUserId;
      lookedUpUserCardIds = participants.givenUserCardIds;
    } catch (auditError) {
      logger.warn("Trade completion audit participant lookup failed", {
        tradeOfferId: id,
        error: auditError instanceof Error ? auditError.message : String(auditError),
      });
    }

    // #1792 item 2: every copy the acceptor gave, not just the oldest one. A
    // first acceptance returns the list itself (20261211000000). A replay does
    // not (the set is not stored), so it falls back to the post-commit
    // reconstruction of getTradeOfferAuditParticipants. Either list is only
    // used when it is consistent with the RPC's result (contains
    // givenUserCardId and has exactly the agreed quantity); otherwise only the
    // one id that is known for certain is reported. An idempotent replay may
    // legitimately see fewer ids if the offerer already traded the copies on,
    // so it only warns for a first acceptance.
    const givenUserCardId = result.givenUserCardId as string;
    const isConsistent = (ids: unknown): ids is string[] =>
      Array.isArray(ids)
      && ids.length === wantedQuantity
      && ids.includes(givenUserCardId);
    const fullList = [result.givenUserCardIds, lookedUpUserCardIds].find(isConsistent);
    const givenUserCardIds = fullList ?? [givenUserCardId];
    if (!fullList && result.idempotentReplay !== true) {
      logger.warn("Trade given user card ids could not be fully reconstructed", {
        tradeOfferId: id,
        wantedQuantity,
        lookedUpCount: lookedUpUserCardIds.length,
      });
    }

    logger.info("Card trade completed", {
      tradeOfferId: id,
      offererTwitchUserId,
      accepterTwitchUserId: session.twitchUserId,
      // Copies the acceptor agreed to give. For a first acceptance this equals
      // the offer's wanted_quantity (the RPC only transfers on a match); an
      // idempotent replay returns before that check, so there it is the value
      // the client re-sent.
      wantedQuantity,
      // Copy ids that moved (user_cards.id of the acceptor's former copies).
      givenUserCardIds,
      // The received side can be up to 200 copies, so the log carries the
      // count and the representative id instead of the whole array (one log
      // line must stay small). The full set stays queryable from
      // trade_offers.offered_user_card_id + trade_offer_extra_copies.
      offeredQuantity: result.offeredQuantity,
      receivedUserCardId: result.receivedUserCardId,
      // Reuse the identifier that actually keyed this authenticated request's
      // rate-limit bucket. Avoid separately retaining the raw client IP.
      rateLimitIdentifier: identifier,
      idempotentReplay: result.idempotentReplay === true,
    });

    // `givenUserCardId` (oldest copy) stays for compatibility with existing
    // clients; `givenUserCardIds` is the additive full list.
    return NextResponse.json({ ...result, givenUserCardIds });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade offer accept");
  }
}
