// GET /api/card-exchange/[streamerId]/history?cursor=
//
// 本人の、その配信者での交換履歴(新しい順に20件ずつ)。
// 設計: tasks/plans/card-exchange-shop.md §5.4。応答の形は CardExchangeHistoryPage。

import type { NextRequest } from "next/server";

import {
  authorizeCardExchangeRead,
  cardExchangeErrorResponse,
  cardExchangeFailureResponse,
  cardExchangeJson,
} from "@/lib/card-exchange/api";
import {
  listCardExchangeHistory,
  parseCardExchangeHistoryCursor,
} from "@/lib/card-exchange/history";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ streamerId: string }> },
) {
  const auth = await authorizeCardExchangeRead(request);
  if (!auth.ok) return auth.response;

  const streamerId = normalizeCanonicalUuid((await params).streamerId);
  if (!streamerId) return cardExchangeErrorResponse("INVALID_REQUEST");

  // cursor なし = 最初のページ。あるのに読めなければ、黙って先頭へ戻さず 400 にする。
  const rawCursor = request.nextUrl.searchParams.get("cursor");
  const cursor = rawCursor === null ? null : parseCardExchangeHistoryCursor(rawCursor);
  if (rawCursor !== null && !cursor) return cardExchangeErrorResponse("INVALID_REQUEST");

  try {
    return cardExchangeJson(
      await listCardExchangeHistory({
        twitchUserId: auth.session.twitchUserId,
        streamerId,
        cursor,
      }),
    );
  } catch (error) {
    return cardExchangeFailureResponse(error, "Card exchange history");
  }
}
