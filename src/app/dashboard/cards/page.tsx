import { redirect } from "next/navigation";
import dynamic from "next/dynamic";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { getStreamerData } from "@/lib/dashboard-data";
import { listNonWantableCardIds } from "@/lib/card-trade-wantable";
import { listCardExchangeInputCardIds } from "@/lib/card-exchange/streamer-rules";
import { CARD_EXCHANGE_UI_VISIBLE } from "@/lib/constants";
import { getUserPlan, PLAN_MAX_IMAGE_WIDTH, PLAN_AVAILABLE_WIDTHS, PLAN_MAX_UPLOAD_SIZE } from "@/lib/plan";
import type { Card } from "@/types/database";

const CardManager = dynamic(() => import("@/components/CardManager"), {
  loading: () => (
    <div className="rounded-lg border border-gray-700 bg-gray-800 p-6 text-sm text-gray-400">
      Loading cards...
    </div>
  ),
});

// Note: Page is automatically dynamic due to cookies() usage in getSession()
// cookies()使用により自動的に動的ページになるため、force-dynamicは不要

/**
 * Card management page for streamers
 * All cards are loaded server-side, with client-side sorting/filtering
 * 配信者向けカード管理ページ
 * 全カードはサーバーサイドで読み込み、クライアントサイドで並び替え/フィルタリング
 */
export default async function CardsPage() {
  const session = await getSession();

  // Session check is handled by layout, but double-check for safety
  // セッションチェックはレイアウトで行われるが、安全のため再確認
  if (!session) {
    redirect("/");
  }

  // Redirect non-streamers to main dashboard
  // 非配信者はメインダッシュボードにリダイレクト
  const isStreamer = canUseStreamerFeatures(session);
  if (!isStreamer) {
    redirect("/dashboard");
  }

  // Fetch streamer data (cards will be loaded via client-side API)
  // 配信者データを取得（カードはクライアントサイドAPIで読み込み）
  const streamerData = await getStreamerData(session.twitchUserId);

  if (!streamerData) {
    redirect("/dashboard");
  }

  // Pass all cards from server (no pagination)
  // サーバーから全カードを渡す（ページネーションなし）
  const initialCards = streamerData.cards as Card[];

  // プランに応じた最大画像幅を取得
  // Issue #1790: 「求めるカードに指定できない」カードの id も並行して読む。
  // getStreamerData のカード行は cards 本体の無指定 select でこの列を含まない
  // （src/lib/db/schema.ts の cardTradeSettings 参照）。
  // 公式交換所の入力に使っているカードは、編集フォームの発行上限欄で注記する
  // （tasks/plans/card-exchange-shop.md §3.1）。公開前は読まない。
  const [plan, nonWantableCardIds, exchangeInputCardIds] = await Promise.all([
    getUserPlan(session.twitchUserId),
    listNonWantableCardIds(streamerData.streamer.id),
    CARD_EXCHANGE_UI_VISIBLE
      ? listCardExchangeInputCardIds(streamerData.streamer.id)
      : [],
  ]);
  const maxImageWidth = PLAN_MAX_IMAGE_WIDTH[plan];
  const availableWidths = PLAN_AVAILABLE_WIDTHS[plan];
  // Issue #269再設計: 新規カードパック名の登録(パック管理モーダルでの追加)
  // にのみプランが必要。既存パックの選択・解除はゲート対象外。
  const isPremium = plan !== "basic";
  const maxUploadSize = PLAN_MAX_UPLOAD_SIZE[plan];

  return (
    <CardManager
      streamerId={streamerData.streamer.id}
      initialCards={initialCards}
      initialNonWantableCardIds={[...nonWantableCardIds]}
      exchangeInputCardIds={exchangeInputCardIds}
      initialRarityWeights={streamerData.streamer.rarity_weights}
      initialCustomRarities={streamerData.streamer.custom_rarities ?? []}
      // Issue #1783: カスタムレアリティの表示スタイル。列未デプロイのデプロイ窓では
      // undefined になり得るため `?? {}`（= 全レアリティ既定表示）へ倒す。
      initialRarityStyles={streamerData.streamer.rarity_styles ?? {}}
      initialCardPackNames={streamerData.streamer.card_pack_names ?? []}
      // Issue #554: 移行期データや縮退fixtureではundefinedになり得るため、
      // `?? null`で汎用ラベル表示へ安全にフォールバックする。
      initialDefaultPackName={streamerData.streamer.default_card_pack_name ?? null}
      // Issue #580(#576 フェーズ3): 列未デプロイのデプロイ窓では実行時に
      // undefined になり得るため、`?? 'global'`/`?? null` で安全側(グローバル
      // 配分/上書きなし)にフォールバックする(card_pack_names等と同じ方針)。
      initialRarityWeightsScope={streamerData.streamer.rarity_weights_scope ?? "global"}
      initialPackRarityWeights={streamerData.streamer.pack_rarity_weights ?? null}
      viewMode="list"
      showViewToggle={true}
      maxImageWidth={maxImageWidth}
      availableWidths={availableWidths}
      isPremium={isPremium}
      maxUploadSize={maxUploadSize}
    />
  );
}
