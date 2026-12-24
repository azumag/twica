"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import type { WantableCard } from "@/lib/trade";
import { postTradeJson, tradeErrorMessageKey } from "@/lib/trade-client";
import { useTradeCardLabel } from "@/lib/trade-card-label";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";

const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50";
const SELECT_CLASS =
  "w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

interface TradeRequestCreateFormProps {
  wantedStreamerName: string;
  /** 欲しいカードの選択肢（listWantableCards の可視性・項目マスク済み）。 */
  wantableCards: WantableCard[];
}

/**
 * 募集（mode='open'）の作成フォーム。欲しいカード1枚だけを選び、渡すカードは相手の
 * 提案を待つ。渡せる候補を並べる出品は TradeCreateForm（通常出品）で作る。
 * 作成は POST /api/trades/requests。成功後はハブの募集タブへ遷移する。
 */
export default function TradeRequestCreateForm({
  wantedStreamerName,
  wantableCards,
}: TradeRequestCreateFormProps) {
  const t = useTranslations("trade");
  const tMaintenance = useTranslations("maintenance");
  const router = useRouter();
  const cardLabel = useTradeCardLabel();
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const writeBlocked = maintenanceMode !== "off";

  const [wantedCardId, setWantedCardId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const requestRef = useRef<{ key: string; id: string } | null>(null);

  const canSubmit = wantableCards.some((card) => card.cardId === wantedCardId);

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
    const requestId = requestIdFor(wantedCardId);
    setSubmitting(true);
    setErrorText(null);
    const result = await postTradeJson<{ success: true }>("/api/trades/requests", {
      wantedCardId,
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
        {wantableCards.length === 0 ? (
          <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-400">
            {t("createRequestNoWantedCards")}
          </p>
        ) : (
          <select
            id="trade-request-wanted-card"
            value={canSubmit ? wantedCardId : ""}
            onChange={(event) => {
              setErrorText(null);
              setWantedCardId(event.target.value);
            }}
            disabled={submitting}
            className={SELECT_CLASS}
          >
            <option value="">{t("createRequestSelectWantedCard")}</option>
            {wantableCards.map((card) => (
              <option key={card.cardId} value={card.cardId}>
                {cardLabel(card)}
              </option>
            ))}
          </select>
        )}
      </div>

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
