import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import { getTradeBoardStreamer, listWantableCards } from "@/lib/trade";
import {
  directOfferPath,
  parseTradeBoardTab,
  parseTradeScope,
  tradeAuctionBoardPath,
  tradeAuctionCreatePath,
  tradeBoardPath,
  tradeCreatePath,
  tradeLoginHref,
  tradeViewerKey,
} from "@/lib/trade-client";
import TradeAuctionBoard from "@/components/TradeAuctionBoard";
import TradeBoard from "@/components/TradeBoard";
import TradeGuideLink from "@/components/TradeGuideLink";

const CREATE_CLASS =
  "rounded-lg bg-purple-600 px-4 py-2 text-center text-sm font-semibold text-white hover:bg-purple-700";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

/**
 * Trade board /trade/[streamerId] (§6.2/§6.3). Readable without login.
 *
 * This server component only resolves the channel header/gates and the
 * filter options; the offers themselves are fetched by <TradeBoard> through
 * GET /api/trades so that the public listing stays behind the API's rate
 * limit. Every value handed to the client is already visibility-filtered:
 * filter options come from listWantableCards (SQL visibility rule), so names
 * of cards the viewer may not see never reach the browser.
 *
 * `?tab=auction` (#1791) swaps the offer list for <TradeAuctionBoard>
 * (GET /api/trades/auctions, also fetched by the browser for the same
 * rate-limit reason). No card filter is read for that tab.
 */
