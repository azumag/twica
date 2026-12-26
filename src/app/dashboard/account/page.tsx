import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getSession, canUseStreamerFeatures } from "@/lib/session";
import { getUserPlan } from "@/lib/plan";
import { getTwitchSubRow } from "@/lib/user-data";
import { getStreamerCollectionSettings } from "@/lib/dashboard-data";
import { getTradeWantedRestrictionSettings } from "@/lib/trade-wanted-restrictions";
import {
  getDirectOfferShowName,
  getDirectOfferStreamerSettings,
} from "@/lib/trade-direct-offers";
import { getTradeUnownedDisplay } from "@/lib/trade-unowned-display";
import { displayFromVisibility } from "@/lib/unowned-card-visibility";
import { getCardExchangeRuleSettings } from "@/lib/card-exchange/streamer-rules";
import { LanguageSwitcherSettings } from "@/components/LanguageSwitcher";
import SupportPlanSection from "@/components/SupportPlanSection";
import TwitchSubCheckSection from "@/components/TwitchSubCheckSection";
import ChannelPointsAccessSection from "@/components/ChannelPointsAccessSection";
import UnownedDisplaySettings from "@/components/UnownedDisplaySettings";
import AlbumDisplaySettings from "@/components/AlbumDisplaySettings";
import DuplicateDisplayTierSettings from "@/components/DuplicateDisplayTierSettings";
import TradeSettings from "@/components/TradeSettings";
import {
  DirectOfferNameSetting,
  DirectOfferStreamerSettingsPanel,
} from "@/components/DirectOfferSettings";
import CardExchangeSettings from "@/components/CardExchangeSettings";
import {
  CARD_EXCHANGE_UI_VISIBLE,
  CARD_TRADE_UI_VISIBLE,
  DUPLICATE_DISPLAY_TIER_SETTINGS_UI_VISIBLE,
} from "@/lib/constants";

// Note: Page is automatically dynamic due to cookies() usage in getSession()
// cookies()使用により自動的に動的ページになるため、force-dynamicは不要

/**
 * Twitchサブスク情報をDBから取得するヘルパー
 * エラー時はnullを返し、呼び出し元のレンダリングをブロックしない
 *
 * users.twitch_has_sub のPlanetScale読み取りはuser-data.tsへ集約する。
 * getTwitchSubRow はクエリエラーを内部でnullへ縮退するため、このtry/catchは
 * getDb()自体の設定不備など、初期化例外に対する最終防御。
 */
async function getTwitchSubInfo(twitchUserId: string) {
  try {
    return await getTwitchSubRow(twitchUserId);
  } catch {
    return null;
  }
}

/**
 * User account settings page
 * ユーザーアカウント設定ページ
 */
