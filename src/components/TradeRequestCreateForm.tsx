"use client";

import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import type { TradeableOwnedCopy, WantableCard } from "@/lib/trade";
import {
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_CHOICE_QUANTITY,
} from "@/lib/trade-request-limits";
import { postTradeJson, tradeErrorMessageKey } from "@/lib/trade-client";
import { useTradeCardLabel } from "@/lib/trade-card-label";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";
import TradeCardSummary from "./TradeCardSummary";

const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50";
const SELECT_CLASS =
  "w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

interface TradeRequestCreateFormProps {
  mode: "choice" | "open";
  wantedStreamerName: string;
  candidateStreamerName?: string;
  /** 欲しいカード A の候補（listWantableCards の可視性・項目マスク済み）。 */
  wantableCards: WantableCard[];
  /** choice: 候補に出せる所持コピー（listTradeableOwnedCopies）。 */
  ownedCopies: TradeableOwnedCopy[];
  /**
   * choice: 候補配信者の交換対象リストで選べる wanted card id。
   * undefined は制限なし、空配列は選べるカードなし。
   */
  allowedWantedCardIds?: string[];
}

type CandidateGroup = {
  cardId: string;
  name: string;
  rarity: string;
  imageUrl: string | null;
  ownedCount: number;
  freeCount: number;
};

/**
 * トレード募集（choice / open）の作成フォーム。
 *
 * choice: 渡せる候補カード（1〜5種類、各1〜200枚）と欲しいカード A（1枚）を選ぶ。
 * open: 欲しいカード A（1枚）だけを選ぶ。
 * 作成は POST /api/trades/requests。成功後はハブの募集タブへ遷移する。
 */
