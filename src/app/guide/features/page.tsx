import Link from "next/link";
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import FeaturePlanBadge from "@/components/FeaturePlanBadge";
import FeaturesGuideFrame from "@/components/FeaturesGuideFrame";
import FeaturesLegacyHashRedirect from "@/components/FeaturesLegacyHashRedirect";
import { featureSections, placeholderValues } from "@/lib/features-guide";

export const metadata: Metadata = {
  title: "What You Can Do with TwiCa - TwiCa",
  description:
    "A reference of TwiCa features: card packs, guaranteed rarity slots, custom rarities, issue limits, album view, trading and support benefits.",
};

const linkClassName =
  "text-purple-300 underline-offset-2 hover:text-purple-200 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

/**
 * 機能ガイドの一覧（概要）ページ。ログイン不要の公開ページ。
 * カテゴリごとの URL（/guide/features/<section>）へ入る入口で、各カテゴリの要約と項目名を並べる。
 * 項目の詳細は各カテゴリのページ（[section]/page.tsx）に分けてある。
 * The overview of the feature reference; each category has its own page.
 */
export default async function FeaturesGuidePage() {
  const t = await getTranslations("featuresPage");

  return (
    <FeaturesGuideFrame current={null}>
      {/* 旧 URL（#cards-register 形式）で来た人を、カテゴリのページへ転送する */}
      <FeaturesLegacyHashRedirect sectionKeys={featureSections.map(({ key }) => key)} />
      <h1 className="mb-3 text-3xl font-bold text-white">{t("title")}</h1>
      <p className="mb-2 text-gray-300">{t("lead")}</p>
      <p className="mb-8 text-sm">
        <Link href="/guide" className={linkClassName}>
          {t("guideLink")}
        </Link>
      </p>

      <ol className="grid gap-4 sm:grid-cols-2">
        {featureSections.map(({ key: section, items }) => (
          <li key={section} className="rounded-xl bg-gray-800 p-5">
            <div className="mb-1 flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="text-lg font-semibold">
                <Link href={`/guide/features/${section}`} className={`text-purple-300 ${linkClassName}`}>
                  {t(`sections.${section}.title`)}
                </Link>
              </h2>
              {/* パック機能は全体として支援特典（新しいパック名の登録）が前提のため、一覧でも支援機能タグを1つ添える */}
              {section === "packs" && <FeaturePlanBadge plan="support" />}
            </div>
            <p className="mb-3 text-sm text-gray-300">{t(`sections.${section}.summary`)}</p>
            <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs">
              {items.map((item) => (
                <li key={item}>
                  <Link
                    href={`/guide/features/${section}#${section}-${item}`}
                    className="text-gray-400 hover:text-white"
                  >
                    {t(`sections.${section}.items.${item}.title`, placeholderValues)}
                  </Link>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ol>
    </FeaturesGuideFrame>
  );
}
