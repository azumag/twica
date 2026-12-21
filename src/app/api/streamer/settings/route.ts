import { type NextRequest, NextResponse } from "next/server";
import { getSession, canUseStreamerFeatures } from "@/lib/session";

import { handleApiError, handleDatabaseError } from "@/lib/error-handler";
import { checkRateLimit, rateLimits, getRateLimitIdentifier } from "@/lib/rate-limit";
import { logger } from "@/lib/logger.server";
import {
  ERROR_MESSAGES,
  RARITIES,
  MAX_RARITY_KEY_LENGTH,
  MAX_CUSTOM_RARITIES,
  MAX_PACK_RARITY_WEIGHTS_ENTRIES,
  RARITY_CONTROL_CHAR_REGEX as CONTROL_CHAR_REGEX,
  RARITY_BIDI_OVERRIDE_REGEX as BIDI_OVERRIDE_REGEX,
} from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { validateContentType } from "@/lib/request-validation";
import { recalculateIfAutoMode } from "@/lib/recalculate-drop-rates";
import {
  resolveCollectionNamesField,
  resolveEffectiveRewardPackNames,
  toLegacyCollectionName,
  findUnregisteredRewardPackName,
  validateCardPackNamesInput,
  validatePackName,
  DEFAULT_PACK_SENTINEL,
} from "@/lib/validation/collection-name";
import { validateRewardId, validateRewardName, validateChatAnnouncementTemplate } from "@/lib/validations";
import {
  checkCollectionsHaveActiveCards,
  isMissingCollectionNameColumn,
  isMissingChannelPointPackNamesColumnError,
  isMissingCardPackNamesColumnError,
  isMissingDefaultCardPackNameColumnError,
  isMissingRarityWeightsScopeColumnError,
  isMissingPackRarityWeightsColumnError,
} from "@/lib/collections/collection-existence";
import { isNewCardPackNameAdditionGated } from "@/lib/plan-gate";
import {
  normalizeGachaSoundRules,
  isAllowedSoundUrl,
  legacySoundToRules,
  type GachaSoundRule,
} from "@/lib/gacha-sound-rules";
import { getUserPlan } from "@/lib/plan";
import { purgeSoundSettingsCache } from "@/lib/cache-control";
import { validateRarityStylesInput } from "@/lib/rarity-styles";
// -----------------------------------------------------------------------------
// 設定更新の全 DB 操作は PlanetScale の単一接続を使う。
// getDb() は各 withDbRetry queryFn 内で取得し、リトライ時に接続状態を引き継がない。
// -----------------------------------------------------------------------------
import { and, eq } from "drizzle-orm";
import { unownedCardDetailsMirrorSql } from "@/lib/unowned-card-visibility";
import { getDb } from "@/lib/db/client";

import { withDbRetry } from "@/lib/db/retry";
import { isPgMissingNamedColumnError } from "@/lib/db/errors";
import {
  isMissingAlbumSettingsColumnError,
  isMissingDuplicateDisplayTiersColumnError,
  isMissingTradeSettingsColumnError,
  isMissingUnownedCardItemColumnError,
  TRADE_SETTINGS_COLUMNS,
  UNOWNED_CARD_ITEM_COLUMNS,
} from "@/lib/db/streamers-safe-columns";
import { validateDuplicateDisplayTiers } from "@/lib/duplicate-display-tiers";
import {
  pruneAlbumGridSizeMap,
  sanitizeAlbumGridSizeMap,
  validateAlbumGridSizeMap,
  type AlbumGridSizeMap,
} from "@/lib/collection-album";
import {
  streamers as streamersTable,
  streamersWithChannelPointPackNames as streamersWithChannelPointPackNamesTable,
  streamerChannelPointPackBindings as streamerChannelPointPackBindingsTable,
  streamerChatSenderSettings as streamerChatSenderSettingsTable,
  streamerAdditionalGachaRewardsWithGuarantee as streamerAdditionalGachaRewardsWithGuaranteeTable,
  twitchBotAccounts as twitchBotAccountsTable,
} from "@/lib/db/schema";
import {
  GUARANTEE_COLUMN_NAMES,
  planGuaranteeRarityRemoval,
} from "@/lib/validation/gacha-guarantee";

type GenericDbError = { message?: string; code?: string; details?: string; hint?: string } | null | undefined;


type RarityWeightsValidation =
  | { ok: true; value: Record<string, number> | null }
  | { ok: false };

/**
 * rarity_weights 入力を検証し、キーを正規化した安全なオブジェクトを返す。
 *
 * - 値: 0〜100 の有限数のみ。
 * - キー: trim + Unicode NFC 正規化後に、長さ 1〜40、制御文字/Bidi override を禁止。
 * - 正規化(trim/NFC)後にキーが重複する場合は不正入力として拒否する
 *   （重複を黙ってマージすると確率設計が意図せず変わるため）。
 */
function validateRarityWeightsInput(value: unknown): RarityWeightsValidation {
  if (value === null) {
    return { ok: true, value: null };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false };
  }

  const normalized: Record<string, number> = {};
  for (const [rawKey, rate] of Object.entries(value as Record<string, unknown>)) {
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 100) {
      return { ok: false };
    }

    const key = rawKey.trim().normalize("NFC");
    if (
      key.length < 1
      || key.length > MAX_RARITY_KEY_LENGTH
      || CONTROL_CHAR_REGEX.test(key)
      || BIDI_OVERRIDE_REGEX.test(key)
    ) {
      return { ok: false };
    }

    // trim/NFC 後に衝突するキーは黙ってマージせず拒否する
    if (Object.prototype.hasOwnProperty.call(normalized, key)) {
      return { ok: false };
    }
    normalized[key] = rate;
  }

  return { ok: true, value: normalized };
}

// デフォルトレアリティの value 集合。カスタム一覧へ重複登録させないために使用。
const DEFAULT_RARITY_VALUES = new Set<string>(RARITIES.map((r) => r.value));

type CustomRaritiesValidation =
  | { ok: true; value: string[] }
  | { ok: false };

/**
 * customRarities 入力を検証し、正規化済みの文字列配列を返す。
 *
 * rarity_weights のキー検証と同じ規則を適用する:
 * - 配列であること（要素は文字列のみ）。
 * - 各要素は trim + Unicode NFC 正規化後、長さ 1〜40。
 * - 制御文字 / Bidi override を禁止。
 * - 正規化後にデフォルトレアリティと一致するものは拒否
 *   （デフォルトは常に選択可能なため、カスタム一覧に持たせると二重表示になる）。
 * - 正規化後に重複するものは拒否（黙ってマージするとUI表示が崩れるため）。
 * - 件数上限は MAX_CUSTOM_RARITIES。
 */
function validateCustomRaritiesInput(value: unknown): CustomRaritiesValidation {
  if (!Array.isArray(value)) {
    return { ok: false };
  }
  if (value.length > MAX_CUSTOM_RARITIES) {
    return { ok: false };
  }

  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") {
      return { ok: false };
    }
    const key = raw.trim().normalize("NFC");
    if (
      key.length < 1
      || key.length > MAX_RARITY_KEY_LENGTH
      || CONTROL_CHAR_REGEX.test(key)
      || BIDI_OVERRIDE_REGEX.test(key)
      || DEFAULT_RARITY_VALUES.has(key)
      || seen.has(key)
    ) {
      return { ok: false };
    }
    seen.add(key);
    normalized.push(key);
  }

  return { ok: true, value: normalized };
}

function hasValidRarityWeightsTotal(value: Record<string, number> | null): boolean {
  if (value === null) {
    return true;
  }

  const entries = Object.entries(value);
  if (entries.length === 0) {
    return true;
  }

  const total = entries.reduce((sum, [, rate]) => sum + rate, 0);
  return Math.abs(total - 100) <= 0.001;
}

type PackRarityWeightsValidation =
  | { ok: true; value: Record<string, Record<string, number>> | null }
  | { ok: false };

/**
 * Issue #578(#576 フェーズ1): pack_rarity_weights 入力を検証する。
 *
 * - `null` は「全エントリをクリア」として常に許可する。
 * - オブジェクト以外(配列含む)・51件超は拒否する（DB の
 *   check_pack_rarity_weights_values と同じ上限。50パック + __default__）。
 * - 各キーは DEFAULT_PACK_SENTINEL か、`catalog`(実効パックカタログ)に
 *   登録済みの名前でなければ拒否する。
 * - 各値は validateRarityWeightsInput でキー/値の形式検証を行った上で、
 *   空オブジェクトを明示的に拒否する（グローバルへの継承は「キーを
 *   送らない」ことで表現する規約のため、空オブジェクトでの継承指定は
 *   曖昧で許可しない）。さらに hasValidRarityWeightsTotal で合計100%を要求する
 *   （各パックの実効分布は完結している必要がある）。
 *
 * 実効カタログ(catalog)は呼び出し側が決定する: 同一リクエストに
 * cardPackNames が含まれていればその新カタログ、なければ DB 上の現在の
 * card_pack_names を渡す。
 */
function validatePackRarityWeightsInput(
  value: unknown,
  catalog: string[]
): PackRarityWeightsValidation {
  if (value === null) {
    return { ok: true, value: null };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false };
  }

  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_PACK_RARITY_WEIGHTS_ENTRIES) {
    return { ok: false };
  }

  const normalized: Record<string, Record<string, number>> = {};
  for (const [key, entryValue] of entries) {
    if (key !== DEFAULT_PACK_SENTINEL && !catalog.includes(key)) {
      return { ok: false };
    }

    const validation = validateRarityWeightsInput(entryValue);
    if (!validation.ok || validation.value === null) {
      return { ok: false };
    }

    // 空オブジェクトはグローバル継承の表現として認めない（継承したい場合は
    // キー自体を省略する規約のため、曖昧な入力として拒否する）。
    if (Object.keys(validation.value).length === 0) {
      return { ok: false };
    }

    if (!hasValidRarityWeightsTotal(validation.value)) {
      return { ok: false };
    }

    normalized[key] = validation.value;
  }

  return { ok: true, value: normalized };
}

/**
 * Issue #578: cardPackNames の保存に伴い、最終カタログに存在しなくなった
 * キーを pack_rarity_weights から取り除く。__default__ は実パックカタログの
 * メンバーではない（常に存在する疑似パック）ため、常に保持する。
 */
function prunePackRarityWeights(
  value: Record<string, Record<string, number>>,
  finalCatalog: string[]
): Record<string, Record<string, number>> {
  const pruned: Record<string, Record<string, number>> = {};
  for (const [key, entryValue] of Object.entries(value)) {
    if (key === DEFAULT_PACK_SENTINEL || finalCatalog.includes(key)) {
      pruned[key] = entryValue;
    }
  }
  return pruned;
}

// ---------------------------------------------------------------------------
// DB 操作 1: 所有権 + 現在値 SELECT（PlanetScale の読み取り）
// ---------------------------------------------------------------------------

interface StreamerForSettingsUpdate {
  id: string;
  channel_point_collection_name: string | null;
  card_pack_names: string[];
  pack_rarity_weights: Record<string, Record<string, number>> | null;
  // #1765 フォローアップ: カタログ縮小時に残った並び既定を prune するためだけに読む。
  pack_album_grid_sizes?: AlbumGridSizeMap | null;
}

/**
 * getStreamerForSettingsUpdate の pg 直結実装 (#663)
 *
 * 3段階フォールバックチェイン（pack_rarity_weights → card_pack_names →
 * channel_point_collection_name の順で、未デプロイ列を1つずつ剥がして再試行）を
 * throw ベースで再現する。各段は「直前の段の結果として今どのエラーを見ているか」
 * を引き継ぐ必要があるため、currentError を明示的に持ち回る。
 *
 * いずれの判定にも合致しない・最終フォールバックまで失敗した場合は null を返す
 * 倒す既存の安全側デグレードと同じ外部挙動）。
 */
