import { type NextRequest, NextResponse } from "next/server";

import { getSession } from "@/lib/session";
import {
  createTradeOffer,
  TRADE_MAX_WANTED_QUANTITY,
  type TradeCreateErrorCode,
  type TradeScope,
} from "@/lib/trade";
import { listTradeBoardListings } from "@/lib/trade-listings";
import {
  authorizeTradeWrite,
  limitTradeRead,
  parseTradeOfferedSelection,
  parseTradePage,
  readTradeJsonBody,
  tradeErrorResponse,
  tradeInternalErrorResponse,
} from "@/lib/trade-api";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

/** HTTP status per create-path service code (existing codes unchanged since #723). */
function createErrorStatus(code: TradeCreateErrorCode): number {
  switch (code) {
    case "TRADE_DISABLED":
      return 403;
    case "TRADE_CARD_ALREADY_LISTED":
    case "TRADE_OFFER_LIMIT":
    // The offerer's own copy exists but its card was retired: a state
    // conflict, not a malformed request.
    case "TRADE_OFFERED_CARD_INACTIVE":
    // #1790: the wanted card exists and is visible, but its streamer does not
    // allow requesting it (usually a form opened before the setting changed).
    case "TRADE_WANTED_CARD_NOT_WANTABLE":
    // The offered card's streamer restricted its exchange targets (whitelist)
    // and the wanted card is not in it (a form opened before the rule changed).
    case "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED":
    // Fewer free copies than the quantity to list (they were locked since the
    // form was opened).
    case "TRADE_NOT_ENOUGH_CARDS":
      return 409;
    case "TRADE_BUSY":
      return 503;
    default:
      return 400;
  }
}

export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    const limited = await limitTradeRead(request, session?.twitchUserId);
    if (limited) return limited;

    const { searchParams } = request.nextUrl;
    // #2061: client-supplied UUIDs are normalized to the lowercase form the
    // DB returns, because upstream services compare them as JS strings.
    const streamerId = normalizeCanonicalUuid(searchParams.get("streamerId") ?? "");
    if (!streamerId) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }

    const rawScope = searchParams.get("scope") ?? "in_channel";
    if (rawScope !== "in_channel" && rawScope !== "cross_channel") {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const scope = rawScope as TradeScope;

    const rawWantedCardId = searchParams.get("wantedCardId");
    const wantedCardId =
      rawWantedCardId === null ? undefined : normalizeCanonicalUuid(rawWantedCardId);
    if (wantedCardId === null) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const rawOfferedCardId = searchParams.get("offeredCardId");
    const offeredCardId =
      rawOfferedCardId === null ? undefined : normalizeCanonicalUuid(rawOfferedCardId);
    if (offeredCardId === null) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }

    const page = parseTradePage(searchParams.get("page"));
    if (page === null) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }

    return NextResponse.json(
      await listTradeBoardListings({
        streamerId,
        scope,
        wantedCardId,
        offeredCardId,
        page,
        twitchUserId: session?.twitchUserId,
      }),
    );
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade offers list");
  }
}

/**
 * POST /api/trades
 *   { offeredCardId, offeredQuantity?: 1..200, wantedCardId, wantedQuantity?: 1..10, requestId }
 * The legacy `offeredUserCardId` (one copy) is still accepted instead of
 * offeredCardId for browser bundles that predate multi-copy listing.
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;

  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;
    // #2061: normalize every client-supplied UUID before the service compares
    // it with the lowercase ids read back from the DB (same-card check, etc.).
    const offered = parseTradeOfferedSelection(body);
    const wantedCardId = normalizeCanonicalUuid(
      typeof body.wantedCardId === "string" ? body.wantedCardId : "",
    );
    const requestId = normalizeCanonicalUuid(
      typeof body.requestId === "string" ? body.requestId : "",
    );
    // #1789: optional for compatibility with clients that predate the field
    // (an open tab with the previous bundle keeps creating 1-copy offers).
    // Only an integer in 1..TRADE_MAX_WANTED_QUANTITY is accepted; the DB
    // CHECK repeats the range as the last line of defence.
    const wantedQuantity = body.wantedQuantity === undefined ? 1 : body.wantedQuantity;

    if (
      !offered
      || !wantedCardId
      || !requestId
      || typeof wantedQuantity !== "number"
      || !Number.isInteger(wantedQuantity)
      || wantedQuantity < 1
      || wantedQuantity > TRADE_MAX_WANTED_QUANTITY
    ) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }

    const result = await createTradeOffer({
      twitchUserId: auth.session.twitchUserId,
      offered,
      wantedCardId,
      wantedQuantity,
      requestId,
    });
    if (result.kind === "error") {
      return tradeErrorResponse(result.code, createErrorStatus(result.code));
    }

    return NextResponse.json({
      tradeOffer: {
        id: result.offer.id,
        offeredUserCardId: result.offer.offered_user_card_id,
        offeredCardId: result.offer.offered_card_id,
        offeredStreamerId: result.offer.offered_streamer_id,
        wantedCardId: result.offer.wanted_card_id,
        wantedStreamerId: result.offer.wanted_streamer_id,
        offeredQuantity: result.offer.offered_quantity,
        wantedQuantity: result.offer.wanted_quantity,
        // #2070 フォローアップ: snapshot は生の JSONB を返さず、createTradeOffer が
        // maskTradeCards でマスクし collectionNumber を付けた DTO を返す。
        // 冪等リプレイ経路（idempotentReplay=true）も同じ値を通るため、
        // ここで offer.*_snapshot を読み直してはならない。
        offeredCard: result.offeredCard,
        wantedCard: result.wantedCard,
        isCrossChannel: Boolean(result.offer.is_cross_channel),
        status: result.offer.status,
        createdAt: result.offer.created_at,
      },
      idempotentReplay: result.idempotentReplay,
    });
  } catch (error) {
    return tradeInternalErrorResponse(error, "Trade offer creation");
  }
}
