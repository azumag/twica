// PUT /api/streamer/card-exchange-rules
//
// 公式交換所の交換ルールを保存する。設計: tasks/plans/card-exchange-shop.md §5.1。
//
// body: { rules: [{ id?, ruleType, inputRarity?, inputCardId?, inputQuantity,
//                   outputCardId, outputQuantity, enabled, mosaicOutput?, mosaicInput? }],
//         deleteRuleIds: string[] }
//   - rules は編集後の行。削除は deleteRuleIds(利用者が削除操作をした行の id)だけに
//     行い、body に無い保存済みルールは残す。全置換だと古いタブの保存で、別のタブが
//     追加したルールまで黙って消えるため(レビュー指摘。Refs #2150)。
//   - 配信者はセッションから解決する(body の streamerId は読まない)。
//   - mosaicOutput / mosaicInput は省略可。それぞれ独立に、既存行は現在値を維持し、
//     新規行は false になる(古いタブの保存で公開設定が戻らないようにするため)。
//   - mosaicInput はカード個別ルール(ruleType='card')だけ true にできる。レアリティ別
//     ルールで true を送ると INVALID_REQUEST で拒否する(DB の CHECK と同じ規則)。
//
// 成功時は id の付いた保存後のルール全件を返す。画面はこれで手元の状態を置き換える
// (置き換えないと、次の保存で新しい行が削除・追加され、ルールの id が変わる)。
//
// 失敗の応答は { error, code?, ruleIndex?, cycle? }。画面は code から文言を引き、
// ruleIndex / cycle(body の rules 内の位置)で該当する行に印を付ける。
//
// メンテナンスモード中の書き込みは src/middleware.ts が一律ブロックする。

import { eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";

import { CARD_EXCHANGE_SAVE_ERROR_STATUS } from "@/lib/card-exchange/errors";
import { saveCardExchangeRules } from "@/lib/card-exchange/streamer-rules";
import { parseCardExchangeRulesBody } from "@/lib/card-exchange/validation";
import { ERROR_MESSAGES } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { getDb } from "@/lib/db/client";
import { isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { streamers as streamersTable } from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from "@/lib/rate-limit";
import { validateContentType } from "@/lib/request-validation";
import { canUseStreamerFeatures, getSession } from "@/lib/session";

const NO_STORE = { "Cache-Control": "private, no-store" };
const respond = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: NO_STORE });

/** 検証エラーの `error` 欄。内容の区別は `code` が持つ。 */
const errorText = (status: number) => (status === 404 ? "Not found" : ERROR_MESSAGES.INVALID_REQUEST);

export async function PUT(request: NextRequest) {
  const contentTypeError = validateContentType(request, "application/json");
  if (contentTypeError) {
    contentTypeError.headers.set("Cache-Control", NO_STORE["Cache-Control"]);
    return contentTypeError;
  }

  const csrf = await validateCSRFToken(request);
  if (!csrf.valid) return respond({ error: ERROR_MESSAGES.FORBIDDEN }, 403);

  const session = await getSession();
  const limit = await checkRateLimit(
    rateLimits.streamerSettings,
    await getRateLimitIdentifier(request, session?.twitchUserId),
  );
  if (!limit.success) return respond({ error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED }, 429);
  if (!session || !canUseStreamerFeatures(session)) {
    return respond({ error: ERROR_MESSAGES.UNAUTHORIZED }, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return respond({ error: ERROR_MESSAGES.INVALID_REQUEST }, 400);
  }
  // body だけで分かる誤り(形・境界値・自己ループ・重複・総数)は DB を読む前に返す。
  const parsed = parseCardExchangeRulesBody(body);
  if (!parsed.ok) {
    const status = CARD_EXCHANGE_SAVE_ERROR_STATUS[parsed.code];
    return respond({ error: errorText(status), code: parsed.code, ruleIndex: parsed.ruleIndex }, status);
  }

  try {
    const [streamer] = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ id: streamersTable.id })
          .from(streamersTable)
          .where(eq(streamersTable.twitch_user_id, session.twitchUserId))
          .limit(1);
      },
      "card-exchange:streamer",
      { idempotent: true },
    );
    if (!streamer) return respond({ error: ERROR_MESSAGES.UNAUTHORIZED }, 401);

    // COMMIT 時の P0752 / P0753 を含む DB の拒否は、saveCardExchangeRules が
    // トランザクション全体の await を囲んで "db-error" に変換する。
    const result = await saveCardExchangeRules({
      streamerId: streamer.id,
      rules: parsed.rules,
      deleteRuleIds: parsed.deleteRuleIds,
    });
    if (result.kind === "ok") return respond({ success: true, rules: result.rules }, 200);
    if (result.kind === "db-error") {
      const { status, code } = result.error;
      return respond({ error: status === 409 ? "Conflict" : errorText(status), code }, status);
    }
    const { failure } = result;
    const status = CARD_EXCHANGE_SAVE_ERROR_STATUS[failure.code];
    return respond(
      {
        error: errorText(status),
        code: failure.code,
        ...(failure.code === "EXCHANGE_RULE_CYCLE"
          ? { cycle: failure.cycle }
          : { ruleIndex: failure.ruleIndex }),
      },
      status,
    );
  } catch (error) {
    // migration 前(テーブルが無い)は保存できない。保存成功を装わず 503 にする。
    // それ以外の失敗も内部情報を返さない。
    if (isPgMissingTableError(error)) {
      return respond({ error: "Card exchange is not available yet", unavailable: true }, 503);
    }
    logger.error("PUT /api/streamer/card-exchange-rules failed", { error });
    return respond({ error: ERROR_MESSAGES.INTERNAL_ERROR }, 500);
  }
}
