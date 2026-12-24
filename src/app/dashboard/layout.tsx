import { Suspense } from "react";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { logPerf, perfStart } from "@/lib/perf";
import { NextIntlClientProvider } from "next-intl";
import { getMessages } from "next-intl/server";
import { DASHBOARD_CLIENT_NAMESPACES, pick } from "@/i18n/client-namespaces";
import Header from "@/components/Header";
import DashboardNav from "@/components/DashboardNav";
import DashboardShell from "@/components/DashboardShell";
import { TwitchLoginRedirect } from "@/components/TwitchLoginRedirect";
import { MaintenanceStatusProvider } from "@/components/MaintenanceStatusProvider";
import MaintenanceBanner from "@/components/MaintenanceBanner";
import { ChatReauthorizationProvider } from "@/lib/twitch/use-chat-reauthorization";
import {
  DeferredChatDeliveryWarning,
  DeferredChatLocaleAutoSync,
  DeferredSupporterNavItem,
  DeferredUnreadAnnouncementsBadge,
} from "./_components/deferred-chrome";

/**
 * Dashboard layout component
 * Provides shared layout for all dashboard pages including Header and Navigation
 * ダッシュボードレイアウトコンポーネント
 * HeaderとNavigationを含む全ダッシュボードページの共有レイアウトを提供
 *
 * Note: CSRF token is generated lazily on first POST request, not pre-generated here.
 * This improves page load performance by avoiding unnecessary crypto operations on GET.
 * CSRFトークンは最初のPOSTリクエスト時に遅延生成される（ここでは事前生成しない）。
 * GETリクエストでの不要な暗号化処理を避けることでページ読み込みパフォーマンスが向上。
 */
export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const startedAt = perfStart();
  // Get session for authentication check. This is the only authorization gate that
  // must complete before dashboard chrome: it validates the cookie locally and decides
  // whether the user may see the shell at all. DB-backed decorative state is deferred
  // into the Suspense boundaries below so loading.tsx and the stable shell can stream first.
  // 認証確認のためにセッションを取得。Cookie検証でダッシュボード表示可否を決める
  // 唯一の認可ゲートであり、ここだけは chrome 描画前に完了させる。DB backed な
  // 補助状態は後述の Suspense 境界へ遅延し、loading.tsx と安定した骨格を先に返す。
  const session = await getSession();
  // next-intl の provider はネストすると親の messages を「置換」するため、
  // この layout 配下（chrome と全 dashboard ページ）で必要な namespace を
  // ここでまとめて渡す。root layout の list は継承されない。
  const messages = await getMessages();

  // Redirect to login if not authenticated
  // 未認証の場合はログインページにリダイレクト
  if (!session) {
    // 早期 return も layout の描画結果なので provider で包む。TwitchLoginRedirect は
    // auth / maintenance を client 側で読むが、dashboard の list はそれを含むため
    // root の list に依存せずに描画できる。
    return (
      <NextIntlClientProvider messages={pick(messages, DASHBOARD_CLIENT_NAMESPACES)}>
        <TwitchLoginRedirect />
      </NextIntlClientProvider>
    );
  }

  // Check if user has streamer features (affiliate/partner)
  // ユーザーが配信者機能を持っているか確認（アフィリエイト/パートナー）
  const isStreamer = canUseStreamerFeatures(session);
  // DB補助要素はここでは await しない。await するとレイアウト全体の最初の
  // ストリーミングが遅れ、loading.tsx すら表示できないため、計測にも遅延済みと
  // 分かる印だけを残す。
  logPerf("dashboard-layout", "load", startedAt, { isStreamer, deferredDbChrome: true });

  return (
    // Dashboard 配下の client component は、この provider の list だけを参照する。
    // ここを root layout の provider に任せると全 dashboard ページで root の
    // 5 namespace しか見えず、dashboard 用 namespace が missing になる。
    <NextIntlClientProvider messages={pick(messages, DASHBOARD_CLIENT_NAMESPACES)}>
      {/* MaintenanceStatusProvider を Header 含めダッシュボード全体で共有する。
          Header自体は書き込みを行わないが、Providerをこの階層に置くことで
          ダッシュボード配下のどのページ・どのコンポーネントからも
          useMaintenanceStatus() で同じ1系統のpolling結果を参照できる
          （書き込みボタンごとの個別fetchを避ける設計。詳細は
          MaintenanceStatusProvider.tsx のコメント参照）。 */}
      <MaintenanceStatusProvider>
        {/* 共通警告とsettings内CTAでOAuth state発行を競合させないよう、
            dashboard全体を1つの再認証single-flight境界に置く。 */}
        <ChatReauthorizationProvider>
          <div className="min-h-screen bg-gray-900">
            <Header
              session={session}
              unreadAnnouncementsBadge={
                <Suspense fallback={null}>
                  <DeferredUnreadAnnouncementsBadge twitchUserId={session.twitchUserId} />
                </Suspense>
              }
            />

            <div className="dashboard-container py-4 sm:py-6">
              {/* メンテナンスバナー: read-only中であることをダッシュボード全体で常時表示 */}
              <MaintenanceBanner />

              {/* チャット通知が有効なのに実効送信手段がない場合の非dismissable警告。
                  視聴者には配信設定がないためDB照会自体を行わず、配信者でも
                  Suspense の内側で解決して shell の初期描画を待たせない。 */}
              {isStreamer && (
                <Suspense fallback={null}>
                  <DeferredChatDeliveryWarning twitchUserId={session.twitchUserId} />
                </Suspense>
              )}
              {/* 英語表示なのに通知言語が未保存の配信者を自動で同期する（表示は無い）。 */}
              {isStreamer && (
                <Suspense fallback={null}>
                  <DeferredChatLocaleAutoSync twitchUserId={session.twitchUserId} />
                </Suspense>
              )}

              {/* ナビゲーションは DashboardShell がサイドバー（lg以上）と
                  ドロワー（lg未満）を切り替える。バナーはナビ・本文の外側に
                  残し、画面幅やドロワーの開閉に関係なく常に読めるようにする。 */}
              <DashboardShell
                nav={
                  <DashboardNav
                    isStreamer={isStreamer}
                    supporterItem={
                      <Suspense fallback={null}>
                        <DeferredSupporterNavItem twitchUserId={session.twitchUserId} />
                      </Suspense>
                    }
                  />
                }
              >
                {/* Page content */}
                {/* ページコンテンツ */}
                <main>{children}</main>
              </DashboardShell>
            </div>
          </div>
        </ChatReauthorizationProvider>
      </MaintenanceStatusProvider>
    </NextIntlClientProvider>
  );
}
