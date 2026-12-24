import { type NextRequest, NextResponse } from "next/server";

import { authorizeTradeWrite, readTradeJsonBody, tradeErrorResponse } from "@/lib/trade-api";
import { directOfferUnexpectedResponse } from "@/lib/trade-direct-offer-api";
import { saveDirectOfferShowName } from "@/lib/trade-direct-offers";

/** POST /api/trades/direct-offers/settings — 自分の名前とアイコンを見せるか: { showName } */
export async function POST(request: NextRequest) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { showName } = parsed.body;
    if (typeof showName !== "boolean") return tradeErrorResponse("INVALID_REQUEST", 400);
    const saved = await saveDirectOfferShowName(auth.session.twitchUserId, showName);
    return saved
      ? NextResponse.json({ success: true, showName })
      : tradeErrorResponse("UNAUTHORIZED", 401);
  } catch (error) {
    return directOfferUnexpectedResponse(error, "Trade direct offer user settings");
  }
}
