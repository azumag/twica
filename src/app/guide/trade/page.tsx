import Link from "next/link";
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import {
  TRADE_COLLECTION_PREVIEW_SIZE,
  TRADE_MAX_OFFERED_QUANTITY,
  TRADE_MAX_OPEN_OFFERS,
  TRADE_MAX_WANTED_QUANTITY,
} from "@/lib/trade";
import {
  TRADE_AUCTION_DURATIONS_HOURS,
  TRADE_AUCTION_SELECTION_HOURS,
  TRADE_MAX_ACTIVE_BIDS,
  TRADE_MAX_BID_QUANTITY,
} from "@/lib/trade-auction";
import {
  TRADE_REQUEST_MAX_ACTIVE_PROPOSALS,
  TRADE_REQUEST_MAX_CHOICE_QUANTITY,
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_OPEN,
  TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST,
} from "@/lib/trade-request-limits";
import PublicFooter from "@/components/PublicFooter";
import AuctionTimeline from "@/components/trade-guide/AuctionTimeline";
import BoardTabsMock from "@/components/trade-guide/BoardTabsMock";
import HubMock from "@/components/trade-guide/HubMock";
import Breadcrumb from "@/components/trade-guide/Breadcrumb";
import Callout from "@/components/trade-guide/Callout";
import CrossChannelFigure from "@/components/trade-guide/CrossChannelFigure";
import DetailsBox from "@/components/trade-guide/DetailsBox";
import ExchangeFigure from "@/components/trade-guide/ExchangeFigure";
import FaqAccordion, { type FaqEntry } from "@/components/trade-guide/FaqAccordion";
import FlowSteps from "@/components/trade-guide/FlowSteps";
import GuideIcon, { type GuideIconName } from "@/components/trade-guide/GuideIcon";
import ModeCard from "@/components/trade-guide/ModeCard";
import PhaseChips, { type PhaseChipItem } from "@/components/trade-guide/PhaseChips";
import RuleList, { type RuleItem } from "@/components/trade-guide/RuleList";
import TermList from "@/components/trade-guide/TermList";
import TradeSettingsMock from "@/components/trade-guide/TradeSettingsMock";
import VisibilityTable from "@/components/trade-guide/VisibilityTable";
import WantableCheckMock from "@/components/trade-guide/WantableCheckMock";
import {
  EXAMPLE_ACCEPT_GET,
  EXAMPLE_ACCEPT_GIVE,
  EXAMPLE_AUCTION_BIDS,
  EXAMPLE_AUCTION_DURATION_HOURS,
  EXAMPLE_AUCTION_OFFERED,
  EXAMPLE_COLLECTION_TOTAL,
  EXAMPLE_OFFER_GIVE,
  EXAMPLE_OFFER_WANT,
} from "@/components/trade-guide/exampleQuantities";

export const metadata: Metadata = {
  title: "Card Trading Guide - TwiCa",
  description: "How to use TwiCa card trading: regular listings, auctions, direct offers, requests and streamer settings.",
};

// このページは「やりたいこと」の順（応じる → 欲しいカードを指定して出品 → オークション →
// オファー → 募集 → うまくいかないとき → 配信者向け）に並べる。文言はすべて messages の
// tradeGuidePage.<セクション>.<キー> から取得する（tsx に文言を持たない）。下の配列は
// 「どの文言キーをどの順に、どのアイコンで描くか」だけを持ち、
// tests/unit/public-help-pages.test.ts の同期テストが、配列とメッセージ（ja/en 両方）の
// キーが過不足なく1対1に対応していることを強制する。
//
// 数値（出品数・欲しい枚数・入札数・期限・選択期限・一覧の先頭表示件数）は文言に直書きせず、
// サーバーが実際に判定に使っている定数をプレースホルダーに差し込む。定数を変えれば図解も
// 追従するので、「コードは変えたのにガイドが古いまま」という食い違いが起きない。例に使う
// 枚数・件数（exampleQuantities.ts）は「ルール」ではなく「この数字ならこうなる」という説明用の
// 数字で、上限の範囲内であることをテストが固定する。
//
// 文言の統一ルール（tests/unit/public-help-pages.test.ts が検査する）:
//   視聴者向け = 出品 / 応じる / 入札、「欲しいカード」「渡す」「もらう」、「クロスチャネル」、
//   「だれとも交換されずに終了」、使えなくなったカードは「また使える」。
//   配信者向けの設定だけ、画面どおり「求めるカード」を引用する。
//
// トレードは公開済みの機能（CARD_TRADE_UI_VISIBLE = true）。このページへの導線は2つだけ:
//   - トレード画面（TradeGuideLink。/trade 系の各ページ）の「使い方」リンク
//   - 機能リファレンス /guide/features の「カードトレード」セクション
// /guide・フッター・トップページからは直接リンクしない（案内は /guide/features に集約し、
// 手順とルールの詳細は重複して書かず、このページへ誘導する）。

