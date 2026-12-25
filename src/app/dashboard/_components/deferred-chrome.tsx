import { getLocale } from "next-intl/server";
import { eq } from "drizzle-orm";
import { getUnreadCounts, getUnreadInquiryReplies } from "@/lib/inquiry-replies";
import { getUserPlanSnapshot } from "@/lib/plan";
import { UnreadAnnouncementCountBadge } from "@/components/Header";
import { DashboardInquiriesNavItem } from "@/components/DashboardNav";
import ChatDeliveryWarning from "@/components/ChatDeliveryWarning";
import ChatLocaleAutoSync from "@/components/ChatLocaleAutoSync";
import { getChatDeliveryCapability } from "@/lib/twitch/chat-delivery-capability";
import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { isPgMissingNamedColumnError } from "@/lib/db/errors";
import { streamerChatLocale } from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";

/**
 * Resolve the unread count (announcements + inquiry replies) independently from the header chrome.
 * ヘッダー骨格とは独立して未読数（お知らせ + お問い合わせへの返信）を解決する。
 *
 * The query is intentionally inside this async Server Component rather than in
 * DashboardLayout. React can therefore stream the fixed-size header first and
 * fill only this absolutely positioned badge when the DB answer arrives.
 * このクエリを DashboardLayout ではなく async Server Component 内へ置くことで、
 * React は固定サイズのヘッダーを先にストリーミングし、DB応答後に absolute 配置の
 * バッジだけを埋められる。バッジはヘッダー高さを変えないため fallback は null でよい。
 */
export async function DeferredUnreadAnnouncementsBadge({ twitchUserId }: { twitchUserId: string }) {
  const unread = await getUnreadCounts(twitchUserId);
  return <UnreadAnnouncementCountBadge count={unread.total} />;
}

/**
 * Resolve supporter navigation independently from the stable navigation items.
 * 固定ナビゲーション項目とは独立して支援者向け項目を解決する。
 *
 * getUserPlanSnapshot() reads only license/subscriber state already stored in DB
 * and never revalidates Twitch OAuth/Helix state on the render path. Rendering the
 * single conditional item here lets the rest of the sidebar stream immediately.
 * getUserPlanSnapshot() は DB保存済みのライセンス/サブスク状態だけを読み、描画経路で
 * Twitch OAuth/Helix の再検証を行わない。条件付きの1項目だけをここで描くことで、
 * サイドバーの主要項目を即座にストリーミングできる。
 */
export async function DeferredSupporterNavItem({ twitchUserId }: { twitchUserId: string }) {
  const plan = await getUserPlanSnapshot(twitchUserId);
  if (plan === "basic") return null;
  const replies = await getUnreadInquiryReplies(twitchUserId);
  return <DashboardInquiriesNavItem unreadCount={replies.length} />;
}

/**
 * Resolve the chat-delivery warning independently from the dashboard shell.
 * ダッシュボード骨格とは独立してチャット送信警告を解決する。
 *
 * This helper performs two DB reads in the worst case. Keeping those reads behind
 * a Suspense boundary prevents an auxiliary warning from blocking Header, Nav,
 * loading.tsx, or the page's main content. The banner is conditional and optional,
 * so a null fallback is less disruptive than reserving permanent skeleton space.
 * この helper は最悪2回のDB読み取りを行う。Suspense 境界の内側へ置くことで、
 * 補助警告が Header・Nav・loading.tsx・本文をブロックしないようにする。
 * バナーは条件付きの補助UIなので、恒久的なスケルトン領域を確保するより
 * null fallback の方が画面を乱さない。
 */
export async function DeferredChatDeliveryWarning({ twitchUserId }: { twitchUserId: string }) {
  const chatDeliveryCapability = await getChatDeliveryCapability(twitchUserId);
  return <ChatDeliveryWarning needsAttention={chatDeliveryCapability.needsAttention} />;
}

/**
 * 英語表示でダッシュボードを開いた配信者の言語が未保存なら、チャット通知用に自動保存する。
 *
 * streamers.locale の追加前から英語表示だった配信者は NULL のままで、チャット通知は
 * 日本語になる。言語ボタンの押し直しやログインし直しを求めずに同期するための部品。
 * - NULL は配送側で日本語として扱われるため、日本語表示では DB を読まず何もしない。
 * - 保存済み（ja / en）なら本人の選択を優先し、何もしない。
 * - 補助処理なので、読み取り失敗でダッシュボードを壊さない。列が無いデプロイ窓は
 *   想定内なので警告も出さない。
 */
export async function DeferredChatLocaleAutoSync({ twitchUserId }: { twitchUserId: string }) {
  if ((await getLocale()) !== "en") return null;
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ locale: streamerChatLocale.locale })
          .from(streamerChatLocale)
          .where(eq(streamerChatLocale.twitch_user_id, twitchUserId))
          .limit(1);
      },
      "dashboard chat locale lookup",
      { idempotent: true },
    );
    // 配信者行が無い場合も、保存先が無いので送らない。
    if (rows.length === 0 || rows[0].locale !== null) return null;
  } catch (error) {
    if (!isPgMissingNamedColumnError(error, ["locale"])) {
      logger.warn("Dashboard: chat locale lookup failed (ignored, best-effort)", { error });
    }
    return null;
  }
  return <ChatLocaleAutoSync locale="en" />;
}
