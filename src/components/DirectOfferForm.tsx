"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import type { OfferCandidate } from "@/lib/trade-direct-offers";
import { DIRECT_OFFERS_HUB_PATH, postTradeJson, tradeErrorMessageKey } from "@/lib/trade-client";
import { TRADE_REQUEST_MAX_CHOICES } from "@/lib/trade-request-limits";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";
import TradeCardSummary from "./TradeCardSummary";

interface DirectOfferFormProps {
  holderRef: string;
  wantedCardId: string;
  /** サーバーが予想した順（おすすめが先頭）。 */
  candidates: OfferCandidate[];
}

/** オファーの最後の段階: 渡せる候補を1〜5枚選んで送る。 */
export default function DirectOfferForm({
  holderRef,
  wantedCardId,
  candidates,
}: DirectOfferFormProps) {
  const t = useTranslations("directOffers");
  const tTrade = useTranslations("trade");
  const tMaintenance = useTranslations("maintenance");
  const router = useRouter();
  const { mode } = useMaintenanceStatus();
  const writeBlocked = mode !== "off";

  const [selected, setSelected] = useState<string[]>(() =>
    candidates.filter((item) => item.preselected).map((item) => item.cardId),
  );
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  // 冪等キー。同じ選択の再送（通信断のあとの再試行）は同じキーにし、選択を変えたら新しくする。
  const requestRef = useRef<{ key: string; id: string } | null>(null);
  const limitReached = selected.length >= TRADE_REQUEST_MAX_CHOICES;

  const toggle = (cardId: string) => {
    setErrorText(null);
    setSelected((current) =>
      current.includes(cardId)
        ? current.filter((id) => id !== cardId)
        : current.length >= TRADE_REQUEST_MAX_CHOICES
          ? current
          : [...current, cardId],
    );
  };

  const submit = async () => {
    if (submitting || selected.length === 0 || writeBlocked) return;
    const key = selected.join(",");
    if (requestRef.current?.key !== key) {
      requestRef.current = { key, id: crypto.randomUUID() };
    }
    setSubmitting(true);
    setErrorText(null);
    const result = await postTradeJson<{ success: true }>("/api/trades/direct-offers", {
      holderRef,
      wantedCardId,
      choiceCardIds: selected,
      requestId: requestRef.current.id,
    });
    if (result.ok) {
      router.push(`${DIRECT_OFFERS_HUB_PATH}&listed=direct-offer`);
      router.refresh();
      return;
    }
    setErrorText(
      result.maintenanceMessage
        ?? tTrade(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
    );
    setSubmitting(false);
  };

  return (
    <section aria-labelledby="direct-offer-candidates">
      <h2 id="direct-offer-candidates" className="mb-1 text-lg font-semibold text-white">
        {t("candidatesTitle")}
      </h2>
      <p className="mb-3 text-sm text-gray-400">
        {t("candidatesHelp", { max: TRADE_REQUEST_MAX_CHOICES })}
      </p>
      {candidates.length === 0 ? (
        <p className="rounded-xl bg-gray-800 p-6 text-center text-gray-300">{t("candidatesEmpty")}</p>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {candidates.map((item) => {
            const isSelected = selected.includes(item.cardId);
            return (
              <li key={item.cardId}>
                <button
                  type="button"
                  aria-pressed={isSelected}
                  disabled={submitting || (limitReached && !isSelected)}
                  onClick={() => toggle(item.cardId)}
                  className={`flex h-full w-full flex-col items-start gap-2 rounded-xl border p-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50 ${
                    isSelected
                      ? "border-purple-400 bg-purple-900/40"
                      : "border-gray-700 bg-gray-800 hover:bg-gray-700"
                  }`}
                >
                  <TradeCardSummary card={item.card} />
                  <span className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
                    {item.recommended && (
                      <span className="rounded bg-emerald-700 px-1.5 py-0.5 font-semibold text-white">
                        {t("recommendedBadge")}
                      </span>
                    )}
                    {t("freeCount", { count: item.freeCount })}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <p className="mt-4 text-xs text-gray-400">{t("lockNotice")}</p>
      {writeBlocked && (
        <p className="mt-3 text-sm text-yellow-400">{tMaintenance("writeDisabled")}</p>
      )}
      {errorText && (
        <p role="alert" className="mt-3 rounded-lg bg-red-900/40 p-3 text-sm text-red-200">
          {errorText}
        </p>
      )}
      <div className="mt-4 flex items-center justify-end gap-3">
        <span className="text-sm text-gray-300">
          {t("selectedCount", { count: selected.length, max: TRADE_REQUEST_MAX_CHOICES })}
        </span>
        <button
          type="button"
          onClick={submit}
          disabled={submitting || selected.length === 0 || writeBlocked}
          aria-busy={submitting}
          className="rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? t("sending") : t("sendButton")}
        </button>
      </div>
    </section>
  );
}
