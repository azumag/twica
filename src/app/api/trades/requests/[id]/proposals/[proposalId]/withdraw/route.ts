import { type NextRequest, NextResponse } from "next/server";

import { tradeRequestErrorResponse } from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { withdrawTradeRequestProposal } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** POST /api/trades/requests/[id]/proposals/[proposalId]/withdraw — proposer withdraws. */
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
    const result = await withdrawTradeRequestProposal({
      twitchUserId: auth.session.twitchUserId,
      requestId: id,
      proposalId,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, proposalId: result.proposalId });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request proposal withdraw");
  }
}
