"use client";

import { useTranslations } from "next-intl";
import type { TradeListingCandidate } from "@/lib/trade";
import TradeCardSummary, { type TradeCardStreamer } from "./TradeCardSummary";

/**
 * 候補つき出品の「渡す側」。1枚のカードの代わりに候補を全部並べ、応じる人が
 * この中から1種類を選ぶことを文字で示す（出品一覧・マイトレード・取り消し確認で共通）。
 */
export default function TradeCandidateList({
  candidates,
  label,
  streamer,
}: {
  candidates: TradeListingCandidate[];
  /** 向きのラベル（「もらう」「渡す」など）。 */
  label: string;
  streamer?: TradeCardStreamer | null;
}) {
  const t = useTranslations("trade");
  return (
    <div className="min-w-0">
      <p className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-semibold text-gray-400">{label}</span>
        <span className="rounded bg-purple-900/60 px-2 py-0.5 text-purple-100">
          {t("candidatesBadge")}
        </span>
      </p>
      <ul className="flex flex-col gap-2">
        {candidates.map((candidate) => (
          <li key={candidate.position}>
            <TradeCardSummary
              card={candidate.card}
              deleted={candidate.cardId === null}
              quantity={candidate.quantity}
              streamer={streamer}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
