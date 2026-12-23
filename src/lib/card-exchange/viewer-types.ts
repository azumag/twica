// 公式交換所の視聴者向け API の応答の型。
// 設計の正本: tasks/plans/card-exchange-shop.md §5.2〜§5.4。
//
// サーバー(viewer.ts / history.ts / exchange.ts)と画面(クライアントコンポーネント)が
// 同じ型を使う。画面がサーバー専用モジュールを読み込まないように、型だけを分けてある。

import type { CardExchangeRuleTerms } from "./validation";

/**
 * 交換所で表示するカード定義。
 *
 * 未所持カードの公開設定(show_unowned_card_*)に関係なく、受け取りカードと
 * カード個別ルールの入力カードは名前と画像を返す(D6 / E1)。そのぶん、ここに載せる
 * 列は表示に要る分だけに限る(排出率やステータスは返さない)。
 */
export type CardExchangeCardView = {
  id: string;
  name: string;
  rarity: string;
  imageUrl: string | null;
  imagePaddingColor: string | null;
  /**
   * true のとき、このカードは未所持の視聴者向けにモザイク画像 URL(imageUrl)へ
   * 差し替えられている。画面は画像を pixelated で拡大し、alt にモザイク表示である旨を
   * 含める。元画像が無いカードは imageUrl が null のまま mosaic: true になる。
   */
  mosaic?: boolean;
};

/** 受け取りカード。発行上限があれば残りの在庫を持つ(null = 上限なし。D2)。 */
export type CardExchangeOutputCardView = CardExchangeCardView & {
  remainingStock: number | null;
};

type RuleViewBase = {
  id: string;
  inputQuantity: number;
  outputQuantity: number;
  outputCard: CardExchangeOutputCardView;
  /**
   * 保存後の変化で今は成立しないルール(受け取りカードがコンプ報酬になった)なら
   * false。RPC も同じ条件で拒否する。
   * 画面は押せないボタンにして、必ず失敗する操作をさせない。
   */
  available: boolean;
};

export type CardExchangeRuleView = RuleViewBase &
  (
    | { ruleType: "rarity"; inputRarity: string; inputCard: null }
    | { ruleType: "card"; inputRarity: null; inputCard: CardExchangeCardView }
  );

/** 本人の所持数。availableCount は拘束(出品・入札中)されておらず交換に出せる数。 */
export type CardExchangeCopyCounts = {
  cardId: string;
  ownedCount: number;
  availableCount: number;
};

/** レアリティ別ルールで交換に出せる、本人のカード1種類。 */
export type CardExchangeEligibleCard = CardExchangeCardView & CardExchangeCopyCounts;

/** GET /api/card-exchange/[streamerId] */
export type CardExchangeShopView = {
  /** 有効なルールだけ。並びは種類 → 入力 → 作成順。 */
  rules: CardExchangeRuleView[];
  /** キーは有効なレアリティ別ルールの入力レアリティ。 */
  eligibleByRarity: Record<string, CardExchangeEligibleCard[]>;
  /** キーは有効なカード個別ルールの入力カード id。 */
  eligibleByCard: Record<string, CardExchangeCopyCounts>;
  /** キーは受け取りカード id。値はそのカードを入力に使えるカード個別ルールの id。 */
  outputUsage: Record<string, string[]>;
};

/** 交換で出したカード1種類(履歴のスナップショット)。 */
export type CardExchangeConsumedItem = {
  cardId: string;
  name: string;
  rarity: string;
  quantity: number;
};

/** POST /api/card-exchange/[streamerId]/exchanges の成功応答。 */
export type CardExchangeSuccess = {
  success: true;
  transactionId: string;
  sets: number;
  grantedCount: number;
  outputCard: CardExchangeCardView;
  consumedItems: CardExchangeConsumedItem[];
  /** 同じ requestId の再送で、前回の結果を返した。二重には交換していない。 */
  idempotentReplay: boolean;
};

/** POST の body。`expected` は画面に表示していたルールの内容(§3.6)。 */
export type CardExchangeRequestPayload = {
  ruleId: string;
  expected: CardExchangeRuleTerms;
  items: { cardId: string; quantity: number }[];
  requestId: string;
};

/** 交換履歴の1件。すべて交換した時点のスナップショットから組み立てる(§5.4)。 */
export type CardExchangeHistoryEntry = {
  id: string;
  /** ISO 8601(UTC、マイクロ秒)。 */
  createdAt: string;
  sets: number;
  receivedCount: number;
  outputCard: CardExchangeCardView;
  consumedItems: CardExchangeConsumedItem[];
};

/** GET /api/card-exchange/[streamerId]/history */
export type CardExchangeHistoryPage = {
  entries: CardExchangeHistoryEntry[];
  /** 次のページが無ければ null。 */
  nextCursor: string | null;
};
