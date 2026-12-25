import { getTranslations } from 'next-intl/server';
import { getRewardCardProtectionPack } from '@/lib/pack-completion-reward-errors';
import { type NextRequest, NextResponse } from "next/server";
import { getSession, canUseStreamerFeatures } from "@/lib/session";

import {
  validateCardName,
  validateCardDescription,
  validateImageUrl,
  validateRarity,
  validateImagePaddingColor,
} from "@/lib/validations";
import { handleApiError, handleDatabaseError } from "@/lib/error-handler";
import { checkRateLimit, rateLimits, getRateLimitIdentifier, retryAfterSeconds } from "@/lib/rate-limit";
import { extractTwitchUserId } from "@/types/database";
import { ERROR_MESSAGES } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { logger } from "@/lib/logger.server";
import { deleteOwnedStorageImage } from "@/lib/storage-cleanup";
import { isAssignableImageUrl } from "@/lib/storage-utils";
import { recalculateIfAutoMode } from "@/lib/recalculate-drop-rates";
import { CARD_NUMBER_MESSAGES, isCardNumberConflictError } from "@/lib/card-number-errors";
import { CARD_ISSUANCE_MESSAGES, parseCardIssuanceLimit } from "@/lib/card-issuance";
import { resolveCollectionNameField, isRegisteredOrUnchanged } from "@/lib/validation/collection-name";
import { isMissingCardPackNamesColumnError } from "@/lib/collections/collection-existence";
// -----------------------------------------------------------------------------
// #663 (#570/#572 パイロット踏襲): PlanetScale 接続。PUT/DELETE とも読み取り
// （所有権確認）と書き込み（UPDATE/DELETE）が混在するため、関数全体を
// PlanetScale の単一接続を使用する（token-manager.ts の getBotAccountForChat と
// 置き、getDb() は withDbRetry の queryFn 内で呼ぶ規約(src/lib/db/retry.ts 参照)。
// -----------------------------------------------------------------------------
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";

import { withDbRetry } from "@/lib/db/retry";
import { cards as cardsTable, streamers as streamersTable } from "@/lib/db/schema";
import { revalidateTag } from "next/cache";
import { cardsListCacheTag, updateCardTradeWantable } from "@/lib/card-trade-wantable";
import { writeCardAnimationDurationMs, normalizeAnimationDurationMs, MAX_ANIMATION_DURATION_MS } from "@/lib/card-animation-duration";
import { normalizeCardSoundUrl, normalizeCardSoundVolume, writeCardSound } from "@/lib/card-sound";
import { isAllowedSoundUrl } from "@/lib/gacha-sound-rules";
import type { ApiRateLimitResponse } from "@/types/api";

// pg (postgres.js) が throw するエラーの汎用形状。card-number-errors.ts /
// 両対応の汎用判定（error.code の SQLSTATE、error.message のテキスト一致）のため、
// この形にキャストするだけで pg のエラーも判定できる（新規ヘルパーは作らない）。
type CardsSchemaError = { message?: string; code?: string; details?: string; hint?: string } | null | undefined;

function extractRarityWeights(streamers: unknown): Record<string, number> | null {
  if (!streamers) return null;
  if (Array.isArray(streamers)) {
    const first = streamers[0];
    if (first && typeof first === "object" && "rarity_weights" in first) {
      return (first as { rarity_weights: Record<string, number> | null }).rarity_weights;
    }
    return null;
  }
  if (typeof streamers === "object" && "rarity_weights" in streamers) {
    return (streamers as { rarity_weights: Record<string, number> | null }).rarity_weights;
  }
  return null;
}

// Issue #393再設計: streamers埋め込みからcard_pack_names(事前登録パック一覧)を読む。
// extractRarityWeightsと同じ「array/objectどちらの埋め込み形状にも対応する」パターン。
function extractCardPackNames(streamers: unknown): string[] {
  const readFrom = (value: unknown): string[] => {
                     if (value && typeof value === "object" && "card_pack_names" in value) {
      const raw = (value as { card_pack_names: unknown }).card_pack_names;
      return Array.isArray(raw) ? (raw as string[]) : [];
    }
    return [];
  };
  if (!streamers) return [];
  if (Array.isArray(streamers)) return readFrom(streamers[0]);
  return readFrom(streamers);
}

// デプロイ窓フォールバックで card_pack_names 列を落とした埋め込みを再構成する際、
// extractCardPackNames が常に空配列を安全に読めるよう明示的に空配列を注入する。


