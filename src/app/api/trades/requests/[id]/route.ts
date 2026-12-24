import { type NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/session";
import {
  limitTradeRead,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { getTradeRequestDetail } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** GET /api/trades/requests/[id] — viewer-dependent detail + proposals. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getSession();
  const limited = await limitTradeRead(request, session?.twitchUserId);
  if (limited) return limited;

  const { id: rawId } = await params;
  const id = normalizeCanonicalUuid(rawId);
  if (!id) {
    return tradeErrorResponse("INVALID_REQUEST", 400);
  }
  try {
    const detail = await getTradeRequestDetail({
      requestId: id,
      twitchUserId: session?.twitchUserId,
    });
    if (!detail) {
      return tradeErrorResponse("TRADE_REQUEST_NOT_FOUND", 404);
    }
    return NextResponse.json(detail);
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request detail");
  }
}
