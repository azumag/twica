import { redirect } from "next/navigation";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { getStreamerData } from "@/lib/dashboard-data";
import { getCustomBotAccountDisplayForStreamer } from "@/lib/twitch/token-manager";
import { shouldShowVoteCampaign } from "@/lib/storage-db";
import { getUserPlan } from "@/lib/plan";
import { normalizeGachaSoundRules } from "@/lib/gacha-sound-rules";
import SettingsLayout from "@/components/SettingsLayout";
import { getChatDeliveryCapability } from "@/lib/twitch/chat-delivery-capability";
import { createOverlayPresenceToken } from "@/lib/overlay-realtime/presence-token";
// Issue #1994: メイン報酬の複数パック割り当て（channel_point_pack_names）。
// 列欠落（migration未適用のデプロイ窓）では旧単一列だけで解決する。
import { getDb } from "@/lib/db/client";
import { streamerChannelPointPackBindings } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { isMissingChannelPointPackNamesColumnError } from "@/lib/collections/collection-existence";
import { resolveEffectiveRewardPackNames } from "@/lib/validation/collection-name";

// Note: Page is automatically dynamic due to cookies() usage in getSession()
// cookies()使用により自動的に動的ページになるため、force-dynamicは不要

/**
 * Issue #1994: メイン報酬の実効パック割り当て（channel_point_pack_names +
 * channel_point_collection_name の旧列ミラーから解決）を読む。
 * 狭い定義で1行だけ読み、42703（列未デプロイ）は旧列へフォールバックする。
 * 列欠落以外のエラー（一過性障害等）は縮退値に倒さず伝播させる — 複数パック
 * 割り当てが旧列1件に縮退表示され、保存時に実データが縮むのを防ぐため
 * （settings API の現在値読み取りと同じ fail-fast 方針。Issue #1996）。
 */
async function loadChannelPointCollectionNames(
  streamerId: string,
  legacyCollectionName: string | null
): Promise<string[]> {
  try {
    const { db } = await getDb();
    const rows = await db
      .select({
        channel_point_pack_names:
          streamerChannelPointPackBindings.channel_point_pack_names,
      })
      .from(streamerChannelPointPackBindings)
      .where(eq(streamerChannelPointPackBindings.id, streamerId))
      .limit(1);
    return resolveEffectiveRewardPackNames(
      rows[0]?.channel_point_pack_names,
      legacyCollectionName,
    );
  } catch (error) {
    if (!isMissingChannelPointPackNamesColumnError(error)) throw error;
    return resolveEffectiveRewardPackNames(undefined, legacyCollectionName);
  }
}

/**
 * Settings page for streamers
 * 配信者向け設定ページ
 *
 * UX: Progressive disclosure with two modes.
 * - Simple = quick-start 2-step layout (OBS URL + reward picker compact)
 * - Advanced = sidebar nav with one section visible at a time
 * 既存ユーザーで詳細機能が有効化済みの場合は初期モードを "advanced" にして、
 * 設定が消えたように見える混乱を避ける。localStorage の選択が優先。
 */
