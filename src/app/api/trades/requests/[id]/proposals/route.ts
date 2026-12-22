import { type NextRequest, NextResponse } from "next/server";

import { parseTradeRequestUuid, tradeRequestErrorResponse } from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { createTradeRequestProposal } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** POST /api/trades/requests/[id]/proposals — create proposal: { wantedCardId, requestId }. */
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
    const wantedCardId = parseTradeRequestUuid(parsed.body.wantedCardId);
    const requestId = parseTradeRequestUuid(parsed.body.requestId);
    if (!wantedCardId || !requestId) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const result = await createTradeRequestProposal({
      twitchUserId: auth.session.twitchUserId,
      requestId: id,
      wantedCardId,
      requestIdempotency: requestId,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, proposalId: result.proposalId });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request proposal create");
  }
}
