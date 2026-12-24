"use client";

import { useTranslations } from "next-intl";
import type { TradeWantedOption } from "@/lib/trade";
import TradeCardSummary, { type TradeCardStreamer } from "./TradeCardSummary";

/**
 * 欲しいカードを複数挙げた候補つき出品の「欲しい側」。応じる人はこの中から
 * 1種類を1枚渡す。出品一覧・マイトレード・取り消し確認で共通に表示する。
 */
export default function TradeWantedOptionList({
  options,
  label,
  streamer,
  showOwnedCount = false,
}: {
  options: TradeWantedOption[];
  /** 向きのラベル（「欲しい」「渡す」など）。 */
  label: string;
  streamer?: TradeCardStreamer | null;
  /** 閲覧者が各カードを何枚持っているかを表示する（自分以外の出品）。 */
  showOwnedCount?: boolean;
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
        {options.map((option, index) => (
          <li key={option.cardId ?? `deleted-${index}`}>
            <TradeCardSummary
              card={option.card}
              deleted={option.cardId === null}
              streamer={streamer}
              ownedCount={showOwnedCount ? option.ownedCount : undefined}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
