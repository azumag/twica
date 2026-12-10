import { applyPackCompletionRewards } from '@/lib/services/pack-completion-reward';
import { redirect, notFound } from "next/navigation";
import { getSession } from "@/lib/session";
import {
  getUserCardsForStreamer,
  getStreamerById,
  getActiveCardsForStreamer,
  getAllCardsForStreamer,
  getCollectionCompletions,
  recordCollectionCompletion,
  recordPackCompletion,
} from "@/lib/dashboard-data";
import {
  countOwnedActiveCardTypes,
  createCollectionNumberMap,
  sortCollectedCards,
} from "@/lib/collection-utils";
import {
  computePackProgress,
  deriveCollectionPackGroups,
} from "@/lib/collection-packs";
import StreamerCollection from "@/components/StreamerCollection";
import { hasEnabledCardExchangeRules } from "@/lib/card-exchange/entry";
import { CARD_EXCHANGE_UI_VISIBLE } from "@/lib/constants";
import type { StreamerCollectionCard } from "@/components/StreamerCollection";
import { aggregateCustomRarities } from "@/lib/rarity";
import {
  normalizeAlbumDefaultView,
  sanitizeAlbumGridSizeMap,
} from "@/lib/collection-album";
import {
  resolveDuplicateTier,
  sanitizeDuplicateDisplayTiers,
} from "@/lib/duplicate-display-tiers";
import {
  allUnownedCardItemsVisible,
  resolveUnownedCardVisibility,
} from "@/lib/unowned-card-visibility";

// Note: Page is automatically dynamic due to cookies() usage in getSession()
// cookies()使用により自動的に動的ページになるため、force-dynamicは不要

/**
 * 「今達成しているのに達成レコードがまだ無い」場合に、表示用の履歴へ
 * 楽観的な達成エントリを合成する（挿入完了を待たずに達成日時を出すための
 * 既存パターンを、全体/パック別で共有できるよう関数化。Issue #557）。
 * Synthesize an optimistic "just completed" entry when the achievement isn't
 * persisted yet — shared by the overall and per-pack displays.
 */
function withOptimisticCompletion(
  history: { total_cards: number; completed_at: string }[],
  progress: { owned: number; total: number },
): { total_cards: number; completed_at: string }[] {
  const isComplete = progress.total > 0 && progress.owned >= progress.total;
  const hasRecord = history.some((record) => record.total_cards === progress.total);
  return isComplete && !hasRecord
    ? [{ total_cards: progress.total, completed_at: new Date().toISOString() }, ...history]
    : history;
}

/**
 * Streamer-specific collection page
 * Shows only the cards the user has collected from a specific streamer
 * 配信者別コレクションページ
 * ユーザーが特定の配信者から獲得したカードのみを表示
 */
