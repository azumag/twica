import { type NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/session";
import {
  limitTradeRead,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { listMyTradeRequests } from "@/lib/trade-requests";

/** GET /api/trades/requests/mine — viewer's own requests and proposals. */
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return tradeErrorResponse("UNAUTHORIZED", 401);
  }
  const limited = await limitTradeRead(request, session.twitchUserId);
  if (limited) return limited;
  try {
    return NextResponse.json(await listMyTradeRequests(session.twitchUserId));
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request mine");
  }
}
