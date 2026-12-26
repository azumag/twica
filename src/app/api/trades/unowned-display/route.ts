import { type NextRequest, NextResponse } from "next/server";

import { handleApiError } from "@/lib/error-handler";
import { canUseStreamerFeatures } from "@/lib/session";
import { authorizeTradeWrite, readTradeJsonBody, tradeErrorResponse } from "@/lib/trade-api";
import { saveTradeUnownedDisplay } from "@/lib/trade-unowned-display";
import { parseUnownedDisplay } from "@/lib/unowned-display";

/**
 * POST /api/trades/unowned-display — トレードでの未所持カードの見せ方
 * { display: "hidden" | "number" | "text" | "image_only" | "image" }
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
    const display = parseUnownedDisplay(parsed.body.display);
    if (!display) return tradeErrorResponse("INVALID_REQUEST", 400);
    return (await saveTradeUnownedDisplay(auth.session.twitchUserId, display))
      ? NextResponse.json({ success: true })
      : tradeErrorResponse("UNAUTHORIZED", 401);
  } catch (error) {
    return handleApiError(error, "Trade unowned display settings");
  }
}