async function getStreamerForSettingsUpdatePg(
  streamerId: string,
  twitchUserId: string
): Promise<StreamerForSettingsUpdate | null> {
  const ownerCondition = and(
    eq(streamersTable.id, streamerId),
    eq(streamersTable.twitch_user_id, twitchUserId)
  );

  const selectFull = () =>
    withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_collection_name: streamersTable.channel_point_collection_name,
            card_pack_names: streamersTable.card_pack_names,
            pack_rarity_weights: streamersTable.pack_rarity_weights,
            pack_album_grid_sizes: streamersTable.pack_album_grid_sizes,
          })
          .from(streamersTable)
          .where(ownerCondition)
          .limit(1);
      },
      "getStreamerForSettingsUpdate(full)",
      { idempotent: true },
    );

  // #1765 フォローアップ: pack_album_grid_sizes 列のデプロイ窓用フォールバック。
  // この列だけを落とした射影で再試行し、欠けた値は null(＝未設定)として扱う。
  const selectWithoutAlbumGridSizes = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_collection_name: streamersTable.channel_point_collection_name,
            card_pack_names: streamersTable.card_pack_names,
            pack_rarity_weights: streamersTable.pack_rarity_weights,
          })
          .from(streamersTable)
          .where(ownerCondition)
          .limit(1);
      },
      "getStreamerForSettingsUpdate(no pack_album_grid_sizes)",
      { idempotent: true },
    );

  const selectWithoutPackRarityWeights = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_collection_name: streamersTable.channel_point_collection_name,
            card_pack_names: streamersTable.card_pack_names,
          })
          .from(streamersTable)
          .where(ownerCondition)
          .limit(1);
      },
      "getStreamerForSettingsUpdate(no pack_rarity_weights)",
      { idempotent: true },
    );

  const selectWithoutCardPackNames = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_collection_name: streamersTable.channel_point_collection_name,
          })
          .from(streamersTable)
          .where(ownerCondition)
          .limit(1);
      },
      "getStreamerForSettingsUpdate(no card_pack_names)",
      { idempotent: true },
    );

  const selectIdOnly = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ id: streamersTable.id })
          .from(streamersTable)
          .where(ownerCondition)
          .limit(1);
      },
      "getStreamerForSettingsUpdate(id only)",
      { idempotent: true },
    );

  try {
    const rows = await selectFull();
    return rows[0] ?? null;
  } catch (initialError) {
    let currentError: unknown = initialError;
    let row: StreamerForSettingsUpdate | null = null;
    let resolved = false;

    if (currentError && isMissingAlbumSettingsColumnError(currentError as GenericDbError)) {
      try {
        const rows = await selectWithoutAlbumGridSizes();
        row = rows[0] ? { ...rows[0], pack_album_grid_sizes: null } : null;
        resolved = true;
        currentError = null;
      } catch (err) {
        currentError = err;
      }
    }

    if (currentError && isMissingPackRarityWeightsColumnError(currentError as GenericDbError)) {
      try {
        const rows = await selectWithoutPackRarityWeights();
        row = rows[0] ? { ...rows[0], pack_rarity_weights: null } : null;
        resolved = true;
        currentError = null;
      } catch (err) {
        currentError = err;
      }
    }

    if (currentError && isMissingCardPackNamesColumnError(currentError as GenericDbError)) {
      try {
        const rows = await selectWithoutCardPackNames();
        row = rows[0] ? { ...rows[0], card_pack_names: [], pack_rarity_weights: null } : null;
        resolved = true;
        currentError = null;
      } catch (err) {
        currentError = err;
      }
    }

    if (currentError && isMissingCollectionNameColumn(currentError as GenericDbError)) {
      try {
        const rows = await selectIdOnly();
        row = rows[0]
          ? { ...rows[0], channel_point_collection_name: null, card_pack_names: [], pack_rarity_weights: null }
          : null;
        resolved = true;
        currentError = null;
      } catch (err) {
        currentError = err;
      }
    }

    if (currentError) {
      // !streamer → 403 に倒す（明示的な handleDatabaseError は無い）。
      // 同じ外部挙動に合わせ、未処理のエラーは呼び出し元に伝播させず null で返す。
      return null;
    }

    return resolved ? row : null;
  }
}

async function getStreamerForSettingsUpdate(
  streamerId: string,
  twitchUserId: string
): Promise<StreamerForSettingsUpdate | null> {
  // #663: 読み取り専用の関数のため PlanetScale の単一接続を使用。
  return getStreamerForSettingsUpdatePg(streamerId, twitchUserId);

  // Verify ownership

}

// ---------------------------------------------------------------------------
// DB 操作 2: disconnectBot ブロック（UPSERT + DELETE、PlanetScale の書き込み）
// ---------------------------------------------------------------------------

interface DisconnectBotAccountFailure {
  error: unknown;
  context: string;
}

/**
 * disconnectBotAccount の pg 直結実装 (#663)
 *
 * - streamer_chat_sender_settings への upsert は streamer_id が PK
 *   （migration 00040, schema.ts 参照）のため onConflictDoUpdate(target: streamer_id)
 *   が等価。
 * - twitch_bot_accounts の DELETE は streamer_id + owner_type='streamer' の
 *   フィルタ指定 DELETE のため and(eq, eq) が等価。
 * - どちらも明示値の全置換（UPSERT は同じ固定値、DELETE はフィルタ一致行の削除）
 *   のためリトライしても最終状態は同じ = 冪等（idempotent: true）。
 */
async function disconnectBotAccountPg(streamerId: string): Promise<DisconnectBotAccountFailure | null> {
  try {
    await withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .insert(streamerChatSenderSettingsTable)
          .values({
            streamer_id: streamerId,
            sender_mode: "streamer",
            custom_bot_account_id: null,
          })
          .onConflictDoUpdate({
            target: streamerChatSenderSettingsTable.streamer_id,
            set: {
              sender_mode: "streamer",
              custom_bot_account_id: null,
            },
          });
      },
      "disconnectBotAccount(upsert sender settings)",
      { idempotent: true },
    );
  } catch (error) {
    return { error, context: "Streamer Settings API: Disconnect BOT sender settings" };
  }

  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .delete(twitchBotAccountsTable)
          .where(
            and(
              eq(twitchBotAccountsTable.streamer_id, streamerId),
              eq(twitchBotAccountsTable.owner_type, "streamer")
            )
          );
      },
      "disconnectBotAccount(delete bot account)",
      { idempotent: true },
    );
  } catch (error) {
    return { error, context: "Streamer Settings API: Disconnect BOT account" };
  }

  return null;
}

async function disconnectBotAccount(
  streamerId: string
): Promise<DisconnectBotAccountFailure | null> {
  // #663: 書き込みのみの関数のため PlanetScale の単一接続を使用。
  return disconnectBotAccountPg(streamerId);
}

// ---------------------------------------------------------------------------
// DB 操作 3: streamers の主 UPDATE（5段階フォールバックチェイン、書き込み →
// PlanetScale の書き込み）
// ---------------------------------------------------------------------------

interface ApplyStreamerSettingsUpdateResult {
  error: unknown;
  rarityWeightsScopeWriteSkipped: boolean;
  packRarityWeightsWriteSkipped: boolean;
  cardPackNamesWriteSkipped: boolean;
  defaultCardPackNameWriteSkipped: boolean;
  gachaSoundRulesWriteSkipped: boolean;
  liveDirectorySettingsWriteSkipped: boolean;
  tradeSettingsWriteSkipped: boolean;
  albumSettingsWriteSkipped: boolean;
  duplicateDisplayTiersWriteSkipped: boolean;
  rarityStylesWriteSkipped: boolean;
  // Issue #1994: channel_point_pack_names 列未デプロイ窓で配列列を剥がし、かつ
  // 旧単一列（先頭要素）だけでは表せない2要素以上の割り当てだった場合に true。
  channelPointPackNamesWriteSkipped: boolean;
  // #2070 フォローアップ (C4b): 未所持カードの項目別公開列
  // (show_unowned_card_name / _image / _description) が未デプロイで、
  // 3列とそのANDミラー(show_unowned_card_details)を剥がして再試行した場合に true。
  unownedCardItemSettingsWriteSkipped: boolean;
}

/**
 * gacha_sound_rules 列欠落フォールバックの判定。SQLSTATE 42703 と列名を
 * 同じエラー階層で検証し、別列の欠落や接続障害を握りつぶさない。
 */
function isMissingGachaSoundRulesColumnError(error: unknown): boolean {
  return isPgMissingNamedColumnError(error, ["gacha_sound_rules"]);
}

/**
 * Issue #946: basicプランのゲート（1件・targetType==="all"のみ）を、今回の
 * リクエストで送られてきた配列全体にではなく「新規追加分」だけに適用するための、
 * 更新前の永続化済みルール一覧を読む。
 *
 * あえて getStreamerForSettingsUpdate の3段階フォールバックチェインには含めない。
 * あのチェインの selectFull() に gacha_sound_rules を足すと、この列だけが
 * デプロイ窓で未反映な環境では既存のどの isMissing*ColumnError にも一致せず
 * currentError が残ったまま最終的に null を返す = 「gachaSoundRulesを一切
 * 含まないリクエストも含め、全ての設定保存が403になる」という、この issue の
 * スコープを大きく超える退行を生みかねない。
 *
 * そのため gachaSoundRules が実際に送られてきた時だけ呼ぶ独立したクエリとし、
 * 列欠落・その他のエラー時は空配列にフォールバックする。空配列扱いになっても
 * 「既存ルールが1件も無い（＝今回の送信は全て新規追加）」という保守的側に倒れる
 * だけで、既存データを誤って残す・喪失させる方向のリスクは無い。
 */
async function getCurrentGachaSoundRules(streamerId: string): Promise<GachaSoundRule[]> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ gacha_sound_rules: streamersTable.gacha_sound_rules })
          .from(streamersTable)
          .where(eq(streamersTable.id, streamerId))
          .limit(1);
      },
      "getCurrentGachaSoundRules",
      { idempotent: true },
    );
    return normalizeGachaSoundRules(rows[0]?.gacha_sound_rules);
  } catch (error) {
    // 列がまだデプロイされていない場合のみ、安全に「既存ルールなし」とみなせる
    // （列自体が無いのでそもそも失うデータが存在しない）。
    if (isMissingGachaSoundRulesColumnError(error)) {
      return [];
    }
    // 【自動レビュー指摘（必須・修正済み）】列欠落以外（接続断・タイムアウト等の
    // 一過性エラー）でも一律 [] にフォールバックしていたが、これは危険側の
    // デグレードだった。UPDATE自体はこの後も実行されるため、[]を返すと
    // basicプランの既存ルールが全て「新規」とみなされ、"all"1件を除いて
    // 誤って削除されてしまう（Issue #946が解決しようとしたデータ喪失の再発）。
    // 「何が既存か判定できない」場合は温存すべきデータを推測せず、
    // このリクエスト全体を失敗させる（呼び出し元の try/catch がAPIエラーとして
    // 処理し、ユーザーは変更なしで再試行できる）。
    throw error;
  }
}

/**
 * Issue #738: publish_live_status / publish_stats の列欠落判定。
 * 2カラムは同一 migration で追加されるため「両方同時に欠落」しかあり得ず、
 * まとめて1段のフォールバックとして扱う。
 */
