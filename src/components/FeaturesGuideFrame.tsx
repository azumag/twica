import Link from "next/link";
import type { ReactNode } from "react";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import DashboardShell from "@/components/DashboardShell";
import PublicFooter from "@/components/PublicFooter";
import { featureSections, placeholderValues } from "@/lib/features-guide";

/**
 * 機能ガイド（/guide/features と /guide/features/<section>）の共通の枠:
 * ヘッダー・左サイドバー（目次）・本文・フッター。ログイン不要の公開ページ用。
 *
 * サイドバーの見た目と挙動はダッシュボードに合わせる。外枠は DashboardShell（lg 以上は幅 w-56 の
 * 左カラム + 右の境界線、lg 未満は「メニュー」ボタンで開くドロワー）をそのまま使い、リンクの
 * クラスは DashboardNav と同じ（現在地は lg 以上で薄い紫の背景、ドロワーでは紫の塗り）にする。
 * 項目のアイコンは付けない（カテゴリごとに意味のあるアイコンを新たに作らないため）。
 *
 * 目次自体は Server Component のまま、現在のカテゴリを `current` プロパティで受け取る
 * （usePathname を使うのは DashboardShell の中のドロワーの開閉だけ）。
 * カテゴリの URL は /guide/features/<section> で、現在のカテゴリの配下にだけ、そのカテゴリの
 * 項目へのアンカー（#<section>-<item>）を出す（全カテゴリの全項目を並べると縦に長くなるため）。
 * DashboardShell が読む navigation 名前空間は、root の ROOT_CLIENT_NAMESPACES に含める。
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

  // DashboardNav のリンクと同じクラス。ドロワー（lg 未満）では現在地を紫の塗りで、lg 以上では
  // 薄い紫の背景で示す。aria-current は支援技術向けで、色だけに頼らない。
  const linkClass = (active: boolean) =>
    `flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium transition-colors lg:focus-visible:-outline-offset-2 lg:focus-visible:outline-2 lg:focus-visible:outline-purple-200 ${
      active
        ? "bg-purple-600 text-white lg:bg-purple-500/15 lg:text-purple-100"
        : "text-gray-300 hover:bg-gray-700 hover:text-white lg:hover:bg-gray-800"
    }`;

  const nav = (
    <nav aria-label={t("tocAria")} className="rounded-xl bg-gray-800 p-2 lg:bg-transparent lg:p-0 lg:pr-4">
      <ul className="flex flex-col gap-1">
        <li>
          <Link
            href="/guide/features"
            aria-current={current === null ? "page" : undefined}
            className={linkClass(current === null)}
          >
            <span>{t("overviewLink")}</span>
          </Link>
        </li>
        {featureSections.map(({ key: section, items }) => (
          <li key={section}>
            <Link
              href={`/guide/features/${section}`}
              aria-current={current === section ? "page" : undefined}
              className={linkClass(current === section)}
            >
              <span>{t(`sections.${section}.title`)}</span>
            </Link>
            {current === section && (
              <ul className="mb-1 ml-5 mt-1 space-y-0.5 border-l border-gray-700 pl-2">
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
      {/*
        活用例は機能カテゴリではなく別ページ（/usages）への導線なので、カテゴリ一覧とは
        区切り線で分けて末尾に置く。同じ nav の中に置くことで、ドロワー（lg 未満）からも開ける。
        このページ自身が現在地になることはないため、常に非アクティブの見た目にする。
      */}
      <ul className="mt-2 flex flex-col gap-1 border-t border-gray-700 pt-2 lg:border-gray-800">
        <li>
          <Link href="/usages" className={linkClass(false)}>
            <span>{t("usagesLink")}</span>
          </Link>
        </li>
      </ul>
    </nav>
  );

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

      {/* ダッシュボードと同じ外枠の幅・余白（dashboard-container）。本文は読みやすい幅に収める */}
      <main className="dashboard-container py-4 sm:py-6">
        <DashboardShell nav={nav}>
          <div className="max-w-4xl py-2 sm:py-4">{children}</div>
        </DashboardShell>
      </main>

      <PublicFooter />
    </div>
  );
}
