// 公式交換所の数値上限。設計の正本は tasks/plans/card-exchange-shop.md §3.1 / §3.4。
//
// 設定画面・交換画面(クライアントコンポーネント)と API が同じ値を使うため、依存の無い
// モジュールに置く(trade-wanted-restriction-limits.ts と同じ理由)。
//
// どの値も DB 側にも同じ数がある(20261210000000_add_card_exchange_shop.sql の CHECK・
// 遅延トリガー・execute_card_exchange)。ここを変えるときは migration も必要になる。

/** 1配信者あたりのルール総数(レアリティ別 + カード個別の合計。設計書 E3)。 */
export const MAX_CARD_EXCHANGE_RULES = 100;

/** ルールの N(出す枚数)と M(受け取る枚数)の範囲。 */
export const MIN_CARD_EXCHANGE_QUANTITY = 1;
export const MAX_CARD_EXCHANGE_QUANTITY = 100;

/**
 * 1回の交換で出せる枚数 T の上限。user_cards の行単位トリガーと、RPC がロックする
 * 行の数を抑えるため(設計書 §3.4)。N ≤ 100 なので、どのルールでも1セットは必ず収まる。
 */
export const MAX_CARD_EXCHANGE_ITEMS = 200;

/**
 * 1回の交換で受け取る枚数 K×M の上限。受け取りカードの cards 行ロックを持つ時間
 * (= そのカードのガチャ排出が待たされる時間)の上限でもある(設計書 §4.3)。
 * 値は T の上限と同じだが、意味が違うので別の定数にする。
 */
export const MAX_CARD_EXCHANGE_OUTPUTS = 200;