// PUT のオーナーシップ確認 SELECT（cards INNER JOIN streamers）が返す行の pg 直結形状。
// デプロイ窓フォールバックで card_pack_names / collection_name を落とした場合も
// 同じ形状（該当フィールドはフォールバック値）で返すことで、呼び出し側の再構成
// ロジックを1本化する。
interface CardOwnershipRowPg {
  streamer_id: string;
  image_url: string | null;
  rarity: string;
  is_active: boolean | null;
  intra_rarity_weight: number;
  collection_name: string | null;
  twitch_user_id: string;
  rarity_weights: Record<string, number> | null;
  card_pack_names: string[];
}

async function selectCardOwnershipFull(id: string): Promise<CardOwnershipRowPg | null> {
  const rows = await withDbRetry(
    async () => {
      // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
      const { db } = await getDb();
      return db
        .select({
          streamer_id: cardsTable.streamer_id,
          image_url: cardsTable.image_url,
          rarity: cardsTable.rarity,
          is_active: cardsTable.is_active,
          intra_rarity_weight: cardsTable.intra_rarity_weight,
          collection_name: cardsTable.collection_name,
          twitch_user_id: streamersTable.twitch_user_id,
          rarity_weights: streamersTable.rarity_weights,
          card_pack_names: streamersTable.card_pack_names,
        })
        .from(cardsTable)
        .innerJoin(streamersTable, eq(streamersTable.id, cardsTable.streamer_id))
        .where(eq(cardsTable.id, id))
        .limit(1);
    },
    "Cards API PUT: ownership check",
    { idempotent: true }
  );
  return rows[0] ?? null;
}

async function selectCardOwnershipWithoutCardPackNames(id: string): Promise<CardOwnershipRowPg | null> {
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select({
          streamer_id: cardsTable.streamer_id,
          image_url: cardsTable.image_url,
          rarity: cardsTable.rarity,
          is_active: cardsTable.is_active,
          intra_rarity_weight: cardsTable.intra_rarity_weight,
          collection_name: cardsTable.collection_name,
          twitch_user_id: streamersTable.twitch_user_id,
          rarity_weights: streamersTable.rarity_weights,
        })
        .from(cardsTable)
        .innerJoin(streamersTable, eq(streamersTable.id, cardsTable.streamer_id))
        .where(eq(cardsTable.id, id))
        .limit(1);
    },
    "Cards API PUT: ownership check (retry without card_pack_names)",
    { idempotent: true }
  );
  const row = rows[0];
  return row ? { ...row, card_pack_names: [] } : null;
}

/**
 * PUT /api/cards/[id] のオーナーシップ確認 SELECT（cards INNER JOIN streamers、
 * card_pack_names デプロイ窓フォールバック付き）の pg 直結実装 (#663)。
 *
 * - `streamers!cards_streamer_id_fkey!inner(...)` は
 *   `.innerJoin(streamersTable, eq(streamersTable.id, cardsTable.streamer_id))`
 *   が等価（FK: streamers.id = cards.streamer_id 上の INNER JOIN）。
 * - 取得した行は既存の extractTwitchUserId/extractRarityWeights/
 *   extractCardPackNames ヘルパーがそのまま使えるよう、
 *   `{ ...cardFields, streamers: { twitch_user_id, rarity_weights, card_pack_names } }`
 *   の同じネスト形状に再構成する。
 * - 想定外のエラーを含め、いずれの取得も最終的に失敗した場合は throw せず
 *   `!card` だけで 403 に倒しており（cardSelectError は「フォールバック判定」
 *   にのみ使われる）、同じ外部挙動に合わせるため。
 *
 * #954: 以前は collection_name 列の欠落（Issue #269）時に collection_name と
 * card_pack_names を併せて落として再試行する2段階目のフォールバック
 * （selectCardOwnershipWithoutCollectionAndPackNames）も持っていたが、#834
 * (PR #953) と同じ手順で PlanetScale 本番・preview の information_schema.columns
 * 実測により cards.collection_name の実在を確認したため撤去した（Issue #954）。
 * card_pack_names（streamers 側の別列、#954 の実測対象外）のフォールバックは
 * 残す。
 */
