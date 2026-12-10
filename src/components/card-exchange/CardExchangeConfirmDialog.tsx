"use client";

import { useId, useRef } from "react";
import { useTranslations } from "next-intl";

import TradeDialog from "@/components/TradeDialog";
import { findDepletedCards } from "@/lib/card-exchange/selection";
import type { CardExchangeRuleView } from "@/lib/card-exchange/viewer-types";

import CardExchangeCardTile from "./CardExchangeCardTile";
import type { CardExchangePick } from "./CardExchangeSelector";

/**
 * 交換の確認(設計書 §6.2)。交換は取り消せず、出したコピーは削除されるので、
 * 何を失うかを先頭に出す:
 *   1. 手元から無くなるカード(所有数 − 選択数 = 0)
 *   2. 出品・入札中の分だけが残るカード(取引が成立すると無くなる)
 *
 * フォーカスの初期位置はキャンセル。開いた直後の Enter で交換されないようにする
 * (ダイアログの土台はトレードの確認と同じ TradeDialog)。
 */
export default function CardExchangeConfirmDialog({
  rule,
  pick,
  submitting,
  error,
  disabled,
  onCancel,
  onSubmit,
}: {
  rule: CardExchangeRuleView;
  pick: CardExchangePick;
  submitting: boolean;
  /** 直前の送信の失敗。同じ内容をそのまま再送できる。 */
  error: string | null;
  /** メンテナンス中などで送信できない。 */
  disabled: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const t = useTranslations("cardExchange.confirm");
  const labelId = useId();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const { vanishing, lockedOnly } = findDepletedCards(pick.cards, pick.items);
  const quantityOf = new Map(pick.items.map((item) => [item.cardId, item.quantity]));
  // 送信中は閉じさせない(結果を受け取る前に画面から消えないように)。
  const close = () => {
    if (!submitting) onCancel();
  };

  return (
    <TradeDialog labelId={labelId} onClose={close} initialFocusRef={cancelRef}>
      <h2 id={labelId} className="text-lg font-semibold">
        {t("title")}
      </h2>

      {vanishing.length > 0 && (
        <section className="mt-4 rounded-lg border border-red-500 bg-red-950/50 p-3" data-testid="card-exchange-vanishing">
          <h3 className="font-semibold text-red-300">{t("vanishingHeading")}</h3>
          <ul className="mt-1 list-disc break-words pl-5 text-sm text-red-100">
            {vanishing.map((card) => (
              <li key={card.cardId}>{card.name}</li>
            ))}
          </ul>
          <p className="mt-1 text-sm text-red-200">{t("vanishingNote")}</p>
        </section>
      )}
      {lockedOnly.length > 0 && (
        <section className="mt-3 rounded-lg border border-yellow-500 bg-yellow-950/40 p-3" data-testid="card-exchange-locked-only">
          <h3 className="font-semibold text-yellow-300">{t("lockedOnlyHeading")}</h3>
          <ul className="mt-1 list-disc break-words pl-5 text-sm text-yellow-100">
            {lockedOnly.map((card) => (
              <li key={card.cardId}>{card.name}</li>
            ))}
          </ul>
          <p className="mt-1 text-sm text-yellow-200">{t("lockedOnlyNote")}</p>
        </section>
      )}

      <h3 className="mt-4 text-sm font-semibold text-gray-300">{t("giveHeading")}</h3>
      <ul className="mt-1 space-y-1 break-words text-sm" data-testid="card-exchange-give-list">
        {pick.cards.map((card) => (
          <li key={card.cardId}>
            {t("item", { name: card.name, count: quantityOf.get(card.cardId) ?? 0 })}
          </li>
        ))}
      </ul>
      <h3 className="mt-4 text-sm font-semibold text-gray-300">{t("receiveHeading")}</h3>
      <div className="mt-1">
        <CardExchangeCardTile card={rule.outputCard} quantity={pick.sets * rule.outputQuantity} />
      </div>

      <p className="mt-4 text-sm font-semibold text-red-300">{t("irreversible")}</p>
      {error && (
        <p role="alert" className="mt-2 break-words text-sm text-red-300">
          {error}
        </p>
      )}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button
          ref={cancelRef}
          type="button"
          className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-gray-200 hover:bg-gray-700 disabled:opacity-50"
          disabled={submitting}
          onClick={onCancel}
        >
          {t("cancel")}
        </button>
        <button
          type="button"
          className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
          disabled={submitting || disabled}
          onClick={onSubmit}
        >
          {submitting ? t("submitting") : t("submit")}
        </button>
      </div>
    </TradeDialog>
  );
}
