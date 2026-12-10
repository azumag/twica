import Link from "next/link";
import { getTranslations } from "next-intl/server";
import { VOTE_CAMPAIGN_CONFIG } from "@/lib/constants";
import { shouldShowVoteCampaign } from "@/lib/storage-db";
import { getUnreadAnnouncements } from "@/lib/announcements";
import { getStorageUsageForDisplay, formatBytes } from "@/lib/storage-usage";
import { logger } from "@/lib/logger.server";
import VoteCampaignButton from "@/components/VoteCampaignButton";
import AnnouncementBanner from "@/components/AnnouncementBanner";

/**
 * Deferred unread-announcement banner for the dashboard overview.
 * ダッシュボード概要用に遅延描画する未読お知らせバナー。
 *
 * Announcements are auxiliary UI. Keeping this query in its own async Server
 * Component prevents announcement DB latency from delaying collection stats and
 * recent cards, which are the primary content users expect to see first.
 * お知らせは補助UIである。このクエリを独立した async Server Component に置き、
 * announcement DB の遅延でコレクション統計や最近のカード（本来の主コンテンツ）が
 * 遅れないようにする。
 */
export async function DeferredAnnouncementBannerSection({ twitchUserId }: { twitchUserId: string }) {
  const unreadAnnouncements = await getUnreadAnnouncements(twitchUserId);
  if (unreadAnnouncements.length === 0) return null;
  return <AnnouncementBanner announcements={unreadAnnouncements} />;
}

/**
 * Deferred vote-campaign entry point.
 * 遅延描画する投票キャンペーン導線。
 *
 * A campaign DB failure must not replace the whole dashboard with an error after
 * the main content has already streamed, so this optional section degrades to null.
 * キャンペーンDBの失敗で、ストリーミング済みの主コンテンツごとダッシュボードを
 * エラーへ置き換えてはいけないため、この任意セクションは null へ縮退する。
 */
export async function DeferredVoteCampaignSection({ twitchUserId }: { twitchUserId: string }) {
  let showVoteCampaign: boolean;
  try {
    // try/catch が守るのは DB 問い合わせだけに限定する。JSX construction を
    // catch 内へ置くとレンダリング例外まで捕捉したように見えるため、React の
    // error-boundary 規約に従ってコンポーネント生成は try の外へ出す。
    showVoteCampaign = await shouldShowVoteCampaign(twitchUserId);
  } catch (error) {
    logger.warn("[Dashboard] Failed to load vote campaign state:", error);
    return null;
  }
  return <VoteCampaignButton visible={showVoteCampaign} bonusMb={VOTE_CAMPAIGN_CONFIG.BONUS_MB} />;
}

/**
 * Deferred storage-over-limit warning.
 * 遅延描画するストレージ容量超過警告。
 *
 * The warning uses getStorageUsageForDisplay(), not getStorageUsage(). The latter
 * intentionally revalidates Twitch subscription state for upload enforcement and
 * can wait on external OAuth/Helix calls; that cost is correct for writes but not
 * for first paint of a read-only dashboard warning.
 * この警告は getStorageUsage() ではなく getStorageUsageForDisplay() を使う。
 * 通常の getStorageUsage() はアップロード制限のため Twitch サブスク状態を再検証し、
 * 外部 OAuth/Helix 呼び出しを待つことがある。そのコストは書き込み経路では
 * 正当だが、読み取り専用のダッシュボード警告の初回表示には適さない。
 */
export async function DeferredStorageWarningSection({ twitchUserId }: { twitchUserId: string }) {
  const [t, tCommon, storageUsage] = await Promise.all([
    getTranslations("dashboard"),
    getTranslations("common"),
    getStorageUsageForDisplay(twitchUserId),
  ]);
  if (!storageUsage?.planOverLimit) return null;

  return (
    <div className="mb-6 rounded-lg bg-red-500/10 border border-red-500/30 p-4">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="font-semibold text-red-300">
            {t("overview.storageOverLimit")}
          </p>
          <p className="mt-1 text-sm text-red-400/80">
            {t("overview.storageOverLimitDescription")}
          </p>
          <p className="mt-2 text-xs text-gray-400">
            {t("overview.storageUsage", {
              usage: formatBytes(storageUsage.userUsage),
              limit: formatBytes(storageUsage.userLimitBytes),
            })}
          </p>
          <Link
            href="/plans"
            className="mt-2 inline-block text-xs text-purple-400 hover:text-purple-300 underline"
          >
            {tCommon("supportPlanInfo")}
          </Link>
        </div>
        <Link
          href="/dashboard/cards"
          className="shrink-0 rounded-lg bg-red-600/20 px-3 py-1.5 text-sm text-red-300 hover:bg-red-600/30 transition-colors"
        >
          {t("overview.manageCards")}
        </Link>
      </div>
    </div>
  );
}
