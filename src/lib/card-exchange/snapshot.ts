// execute_card_exchange が作る JSON(RPC の戻り値と、履歴の rule_snapshot /
// consumed_items)を読む純関数。
// 形の正本は 20261210000000_add_card_exchange_shop.sql の手順 9・12。
//
// jsonb は型が付かないので、画面へ渡す前にここで形を確かめる。想定外の形は null を
// 返し、呼び出し側が失敗にする(壊れた値を成功として返さない)。

import type { CardExchangeCardView, CardExchangeConsumedItem } from "./viewer-types";

export function asJsonRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

const nullableString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

/** `{id, name, rarity, image_url, image_padding_color}` を画面の形にする。 */
export function parseSnapshotCard(value: unknown): CardExchangeCardView | null {
  const card = asJsonRecord(value);
  if (
    !card
    || typeof card.id !== "string"
    || typeof card.name !== "string"
    || typeof card.rarity !== "string"
  ) {
    return null;
  }
  return {
    id: card.id,
    name: card.name,
    rarity: card.rarity,
    imageUrl: nullableString(card.image_url),
    imagePaddingColor: nullableString(card.image_padding_color),
  };
}

/** `[{cardId, name, rarity, quantity}]` を読む。 */
export function parseConsumedItems(value: unknown): CardExchangeConsumedItem[] | null {
  if (!Array.isArray(value)) return null;
  const items: CardExchangeConsumedItem[] = [];
  for (const raw of value) {
    const item = asJsonRecord(raw);
    if (
      !item
      || typeof item.cardId !== "string"
      || typeof item.name !== "string"
      || typeof item.rarity !== "string"
      || typeof item.quantity !== "number"
    ) {
      return null;
    }
    items.push({
      cardId: item.cardId,
      name: item.name,
      rarity: item.rarity,
      quantity: item.quantity,
    });
  }
  return items;
}
