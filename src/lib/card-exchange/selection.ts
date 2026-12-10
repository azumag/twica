// 公式交換所の視聴者画面で使う、枚数選択の計算(純関数。クライアントから読み込む)。
// 設計の正本: tasks/plans/card-exchange-shop.md §3.4 / §6.2。

import { MAX_CARD_EXCHANGE_ITEMS, MAX_CARD_EXCHANGE_OUTPUTS } from "./constants";

/** 交換に出す候補のカード1種類。 */
export type CardExchangeOwnedCard = {
  cardId: string;
  /** 所有している枚数(拘束中を含む)。 */
  ownedCount: number;
  /** 拘束(出品・入札中)されていない枚数 = 交換に出せる枚数。 */
  availableCount: number;
};

/** 選んだ内容。交換 API の `items` にそのまま使える形で、0 枚のカードは含めない。 */
export type CardExchangeSelectionItem = { cardId: string; quantity: number };

type Rate = { inputQuantity: number; outputQuantity: number };

/**
 * 1回の交換で指定できる最大セット数。出す枚数 K×N と受け取る枚数 K×M の
 * 両方が上限に収まる最大の K(N, M ≤ 100 なので 2 以上になる)。
 */
export function maxCardExchangeSets({ inputQuantity, outputQuantity }: Rate): number {
  return Math.min(
    Math.floor(MAX_CARD_EXCHANGE_ITEMS / inputQuantity),
    Math.floor(MAX_CARD_EXCHANGE_OUTPUTS / outputQuantity),
  );
}

/** カード個別ルールの「最大」ボタン: 手持ちと1回の上限の両方に収まるセット数。 */
export function maxCardRuleSets(availableCount: number, rate: Rate): number {
  return Math.max(
    0,
    Math.min(Math.floor(availableCount / rate.inputQuantity), maxCardExchangeSets(rate)),
  );
}

/**
 * 「被った分をまとめて選ぶ」: 各カードの拘束されていないコピーを1枚ずつ残して選ぶ。
 * 拘束中のコピーが手元に残るカードでも、拘束されていないコピーを1枚残す
 * (拘束中の分は、取引が成立すると無くなるため)。
 */
export function selectDuplicateCopies(
  cards: readonly CardExchangeOwnedCard[],
  rate: Rate,
): CardExchangeSelectionItem[] {
  return fitToSets(
    cards.map((card) => ({ cardId: card.cardId, quantity: Math.max(0, card.availableCount - 1) })),
    rate,
  );
}

/** 「すべて選ぶ」: 拘束されていないコピーをすべて選ぶ(最後の1枚も出せる。D4)。 */
export function selectAllCopies(
  cards: readonly CardExchangeOwnedCard[],
  rate: Rate,
): CardExchangeSelectionItem[] {
  return fitToSets(
    cards.map((card) => ({ cardId: card.cardId, quantity: Math.max(0, card.availableCount) })),
    rate,
  );
}

/**
 * まとめて選んだ結果を、そのまま交換できる合計(N の倍数、かつ1回の上限以内)へ減らす。
 *
 * 超えた分は、選んだ枚数が少ないカードから外す(同数ならカード id の昇順)。
 * 多く持っているカードほど優先して交換に回り、結果は毎回同じになる。
 *
 * 1回の上限(出す 200 / 受け取る 200)への切り詰めは設計書 §6.2 に明記が無いが、
 * 切り詰めないと、手持ちが多い人はボタンを押すたびに送信できない選択になる。
 * 外す順は N の倍数への切り下げと同じにする。
 */
function fitToSets(
  picked: readonly CardExchangeSelectionItem[],
  rate: Rate,
): CardExchangeSelectionItem[] {
  const total = picked.reduce((sum, item) => sum + item.quantity, 0);
  const sets = Math.min(Math.floor(total / rate.inputQuantity), maxCardExchangeSets(rate));
  let excess = total - sets * rate.inputQuantity;

  const removalOrder = [...picked].sort(
    (a, b) => a.quantity - b.quantity || compareIds(a.cardId, b.cardId),
  );
  const remaining = new Map(picked.map((item) => [item.cardId, item.quantity]));
  for (const item of removalOrder) {
    if (excess === 0) break;
    const removed = Math.min(item.quantity, excess);
    remaining.set(item.cardId, item.quantity - removed);
    excess -= removed;
  }

  // 呼び出し側が渡した順(画面の並び順)を保つ。
  return picked
    .map((item) => ({ cardId: item.cardId, quantity: remaining.get(item.cardId) ?? 0 }))
    .filter((item) => item.quantity > 0);
}

// localeCompare は実行環境のロケールで順序が変わりうるので、コード順で比べる。
function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * 確認ダイアログで警告するカードを分ける(設計書 §6.2)。今回の交換に出すカードだけが対象。
 *
 * - vanishing: 手元から無くなるカード(所有数 − 選択数 = 0)
 * - lockedOnly: 出品・入札中の分だけが残るカード(所有数は残るが、拘束されていない
 *   コピーが無くなる。取引が成立すると手元から無くなる)
 *
 * 1枚のカードが両方に入ることは無い。順序は cards の順。
 */
export function findDepletedCards<Card extends CardExchangeOwnedCard>(
  cards: readonly Card[],
  items: readonly CardExchangeSelectionItem[],
): { vanishing: Card[]; lockedOnly: Card[] } {
  const selected = new Map(items.map((item) => [item.cardId, item.quantity]));
  const vanishing: Card[] = [];
  const lockedOnly: Card[] = [];
  for (const card of cards) {
    const quantity = selected.get(card.cardId) ?? 0;
    if (quantity <= 0) continue;
    if (card.ownedCount - quantity <= 0) vanishing.push(card);
    else if (card.availableCount - quantity <= 0) lockedOnly.push(card);
  }
  return { vanishing, lockedOnly };
}
