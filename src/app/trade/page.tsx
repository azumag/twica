import Image from "next/image";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { canUseStreamerFeatures, getSession } from "@/lib/session";
import { CARD_EXCHANGE_UI_VISIBLE, CARD_TRADE_UI_VISIBLE } from "@/lib/constants";
import { listViewerExchangeShopStreamers } from "@/lib/card-exchange/entry";
import { parseTradeCollectionSort } from "@/lib/trade";
import { parseTradePage } from "@/lib/trade-api";
import { DIRECT_OFFERS_HUB_PATH, tradeLoginHref } from "@/lib/trade-client";
import {
  loadDirectOfferHub,
  loadInitialOpenTradePage,
  loadInitialTradeCollections,
  loadInitialTradeRequests,
  loadPendingDirectOfferCount,
} from "@/lib/trade-page-data";
import DirectOfferHub from "@/components/DirectOfferHub";
import MyTrades from "@/components/MyTrades";
import TradeCollections from "@/components/TradeCollections";
import TradeGuideLink from "@/components/TradeGuideLink";
import TradeListedNotice, {
  type TradeListedKind,
} from "@/components/TradeListedNotice";
import TradeRequestsView from "@/components/TradeRequestsView";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Allowlist of the post-create `?listed` values (#2080).
 *
 * Only the unified create form produces `offer` / `auction`; anything else
 * (including a repeated parameter, which Next hands over as an array) is
 * ignored rather than rendered, so an arbitrary query string can never inject
 * a notice. The old board used `?listed=1` and is intentionally not accepted:
 * it has no kind, so the hub could not choose the right copy.
 */
function parseTradeListed(
  value: string | string[] | undefined,
): TradeListedKind | null {
  return value === "offer"
    || value === "auction"
    || value === "request"
    || value === "direct-offer"
    ? value
    : null;
}

/**
 * /trade hub (#2078, collections #2079).
 *
 * The parent issue (#2076) splits the trade flow into a hub, per-collection
 * listings (#2079) and a unified listing flow (#2080). This page gathers the
 * viewer's current trades (open listings, accepted offers waiting to complete,
 * active bids) and, below them, one section per collection the viewer owns a
 * card of, with that collection's open offers and auctions.
 *
 * Login is required because every panel on this page is viewer-specific. The
 * redirect uses the same tradeLoginHref()/returnTo contract as the old
 * /trade/mine page, so after OAuth the viewer lands on the hub instead of
 * being sent to the dashboard.
 *
 * The trade layout deliberately allows anonymous visitors on /trade/[streamerId]
 * (browse public, act after login); this page opts into the stricter rule by
 * redirecting itself, like the listing flow does.
 *
 * `?sort=newest|ending_soon` is parsed with an allowlist and applied on the
 * server. The per-collection first pages are ranked in SQL, so the first paint
 * already has the requested order; the client only fetches rows 6+ when the
 * viewer expands a section.
 *
 * `?listed=offer|auction` is the one-shot confirmation the unified create form
 * adds to its redirect (#2080). It is shown below the heading, above "my
 * trades", and stripped from the URL by <TradeListedNotice> after paint, the
 * same contract the old boards used for `?listed=1`.
 *
 * `?tab=exchange` switches the hub to the exchange shop tab: the streamers the
 * viewer owns a card of that have an enabled exchange rule, each linking to
 * /collection/[streamerId]/exchange. The tabs are server-rendered links (the
 * same pattern as `?tab=auction` on /trade/[streamerId]), so each tab only runs
 * its own queries. With CARD_EXCHANGE_UI_VISIBLE=false there are no tabs and
 * the parameter is ignored.
 *
 * `?tab=requests&page=N` は公開中の募集一覧をサーバー側でページ送りする。
 *
 * `?tab=offers` (20261224010000) は「オファー」タブ。受け取った／送ったオファーと、
 * オファーを送るコレクションの選択を並べる。返事待ちの件数はどのタブを開いていても
 * タブ名の横に出す（受け手がオファーに気付く唯一の通知のため）。
 */
export default async function TradeHubPage({
  searchParams,
}: {
  searchParams: SearchParams;
}) {
  const [session, query] = await Promise.all([getSession(), searchParams]);
  if (!session) {
    redirect(tradeLoginHref("/trade"));
  }
  const sort = parseTradeCollectionSort(query.sort);
  const listed = parseTradeListed(query.listed);
  // Exact match only: an unknown or repeated ?tab falls back to the trade tab.
  const isExchangeTab = CARD_EXCHANGE_UI_VISIBLE && query.tab === "exchange";
  const isRequestsTab = !isExchangeTab && query.tab === "requests";
  const isOffersTab = !isExchangeTab && query.tab === "offers";
  // 募集一覧のページ（1始まり）。不正値や重複指定は1ページ目として扱う。
  const requestsPage =
    parseTradePage(typeof query.page === "string" ? query.page : null) ?? 1;
  const isTradeTab = !isExchangeTab && !isRequestsTab && !isOffersTab;

  // The translations and the active tab's data are independent, so start them
  // together after the auth decision and before rendering. The inactive tab's
  // queries are skipped entirely.
  const [
    t,
    tGuide,
    tOffers,
    initialOpen,
    initialCollections,
    exchangeStreamers,
    requestData,
    offerData,
    pendingOffers,
  ] =
    await Promise.all([
      getTranslations("trade"),
      getTranslations("tradeGuidePage"),
      getTranslations("directOffers"),
      isTradeTab ? loadInitialOpenTradePage(session.twitchUserId) : null,
      isTradeTab ? loadInitialTradeCollections(session.twitchUserId, sort) : null,
      isExchangeTab ? listViewerExchangeShopStreamers(session.twitchUserId) : [],
      isRequestsTab ? loadInitialTradeRequests(session.twitchUserId, requestsPage) : Promise.resolve(null),
      isOffersTab ? loadDirectOfferHub(session.twitchUserId) : null,
      loadPendingDirectOfferCount(session.twitchUserId),
    ]);

  /*
   * Remount <MyTrades> on every server render (#2079 review).
   *
   * The panel's open/completed/cancelled pages live in a per-mount
   * useTradeList cache. That cache intentionally ignores a changed `initial`
   * prop after mount, so router.refresh() alone would update the server props
   * (`initialOpen`) but leave the rows on screen unchanged. A key that changes
   * per request makes the refresh replace the component instance as well, so
   * the new props seed a fresh cache. The page reads the session, so it is
   * dynamic and every refresh is a new render/request.
   *
   * Tradeoff: remounting resets the panel's local UI state, i.e. the selected
   * tab returns to "open" (and the page to 1) after a refresh caused by a
   * mutation elsewhere on the page. That is preferable to showing a completed
   * trade as still open, and it matches the previous /trade/mine behaviour of
   * loading the open tab first.
   *
   * A random nonce is used instead of Date.now() because two refreshes can
   * share the same millisecond; the key only needs to differ from the previous
   * render (it is never persisted or sent to the browser as data).
   */
  const myTradesKey = crypto.randomUUID();

  // Same look as the tabs of the per-channel board (/trade/[streamerId]).
  const tabClass = (active: boolean) =>
    `shrink-0 rounded-lg px-4 py-2 text-sm ${
      active ? "bg-purple-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
    }`;

  return (
    <>
      <div className={`mb-6 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 ${
        CARD_TRADE_UI_VISIBLE ? "lg:justify-end" : ""
      }`}>
        {/* Direct visits to the hub remain possible while the nav item is hidden. */}
        <h1 className={`text-2xl font-bold text-white ${CARD_TRADE_UI_VISIBLE ? "lg:sr-only" : ""}`}>
          {t("hubTitle")}
        </h1>
        {/*
         * #2080: the primary action is a real link into the unified listing
         * flow. It is a <Link> (not a button with a router call) so it is
         * keyboard/middle-click friendly and can be prefetched.
         * Help and the primary action share the title row when there is room,
         * and wrap below it for longer translations or narrower viewports.
         */}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <TradeGuideLink label={tGuide("entryLink")} />
          <Link
            href="/trade/new"
            className="shrink-0 whitespace-nowrap rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700"
          >
            {t("hubCreateButton")}
          </Link>
        </div>
      </div>

      <nav aria-label={t("hubTabsLabel")} className="mb-4 flex gap-2 overflow-x-auto">
        <Link
          href="/trade"
          aria-current={isTradeTab ? "page" : undefined}
          className={tabClass(isTradeTab)}
        >
          {t("hubTabTrade")}
        </Link>
        <Link
          href={DIRECT_OFFERS_HUB_PATH}
          aria-current={isOffersTab ? "page" : undefined}
          className={tabClass(isOffersTab)}
        >
          {t("hubTabOffers")}
          {pendingOffers > 0 && (
            <>
              <span
                aria-hidden="true"
                className="ml-2 rounded-full bg-red-600 px-2 py-0.5 text-xs font-semibold text-white"
              >
                {pendingOffers}
              </span>
              <span className="sr-only">
                {tOffers("hub.pendingBadge", { count: pendingOffers })}
              </span>
            </>
          )}
        </Link>
        <Link
          href="/trade?tab=requests"
          aria-current={isRequestsTab ? "page" : undefined}
          className={tabClass(isRequestsTab)}
        >
          {t("hubTabRequests")}
        </Link>
        {CARD_EXCHANGE_UI_VISIBLE && (
          <Link
            href="/trade?tab=exchange"
            aria-current={isExchangeTab ? "page" : undefined}
            className={tabClass(isExchangeTab)}
          >
            {t("hubTabExchange")}
          </Link>
        )}
      </nav>

      {isExchangeTab ? (
        <section aria-labelledby="trade-exchange-heading">
          <h2 id="trade-exchange-heading" className="mb-4 text-xl font-semibold text-white">
            {t("hubExchangeTitle")}
          </h2>
          {exchangeStreamers.length === 0 ? (
            <p className="rounded-xl bg-gray-800 p-6 text-center text-gray-300">
              {t("hubExchangeEmpty")}
            </p>
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2">
              {exchangeStreamers.map((streamer) => (
                <li key={streamer.id}>
                  <Link
                    href={`/collection/${streamer.id}/exchange`}
                    className="flex items-center gap-3 rounded-xl bg-gray-800 p-4 transition-colors hover:bg-gray-700"
                  >
                    {streamer.twitchProfileImageUrl && (
                      // unoptimized: Twitch CDN image (same as the board header).
                      <Image
                        src={streamer.twitchProfileImageUrl}
                        alt=""
                        width={40}
                        height={40}
                        className="h-10 w-10 shrink-0 rounded-full"
                        unoptimized
                      />
                    )}
                    <span className="min-w-0 break-words font-semibold text-white">
                      {streamer.twitchDisplayName}
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : isOffersTab ? (
        <>
          {listed && <TradeListedNotice kind={listed} />}
          <DirectOfferHub data={offerData} canUseStreamerFeatures={canUseStreamerFeatures(session)} />
        </>
      ) : isRequestsTab ? (
        <section aria-labelledby="trade-requests-heading">
          {listed && <TradeListedNotice kind={listed} />}
          <h2 id="trade-requests-heading" className="mb-4 text-xl font-semibold text-white">
            {t("hubRequestsTitle")}
          </h2>
          {requestData === null ? (
            <div
              role="alert"
              className="flex flex-col items-center gap-3 rounded-xl bg-red-900/40 p-4 text-sm text-red-200 sm:flex-row sm:justify-between"
            >
              <span>{t("requestsLoadError")}</span>
              <Link
                href="/trade?tab=requests"
                className="rounded-lg bg-gray-700 px-4 py-2 text-white hover:bg-gray-600"
              >
                {t("retryButton")}
              </Link>
            </div>
          ) : (
            <TradeRequestsView
              openRequests={requestData.openRequests}
              page={requestData.page}
              hasMore={requestData.hasMore}
              myRequests={requestData.myRequests}
              myProposals={requestData.myProposals}
            />
          )}
        </section>
      ) : (
        <>
          {/*
           * #2080: the create form's post-success destination. Rendered above "my
           * trades", where the viewer looks for the listing they just created.
           *
           * The component is intentionally not keyed: a router.refresh() (e.g.
           * after a mutation in MyTrades) re-renders this server page, but by then
           * the component's replaceState has already removed `listed` from the
           * URL, so the next render omits the notice. A one-shot confirmation
           * disappearing on refresh is acceptable; showing it again is not.
           */}
          {listed && <TradeListedNotice kind={listed} />}

          <section aria-labelledby="trade-my-trades-heading">
            <h2
              id="trade-my-trades-heading"
              className="mb-4 text-xl font-semibold text-white"
            >
              {t("myTradesTitle")}
            </h2>
            {/* Server-rendered first page; other tabs/pages are fetched by the
                client component, exactly as on the former /trade/mine page. */}
            <MyTrades key={myTradesKey} initialOpen={initialOpen} />
          </section>

          {/* #2079: below "my trades", one section per owned collection that has
              at least one open offer/auction. The server already applied the
              sort and the first-five ranking. */}
          <section aria-labelledby="trade-collections-heading" className="mt-10">
            <h2
              id="trade-collections-heading"
              className="mb-4 text-xl font-semibold text-white"
            >
              {t("collectionsTitle")}
            </h2>
            <TradeCollections
              key={sort}
              initialCollections={initialCollections}
              sort={sort}
            />
          </section>
        </>
      )}
    </>
  );
}
