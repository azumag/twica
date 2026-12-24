import { and, eq, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { streamers as streamersTable, tradeRequests as tradeRequestsTable } from "@/lib/db/schema";
import {
  boardListingPage,
  listMyTradeOffers,
  listTradeOffers,
  listTradeOffersByCollection,
  myListingPage,
  qualifiedColumn,
  rankTradePlacements,
  toIsoTimestamp,
  TRADE_PAGE_SIZE,
  viewerUserIdOf,
  withTradeWantableColumnFallback,
  type ChoiceListingConditions,
  type TradeBoardListInput,
  type TradeCollectionOfferGroup,
  type TradeOfferDto,
  type TradeOfferStatus,
} from "@/lib/trade";
import {
  loadChoiceListings,
  myChoiceListingConditions,
  openChoiceListingConditions,
  wantsCard,
  type TradeRequestDto,
} from "@/lib/trade-requests";

// =============================================================================
// 通常出品（trade_offers）と候補つき出品（trade_requests の mode='choice'）を
// 1つの「出品」一覧にまとめる。
//
// ページの範囲は両方の表を UNION した SQL が決める（trade.ts の *ListingPage /
// rankTradePlacements）。同じ SQL を使って、通常出品の行と候補つき出品の id を並行に
// 読み、ここで新着順に合わせる。2つの文の間に行が増減しても、その回の一覧が1件
// ずれるだけで、応じる・取り消す処理は DB の RPC が改めて検証する。
// =============================================================================

function toListingDto(
  request: TradeRequestDto & { tradeable: boolean },
  context: "board" | "mine",
): TradeOfferDto {
  const first = request.choices[0];
  return {
    id: request.id,
    offeredCardId: first?.cardId ?? null,
    // 候補つき出品では offered_streamer_id は必ず入る（DB の CHECK 制約）。
    offeredStreamerId: request.offeredStreamerId ?? request.wantedStreamerId,
    wantedCardId: request.wantedCardId,
    wantedStreamerId: request.wantedStreamerId,
    offeredCard: first?.card ?? {
      name: "",
      rarity: "",
      imageUrl: null,
      collectionNumber: null,
    },
    wantedCard: request.wantedCard,
    candidates: request.choices,
    ...(request.wantedOptions ? { wantedOptions: request.wantedOptions } : {}),
    isCrossChannel: request.offeredStreamerId !== request.wantedStreamerId,
    offeredQuantity: first?.quantity ?? 1,
    // 候補つき出品の欲しい枚数は、いまは1枚だけ（DB に枚数の列が無い）。
    wantedQuantity: 1,
    status: request.status,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    completedAt: request.completedAt,
    offerer: request.requester,
    acceptedBy: null,
    offeredStreamer: request.offeredStreamer,
    wantedStreamer: request.wantedStreamer,
    isOwnOffer: request.isOwnRequest,
    ...(context === "mine"
      ? { mineRole: "offerer" as const, tradeable: request.tradeable }
      : { canAccept: request.canAccept, wantedOwnedCount: request.wantedOwnedCount }),
  };
}

async function loadListings(
  ids: readonly string[],
  context: "board" | "mine",
  twitchUserId?: string,
): Promise<TradeOfferDto[]> {
  const requests = await loadChoiceListings(ids, twitchUserId);
  return requests.map((request) => toListingDto(request, context));
}

/** 秒の小数部を6桁にそろえた文字列（"…:03.12+00:00" → "120000"）。 */
function microseconds(value: string): string {
  return (/\.(\d+)/.exec(value)?.[1] ?? "").padEnd(6, "0");
}

/**
 * SQL の ORDER BY created_at DESC, id DESC と同じ順。DB の時刻はマイクロ秒まであり、
 * Date.parse はミリ秒に丸めるので、同じミリ秒の行は小数部で比べる。順が SQL とずれると、
 * ページの境目で別の行を落とし、同じ行を次のページにもう一度出してしまう。
 */
export function newestFirst(a: TradeOfferDto, b: TradeOfferDto): number {
  const byTime =
    Date.parse(b.createdAt) - Date.parse(a.createdAt)
    || Number(microseconds(b.createdAt)) - Number(microseconds(a.createdAt));
  if (byTime !== 0) return byTime;
  return a.id === b.id ? 0 : a.id < b.id ? 1 : -1;
}

function mergePage(offers: TradeOfferDto[], listings: TradeOfferDto[], page: number) {
  const merged = [...offers, ...listings].sort(newestFirst);
  return {
    offers: merged.slice(0, TRADE_PAGE_SIZE),
    page,
    pageSize: TRADE_PAGE_SIZE,
    hasMore: merged.length > TRADE_PAGE_SIZE,
  };
}

/** 出品ボード（GET /api/trades）の1ページ。 */
export async function listTradeBoardListings(input: TradeBoardListInput) {
  const viewerUserId = input.twitchUserId ? viewerUserIdOf(input.twitchUserId) : null;
  const offered = qualifiedColumn(tradeRequestsTable.offered_streamer_id);
  const wanted = qualifiedColumn(tradeRequestsTable.wanted_streamer_id);
  const conditions: ChoiceListingConditions = (withoutWantable) => [
    ...openChoiceListingConditions(viewerUserId, withoutWantable),
    input.scope === "cross_channel"
      ? sql`(${offered} <> ${wanted} AND ${input.streamerId}::uuid IN (${offered}, ${wanted}))`
      : sql`(${offered} = ${wanted} AND ${offered} = ${input.streamerId}::uuid)`,
    // カードでの絞り込みは、閲覧者が渡せる欲しいカードのどれか1つに一致すれば出す。
    ...(input.wantedCardId
      ? [wantsCard(input.wantedCardId, viewerUserId, withoutWantable)]
      : []),
    ...(input.offeredCardId
      ? [sql`EXISTS (
          SELECT 1 FROM trade_request_choices AS filter_choice
          WHERE filter_choice.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
            AND filter_choice.card_id = ${input.offeredCardId}::uuid
        )`]
      : []),
  ];

  const listChoices = async () => {
    const rows = await withTradeWantableColumnFallback((withoutWantable) =>
      withDbRetry(
        async () => {
          const { db } = await getDb();
          const page = boardListingPage(db, input, withoutWantable, conditions);
          return db
            .select({ id: tradeRequestsTable.id })
            .from(tradeRequestsTable)
            .innerJoin(page, eq(page.id, tradeRequestsTable.id));
        },
        "trade-listings:board-choices",
        { idempotent: true },
      ),
    );
    return loadListings(rows.map((row) => row.id), "board", input.twitchUserId);
  };

  const [{ offers }, listings] = await Promise.all([
    listTradeOffers(input, conditions),
    listChoices(),
  ]);
  return mergePage(offers, listings, input.page);
}

/** マイトレード（GET /api/trades/mine とハブの初期表示）の1ページ。 */
export async function listMyTradeListings(
  twitchUserId: string,
  options: { status?: TradeOfferStatus; page?: number } = {},
) {
  // 成立した候補つき出品は trade_offers の履歴行として既に含まれる。
  if (options.status === "completed") return listMyTradeOffers(twitchUserId, options);

  const conditions: ChoiceListingConditions = () =>
    myChoiceListingConditions(viewerUserIdOf(twitchUserId), options.status);

  const listChoices = async () => {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        // withoutWantable は公開条件だけが使う。自分の一覧の条件には影響しない。
        const page = myListingPage(db, twitchUserId, options, false, conditions);
        return db
          .select({ id: tradeRequestsTable.id })
          .from(tradeRequestsTable)
          .innerJoin(page, eq(page.id, tradeRequestsTable.id));
      },
      "trade-listings:mine-choices",
      { idempotent: true },
    );
    return loadListings(rows.map((row) => row.id), "mine", twitchUserId);
  };

  const [{ offers }, listings] = await Promise.all([
    listMyTradeOffers(twitchUserId, options, conditions),
    listChoices(),
  ]);
  return mergePage(offers, listings, options.page ?? 1);
}

