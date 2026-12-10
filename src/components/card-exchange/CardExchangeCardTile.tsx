"use client";

import Image from "next/image";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";

import type { CardExchangeCardView } from "@/lib/card-exchange/viewer-types";
import { getOptimizedImageUrl } from "@/lib/image-utils";
import { formatRarityLabel, getRarityColorClass } from "@/lib/rarity";

/** レアリティのバッジ。カスタムレアリティは名前をそのまま出す。 */
export function CardExchangeRarityBadge({ rarity }: { rarity: string }) {
  const tRarity = useTranslations("rarity");
  return (
    <span
      className={`inline-block max-w-full break-all rounded px-1.5 py-0.5 text-xs text-white ${getRarityColorClass(rarity)}`}
    >
      {formatRarityLabel(rarity, tRarity)}
    </span>
  );
}

/**
 * 交換所のカード表示(画像・名前・レアリティ)。children は名前の下の補足(枚数・在庫)。
 *
 * 375px 幅でも崩れないように、画像は固定幅(shrink-0)、文字の側は min-w-0 と折り返しで
 * 残りの幅に収める。
 */
export default function CardExchangeCardTile({
  card,
  quantity,
  children,
}: {
  card: CardExchangeCardView;
  /** 指定すると名前の横に「× n」を出す。 */
  quantity?: number;
  children?: ReactNode;
}) {
  const t = useTranslations("cardExchange.shop");
  const tCommon = useTranslations("common");
  return (
    <div className="flex min-w-0 items-center gap-3">
      <div
        className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg bg-gray-700"
        style={card.imagePaddingColor ? { backgroundColor: card.imagePaddingColor } : undefined}
      >
        {card.imageUrl ? (
          // unoptimized: Cloudflare Images の preset は getOptimizedImageUrl が適用する。
          <Image
            src={getOptimizedImageUrl(card.imageUrl, "thumbnail")}
            alt={card.name}
            fill
            sizes="64px"
            className="object-contain"
            unoptimized
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center text-center text-[10px] text-gray-400">
            {tCommon("noImage")}
          </div>
        )}
      </div>
      <div className="min-w-0 text-sm">
        <p className="break-words font-semibold text-white">
          {card.name}
          {quantity !== undefined && (
            <span className="ml-1 whitespace-nowrap text-purple-300">
              {t("quantity", { count: quantity })}
            </span>
          )}
        </p>
        <div className="mt-1">
          <CardExchangeRarityBadge rarity={card.rarity} />
        </div>
        {children}
      </div>
    </div>
  );
}
