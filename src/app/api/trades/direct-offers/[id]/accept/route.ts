import { type NextRequest } from "next/server";

import { authorizeTradeWrite, readTradeJsonBody, tradeErrorResponse } from "@/lib/trade-api";
import { directOfferResponse, directOfferUnexpectedResponse } from "@/lib/trade-direct-offer-api";
import { acceptDirectOffer } from "@/lib/trade-direct-offers";
import { parseTradeRequestChosenPosition, parseTradeRequestUuid } from "@/lib/trade-request-api";

/** POST /api/trades/direct-offers/[id]/accept — 受け手が候補を1つ選んで成立: { position, requestId } */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  const offerId = parseTradeRequestUuid((await params).id);
  if (!offerId) return tradeErrorResponse("INVALID_REQUEST", 400);
  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const position = parseTradeRequestChosenPosition(parsed.body.position);
    const requestId = parseTradeRequestUuid(parsed.body.requestId);
    if (position === null || !requestId) return tradeErrorResponse("INVALID_REQUEST", 400);
    return directOfferResponse(
      await acceptDirectOffer({
        twitchUserId: auth.session.twitchUserId,
        offerId,
        position,
        requestId,
      }),
    );
  } catch (error) {
    return directOfferUnexpectedResponse(error, "Trade direct offer accept");
  }
}