/** ハブのコレクション別一覧（初期表示と展開 API）。 */
export async function listTradeListingsByCollection(input: {
  twitchUserId: string;
  streamerId?: string;
  page?: number;
}): Promise<TradeCollectionOfferGroup[]> {
  const conditions: ChoiceListingConditions = (withoutWantable) =>
    openChoiceListingConditions(viewerUserIdOf(input.twitchUserId), withoutWantable);

  const listChoices = async () => {
    const rows = await withTradeWantableColumnFallback((withoutWantable) =>
      withDbRetry(
        async () => {
          const { db } = await getDb();
          const { ranked, rankedConditions } = rankTradePlacements(
            db,
            input,
            withoutWantable,
            conditions,
          );
          return db
            .select({
              id: tradeRequestsTable.id,
              streamer: {
                id: streamersTable.id,
                twitchUsername: streamersTable.twitch_username,
                twitchDisplayName: streamersTable.twitch_display_name,
                twitchProfileImageUrl: streamersTable.twitch_profile_image_url,
              },
              total: ranked.total,
              latestCreatedAt: ranked.latestCreatedAt,
            })
            .from(ranked)
            .innerJoin(tradeRequestsTable, eq(tradeRequestsTable.id, ranked.offerId))
            .innerJoin(streamersTable, eq(streamersTable.id, ranked.placementStreamerId))
            .where(and(...rankedConditions));
        },
        "trade-listings:collection-choices",
        { idempotent: true },
      ),
    );
    // クロスの出品は両方のコレクションに出るので、id の重複を除いて1回だけ読む。
    const listings = await loadListings(
      [...new Set(rows.map((row) => row.id))],
      "board",
      input.twitchUserId,
    );
    const byId = new Map(listings.map((listing) => [listing.id, listing]));
    return rows.flatMap((row) => {
      const listing = byId.get(row.id);
      return listing ? [{ ...row, listing }] : [];
    });
  };

  const [offerGroups, choices] = await Promise.all([
    listTradeOffersByCollection(input, conditions),
    listChoices(),
  ]);

  // total と latestCreatedAt は両方の表を合わせた集計なので、どちらの行から取っても同じ。
  const groups = new Map(offerGroups.map((group) => [group.streamer.id, group]));
  for (const row of choices) {
    const group = groups.get(row.streamer.id);
    if (group) {
      group.offers.push(row.listing);
    } else {
      groups.set(row.streamer.id, {
        streamer: row.streamer,
        offers: [row.listing],
        total: Number(row.total),
        latestCreatedAt: toIsoTimestamp(row.latestCreatedAt),
      });
    }
  }
  for (const group of groups.values()) group.offers.sort(newestFirst);
  return [...groups.values()];
}
