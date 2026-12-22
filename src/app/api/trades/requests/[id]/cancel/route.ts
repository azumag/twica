import { type NextRequest, NextResponse } from "next/server";

import { tradeRequestErrorResponse } from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { cancelTradeRequest } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** POST /api/trades/requests/[id]/cancel — requester cancels the request. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;

  const { id: rawId } = await params;
  const id = normalizeCanonicalUuid(rawId);
  if (!id) return tradeErrorResponse("INVALID_REQUEST", 400);

  try {
    const result = await cancelTradeRequest({
      twitchUserId: auth.session.twitchUserId,
      requestId: id,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, id: result.id });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request cancel");
  }
}
