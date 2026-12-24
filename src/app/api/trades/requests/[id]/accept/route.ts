import { type NextRequest, NextResponse } from "next/server";

import {
  parseTradeRequestChosenPosition,
  parseTradeRequestUuid,
  tradeRequestErrorResponse,
} from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { acceptTradeRequestChoice } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** POST /api/trades/requests/[id]/accept — choice accept: { chosenPosition, givenCardId?, requestId }. */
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
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const chosenPosition = parseTradeRequestChosenPosition(parsed.body.chosenPosition);
    const requestId = parseTradeRequestUuid(parsed.body.requestId);
    const { givenCardId: rawGivenCardId } = parsed.body;
    const givenCardId = parseTradeRequestUuid(rawGivenCardId);
    if (
      chosenPosition === null
      || !requestId
      || (rawGivenCardId !== undefined && !givenCardId)
    ) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const result = await acceptTradeRequestChoice({
      twitchUserId: auth.session.twitchUserId,
      requestId: id,
      chosenPosition,
      ...(givenCardId ? { givenCardId } : {}),
      requestIdempotency: requestId,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, ...result.data });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request accept");
  }
}
