import {
  listCrossTradePartnerStreamers,
  listWantableCards,
  type TradeStreamerSummary,
  type WantableCard,
} from "@/lib/trade";
import type { TradeRequestDto } from "@/lib/trade-requests";
import { loadAllowedWantedByOffered } from "@/lib/trade-wanted-restrictions";
import { logger } from "@/lib/logger";

export type TradeRequestProposalCatalogEntry = {
  streamer: TradeStreamerSummary;
  cards: WantableCard[];
};

/**
 * Proposal form catalogue for an open request: the wanted card's streamer
 * (in-channel) plus cross-channel partner streamers the viewer can trade
 * with. Each catalogue is filtered by listWantableCards (visibility masking
 * and exchange rules in SQL); the RPC remains authoritative about the
 * requester's visibility of the proposed wanted card.
 *
 * A failure must not break the detail page: log and fall back to an empty
 * catalogue (the proposal form then shows "no selectable cards").
 */
export async function loadTradeRequestProposalCatalog(input: {
  twitchUserId: string;
  request: TradeRequestDto;
}): Promise<TradeRequestProposalCatalogEntry[]> {
  const base = input.request.wantedStreamer;
  if (!base) return [];
  const excludeCardId = input.request.wantedCardId;
  const filterCards = (cards: WantableCard[]) =>
    cards.filter((card) => card.cardId !== excludeCardId);
  try {
    const [sameCards, partners] = await Promise.all([
      listWantableCards(input.twitchUserId, input.request.wantedStreamerId),
      listCrossTradePartnerStreamers(input.twitchUserId, input.request.wantedStreamerId),
    ]);
    const entries: TradeRequestProposalCatalogEntry[] = [];
    const same = filterCards(sameCards);
    if (same.length > 0) entries.push({ streamer: base, cards: same });
    const partnerEntries = await Promise.all(
      partners.map(async (partner) => ({
        streamer: partner,
        cards: filterCards(await listWantableCards(input.twitchUserId, partner.id)),
      })),
    );
    for (const entry of partnerEntries) {
      if (entry.cards.length > 0) entries.push(entry);
    }
    // A の配信者が交換対象の制限（allowlist）を持つ場合、提案で求める B も
    // その許可済みカードに絞る（RPC で 409 になるカードを並べない）。
    const wantedCardId = input.request.wantedCardId;
    if (wantedCardId) {
      const selectable = new Set(
        entries.flatMap((entry) => entry.cards.map((card) => card.cardId)),
      );
      const allowedMap = await loadAllowedWantedByOffered([wantedCardId], selectable);
      const allowed = allowedMap[wantedCardId];
      if (allowed) {
        const allowedSet = new Set(allowed);
        return entries
          .map((entry) => ({
            ...entry,
            cards: entry.cards.filter((card) => allowedSet.has(card.cardId)),
          }))
          .filter((entry) => entry.cards.length > 0);
      }
    }
    return entries;
  } catch (error) {
    logger.warn("trade request proposal catalogue failed; showing no selectable cards", {
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