async function fetchCardForUpdatePg(id: string): Promise<{
  card: {
    streamer_id: string;
    image_url: string | null;
    rarity: string;
    is_active: boolean | null;
    intra_rarity_weight: number;
    collection_name: string | null;
    streamers: { twitch_user_id: string; rarity_weights: Record<string, number> | null; card_pack_names: string[] };
  } | null;
  cardPackNamesUnavailable: boolean;
}> {
  let cardPackNamesUnavailable = false;
  let row: CardOwnershipRowPg | null = null;
  let currentError: unknown = null;

  try {
    row = await selectCardOwnershipFull(id);
  } catch (error) {
    currentError = error;
  }

  // Issue #393再設計: card_pack_names(事前登録パック一覧、streamers埋め込み内)
  // がデプロイ窓で未検出の場合、それだけ外して再試行する。
  if (currentError && isMissingCardPackNamesColumnError(currentError as CardsSchemaError)) {
    cardPackNamesUnavailable = true;
    currentError = null;
    try {
      row = await selectCardOwnershipWithoutCardPackNames(id);
    } catch (error) {
      currentError = error;
    }
  }

  if (currentError || !row) {
    return { card: null, cardPackNamesUnavailable };
  }

  return {
    card: {
      streamer_id: row.streamer_id,
      image_url: row.image_url,
      rarity: row.rarity,
      is_active: row.is_active,
      intra_rarity_weight: row.intra_rarity_weight,
      collection_name: row.collection_name,
      streamers: {
        twitch_user_id: row.twitch_user_id,
        rarity_weights: row.rarity_weights,
        card_pack_names: row.card_pack_names,
      },
    },
    cardPackNamesUnavailable,
  };
}

/**
 * PUT /api/cards/[id] のカード UPDATE の pg 直結実装 (#663 self-review fix)。
 *
 * - `.update(...).eq("id", id).select().maybeSingle()` は
 *   `.update(...).set(...).where(eq(id, ...)).returning()` が等価。
 * - リクエストボディの明示的な最終値を書き込む UPDATE のため冪等（リトライ可）。
 * - unique_violation (23505) は呼び出し元(PUT)で isCardNumberConflictError
 *
 * #834/#954: 以前は card_number → max_issuance_count → collection_name の
 * 3段階の「入力値から該当フィールドを削って再試行」デプロイ窓フォールバックと、
 * 末尾に image_padding_color 用の CARDS_COLUMNS_WITHOUT_PADDING_COLOR 明示列
 * RETURNING 再試行（#899）を持っていたが、いずれも撤去した。
 *
 * 撤去の根拠（Issue #954、#834 (PR #953) と同じ手順）:
 * PlanetScale 本番・preview の information_schema.columns 実測で 4列とも実在を
 * 確認した（#834 実測対象外だった max_issuance_count / collection_name /
 * image_padding_color を含む）。列が実在する環境では全フォールバックは到達しない
 * 死に分岐である。
 *
 * 補足（INSERT との構造差）: UPDATE の SET 句は updateData の列のみを含むため、
 * 「フィールド削除＋明示列 RETURNING」の再試行は INSERT 経路と異なり、列が真に
 * 欠落する環境でも技術的には成功し得た。ただし本実測で列が実在することが確認
 * できた以上、その再試行は発火しない死に分岐であり、撤去の根拠に影響しない
 * （INSERT 側で効かなかった構造的理由の詳細は src/app/api/cards/route.ts の
 * insertCardPg コメント参照）。
 * 無指定 `.returning()` の単一経路へ戻す。
 */
