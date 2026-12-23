import { type NextRequest } from "next/server";

import { authorizeTradeWrite, readTradeJsonBody, tradeErrorResponse } from "@/lib/trade-api";
import { directOfferResponse, directOfferUnexpectedResponse } from "@/lib/trade-direct-offer-api";
import { createDirectOffer } from "@/lib/trade-direct-offers";
import { TRADE_REQUEST_MAX_CHOICES } from "@/lib/trade-request-limits";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/**
 * POST /api/trades/direct-offers
 * { holderRef, wantedCardId, choiceCardIds: string[1..5], requestId }
 *
 * 相手は暗号化した参照（holderRef）でだけ指定できる。users.id は受け付けない。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { holderRef, choiceCardIds } = parsed.body;
    const wantedCardId = uuid(parsed.body.wantedCardId);
    const requestId = uuid(parsed.body.requestId);
    if (
      typeof holderRef !== "string"
      || !wantedCardId
      || !requestId
      || !Array.isArray(choiceCardIds)
      || choiceCardIds.length < 1
      || choiceCardIds.length > TRADE_REQUEST_MAX_CHOICES
    ) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const choices = choiceCardIds.map(uuid).filter((id): id is string => id !== null);
    if (new Set(choices).size !== choiceCardIds.length) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    return directOfferResponse(
      await createDirectOffer({
        twitchUserId: auth.session.twitchUserId,
        holderRef,
        wantedCardId,
        choiceCardIds: choices,
        requestId,
      }),
    );
  } catch (error) {
    return directOfferUnexpectedResponse(error, "Trade direct offer create");
  }
}

function uuid(value: unknown): string | null {
  return typeof value === "string" ? normalizeCanonicalUuid(value) : null;
}
