// GET /api/card-exchange/[streamerId]
//
// 配信者の交換所: 有効なルールと、本人が交換に出せるカード。
// 設計: tasks/plans/card-exchange-shop.md §5.2。応答の形は CardExchangeShopView。
//
// 入口ボタンを隠している間(CARD_EXCHANGE_UI_VISIBLE=false)も API は動く(§6.3)。

import type { NextRequest } from "next/server";

import {
  authorizeCardExchangeRead,
  cardExchangeErrorResponse,
  cardExchangeFailureResponse,
  cardExchangeJson,
} from "@/lib/card-exchange/api";
import { getCardExchangeShop } from "@/lib/card-exchange/viewer";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ streamerId: string }> },
) {
  const auth = await authorizeCardExchangeRead(request);
  if (!auth.ok) return auth.response;

  const streamerId = normalizeCanonicalUuid((await params).streamerId);
  if (!streamerId) return cardExchangeErrorResponse("INVALID_REQUEST");

  try {
    return cardExchangeJson(await getCardExchangeShop(streamerId, auth.session.twitchUserId));
  } catch (error) {
    return cardExchangeFailureResponse(error, "Card exchange shop");
  }
}