async function updateCardPg(
  id: string,
  updateDataInitial: Record<string, unknown>
): Promise<{ updatedCard: Record<string, unknown> | null; error: unknown }> {
  const updateData = { ...updateDataInitial };

  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .update(cardsTable)
          .set(updateData as Partial<typeof cardsTable.$inferInsert>)
          .where(eq(cardsTable.id, id))
          .returning();
      },
      "Cards API PUT: update card",
      // 明示的な最終値を書く UPDATE のため冪等（リトライ可）
      { idempotent: true }
    );
    return { updatedCard: rows[0] ?? null, error: null };
  } catch (error) {
    return { updatedCard: null, error };
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const csrfValidation = await validateCSRFToken(request)
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: csrfValidation.error || ERROR_MESSAGES.FORBIDDEN, code: 'CSRF_VALIDATION_FAILED' },
      { status: 403 }
    )
  }

  const session = await getSession();

  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId);
  const rateLimitResult = await checkRateLimit(rateLimits.cardsId, identifier);

  if (!rateLimitResult.success) {
    return NextResponse.json<ApiRateLimitResponse>(
      {
        error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
        retryAfter: retryAfterSeconds(rateLimitResult.reset)
      },
      {
        status: 429,
        headers: {
          'X-RateLimit-Limit': String(rateLimitResult.limit),
          'X-RateLimit-Remaining': String(rateLimitResult.remaining),
          'X-RateLimit-Reset': String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  const { id } = await params;

  try {

    const body = await request.json();
    const { name, description, imageUrl, rarity, dropRate, isActive, intraRarityWeight, cardNumber, maxIssuanceCount, imagePaddingColor, tradeWantable, animationDurationMs, soundUrl, soundVolume } = body;

    // #1025: GIF のアニメーション総時間（ミリ秒）。アップロード応答の解析値を
    // クライアントがそのまま渡す。表示時間の延長にしか使われないメタデータだが、
    // 過大な値でキューを占有できないよう整数レンジ検証はサーバー側でも行う
    // （詳細な正規化は normalizeAnimationDurationMs。null は明示的なクリア）。
    if (animationDurationMs !== undefined && animationDurationMs !== null) {
      if (
        typeof animationDurationMs !== "number"
        || !Number.isInteger(animationDurationMs)
        || animationDurationMs <= 0
        || animationDurationMs > MAX_ANIMATION_DURATION_MS
      ) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
    }
    // #1790: 「求めるカードに指定できる」(cards.trade_wantable)。省略時は変更しない。
    // 真偽値以外（文字列 "false" 等）を truthy/falsy で解釈すると意図と逆の値を
    // 保存しうるため、boolean だけを受け付ける。
    if (tradeWantable !== undefined && typeof tradeWantable !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    // #2071 C-5: isActive も同じ理由で boolean のみ受け付ける。PostgreSQL の
    // boolean 入力は文字列("false" 等)も受理するため、型検証がないと truthy な
    // 文字列が意図と逆の値として保存されうる。
    if (isActive !== undefined && typeof isActive !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // #809: カード単位音声。省略（undefined）は変更しない、null は解除、
    // 文字列は許可ホスト検証を通過した場合だけ設定する。
    // 音量は 0-100 の整数のみ受け付ける（POST と同じ契約）。
    if (soundUrl !== undefined && soundUrl !== null) {
      const normalizedUrl = normalizeCardSoundUrl(soundUrl);
      if (!normalizedUrl || !isAllowedSoundUrl(normalizedUrl)) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
    }
    if (soundVolume !== undefined && soundVolume !== null && normalizeCardSoundVolume(soundVolume) === null) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // Issue #393: optional card pack name (null clears it = all cards).
    const collectionNameResult = resolveCollectionNameField(body, "collectionName");
    if (!collectionNameResult.ok) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    if (name !== undefined) {
      const nameValidation = validateCardName(name)
      if (!nameValidation.valid) {
        return NextResponse.json(
          { error: nameValidation.error },
          { status: 400 }
        )
      }
    }

    if (description !== undefined) {
      const descriptionValidation = validateCardDescription(description)
      if (!descriptionValidation.valid) {
        return NextResponse.json(
          { error: descriptionValidation.error },
          { status: 400 }
        )
      }
    }

    if (imageUrl !== undefined) {
      const imageUrlValidation = validateImageUrl(imageUrl)
      if (!imageUrlValidation.valid) {
        return NextResponse.json(
          { error: imageUrlValidation.error },
          { status: 400 }
        )
      }
    }

    if (rarity !== undefined) {
      const rarityValidation = validateRarity(rarity)
      if (!rarityValidation.valid) {
        return NextResponse.json(
          { error: rarityValidation.error },
          { status: 400 }
        )
      }
    }

    // #899: 余白（fit）モードの色はホワイトリスト検証（表示側の CSS 背景色に使うため）
    if (imagePaddingColor !== undefined) {
      const paddingColorValidation = validateImagePaddingColor(imagePaddingColor)
      if (!paddingColorValidation.valid) {
        return NextResponse.json(
          { error: paddingColorValidation.error },
          { status: 400 }
        )
      }
    }

    if (dropRate !== undefined) {
      if (typeof dropRate !== "number" || dropRate < 0 || dropRate > 1) {
        return NextResponse.json(
          { error: ERROR_MESSAGES.DROP_RATE_INVALID },
          { status: 400 }
        );
      }
    }

    if (
      cardNumber !== undefined &&
      cardNumber !== null &&
      (!Number.isInteger(cardNumber) || cardNumber <= 0)
    ) {
      return NextResponse.json(
        { error: CARD_NUMBER_MESSAGES.invalid },
        { status: 400 }
      );
    }

    const parsedIssuanceLimit = parseCardIssuanceLimit(maxIssuanceCount);
    if (parsedIssuanceLimit === "invalid") {
      return NextResponse.json(
        { error: CARD_ISSUANCE_MESSAGES.invalid },
        { status: 400 }
      );
    }

    // intraRarityWeight は正の数値のみ許可
    if (intraRarityWeight !== undefined) {
      if (typeof intraRarityWeight !== "number" || !Number.isFinite(intraRarityWeight) || intraRarityWeight <= 0) {
        return NextResponse.json(
          { error: ERROR_MESSAGES.INTRA_RARITY_WEIGHT_INVALID },
          { status: 400 }
        );
      }
    }

    // Verify ownership and get current image_url for cleanup
    // 所有権を確認し、クリーンアップ用に現在のimage_urlを取得
    const cardLookup = await fetchCardForUpdatePg(id);
    const card = cardLookup.card;
    const cardPackNamesUnavailable = cardLookup.cardPackNamesUnavailable;

    const twitchUserId = extractTwitchUserId(card?.streamers);

    if (!card || twitchUserId === null || twitchUserId !== session.twitchUserId) {
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 });
    }

    // Delete old image if imageUrl is being changed to a different URL
    // imageUrlが異なるURLに変更される場合、古い画像を削除
    const oldImageUrl = card.image_url;
    const isImageChanging = imageUrl !== undefined && imageUrl !== oldImageUrl;

    // #830: 他人のストレージURLを自分のカードへ紐付けることを禁止する。
    // 紐付けを許すと、以降の差し替え・カード削除のクリーンアップで他人の
    // オブジェクトが削除される。判定は「URLが実際に変わるとき」だけに限定する。
    // 既存値の再送信（画像以外のフィールド編集）は判定対象外なので、所有権を
    // 判定できないURLを持つ既存カードでも編集が止まらない。
    if (isImageChanging && !(await isAssignableImageUrl(imageUrl, session.twitchUserId))) {
      logger.warn(
        `Cards API: rejected foreign storage image URL on update by user ${session.twitchUserId}: ${imageUrl}`
      );
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 });
    }

    // Issue #393再設計: パック紐付けの変更は、値が実際に変わる場合のみ
    // 事前登録済み(card_pack_names)であることを要求する(#269のプレミアム
    // ゲートは廃止。パック管理モーダルでの追加時のみゲートする設計に変更)。
    // null化・現在値の再送信は常に許可 — パック削除後の孤立参照でも壊れない。
    const registeredPackNames = extractCardPackNames(card.streamers);
    const collectionNameIsNewNonNullValue =
      collectionNameResult.value !== undefined &&
      collectionNameResult.value !== null &&
      collectionNameResult.value !== card.collection_name;

    if (collectionNameIsNewNonNullValue && !cardPackNamesUnavailable) {
      if (!isRegisteredOrUnchanged(collectionNameResult.value as string, card.collection_name, registeredPackNames)) {
        return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_REGISTERED }, { status: 400 });
      }
    }

    // デプロイ窓でmembership検証ができない間は、新しいパック紐付けの書き込み
    // 自体を見送る(他フィールドの更新は妨げない)。
    const collectionNameSkippedDeployWindow = collectionNameIsNewNonNullValue && cardPackNamesUnavailable;

    const rarityWeights = extractRarityWeights(card.streamers);
    const rarityChanged = rarity !== undefined && rarity !== card.rarity;
    const activeChanged = isActive !== undefined && isActive !== card.is_active;
    // 値が実際に変わった場合のみ再計算（リクエストに存在するだけでは不十分）
    const intraWeightChanged = intraRarityWeight !== undefined && intraRarityWeight !== (card.intra_rarity_weight ?? 1.0);
    const shouldRecalculate = rarityWeights !== null && (rarityChanged || activeChanged || intraWeightChanged);

    // NOTE: Drop rate validation removed because the system uses relative weights
    // The actual probability is calculated as: this_card_weight / total_weights
    // So there's no need to limit the sum to 100% - weights are relative, not absolute percentages
    // 注意: ドロップレート検証を削除。システムは相対重みを使用するため
    // 実際の確率は「このカードの重み / 全体の重み」で計算される
    // 重みは相対的であり絶対的な割合ではないため、合計100%制限は不要

    // 更新するフィールドを動的に構築（undefined のフィールドは更新しない）
    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name;
    if (description !== undefined) updateData.description = description;
    if (imageUrl !== undefined) updateData.image_url = imageUrl;
    // Issue #899: 余白（fit）モードの余白色（null は余白なしへ戻す、"" も同様にクリア）
    if (imagePaddingColor !== undefined) updateData.image_padding_color = imagePaddingColor === "" ? null : imagePaddingColor;
    if (rarity !== undefined) updateData.rarity = typeof rarity === "string" ? rarity.trim() : rarity;
    if (collectionNameResult.value !== undefined && !collectionNameSkippedDeployWindow) updateData.collection_name = collectionNameResult.value;
    if (cardNumber !== undefined) updateData.card_number = cardNumber;
    if (maxIssuanceCount !== undefined) updateData.max_issuance_count = parsedIssuanceLimit;
    if (dropRate !== undefined) updateData.drop_rate = dropRate;
    if (intraRarityWeight !== undefined) updateData.intra_rarity_weight = intraRarityWeight;
    if (isActive !== undefined) updateData.is_active = isActive;

    // #1790: tradeWantable だけを送る要求では本体の UPDATE を行わない
    // （空の set() は Drizzle が例外にする）。現在の本体行は返さず、
    // id と trade_wantable だけを返す。
    const tradeWantableOnly = tradeWantable !== undefined && Object.keys(updateData).length === 0;
    const { updatedCard, error } = tradeWantableOnly
      ? { updatedCard: { id } as Record<string, unknown>, error: null }
      : await updateCardPg(id, updateData);

    if (error) {
      const rewardPack = getRewardCardProtectionPack(error);
      if (rewardPack !== null) {
        const tReward = await getTranslations('packCompletionReward');
        return NextResponse.json({ error: tReward('activateBlocked', { packName: rewardPack === '__default__' ? tReward('defaultPack') : rewardPack }), code: 'PACK_COMPLETION_REWARD_CARD', packName: rewardPack }, { status: 409 });
      }
      if (isCardNumberConflictError(error)) {
        return NextResponse.json(
          { error: CARD_NUMBER_MESSAGES.duplicate },
          { status: 409 }
        );
      }
      return handleDatabaseError(error, "Failed to update card");
    }

    // 旧画像のクリーンアップ (#830: 所有権検証は deleteOwnedStorageImage が担当)
    // UPDATE が実際に行を更新したあとに実行する。先に削除すると、card_number
    // 重複(409)などで UPDATE が失敗したときにカードが旧URLを参照したまま実体
    // だけが消える。updatedCard が null = 0行更新（並行削除など）も同様に
    // 新しい image_url が永続化されていないため削除しない。
    // 削除失敗はカード更新を妨げない（ログのみ）。
    // #1801: trade_wantable の別 UPDATE が DB エラーで throw しても、ここで
    // 旧画像のクリーンアップがスキップされストレージに残らないよう、
    // trade_wantable の更新より前に実行する。
    if (updatedCard && isImageChanging && oldImageUrl) {
      try {
        await deleteOwnedStorageImage(oldImageUrl, session.twitchUserId, "Cards API (update)");
      } catch (storageError) {
        logger.warn(`Failed to delete old storage image: ${oldImageUrl}`, storageError);
      }
    }

    // #1790: trade_wantable は cards 本体の Drizzle 定義に無い列のため
    // （src/lib/db/schema.ts の cardTradeSettings 参照）、本体の UPDATE の後に
    // 別の UPDATE で書く。所有者の認可は上の所有権確認（このカードの配信者
    // 本人であること）がそのまま担保する。
    //   - 本体の UPDATE が失敗した場合（409 等）は上で return 済みで、ここへは
    //     来ない。本体だけ成功してこちらが失敗した場合は 500 になるが、どちらも
    //     明示的な最終値を書く冪等な UPDATE なので、同じ内容の再送で収束する。
    //   - 応答の trade_wantable は tradeWantable を送った要求にだけ含める。
    //     CardManager は指定可否をカード行とは別の state で持ち、この値で更新する
    //     （カード行は本体の無指定 RETURNING 等で丸ごと置き換わるため）。
    let tradeWantableSkippedDeployWindow = false;
    let tradeWantableResult: boolean | undefined;
    if (updatedCard && tradeWantable !== undefined) {
      const written = await updateCardTradeWantable(id, tradeWantable);
      if (written === "column_missing") {
        // デプロイ窓: 列が無い = 全カード指定可。指定不可は保存できない。
        tradeWantableSkippedDeployWindow = tradeWantable === false;
        tradeWantableResult = true;
      } else if (written === null) {
        // 並行削除: 本体の UPDATE と同じく 0 行更新。値は応答に載せない。
        tradeWantableResult = undefined;
      } else {
        tradeWantableResult = written.trade_wantable;
        // GET /api/cards は unstable_cache（TTL 30秒）で trade_wantable を含む
        // 一覧を返す。無効化しないと、保存直後の CardManager の再読み込み
        // （並び替え・フィルター変更）が古い値を受け取り、トグルが保存前の
        // 状態に戻って見える。古い値のまま別の編集を保存すると制限が意図せず
        // 外れうる（CardManager 側でも未変更なら送らないが、表示も正しく保つ）。
        // revalidateTag の使い方は pack-completion-rewards と同じ（即時失効）。
        revalidateTag(cardsListCacheTag(card.streamer_id), { expire: 0 });
      }
    }

    // #1025: animation_duration_ms も cards 本体の Drizzle 定義に無い列のため
    // （schema.ts の cardAnimationDuration 参照）、trade_wantable と同じく別 UPDATE。
    // 期間は「カード」ではなく「画像」の性質なので、画像が差し替わるのに新しい
    // 期間が送られなかった場合は古い GIF の期間が非 GIF 画像へ残らないよう
    // NULL へクリアする。デプロイ窓では書けないだけなのでスキップ
    // （表示側は固定秒数へ縮退し、カード更新自体は成功させる）。
    if (updatedCard) {
      const durationToWrite = animationDurationMs !== undefined
        ? normalizeAnimationDurationMs(animationDurationMs)
        : isImageChanging
          ? null
          : undefined;
      if (durationToWrite !== undefined) {
        try {
          await writeCardAnimationDurationMs(id, card.streamer_id, durationToWrite);
        } catch (durationError) {
          // デプロイ窓(42703)以外の失敗もカード更新を失敗させない。
          // 表示側は固定秒数へ縮退するだけなのでログのみ。
          logger.warn(`Cards API: failed to write animation_duration_ms for card ${id}`, durationError);
        }
      }
    }

    // #809: 音声設定は狭い定義列のため本体 UPDATE の後に別 UPDATE で書く。
    // undefined は変更しない、null は解除、文字列は設定する。音量は URL を
    // 書くときだけ一緒に保存し、URL 解除時は音量も解除する（音量だけ残った
    // 無音カードを作らない）。デプロイ窓で列が無い場合はカード更新を妨げず
    // スキップだけ応答に載せる。GET 一覧は unstable_cache のため即時失効する。
    let cardSoundSkippedDeployWindow = false;
    if (updatedCard && soundUrl !== undefined) {
      const normalizedUrl = soundUrl === null ? null : normalizeCardSoundUrl(soundUrl);
      const written = await writeCardSound(
        id,
        card.streamer_id,
        {
          sound_url: normalizedUrl,
          sound_volume: normalizedUrl === null ? null : normalizeCardSoundVolume(soundVolume),
        },
      );
      if (!written) {
        cardSoundSkippedDeployWindow = true;
      } else {
        revalidateTag(cardsListCacheTag(card.streamer_id), { expire: 0 });
      }
    }

    // 再計算はベストエフォート: カード更新は成功しているため、
    // 再計算失敗でも500を返さない。次回のカード操作で再計算が走り自己修復する。
    let recalculatedCards = null;
    if (shouldRecalculate) {
      try {
        recalculatedCards = await recalculateIfAutoMode(
          card.streamer_id,
          rarityWeights
        );
      } catch (recalculationError) {
        logger.error("Cards API: Recalculation failed after card update", recalculationError);
      }
    }

    return NextResponse.json({
      ...updatedCard,
      ...(tradeWantableResult !== undefined ? { trade_wantable: tradeWantableResult } : {}),
      recalculatedCards,
      ...(collectionNameSkippedDeployWindow ? { collectionNameSkippedDeployWindow: true } : {}),
      ...(tradeWantableSkippedDeployWindow ? { tradeWantableSkippedDeployWindow: true } : {}),
      ...(cardSoundSkippedDeployWindow ? { cardSoundSkippedDeployWindow: true } : {}),
    });
  } catch (error) {
    return handleApiError(error, "Cards API: PUT");
  }
}

