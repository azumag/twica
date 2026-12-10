"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";

import type {
  CardExchangeHistoryEntry,
  CardExchangeHistoryPage,
} from "@/lib/card-exchange/viewer-types";
import { logger } from "@/lib/logger";

import CardExchangeCardTile from "./CardExchangeCardTile";

/**
 * 「交換履歴」タブ(設計書 §5.4)。タブを開くたびに作り直すので、直前の交換も出る。
 * 内容は交換した時点のスナップショットで、カードが削除されていても表示できる。
 */
export default function CardExchangeHistory({ streamerId }: { streamerId: string }) {
  const t = useTranslations("cardExchange.history");
  const locale = useLocale();
  const [entries, setEntries] = useState<CardExchangeHistoryEntry[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  // 「もっと見る」の連打で同じページを2回足さないようにする。
  const loadingRef = useRef(false);

  const load = useCallback(
    async (cursor: string | null) => {
      if (loadingRef.current) return;
      loadingRef.current = true;
      setPhase("loading");
      try {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
        const response = await fetch(`/api/card-exchange/${streamerId}/history${query}`, {
          credentials: "include",
          cache: "no-store",
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const page = (await response.json()) as CardExchangeHistoryPage;
        setEntries((current) => (cursor ? [...current, ...page.entries] : page.entries));
        setNextCursor(page.nextCursor);
        setPhase("ready");
      } catch (error) {
        logger.error("CardExchangeHistory load failed:", error);
        setPhase("error");
      } finally {
        loadingRef.current = false;
      }
    },
    [streamerId],
  );

  useEffect(() => {
    // 初回の取得。load 内の setState は取得の進行に合わせた更新。
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load(null);
  }, [load]);

  const formatDate = (iso: string) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));

  return (
    <div className="space-y-3">
      {phase === "ready" && entries.length === 0 && (
        <p className="text-sm text-gray-400">{t("empty")}</p>
      )}
      <ul className="space-y-3">
        {entries.map((entry) => (
          <li key={entry.id} className="rounded-xl bg-gray-800 p-4" data-testid="card-exchange-history-entry">
            <p className="text-xs text-gray-400">{formatDate(entry.createdAt)}</p>
            <p className="mt-2 text-xs font-semibold text-gray-400">{t("received")}</p>
            <div className="mt-1">
              <CardExchangeCardTile card={entry.outputCard} quantity={entry.receivedCount} />
            </div>
            <p className="mt-2 text-xs font-semibold text-gray-400">{t("gave")}</p>
            <ul className="mt-1 space-y-0.5 break-words text-sm text-gray-200">
              {entry.consumedItems.map((item) => (
                <li key={item.cardId}>{t("item", { name: item.name, count: item.quantity })}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {phase === "loading" && <p className="text-sm text-gray-400">{t("loading")}</p>}
      {phase === "error" && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-red-300">
          <span>{t("loadFailed")}</span>
          <button
            type="button"
            className="rounded-lg border border-gray-600 px-3 py-1 text-gray-200 hover:bg-gray-700"
            // 追加読み込みの失敗なら続きから、最初の失敗なら先頭から。
            onClick={() => void load(entries.length > 0 ? nextCursor : null)}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {phase === "ready" && nextCursor && (
        <button
          type="button"
          className="rounded-lg border border-gray-600 px-4 py-2 text-sm text-gray-200 hover:bg-gray-700"
          onClick={() => void load(nextCursor)}
        >
          {t("more")}
        </button>
      )}
    </div>
  );
}