function isMissingLiveDirectorySettingsColumnsError(error: unknown): boolean {
  return isPgMissingNamedColumnError(error, ["publish_live_status", "publish_stats"]);
}

/**
 * applyStreamerSettingsUpdate の pg 直結実装 (#663)
 *
 * フォールバックチェイン + gacha_sound_rules 用の最終フォールバックを throw
 * ベースで再現する。各段の判定は「直前の段の結果として今どのエラーを見て
 * `error &&` ガードの再現）。updateData は呼び出し元と共有する同一オブジェクト
 * 副作用の与え方。呼び出し元はこの delete 結果を使ってレスポンスの
 * gacha_sound_url/enabled をエコーバックする）。
 *
 * UPDATE は明示値による全置換のため、各段の個別クエリはリトライしても最終
 * 状態が変わらない = 冪等（idempotent: true）。ただし各段の「列を1つ剥がして
 * 再試行する」フォールバックチェイン自体は withDbRetry の接続リトライとは
 * 独立したデプロイ窓ロジックであり、混同しない。
 */
async function applyStreamerSettingsUpdatePg(
  streamerId: string,
  updateData: Record<string, unknown>,
  gachaSoundRulesRequested: boolean,
  // #2070 フォローアップ (C4b): show_unowned_card_details が「新3列のANDを
  // 同一UPDATE内で計算する SQL 式」として updateData に入っているか。
  // デプロイ窓で新3列を剥がすとき、この式は存在しない列を参照してしまうため
  // 一緒に取り除く必要がある。旧クライアントの showUnownedCardDetails 単独送信は
  // boolean を直接書く（ミラー式ではない）ので、このフラグが false でも
  // details 列への書き込みは維持される。
  unownedCardItemDetailsMirrorRequested: boolean
): Promise<ApplyStreamerSettingsUpdateResult> {
  let rarityWeightsScopeWriteSkipped = false;
  let packRarityWeightsWriteSkipped = false;
  let cardPackNamesWriteSkipped = false;
  let defaultCardPackNameWriteSkipped = false;
  let gachaSoundRulesWriteSkipped = false;
  let liveDirectorySettingsWriteSkipped = false;
  let tradeSettingsWriteSkipped = false;
  let albumSettingsWriteSkipped = false;
  // Issue #1782: duplicate_display_tiers も同じ理由(デプロイ窓)で
  // skip-and-flag パターンを踏襲する。1列のみの migration のため1段だけ。
  let duplicateDisplayTiersWriteSkipped = false;
  let rarityStylesWriteSkipped = false;
  let unownedCardItemSettingsWriteSkipped = false;
  let channelPointPackNamesWriteSkipped = false;

  // Issue #1994（PR #1995 必須1）: Drizzle の .set() はテーブル定義にある列だけを
  // SET 句へ描画し、定義に無いキーは黙って捨てる。streamers 本体定義には
  // channel_point_pack_names が無いため、本体定義のままだと配列列が SQL に一度も
  // 出なかった。payload に配列列を含むときだけ、全列 + 配列列を持つ UPDATE 専用定義で
  // 1本の UPDATE を組む（旧列ミラー・reward_id など同時保存の列も同じ SQL に乗る）。
  // 含まないときは本体定義のまま = パックと無関係な保存は migration 未適用の
  // デプロイ窓でも 42703 にならない。下のフォールバックで配列列を delete すると、
  // 次の試行は自動的に本体定義へ戻る（判定を呼び出しごとに行うため）。
  const runUpdate = (data: Record<string, unknown>, context: string) =>
    withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        if ("channel_point_pack_names" in data) {
          return db
            .update(streamersWithChannelPointPackNamesTable)
            .set(data as Partial<typeof streamersWithChannelPointPackNamesTable.$inferInsert>)
            .where(eq(streamersWithChannelPointPackNamesTable.id, streamerId));
        }
        return db
          .update(streamersTable)
          .set(data as Partial<typeof streamersTable.$inferInsert>)
          .where(eq(streamersTable.id, streamerId));
      },
      context,
      { idempotent: true },
    );

  const attempt = async (data: Record<string, unknown>, context: string): Promise<unknown> => {
                    if (Object.keys(data).length === 0) {
      return null;
    }
    try {
      await runUpdate(data, context);
      return null;
    } catch (err) {
      return err;
    }
  };

  let error: unknown = null;
  try {
    await runUpdate(updateData, "applyStreamerSettingsUpdate(full)");
  } catch (err) {
    error = err;
  }

  if (error && isMissingRarityWeightsScopeColumnError(error as GenericDbError) && "rarity_weights_scope" in updateData) {
    delete updateData.rarity_weights_scope;
    rarityWeightsScopeWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no rarity_weights_scope)");
  }

  if (error && isMissingPackRarityWeightsColumnError(error as GenericDbError) && "pack_rarity_weights" in updateData) {
    delete updateData.pack_rarity_weights;
    packRarityWeightsWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no pack_rarity_weights)");
  }

  if (error && isMissingCardPackNamesColumnError(error as GenericDbError) && "card_pack_names" in updateData) {
    delete updateData.card_pack_names;
    cardPackNamesWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no card_pack_names)");
  }

  if (error && isMissingDefaultCardPackNameColumnError(error as GenericDbError) && "default_card_pack_name" in updateData) {
    delete updateData.default_card_pack_name;
    defaultCardPackNameWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no default_card_pack_name)");
  }

  // Issue #1994: channel_point_pack_names 列未デプロイ窓では新列だけ剥がして
  // 旧単一列（先頭要素ミラー）への書き込みを続行する。ロールバック互換の
  // 書き込み経路を絶やさないため、旧列側のフォールバックより先に判定する。
  // 剥がした後の再試行は runUpdate が本体定義を選ぶため、旧列ミラーと他の設定列は
  // 引き続き同じ1本の UPDATE で書かれる。2要素以上の割り当ては旧列（先頭要素）だけ
  // では表せず2要素目以降が保存されないため、skip フラグで呼び出し元へ知らせる
  // （0/1 要素は旧列だけで完全に表せるので欠損ではない）。
  //
  // Issue #1996 (任意3): PostgreSQL は1回の失敗で欠落列を1つしか報告しないため、
  // channel_point_pack_names と後続チェインの別列（例: channel_point_collection_name）
  // が同時に未適用だと、「先に報告された列」を剥がした再試行でもう1列が 42703 に
  // なり、その時点では配列列のチェックを通過済みで誰も処理せず 500 になる穴があった。
  // 2列のフォールバックを最大2回の繰り返しチェインにし、報告順序に依存しないようにする。
  for (let packBindingFallbackRound = 0; packBindingFallbackRound < 2 && error; packBindingFallbackRound++) {
    if (
      isMissingChannelPointPackNamesColumnError(error)
      && "channel_point_pack_names" in updateData
    ) {
      const strippedPackNames = updateData.channel_point_pack_names;
      delete updateData.channel_point_pack_names;
      channelPointPackNamesWriteSkipped =
        Array.isArray(strippedPackNames) && strippedPackNames.length > 1;
      error = await attempt(updateData, "applyStreamerSettingsUpdate(no channel_point_pack_names)");
      continue;
    }
    if (isMissingCollectionNameColumn(error as GenericDbError) && "channel_point_collection_name" in updateData) {
      delete updateData.channel_point_collection_name;
      error = await attempt(updateData, "applyStreamerSettingsUpdate(no channel_point_collection_name)");
      continue;
    }
    break;
  }

  if (error && gachaSoundRulesRequested && isMissingGachaSoundRulesColumnError(error)) {
    logger.warn("gacha_sound_rules column not available yet; saving legacy sound fallback only");
    const legacyUpdateData = { ...updateData };
    delete legacyUpdateData.gacha_sound_rules;
    gachaSoundRulesWriteSkipped = true;
    error = await attempt(legacyUpdateData, "applyStreamerSettingsUpdate(legacy gacha sound fallback)");
  }

  if (
    error
    && isMissingLiveDirectorySettingsColumnsError(error as GenericDbError)
    && ("publish_live_status" in updateData || "publish_stats" in updateData)
  ) {
    // デプロイ窓: 新カラムが未反映。2キーをまとめて剥がしてリトライし、
    // クライアントに skip フラグで通知する（楽観反映によるサイレント欠損を防ぐ）。
    delete updateData.publish_live_status;
    delete updateData.publish_stats;
    liveDirectorySettingsWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no live directory settings)");
  }

  if (
    error
    && isMissingTradeSettingsColumnError(error)
    && TRADE_SETTINGS_COLUMNS.some((column) => column in updateData)
  ) {
    // #725: migration未反映窓では該当キーを剥がし、他の設定だけ保存する。
    // UIにはskipフラグを返して楽観反映をロールバックさせる。
    //
    // #2070 フォローアップ (C4b): trade_unowned_card_names_visible は廃止し、
    // 書き込み経路から完全に撤去した。ただし同列は schema.ts に残っており、
    // getStreamerById / getStreamerData の全列 SELECT がまだ参照するため、
    // 検知グループ (TRADE_SETTINGS_COLUMNS) からは外さない（読み取りの
    // デプロイ窓フォールバックを維持する）。書き込み側ではこの列が
    // updateData に載ることはないので、剥がす対象は trade_enabled /
    // cross_channel_trade_enabled の2列だけでよい。旧実装の「新列だけ剥がす」
    // 専用分岐は、列が updateData に存在しなくなったため撤去した。
    delete updateData.trade_enabled;
    delete updateData.cross_channel_trade_enabled;
    tradeSettingsWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no trade settings)");
  }

  if (
    error
    && isMissingUnownedCardItemColumnError(error)
    && UNOWNED_CARD_ITEM_COLUMNS.some((column) => column in updateData)
  ) {
    // #2070 フォローアップ (C4b): 未所持カードの項目別公開列（新3列）が
    // 未適用のデプロイ窓。3列は同一 migration で追加されるためまとめて
    // 欠落する。新3列だけを剥がして他の設定を保存し、UIへ skip フラグを返す
    // （trade 設定の既存 skip-and-flag と同じ設計）。
    //
    // 同時に show_unowned_card_details のミラー式も剥がす。この式は
    // COALESCE(... AND "show_unowned_card_name" ...) の形で欠落列を参照する
    // ため、残すと同じ 42703 で再試行が再度失敗する。旧クライアントの
    // showUnownedCardDetails 単独送信は boolean を直接 SET しており
    // （ミラー式ではない）、その場合は旧列が実在するので剥がさずに保存する。
    // これにより「新3列が無い環境でも旧クライアントの詳細公開設定は失わない」
    // という互換契約を保てる。
    delete updateData.show_unowned_card_name;
    delete updateData.show_unowned_card_image;
    delete updateData.show_unowned_card_description;
    if (unownedCardItemDetailsMirrorRequested) {
      delete updateData.show_unowned_card_details;
    }
    unownedCardItemSettingsWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no unowned card items)");
  }

  if (
    error
    && isMissingAlbumSettingsColumnError(error as GenericDbError)
    && ("pack_album_grid_sizes" in updateData || "collection_default_view" in updateData)
  ) {
    // #1765 フォローアップ: 同一 migration で2列が入るため「両方同時に欠落」しか
    // あり得ない。2キーをまとめて剥がし、他の設定だけ保存する。
    delete updateData.pack_album_grid_sizes;
    delete updateData.collection_default_view;
    albumSettingsWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no album settings)");
  }

  // Issue #1782: duplicate_display_tiers は本 migration で1列だけが増えるため、
  // 「その1列が欠落」しかあり得ない。キーを剥がして他の設定だけ保存し、
  // UIには skip フラグで通知する（pack_album_grid_sizes と同じ設計）。
  if (
    error
    && isMissingDuplicateDisplayTiersColumnError(error as GenericDbError)
    && "duplicate_display_tiers" in updateData
  ) {
    delete updateData.duplicate_display_tiers;
    duplicateDisplayTiersWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no duplicate display tiers)");
  }

  // Issue #1783: rarity_styles も同じ deploy-window パターン。
  if (
    error
    && isPgMissingNamedColumnError(error as GenericDbError, ["rarity_styles"])
    && "rarity_styles" in updateData
  ) {
    delete updateData.rarity_styles;
    rarityStylesWriteSkipped = true;
    error = await attempt(updateData, "applyStreamerSettingsUpdate(no rarity_styles)");
  }

  return {
    error,
    rarityWeightsScopeWriteSkipped,
    packRarityWeightsWriteSkipped,
    cardPackNamesWriteSkipped,
    defaultCardPackNameWriteSkipped,
    gachaSoundRulesWriteSkipped,
    liveDirectorySettingsWriteSkipped,
    tradeSettingsWriteSkipped,
    albumSettingsWriteSkipped,
    duplicateDisplayTiersWriteSkipped,
    rarityStylesWriteSkipped,
    channelPointPackNamesWriteSkipped,
    unownedCardItemSettingsWriteSkipped,
  };
}