/**
 * DELETE /api/cards/[id] のオーナーシップ確認 SELECT（cards INNER JOIN
 * streamers、フォールバックチェーン無し）の pg 直結実装 (#663)。
 *
 *   （`const { data: card } = await ...`）ため、いかなるエラーも `!card` の
 *   403 分岐に落ちる。pg 版も同じ外部挙動に合わせ、throw せず null を返す。
 */
async function selectCardOwnershipForDeletePg(
  id: string
): Promise<{ streamer_id: string; image_url: string | null; streamers: { twitch_user_id: string; rarity_weights: Record<string, number> | null } } | null> {
  try {
    const rows = await withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .select({
            streamer_id: cardsTable.streamer_id,
            image_url: cardsTable.image_url,
            twitch_user_id: streamersTable.twitch_user_id,
            rarity_weights: streamersTable.rarity_weights,
          })
          .from(cardsTable)
          .innerJoin(streamersTable, eq(streamersTable.id, cardsTable.streamer_id))
          .where(eq(cardsTable.id, id))
          .limit(1);
      },
      "Cards API DELETE: ownership check",
      { idempotent: true }
    );
    const row = rows[0];
    if (!row) return null;
    return {
      streamer_id: row.streamer_id,
      image_url: row.image_url,
      streamers: { twitch_user_id: row.twitch_user_id, rarity_weights: row.rarity_weights },
    };
  } catch {
    return null;
  }
}

