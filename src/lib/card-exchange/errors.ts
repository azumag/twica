// 公式交換所のエラーコードと HTTP ステータスの対応表。
// 設計の正本: tasks/plans/card-exchange-shop.md §5.1 / §7。
//
// ここはコードとステータスだけを持つ。利用者向けの文言は画面側が code から引く
// (messages/*.json の cardExchange.*)ので、このファイルには書かない。

import { getSqlState } from "@/lib/db/errors";

// ---------------------------------------------------------------------------
// 交換 RPC(execute_card_exchange)が {success:false, error} で返すコード
// ---------------------------------------------------------------------------

/**
 * RPC のコード → HTTP ステータス(設計書 §7)。API の応答の code は RPC のコードのまま
 * 使う(画面は RULE_CHANGED なら最新のルールを読み直す、のように code で分岐する)。
 *
 * 409 は「画面を開いた後で状態が変わった」。400 はアプリ層が先に弾く入力の誤りで、
 * 通常は RPC まで届かない。
 */
export const CARD_EXCHANGE_RPC_ERROR_STATUS = {
  RULE_NOT_FOUND: 409,
  RULE_DISABLED: 409,
  RULE_CHANGED: 409,
  INVALID_QUANTITY: 400,
  LIMIT_EXCEEDED: 400,
  INVALID_SELECTION: 409,
  // 20261210120000 以降の RPC は返さない(入力カードの発行上限の制限を撤廃した)。
  // アプリが migration より先に出た間は旧 RPC が返すので、未知コードの 500 にしないために残す。
  INPUT_UNAVAILABLE: 409,
  NOT_ENOUGH_COPIES: 409,
  OUTPUT_UNAVAILABLE: 409,
  OUTPUT_SOLD_OUT: 409,
} as const;

export type CardExchangeRpcError = keyof typeof CARD_EXCHANGE_RPC_ERROR_STATUS;

/**
 * アプリが知っている RPC コードの集合(TRADE_ACCEPT_RPC_ERRORS と同じ流儀)。
 * ここに無いコードは結果の検証で失敗にし、500 を返す(何も書かれていない)。
 */
export const CARD_EXCHANGE_RPC_ERRORS: ReadonlySet<string> = new Set(
  Object.keys(CARD_EXCHANGE_RPC_ERROR_STATUS),
);

/**
 * RPC の結果の `error` が既知のコードかを判定する。
 * `in` 演算子は "toString" などのプロトタイプ上の名前も真にするので使わない。
 *
 * USER_NOT_FOUND・INVALID_ARGUMENTS・CARD_EXCHANGE_CONSUME_MISMATCH は RPC が RAISE する
 * (戻り値には現れない)ので、この集合に含めない。例外として 500 になる。
 */
export function isCardExchangeRpcError(value: unknown): value is CardExchangeRpcError {
  return typeof value === "string" && CARD_EXCHANGE_RPC_ERRORS.has(value);
}

// ---------------------------------------------------------------------------
// ルール保存 API(PUT /api/streamer/card-exchange-rules)
// ---------------------------------------------------------------------------

/**
 * API 層の事前検証(validation.ts)が返すコード → HTTP ステータス。
 * DB と同じ規則のコードは、DB トリガーのメッセージと同じ名前にしてある。
 *
 * 404 は「指しているものが無い」。他配信者のカードと存在しないカードは区別しない。
 * 循環は、事前検証で見つかれば 400(送った内容の誤り)。事前検証を通った後に同時の保存で
 * できた循環は、下の DB の表で 409 になる。
 */
export const CARD_EXCHANGE_SAVE_ERROR_STATUS = {
  INVALID_REQUEST: 400,
  EXCHANGE_RULE_LIMIT: 400,
  EXCHANGE_RULE_DUPLICATE: 400,
  EXCHANGE_RULE_SELF_LOOP: 400,
  EXCHANGE_RULE_UNKNOWN_RARITY: 400,
  EXCHANGE_RULE_REWARD_OUTPUT: 400,
  EXCHANGE_RULE_IMMUTABLE: 400,
  EXCHANGE_RULE_CYCLE: 400,
  EXCHANGE_RULE_NOT_FOUND: 404,
  EXCHANGE_RULE_FOREIGN_CARD: 404,
} as const;

export type CardExchangeSaveErrorCode = keyof typeof CARD_EXCHANGE_SAVE_ERROR_STATUS;

export type CardExchangeSaveDbError = {
  status: 400 | 404 | 409;
  code:
    | "EXCHANGE_RULE_IMMUTABLE"
    | "EXCHANGE_RULE_FOREIGN_CARD"
    | "EXCHANGE_RULE_LIMIT"
    | "EXCHANGE_RULE_CYCLE"
    | "EXCHANGE_RULE_SAVE_CONFLICT";
};

/**
 * 保存トランザクションが投げる SQLSTATE → 応答(設計書 §5.1 / §7)。
 * API の事前検証と DB の間で状態が変わった場合にだけ届く。
 *
 * 40P01(保存中のカード削除とのデッドロック)は再試行せず、409 で再保存してもらう。
 */
export const CARD_EXCHANGE_SAVE_DB_ERRORS: ReadonlyMap<string, CardExchangeSaveDbError> = new Map<
  string,
  CardExchangeSaveDbError
>([
  ["P0750", { status: 400, code: "EXCHANGE_RULE_IMMUTABLE" }],
  ["P0751", { status: 404, code: "EXCHANGE_RULE_FOREIGN_CARD" }],
  ["P0752", { status: 400, code: "EXCHANGE_RULE_LIMIT" }],
  ["P0753", { status: 409, code: "EXCHANGE_RULE_CYCLE" }],
  ["40P01", { status: 409, code: "EXCHANGE_RULE_SAVE_CONFLICT" }],
]);

/**
 * 保存で捕まえた例外を応答へ変換する。表に無ければ null(呼び出し側が 503 / 500 を決める)。
 *
 * メッセージではなく SQLSTATE で判定する。getSqlState は Drizzle がラップした cause も辿る。
 * P0752 と P0753 は遅延トリガーから出るので、呼び出し側は db.transaction(...) の await
 * 全体を try で囲み、COMMIT の例外もここへ渡すこと。
 */
export function mapCardExchangeSaveDbError(error: unknown): CardExchangeSaveDbError | null {
  const sqlState = getSqlState(error);
  return sqlState === null ? null : (CARD_EXCHANGE_SAVE_DB_ERRORS.get(sqlState) ?? null);
}
