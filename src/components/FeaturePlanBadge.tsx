import Link from "next/link";
import { getTranslations } from "next-intl/server";
import type { FeaturePlan } from "@/lib/features-guide";

const badgeClassName: Record<FeaturePlan, string> = {
  // 支援機能: 目に留まる塗り（琥珀色。ページの主色の紫とは分けて、制限を示す）
  support:
    "border-amber-400/50 bg-amber-400/15 text-amber-200 hover:bg-amber-400/25 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-300",
};

/**
 * 機能ガイドの項目やカテゴリに付ける「支援機能」バッジ。
 * クリックすると支援特典の案内ページ（/plans）へ遷移する。
 */
export default async function FeaturePlanBadge({ plan }: { plan: FeaturePlan }) {
  const t = await getTranslations("featuresPage");

  return (
    <Link
      href="/plans"
      data-plan={plan}
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold transition-colors ${badgeClassName[plan]}`}
    >
      {t(`plan.${plan}`)}
    </Link>
  );
}
