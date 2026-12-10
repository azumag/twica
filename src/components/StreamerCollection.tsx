import PackCompletionRewards from './PackCompletionRewards';
import type { CompletionRewardView } from '@/lib/pack-completion-reward';
import Image from "next/image";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import Stats from "./Stats";
import SortedCardGrid from "./SortedCardGrid";
import CollectionProgress from "./CollectionProgress";
import CollectionPackFilter from "./CollectionPackFilter";
import type { CollectionPackDisplay } from "./CollectionPackFilter";
import type { Streamer, Card } from "@/types/database";
import type { AlbumDefaultView, AlbumGridSizeMap } from "@/lib/collection-album";
import { CARD_EXCHANGE_UI_VISIBLE, CARD_TRADE_UI_VISIBLE } from "@/lib/constants";
import {
  HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY,
  type UnownedCardItemVisibility,
} from "@/lib/unowned-card-visibility";

export interface StreamerCollectionCard extends Card {
  count: number;
  isOwned: boolean;
  collectionNumber?: number;
  isCompletionReward?: boolean;
  // Issue #1782: 被りカードの表示段階（0 = 表示しない）。
  // Duplicate-card display tier resolved from the streamer's thresholds.
  duplicateTier?: number;
}

interface StreamerCollectionProps {
  completionRewards?: CompletionRewardView[];
  streamer: Streamer;
  cards: StreamerCollectionCard[];
  stats: {
    total: number;
    unique: number;
    legendary: number;
    epic: number;
    rare: number;
    common: number;
    // カスタムレアリティ別の所持ユニーク数（デフォルト4種以外）。
    // 後方互換のため optional（Stats 側で `?? []` ガード）。
    customRarities?: { rarity: string; count: number }[];
  };
  progress: {
    owned: number;
    total: number;
  };
  visibleCardTypes: number;
  // 過去のコンプリート達成履歴（デフォルト空配列で後方互換）
  completionHistory?: { total_cards: number; completed_at: string }[];
  // 未所持カードの名前/画像/説明を項目別に表示するか（Issue #2070 フォローアップ）。
  // ページ側が resolveUnownedCardVisibility で解決し、非公開項目の実値は
  // RSC ペイロードへ載せる前に落としている。ここは表示上のマスクだけを担う。
  // Per-item visibility for unowned cards. Actual private values are stripped
  // server-side before this component receives the cards.
  unownedCardVisibility?: UnownedCardItemVisibility;
  // パック絞り込みタブに表示するパック一覧 (Issue #557)。空配列（デフォルト）
  // のときはフィルタUIを一切出さず従来表示のまま（名前付きパック未使用の
  // 配信者では見た目・挙動とも完全に不変）。
  // Pack filter tabs. Empty (default) = no filter UI, legacy layout untouched.
  packs?: CollectionPackDisplay[];
  // #726: the channel allows card trading (streamers.trade_enabled). Only then
  // is the "Trade" entry point shown; the board itself re-checks the gate.
  tradeEnabled?: boolean;
  // 公式交換所に有効なルールがある(tasks/plans/card-exchange-shop.md §6.2)。
  // CARD_EXCHANGE_UI_VISIBLE と両方が true のときだけ「交換所」の入口を出す。
  exchangeAvailable?: boolean;
  // #1765 フォローアップ: 配信者がコレクション(パック)ごとに指定した
  // アルバムの並び N（スコープキー → N）と、ページの初期表示モード。
  // Streamer-configured per-pack album grid sizes + the collection page's
  // default view mode.
  albumGridSizes?: AlbumGridSizeMap;
  albumDefaultView?: AlbumDefaultView;
}

/**
 * Streamer Collection Component (Server Component)
 * Displays user's card collection for a specific streamer
 * 配信者別コレクションコンポーネント（サーバーコンポーネント）
 * 特定の配信者のユーザーカードコレクションを表示
 */