export default async function TradeBoardPage({
  params,
  searchParams,
}: {
  params: Promise<{ streamerId: string }>;
  searchParams: SearchParams;
}) {
  const [{ streamerId }, query] = await Promise.all([params, searchParams]);
  const scope = parseTradeScope(query.scope);
  // ?tab=auction (#1791): the auction list, with the same in-channel /
  // cross-channel split (sub-tabs) as the offer lists.
  const tab = parseTradeBoardTab(query.tab);
  const isAuctionTab = tab === "auction";
  // getSession only verifies the cookie (no DB), so it is awaited first to
  // give the filter query its viewer.
  const session = await getSession();
  // The in-channel filter options are fetched IN PARALLEL with the channel
  // header (one DB round trip of SSR latency instead of two). Starting the
  // read before the gates are known is safe: it only depends on the
  // already-validated id, listWantableCards applies the visibility rule in
  // SQL, and the result is discarded (never rendered) when the board or the
  // tab is disabled. The rejection is captured so an unused failed read can
  // neither become an unhandled rejection nor fail a disabled board.
  // The auction tab has no card filter, so the catalogue is not read there.
  const filterCardsTask =
    scope === "in_channel" && !isAuctionTab
      ? listWantableCards(session?.twitchUserId ?? null, streamerId).then(
          (cards) => ({ ok: true as const, cards }),
          (error: unknown) => ({ ok: false as const, error }),
        )
      : null;
  const [streamer, t, tGuide] = await Promise.all([
    getTradeBoardStreamer(streamerId),
    getTranslations("trade"),
    getTranslations("tradeGuidePage"),
  ]);
  if (!streamer) notFound();

  const isLoggedIn = Boolean(session);
  // Namespace of the browser-side page cache (see useTradeList): rows contain
  // viewer-specific fields, so another account must never reuse them.
  const viewerKey = await tradeViewerKey(session?.twitchUserId ?? null);
  const boardPath = isAuctionTab
    ? tradeAuctionBoardPath(streamer.id, scope)
    : tradeBoardPath(streamer.id, scope);
  // An auction is always listed in this channel (it has no counterpart
  // channel), so the auction CTA ignores the scope.
  const createPath = isAuctionTab
    ? tradeAuctionCreatePath(streamer.id)
    : tradeCreatePath(streamer.id, scope);
  // Anonymous viewers are sent to login and come back to the listing flow.
  const createHref = isLoggedIn ? createPath : tradeLoginHref(createPath);
  const scopeEnabled = streamer.tradeEnabled && (scope === "in_channel" || streamer.crossChannelTradeEnabled);

  // Card filter is in-channel only (MVP decision); the query is not even
  // started for the cross tab.
  //
  // #2070 フォローアップ (C4a): 名前が非公開のカードは name が "" で返るため、
  // 選択肢の表示名をクライアント（<TradeBoard>）が組み立てられるよう
  // collectionNumber も渡す。並びは listWantableCards の
  // rarity_order → 表示番号 → cardId のまま（ここで並べ替えない）。
  let filterCards: Array<{ cardId: string; name: string; collectionNumber: number | null }> = [];
  if (scopeEnabled && filterCardsTask) {
    const filterResult = await filterCardsTask;
    if (!filterResult.ok) throw filterResult.error;
    filterCards = filterResult.cards.map((card) => ({
      cardId: card.cardId,
      name: card.name,
      collectionNumber: card.collectionNumber,
    }));
  }

  const tabClass = (active: boolean) =>
    `shrink-0 rounded-lg px-4 py-2 text-sm ${
      active ? "bg-purple-600 text-white" : "bg-gray-800 text-gray-300 hover:bg-gray-700"
    }`;
  const subTabClass = (active: boolean) =>
    `shrink-0 rounded-full border px-3 py-1 text-sm ${
      active
        ? "border-purple-400 bg-purple-900/40 text-white"
        : "border-gray-600 bg-gray-800 text-gray-300 hover:bg-gray-700"
    }`;

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Link
          href={`/collection/${streamer.id}`}
          className="text-sm text-purple-400 transition-colors hover:text-purple-300"
        >
          ← {t("backToCollection")}
        </Link>
        <TradeGuideLink label={tGuide("entryLink")} />
      </div>
      <div className="mt-3 mb-4 flex items-center gap-3">
        {streamer.twitchProfileImageUrl && (
          // unoptimized: Twitch CDN image (same as StreamerCollection).
          <Image
            src={streamer.twitchProfileImageUrl}
            alt=""
            width={48}
            height={48}
            className="h-12 w-12 rounded-full"
            unoptimized
          />
        )}
        <h1 className="text-2xl font-bold text-white">
          {t("boardTitle", { channelName: streamer.twitchDisplayName })}
        </h1>
      </div>

      {!streamer.tradeEnabled ? (
        <p className="rounded-xl bg-gray-800 p-6 text-center text-gray-300">{t("tradeDisabledNotice")}</p>
      ) : (
        <>
          {/* Horizontal scroll inside the nav (not the page) keeps the four
              tabs usable at 375px. The auction tab is always linked: during
              the migration deploy window it shows a "not available yet"
              notice (design §4.6) instead of the server probing the schema
              on every board render. */}
          <nav aria-label={t("tabsLabel")} className="mb-4 flex gap-2 overflow-x-auto">
            <Link
              href={tradeBoardPath(streamer.id, "in_channel")}
              aria-current={!isAuctionTab && scope === "in_channel" ? "page" : undefined}
              className={tabClass(!isAuctionTab && scope === "in_channel")}
            >
              {t("tabInChannel")}
            </Link>
            <Link
              href={tradeBoardPath(streamer.id, "cross_channel")}
              aria-current={!isAuctionTab && scope === "cross_channel" ? "page" : undefined}
              className={tabClass(!isAuctionTab && scope === "cross_channel")}
            >
              {t("tabCrossChannel")}
            </Link>
            <Link
              href={tradeAuctionBoardPath(streamer.id, "in_channel")}
              aria-current={isAuctionTab ? "page" : undefined}
              className={tabClass(isAuctionTab)}
            >
              {t("tabAuction")}
            </Link>
            {/* オファーはログイン必須の別画面なので、ここではリンクだけを並べる。
                配信者がオフにしている場合の案内は移動先が出す。 */}
            <Link href={directOfferPath(streamer.id)} prefetch={false} className={tabClass(false)}>
              {t("tabDirectOffer")}
            </Link>
          </nav>

          {isAuctionTab && streamer.crossChannelTradeEnabled && (
            // Second level of the auction tab: this channel's auctions, or
            // other channels' auctions this channel's cards can bid on.
            <nav aria-label={t("auctionScopeLabel")} className="mb-4 flex gap-2 overflow-x-auto">
              <Link
                href={tradeAuctionBoardPath(streamer.id, "in_channel")}
                aria-current={scope === "in_channel" ? "page" : undefined}
                className={subTabClass(scope === "in_channel")}
              >
                {t("auctionScopeInChannel")}
              </Link>
              <Link
                href={tradeAuctionBoardPath(streamer.id, "cross_channel")}
                aria-current={scope === "cross_channel" ? "page" : undefined}
                className={subTabClass(scope === "cross_channel")}
              >
                {t("auctionScopeCrossChannel")}
              </Link>
            </nav>
          )}

          {!scopeEnabled ? (
            <p className="rounded-xl bg-gray-800 p-6 text-center text-gray-300">{t("crossDisabledNotice")}</p>
          ) : (
            <>
              <div className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                {isLoggedIn ? (
                  <Link href={createHref} className={CREATE_CLASS}>
                    {t(isAuctionTab ? "createAuctionButton" : "createOfferButton")} +
                  </Link>
                ) : (
                  // Plain <a>: the login URL is an API route (no prefetch).
                  <a href={createHref} className={CREATE_CLASS}>
                    {t("loginToCreate")}
                  </a>
                )}
                {isLoggedIn && (
                  <Link href="/trade/mine" className="text-center text-sm text-purple-300 hover:text-purple-200">
                    {t("myTradesLink")}
                  </Link>
                )}
              </div>
              {isAuctionTab ? (
                <TradeAuctionBoard
                  // Same remount rule as <TradeBoard> below.
                  key={`auction:${scope}:${viewerKey}`}
                  viewerKey={viewerKey}
                  streamerId={streamer.id}
                  scope={scope}
                  isLoggedIn={isLoggedIn}
                  createHref={createHref}
                  justListed={query.listed === "1"}
                />
              ) : (
                <TradeBoard
                  // Remount per tab so page/filter state never leaks across scopes,
                  // and per viewer so state seeded for another account is dropped.
                  key={`${scope}:${viewerKey}`}
                  viewerKey={viewerKey}
                  streamerId={streamer.id}
                  scope={scope}
                  isLoggedIn={isLoggedIn}
                  revealsUnownedCards={streamer.revealsUnownedCards}
                  filterCards={filterCards}
                  loginHref={tradeLoginHref(boardPath)}
                  createHref={createHref}
                  justListed={query.listed === "1"}
                />
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
