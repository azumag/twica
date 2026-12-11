import 'server-only';
import { getMaintenanceState } from '@/lib/maintenance/state';
import { unstable_cache } from 'next/cache';
import { getDb } from '@/lib/db/client';
import { logger } from '@/lib/logger.server';
import { resolvePendingRewardGrants, type CompletionRewardView } from '@/lib/pack-completion-reward';
import type { Card, PackCompletionRewardGrant } from '@/types/database';

export interface RewardWithCard {
  collection_name: string;
  reward_card_id: string;
  card: Card;
}
export const rewardCacheTag = (streamerId: string) => `pack-completion-rewards-${streamerId}`;

/** The collection page deliberately survives every failure here, so this log is
 * the only place a cause can show up: without it, a lookup that failed for
 * everyone holding a reward went unnoticed. Only code and message are copied,
 * because a database error's other fields (detail, parameters) can echo row
 * values. */
const failureCause = (error: unknown) => ({
  code: (error as { code?: unknown } | null)?.code,
  error: error instanceof Error ? error.message : String(error),
});

export async function getPackCompletionRewards(streamerId: string): Promise<RewardWithCard[]> {
  try {
    return await unstable_cache(async () => {
      const { sql } = await getDb();
      return await sql<RewardWithCard[]>`
        SELECT r.collection_name, r.reward_card_id, to_jsonb(c) AS card
        FROM public.pack_completion_rewards r JOIN public.cards c ON c.id = r.reward_card_id
        WHERE r.streamer_id = ${streamerId}::uuid ORDER BY r.collection_name`;
    }, [rewardCacheTag(streamerId)], { revalidate: 30, tags: [rewardCacheTag(streamerId)] })();
  } catch (error) {
    logger.warn('Completion reward settings unavailable; continuing collection display', failureCause(error));
    return [];
  }
}
export async function getPackCompletionRewardGrants(twitchUserId: string, streamerId: string): Promise<PackCompletionRewardGrant[]> {
  try {
    // Do not cache personal grant history: another tab may just have awarded it.
    const { sql } = await getDb();
    return await sql<PackCompletionRewardGrant[]>`SELECT * FROM public.pack_completion_reward_grants
      WHERE twitch_user_id = ${twitchUserId} AND streamer_id = ${streamerId}::uuid`;
  } catch (error) {
    logger.warn('Completion reward history unavailable; continuing collection display', failureCause(error));
    return [];
  }
}

/** Current ownership of historical bonus cards, not the current configured
 * card, is authoritative after replacement/trading/consumption. Fresh counts
 * also repair the pre-award 30-second user-card cache without revalidateTag
 * during Server Component rendering (which Next.js does not allow). */
export async function applyPackCompletionRewards(
  twitchUserId: string, streamerId: string, activeCards: Card[], ownedCards: (Card & { count: number })[],
): Promise<{ views: CompletionRewardView[]; cards: (Card & { count: number })[]; rewardCardIds: string[] }> {
  const fallback = { views: [] as CompletionRewardView[], cards: ownedCards, rewardCardIds: [] as string[] };
  try {
    const rewards = await getPackCompletionRewards(streamerId);
    // Grant history is authoritative for the badge even after a setting is
    // removed and its old reward card is re-enabled. Only an empty ownership
    // list can safely skip that personal history lookup when no setting exists.
    if (!rewards.length && !ownedCards.length) return fallback;
    let grants = await getPackCompletionRewardGrants(twitchUserId, streamerId);
    const newlyGranted = new Set<string>();
    const { sql } = await getDb();
    for (const reward of (getMaintenanceState().mode === 'off' ? resolvePendingRewardGrants(rewards, grants, activeCards, ownedCards) : [])) {
      try {
        const [row] = await sql<{ result: { granted: boolean } }[]>`
          SELECT public.grant_pack_completion_reward(${twitchUserId}, ${streamerId}::uuid,
            ${reward.collection_name}, ${reward.reward_card_id}::uuid) AS result`;
        if (row?.result.granted) newlyGranted.add(reward.collection_name);
      } catch (error) {
        logger.warn('Completion reward grant failed; continuing collection display', failureCause(error));
      }
    }
    if (rewards.length) grants = await getPackCompletionRewardGrants(twitchUserId, streamerId);
    if (!grants.length) return {
      ...fallback,
      views: rewards.map(r => ({ collectionName: r.collection_name, state: 'locked', rarity: r.card.rarity })),
    };
    const ids = [...new Set(grants.map(g => g.reward_card_id))];
    // The app's client runs with fetch_types:false (src/lib/db/client.ts), so
    // postgres.js cannot bind a JS array: it arrives as the text "a,b" and the
    // query fails with 22P02 "malformed array literal". Bind one joined string
    // and split it in SQL, as gacha.ts does. UUIDs never contain a comma.
    const historicalCards = await sql<{ card: Card; count: number }[]>`
      SELECT to_jsonb(c) AS card, count(uc.id)::integer AS count FROM public.cards c
      LEFT JOIN public.user_cards uc ON uc.card_id = c.id AND uc.user_id =
        (SELECT id FROM public.users WHERE twitch_user_id = ${twitchUserId})
      WHERE c.streamer_id = ${streamerId}::uuid AND c.id = ANY(string_to_array(${ids.join(',')}, ',')::uuid[])
      GROUP BY c.id`;
    const cardMap = new Map(historicalCards.map(row => [row.card.id, row]));
    const grantMap = new Map(grants.map(g => [g.collection_name, g]));
    const views: CompletionRewardView[] = rewards.flatMap((r): CompletionRewardView[] => {
      const grant = grantMap.get(r.collection_name);
      if (!grant) return [{ collectionName: r.collection_name, state: 'locked', rarity: r.card.rarity }];
      const historical = cardMap.get(grant.reward_card_id);
      // Deleted definitions have no artwork left to reveal; never substitute a
      // newly configured secret card for the historical award.
      if (!historical) return [];
      return [{ collectionName: r.collection_name, state: newlyGranted.has(r.collection_name) ? 'grantedNow' : 'granted', card: historical.card }];
    });
    return {
      views, rewardCardIds: ids,
      cards: [...ownedCards.filter(c => !ids.includes(c.id)), ...historicalCards.filter(r => r.count > 0).map(r => ({ ...r.card, count: r.count }))],
    };
  } catch (error) {
    logger.warn('Completion rewards unavailable; continuing collection display', failureCause(error));
    return fallback;
  }
}