async function applyStreamerSettingsUpdate(
  streamerId: string,
  updateData: Record<string, unknown>,
  gachaSoundRulesRequested: boolean,
  unownedCardItemDetailsMirrorRequested: boolean
): Promise<ApplyStreamerSettingsUpdateResult> {
  // #663: 書き込みのみの関数のため PlanetScale の単一接続を使用。
  return applyStreamerSettingsUpdatePg(
    streamerId,
    updateData,
    gachaSoundRulesRequested,
    unownedCardItemDetailsMirrorRequested
  );

}

/**
 * #2130: 更新前の streamers.custom_rarities を読む。
 * customRarities 保存時に「一覧から外れた（削除・改名）」レアリティ名を
 * 確定枠へ伝播するための差分計算に使う。custom_rarities は baseline から
 * ある列なのでデプロイ窓の考慮は不要。
 */
async function getStreamerCustomRaritiesPg(streamerId: string): Promise<string[]> {
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select({ custom_rarities: streamersTable.custom_rarities })
        .from(streamersTable)
        .where(eq(streamersTable.id, streamerId))
        .limit(1);
    },
    "Streamer Settings API: custom_rarities lookup",
    { idempotent: true },
  );
  const value = rows[0]?.custom_rarities;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * #2130: カスタムレアリティの削除・改名（一覧から旧名が外れる操作）を、
 * その配信者の全追加報酬の確定枠（guaranteed_rarities）へ伝播する。
 *
 * 背景: custom_rarities は名前の一覧だけを持ち、改名は「旧名の削除 + 新名の
 * 追加」として保存される（安定した ID は無い）。そのため旧名が確定枠に残ると
 * 孤立参照になり、設定画面に警告バッジが出て抽選側は通常プールへ縮退する
 * （logger.warn）。保存時点で確定枠からも旧名を取り除き、警告バッジと
 * 縮退を未然に防ぐ。
 *
 * - removedNames に含まれる名前だけを取り除く。既定レアリティや残存する
 *   カスタムレアリティは対象外。新名の自動追加はしない（確定枠は明示的な
 *   オプトイン集合であり、改名先を推測で足すと意図しないレアリティが
 *   確定対象になる）。
 * - 取り除いた結果 guaranteed_rarities が空になる行は guaranteed_count も
 *   0 にする（CHECK streamer_additional_gacha_rewards_guarantee_consistent
 *   が count>0 に1件以上のレアリティを要求するため）。残りがある行は
 *   枚数を維持する（枚数は連数との関係でのみ制約され、対象集合の縮小では
 *   変わらない）。
 * - 確定列が未デプロイの窓（42703）では伝播対象のデータ自体が存在しない
 *   ため何もしない。その他のエラーは呼び出し側で処理する。
 */
async function removeRaritiesFromAdditionalRewardGuaranteesPg(
  streamerId: string,
  removedNames: readonly string[],
): Promise<void> {
  const table = streamerAdditionalGachaRewardsWithGuaranteeTable;
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: table.id,
            guaranteed_rarities: table.guaranteed_rarities,
            guaranteed_count: table.guaranteed_count,
          })
          .from(table)
          .where(eq(table.streamer_id, streamerId));
      },
      "Streamer Settings API: guarantee rarity propagation lookup",
      { idempotent: true },
    );
    for (const row of rows) {
      // 差分計算・CHECK 整合（空なら枚数も 0）は planGuaranteeRarityRemoval に集約。
      const plan = planGuaranteeRarityRemoval(
        row.guaranteed_rarities,
        row.guaranteed_count,
        removedNames,
      );
      if (!plan) continue;
      await withDbRetry(
        async () => {
          const { db } = await getDb();
          return db
            .update(table)
            .set({ guaranteed_rarities: plan.rarities, guaranteed_count: plan.count })
            .where(eq(table.id, row.id));
        },
        "Streamer Settings API: guarantee rarity propagation update",
        { idempotent: true },
      );
    }
  } catch (error) {
    // 確定列が未デプロイの窓では伝播対象が存在しないので握りつぶす。
    if (isPgMissingNamedColumnError(error, GUARANTEE_COLUMN_NAMES)) return;
    throw error;
  }
}

