// 公式交換所の視聴者向け API(/api/card-exchange/**)に共通の HTTP の約束。
// 設計の正本: tasks/plans/card-exchange-shop.md §5.2〜§5.5 / §7。
//
// - すべての応答(エラーを含む)に Cache-Control: private, no-store を付ける。
//   本人の所持状況と履歴を返すため。
// - エラーは { error, code } の形。画面は code から文言を引く(error は開発者向け)。
// - 認証は読み取りも含めて必須。

import { type NextRequest, NextResponse } from "next/server";

import { ERROR_MESSAGES } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { isPgMissingTableError } from "@/lib/db/errors";
import { recordApiError } from "@/lib/error-handler";
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from "@/lib/rate-limit";
import { validateContentType } from "@/lib/request-validation";
import { getSession, type Session } from "@/lib/session";

import { CARD_EXCHANGE_RPC_ERROR_STATUS, type CardExchangeRpcError } from "./errors";

/**
 * RPC のコード(errors.ts)以外の、API 層のコード。
 * RPC のコード表には混ぜない(混ぜると、RPC が返した知らない値を受け付けてしまう)。
 */
const REQUEST_ERRORS = {
  UNAUTHORIZED: { status: 401, message: ERROR_MESSAGES.UNAUTHORIZED },
  CSRF_TOKEN_INVALID: { status: 403, message: ERROR_MESSAGES.FORBIDDEN },
  RATE_LIMIT_EXCEEDED: { status: 429, message: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED },
  INVALID_REQUEST: { status: 400, message: ERROR_MESSAGES.INVALID_REQUEST },
  /** 再試行してもデッドロックになった。何も書かれていないので、そのまま再送できる。 */
  EXCHANGE_BUSY: { status: 503, message: "Card exchange is busy" },
  /** migration 前でテーブルが無い(デプロイ窓。§9)。 */
  EXCHANGE_UNAVAILABLE: { status: 503, message: "Card exchange is not available yet" },
  INTERNAL_ERROR: { status: 500, message: ERROR_MESSAGES.INTERNAL_ERROR },
} as const;

export type CardExchangeRequestErrorCode = keyof typeof REQUEST_ERRORS;

const NO_STORE = "private, no-store";

export function cardExchangeJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "Cache-Control": NO_STORE } });
}

export function cardExchangeErrorResponse(code: CardExchangeRequestErrorCode): NextResponse {
  const { status, message } = REQUEST_ERRORS[code];
  return cardExchangeJson({ error: message, code }, status);
}

/**
 * 業務上の拒否(RPC のコード、またはアプリ層が先に弾いた同じコード)。
 * ステータスは §7 の表どおり。remaining は OUTPUT_SOLD_OUT の残り在庫。
 */
export function cardExchangeRejectionResponse(
  code: CardExchangeRpcError,
  remaining?: number,
): NextResponse {
  const status = CARD_EXCHANGE_RPC_ERROR_STATUS[code];
  return cardExchangeJson(
    {
      error: status === 409 ? "Conflict" : ERROR_MESSAGES.INVALID_REQUEST,
      code,
      ...(remaining === undefined ? {} : { remaining }),
    },
    status,
  );
}

/** 想定外の例外を応答にする。内部の情報は返さない。 */
export async function cardExchangeFailureResponse(
  error: unknown,
  context: string,
): Promise<NextResponse> {
  // テーブルが無いのはデプロイ窓の想定内の状態なので、エラーとして記録しない。
  if (isPgMissingTableError(error)) return cardExchangeErrorResponse("EXCHANGE_UNAVAILABLE");
  await recordApiError(error, context);
  return cardExchangeErrorResponse("INTERNAL_ERROR");
}

type Authorized = { ok: true; session: Session } | { ok: false; response: NextResponse };

const reject = (code: CardExchangeRequestErrorCode): Authorized => ({
  ok: false,
  response: cardExchangeErrorResponse(code),
});

/**
 * 読み取りの前処理: ログイン → レート制限。
 * rateLimit は既定の cardExchangeRead。モザイク画像のように1画面で複数回呼ばれる
 * 読み取りは、呼び出し側が専用のバケット(rateLimits.cardExchangeMosaicRead)を渡す。
 */
export async function authorizeCardExchangeRead(
  request: NextRequest,
  rateLimit: Parameters<typeof checkRateLimit>[0] = rateLimits.cardExchangeRead,
): Promise<Authorized> {
  const session = await getSession();
  if (!session) return reject("UNAUTHORIZED");
  const rate = await checkRateLimit(
    rateLimit,
    await getRateLimitIdentifier(request, session.twitchUserId),
  );
  return rate.success ? { ok: true, session } : reject("RATE_LIMIT_EXCEEDED");
}

/** 書き込みの前処理。順序はトレードの書き込みと同じ(Content-Type → CSRF → ログイン → レート制限)。 */
export async function authorizeCardExchangeWrite(request: NextRequest): Promise<Authorized> {
  const contentTypeError = validateContentType(request, "application/json");
  if (contentTypeError) {
    contentTypeError.headers.set("Cache-Control", NO_STORE);
    return { ok: false, response: contentTypeError };
  }
  const csrf = await validateCSRFToken(request);
  if (!csrf.valid) return reject("CSRF_TOKEN_INVALID");
  const session = await getSession();
  if (!session) return reject("UNAUTHORIZED");
  const rate = await checkRateLimit(
    rateLimits.cardExchangeWrite,
    await getRateLimitIdentifier(request, session.twitchUserId),
  );
  return rate.success ? { ok: true, session } : reject("RATE_LIMIT_EXCEEDED");
}
