import { redirect } from "next/navigation";

import { DIRECT_OFFERS_HUB_PATH } from "@/lib/trade-client";

/**
 * オファーの入口はハブのタブ1つにまとめる。静的セグメントを置くことで、/trade/offers が
 * /trade/[streamerId] の配信者 ID として扱われない（/trade/mine と同じ）。
 */
export default function DirectOffersIndexPage() {
  redirect(DIRECT_OFFERS_HUB_PATH);
}