export default function TradeRequestCreateForm({
  mode,
  wantedStreamerName,
  candidateStreamerName,
  wantableCards,
  ownedCopies,
  allowedWantedCardIds,
}: TradeRequestCreateFormProps) {
  const t = useTranslations("trade");
  const tMaintenance = useTranslations("maintenance");
  const router = useRouter();
  const cardLabel = useTradeCardLabel();
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const writeBlocked = maintenanceMode !== "off";

  const selectableWanted = useMemo(() => {
    if (allowedWantedCardIds === undefined) return wantableCards;
    const allowed = new Set(allowedWantedCardIds);
    return wantableCards.filter((card) => allowed.has(card.cardId));
  }, [wantableCards, allowedWantedCardIds]);

  const candidateGroups = useMemo<CandidateGroup[]>(() => {
    const map = new Map<string, CandidateGroup>();
    for (const copy of ownedCopies) {
      const existing = map.get(copy.cardId);
      if (existing) {
        existing.ownedCount += 1;
        if (!copy.isListed) existing.freeCount += 1;
        continue;
      }
      map.set(copy.cardId, {
        cardId: copy.cardId,
        name: copy.name,
        rarity: copy.rarity,
        imageUrl: copy.imageUrl,
        ownedCount: 1,
        freeCount: copy.isListed ? 0 : 1,
      });
    }
    return [...map.values()];
  }, [ownedCopies]);

  const [wantedCardId, setWantedCardId] = useState("");
  const [selectedChoices, setSelectedChoices] = useState<
    Array<{ cardId: string; quantity: number }>
  >([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const requestRef = useRef<{ key: string; id: string } | null>(null);

  const wantedSelected = selectableWanted.some((card) => card.cardId === wantedCardId);
  const selectedCandidates = selectedChoices
    .filter(
      (choice) =>
        choice.cardId !== wantedCardId
        && candidateGroups.some((group) => group.cardId === choice.cardId && group.freeCount > 0),
    )
    .map((choice) => {
      const group = candidateGroups.find((item) => item.cardId === choice.cardId)!;
      const max = Math.min(group.freeCount, TRADE_REQUEST_MAX_CHOICE_QUANTITY);
      return { ...choice, quantity: Math.min(Math.max(1, choice.quantity), max) };
    });
  const canSubmit =
    wantedSelected
    && (
      mode === "open"
      || (selectedCandidates.length >= 1 && selectedCandidates.length <= TRADE_REQUEST_MAX_CHOICES)
    );

  const toggleCandidate = (cardId: string) => {
    setErrorText(null);
    setSelectedChoices((current) => {
      if (current.some((choice) => choice.cardId === cardId)) {
        return current.filter((choice) => choice.cardId !== cardId);
      }
      if (current.length >= TRADE_REQUEST_MAX_CHOICES) return current;
      return [...current, { cardId, quantity: 1 }];
    });
  };

  const setCandidateQuantity = (cardId: string, next: number) => {
    const group = candidateGroups.find((item) => item.cardId === cardId);
    if (!group) return;
    const max = Math.min(group.freeCount, TRADE_REQUEST_MAX_CHOICE_QUANTITY);
    const quantity = Math.min(Math.max(1, Number.isFinite(next) ? Math.trunc(next) : 1), max);
    setSelectedChoices((current) =>
      current.map((choice) => (choice.cardId === cardId ? { ...choice, quantity } : choice)),
    );
  };

  const changeWantedCard = (next: string) => {
    setErrorText(null);
    setWantedCardId(next);
    // 同じカードは候補にできない（RPC も SAME_CARD で拒否する）。
    setSelectedChoices((current) => current.filter((choice) => choice.cardId !== next));
  };

  const requestIdFor = (key: string) => {
    if (requestRef.current?.key !== key) {
      requestRef.current = { key, id: crypto.randomUUID() };
    }
    return requestRef.current.id;
  };

  const submit = async () => {
    if (submitting || !canSubmit) return;
    if (writeBlocked) {
      setErrorText(tMaintenance("writeDisabled"));
      return;
    }
    const key =
      mode === "open"
        ? `open:${wantedCardId}`
        : `choice:${wantedCardId}:${[...selectedCandidates]
            .sort((a, b) => a.cardId.localeCompare(b.cardId))
            .map((choice) => `${choice.cardId}x${choice.quantity}`)
            .join(",")}`;
    const requestId = requestIdFor(key);
    setSubmitting(true);
    setErrorText(null);
    const result = await postTradeJson<{ success: true }>("/api/trades/requests", {
      wantedCardId,
      ...(mode === "choice"
        ? { choices: selectedCandidates.map(({ cardId, quantity }) => ({ cardId, quantity })) }
        : {}),
      requestId,
    });
    if (result.ok) {
      router.push("/trade?tab=requests&listed=request");
      router.refresh();
      return;
    }
    setErrorText(
      result.maintenanceMessage
        ?? t(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
    );
    setSubmitting(false);
  };

  return (
    <section className="flex flex-col gap-5 rounded-xl bg-gray-800 p-4">
      <div>
        <label htmlFor="trade-request-wanted-card" className="mb-1 block text-sm font-semibold text-white">
          {t("createRequestWantedCardLabel", { streamer: wantedStreamerName })}
        </label>
        <p className="mb-2 text-xs text-gray-400">{t("createRequestWantedCardHelp")}</p>
        {selectableWanted.length === 0 ? (
          <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-400">
            {t("createRequestNoWantedCards")}
          </p>
        ) : (
          <select
            id="trade-request-wanted-card"
            value={wantedSelected ? wantedCardId : ""}
            onChange={(event) => changeWantedCard(event.target.value)}
            disabled={submitting}
            className={SELECT_CLASS}
          >
            <option value="">{t("createRequestSelectWantedCard")}</option>
            {selectableWanted.map((card) => (
              <option key={card.cardId} value={card.cardId}>
                {cardLabel(card)}
              </option>
            ))}
          </select>
        )}
      </div>

      {mode === "choice" && (
        <div>
          <h2 className="text-sm font-semibold text-white">
            {t("createRequestCandidateLabel", { streamer: candidateStreamerName ?? "" })}
          </h2>
          <p className="mb-2 mt-1 text-xs text-gray-400">
            {t("createRequestCandidateHelp", { max: TRADE_REQUEST_MAX_CHOICES })}
          </p>
          {candidateGroups.length === 0 ? (
            <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-400">
              {t("createRequestNoCandidates")}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {candidateGroups.map((group) => {
                const selectedChoice =
                  selectedCandidates.find((choice) => choice.cardId === group.cardId) ?? null;
                const selected = selectedChoice !== null;
                const maxQuantity = Math.min(group.freeCount, TRADE_REQUEST_MAX_CHOICE_QUANTITY);
                const quantity = selectedChoice?.quantity ?? 1;
                const sameAsWanted = group.cardId === wantedCardId;
                const unavailable = group.freeCount === 0;
                const limitReached =
                  selectedCandidates.length >= TRADE_REQUEST_MAX_CHOICES && !selected;
                const disabled = submitting || sameAsWanted || unavailable || limitReached;
                return (
                  <li
                    key={group.cardId}
                    className={`rounded-xl border p-3 ${
                      selected
                        ? "border-purple-400 bg-purple-900/30"
                        : "border-gray-700 bg-gray-900/30"
                    }`}
                  >
                    <button
                      type="button"
                      aria-pressed={selected}
                      aria-label={cardLabel(group)}
                      disabled={disabled}
                      onClick={() => toggleCandidate(group.cardId)}
                      className="flex w-full min-w-0 items-center gap-3 border-0 bg-transparent p-0 text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span
                        aria-hidden="true"
                        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border text-xs ${
                          selected ? "border-purple-300 bg-purple-500 text-white" : "border-gray-500 text-transparent"
                        }`}
                      >
                        ✓
                      </span>
                      <span className="min-w-0 flex-1">
                        <TradeCardSummary
                          card={group}
                          quantity={selected ? quantity : 1}
                          ownedCount={group.ownedCount}
                        />
                      </span>
                      <span className="shrink-0 text-xs text-gray-300">
                        {sameAsWanted
                          ? t("createRequestSameCard")
                          : unavailable
                            ? t("createStep1ListedBadge")
                            : selected
                              ? t("createRequestCandidateSelected")
                              : t("createRequestChooseCandidate")}
                      </span>
                    </button>
                    {selected && (
                      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-gray-700 pt-3 text-xs">
                        <label
                          htmlFor={`request-candidate-qty-${group.cardId}`}
                          className="shrink-0 text-gray-300"
                        >
                          {t("createRequestCandidateQuantityLabel", {
                            name: cardLabel(group),
                          })}
                        </label>
                        <button
                          type="button"
                          aria-label={t("createRequestCandidateQuantityDecrease", {
                            name: cardLabel(group),
                          })}
                          disabled={submitting || quantity <= 1}
                          onClick={() => setCandidateQuantity(group.cardId, quantity - 1)}
                          className="h-7 w-7 rounded bg-gray-700 text-sm text-white hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          −
                        </button>
                        <input
                          id={`request-candidate-qty-${group.cardId}`}
                          type="number"
                          min={1}
                          max={maxQuantity}
                          value={quantity}
                          disabled={submitting}
                          onChange={(event) =>
                            setCandidateQuantity(group.cardId, Number(event.target.value))
                          }
                          className="h-7 w-16 rounded border border-gray-600 bg-gray-700 px-2 text-right text-sm text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
                        />
                        <button
                          type="button"
                          aria-label={t("createRequestCandidateQuantityIncrease", {
                            name: cardLabel(group),
                          })}
                          disabled={submitting || quantity >= maxQuantity}
                          onClick={() => setCandidateQuantity(group.cardId, quantity + 1)}
                          className="h-7 w-7 rounded bg-gray-700 text-sm text-white hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          +
                        </button>
                        <span className="shrink-0 text-gray-400">
                          {t("createRequestCandidateQuantityHint", { max: maxQuantity })}
                        </span>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {errorText && (
        <p role="alert" className="rounded-lg bg-red-900/40 p-3 text-sm text-red-200">
          {errorText}
        </p>
      )}

      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <button
          type="button"
          onClick={submit}
          disabled={!canSubmit || submitting || writeBlocked}
          aria-busy={submitting}
          className={PRIMARY_BUTTON}
        >
          {submitting && (
            <span
              aria-hidden="true"
              className="h-4 w-4 animate-spin rounded-full border-2 border-white/40 border-t-white"
            />
          )}
          {submitting ? t("createRequestSubmitting") : t("createRequestSubmit")}
        </button>
      </div>
    </section>
  );
}