export default async function AccountSettingsPage() {
  const t = await getTranslations("accountPage");
  const session = await getSession();

  if (!session) {
    redirect("/");
  }

  // コレクション公開設定・カードトレード設定は配信者向け。POST /api/streamer/settings が
  // 要求する条件(canUseStreamerFeatures)と同じ判定で出し分け、保存できない人には
  // 見せない。配信者行が無い場合(null)や取得失敗時も何も出さず、ページ全体は落とさない。
  const isStreamer = canUseStreamerFeatures(session);

  // プラン判定・Twitchサブスク情報・配信者設定の初期値取得を並列実行
  const [currentPlan, twitchSubInfo, collectionSettings] = await Promise.all([
    getUserPlan(session.twitchUserId),
    getTwitchSubInfo(session.twitchUserId),
    isStreamer ? getStreamerCollectionSettings(session.twitchUserId) : null,
  ]);

  // 交換対象の制限（配信者ごとの許可リスト）の初期値。トレード設定の一部なので
  // トレードUIを出すときだけ読む。取得に失敗しても null になるだけで、ページは落とさない。
  const tradeRestrictionSettings =
    CARD_TRADE_UI_VISIBLE && collectionSettings
      ? await getTradeWantedRestrictionSettings(collectionSettings.streamerId)
      : null;

  // オファー設定の初期値（20261224010000）。飾りではなく保存できる設定欄なので、読めなかった
  // とき（migration 適用前を含む）は既定値を見せず、欄ごと隠す。既定値のまま保存されて
  // 実際の設定を上書きするのを防ぐため。
  const [offerShowName, offerStreamerSettings, tradeUnownedDisplay] = CARD_TRADE_UI_VISIBLE
    ? await Promise.all([
        getDirectOfferShowName(session.twitchUserId).catch(() => null),
        collectionSettings
          ? getDirectOfferStreamerSettings(collectionSettings.streamerId).catch(() => null)
          : null,
        collectionSettings
          ? getTradeUnownedDisplay(collectionSettings.streamerId).catch(() => null)
          : null,
      ])
    : [null, null, null];

  // 公式交換所のルール設定の初期値。公開前(CARD_EXCHANGE_UI_VISIBLE=false)は読まない。
  // 取得に失敗した場合は null で、設定欄は「準備中」になる。
  const cardExchangeSettings =
    CARD_EXCHANGE_UI_VISIBLE && collectionSettings
      ? await getCardExchangeRuleSettings(collectionSettings.streamerId)
      : null;

  return (
    <div>
      {/* ページヘッダー */}
      <div className="mb-8">
        <h1 className="text-3xl font-bold text-white">{t("title")}</h1>
        <p className="mt-2 text-gray-400">{t("description")}</p>
      </div>

      {/* 設定セクション */}
      <div className="space-y-6">
        {/* 言語設定セクション */}
        <div className="rounded-xl bg-gray-800 p-6">
          <h2 className="mb-4 text-xl font-semibold text-white">
            {t("language.title")}
          </h2>
          <p className="mb-4 text-sm text-gray-400">
            {t("language.description")}
          </p>
          <LanguageSwitcherSettings />
        </div>

        {/* 支援セクション（コード入力） */}
        <SupportPlanSection currentPlan={currentPlan} />

        {/* Twitchサブスク確認セクション */}
        <TwitchSubCheckSection
          initialHasSub={twitchSubInfo?.twitch_has_sub === true}
        />

        {/* Channel Points利用可否確認・非Affiliate向け配信者機能オプトイン (#788) */}
        <ChannelPointsAccessSection
          broadcasterType={session.broadcasterType}
          initialEnabled={session.channelPointsEnabled === true}
        />

        {/* オファーの相手に名前を見せるか（全員向け・既定は匿名） */}
        {offerShowName !== null && <DirectOfferNameSetting initialShowName={offerShowName} />}

        {/* 配信者向け: コレクション公開設定とカードトレード設定 (#715 §6.7)
            配信設定(/dashboard/settings)ではなく視聴者向けコレクション/トレードの
            公開範囲に関わる設定のため、ユーザー設定側に置く。保存は既存の
            POST /api/streamer/settings のまま（トグルは重複させない）。 */}
        {collectionSettings && (
          <section
            aria-labelledby="collection-sharing-heading"
            className="space-y-6"
            data-testid="collection-sharing-section"
          >
            <div>
              <h2
                id="collection-sharing-heading"
                className="text-xl font-semibold text-white"
              >
                {t("collectionSharing.title")}
              </h2>
            </div>
            {/* 未所持カードの見せ方。画面ごとの設定を1か所に並べ、違いが見えるようにする。 */}
            <UnownedDisplaySettings
              streamerId={collectionSettings.streamerId}
              initialCollection={displayFromVisibility({
                show_unowned_cards: collectionSettings.showUnownedCards,
                show_unowned_card_name: collectionSettings.showUnownedCardName,
                show_unowned_card_image: collectionSettings.showUnownedCardImage,
              })}
              initialDescription={collectionSettings.showUnownedCardDescription}
              initialTrade={tradeUnownedDisplay}
              initialOffer={offerStreamerSettings?.cardDisplay ?? null}
              showExchange={CARD_EXCHANGE_UI_VISIBLE}
            />
            {/* #1765 フォローアップ: アルバム表示（並び N×N・初期表示）の
                コレクション(パック)別既定。公開設定と同じ保存経路を使う。 */}
            <AlbumDisplaySettings
              streamerId={collectionSettings.streamerId}
              packNames={collectionSettings.packNames}
              defaultPackName={collectionSettings.defaultPackName}
              currentAlbumGridSizes={collectionSettings.albumGridSizes}
              currentAlbumDefaultView={collectionSettings.albumDefaultView}
            />
            {/* Issue #1782: 被りカードの所有枚数に応じた表示段階。コレクションの
                見た目に関する設定なので公開設定と同じセクションに置き、保存経路も
                共通にする（設定経路を増やさない）。仕様の見直し中は
                DUPLICATE_DISPLAY_TIER_SETTINGS_UI_VISIBLE=false で設定欄だけを隠す
                （DB列・API・コンポーネントは維持。true に戻すだけで復帰する）。 */}
            {DUPLICATE_DISPLAY_TIER_SETTINGS_UI_VISIBLE && (
              <DuplicateDisplayTierSettings
                streamerId={collectionSettings.streamerId}
                rarities={collectionSettings.rarities}
                currentDuplicateDisplayTiers={collectionSettings.duplicateDisplayTiers}
              />
            )}
            {/* #715: カードトレードの入口UIは一般公開準備中のため
                CARD_TRADE_UI_VISIBLE=false の間は描画しない。main #1803 は
                /dashboard/settings のトレードセクションを同じ定数で隠したが、
                preview ではトレード設定がこのページへ移動済みのため、移動先にも
                同じゲートを掛けて「main では隠れているのに移動先では見える」
                不整合を防ぐ。設定値・API・ゲート判定は維持し、定数を true に
                戻すだけで復帰する。 */}
            {CARD_TRADE_UI_VISIBLE && (
              <TradeSettings
                streamerId={collectionSettings.streamerId}
                currentTradeEnabled={collectionSettings.tradeEnabled}
                currentCrossChannelTradeEnabled={collectionSettings.crossChannelTradeEnabled}
                restrictionSettings={tradeRestrictionSettings}
              />
            )}
            {/* オファー（既定はオフのオプトイン）。トレードの許可が前提なので直後に置く。 */}
            {offerStreamerSettings && (
              <DirectOfferStreamerSettingsPanel initialSettings={offerStreamerSettings} />
            )}
            {/* 公式交換所の交換ルール(tasks/plans/card-exchange-shop.md §6.1)。
                preview で確認が終わるまで CARD_EXCHANGE_UI_VISIBLE=false で隠す(§6.3)。 */}
            {CARD_EXCHANGE_UI_VISIBLE && (
              <CardExchangeSettings settings={cardExchangeSettings} />
            )}
          </section>
        )}
      </div>
    </div>
  );
}
