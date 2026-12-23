"use client";

import Image from "next/image";
import { useTranslations } from "next-intl";

import type { DirectOfferPartner } from "@/lib/trade-direct-offers";

/** オファーの相手。null は匿名（サーバーが名前もアイコンも渡していない）。 */
export default function DirectOfferPartnerLabel({ partner }: { partner: DirectOfferPartner }) {
  const t = useTranslations("directOffers");
  return (
    <span className="flex min-w-0 items-center gap-2">
      {partner?.profileImageUrl ? (
        // unoptimized: Twitch CDN のアイコン（ヘッダーと同じ）。
        <Image
          src={partner.profileImageUrl}
          alt=""
          width={24}
          height={24}
          className="h-6 w-6 shrink-0 rounded-full"
          unoptimized
        />
      ) : (
        <span
          aria-hidden="true"
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-gray-600 text-xs text-gray-200"
        >
          ?
        </span>
      )}
      <span className="min-w-0 break-words text-sm font-semibold text-white">
        {partner ? partner.displayName : t("anonymous")}
      </span>
    </span>
  );
}
