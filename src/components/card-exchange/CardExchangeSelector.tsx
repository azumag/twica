"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";

import {
  MAX_CARD_EXCHANGE_ITEMS,
  MAX_CARD_EXCHANGE_OUTPUTS,
} from "@/lib/card-exchange/constants";
import {
  maxCardExchangeSets,
  maxCardRuleSets,
  selectAllCopies,
  selectDuplicateCopies,
  type CardExchangeSelectionItem,
} from "@/lib/card-exchange/selection";
import type {
  CardExchangeCopyCounts,
  CardExchangeEligibleCard,
  CardExchangeRuleView,
} from "@/lib/card-exchange/viewer-types";

import CardExchangeCardTile from "./CardExchangeCardTile";

/**
 * 交換内容の選択(設計書 §6.2)。
 *   - レアリティ別: カードごとに 0〜「拘束されていない数」の枚数を選ぶ(最後の1枚も
 *     選べる。D4)。まとめて選ぶ計算は selection.ts の純関数を使う。
 *   - カード個別: セット数を選ぶ。
 *
 * 選択の状態はこのコンポーネントが持つ。交換所を読み直したら、親が key を変えて
 * 作り直す(古い手持ちを前提にした選択を残さないため)。
 */

/** 確認ダイアログに渡す、選んだ内容。cards は警告の判定と表示に使う。 */
export type CardExchangePick = {
  items: CardExchangeSelectionItem[];
  cards: (CardExchangeCopyCounts & { name: string })[];
  sets: number;
};

type SelectorProps = {
  /** 読み直し中や送信中は交換を始められない。 */
  disabled: boolean;
  onConfirm: (pick: CardExchangePick) => void;
};

const stepButtonClass =
  "h-9 w-9 shrink-0 rounded-lg bg-gray-700 text-lg font-semibold text-white hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-40";
const helperButtonClass =
  "rounded-lg border border-gray-600 px-3 py-2 text-sm text-gray-200 hover:bg-gray-700";
const exchangeButtonClass =
  "w-full rounded-lg bg-purple-600 px-4 py-2 font-semibold text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50 sm:w-auto";

export function CardExchangeRaritySelector({
  rule,
  cards,
  disabled,
  onConfirm,
}: SelectorProps & {
  rule: Extract<CardExchangeRuleView, { ruleType: "rarity" }>;
  cards: CardExchangeEligibleCard[];
}) {
  const t = useTranslations("cardExchange.shop");
  const [picked, setPicked] = useState<ReadonlyMap<string, number>>(new Map());

  const total = [...picked.values()].reduce((sum, quantity) => sum + quantity, 0);
  const sets = Math.floor(total / rule.inputQuantity);
  const remainder = total % rule.inputQuantity;
  // 1回の上限(出す 200 / 受け取る 200)を超える選択は作らせない。
  const maxTotal = maxCardExchangeSets(rule) * rule.inputQuantity;
  const stock = rule.outputCard.remainingStock;
  const stockShort = stock !== null && sets * rule.outputQuantity > stock;
  const canExchange = !disabled && total > 0 && remainder === 0 && !stockShort;

  const setQuantity = (cardId: string, quantity: number) =>
    setPicked((current) => new Map(current).set(cardId, quantity));
  const fill = (items: CardExchangeSelectionItem[]) =>
    setPicked(new Map(items.map((item) => [item.cardId, item.quantity])));

  if (cards.length === 0) {
    return <p className="text-sm text-gray-400">{t("noEligible")}</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={helperButtonClass} onClick={() => fill(selectDuplicateCopies(cards, rule))}>
          {t("selectDuplicates")}
        </button>
        <button type="button" className={helperButtonClass} onClick={() => fill(selectAllCopies(cards, rule))}>
          {t("selectAll")}
        </button>
        <button type="button" className={helperButtonClass} onClick={() => setPicked(new Map())}>
          {t("clear")}
        </button>
      </div>

      <ul className="space-y-2">
        {cards.map((card) => {
          const quantity = picked.get(card.cardId) ?? 0;
          return (
            <li
              key={card.cardId}
              data-testid="card-exchange-eligible-card"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-900 p-2"
            >
              <CardExchangeCardTile card={card}>
                <p className="mt-1 text-xs text-gray-400">
                  {t("cardCounts", { owned: card.ownedCount, available: card.availableCount })}
                </p>
              </CardExchangeCardTile>
              <div className="ml-auto flex items-center gap-2">
                <button
                  type="button"
                  className={stepButtonClass}
                  aria-label={t("decrease", { name: card.name })}
                  disabled={quantity === 0}
                  onClick={() => setQuantity(card.cardId, quantity - 1)}
                >
                  −
                </button>
                <output
                  className="w-8 text-center text-white"
                  aria-label={t("selectedCount", { name: card.name })}
                >
                  {quantity}
                </output>
                <button
                  type="button"
                  className={stepButtonClass}
                  aria-label={t("increase", { name: card.name })}
                  disabled={quantity >= card.availableCount || total >= maxTotal}
                  onClick={() => setQuantity(card.cardId, quantity + 1)}
                >
                  +
                </button>
              </div>
            </li>
          );
        })}
      </ul>

      <p className="break-words text-sm text-gray-200" aria-live="polite">
        {t("summary", {
          total,
          sets,
          name: rule.outputCard.name,
          received: sets * rule.outputQuantity,
        })}
      </p>
      {remainder !== 0 && (
        <p className="text-sm text-yellow-300">
          {t("needMore", { count: rule.inputQuantity - remainder })}
        </p>
      )}
      {total >= maxTotal && (
        <p className="text-sm text-gray-400">
          {t("limit", { items: MAX_CARD_EXCHANGE_ITEMS, outputs: MAX_CARD_EXCHANGE_OUTPUTS })}
        </p>
      )}
      {stockShort && <p className="text-sm text-yellow-300">{t("stockShort", { count: stock })}</p>}
      <button
        type="button"
        className={exchangeButtonClass}
        disabled={!canExchange}
        onClick={() => {
          // 画面の並び順で組み立てる。同じ選択なら同じ items になり、再送の判定が安定する。
          const chosen = cards.filter((card) => (picked.get(card.cardId) ?? 0) > 0);
          onConfirm({
            items: chosen.map((card) => ({ cardId: card.cardId, quantity: picked.get(card.cardId)! })),
            cards: chosen,
            sets,
          });
        }}
      >
        {t("exchange")}
      </button>
    </div>
  );
}