// 冒頭の「どれを使う？」5択（messages: choose.<key>.{title,description}）。
// badge は対応するセクション見出しの文字と同じ。
const chooseCards = [
  { key: "accept", href: "#accept", icon: "search", tone: "accept", badge: "A" },
  { key: "offer", href: "#offer", icon: "swap", tone: "offer", badge: "B" },
  { key: "auction", href: "#auction", icon: "gavel", tone: "auction", badge: "C" },
  { key: "directOffer", href: "#directOffer", icon: "user", tone: "directOffer", badge: "D" },
  { key: "request", href: "#request", icon: "plusCircle", tone: "request", badge: "E" },
] as const satisfies readonly {
  key: string;
  href: string;
  icon: GuideIconName;
  tone: "accept" | "offer" | "auction" | "directOffer" | "request";
  badge: string;
}[];

// 用語ミニ解説（messages: start.terms.<key>.{term,description}）。
const termKeys = [{ key: "offer" }, { key: "accept" }, { key: "bid" }] as const;

// A. 応じる側の3ステップ（messages: accept.steps.<key>）。番号は配列順から導出される。
const acceptSteps = [
  { key: "find", icon: "search" },
  { key: "accept", icon: "user" },
  { key: "confirm", icon: "check" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// B. 出品の4ステップ（messages: offer.steps.<key>）。
// /trade/new の画面どおり: 形式 → 出す/求めるコレクション（同じ=チャネル内、別=クロスチャネル）
// → カードと欲しい枚数 → 確認。
const offerSteps = [
  { key: "kind", icon: "list" },
  { key: "collections", icon: "cards" },
  { key: "cards", icon: "swap" },
  { key: "confirm", icon: "check" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// B. くわしいルール（messages: offer.rules.<key>）。
const offerRules = [
  { key: "limit", icon: "list" },
  { key: "candidates", icon: "cards" },
  { key: "locked", icon: "lock" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// C. オークションの役割別フロー（messages: auction.seller.<key> / auction.bidder.<key>）。
const sellerSteps = [
  { key: "create", icon: "gavel" },
  { key: "wait", icon: "clock" },
  { key: "select", icon: "trophy" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];
const bidderSteps = [
  { key: "bid", icon: "plusCircle" },
  { key: "change", icon: "pencil" },
  { key: "wait", icon: "clock" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// C. くわしいルール（messages: auction.rules.<key>）。
const auctionRules = [
  { key: "activeBids", icon: "list" },
  { key: "privacy", icon: "eyeOff" },
  { key: "bidCardVisible", icon: "eye" },
  { key: "crossBid", icon: "globe" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// D. オファーの4ステップとくわしいルール（messages: directOffer.steps.<key> / directOffer.rules.<key>）。
// /trade/offers/[streamerId] の画面どおり: コレクション → 欲しいカード → 相手 → 候補。
const directOfferSteps = [
  { key: "collection", icon: "cards" },
  { key: "wanted", icon: "search" },
  { key: "partner", icon: "user" },
  { key: "candidates", icon: "swap" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];
const directOfferRules = [
  { key: "names", icon: "user" },
  { key: "display", icon: "eye" },
  { key: "limit", icon: "list" },
  { key: "locked", icon: "lock" },
  { key: "scope", icon: "cards" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// E. 募集の2ステップとくわしいルール（messages: request.steps.<key> / request.rules.<key>）。
// 渡せる候補を並べる出品は通常出品の一種なので、B（offer.candidates）で説明する。
const requestSteps = [
  { key: "open", icon: "plusCircle" },
  { key: "cards", icon: "cards" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];
const requestRules = [
  { key: "limit", icon: "list" },
  { key: "proposals", icon: "user" },
  { key: "locked", icon: "lock" },
  { key: "scope", icon: "globe" },
  { key: "names", icon: "eye" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

// ステータスチップ（messages: auction.rules.status.<key>）。ラベルは実画面と同じ
// trade.auctionPhase* / trade.auctionBidUnsettleableBadge を使う。
const phaseChips = [
  { key: "bidding", labelKey: "auctionPhaseBidding" },
  { key: "selecting", labelKey: "auctionPhaseSelecting" },
  { key: "completed", labelKey: "auctionPhaseCompleted" },
  { key: "expired", labelKey: "auctionPhaseExpired" },
  { key: "cancelled", labelKey: "auctionPhaseCancelled" },
  { key: "unsettleable", labelKey: "auctionBidUnsettleableBadge" },
] as const;

// 未所持カードの見せ方（#2070 フォローアップ C4b）。
// messages: streamer.visibility.<key> と <key>AllItems / <key>SomeItems / <key>NoUnowned。
// ok=false が ✗。列は「すべて公開」「一部だけ公開」「未所持カードを表示しない」。
// 項目別公開では、非公開の項目だけが見えなくなり、行（出品・欲しいカード）自体は
// 表示番号（#N）で扱える。マスタースイッチOFFのときだけ行そのものが出ない。
const visibilityRows = [
  { key: "listings", allItemsOk: true, someItemsOk: true, noUnownedOk: false },
  { key: "wanted", allItemsOk: true, someItemsOk: true, noUnownedOk: false },
  { key: "items", allItemsOk: true, someItemsOk: true, noUnownedOk: false },
] as const;

// うまくいかないとき（messages: faq.<key>.{question,reason,action}）。表示順は配列順、
// アイコンは問いの性質に合わせる。
const faqItems = [
  { key: "disabled", icon: "toggle" },
  { key: "cardInactive", icon: "ban" },
  { key: "alreadyDone", icon: "check" },
  { key: "notEnough", icon: "cards" },
  { key: "allListed", icon: "lock" },
  { key: "limitReached", icon: "list" },
  { key: "alreadyListed", icon: "lock" },
  // #2081: 旧フローの「交換できる配信者がいません」は、新しい出品フローの
  // 「コレクションが選べない（理由が表示される）」に置き換わった。
  { key: "wantNotSelectable", icon: "globe" },
  { key: "noCollections", icon: "cards" },
  { key: "directOfferCollections", icon: "toggle" },
  { key: "notWantable", icon: "xCircle" },
  // #2117: 出品カードの配信者の「交換対象の制限」で候補が絞られる／無くなる。
  // 画面の案内文（createStep2RestrictedNotice / auctionBidRestrictedNotice）を
  // 引用し、出品フォームとオークション入札の両方を1つのFAQで説明する。
  { key: "restricted", icon: "ban" },
  { key: "bidUnsettleable", icon: "warning" },
  { key: "selectionExpired", icon: "clock" },
  // #2070 フォローアップ (C4b): 未所持カードの項目別公開。名前・画像・説明の
  // どれかが見えないときの説明。トレード限定の「名前だけ公開」は廃止した。
  { key: "hiddenItems", icon: "tag" },
] as const satisfies readonly { key: string; icon: GuideIconName }[];

/**
 * Guide page explaining how to use card trading (accepting a listing, listing a wanted
 * card, auctions) and, at the end, the streamer settings.
 * カードトレードの使い方を「やりたいこと」の順に説明するガイドページ。
 * ログイン不要で表示できる（/guide と同じ公開ページ）。<details> 以外のインタラクションは
 * 持たない Server Component で、図解は src/components/trade-guide/ の表示専用コンポーネント。
 */
export default async function TradeGuidePage() {
  const session = await getSession();
  const t = await getTranslations("tradeGuidePage");
  const tHeader = await getTranslations("header");
  const tGuide = await getTranslations("guidePage");
  // 実画面の文言（ステータスチップ・タブ名・設定パネルなど）は、画面と同じ messages から取る。
  // ガイド用に言い換えを持つと、画面の文言を変えたときにガイドだけ古くなる。
  const tTrade = await getTranslations("trade");
  const tDirectOffers = await getTranslations("directOffers");
  const tSettings = await getTranslations("tradeSettings");
  const tRestriction = await getTranslations("tradeWantedRestriction");
  const tCardManager = await getTranslations("cardManager");
  const tCardVisibility = await getTranslations("cardVisibilitySettings");
  const tAccount = await getTranslations("accountPage");
  const tNav = await getTranslations("navigation");

  // 期限の表示は、出品フォームの選択肢と同じラベル（24時間 / 3日 / 7日）を定数の順に並べる。
  const durationKeys: Record<number, string> = {
    24: "createAuctionDuration24h",
    72: "createAuctionDuration3d",
    168: "createAuctionDuration7d",
  };
  const durationLabels = TRADE_AUCTION_DURATIONS_HOURS.map((hours) => tTrade(durationKeys[hours]));
  const durations = durationLabels.join(t("auction.durationSeparator"));
  const selectionHours = TRADE_AUCTION_SELECTION_HOURS;
  // 例のオークションが選ぶ期間（定数の期間のどれか。テストが範囲を固定する）。
  const exampleDurationIndex = TRADE_AUCTION_DURATIONS_HOURS.indexOf(EXAMPLE_AUCTION_DURATION_HOURS);
  const exampleDuration = durationLabels[exampleDurationIndex] ?? durationLabels[0];

  // 例の入札（「スライム ×3」のように、実画面の数量バッジと同じ ×N 表記）
  const exampleBids = EXAMPLE_AUCTION_BIDS.map((bid) => ({
    key: bid.key,
    picked: bid.picked,
    label: `${t(`auction.timeline.cards.${bid.key}`)} ${tTrade("quantityBadge", { count: bid.quantity })}`,
  }));
  const pickedBid = exampleBids.find((bid) => bid.picked) ?? exampleBids[0];

  const phaseItems: PhaseChipItem[] = phaseChips.map(({ key, labelKey }) => ({
    key,
    label: tTrade(labelKey),
    description: t(`auction.rules.status.${key}`),
  }));
  // プレースホルダー {max} に入れる値はルールごとに異なる（出品数 / 有効な入札数）。
  const ruleMax: Record<string, number> = {
    limit: TRADE_MAX_OPEN_OFFERS,
    activeBids: TRADE_MAX_ACTIVE_BIDS,
  };
  const toRuleItems = (scope: string, rules: readonly { key: string; icon: GuideIconName }[]): RuleItem[] =>
    rules.map(({ key, icon }) => ({ key, icon, text: t(`${scope}.${key}`, { max: ruleMax[key] ?? 0, maxOpen: TRADE_REQUEST_MAX_OPEN }) }));
  // 配信者設定の効果など、長い1文を「アイコン＋文」で並べる箇所。
  const iconLines = (scope: string, lines: readonly (readonly [string, GuideIconName])[]): RuleItem[] =>
    lines.map(([key, icon]) => ({ key, icon, text: t(`${scope}.${key}`) }));
  const faqEntries: FaqEntry[] = faqItems.map(({ key, icon }) => {
    const values = { maxListings: TRADE_MAX_OPEN_OFFERS, maxBids: TRADE_MAX_ACTIVE_BIDS, hours: selectionHours };
    return {
      key,
      icon,
      question: t(`faq.${key}.question`),
      reason: t(`faq.${key}.reason`, values),
      action: t(`faq.${key}.action`, values),
    };
  });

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
              <Link
                href="/"
                className="text-gray-400 hover:text-white"
              >
                {tGuide("home")}
              </Link>
            )}
          </nav>
        </div>
      </header>

      <main className="container mx-auto max-w-4xl px-4 py-10 sm:py-12">
        {/* Intro */}
        {/* 冒頭 - タイトル・導入・「どれを使う？」の5択・使う前に */}
        <h1 className="mb-3 text-3xl font-bold text-white">
          {t("title")}
        </h1>
        <p className="mb-2 text-gray-300">
          {t("lead")}
        </p>
        <p className="mb-8 text-sm">
          <a
            href="#streamer"
            className="text-purple-300 underline-offset-2 hover:text-purple-200 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400"
          >
            {t("streamerLink")}
          </a>
        </p>

        <section id="choose" className="mb-10 scroll-mt-8">
          <h2 className="mb-4 text-2xl font-semibold text-purple-400">{t("choose.title")}</h2>
          {/* 5枚のカードは、それぞれ全体が該当セクションへのリンク。縦に並べて、説明文を読み切れる幅を確保する */}
          <div className="grid gap-3">
            {chooseCards.map(({ key, href, icon, tone, badge }) => (
              <ModeCard
                key={key}
                href={href}
                icon={icon}
                tone={tone}
                badge={badge}
                title={t(`choose.${key}.title`)}
                description={t(`choose.${key}.description`)}
              />
            ))}
          </div>
        </section>

        <section id="start" className="mb-14 scroll-mt-8">
          <h2 className="mb-3 text-2xl font-semibold text-purple-400">{t("start.title")}</h2>
          <p className="text-gray-300">{t("start.where")}</p>
          <HubMock
            label={t("start.hubLabel")}
            sidebarLabel={t("start.sidebarLabel")}
            navItem={tNav("trade")}
            hubTitle={tTrade("hubTitle")}
            createButton={tTrade("hubCreateButton")}
            myTradesTitle={tTrade("myTradesTitle")}
            collectionsTitle={tTrade("collectionsTitle")}
            expandButton={tTrade("collectionExpand", { count: EXAMPLE_COLLECTION_TOTAL })}
          />
          <div className="mt-4">
            <TermList
              label={t("start.termsLabel")}
              items={termKeys.map(({ key }) => ({
                key,
                term: t(`start.terms.${key}.term`),
                description: t(`start.terms.${key}.description`),
              }))}
            />
          </div>
        </section>

        {/* A. Accept a listing */}
        {/* A. 出ている出品に応じて交換する */}
        <section id="accept" className="mb-14 scroll-mt-8">
          <SectionHeading icon="search" badge="A">
            {t("accept.title")}
          </SectionHeading>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("accept.example.title")}</h3>
          <div className="mb-8">
            {/* 応じる側の視点: 出品者の1枚をもらい、出品者が欲しがる枚数を渡す（ボードの渡す/もらうと同じ向き） */}
            <ExchangeFigure
              giveLabel={t("accept.example.give")}
              giveCard={t("accept.example.giveCard")}
              giveBadge={tTrade("quantityBadge", { count: EXAMPLE_ACCEPT_GIVE })}
              giveStacked={EXAMPLE_ACCEPT_GIVE > 1}
              wantLabel={t("accept.example.get")}
              wantCard={t("accept.example.getCard")}
              wantBadge={tTrade("quantityBadge", { count: EXAMPLE_ACCEPT_GET })}
              wantStacked={EXAMPLE_ACCEPT_GET > 1}
              arrowLabel={t("accept.example.arrowLabel")}
              caption={t("accept.example.caption", { give: EXAMPLE_ACCEPT_GIVE, get: EXAMPLE_ACCEPT_GET })}
            />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("accept.steps.title")}</h3>
          <FlowSteps
            steps={acceptSteps.map(({ key, icon }) => ({
              icon,
              title: t(`accept.steps.${key}.title`),
              // 先頭表示件数・「全N件を見る」の件数はサーバーの定数と説明用の例から差し込む
              description: t(`accept.steps.${key}.description`, {
                preview: TRADE_COLLECTION_PREVIEW_SIZE,
                count: EXAMPLE_COLLECTION_TOTAL,
              }),
            }))}
          />
          <p className="mt-5 text-gray-300">{t("accept.candidates")}</p>
          {/* チャネルごとのボードは残っている画面なので、タブ名は実画面の見た目のまま示す */}
          <div className="mt-6">
            <BoardTabsMock
              label={t("accept.boardLabel")}
              tradeButton={tTrade("collectionTradeButton")}
              tabs={[tTrade("tabInChannel"), tTrade("tabCrossChannel"), tTrade("tabAuction"), tTrade("tabDirectOffer")]}
              myTradesLink={tTrade("myTradesLink")}
            />
          </div>
        </section>

        {/* B. List the card you want (regular listing) */}
        {/* B. 欲しいカードを指定して出品する（通常出品） */}
        <section id="offer" className="mb-14 scroll-mt-8">
          <SectionHeading icon="swap" badge="B">
            {t("offer.title")}
          </SectionHeading>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("offer.example.title")}</h3>
          <div className="mb-8">
            <ExchangeFigure
              giveLabel={t("offer.example.give")}
              giveCard={t("offer.example.giveCard")}
              giveBadge={tTrade("quantityBadge", { count: EXAMPLE_OFFER_GIVE })}
              giveStacked={EXAMPLE_OFFER_GIVE > 1}
              wantLabel={t("offer.example.want")}
              wantCard={t("offer.example.wantCard")}
              wantBadge={tTrade("quantityBadge", { count: EXAMPLE_OFFER_WANT })}
              wantStacked={EXAMPLE_OFFER_WANT > 1}
              arrowLabel={t("offer.example.arrowLabel")}
              caption={t("offer.example.caption", { give: EXAMPLE_OFFER_GIVE, want: EXAMPLE_OFFER_WANT })}
            />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("offer.steps.title")}</h3>
          <FlowSteps
            steps={offerSteps.map(({ key, icon }) => ({
              icon,
              title: t(`offer.steps.${key}.title`),
              description: t(`offer.steps.${key}.description`, {
                max: TRADE_MAX_WANTED_QUANTITY,
                maxOffered: TRADE_MAX_OFFERED_QUANTITY,
              }),
            }))}
          />
          <h3 className="mb-3 mt-8 text-lg font-semibold text-white">{t("offer.candidates.title")}</h3>
          <p className="text-gray-300">
            {t("offer.candidates.description", {
              maxChoices: TRADE_REQUEST_MAX_CHOICES,
              maxChoiceQuantity: TRADE_REQUEST_MAX_CHOICE_QUANTITY,
            })}
          </p>
          <p className="mt-5 text-gray-300">{t("offer.cancel")}</p>

          <DetailsBox summary={t("offer.rules.summary")}>
            <RuleList columns={1} items={toRuleItems("offer.rules", offerRules)} />
            <div className="space-y-3">
              <p className="font-semibold text-white">{t("offer.rules.crossTitle")}</p>
              <CrossChannelFigure
                inChannelTab={tTrade("tabInChannel")}
                inChannelCaption={t("offer.rules.inChannelCaption")}
                crossTab={tTrade("tabCrossChannel")}
                crossCaption={t("offer.rules.crossCaption")}
                streamerA={t("offer.rules.streamerA")}
                streamerB={t("offer.rules.streamerB")}
                sideA={t("offer.rules.sideA")}
                sideB={t("offer.rules.sideB")}
                condition={t("offer.rules.condition")}
              />
            </div>
          </DetailsBox>
        </section>

        {/* C. Auction */}
        {/* C. オークションで交換相手を募る */}
        <section id="auction" className="mb-14 scroll-mt-8">
          <SectionHeading icon="gavel" badge="C">
            {t("auction.title")}
          </SectionHeading>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("auction.timeline.title")}</h3>
          <div className="mb-8">
            <AuctionTimeline
              biddingChip={tTrade("auctionPhaseBidding")}
              biddingTitle={t("auction.timeline.bidding.title", {
                duration: exampleDuration,
                offered: EXAMPLE_AUCTION_OFFERED,
              })}
              durationLabels={durationLabels}
              selectedDuration={Math.max(exampleDurationIndex, 0)}
              bidsLabel={t("auction.timeline.bidding.bidsLabel")}
              bids={exampleBids}
              deadlineLabel={t("auction.timeline.deadline")}
              selectingChip={tTrade("auctionPhaseSelecting")}
              selectingTitle={t("auction.timeline.selecting.title", { bid: pickedBid.label })}
              maxHoursLabel={t("auction.timeline.maxHours", { hours: selectionHours })}
              completedChip={tTrade("auctionPhaseCompleted")}
              completedDescription={t("auction.timeline.completed", {
                bid: pickedBid.label,
                offered: EXAMPLE_AUCTION_OFFERED,
              })}
              expiredChip={tTrade("auctionPhaseExpired")}
              expiredDescription={t("auction.timeline.expired", { hours: selectionHours })}
              caption={t("auction.timeline.caption")}
            />
          </div>

          <div className="grid gap-6 md:grid-cols-2">
            <div>
              <h3 className="mb-3 flex items-center gap-2 text-lg font-semibold text-emerald-200">
                <GuideIcon name="gavel" className="h-5 w-5" />
                {t("auction.seller.title")}
              </h3>
              <FlowSteps
                layout="column"
                accent="emerald"
                steps={sellerSteps.map(({ key, icon }) => ({
                  icon,
                  title: t(`auction.seller.${key}.title`),
                  description: t(`auction.seller.${key}.description`, {
                    durations,
                    hours: selectionHours,
                    maxOffered: TRADE_MAX_OFFERED_QUANTITY,
                  }),
                }))}
              />
              <div className="mt-4">
                <Callout icon="warning">{t("auction.seller.note", { hours: selectionHours })}</Callout>
              </div>
            </div>
            <div>
              <h3 className="mb-3 flex items-center gap-2 text-lg font-semibold text-sky-200">
                <GuideIcon name="plusCircle" className="h-5 w-5" />
                {t("auction.bidder.title")}
              </h3>
              <FlowSteps
                layout="column"
                accent="sky"
                steps={bidderSteps.map(({ key, icon }) => ({
                  icon,
                  title: t(`auction.bidder.${key}.title`),
                  description: t(`auction.bidder.${key}.description`, { max: TRADE_MAX_BID_QUANTITY }),
                }))}
              />
            </div>
          </div>

          <DetailsBox summary={t("auction.rules.summary")}>
            <RuleList columns={1} items={toRuleItems("auction.rules", auctionRules)} />
            <div className="space-y-3">
              <p className="font-semibold text-white">{t("auction.rules.statusTitle")}</p>
              <PhaseChips items={phaseItems} />
            </div>
          </DetailsBox>
        </section>

        {/* D. Direct offer */}
        {/* D. 相手を選んで申し込む（オファー） */}
        <section id="directOffer" className="mb-14 scroll-mt-8">
          <SectionHeading icon="user" badge="D">
            {t("directOffer.title")}
          </SectionHeading>
          <p className="mb-6 text-gray-300">{t("directOffer.lead")}</p>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("directOffer.steps.title")}</h3>
          <FlowSteps
            steps={directOfferSteps.map(({ key, icon }) => ({
              icon,
              title: t(`directOffer.steps.${key}.title`),
              description: t(`directOffer.steps.${key}.description`, {
                maxChoices: TRADE_REQUEST_MAX_CHOICES,
              }),
            }))}
          />

          <h3 className="mb-3 mt-8 text-lg font-semibold text-white">{t("directOffer.answer.title")}</h3>
          <p className="text-gray-300">{t("directOffer.answer.description")}</p>

          <DetailsBox summary={t("directOffer.rules.summary")}>
            <RuleList
              columns={1}
              items={directOfferRules.map(({ key, icon }) => ({
                key,
                icon,
                text: t(`directOffer.rules.${key}`, { maxOpen: TRADE_REQUEST_MAX_OPEN }),
              }))}
            />
          </DetailsBox>
        </section>

        {/* E. Request */}
        {/* E. 欲しいカードを募集する（募集） */}
        <section id="request" className="mb-14 scroll-mt-8">
          <SectionHeading icon="plusCircle" badge="E">
            {t("request.title")}
          </SectionHeading>
          <p className="mb-6 text-gray-300">{t("request.lead")}</p>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("request.steps.title")}</h3>
          <FlowSteps
            steps={requestSteps.map(({ key, icon }) => ({
              icon,
              title: t(`request.steps.${key}.title`),
              description: t(`request.steps.${key}.description`),
            }))}
          />

          <h3 className="mb-3 mt-8 text-lg font-semibold text-white">{t("request.answer.title")}</h3>
          <p className="text-gray-300">{t("request.answer.description")}</p>

          <h3 className="mb-3 mt-8 text-lg font-semibold text-white">{t("request.pick.title")}</h3>
          <p className="text-gray-300">{t("request.pick.description")}</p>

          <DetailsBox summary={t("request.rules.summary")}>
            <RuleList
              columns={1}
              items={requestRules.map(({ key, icon }) => ({
                key,
                icon,
                text: t(`request.rules.${key}`, {
                  maxOpen: TRADE_REQUEST_MAX_OPEN,
                  maxProposals: TRADE_REQUEST_MAX_ACTIVE_PROPOSALS,
                  maxProposalsPerRequest: TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST,
                }),
              }))}
            />
          </DetailsBox>
        </section>

        {/* Troubleshooting */}
        {/* うまくいかないとき（表示された文言 → 理由 → 対処）。<details> のアコーディオンで JS 不要 */}
        <section id="faq" className="mb-14 scroll-mt-8">
          <SectionHeading icon="question">{t("faq.title")}</SectionHeading>
          <FaqAccordion items={faqEntries} reasonLabel={t("faq.reasonLabel")} actionLabel={t("faq.actionLabel")} />
        </section>

        {/* For streamers: kept at the very end, behind a rule, so viewers can stop before it */}
        {/* 配信者向け - 視聴者向けの説明とは罫線で分けてページ末尾に置く */}
        <section id="streamer" className="scroll-mt-8 border-t border-gray-700 pt-10">
          <SectionHeading icon="gear">{t("streamer.title")}</SectionHeading>
          <p className="mb-6 text-sm text-gray-300">{t("streamer.lead")}</p>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("streamer.enable.title")}</h3>
          {/* 設定の場所は、実際のメニュー・見出しの文言を順にたどった形で示す */}
          <div className="mb-4">
            <Breadcrumb
              label={t("streamer.whereLabel")}
              items={[
                tHeader("userSettings"),
                tAccount("collectionSharing.title"),
                tSettings("title"),
              ]}
            />
          </div>
          <p className="mb-4 text-gray-300">{t("streamer.enable.description")}</p>
          <div className="mb-4 grid gap-4 lg:grid-cols-2">
            {([true, false] as const).map((tradeEnabled) => (
              <TradeSettingsMock
                key={String(tradeEnabled)}
                caption={t(tradeEnabled ? "streamer.enable.mockOn" : "streamer.enable.mockOff")}
                title={tSettings("title")}
                statusEnabled={tSettings("status.enabled")}
                statusDisabled={tSettings("status.disabled")}
                tradeEnabledLabel={tSettings("form.tradeEnabled")}
                tradeEnabledHelp={tSettings("form.tradeEnabledHelp")}
                crossLabel={tSettings("form.crossChannelEnabled")}
                crossHelp={tSettings("form.crossChannelEnabledHelp")}
                requiresTradeEnabled={tSettings("form.requiresTradeEnabled")}
                stateOn={t("streamer.enable.stateOn")}
                stateOff={t("streamer.enable.stateOff")}
                tradeEnabled={tradeEnabled}
                crossEnabled
              />
            ))}
          </div>
          <div className="mb-10">
            <RuleList columns={1} items={iconLines("streamer.enable", [["off", "eyeOff"]])} />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("streamer.directOffer.title")}</h3>
          <div className="mb-4">
            <Breadcrumb
              label={t("streamer.whereLabel")}
              items={[
                tHeader("userSettings"),
                tAccount("collectionSharing.title"),
                tDirectOffers("settings.title"),
              ]}
            />
          </div>
          <p className="mb-3 text-gray-300">{t("streamer.directOffer.description")}</p>
          <div className="mb-10">
            <RuleList
              columns={1}
              items={iconLines("streamer.directOffer", [
                ["display", "eye"],
                ["names", "user"],
                ["off", "eyeOff"],
              ])}
            />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("streamer.wantable.title")}</h3>
          <div className="mb-4">
            <Breadcrumb
              label={t("streamer.whereLabel")}
              items={[tNav("cardManagement"), tCardManager("editCard")]}
            />
          </div>
          <p className="mb-3 text-gray-300">{t("streamer.wantable.description")}</p>
          <WantableCheckMock
            label={tCardManager("form.tradeWantable")}
            checkedCaption={t("streamer.wantable.checked")}
            uncheckedCaption={t("streamer.wantable.unchecked")}
          />
          <p className="mb-2 mt-4 text-sm font-semibold text-gray-200">{t("streamer.wantable.effectsTitle")}</p>
          <div className="mb-10">
            <RuleList
              columns={1}
              items={iconLines("streamer.wantable", [
                ["effect1", "eyeOff"],
                ["effect2", "swap"],
              ])}
            />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("streamer.restriction.title")}</h3>
          <div className="mb-4">
            <Breadcrumb
              label={t("streamer.whereLabel")}
              items={[
                tHeader("userSettings"),
                tAccount("collectionSharing.title"),
                tSettings("title"),
                tRestriction("title"),
              ]}
            />
          </div>
          <p className="mb-3 text-gray-300">{t("streamer.restriction.description")}</p>
          <div className="mb-10">
            <RuleList
              columns={1}
              items={iconLines("streamer.restriction", [
                ["effect1", "swap"],
                ["effect2", "eyeOff"],
                ["effect3", "swap"],
                ["effect4", "warning"],
              ])}
            />
          </div>

          <h3 className="mb-3 text-lg font-semibold text-white">{t("streamer.visibility.title")}</h3>
          <div className="mb-4">
            <Breadcrumb
              label={t("streamer.whereLabel")}
              items={[
                tHeader("userSettings"),
                tAccount("collectionSharing.title"),
                tCardVisibility("title"),
              ]}
            />
          </div>
          <p className="mb-3 text-gray-300">{t("streamer.visibility.description")}</p>
          <VisibilityTable
            caption={t("streamer.visibility.tableLabel")}
            aspectHeader={t("streamer.visibility.aspect")}
            columns={[
              { key: "allItems", header: t("streamer.visibility.allItems"), icon: "eye" },
              { key: "someItems", header: t("streamer.visibility.someItems"), icon: "tag" },
              { key: "noUnowned", header: t("streamer.visibility.noUnowned"), icon: "eyeOff" },
            ]}
            rows={visibilityRows.map(({ key, allItemsOk, someItemsOk, noUnownedOk }) => ({
              key,
              aspect: t(`streamer.visibility.${key}`),
              cells: [
                { ok: allItemsOk, text: t(`streamer.visibility.${key}AllItems`) },
                { ok: someItemsOk, text: t(`streamer.visibility.${key}SomeItems`) },
                { ok: noUnownedOk, text: t(`streamer.visibility.${key}NoUnowned`) },
              ],
            }))}
          />
        </section>
      </main>

      <PublicFooter />
    </div>
  );
}

/**
 * Section title (h2) with a leading square. Sections A to E carry the same letter as the
 * card that links to them (so "A" on the card and "A" on the heading match); the others
 * carry an icon. The page's h1 → h2 → h3 outline stays unbroken.
 */
function SectionHeading({
  icon,
  badge,
  children,
}: {
  icon: GuideIconName;
  badge?: string;
  children: React.ReactNode;
}) {
  return (
    <h2 className="mb-5 flex items-center gap-3 text-2xl font-semibold text-purple-400">
      <span
        aria-hidden="true"
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-purple-500/15 text-xl font-bold"
      >
        {badge ?? <GuideIcon name={icon} className="h-6 w-6" />}
      </span>
      <span className="min-w-0">{children}</span>
    </h2>
  );
}
