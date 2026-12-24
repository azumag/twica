import { type NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/session";
import {
  parseTradeRequestChoices,
  parseTradeRequestOtherWanted,
  parseTradeRequestUuid,
  tradeRequestErrorResponse,
} from "@/lib/trade-request-api";
import {
  authorizeTradeWrite,
  limitTradeRead,
  parseTradePage,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { createTradeRequest, listTradeRequests } from "@/lib/trade-requests";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** GET /api/trades/requests?streamerId=<uuid>&page=N — login required hub list. */
export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) {
    return tradeErrorResponse("UNAUTHORIZED", 401);
  }
  const limited = await limitTradeRead(request, session.twitchUserId);
  if (limited) return limited;

  const { searchParams } = request.nextUrl;
  const rawStreamerId = searchParams.get("streamerId");
  const streamerId = rawStreamerId === null ? undefined : normalizeCanonicalUuid(rawStreamerId);
  if (rawStreamerId !== null && !streamerId) {
    return tradeErrorResponse("INVALID_REQUEST", 400);
  }
  const page = parseTradePage(searchParams.get("page"));
  if (page === null) {
    return tradeErrorResponse("INVALID_REQUEST", 400);
  }
  try {
    return NextResponse.json(
      await listTradeRequests({
        twitchUserId: session.twitchUserId,
        streamerId: streamerId ?? undefined,
        page,
      }),
    );
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request list");
  }
}

/**
 * POST /api/trades/requests
 * { wantedCardId, otherWantedCardIds?, choices?: Array<{ cardId, quantity }>, requestId }
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;

  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;
    const wantedCardId = parseTradeRequestUuid(body.wantedCardId);
    const requestId = parseTradeRequestUuid(body.requestId);
    const choices = parseTradeRequestChoices(body.choices);
    const otherWantedCardIds = parseTradeRequestOtherWanted(body.otherWantedCardIds);
    if (!wantedCardId || !requestId || choices === null || otherWantedCardIds === null) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const result = await createTradeRequest({
      twitchUserId: auth.session.twitchUserId,
      wantedCardId,
      ...(otherWantedCardIds.length > 0 ? { otherWantedCardIds } : {}),
      choices,
      requestId,
    });
    if (result.kind === "error") return tradeRequestErrorResponse(result.code);
    return NextResponse.json({ success: true, request: result.request });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade request create");
  }
}