export async function POST(request: NextRequest) {
  // Content-Type validation - must be the first check
  const contentTypeValidation = validateContentType(request, 'application/json')
  if (contentTypeValidation) {
    return contentTypeValidation
  }

  const csrfValidation = await validateCSRFToken(request)
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.FORBIDDEN },
      { status: 403 }
    )
  }

  const session = await getSession();

  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId);
  const rateLimitResult = await checkRateLimit(rateLimits.streamerSettings, identifier);

  if (!rateLimitResult.success) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED },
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

  try {

    const body = await request.json();
    const {
      streamerId,
      channelPointRewardId,
      channelPointRewardName,
      // メイン報酬に紐付くカードパック名（Issue #393）は body から直接
      // resolveCollectionNameField で読むため、ここでは分割代入しない。
      // ガチャ効果音設定（オプション）
      gachaSoundUrl,
      gachaSoundEnabled,
      gachaSoundRules,
      // チャット通知設定（オプション）
      // Chat announcement settings (optional)
      chatAnnouncementEnabled,
      chatAnnouncementTemplate,
      chatAnnouncementMultiTemplate,
      // Issue #1548: chatAnnouncementMultiShowCards は廃止（N連カード名一覧は
      // テンプレートの placeholder 駆動へ一本化）。body で送られても読まず無視する
      // — 400 にしないのは、キャッシュ済み旧UIからの暫定リクエストを壊さないため。
      // レアリティ別自動確率設定（オプション）
      rarityWeights,
      // レアリティ重みのスコープ（オプション、Issue #578）: 'global'(全パック共通)
      // か 'per_pack'(パック別、packRarityWeights を優先)か。実効重みの計算
      // (パック別ドロップ率反映)は抽選時に行う(#576 フェーズ2)ため、ここでの
      // 保存では drop_rate の再計算は一切トリガーしない。
      // Rarity-weight scope (optional, Issue #578): 'global' (shared across
      // all packs) or 'per_pack' (packRarityWeights takes precedence).
      // Effective per-pack weights are computed at DRAW TIME (#576 Phase 2),
      // so saving this field never triggers a drop_rate recalculation.
      rarityWeightsScope,
      // パック別レアリティ重みの上書きマップ（オプション、Issue #578）。
      // null で全クリア。キーはパック名または __default__。
      // Per-pack rarity-weight override map (optional, Issue #578). null
      // clears all entries. Keys are pack names or __default__.
      packRarityWeights,
      // カスタムレアリティ名の一覧（オプション、ドロップ率設定とは独立）
      // Custom rarity name catalog (optional, decoupled from drop-rate settings)
      customRarities,
      // Issue #1783: カスタムレアリティごとの表示スタイル（オプション）
      // Custom rarity display styles (optional, Issue #1783)
      rarityStyles,
      // 事前登録カードパック名の一覧（オプション、カード/報酬紐付けとは独立）
      // Pre-defined card pack name catalog (optional, decoupled from card/reward bindings)
      cardPackNames,
      // 「デフォルト」(未分類)パックの表示名オーバーライド（オプション、Issue #554）。
      // null でリセット（汎用ラベル表示に戻す）。カタログ(card_pack_names)への
      // 登録・重複チェックは不要 — 表示専用の独立した文字列のため。
      // Display-name override for the "default" (unclassified) pack (optional,
      // Issue #554). null resets it back to the generic label. No catalog
      // membership/uniqueness check needed — this is a standalone display string.
      defaultCardPackName,
      // 未所持カード表示設定（オプション、Issue #395 / #2070 フォローアップ）
      // Unowned-card visibility settings (optional, Issue #395 / #2070 follow-up)
      showUnownedCards,
      // #2070 フォローアップ (C4b): 名前・画像・説明の項目別公開（新API）。
      showUnownedCardName,
      showUnownedCardImage,
      showUnownedCardDescription,
      // 旧クライアント互換: 旧「詳細公開」単一トグル。新3項目が1つも来ない
      // ときだけ3項目へ展開し、来ていれば無視する（後述）。
      showUnownedCardDetails,
      // 配信中一覧への掲載・ランキング上のチャネル表示オプトイン
      // （オプション、Issue #632/#738/#740）
      // Live listing / ranking identity opt-ins (optional, Issue #632/#738/#740)
      publishLiveStatus,
      publishStats,
      // カードトレード設定（オプション、Issue #725）
      tradeEnabled,
      crossChannelTradeEnabled,
      // #2070 の tradeUnownedCardNamesVisible は廃止（列は残す）。
      // 旧クライアントが送っても 400 にせず無視する。この経路では body から
      // 分割代入すらしない = 検証も保存もしない（未知キーとして読み捨てる）。
      // アルバム表示設定（オプション、#1765 フォローアップ）。
      // packAlbumGridSizes: コレクション(パック)ごとの並び N（null で全クリア）。
      // collectionDefaultView: コレクションページの初期表示 ('grid' | 'album')。
      // Album display settings (optional, #1765 follow-up): per-pack grid
      // sizes (null clears all) and the collection page's default view mode.
      packAlbumGridSizes,
      collectionDefaultView,
      // Issue #1782: 被りカードの表示段階しきい値（レアリティ → 昇順の所有枚数）。
      // Duplicate-card display tier thresholds (rarity -> ascending owned counts).
      duplicateDisplayTiers,
      // BOTアカウント連携解除（オプション）
      // Disconnect optional BOT account used for chat announcements
      disconnectBot,
    } = body;

    // 検証成功時はキーを正規化(trim/NFC)した値を以降の保存・再計算で使用する。
    let normalizedRarityWeights: Record<string, number> | null | undefined;
    if (rarityWeights !== undefined) {
      const validation = validateRarityWeightsInput(rarityWeights);
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedRarityWeights = validation.value;

      if (!hasValidRarityWeightsTotal(normalizedRarityWeights)) {
        return NextResponse.json({ error: "Rarity weights total must be 100%" }, { status: 400 });
      }
    }

    // rarityWeightsScope: 'global' | 'per_pack' の2値のみ許可（Issue #578）。
    if (
      rarityWeightsScope !== undefined
      && rarityWeightsScope !== "global"
      && rarityWeightsScope !== "per_pack"
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // collectionDefaultView: 'grid' | 'album' の2値のみ許可（#1765 フォローアップ）。
    // 不明値は 400 にして、表示が黙って既定へ落ちるのを避ける。
    if (
      collectionDefaultView !== undefined
      && collectionDefaultView !== "grid"
      && collectionDefaultView !== "album"
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // Issue #1782: duplicateDisplayTiers はレアリティ名 → 厳密増加する所有枚数の
    // 配列。`null` は「全エントリをクリア（段階表示をすべて解除）」として許可する。
    // しきい値が逆順・同値のまま保存すると「何枚で何段階か」が一意に定まらず
    // 視聴者側の段階表示が崩れるため、ここで弾いて呼び出し側に 400 を返す
    // （黙って並べ替えると「入力と違う段階が保存された」ことになる）。
    let normalizedDuplicateDisplayTiers: Record<string, number[]> | null | undefined;
    if (duplicateDisplayTiers !== undefined) {
      const validation = validateDuplicateDisplayTiers(duplicateDisplayTiers);
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedDuplicateDisplayTiers = validation.value;
    }

    // customRarities はレアリティ名の一覧のみを保持し、ドロップ率には影響しない。
    // そのため再計算は行わず、独立した列にそのまま保存する。
    let normalizedCustomRarities: string[] | undefined;
    if (customRarities !== undefined) {
      const validation = validateCustomRaritiesInput(customRarities);
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedCustomRarities = validation.value;
    }

    // Issue #1783: rarity_styles はカスタムレアリティごとの表示スタイル。
    // キーはカスタムレアリティ名のみ（既定レアリティ名は validateRarityStylesInput が
    // 常に拒否する）。customRarities が同一リクエストで送られていればその新一覧を
    // 許可キー集合として使い、送られていない場合はキーの形式のみを検証する
    // （DB 読み取りを1往復増やしてまで登録済みかどうかは照合しない。UI は常に
    // customRarities と同時送信するため、実経路では前者の厳しい検証が効く）。
    let normalizedRarityStyles: Record<string, import("@/lib/rarity-styles").RarityStyle> | undefined;
    if (rarityStyles !== undefined) {
      const allowedKeys =
        normalizedCustomRarities !== undefined
          ? normalizedCustomRarities
          : undefined;
      const validation = validateRarityStylesInput(rarityStyles, allowedKeys);
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedRarityStyles = validation.value;
    }

    // cardPackNames は事前登録カードパック名の一覧のみを保持する（Issue #393再設計）。
    let normalizedCardPackNames: string[] | undefined;
    if (cardPackNames !== undefined) {
      const validation = validateCardPackNamesInput(cardPackNames);
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedCardPackNames = validation.value;
    }

    // defaultCardPackName: 同じルール(validatePackName)で検証するが、null は
    // 「リセット」として常に許可する（カード名一覧と違い、単一の任意項目のため
    // "" trim 結果が空になるケースは validatePackName が弾く。プランゲートなし
    // — 既存パック名の管理操作と同様、Issue #269 のゲート対象は新規登録のみ）。
    let normalizedDefaultCardPackName: string | null | undefined;
    if (defaultCardPackName !== undefined) {
      if (defaultCardPackName === null) {
        normalizedDefaultCardPackName = null;
      } else {
        const validation = validatePackName(defaultCardPackName);
        if (!validation.ok) {
          return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
        }
        normalizedDefaultCardPackName = validation.value;
      }
    }

    // 視聴者向け未所持カード表示の boolean 検証
    // Booleans are validated strictly to avoid silent coercion of arbitrary inputs
    if (showUnownedCards !== undefined && typeof showUnownedCards !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    // #2070 フォローアップ (C4b): 新3項目が1つでも来ているリクエストでは
    // 旧 showUnownedCardDetails を「無視する」ため、型検証もしない
    // （新APIが正で、旧キーは未知キー扱い）。新3項目が無い旧クライアントの
    // リクエストだけ、従来どおり boolean を厳密に検証する。
    const unownedCardItemRequested =
      showUnownedCardName !== undefined ||
      showUnownedCardImage !== undefined ||
      showUnownedCardDescription !== undefined;
    if (
      !unownedCardItemRequested &&
      showUnownedCardDetails !== undefined &&
      typeof showUnownedCardDetails !== "boolean"
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    // #2070 フォローアップ (C4b): 新3項目も既存の boolean 検証と同じく
    // typeof で厳密に判定する。truthy な文字列や 1 を黙って保存すると、
    // チェックボックスと DB の実値が食い違う。
    if (showUnownedCardName !== undefined && typeof showUnownedCardName !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (showUnownedCardImage !== undefined && typeof showUnownedCardImage !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (showUnownedCardDescription !== undefined && typeof showUnownedCardDescription !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (publishLiveStatus !== undefined && typeof publishLiveStatus !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (publishStats !== undefined && typeof publishStats !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (tradeEnabled !== undefined && typeof tradeEnabled !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (crossChannelTradeEnabled !== undefined && typeof crossChannelTradeEnabled !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (disconnectBot !== undefined && typeof disconnectBot !== "boolean") {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    if (gachaSoundRules !== undefined && !Array.isArray(gachaSoundRules)) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // Issue #836: チャネルポイント報酬・チャット通知設定の入力検証。
    // 同じルート内の boolean 検証（showUnownedCards 等）と対称にする。
    // channelPointRewardId は Twitch の報酬 ID（UUID）。null はクリアを意味する。
    if (
      channelPointRewardId !== undefined
      && !validateRewardId(channelPointRewardId).valid
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (
      channelPointRewardName !== undefined
      && !validateRewardName(channelPointRewardName).valid
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (
      gachaSoundEnabled !== undefined
      && typeof gachaSoundEnabled !== "boolean"
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (
      chatAnnouncementEnabled !== undefined
      && typeof chatAnnouncementEnabled !== "boolean"
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (
      chatAnnouncementTemplate !== undefined
      && !validateChatAnnouncementTemplate(chatAnnouncementTemplate).valid
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    if (
      chatAnnouncementMultiTemplate !== undefined
      && !validateChatAnnouncementTemplate(chatAnnouncementMultiTemplate).valid
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // Issue #1994: メイン報酬のパック割り当ては複数形（channelPointCollectionNames:
    // string[] | null）を正規とし、旧単一形 channelPointCollectionName も受理する
    // （両方が同時に送られた場合は曖昧さを避けるため 400）。値は常に配列へ正規化
    // され、null/[] は「全カード」。
    const channelPointPackNamesResult = resolveCollectionNamesField(
      body,
      "channelPointCollectionNames",
      "channelPointCollectionName"
    );
    if (!channelPointPackNamesResult.ok) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // Verify ownership + read current state (channel_point_collection_name,
    // card_pack_names, pack_rarity_weights), with the 3-level deploy-window
    // fallback chain.
    const streamer = await getStreamerForSettingsUpdate(streamerId, session.twitchUserId);

    if (!streamer) {
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 });
    }

    // Issue #1994: 現在の実効パック割り当て。読み取りが必要なのはリクエストが
    // パック割り当てを変更しようとするときだけなので、ここでは解決を遅延する
    // （下の membership 検証ブロックで初めて読む。パック変更を含まない
    // 設定保存で余計なクエリを発行しない）。
    const currentCardPackNames: string[] = Array.isArray(streamer.card_pack_names)
      ? streamer.card_pack_names
      : [];

    // pack_rarity_weights は object 前提の列（配列/非objectは不正データとして
    // 無視しnullにフォールバック — DBのCHECK制約により通常発生しない防御的処理）。
    const currentPackRarityWeights: Record<string, Record<string, number>> | null =
      streamer.pack_rarity_weights
      && typeof streamer.pack_rarity_weights === "object"
      && !Array.isArray(streamer.pack_rarity_weights)
        ? (streamer.pack_rarity_weights as Record<string, Record<string, number>>)
        : null;

    // #1765 フォローアップ: pack_album_grid_sizes も同じく object 前提の列。
    // 配列/非objectは不正データとして無視し null（＝未設定）に倒す。
    const currentPackAlbumGridSizes: AlbumGridSizeMap | null =
      streamer.pack_album_grid_sizes
      && typeof streamer.pack_album_grid_sizes === "object"
      && !Array.isArray(streamer.pack_album_grid_sizes)
        ? sanitizeAlbumGridSizeMap(streamer.pack_album_grid_sizes)
        : null;

    // Issue #578(#576 フェーズ1): packRarityWeights のキーは、同一リクエストで
    // cardPackNames も送られていればその新カタログ、そうでなければ DB 上の
    // 現在の card_pack_names を実効カタログとして検証する。
    const effectivePackCatalogForRarityWeights: string[] =
      normalizedCardPackNames !== undefined ? normalizedCardPackNames : currentCardPackNames;

    let normalizedPackRarityWeights: Record<string, Record<string, number>> | null | undefined;
    if (packRarityWeights !== undefined) {
      const validation = validatePackRarityWeightsInput(
        packRarityWeights,
        effectivePackCatalogForRarityWeights
      );
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedPackRarityWeights = validation.value;
    }

    // #1765 フォローアップ: packAlbumGridSizes のキーも pack_rarity_weights と
    // 同じ実効カタログ（同一リクエストの cardPackNames があればそれ、無ければ
    // DB の現在値）で検証する。null は「全クリア」として常に許可。
    let normalizedPackAlbumGridSizes: AlbumGridSizeMap | null | undefined;
    if (packAlbumGridSizes !== undefined) {
      const validation = validateAlbumGridSizeMap(
        packAlbumGridSizes,
        effectivePackCatalogForRarityWeights
      );
      if (!validation.ok) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      normalizedPackAlbumGridSizes = validation.value;
    }

    // Issue #269再設計: 「新しい登録」= card_pack_names一覧への新規追加のみを
    // ゲートする。カード/報酬への既存パックの紐付け(選択)はもうゲート対象外。
    let persistedCardPackNames: string[] = currentCardPackNames;
    let cardPackNamesPremiumRequired = false;
    if (normalizedCardPackNames !== undefined) {
      const addedNames = normalizedCardPackNames.filter((name) => !currentCardPackNames.includes(name));
      cardPackNamesPremiumRequired = await isNewCardPackNameAdditionGated(session.twitchUserId, addedNames);
      persistedCardPackNames = cardPackNamesPremiumRequired
        ? normalizedCardPackNames.filter((name) => currentCardPackNames.includes(name))
        : normalizedCardPackNames;
    }

    // Issue #578: cardPackNames の保存に伴い、最終カタログ(persistedCardPackNames、
    // ゲート適用後)に存在しなくなったキーを pack_rarity_weights から取り除く
    // (__default__ は常に保持)。packRarityWeights が同一リクエストで指定されて
    // いればそれを、されていなければ DB の現在値(currentPackRarityWeights)を
    // プルーニング対象の基準にする — 「cardPackNamesだけ送っても機能する」
    // 仕様のため、packRarityWeights 未指定でも DB 上の値を読み直して整合させる。
    let packRarityWeightsToPersist: Record<string, Record<string, number>> | null | undefined =
      normalizedPackRarityWeights;

    if (normalizedCardPackNames !== undefined) {
      const pruneBasis = packRarityWeightsToPersist !== undefined
        ? packRarityWeightsToPersist
        : currentPackRarityWeights;
      if (pruneBasis !== null) {
        packRarityWeightsToPersist = prunePackRarityWeights(pruneBasis, persistedCardPackNames);
      }
      // pruneBasis が null かつ packRarityWeightsToPersist が未指定の場合、
      // プルーニングすべき既存エントリが無いため何もしない(undefinedのまま)。
    }

    // #1765 フォローアップ: cardPackNames の縮小に追随して、消えたパックの
    // 並び既定も落とす（__all__ / __default__ は常に保持）。pack_rarity_weights と
    // 同じ規則・同じ理由（カタログから消えたパックの設定を持ち続けない）。
    let packAlbumGridSizesToPersist: AlbumGridSizeMap | null | undefined =
      normalizedPackAlbumGridSizes;

    if (normalizedCardPackNames !== undefined) {
      const albumPruneBasis = packAlbumGridSizesToPersist !== undefined
        ? packAlbumGridSizesToPersist
        : currentPackAlbumGridSizes;
      if (albumPruneBasis !== null) {
        packAlbumGridSizesToPersist = pruneAlbumGridSizeMap(
          albumPruneBasis,
          persistedCardPackNames
        );
      }
    }

    // Issue #393再設計: メイン報酬のパック紐付けは、null化・現在値の再送信は
    // 常に許可し、新しい値は「この保存で確定した persistedCardPackNames」に
    // 登録済みであることを要求する(#5参照: cardPackNamesのゲート適用後の
    // リストに対して判定する。カード削除等で一覧から消えたパックへの既存
    // 紐付けは、値を変えない限り常に許可=孤立参照でも壊れない)。
    //
    // Issue #555: DEFAULT_PACK_SENTINEL(「デフォルトパックのみ」選択)は
    // 予約値であり、そもそも card_pack_names に登録できない
    // (isReservedCollectionName)。そのため常に非登録扱いとなり、通常の
    // membership検証にかけると誰も選べなくなってしまう。すべてのストリーマー
    // が持つ疑似パック(=未分類カード)として、membership検証自体を常に
    // スキップして受理する(存在検証は下のcheckCollectionHasActiveCardsで
    // 別途行う)。
    // Issue #1994: パック割り当て変更時のみ現在値を読む。channel_point_pack_names
    // は streamers 本体とは別の狭い定義で読み、列欠落（デプロイ窓）のときは
    // undefined → 旧単一列のみで解決する（resolveEffectiveRewardPackNames の規約）。
    let currentEffectivePackNames: string[] = [];
    if (channelPointPackNamesResult.value !== undefined) {
      let currentPackNamesColumn: unknown = undefined;
      try {
        const packBindingRows = await withDbRetry(async () => {
          const { db } = await getDb();
          return db
            .select({
              channel_point_pack_names:
                streamerChannelPointPackBindingsTable.channel_point_pack_names,
            })
            .from(streamerChannelPointPackBindingsTable)
            .where(eq(streamerChannelPointPackBindingsTable.id, streamer.id))
            .limit(1);
        }, "Streamer Settings API: pack names lookup", { idempotent: true });
        currentPackNamesColumn = packBindingRows[0]?.channel_point_pack_names ?? [];
      } catch (packNamesError) {
        if (!isMissingChannelPointPackNamesColumnError(packNamesError)) {
          // 列欠落以外の障害は黙って旧列に倒さない（複数パック割り当てが一時障害で
          // 単一パックへ縮退・上書きされるのを防ぐため fail-fast）。
          return handleDatabaseError(packNamesError, "Streamer Settings API: pack names lookup");
        }
      }
      currentEffectivePackNames = resolveEffectiveRewardPackNames(
        currentPackNamesColumn,
        streamer.channel_point_collection_name,
      );
    }

    if (channelPointPackNamesResult.value !== undefined) {
      const unregistered = findUnregisteredRewardPackName(
        channelPointPackNamesResult.value,
        currentEffectivePackNames,
        persistedCardPackNames
      );
      if (unregistered !== null) {
        return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_REGISTERED }, { status: 400 });
      }
    }

    // Issue #393: reject binding the main reward to a pack with no active cards,
    // which would always resolve to an empty draw pool at redemption time.
    // 値が実際に変わる場合のみチェックする(#1: 孤立参照の再送信では走らせない)。
    // Issue #1994: 複数割り当てでは「新たに紐付く各パック」へ同じ検査を行う。
    // 空パックが1つ混ざっても他パックからは当たるが、タイポ等の設定ミスを
    // 早期に止める既存方針を複数形へそのまま拡張する。
    if (channelPointPackNamesResult.value !== undefined) {
      // Issue #1996 (任意9): 新たに紐付くパックの存在検査を直列 SELECT ではなく
      // 1本の GROUP BY クエリに集約する（最大51回の直列クエリを防ぐ）。
      const newlyBoundPackNames = channelPointPackNamesResult.value.filter(
        (name) => !currentEffectivePackNames.includes(name)
      );
      const existenceByPack = await checkCollectionsHaveActiveCards(streamer.id, newlyBoundPackNames);
      for (const name of newlyBoundPackNames) {
        if (existenceByPack.get(name) === "absent") {
          return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_FOUND }, { status: 400 });
        }
      }
    }

    // 更新するフィールドを動的に構築
    // チャネルポイント設定と効果音設定の両方に対応
    const updateData: Record<string, unknown> = {};

    // gachaSoundRules が送られた場合に「実際に正規化・保存対象となった値」を
    // レスポンスでエコーバックするため、if ブロックの外側に持ち出しておく
    // (F5: 楽観反映によるサイレント欠損対策。cardPackNames と同じパターン)。
    let persistedGachaSoundRules: GachaSoundRule[] | undefined;
    // Issue #946: basicプランの制限（1件・targetType==="all"のみ）を超える
    // ルールが送られ、一部または全部が保存されずに落とされた場合に true。
    // cardPackNamesPremiumRequired と同じ「レスポンスでのみ知らせる」パターン。
    let gachaSoundRulesPremiumRequired = false;

    // チャネルポイント報酬設定（従来の機能）
    if (channelPointRewardId !== undefined) {
      updateData.channel_point_reward_id = channelPointRewardId;
    }
    if (channelPointRewardName !== undefined) {
      updateData.channel_point_reward_name = channelPointRewardName;
    }
    // Issue #1994: persist the main-reward pack binding to BOTH columns in the
    // same UPDATE — the array column holds the full selection while the legacy
    // column keeps the first element as a rollback-compatible mirror
    // (null clears it = all cards). membership検証(上記)を通っているため、
    // ここでは無条件に保存する。
    if (channelPointPackNamesResult.value !== undefined) {
      updateData.channel_point_pack_names = channelPointPackNamesResult.value;
      updateData.channel_point_collection_name = toLegacyCollectionName(
        channelPointPackNamesResult.value
      );
    }

    // ガチャ効果音設定
    // gachaSoundUrl: 効果音ファイルのURL（nullで削除）
    if (gachaSoundUrl !== undefined) {
      if (gachaSoundUrl !== null && !isAllowedSoundUrl(gachaSoundUrl)) {
        return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
      }
      updateData.gacha_sound_url = gachaSoundUrl;
    }
    // gachaSoundEnabled: 効果音の有効/無効フラグ
    if (gachaSoundEnabled !== undefined) {
      updateData.gacha_sound_enabled = gachaSoundEnabled;
    }
    if (gachaSoundRules !== undefined) {
      // Issue #946: 単一の効果音（targetType==="all"のルール1件のみ）は全プランで
      // 設定できるが、複数ルール・ターゲット指定（レアリティ／報酬別）は支援プラン
      // 以上限定の機能。basicプランのゲートは cardPackNames（#269再設計）と同じ
      // 「超過分だけ静かに落として200で返す」方式で、以下の不変条件を守る:
      //   1. 更新前から永続化されていた既存ルールは、プランに関わらず常に温存する
      //      （削除・enabled切替・label/url編集は自由。他のルールを編集しただけで
      //      無関係な既存ルールが消えてはいけない — クライアントは1件の編集でも
      //      rules配列全体を毎回再送信するため）
      //   2. ただし「idは既存と一致するがtargetType/rarity/rewardId
      //      （プレミアム限定フィールド）が既存と異なる」送信は、idの使い回しに
      //      よるプラン制限バイパス試行とみなし、そのプレミアム限定フィールドは
      //      DB上の既存値へ差し戻す（ルールそのものは消さない。他の自由編集
      //      フィールドは送信値を反映する。rewardNameは表示名キャッシュなので
      //      ゲート判定には含めないが、差し戻し時はスナップショットの一貫性の
      //      ため既存値に揃える — #991 item 4）
      //   3. 新規に追加されたルール（idが既存に無い）は、温存後の状態に"all"対象が
      //      1件も無い場合に限り、"all"対象の1件だけを追加で許可する
      //   4. 同一idの重複送信は1件に正規化する（正当な既存ルールの複製による
      //      「合計高々1件」の水増しを防ぐ）
      const allNormalizedRules = normalizeGachaSoundRules(gachaSoundRules);
      const plan = await getUserPlan(session.twitchUserId);
      const isPremiumPlan = plan !== "basic";
      let rules: GachaSoundRule[];
      let anyRuleGated = false;
      if (isPremiumPlan) {
        rules = allNormalizedRules;
      } else {
        const currentRules = await getCurrentGachaSoundRules(streamerId);
        const currentRulesById = new Map(currentRules.map((rule) => [rule.id, rule]));
        // rewardName はゲート対象に含めない (#991 item 4): これは Twitch 側表示名の
        // キャッシュでありプラン制限の実体ではない。Twitch 側で報酬名を変更すると
        // クライアントは新しい表示名で再送信するため、名前の不一致だけでバイパス
        // 試行と誤判定し既存値へ差し戻すと、表示名が永久に更新されず無関係な編集で
        // premiumRequired が立ってしまう。ルールのマッチングは rewardId で行われる
        // ため、表示名キャッシュの更新にバイパス能力はない。targetType/rarity/
        // rewardId の不一致時は従来どおり rewardName も含めて既存値へ差し戻す
        // (フィールド間で一貫したスナップショットを保つため)。
        const hasUnchangedGatedFields = (rule: GachaSoundRule, existing: GachaSoundRule) =>
          rule.targetType === existing.targetType
          && rule.rarity === existing.rarity
          && rule.rewardId === existing.rewardId;

        const preservedExisting: GachaSoundRule[] = [];
        const newRules: GachaSoundRule[] = [];
        const preservedIds = new Set<string>();
        for (const rule of allNormalizedRules) {
          const existing = currentRulesById.get(rule.id);
          if (existing && !preservedIds.has(rule.id)) {
            if (hasUnchangedGatedFields(rule, existing)) {
              preservedExisting.push(rule);
            } else {
              anyRuleGated = true;
              preservedExisting.push({
                ...rule,
                targetType: existing.targetType,
                rarity: existing.rarity,
                rewardId: existing.rewardId,
                rewardName: existing.rewardName,
              });
            }
            preservedIds.add(rule.id);
          } else {
            newRules.push(rule);
          }
        }
        const hasAllRuleAlready = preservedExisting.some((rule) => rule.targetType === "all");
        const allowedNewRule = hasAllRuleAlready
          ? undefined
          : newRules.find((rule) => rule.targetType === "all");
        if (newRules.length > (allowedNewRule ? 1 : 0)) {
          anyRuleGated = true;
        }
        rules = allowedNewRule ? [...preservedExisting, allowedNewRule] : preservedExisting;
      }
      gachaSoundRulesPremiumRequired = !isPremiumPlan && anyRuleGated;
      updateData.gacha_sound_rules = rules;
      persistedGachaSoundRules = rules;
      // PR #451 レビュー指摘(F1): gacha_sound_url/gacha_sound_enabled は
      // レアリティ／報酬別ルールに対応していない旧オーバーレイクライアント
      // (キャッシュ済み・未更新のブラウザソース)との互換のためだけに残す
      // ミラーである。以前は「有効な最初のルール」を無条件にミラーしていたため、
      // 例えば 'legendary' 限定ルールしか設定していなくても、そのURLが
      // 全レアリティ共通のフォールバックとして保存され、
      // オーバーレイ側のno-matchフォールバック(修正後は空)と組み合わさる前は
      // 「全レアリティでレジェンダリー音が鳴る」事故を起こしていた。
      // catch-all(targetType === "all")の有効ルールが無い設定では、
      // 「常に鳴らしてよい音」は存在しないため、ミラーせず null/false にする。
      const fallbackRule = rules.find((rule) => rule.enabled && rule.targetType === "all") ?? null;
      updateData.gacha_sound_url = fallbackRule?.url ?? null;
      updateData.gacha_sound_enabled = Boolean(fallbackRule);
    }

    // チャット通知設定
    // Chat announcement settings
    // chatAnnouncementEnabled: チャット通知の有効/無効フラグ
    if (chatAnnouncementEnabled !== undefined) {
      updateData.chat_announcement_enabled = chatAnnouncementEnabled;
    }
    // chatAnnouncementTemplate: カスタムテンプレート（nullでデフォルト使用）
    if (chatAnnouncementTemplate !== undefined) {
      updateData.chat_announcement_template = chatAnnouncementTemplate;
    }
    if (chatAnnouncementMultiTemplate !== undefined) {
      updateData.chat_announcement_multi_template = chatAnnouncementMultiTemplate;
    }
    // Issue #1548: chat_announcement_multi_show_cards 列は v1 outbox 行の再生と
    // 旧スナップショット互換のために残すが、UI/API からは更新しない
    // （列削除は追跡 Issue で行う）。

    // rarityWeights: レアリティ別目標確率（nullで自動モード無効）
    if (rarityWeights !== undefined) {
      updateData.rarity_weights = normalizedRarityWeights;
    }

    // Issue #578(#576 フェーズ1): rarity_weights_scope / pack_rarity_weights。
    // 実効重みは抽選時計算(#576 設計)のため、これらの保存では drop_rate の
    // 再計算(recalculateIfAutoMode)は一切トリガーしない(下記の再計算呼び出しは
    // rarityWeights !== undefined のみを条件としており、この2フィールドは対象外)。
    if (rarityWeightsScope !== undefined) {
      updateData.rarity_weights_scope = rarityWeightsScope;
    }
    if (packRarityWeightsToPersist !== undefined) {
      updateData.pack_rarity_weights = packRarityWeightsToPersist;
    }

    // #1765 フォローアップ: アルバムの並び既定と初期表示。
    // packAlbumGridSizes は packRarityWeights と同じく、確定後の永続値を返す。
    if (packAlbumGridSizesToPersist !== undefined) {
      updateData.pack_album_grid_sizes = packAlbumGridSizesToPersist;
    }
    if (collectionDefaultView !== undefined) {
      updateData.collection_default_view = collectionDefaultView;
    }

    // Issue #1782: 被りカードの表示段階しきい値。サーバ側で黙って加工する
    // シナリオは無い（カタログ所属チェックをしないため。未知のレアリティ名は
    // どのカードにも一致せず表示上は単に無効になる）ので、検証を通った値を
    // そのまま保存する。デプロイ窓で列が未作成の場合は skip フラグで通知する。
    if (normalizedDuplicateDisplayTiers !== undefined) {
      updateData.duplicate_display_tiers = normalizedDuplicateDisplayTiers;
    }

    // カスタムレアリティ名（ドロップ率の再計算は不要）
    if (customRarities !== undefined) {
      updateData.custom_rarities = normalizedCustomRarities;
    }

    // Issue #1783: カスタムレアリティごとの表示スタイル。
    if (rarityStyles !== undefined) {
      updateData.rarity_styles = normalizedRarityStyles;
    }

    // 事前登録カードパック名（Issue #393再設計）。ゲートで一部却下されていても
    // persistedCardPackNames(=保存してよい範囲)を無条件に保存する。
    if (normalizedCardPackNames !== undefined) {
      updateData.card_pack_names = persistedCardPackNames;
    }

    // 「デフォルト」パックの表示名オーバーライド（Issue #554）。
    if (normalizedDefaultCardPackName !== undefined) {
      updateData.default_card_pack_name = normalizedDefaultCardPackName;
    }

    // 未所持カードの視聴者向け表示設定
    // Unowned-card visibility settings for the viewer-facing collection page
    if (showUnownedCards !== undefined) {
      updateData.show_unowned_cards = showUnownedCards;
    }

    // #2070 フォローアップ (C4b): 未所持カードの項目別公開（名前・画像・説明）。
    //
    // 保存規則:
    // 1. 新3項目が1つでも来たら、その値を各列へ保存する。来ていない項目は
    //    触らない（部分更新）。
    // 2. 旧 show_unowned_card_details は「新3項目が1つも来なかったとき」だけ
    //    受理し、3項目すべてへ同じ値を展開する（true→3つ true / false→3つ false）。
    //    新3項目と同時に来た場合は無視する（新APIが常に優先。新旧が食い違う
    //    リクエストでどちらを採るかを曖昧にしない）。
    // 3. 3項目のうち1つでも更新対象なら、旧 show_unowned_card_details に
    //    「新name AND 新image AND 新description」を **同一 UPDATE 内で** 書く。
    //    リクエストに無い項目は COALESCE(送信値, 現在列) で補う。別SELECTで
    //    現在値を読んでからUPDATEすると、読み書きの間に別リクエストが挟まって
    //    details と3列が食い違うため、PostgreSQL の SET 式が更新前の行値を
    //    参照する性質を使って1本のUPDATEに閉じ込める。
    //    （旧アプリ・旧画面は details だけを読むので、このミラーが互換の要）。
    // 4. show_unowned_cards=false にするだけの更新では、API側で3項目を強制
    //    リセットしない。UIがリセットを同時送信し、万一残っていても
    //    resolveUnownedCardVisibility の規則a（マスターOFFは全項目false）が
    //    公開を止めるため安全である。APIが勝手に値を書き換えると、後で
    //    show_unowned_cards を再ONしたときに配信者の項目別設定が失われる。
    //
    // 旧クライアント互換のミラー式を updateData に入れたか。
    // デプロイ窓で新3列を剥がすとき、この式も一緒に剥がす必要がある
    // （applyStreamerSettingsUpdate の引数として渡す）。
    let unownedCardItemDetailsMirrorRequested = false;

    if (unownedCardItemRequested) {
      // 新APIが優先。旧 showUnownedCardDetails はここでは一切参照しない。
      if (showUnownedCardName !== undefined) {
        updateData.show_unowned_card_name = showUnownedCardName;
      }
      if (showUnownedCardImage !== undefined) {
        updateData.show_unowned_card_image = showUnownedCardImage;
      }
      if (showUnownedCardDescription !== undefined) {
        updateData.show_unowned_card_description = showUnownedCardDescription;
      }

      // リクエストに無い項目は「その行の現在値」を使う。COALESCE の第1引数に
      // null を渡すと現在列へフォールバックする。::boolean はパラメータ型を
      // 明示し、PostgreSQL の型推論に依存しないためのもの。
      updateData.show_unowned_card_details = unownedCardDetailsMirrorSql(
        {
          name: showUnownedCardName,
          image: showUnownedCardImage,
          description: showUnownedCardDescription,
        },
        streamersTable,
      );
      unownedCardItemDetailsMirrorRequested = true;
    } else if (showUnownedCardDetails !== undefined) {
      // 旧クライアント（showUnownedCardDetails 単独送信）。3項目へ展開し、
      // 旧列にも同じ値を直接書く。4列が同じ値になるため矛盾しない。
      updateData.show_unowned_card_details = showUnownedCardDetails;
      updateData.show_unowned_card_name = showUnownedCardDetails;
      updateData.show_unowned_card_image = showUnownedCardDetails;
      updateData.show_unowned_card_description = showUnownedCardDetails;
    }
    // 配信中一覧への掲載・ランキング上のチャネル表示オプトイン（Issue #632/#738/#740）。
    // クライアント送信値がそのまま正（サーバ側の加工・却下シナリオ無し）のため
    // エコーバック不要。デプロイ窓での列欠落時のみ skip フラグを返す。
    if (publishLiveStatus !== undefined) {
      updateData.publish_live_status = publishLiveStatus;
    }
    if (publishStats !== undefined) {
      updateData.publish_stats = publishStats;
    }

    // #725: サーバー側では2設定を独立booleanとして保存する。
    // cross=true / trade=false も許容し、実際のゲートは利用時にANDで判定する。
    if (tradeEnabled !== undefined) {
      updateData.trade_enabled = tradeEnabled;
    }
    if (crossChannelTradeEnabled !== undefined) {
      updateData.cross_channel_trade_enabled = crossChannelTradeEnabled;
    }
    // #2070 フォローアップ (C4b): tradeUnownedCardNamesVisible の保存は廃止。
    // 旧クライアントからの送信は上の分割代入で読み捨てており、ここでは
    // updateData に一切触れない（列自体は migration 履歴のため残す）。

    let botDisconnected = false;
    if (disconnectBot === true) {
      const disconnectFailure = await disconnectBotAccount(streamerId);
      if (disconnectFailure) {
        return handleDatabaseError(disconnectFailure.error, disconnectFailure.context);
      }
      botDisconnected = true;
    }

    // 更新するフィールドがない場合はエラー
    // (cardPackNames は指定されていれば必ず updateData に入るため、
    // このガードで空になるケースはもう channelPointCollectionName 由来では
    // 発生しない=特別扱いは不要)。
    if (Object.keys(updateData).length === 0 && !botDisconnected) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // 自己レビューで発見: 書き込み時点でcard_pack_names列が無く剥がして
    // リトライした場合、DBには実際には保存されていない。にもかかわらず
    // レスポンスで persistedCardPackNames(要求どおり保存できた前提の値)を
    // 返すと、クライアントに「保存できた」と偽って伝えてしまう。このフラグで
    // 実際に書き込めたかどうかを追跡し、レスポンスの真正性を保証する。
    let cardPackNamesWriteSkipped = false;
    // Issue #554: 同じ理由(デプロイ窓)で default_card_pack_name 列がまだ
    // 無い可能性があるため、card_pack_names と同じ skip-and-flag パターンを踏襲する。
    let defaultCardPackNameWriteSkipped = false;
    // Issue #578: rarity_weights_scope / pack_rarity_weights も同じ理由(デプロイ窓)で
    // skip-and-flag パターンを踏襲する。
    let rarityWeightsScopeWriteSkipped = false;
    let packRarityWeightsWriteSkipped = false;
    // Issue #176/#451フォローアップ(F5): gacha_sound_rules も同じ理由(デプロイ窓)で
    // skip-and-flag パターンを踏襲する。列を剥がしてのリトライ自体は既存の
    // グレースフルデグレード(下記)がやっていたが、フラグが立っておらず
    // クライアントには常に「保存できた」と返っていた(=楽観反映によるサイレント欠損)。
    let gachaSoundRulesWriteSkipped = false;
    // Issue #738: publish_live_status / publish_stats は同一migrationで入るため
    // 「両方同時に欠落」しかあり得ない。2キーをまとめて剥がす1段のみ追加する。
    let liveDirectorySettingsWriteSkipped = false;
    let tradeSettingsWriteSkipped = false;
    // #1765 フォローアップ: pack_album_grid_sizes / collection_default_view も
    // 同じ理由(デプロイ窓)で skip-and-flag パターンを踏襲する。
    let albumSettingsWriteSkipped = false;
    // Issue #1782: duplicate_display_tiers も同じ理由(デプロイ窓)で
    // skip-and-flag パターンを踏襲する。
    let duplicateDisplayTiersWriteSkipped = false;
    let rarityStylesWriteSkipped = false;
    // Issue #1994: メイン報酬の複数パック割り当てがデプロイ窓で先頭1件へ縮退した場合。
    let channelPointPackNamesWriteSkipped = false;
    // #2070 フォローアップ (C4b): 未所持カード項目別公開列のデプロイ窓 skip。
    let unownedCardItemSettingsWriteSkipped = false;

    // #2130: customRarities の保存で一覧から外れた（削除・改名）レアリティ名を
    // 確定枠へ伝播するため、更新前の custom_rarities を読んで差分を取る。
    // streamers 更新の「前」に読む必要がある（後だと新しい一覧しか見えない）。
    // 伝播自体は更新成功後に行う — 先に確定枠を削ると、設定保存が失敗した
    // ときに custom_rarities は古いまま保証だけ失われる。
    let removedCustomRarityNames: string[] = [];
    if (normalizedCustomRarities !== undefined) {
      try {
        const previousCustomRarities = await getStreamerCustomRaritiesPg(streamer.id);
        const nextCustomRaritySet = new Set(normalizedCustomRarities);
        removedCustomRarityNames = previousCustomRarities.filter(
          (name) => !nextCustomRaritySet.has(name),
        );
      } catch (lookupError) {
        return handleDatabaseError(lookupError, "Streamer Settings API: custom rarities lookup");
      }
    }

    if (Object.keys(updateData).length > 0) {
      const updateResult = await applyStreamerSettingsUpdate(
        streamerId,
        updateData,
        gachaSoundRules !== undefined,
        unownedCardItemDetailsMirrorRequested
      );
      rarityWeightsScopeWriteSkipped = updateResult.rarityWeightsScopeWriteSkipped;
      packRarityWeightsWriteSkipped = updateResult.packRarityWeightsWriteSkipped;
      cardPackNamesWriteSkipped = updateResult.cardPackNamesWriteSkipped;
      defaultCardPackNameWriteSkipped = updateResult.defaultCardPackNameWriteSkipped;
      gachaSoundRulesWriteSkipped = updateResult.gachaSoundRulesWriteSkipped;
      liveDirectorySettingsWriteSkipped = updateResult.liveDirectorySettingsWriteSkipped;
      tradeSettingsWriteSkipped = updateResult.tradeSettingsWriteSkipped;
      albumSettingsWriteSkipped = updateResult.albumSettingsWriteSkipped;
      duplicateDisplayTiersWriteSkipped = updateResult.duplicateDisplayTiersWriteSkipped;
      rarityStylesWriteSkipped = updateResult.rarityStylesWriteSkipped;
      channelPointPackNamesWriteSkipped = updateResult.channelPointPackNamesWriteSkipped;
      unownedCardItemSettingsWriteSkipped = updateResult.unownedCardItemSettingsWriteSkipped;

      if (updateResult.error) {
        return handleDatabaseError(updateResult.error, "Streamer Settings API: PUT");
      }

      // #2130: custom_rarities の保存が成功したあとで、一覧から外れた
      // レアリティ名を確定枠から取り除く。失敗しても設定保存自体は成功して
      // いるため 500 にはせず、ログに残して次回の保存・手動編集で修復可能に
      // する（伝播前の状態 = 従来動作の警告バッジ + 通常プール縮退に戻るだけ）。
      if (removedCustomRarityNames.length > 0) {
        try {
          await removeRaritiesFromAdditionalRewardGuaranteesPg(streamer.id, removedCustomRarityNames);
        } catch (propagationError) {
          logger.error("Streamer Settings API: failed to propagate custom rarity removal to guarantees", {
            streamerId: streamer.id,
            removedCustomRarityNames,
            error: propagationError,
          });
        }
      }

      // #1334: 効果音関連の列（gacha_sound_url / gacha_sound_enabled /
      // gacha_sound_rules。rules 保存時の旧ミラー列への書き戻しも含む）を
      // 実際に書き込んだ場合だけ、公開 GET の edge cache を無効化する。
      // 無関係の設定保存まで purge すると、HIT 中の正規エントリを毎回
      // 捨ててキャッシュの意義を削ぐため、効果音フィールド限定に絞る。
      // purge は best-effort（失敗はログのみ、保存応答へ影響させない）で、
      // id は path param ではなく DB が返した正規化済み streamer.id を使う。
      const soundSettingsWritten =
        updateData.gacha_sound_url !== undefined ||
        updateData.gacha_sound_enabled !== undefined ||
        updateData.gacha_sound_rules !== undefined;
      if (soundSettingsWritten) {
        await purgeSoundSettingsCache(request.url, streamer.id);
      }
    }

    // 再計算はベストエフォート: 主操作（weights保存）は成功しているため、
    // 再計算失敗でも500を返さない。次回のカード操作で再計算が走り自己修復する。
    let recalculatedCards = null;
    if (rarityWeights !== undefined) {
      try {
        recalculatedCards = await recalculateIfAutoMode(
          streamerId,
          normalizedRarityWeights
        );
      } catch (recalculationError) {
        logger.error("Streamer Settings API: Recalculation failed after weight save", recalculationError);
      }
    }

    return NextResponse.json({
      success: true,
      recalculatedCards,
      // Issue #393再設計: cardPackNamesを指定した場合、実際にDBへ永続化された
      // リストを常に返す(クライアントはこれでstateを同期する)。書き込み自体が
      // デプロイ窓で見送られた場合は、保存前の currentCardPackNames を返す
      // (persistedCardPackNamesは「保存できた前提」の値であり、実態と異なる)。
      ...(normalizedCardPackNames !== undefined
        ? { cardPackNames: cardPackNamesWriteSkipped ? currentCardPackNames : persistedCardPackNames }
        : {}),
      ...(cardPackNamesPremiumRequired ? { cardPackNamesPremiumRequired: true } : {}),
      ...(cardPackNamesWriteSkipped ? { cardPackNamesSkippedDeployWindow: true } : {}),
      // Issue #554: no value is echoed back (unlike cardPackNames) because
      // there is no server-side rejection scenario for this field (no plan
      // gate, no catalog membership check) — the client's submitted value is
      // authoritative on success. Only the deploy-window skip needs a flag.
      ...(defaultCardPackNameWriteSkipped ? { defaultCardPackNameSkippedDeployWindow: true } : {}),
      // Issue #578: rarityWeightsScope はエコーバック不要(サーバ側の却下・
      // 加工シナリオが無く送信値がそのまま正)。一方 packRarityWeights は
      // **サーバ側で黙って加工されるシナリオがある**: 同一リクエストの
      // cardPackNames 追加がプレミアムゲートで却下されると、その追加パック向け
      // エントリは prune で落ちる(検証はゲート適用前の要求カタログに対して
      // 通っているため 400 にはならない)。cardPackNames と同様、確定後の
      // 永続値をエコーバックしてクライアントが state を再同期できるようにする。
      // デプロイ窓 skip 時は書き込まれていないためエコーしない(フラグで通知)。
      ...(packRarityWeightsToPersist !== undefined && !packRarityWeightsWriteSkipped
        ? { packRarityWeights: packRarityWeightsToPersist }
        : {}),
      ...(rarityWeightsScopeWriteSkipped ? { rarityWeightsScopeSkippedDeployWindow: true } : {}),
      ...(packRarityWeightsWriteSkipped ? { packRarityWeightsSkippedDeployWindow: true } : {}),
      // F5(#451フォローアップ): クライアント(GachaSoundSettings)は保存成功時に
      // 送信した配列をそのまま楽観反映していたが、サーバ側の正規化
      // (normalizeGachaSoundRules: 不正URL除外・デッドルール除外・件数上限)や
      // デプロイ窓でのスキップにより実際の永続値と食い違うことがあった
      // (200を返しつつ実は保存されていない/一部削られている、というサイレント欠損)。
      // cardPackNames/packRarityWeights と同じパターンで、実際に永続化された
      // 値を常にエコーバックしクライアントに再同期させる。デプロイ窓でスキップ
      // した場合は、gacha_sound_rules 列自体には書き込めていないため、実際に
      // 書き込めた旧来ミラー列(gacha_sound_url/gacha_sound_enabled)から
      // 「実態」を復元して返す(=多くの場合、催促ルールが1件も無い空配列)。
      ...(persistedGachaSoundRules !== undefined
        ? {
            gachaSoundRules: gachaSoundRulesWriteSkipped
              ? legacySoundToRules(
                  typeof updateData.gacha_sound_url === "string" ? updateData.gacha_sound_url : null,
                  updateData.gacha_sound_enabled === true
                )
              : persistedGachaSoundRules,
          }
        : {}),
      ...(gachaSoundRulesWriteSkipped ? { gachaSoundRulesSkippedDeployWindow: true } : {}),
      ...(gachaSoundRulesPremiumRequired ? { gachaSoundRulesPremiumRequired: true } : {}),
      ...(liveDirectorySettingsWriteSkipped ? { liveDirectorySettingsSkippedDeployWindow: true } : {}),
      ...(tradeSettingsWriteSkipped ? { tradeSettingsSkippedDeployWindow: true } : {}),
      // #2070 フォローアップ (C4b): 新3列が未デプロイで、項目別公開とミラー式を
      // 剥がして他の設定だけ保存した場合。クライアントはこのフラグで楽観反映を
      // ロールバックし、「保存できた」と偽らない。
      ...(unownedCardItemSettingsWriteSkipped
        ? { unownedCardItemSettingsSkippedDeployWindow: true }
        : {}),
      // #1765 フォローアップ: packAlbumGridSizes はサーバ側で prune（カタログから
      // 消えたパックの既定を除去）されるシナリオがあるため、確定後の永続値を
      // エコーバックしてクライアントを再同期させる。デプロイ窓 skip 時は
      // 書き込めていないのでエコーせずフラグで通知する。
      ...(packAlbumGridSizesToPersist !== undefined && !albumSettingsWriteSkipped
        ? { packAlbumGridSizes: packAlbumGridSizesToPersist }
        : {}),
      ...(collectionDefaultView !== undefined && !albumSettingsWriteSkipped
        ? { collectionDefaultView }
        : {}),
      ...(albumSettingsWriteSkipped ? { albumSettingsSkippedDeployWindow: true } : {}),
      // Issue #1782: duplicateDisplayTiers もサーバ側の却下・加工シナリオは無いが、
      // デプロイ窓で書き込めなかった可能性をフラグで通知する。albumSettings と同じく
      // 「保存できた」と偽って楽観反映させるサイレント欠損を防ぐため。
      ...(normalizedDuplicateDisplayTiers !== undefined && !duplicateDisplayTiersWriteSkipped
        ? { duplicateDisplayTiers: normalizedDuplicateDisplayTiers }
        : {}),
      ...(duplicateDisplayTiersWriteSkipped
        ? { duplicateDisplayTiersSkippedDeployWindow: true }
        : {}),
      ...(normalizedRarityStyles !== undefined && !rarityStylesWriteSkipped
        ? { rarityStyles: normalizedRarityStyles }
        : {}),
      ...(rarityStylesWriteSkipped
        ? { rarityStylesSkippedDeployWindow: true }
        : {}),
      // Issue #1994: 配列列が未デプロイで、旧列（先頭要素）しか保存できなかった場合。
      // 他の skip フラグと同じく「保存できた」と偽らないために返す。
      ...(channelPointPackNamesWriteSkipped
        ? { channelPointCollectionNamesSkippedDeployWindow: true }
        : {}),
    });
  } catch (error) {
    return handleApiError(error, "Streamer Settings API: General");
  }
}
