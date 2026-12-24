import { type NextRequest, NextResponse } from "next/server";

import { parseTradeRequestUuid, tradeRequestErrorResponse } from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { acceptTradeRequestProposal } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** POST /api/trades/requests/[id]/proposals/[proposalId]/accept — requester accepts: { requestId }. */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; proposalId: string }> },
) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;

  const { id: rawId, proposalId: rawProposalId } = await params;
  const id = normalizeCanonicalUuid(rawId);
  const proposalId = normalizeCanonicalUuid(rawProposalId);
  if (!id || !proposalId) return tradeErrorResponse("INVALID_REQUEST", 400);

  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const requestId = parseTradeRequestUuid(parsed.body.requestId);
    if (!requestId) return tradeErrorResponse("INVALID_REQUEST", 400);
    const result = await acceptTradeRequestProposal({
      twitchUserId: auth.session.twitchUserId,
      requestId: id,
      proposalId,
      requestIdempotency: requestId,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, ...result.data });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request proposal accept");
  }
}