/**
 * DELETE /api/cards/[id] の DELETE 文の pg 直結実装 (#663)。
 * PK（id）指定の DELETE は再実行しても最終状態が同じため冪等（リトライ可）。
 * removeBlobFilePg の DELETE と同じ方針（src/lib/storage-db.ts 参照）。
 */
async function deleteCardPg(id: string): Promise<{ error: unknown }> {
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db.delete(cardsTable).where(eq(cardsTable.id, id));
      },
      "Cards API DELETE: delete card",
      { idempotent: true }
    );
    return { error: null };
  } catch (error) {
    return { error };
  }
}

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const csrfValidation = await validateCSRFToken(request)
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: csrfValidation.error || ERROR_MESSAGES.FORBIDDEN, code: 'CSRF_VALIDATION_FAILED' },
      { status: 403 }
    )
  }

  const session = await getSession();

  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId);
  const rateLimitResult = await checkRateLimit(rateLimits.cardsId, identifier);

  if (!rateLimitResult.success) {
    return NextResponse.json<ApiRateLimitResponse>(
      {
        error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
        retryAfter: retryAfterSeconds(rateLimitResult.reset)
      },
      {
        status: 429,
        headers: {
          'X-RateLimit-Limit': String(rateLimitResult.limit),
          'X-RateLimit-Remaining': String(rateLimitResult.remaining),
          'X-RateLimit-Reset': String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  const { id } = await params;

  try {


    // Get card with image_url for deletion
    // 削除用にimage_url付きでカードを取得
    const card = await selectCardOwnershipForDeletePg(id);

    const twitchUserId = extractTwitchUserId(card?.streamers);

    if (!card || twitchUserId === null || twitchUserId !== session.twitchUserId) {
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 });
    }

    // Delete image from storage if it exists
    // ストレージから画像を削除（#830: 所有権検証は deleteOwnedStorageImage が担当）
    // Log but don't fail the card deletion if storage deletion fails
    // ストレージ削除が失敗してもカード削除は続行（ログのみ記録）
    if (card.image_url) {
      try {
        await deleteOwnedStorageImage(card.image_url, session.twitchUserId, "Cards API (delete)");
      } catch (storageError) {
        logger.warn(`Failed to delete storage image: ${card.image_url}`, storageError);
      }
    }

    const { error } = await deleteCardPg(id);

    if (error) {
      return handleDatabaseError(error, "Failed to delete card");
    }

    // 再計算はベストエフォート: カード削除は成功しているため、
    // 再計算失敗でも500を返さない。次回のカード操作で再計算が走り自己修復する。
    let recalculatedCards = null;
    const rarityWeights = extractRarityWeights(card.streamers);
    if (rarityWeights !== null) {
      try {
        recalculatedCards = await recalculateIfAutoMode(
          card.streamer_id,
          rarityWeights
        );
      } catch (recalculationError) {
        logger.error("Cards API: Recalculation failed after card deletion", recalculationError);
      }
    }

    return NextResponse.json({ success: true, recalculatedCards });
  } catch (error) {
    return handleApiError(error, "Cards API: DELETE");
  }
}