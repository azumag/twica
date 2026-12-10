// POST /api/card-exchange/[streamerId]/exchanges
//
// 公式交換所で交換する。設計: tasks/plans/card-exchange-shop.md §5.3 / §7。
//
// body: { ruleId, expected: { ruleType, inputRarity?, inputCardId?, inputQuantity,
//         outputCardId, outputQuantity }, items: [{ cardId, quantity }], requestId }
//   - expected は画面に表示していたルールの内容。現在のルールと違えば RULE_CHANGED で
//     何もしない(知らないレートで交換させない。§3.6)。
//   - requestId は画面が作る UUID。同じ値の再送は前回の結果を返し、二重に交換しない。
//
// メンテナンスモード中の書き込みは src/middleware.ts が一律ブロックする。

import type { NextRequest } from "next/server";

import {
  authorizeCardExchangeWrite,
  cardExchangeErrorResponse,
  cardExchangeFailureResponse,
  cardExchangeJson,
  cardExchangeRejectionResponse,
} from "@/lib/card-exchange/api";
import { executeCardExchange } from "@/lib/card-exchange/exchange";
import { parseCardExchangeRequestBody } from "@/lib/card-exchange/validation";
import { logger } from "@/lib/logger.server";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ streamerId: string }> },
) {
  const auth = await authorizeCardExchangeWrite(request);
  if (!auth.ok) return auth.response;

  const streamerId = normalizeCanonicalUuid((await params).streamerId);
  if (!streamerId) return cardExchangeErrorResponse("INVALID_REQUEST");

  // 壊れた JSON は利用者側の誤り(400)で、500 やエラー記録にしない。
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return cardExchangeErrorResponse("INVALID_REQUEST");
  }
  // 形・N の倍数・1回の上限は、DB へ行く前に弾く。
  const parsed = parseCardExchangeRequestBody(body);
  if (!parsed.ok) {
    return parsed.code === "INVALID_REQUEST"
      ? cardExchangeErrorResponse("INVALID_REQUEST")
      : cardExchangeRejectionResponse(parsed.code);
  }

  try {
    const outcome = await executeCardExchange({
      twitchUserId: auth.session.twitchUserId,
      streamerId,
      request: parsed.request,
    });
    if (outcome.kind === "busy") return cardExchangeErrorResponse("EXCHANGE_BUSY");
    if (outcome.kind === "rejected") {
      return cardExchangeRejectionResponse(outcome.code, outcome.remaining);
    }
    // 所持カードが消える操作なので、誰がいつ何をしたかを残す(詳細は
    // card_exchange_transactions にある)。
    logger.info("Card exchange completed", {
      transactionId: outcome.result.transactionId,
      twitchUserId: auth.session.twitchUserId,
      streamerId,
      ruleId: parsed.request.ruleId,
      sets: outcome.result.sets,
      grantedCount: outcome.result.grantedCount,
      idempotentReplay: outcome.result.idempotentReplay,
    });
    return cardExchangeJson(outcome.result);
  } catch (error) {
    return cardExchangeFailureResponse(error, "Card exchange");
  }
}
