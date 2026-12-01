import Link from "next/link";
import type { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import PublicFooter from "@/components/PublicFooter";
import { featureSections, placeholderValues } from "@/lib/features-guide";

/**
 * 機能ガイド（/guide/features と /guide/features/<section>）の共通の枠:
 * ヘッダー・左サイドバー（目次）・本文・フッター。ログイン不要の公開ページ用。
 *
 * サイドバーは Server Component のまま、現在のカテゴリを `current` プロパティで受け取る。
 * usePathname を使うと Client Component になり、目次のために JS を配る必要が出るため避ける。
 * カテゴリの URL は /guide/features/<section> で、現在のカテゴリの配下にだけ、そのカテゴリの
 * 項目へのアンカー（#<section>-<item>）を出す（全カテゴリの全項目を並べると縦に長くなるため）。
 * 狭い画面ではサイドバーを本文の上に積み、広い画面（lg 以上）では左に固定して、
 * 本文をスクロールしても目次が見えるようにする。
 */
export default async function FeaturesGuideFrame({
  current,
  children,
}: {
  /** 表示中のカテゴリのキー。一覧ページ（/guide/features）は null。 */
  current: string | null;
  children: ReactNode;
}) {
  const session = await getSession();
  const t = await getTranslations("featuresPage");
  const tGuide = await getTranslations("guidePage");
  const tHeader = await getTranslations("header");

  const linkBase =
    "block rounded-md px-3 py-1.5 text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";
  const linkClass = (active: boolean) =>
    `${linkBase} ${
      active
        ? "bg-purple-500/15 font-semibold text-purple-200"
        : "text-gray-300 hover:bg-gray-700/60 hover:text-white"
    }`;

  return (
    <div className="min-h-screen bg-gray-900">
      <header className="border-b border-gray-800">
        <div className="container mx-auto px-4 py-4">
          <nav className="flex items-center justify-between">
            <Link href="/" className="text-xl font-bold text-white">
              TwiCa
            </Link>
            {session ? (
              <Link
                href="/dashboard"
                className="rounded-lg bg-purple-600 px-4 py-2 text-white hover:bg-purple-700"
              >
                {tHeader("dashboard")}
              </Link>
            ) : (
              <Link href="/" className="text-gray-400 hover:text-white">
                {tGuide("home")}
              </Link>
            )}
          </nav>
        </div>
      </header>

      <main className="container mx-auto max-w-6xl px-4 py-10 sm:py-12">
        <div className="grid gap-8 lg:grid-cols-[15rem_minmax(0,1fr)]">
          <aside>
            <nav
              aria-label={t("tocAria")}
              className="rounded-xl border border-gray-700 bg-gray-800 p-3 lg:sticky lg:top-8 lg:max-h-[calc(100vh-4rem)] lg:overflow-y-auto"
            >
              <h2 className="px-3 pb-2 pt-1 text-sm font-semibold text-white">{t("tocTitle")}</h2>
              <ul className="space-y-0.5">
                <li>
                  <Link
                    href="/guide/features"
                    aria-current={current === null ? "page" : undefined}
                    className={linkClass(current === null)}
                  >
                    {t("overviewLink")}
                  </Link>
                </li>
                {featureSections.map(({ key: section, items }) => (
                  <li key={section}>
                    <Link
                      href={`/guide/features/${section}`}
                      aria-current={current === section ? "page" : undefined}
                      className={linkClass(current === section)}
                    >
                      {t(`sections.${section}.title`)}
                    </Link>
                    {current === section && (
                      <ul className="mb-1 ml-3 mt-0.5 space-y-0.5 border-l border-gray-700 pl-2">
                        {items.map((item) => (
                          <li key={item}>
                            <a
                              href={`#${section}-${item}`}
                              className="block rounded px-2 py-1 text-xs text-gray-400 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
                            >
                              {t(`sections.${section}.items.${item}.title`, placeholderValues)}
                            </a>
                          </li>
                        ))}
                      </ul>
                    )}
                  </li>
                ))}
              </ul>
            </nav>
          </aside>

          <div className="min-w-0 max-w-4xl">{children}</div>
        </div>
      </main>

      <PublicFooter />
    </div>
  );
}
