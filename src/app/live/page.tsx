import type { Metadata } from "next";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import LiveDirectory from "@/components/LiveDirectory";
import PublicFooter from "@/components/PublicFooter";
import Header from "@/components/Header";
import DashboardNav from "@/components/DashboardNav";
import DashboardShell from "@/components/DashboardShell";
import {
  getLiveDirectory,
  getLiveDirectoryPresence,
  getLiveDirectoryRankings,
} from "@/lib/live-directory";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { getUnreadCounts } from "@/lib/inquiry-replies";
import { getUserPlanSnapshot } from "@/lib/plan";

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations("livePage");
  return {
    title: t("metadata.title"),
    description: t("metadata.description"),
  };
}

/**
 * 公開の配信中ディレクトリ。
 *
 * getSession() は既存公開ページと同じくヘッダー導線の出し分けだけに使う。
 * 未ログインをredirectしないため、一覧と匿名化済みランキングは認証なしで閲覧できる。
 * ページrevalidateはOpenNext本番構成で機能しないため追加せず、鮮度と取得原価は
 * 各データ関数のCloudflare KV 60秒キャッシュへ一元化している。
 *
 * #945: ログイン中はダッシュボードと同じHeader+DashboardNavを描画し、
 * ダッシュボードからの遷移でレイアウトが変わって混乱しないようにする。
 * 未ログイン時は従来の公開ヘッダーを維持したまま認証なしで閲覧できる。
 * ダッシュボードレイアウト（src/app/dashboard/layout.tsx）と違い、
 * メンテナンスバナー・チャット送信警告・再認証Providerは付けない。
 * /liveは読み取り専用ページであり、それらはダッシュボードの書き込み操作に
 * 伴う警告だからだ（Header/DashboardNav自体はそれらに依存しない）。
 */
export default async function LivePage() {
  // sessionだけはヘッダー分岐に必要だが、directory系と翻訳は先に開始する。
  // ログイン済みならsession解決直後にplan / unreadも開始し、遅いdirectory取得の
  // 完了後までヘッダー用DB照会を直列化しない（Issue #1130）。
  const sessionPromise = getSession();
  const entriesPromise = getLiveDirectory();
  const presencePromise = getLiveDirectoryPresence();
  const rankingsPromise = getLiveDirectoryRankings();
  const translationsPromise = getTranslations("livePage");

  const session = await sessionPromise;
  const authenticatedHeaderPromise = session
    ? Promise.all([
        getUserPlanSnapshot(session.twitchUserId),
        getUnreadCounts(session.twitchUserId),
      ])
    : undefined;

  const [entries, presence, rankings, t] = await Promise.all([
    entriesPromise,
    presencePromise,
    rankingsPromise,
    translationsPromise,
  ]);

  // Serverで基準時刻を1回だけ確定し、Client ComponentのSSR/hydration間で
  // 配信経過時間がずれないようにする。
  const referenceTime = new Date().toISOString();

  // ヘッダー出し分けの両分岐で共通のページ本体。
  const pageBody = (
    <>
      <div className="mb-10 max-w-3xl">
        {/* Only signed-in visitors have a sidebar entry for this page. */}
        <h1 className={`text-3xl font-bold text-white sm:text-4xl ${session ? "lg:sr-only" : ""}`}>
          {t("title")}
        </h1>
        <p className={`mt-3 text-base leading-7 text-gray-400 ${session ? "lg:mt-0" : ""}`}>
          {t("description")}
        </p>
        <div className="mt-3 border-l-2 border-gray-600 pl-3 text-sm leading-6 text-gray-400">
          <p>{t("consentNotice")}</p>
          {/*
           * `entries` is the canonical public count: getLiveDirectory() already
           * restricts the list to channels that opted in and are live according
           * to Twitch Helix. Overlay presence is a separate, intentionally
           * approximate connection signal, so it must not replace this count.
           * Reusing the rendered entries adds no DB or Twitch API requests.
           */}
          <p className="mt-1" data-testid="live-directory-count">
            {t("liveDirectoryCount", { count: entries.length })}
          </p>
          <p className="mt-1">{t("rankingNotice")}</p>
          {presence ? (
            <p className="mt-1" data-testid="live-presence-estimate">
              {t("liveCount", { count: presence.count })}
              <span className="ml-1 text-gray-500">{t("liveCountNote")}</span>
            </p>
          ) : (
            <p className="mt-1" data-testid="live-presence-unavailable">
              {t("liveCountUnavailable")}
            </p>
          )}
        </div>
      </div>

      <LiveDirectory
        entries={entries}
        rankings={rankings}
        referenceTime={referenceTime}
      />
    </>
  );

  if (!session || !authenticatedHeaderPromise) {
    return (
      <div className="min-h-screen bg-gray-900">
        <header className="border-b border-gray-800">
          <div className="container mx-auto max-w-7xl px-4 py-4">
            <nav
              aria-label={t("navigationLabel")}
              className="flex items-center justify-between gap-4"
            >
              <Link href="/" className="text-xl font-bold text-white">
                TwiCa
              </Link>
              <Link
                href="/"
                className="text-gray-400 transition hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
              >
                {t("home")}
              </Link>
            </nav>
          </div>
        </header>

        <main className="container mx-auto max-w-7xl px-4 py-10 sm:py-12">
          {pageBody}
        </main>

        <PublicFooter />
      </div>
    );
  }

  // ダッシュボードレイアウトと同じHeader+DashboardShell（中身はDashboardNav）の組み合わせ。
  // 未読数・プラン判定はダッシュボードレイアウトと同じReact cache付き関数で、
  // 失敗時は basic / 0件 へ縮退する（公開ページを500にしない）。
  // /liveにはダッシュボードlayoutが無いためログイン済み訪問1回あたり2〜3クエリ（返信の未読は支援者のみ）は
  // 純増するが、上でdirectory系と並列に開始してレスポンス待ち時間へ直列加算しない。
  const [plan, unread] = await authenticatedHeaderPromise;

  return (
    <div className="min-h-screen bg-gray-900">
      <Header session={session} unreadAnnouncementsCount={unread.total} />

      <div className="dashboard-container py-4 sm:py-6">
        <DashboardShell
          nav={
            <DashboardNav
              isStreamer={canUseStreamerFeatures(session)}
              isSupporter={plan !== "basic"}
              unreadInquiryCount={unread.inquiryReplies}
            />
          }
        >
          <main>{pageBody}</main>
        </DashboardShell>
      </div>

      <PublicFooter />
    </div>
  );
}