export default async function StreamerCollectionPage({
  params,
}: {
  params: Promise<{ streamerId: string }>;
}) {
  const { streamerId } = await params;
  const session = await getSession();

  // If not logged in, redirect to login with return URL
  // 未ログインの場合、ログインページへリダイレクトし、ログイン後に戻る
  // Note: We pass returnTo as a query parameter since cookies cannot be set in Server Components
  // Server ComponentではCookieを設定できないため、クエリパラメータでreturnToを渡す
  if (!session) {
    const returnTo = encodeURIComponent(`/collection/${streamerId}`);
    redirect(`/api/auth/twitch/login?redirect=true&returnTo=${returnTo}`);
  }

  // Get streamer info
  // 配信者情報を取得
  const streamer = await getStreamerById(streamerId);
  if (!streamer) {
    notFound();
  }

  // Fetch user's cards, all active cards, and completion history in parallel
  // ユーザー所持カード・全アクティブカード・コンプリート履歴を並列取得
  const [initialUserCards, activeCards, allCards, completionHistory, exchangeAvailable] = await Promise.all([
    getUserCardsForStreamer(session.twitchUserId, streamerId),
    getActiveCardsForStreamer(streamerId),
    // 表示番号（#N）の入力は「その配信者の全カード（無効化含む）」でなければ
    // ならない。アクティブカードだけを渡すと無効化カードの分だけ番号がずれ、
    // トレード側（src/lib/trade.ts の番号表）と一致しなくなる。
    getAllCardsForStreamer(streamerId),
    getCollectionCompletions(session.twitchUserId, streamerId),
    // 公式交換所の入口ボタンの判定。公開前は問い合わせもしない。失敗は false になる。
    CARD_EXCHANGE_UI_VISIBLE ? hasEnabledCardExchangeRules(streamerId) : false,
  ]);

  const rewardResult = await applyPackCompletionRewards(session.twitchUserId, streamerId, activeCards, initialUserCards);
  const userCards = rewardResult.cards;
  const rewardCardIds = new Set(rewardResult.rewardCardIds);
  const activeCardIds = new Set(activeCards.map((card) => card.id));
  // トレードの DTO と同じ createCollectionNumberMap を、同じ「全カード」集合へ
  // 適用する。表示集合（所有カード + 公開された未所持カード）は変えず、
  // 番号表だけをトレードと揃える。
  const collectionNumberMap = createCollectionNumberMap(allCards);
  // Issue #1782: 配信者がレアリティ別に設定した「被り枚数 → 表示段階」のしきい値。
  // デプロイ窓で列が未作成の間は undefined になるため、sanitize で空マップ
  // （＝全カード段階 0 = バッジなし）へ fail-closed に倒す。
  const duplicateDisplayTiers = sanitizeDuplicateDisplayTiers(streamer.duplicate_display_tiers);

  const ownedCards: StreamerCollectionCard[] = sortCollectedCards(userCards).map((card) => ({
    ...card,
    count: card.count,
    isOwned: true,
    isCompletionReward: rewardCardIds.has(card.id),
    collectionNumber: collectionNumberMap.get(card.id),
    // Issue #1782: 所有枚数とレアリティから表示段階を解決する（0 = バッジなし）。
    duplicateTier: resolveDuplicateTier(duplicateDisplayTiers, card.rarity, card.count),
  }));

  // 未所持カードの視聴者向け表示（Issue #395）
  // Unowned-card visibility for viewers (Issue #395):
  //  - show_unowned_cards=false (default): viewer sees only owned cards (legacy behavior)
  //  - show_unowned_cards=true: viewer also sees unowned active cards (sorted by rarity, after owned)
  //
  // Issue #2070 フォローアップ: 公開可否は名前・画像・説明の項目別に解決する。
  // getStreamerById は通常経路で streamers の全列（新3列を含む）を取得し、
  // デプロイ窓で 42703 になった場合だけ STREAMERS_SAFE_COLUMNS（新3列を含まない）
  // へ縮退する。その場合は resolveUnownedCardVisibility が旧 show_unowned_card_details
  // から導出し、欠落を fail-closed に扱う（詳細は src/lib/unowned-card-visibility.ts の
  // 規則 a〜d を参照）。ここで列を個別に足す必要はない。
  const unownedCardVisibility = resolveUnownedCardVisibility(streamer);

  // Client-side masking cannot protect the RSC payload. For private unowned
  // cards, copy only public metadata and use neutral values for the detail
  // fields required by the grid's Card type. Do not spread the database row:
  // skill names, drop rates or future columns could otherwise reveal private
  // details. 項目別公開でも同じ方針を徹底し、非公開項目の実値（name /
  // image_url / description）はこの時点で落としてから props へ渡す。
  // クライアント側のマスクは表示上の保険であり、RSC ペイロード防御の代わりにはならない。
  const ownedCardIds = new Set(ownedCards.map((card) => card.id));
  const unownedCards: StreamerCollectionCard[] = streamer.show_unowned_cards
    ? sortCollectedCards(
        activeCards.filter((card) => !ownedCardIds.has(card.id))
      ).map((card) => ({
        // 公開メタデータ: 図鑑番号・レアリティ・パック絞り込み・並び順に必要な
        // 列だけを明示的にコピーする。...(spread) は使わない。
        id: card.id,
        streamer_id: card.streamer_id,
        // レアリティと表示番号は常に公開（Issue #2070 の要件）。
        rarity: card.rarity,
        card_number: card.card_number,
        collection_name: card.collection_name,
        is_active: card.is_active,
        created_at: card.created_at,
        updated_at: "",
        // 項目別の公開判定。非公開項目は空文字 / null にして実値を落とす。
        name: unownedCardVisibility.name ? card.name : "",
        description: unownedCardVisibility.description ? card.description : null,
        image_url: unownedCardVisibility.image ? card.image_url : null,
        // 余白色は画像の表示属性なので、画像非公開時は併せて落とす。
        image_padding_color: unownedCardVisibility.image
          ? card.image_padding_color
          : null,
        // ステータス（HP/攻撃/防御/速度/スキル）は項目別公開の設定対象外。
        // 未所持カードには常に中立値を渡し、実値を RSC ペイロードへ載せない。
        // これは詳細公開時も同じ（以前はカード行を spread していたが、
        // 設定対象外の実値までクライアントへ送っていた）。
        max_issuance_count: null,
        drop_rate: 0,
        intra_rarity_weight: 0,
        hp: 0,
        atk: 0,
        def: 0,
        spd: 0,
        skill_type: "attack" as const,
        skill_name: "",
        skill_power: 0,
        count: 0,
        isOwned: false,
        collectionNumber: collectionNumberMap.get(card.id),
      }))
    : [];

  // 付与履歴は現在所持を意味しない。serviceが最新countで補正したカードを
  // 正本とし、未所持報酬は「3項目すべて公開」の場合だけクライアントへ渡す。
  // 部分公開のカードを報酬一覧へ出すと、非公開項目の実値が報酬オブジェクト経由で
  // RSC ペイロードに載るため、既存挙動を保つ保守的な条件に限定する（項目別の
  // 報酬表示は後続タスク）。allUnownedCardItemsVisible は show_unowned_cards が
  // false なら resolve が全 false を返すため、マスタースイッチも間接的に効く。
  const showUnownedRewardDetails = allUnownedCardItemsVisible(unownedCardVisibility);
  const completionRewards = rewardResult.views.filter((view) =>
    view.state === 'locked' || ownedCardIds.has(view.card?.id ?? '') || showUnownedRewardDetails
  );

  // 所持カードを先頭に、未所持カードを後ろに連結
  // Owned cards first, unowned cards appended after — keeps "your collection" at the top.
  const cards: StreamerCollectionCard[] = [...ownedCards, ...unownedCards];

  // Calculate collection statistics — 未所持カードはカウントしない（所持実績のみ）
  // Stats summarize the viewer's actual ownership; unowned cards are excluded.
  const customRarities = aggregateCustomRarities(ownedCards);

  const stats = {
    total: ownedCards.reduce((sum, c) => sum + c.count, 0),
    unique: ownedCards.length,
    legendary: ownedCards.filter((c) => c.rarity === "legendary").length,
    epic: ownedCards.filter((c) => c.rarity === "epic").length,
    rare: ownedCards.filter((c) => c.rarity === "rare").length,
    common: ownedCards.filter((c) => c.rarity === "common").length,
    customRarities,
  };

  // Issue #557: 履歴はパック次元 (collection_name) 付きで返るようになった。
  // 全体コンプリートの既存ロジックは collection_name IS NULL の行だけを見る
  // （デプロイ窓で列が無い間は全行が null にフォールバックするため従来同等）。
  const overallCompletionHistory = completionHistory
    .filter((record) => record.collection_name === null)
    .map(({ total_cards, completed_at }) => ({ total_cards, completed_at }));

  const progress = {
    owned: countOwnedActiveCardTypes(ownedCards, activeCardIds),
    total: activeCards.length,
  };
  const isCurrentComplete = progress.total > 0 && progress.owned >= progress.total;
  const completionHistoryForDisplay = withOptimisticCompletion(overallCompletionHistory, progress);

  // Issue #557: アクティブカードからパックグループを導出（カタログ順、
  // カタログ外の孤立名は末尾、未分類カードがあればデフォルトパックを先頭）。
  // デプロイ窓で card_pack_names / default_card_pack_name 列が無い間は
  // プロパティ自体が undefined になるため ?? でフォールバックする。
  const packGroups = deriveCollectionPackGroups(activeCards, streamer.card_pack_names ?? []);

  // 名前付きパックが1つも使われていない配信者では、パック機能を一切出さない
  // （フィルタUI非表示・パック別達成の記録もしない）。デフォルトパックのみの
  // 状態は全体コンプリートと情報として同一で、UIにも表示されない記録を書く
  // 意味がないため（YAGNI）。
  const hasNamedPacks = packGroups.some((group) => !group.isDefault);

  const packs = hasNamedPacks
    ? packGroups.map((group) => {
        const packProgress = computePackProgress(ownedCards, activeCards, group.key);
        const packHistory = completionHistory
          .filter((record) => record.collection_name === group.key)
          .map(({ total_cards, completed_at }) => ({ total_cards, completed_at }));
        return {
          key: group.key,
          // デフォルトパックの表示名は配信者のオーバーライド
          // (default_card_pack_name)。null はクライアント側で汎用ラベルに
          // フォールバックする。
          displayName: group.isDefault ? (streamer.default_card_pack_name ?? null) : group.key,
          progress: packProgress,
          completionHistory: withOptimisticCompletion(packHistory, packProgress),
          isComplete: packProgress.total > 0 && packProgress.owned >= packProgress.total,
          hasStoredRecord: packHistory.some(
            (record) => record.total_cards === packProgress.total
          ),
        };
      })
    : [];

  // コンプリート達成時にDBに記録（awaitしないとWorkers打ち切りで記録が失われる）
  // insert + 一意インデックス違反(23505)無視のため重複時はスキップされる。
  // パック別は取得済み履歴に同一達成が既にあれば書き込み自体を省略する
  // （毎表示のNパック分の冗長INSERTを避ける。省略判定が競合レースに負けても
  // 23505を握り潰すだけなので安全）。全体コンプリートは従来どおり達成中は
  // 常に記録を試みる（既存挙動の維持）。
  const recordTasks: Promise<void>[] = [];
  if (isCurrentComplete) {
    recordTasks.push(recordCollectionCompletion(session.twitchUserId, streamerId, progress.total));
  }
  for (const pack of packs) {
    if (pack.isComplete && !pack.hasStoredRecord) {
      recordTasks.push(
        recordPackCompletion(session.twitchUserId, streamerId, pack.progress.total, pack.key)
      );
    }
  }
  if (recordTasks.length > 0) {
    await Promise.all(recordTasks);
  }

  return (
    <StreamerCollection
      streamer={streamer}
      completionRewards={completionRewards}
      cards={cards}
      stats={stats}
      progress={progress}
      // visibleCardTypes は「視聴者がページ上で見ている種類数」(所持 + 表示中の未所持)
      // visibleCardTypes is the number of card types the viewer sees on this page.
      visibleCardTypes={cards.length}
      completionHistory={completionHistoryForDisplay}
      // 未所持カードの名前/画像/説明を項目別に隠すためのフラグ（Issue #2070
      // フォローアップ）。実値は上でマスク済み。ここで渡すのは公開可否の boolean だけ。
      unownedCardVisibility={unownedCardVisibility}
      // #726: getStreamerById selects every streamers column, so trade_enabled
      // is present at runtime (the shared Streamer type predates it). During
      // the trade-columns deploy window the safe-column fallback omits it and
      // the button stays hidden (fail closed).
      tradeEnabled={(streamer as typeof streamer & { trade_enabled?: boolean }).trade_enabled === true}
      exchangeAvailable={exchangeAvailable}
      // #1765 フォローアップ: 配信者がパックごとに指定したアルバムの並び N と、
      // コレクションページの初期表示モード。デプロイ窓で列が未作成の間は
      // undefined になるため、安全側（3×3 / カード表示）へ縮退させる。
      albumGridSizes={sanitizeAlbumGridSizeMap(streamer.pack_album_grid_sizes)}
      albumDefaultView={normalizeAlbumDefaultView(streamer.collection_default_view)}
      // Issue #557: パック絞り込みタブ。isComplete/hasStoredRecord は記録判定用の
      // サーバー内部値なのでUIへは渡さない。
      packs={packs.map(({ key, displayName, progress: packProgress, completionHistory: packCompletionHistory }) => ({
        key,
        displayName,
        progress: packProgress,
        completionHistory: packCompletionHistory,
      }))}
    />
  );
}
