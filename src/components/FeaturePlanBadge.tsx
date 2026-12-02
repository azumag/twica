import { getTranslations } from "next-intl/server";
import type { FeaturePlan } from "@/lib/features-guide";

const badgeClassName: Record<FeaturePlan, string> = {
  // 特典がないと使えない: 目に留まる塗り（琥珀色。ページの主色の紫とは分けて、制限を示す）
  support: "border-amber-400/50 bg-amber-400/15 text-amber-200",
  // 一部だけ特典: 塗りなしの枠だけにして、「使えない」と誤読されないようにする
  partial: "border-gray-500 bg-transparent text-gray-300",
};

/**
 * 機能ガイドの項目に付ける、支援特典との関係のバッジ。
 * 文字で意味を伝える（色だけに頼らない）。凡例は FeaturePlanLegend が説明する。
 */
export default async function FeaturePlanBadge({ plan }: { plan: FeaturePlan }) {
  const t = await getTranslations("featuresPage");

  return (
    <span
      data-plan={plan}
      className={`inline-flex items-center whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold ${badgeClassName[plan]}`}
    >
      {t(`plan.${plan}`)}
    </span>
  );
}

/** バッジの見方。バッジを出すページ（一覧と、バッジのある項目を持つカテゴリ）の冒頭に置く。 */
export async function FeaturePlanLegend() {
  const t = await getTranslations("featuresPage");
  const plans: FeaturePlan[] = ["support", "partial"];

  return (
    <ul aria-label={t("planLegendAria")} className="mb-6 space-y-2 rounded-lg border border-gray-700 bg-gray-800/60 p-4 text-sm text-gray-300">
      {plans.map((plan) => (
        <li key={plan} className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <FeaturePlanBadge plan={plan} />
          <span>{t(`planLegend.${plan}`)}</span>
        </li>
      ))}
    </ul>
  );
}