export default async function StreamerCollection({
  streamer,
  cards,
  stats,
  progress,
  visibleCardTypes,
  completionHistory = [],
  unownedCardVisibility = HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY,
  packs = [],
  completionRewards = [],
  tradeEnabled = false,
  exchangeAvailable = false,
  albumGridSizes,
  albumDefaultView,
}: StreamerCollectionProps) {
  const t = await getTranslations("collection");
  const tStreamer = await getTranslations("streamerCollection");
  const tCommon = await getTranslations("common");
  const tCardManager = await getTranslations("cardManager");

  // SortedCardGrid 向けのシリアライズ済み翻訳。従来表示とパックフィルタ表示の
  // 両方でグリッドを描画するため、1回だけ組み立てて共有する。
  // Pass template strings instead of functions (Server -> Client serialization)
  // 関数ではなくテンプレート文字列を渡す（サーバー→クライアントのシリアライズ用）
  const tReward = await getTranslations("packCompletionReward");
  // Issue #1806: トレード導線は CARD_TRADE_UI_VISIBLE=false の間描画されないため、
  // 非表示中は「描画しないUI」の翻訳名前空間を実行時に要求しない。
  // （将来 messages から trade を外してもコレクション画面が落ちないようにする）
  const tTrade = CARD_TRADE_UI_VISIBLE
    ? await getTranslations("trade")
    : null;
  // 交換所の入口も同じく、非表示の間は翻訳を要求しない。
  const tExchange = CARD_EXCHANGE_UI_VISIBLE
    ? await getTranslations("cardExchange.shop")
    : null;
  const gridTranslations = {
    completionRewardStatus: tReward("rewardBadge"),
    cardCountTemplate: t("cardCount", { count: "{count}" }),
    noImage: tCommon("noImage"),
    unownedCard: t("unownedCard"),
    inactiveStatus: tCardManager("status.paused"),
    cardNumberTemplate: t("cardNumber"),
    // Issue #1782: 被りカードの表示段階バッジ。{tier} は段階番号で置換する。
    duplicateTierBadgeTemplate: t("duplicateTier.badge", { tier: "{tier}" }),
    unownedStatus: t("unownedStatus"),
    sortLabel: t("sort.label"),
    sortByNumber: t("sort.number"),
    sortByRarity: t("sort.rarity"),
    // #1765: アルバム表示（画像のみ・N×N）の翻訳。
    // {page}/{total}/{number}/{size} は ICU に食われないよう、既存の cardCount と
    // 同じく置換用トークンを引数として渡して文字列を組み立てる。
    album: {
      viewLabel: t("album.viewLabel"),
      gridView: t("album.gridView"),
      albumView: t("album.albumView"),
      gridSizeLabel: t("album.gridSizeLabel"),
      gridSizeOption: t("album.gridSizeOption", { size: "{size}" }),
      pageIndicator: t("album.pageIndicator", { page: "{page}", total: "{total}" }),
      prevPage: t("album.prevPage"),
      nextPage: t("album.nextPage"),
      emptySlot: t("album.emptySlot"),
      cardPosition: t("album.cardPosition", { number: "{number}" }),
    },
  };

  return (
    <div className="min-h-screen bg-gray-900 p-4 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-7xl">
        {completionRewards.length > 0 && <PackCompletionRewards rewards={completionRewards} defaultPackName={streamer.default_card_pack_name ?? tReward("defaultPack")} />}
        {/* Header with streamer info */}
        {/* 配信者情報付きヘッダー */}
        {/* 入口ボタンが2つ並ぶことがあるので、狭い幅ではボタンを次の行へ折り返す
            (見出しは basis-40 より狭くしない)。 */}
        <div className="mb-6 flex flex-wrap items-center gap-4">
          {streamer.twitch_profile_image_url && (
            // unoptimized: Twitch CDNから取得済みの画像のため、Vercel Image Transformationsをスキップしてコスト削減
            <Image
              src={streamer.twitch_profile_image_url}
              alt={streamer.twitch_display_name}
              width={64}
              height={64}
              className="h-16 w-16 rounded-full"
              unoptimized
            />
          )}
          <div className="min-w-0 flex-1 basis-40">
            <h1 className="text-2xl font-bold text-white">
              {tStreamer("title", { streamerName: streamer.twitch_display_name })}
            </h1>
            <p className="text-gray-400">
              {t("cardTypes", { count: visibleCardTypes })}
            </p>
          </div>
          {/* #726: trade_enabled 時のみトレードボードへの導線を表示。
              #715 の一般公開準備中は CARD_TRADE_UI_VISIBLE=false で入口ごと隠す
              (直リンク /trade/[streamerId] の掲示板・応諾フローは維持)。
              preview 側の tradeEnabled prop（親ページが viewer / streamer 設定から算出）と
              main 側のゲート定数を AND し、どちらかが false なら表示しない。 */}
          {CARD_TRADE_UI_VISIBLE && tradeEnabled && (
            <Link
              href={`/trade/${streamer.id}`}
              className="shrink-0 rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700"
            >
              {tTrade?.("collectionTradeButton")}
            </Link>
          )}
          {/* 公式交換所の入口。公開前(CARD_EXCHANGE_UI_VISIBLE=false)は描画しない。 */}
          {CARD_EXCHANGE_UI_VISIBLE && exchangeAvailable && (
            <Link
              href={`/collection/${streamer.id}/exchange`}
              className="shrink-0 rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700"
            >
              {tExchange?.("entryButton")}
            </Link>
          )}
        </div>

        {/* Stats */}
        {/* #1783: 配信者がカスタムレアリティごとに設定した表示スタイル。列が未デプロイの
            環境では undefined になり、各所で従来色へフォールバックする。 */}
        <Stats stats={stats} rarityStyles={streamer.rarity_styles} />

        {packs.length > 0 ? (
          // Issue #557: 名前付きパックがある場合はパック絞り込みUI。
          // 進捗表示とグリッドは選択スコープに応じてクライアント側で切り替わる
          // （「すべて」選択時は下の従来表示と同一の入力になる）。
          <CollectionPackFilter
            cards={cards}
            streamerId={streamer.id}
            unownedCardVisibility={unownedCardVisibility}
            overallProgress={progress}
            overallCompletionHistory={completionHistory}
            packs={packs}
            gridTranslations={gridTranslations}
            rarityStyles={streamer.rarity_styles}
            albumGridSizes={albumGridSizes}
            albumDefaultView={albumDefaultView}
          />
        ) : (
          <>
            <CollectionProgress owned={progress.owned} total={progress.total} completionHistory={completionHistory} />

            {/* Cards */}
            {/* カード一覧 */}
            {cards.length === 0 ? (
              <div className="rounded-xl bg-gray-800 p-8 text-center">
                <p className="text-gray-400">
                  {tStreamer("empty.line1")}
                  <br />
                  {tStreamer("empty.line2")}
                </p>
              </div>
            ) : (
              // SortedCardGrid: 全カード統一サイズ（正方形 + object-cover）のグリッド表示
              // レアリティ順はサーバーサイドで事前ソート済み
              <SortedCardGrid
                cards={cards}
                streamerId={streamer.id}
                unownedCardVisibility={unownedCardVisibility}
                translations={gridTranslations}
                albumGridSizes={albumGridSizes}
                albumDefaultView={albumDefaultView}
                rarityStyles={streamer.rarity_styles}
              />
            )}
          </>
        )}

        {/* Back link to full collection */}
        {/* フルコレクションへの戻りリンク */}
        <div className="mt-8 text-center">
          <Link
            href="/dashboard/collection"
            className="text-purple-400 hover:text-purple-300 transition-colors"
          >
            {tStreamer("viewFullCollection")}
          </Link>
        </div>
      </div>
    </div>
  );
}
