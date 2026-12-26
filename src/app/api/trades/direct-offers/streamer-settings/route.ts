import { type NextRequest, NextResponse } from "next/server";

import { canUseStreamerFeatures } from "@/lib/session";
import { authorizeTradeWrite, readTradeJsonBody, tradeErrorResponse } from "@/lib/trade-api";
import { directOfferUnexpectedResponse } from "@/lib/trade-direct-offer-api";
import {
  OFFER_CARD_DISPLAYS,
  saveDirectOfferStreamerSettings,
  type OfferCardDisplay,
} from "@/lib/trade-direct-offers";

/**
 * POST /api/trades/direct-offers/streamer-settings — 配信者のオファー設定（送った項目だけを保存）
 * { enabled?, cardDisplay?: "image" | "text" | "number", namesAllowed? }
 *
 * 対象の配信者はセッションから解決する（body では受けない。他人の設定を書く余地が無い）。
 */
export async function POST(request: NextRequest) {
  const auth = await authorizeTradeWrite(request);
  if (!auth.ok) return auth.response;
  if (!canUseStreamerFeatures(auth.session)) return tradeErrorResponse("UNAUTHORIZED", 401);
  try {
    const parsed = await readTradeJsonBody(request);
    if (!parsed.ok) return parsed.response;
    const { enabled, cardDisplay, namesAllowed } = parsed.body;
    if (
      (enabled === undefined && cardDisplay === undefined && namesAllowed === undefined)
      || (enabled !== undefined && typeof enabled !== "boolean")
      || (namesAllowed !== undefined && typeof namesAllowed !== "boolean")
      || (cardDisplay !== undefined && !OFFER_CARD_DISPLAYS.includes(cardDisplay as OfferCardDisplay))
    ) {
      return tradeErrorResponse("INVALID_REQUEST", 400);
    }
    const settings = {
      enabled: enabled as boolean | undefined,
      namesAllowed: namesAllowed as boolean | undefined,
      cardDisplay: cardDisplay as OfferCardDisplay | undefined,
    };
    const saved = await saveDirectOfferStreamerSettings(auth.session.twitchUserId, settings);
    return saved
      ? NextResponse.json({ success: true, settings })
      : tradeErrorResponse("UNAUTHORIZED", 401);
  } catch (error) {
    return directOfferUnexpectedResponse(error, "Trade direct offer streamer settings");
  }
}
