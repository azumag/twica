import Link from "next/link";
import type { ReactNode } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import FeatureCssPreview from "@/components/FeatureCssPreview";
import FeaturePlanBadge, { FeaturePlanLegend } from "@/components/FeaturePlanBadge";
import FeaturesGuideFrame from "@/components/FeaturesGuideFrame";
import {
  customCssAnchorId,
  customCssSampleKeys,
  customCssSamples,
  featureSections,
  getFeaturePlan,
  placeholderValues,
} from "@/lib/features-guide";

// 一覧にあるカテゴリだけを静的なパスとして持ち、それ以外は 404 にする。
// （notFound() は dynamicParams=false の保険。キーの追加・削除は features-guide.ts の配列だけで足りる）
export const dynamicParams = false;

export function generateStaticParams() {
  return featureSections.map(({ key }) => ({ section: key }));
}

type PageProps = { params: Promise<{ section: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { section } = await params;
  if (!featureSections.some(({ key }) => key === section)) return {};
  const t = await getTranslations("featuresPage");
  return { title: `${t(`sections.${section}.title` as never)} - TwiCa` };
}

// 項目の説明・設定場所・仕様の文言は、重要な部分を <b>…</b> で囲んである（messages）。
// タグつきの文言は t() では描画できない（next-intl が FORMATTING_ERROR にする）ので、
// この3つの欄は必ず t.rich で描画し、太字を <strong> に変換する。
const richTags = {
  b: (chunks: ReactNode) => <strong className="font-semibold text-white">{chunks}</strong>,
};

const linkClassName =
  "text-purple-300 underline-offset-2 hover:text-purple-200 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

/**
 * 機能ガイドのカテゴリページ（/guide/features/<section>）。ログイン不要の公開ページ。
 * 1カテゴリの項目を、リファレンス形式（見出し・説明文・設定場所・仕様と注意点）で並べ、
 * 末尾に前後のカテゴリへのリンクを置く。支援特典が関わる項目は、見出しの横のバッジで示す。
 * 項目の id（#<section>-<item>）はキーから導出する。
 */
export default async function FeatureSectionPage({ params }: PageProps) {
  const { section: sectionParam } = await params;
  const index = featureSections.findIndex(({ key }) => key === sectionParam);
  if (index === -1) notFound();

  const entry = featureSections[index];
  const { key: section, items } = entry;
  // href は一部のセクションだけが持つ（as const の判別のため in で絞る）
  const href = "href" in entry ? entry.href : undefined;
  const previous = index > 0 ? featureSections[index - 1].key : null;
  const next = index < featureSections.length - 1 ? featureSections[index + 1].key : null;
  const t = await getTranslations("featuresPage");
  const rich = (key: Parameters<typeof t.rich>[0]) => t.rich(key, { ...placeholderValues, ...richTags });
  const hasPlanBadge = items.some((item) => getFeaturePlan(section, item) !== null);

  return (
    <FeaturesGuideFrame current={section}>
      <section id={section} className="scroll-mt-8">
        <h1 className="mb-2 text-3xl font-bold text-purple-400">{t(`sections.${section}.title`)}</h1>
        <p className="mb-4 text-gray-300">{t(`sections.${section}.summary`)}</p>
        {href && (
          <p className="mb-6 text-sm">
            <Link href={href} className={linkClassName}>
              {t(`sections.${section}.link`)}
            </Link>
          </p>
        )}

        {hasPlanBadge && <FeaturePlanLegend />}

        <div className="space-y-4">
          {items.map((item) => {
            const plan = getFeaturePlan(section, item);
            return (
              <article key={item} id={`${section}-${item}`} className="scroll-mt-8 rounded-xl bg-gray-800 p-6">
                <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <h2 className="text-lg font-semibold text-white">
                    {t(`sections.${section}.items.${item}.title`, placeholderValues)}
                  </h2>
                  {plan && <FeaturePlanBadge plan={plan} />}
                </div>
                {/* 概要。ラベルは付けず、見出しの直後に説明文として読ませる */}
                <p className="text-gray-200">
                  {rich(`sections.${section}.items.${item}.description`)}
                </p>
                <dl className="mt-4 space-y-3 border-t border-gray-700 pt-4 text-gray-300">
                  {(["where", "notes"] as const).map((field) => (
                    <div key={field}>
                      <dt className="text-sm font-semibold text-purple-300">{t(`labels.${field}`)}</dt>
                      <dd className="mt-1">{rich(`sections.${section}.items.${item}.${field}`)}</dd>
                    </div>
                  ))}
                </dl>
                {`${section}-${item}` === customCssAnchorId && (
                  <ul className="mt-4 space-y-4">
                    {customCssSampleKeys.map((sample) => (
                      <li key={sample}>
                        <p className="mb-1 text-sm text-gray-300">
                          {t(`sections.${section}.items.${item}.samples.${sample}`)}
                        </p>
                        {/* 適用前後の見た目（iframe の中だけで、下のコードと同じ CSS を当てる） */}
                        <FeatureCssPreview sample={sample} />
                        <pre className="overflow-x-auto rounded-lg bg-black/40 p-4 text-sm text-gray-200">
                          <code>{customCssSamples[sample]}</code>
                        </pre>
                      </li>
                    ))}
                  </ul>
                )}
              </article>
            );
          })}
        </div>
      </section>

      <nav aria-label={t("pagerAria")} className="mt-10 flex items-center justify-between gap-4 text-sm">
        {previous ? (
          <Link href={`/guide/features/${previous}`} rel="prev" className={linkClassName}>
            {t("prevSection", { title: t(`sections.${previous}.title`) })}
          </Link>
        ) : (
          <span />
        )}
        {next ? (
          <Link href={`/guide/features/${next}`} rel="next" className={linkClassName}>
            {t("nextSection", { title: t(`sections.${next}.title`) })}
          </Link>
        ) : (
          <span />
        )}
      </nav>
    </FeaturesGuideFrame>
  );
}
