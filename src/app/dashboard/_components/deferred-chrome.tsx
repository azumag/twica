import { getUnreadAnnouncements } from "@/lib/announcements";
import { getUserPlanSnapshot } from "@/lib/plan";
import { UnreadAnnouncementCountBadge } from "@/components/Header";
import { DashboardInquiriesNavItem } from "@/components/DashboardNav";
import ChatDeliveryWarning from "@/components/ChatDeliveryWarning";
import { getChatDeliveryCapability } from "@/lib/twitch/chat-delivery-capability";

/**
 * Resolve the unread-announcements count independently from the header chrome.
 * ヘッダー骨格とは独立して未読お知らせ数を解決する。
 *
 * The query is intentionally inside this async Server Component rather than in
 * DashboardLayout. React can therefore stream the fixed-size header first and
 * fill only this absolutely positioned badge when the DB answer arrives.
 * このクエリを DashboardLayout ではなく async Server Component 内へ置くことで、
 * React は固定サイズのヘッダーを先にストリーミングし、DB応答後に absolute 配置の
 * バッジだけを埋められる。バッジはヘッダー高さを変えないため fallback は null でよい。
 */
export async function DeferredUnreadAnnouncementsBadge({ twitchUserId }: { twitchUserId: string }) {
  const unreadAnnouncements = await getUnreadAnnouncements(twitchUserId);
  return <UnreadAnnouncementCountBadge count={unreadAnnouncements.length} />;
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
  return <DashboardInquiriesNavItem />;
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