export function CardExchangeCardSelector({
  rule,
  counts,
  disabled,
  onConfirm,
}: SelectorProps & {
  rule: Extract<CardExchangeRuleView, { ruleType: "card" }>;
  counts: CardExchangeCopyCounts;
}) {
  const t = useTranslations("cardExchange.shop");
  const [sets, setSets] = useState(0);

  const stock = rule.outputCard.remainingStock;
  const affordableSets = maxCardRuleSets(counts.availableCount, rule);
  // 在庫を超えるセット数は必ず失敗するので、上限に含める。
  const maxSets = stock === null
    ? affordableSets
    : Math.min(affordableSets, Math.floor(stock / rule.outputQuantity));
  const given = sets * rule.inputQuantity;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm text-gray-300">{t("sets")}</span>
        <button
          type="button"
          className={stepButtonClass}
          aria-label={t("decreaseSets")}
          disabled={sets === 0}
          onClick={() => setSets(sets - 1)}
        >
          −
        </button>
        <output className="w-10 text-center text-white" aria-label={t("sets")}>
          {sets}
        </output>
        <button
          type="button"
          className={stepButtonClass}
          aria-label={t("increaseSets")}
          disabled={sets >= maxSets}
          onClick={() => setSets(sets + 1)}
        >
          +
        </button>
        <button type="button" className={helperButtonClass} disabled={maxSets === 0} onClick={() => setSets(maxSets)}>
          {t("max")}
        </button>
      </div>
      <p className="break-words text-sm text-gray-200" aria-live="polite">
        {t("cardSummary", {
          input: rule.inputCard.name,
          inputCount: given,
          output: rule.outputCard.name,
          outputCount: sets * rule.outputQuantity,
        })}
      </p>
      {stock !== null && affordableSets > maxSets && (
        <p className="text-sm text-yellow-300">{t("stockShort", { count: stock })}</p>
      )}
      <button
        type="button"
        className={exchangeButtonClass}
        disabled={disabled || sets === 0}
        onClick={() =>
          onConfirm({
            items: [{ cardId: rule.inputCard.id, quantity: given }],
            cards: [{ ...counts, name: rule.inputCard.name }],
            sets,
          })
        }
      >
        {t("exchange")}
      </button>
    </div>
  );
}
