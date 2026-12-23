import { type NextRequest } from "next/server";

import { authorizeTradeWrite, tradeErrorResponse } from "@/lib/trade-api";
import { directOfferResponse, directOfferUnexpectedResponse } from "@/lib/trade-direct-offer-api";
import { cancelDirectOffer } from "@/lib/trade-direct-offers";
import { parseTradeRequestUuid } from "@/lib/trade-request-api";

/** POST /api/trades/direct-offers/[id]/cancel — 送り手が取り消す。候補の拘束が解ける。 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  const offerId = parseTradeRequestUuid((await params).id);
  if (!offerId) return tradeErrorResponse("INVALID_REQUEST", 400);
  try {
    return directOfferResponse(
      await cancelDirectOffer({ twitchUserId: auth.session.twitchUserId, offerId }),
    );
  } catch (error) {
    return directOfferUnexpectedResponse(error, "Trade direct offer cancel");
  }
}