export default async function SettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ section?: string | string[] }>;
}) {
  const session = await getSession();
  if (!session) redirect("/");

  const isStreamer = canUseStreamerFeatures(session);
  if (!isStreamer) redirect("/dashboard");

  const [streamerData, showVoteCampaign, plan] = await Promise.all([
    getStreamerData(session.twitchUserId),
    shouldShowVoteCampaign(session.twitchUserId),
    // Issue #554: カードパックのプルダウン表示制御用。dashboard/cards/page.tsx の
    // 既存パターン(plan !== "basic")を踏襲する。
    // Issue #176: ガチャ効果音ルールのプレミアムゲート判定にも同じ plan を利用する。
    getUserPlan(session.twitchUserId),
  ]);
  if (!streamerData) redirect("/dashboard");

  const presenceToken = await createOverlayPresenceToken(streamerData.streamer.id);

  // dashboard警告の副CTAだけを許可する固定allowlist。任意文字列をclientの
  // active sectionへ渡さず、未知値は従来どおりoverlay初期表示へ戻す。
  const requestedSection = (await searchParams).section === "announcement"
    ? "announcement" as const
    : undefined;

  const [botAccount, chatDeliveryCapability, channelPointCollectionNames] = await Promise.all([
    getCustomBotAccountDisplayForStreamer(streamerData.streamer.id),
    // dashboard layoutと同じtwitchUserIdで呼ぶためReact cacheが効き、設定ページ
    // 固有のDB I/O追加は発生せず、helper自体も外部Twitch APIを呼ばない。
    getChatDeliveryCapability(session.twitchUserId),
    // Issue #1996 (任意8): JSX 内のインライン IIFE で行っていた DB 読み取りを
    // 他のデータ取得と同じく Promise.all へ移す。42703 以外のエラーは
    // streamerData 取得と同様にページ全体のエラーへ伝播させる。
    loadChannelPointCollectionNames(
      streamerData.streamer.id,
      streamerData.streamer.channel_point_collection_name
    ),
  ]);

  // Issue #638(回帰): gacha_sound_enabled は PR #595 F1 で「有効なcatch-all
  // ルールがある場合のみtrue」を返す互換ミラーに変更されたため、レアリティ別・
  // 報酬別ルールしか設定していない配信者はこの条件だけでは検知できず、
  // 既に効果音を使っているのに初期モードが simple に戻ってしまう。
  // 実際に有効なルールが1件でもあれば「詳細設定を使用中」とみなす条件を追加する。
  const hasEnabledGachaSoundRule = normalizeGachaSoundRules(streamerData.streamer.gacha_sound_rules)
    .some((rule) => rule.enabled);

  // コレクション公開設定(show_unowned_*)とカードトレード設定は /dashboard/account へ
  // 移動済みで、このページの Advanced セクションには存在しない。それらを「詳細設定を
  // 使用中」の判定に含めると、移動先の無い設定のために Advanced が初期表示される
  // 不整合になるため、ここでは見ない。
  const hasAdvancedSettingsInUse =
    Boolean(streamerData.streamer.gacha_sound_enabled) ||
    hasEnabledGachaSoundRule ||
    Boolean(streamerData.streamer.chat_announcement_enabled) ||
    // Issue #738/#740: /live掲載またはランキング上のチャネル表示がONなら使用中とみなす
    Boolean(streamerData.streamer.publish_live_status) ||
    Boolean(streamerData.streamer.publish_stats);

  return (
    <SettingsLayout
      streamerId={streamerData.streamer.id}
      presenceToken={presenceToken}
      plan={plan}
      baseUrl={process.env.NEXT_PUBLIC_APP_URL || ""}
      cards={streamerData.cards}
      showVoteCampaign={showVoteCampaign}
      botAccount={botAccount}
      channelPoint={{
        rewardId: streamerData.streamer.channel_point_reward_id,
        rewardName: streamerData.streamer.channel_point_reward_name,
        collectionName: streamerData.streamer.channel_point_collection_name ?? null,
        collectionNames: channelPointCollectionNames,
      }}
      gachaSound={{
        soundUrl: streamerData.streamer.gacha_sound_url ?? null,
        soundEnabled: streamerData.streamer.gacha_sound_enabled ?? false,
        soundRules: streamerData.streamer.gacha_sound_rules,
      }}
      chatAnnouncement={{
        enabled: streamerData.streamer.chat_announcement_enabled ?? false,
        // capability query失敗時は送信可否が「不明」であり「不足」ではない。
        // canSendChatからclient側で再計算せず、server helperが確定した警告判定を
        // そのまま渡すことで、dashboard bannerとsettings sidebarを一致させる。
        needsAttention: chatDeliveryCapability.needsAttention,
        template: streamerData.streamer.chat_announcement_template ?? null,
        multiTemplate: streamerData.streamer.chat_announcement_multi_template ?? null,
      }}
      liveDirectory={{
        publishLiveStatus: streamerData.streamer.publish_live_status ?? false,
        publishStats: streamerData.streamer.publish_stats ?? false,
      }}
      cardPacks={{
        // canManage=false によるパックselectの非表示/disabled は progressive
        // disclosure / アップセル導線としての「UX」であり、セキュリティ境界では
        // ない。サーバー側 (/api/streamer/settings) は意図的に既存パックの
        // 紐付け(選択)をプランでゲートしない — #553 の確立済み設計のとおり、
        // ゲート対象は「新規パック名の登録」のみ(理由は src/lib/plan-gate.ts 参照)。
        // basicユーザーがAPIを直接叩いて紐付けても、パック登録自体ができない
        // 以上、実質的な価値流出はない。
        canManage: plan !== "basic",
        // 列未デプロイのデプロイ窓では実行時に undefined になり得るため `?? null` でフォールバック。
        defaultPackName: streamerData.streamer.default_card_pack_name ?? null,
      }}
      guaranteeContext={{
        customRarities: streamerData.streamer.custom_rarities ?? [],
        rarityWeights: streamerData.streamer.rarity_weights ?? null,
        rarityWeightsScope: streamerData.streamer.rarity_weights_scope ?? null,
        packRarityWeights: streamerData.streamer.pack_rarity_weights ?? null,
      }}
      initialModeHint={hasAdvancedSettingsInUse ? "advanced" : "simple"}
      initialSectionId={requestedSection}
    />
  );
}
