import { type NextRequest, NextResponse } from "next/server";
import { getSession, canUseStreamerFeatures } from "@/lib/session";

import { handleApiError, handleDatabaseError } from "@/lib/error-handler";
import { checkRateLimit, rateLimits, getRateLimitIdentifier } from "@/lib/rate-limit";
import { ERROR_MESSAGES } from "@/lib/constants";
import { validateCSRFToken } from "@/lib/csrf";
import { validateContentType } from "@/lib/request-validation";
import { logger } from "@/lib/logger.server";
import {
  resolveCollectionNamesField,
  resolveEffectiveRewardPackNames,
  toLegacyCollectionName,
  findUnregisteredRewardPackName,
  DEFAULT_PACK_SENTINEL,
} from "@/lib/validation/collection-name";
import { validateRewardId, validateRewardName } from "@/lib/validations";
import {
  checkCollectionsHaveActiveCards,
  isMissingCollectionNameColumn,
  isMissingCardPackNamesColumnError,
  isMissingRewardPackNamesColumnError,
} from "@/lib/collections/collection-existence";
// -----------------------------------------------------------------------------
// GET、POST、DELETE の DB アクセスはすべて PlanetScale の単一接続を使う。
// 接続は withDbRetry の queryFn 内で取得し、リトライ時に新しいクライアントを使う。
// -----------------------------------------------------------------------------
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";

import { withDbRetry } from "@/lib/db/retry";
import { getErrorChain, getSqlState, isPgMissingColumnError, isPgMissingNamedColumnError } from "@/lib/db/errors";
import {
  streamers as streamersTable,
  streamerAdditionalGachaRewards as streamerAdditionalGachaRewardsTable,
  streamerAdditionalGachaRewardsWithPackNames as streamerAdditionalGachaRewardsWithPackNamesTable,
  streamerAdditionalGachaRewardsWithoutCollectionName as streamerAdditionalGachaRewardsWithoutCollectionNameTable,
  streamerAdditionalGachaRewardsPackNamesOnly as streamerAdditionalGachaRewardsPackNamesOnlyTable,
  streamerAdditionalGachaRewardsWithGuarantee as streamerAdditionalGachaRewardsWithGuaranteeTable,
} from "@/lib/db/schema";
import {
  GUARANTEE_COLUMN_NAMES,
  findUnknownGuaranteeRarity,
  normalizeStoredGuaranteedCount,
  normalizeStoredGuaranteedRarities,
  resolveGuaranteeFields,
} from "@/lib/validation/gacha-guarantee";

type GenericDbError = { message?: string; code?: string; details?: string; hint?: string } | null | undefined;

/**
 * PlanetScale経路（listAdditionalRewardsPg / insertAdditionalRewardPg）の
 * raid-options（draw_count/is_raid_limited）列未デプロイ検知
 * (Fable厳格レビュー指摘・中3)。
 *
 * Drizzle にラップされた DrizzleQueryError.message は実行 SQL 文そのもので、
 * このテーブルへの SELECT/INSERT は常に draw_count 列を含む。そのため原因を
 * 問わず（接続断・制約違反等でも）あらゆるエラーが schema-pending と誤判定され、
 * draw_count=1/is_raid_limited=false へ静かに縮退してしまう
 * (channel-point-bootstrap/route.ts の getAdditionalRewardsPg が
 * isPgMissingColumnError で厳密化しているのと同じ理由)。
 *
 * ここでは SQLSTATE 42703 (undefined_column) **かつ** 対象列名を含む、という
 * より厳密な条件にする。getErrorChain の各階層を独立に評価する（中4対応:
 * 全階層を連結したテキストで判定すると、無関係な階層の SQL 文に列名が偶然
 * 含まれているだけで誤検知するため。詳細は src/lib/db/errors.ts の
 * isPgMissingNamedColumnError のコメント参照）。
 */
function isRaidOptionsSchemaErrorPg(error: unknown): boolean {
  return getErrorChain(error).some((layer) => {
    if (typeof layer !== "object" || layer === null) return false;
    const err = layer as { code?: unknown; message?: unknown; details?: unknown; hint?: unknown };
    if (err.code !== "42703") return false;
    const text = [err.message, err.details, err.hint].map((value) => String(value ?? "")).join(" ");
    return text.includes("draw_count") || text.includes("is_raid_limited");
  });
}

const RAID_OPTIONS_SCHEMA_PENDING_MESSAGE =
  "追加の引き換えのN連ガチャ設定がまだDBに反映されていません。少し待ってから再度追加してください。";

// PUT 専用: draw_count / is_raid_limited 列未デプロイ窓の 503 文言。
// POST の RAID_OPTIONS_SCHEMA_PENDING_MESSAGE は「再度追加してください」で PUT の
// 文脈に合わないため、更新用の文言を分ける。
const PUT_RAID_OPTIONS_SCHEMA_PENDING_MESSAGE =
  "追加の引き換えのN連ガチャ設定がまだDBに反映されていません。少し待ってから再度お試しください。";

// レアリティ確定枠の列（guaranteed_rarities / guaranteed_count）が未デプロイの窓で、確定が有効な
// 保存を受けたときの 503 文言。保証なしの保存は旧列だけで継続するが、保証ありを黙って
// 落とすと配信者が「確定のつもり」で運用してしまうため、保存自体を拒否する。
const GUARANTEE_SCHEMA_PENDING_MESSAGE =
  "レアリティ確定枠の設定がまだDBに反映されていません。少し待ってから再度お試しください。";

/**
 * CHECK 制約違反（23514）のうち、確定枠の整合制約
 * （streamer_additional_gacha_rewards_guarantee_consistent）によるものだけを
 * 判定する（#2130）。この制約違反は lookup と UPDATE の間に別リクエストが
 * draw_count や確定枠を変えた競合で起きうるため 409（再取得して再編集）に
 * 分類するが、同じテーブルの他の CHECK 制約（rarities_valid / count_valid 等）
 * 違反はアプリ層の検証漏れ＝バグなので 500 のままにする。
 * postgres.js のエラーは constraint_name を持ち、Drizzle ラップ時は cause 側に
 * あるため、getErrorChain の各階層を独立に評価する（isPgMissingNamedColumnError
 * と同じ「同じ階層に code と対象名の双方がある」規則）。
 */
const GUARANTEE_CONSISTENT_CONSTRAINT = "streamer_additional_gacha_rewards_guarantee_consistent";

function isGuaranteeConsistentViolation(error: unknown): boolean {
  return getErrorChain(error).some((layer) => {
    if (typeof layer !== "object" || layer === null) return false;
    const err = layer as {
      code?: unknown;
      constraint_name?: unknown;
      message?: unknown;
      details?: unknown;
      hint?: unknown;
    };
    if (err.code !== "23514") return false;
    // postgres.js は constraint_name を持つが、ドライバやラップ層によっては
    // メッセージ本文にしか制約名が出ないことがあるため、isPgMissingNamedColumnError
    // と同じ「同じ階層のテキストを見る」規則で両方を許容する。
    if (err.constraint_name === GUARANTEE_CONSISTENT_CONSTRAINT) return true;
    const text = [err.message, err.details, err.hint]
      .map((value) => String(value ?? ""))
      .join(" ");
    return text.includes(GUARANTEE_CONSISTENT_CONSTRAINT);
  });
}

interface AdditionalRewardRow {
  id: string;
  reward_id: string;
  reward_name: string | null;
  draw_count: number;
  is_raid_limited: boolean;
  collection_name: string | null;
  // Issue #1994: 実効のパック割り当て（resolveEffectiveRewardPackNames 済み）。
  // collection_name は先頭要素のミラー（後方互換）。
  collection_names: string[];
  // レアリティ確定枠。列未デプロイ窓は [] / 0（確定なし）で補う。
  guaranteed_rarities: string[];
  guaranteed_count: number;
  created_at: string | null;
}

// 確定列を持たない従来チェイン（listAdditionalRewardsWithoutGuaranteePg）の行形状。
type AdditionalRewardRowWithoutGuarantee = Omit<AdditionalRewardRow, "guaranteed_rarities" | "guaranteed_count">;

// ---------------------------------------------------------------------------
// GET: ownership lookup + reward listing (read-only → PlanetScale の単一接続)
// ---------------------------------------------------------------------------

async function getOwnedStreamerIdForRewardsPg(twitchUserId: string): Promise<string | null> {
  try {
    const rows = await withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .select({ id: streamersTable.id })
          .from(streamersTable)
          .where(eq(streamersTable.twitch_user_id, twitchUserId))
          .limit(1);
      },
      "Additional Rewards API: ownership lookup",
      { idempotent: true },
    );
    return rows[0]?.id ?? null;
  } catch {
    // ため、失敗時は data=undefined と同じ「not found」扱いに揃える。
    return null;
  }
}

async function getOwnedStreamerIdForRewards(twitchUserId: string): Promise<string | null> {
  // #663: 読み取り専用のため PlanetScale の単一接続を使用。
  return getOwnedStreamerIdForRewardsPg(twitchUserId);

}

/**
 * 追加報酬の応答形状（GET の一覧・PUT の成功時 RETURNING）で使う明示列の共有定義。
 * 引数なし returning() はスキーマ全列（streamer_id 含む）を返すため使わず、
 * GET と PUT で streamer_id の有無を統一する。collection_name 未デプロイ窓用の
 * セット（collection_name なし）もここから派生させる。
 *
 * 命名注意: 同ファイルの selectMinimal（4列: id/reward_id/reward_name/created_at）
 * とは別物。こちらは「collection_name を除く応答6列」を指す。
 */
const ADDITIONAL_REWARD_COLUMNS_WITHOUT_COLLECTION_NAME = {
  id: streamerAdditionalGachaRewardsTable.id,
  reward_id: streamerAdditionalGachaRewardsTable.reward_id,
  reward_name: streamerAdditionalGachaRewardsTable.reward_name,
  draw_count: streamerAdditionalGachaRewardsTable.draw_count,
  is_raid_limited: streamerAdditionalGachaRewardsTable.is_raid_limited,
  created_at: streamerAdditionalGachaRewardsTable.created_at,
} as const;

/**
 * Issue #1994: reward_pack_names 列（20261108120000）が未デプロイの窓で使う応答列。
 * 旧単一列 collection_name は残し、collection_names を旧列から解決できるようにする
 * （minimal へ落とすと collection_name まで失い、パックバッジが「すべてのカード」に化ける）。
 */
const ADDITIONAL_REWARD_LEGACY_RESPONSE_COLUMNS = {
  ...ADDITIONAL_REWARD_COLUMNS_WITHOUT_COLLECTION_NAME,
  collection_name: streamerAdditionalGachaRewardsTable.collection_name,
} as const;

const ADDITIONAL_REWARD_RESPONSE_COLUMNS = {
  ...ADDITIONAL_REWARD_COLUMNS_WITHOUT_COLLECTION_NAME,
  collection_name: streamerAdditionalGachaRewardsWithPackNamesTable.collection_name,
  // Issue #1994: 複数パック割り当て。応答には collection_names として解決済みの
  // 配列を載せる（下記 mapAdditionalRewardRow）。
  reward_pack_names: streamerAdditionalGachaRewardsWithPackNamesTable.reward_pack_names,
} as const;

// 確定列まで含む応答列（20261130120000 以降）。ADDITIONAL_REWARD_RESPONSE_COLUMNS に確定列を足し、
// 列は拡張定義（WithGuarantee）から取る。GET と、確定列が存在する DB での PUT の RETURNING が使う。
const ADDITIONAL_REWARD_GUARANTEE_RESPONSE_COLUMNS = {
  id: streamerAdditionalGachaRewardsWithGuaranteeTable.id,
  reward_id: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_id,
  reward_name: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_name,
  draw_count: streamerAdditionalGachaRewardsWithGuaranteeTable.draw_count,
  is_raid_limited: streamerAdditionalGachaRewardsWithGuaranteeTable.is_raid_limited,
  created_at: streamerAdditionalGachaRewardsWithGuaranteeTable.created_at,
  collection_name: streamerAdditionalGachaRewardsWithGuaranteeTable.collection_name,
  reward_pack_names: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_pack_names,
  guaranteed_rarities: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_rarities,
  guaranteed_count: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_count,
} as const;

/**
 * DB 行（collection_name + reward_pack_names）を API 応答形状
 * （collection_name + collection_names）へ変換する。collection_names は
 * resolveEffectiveRewardPackNames のフォールバック規則で解決し、DB 列
 * reward_pack_names 自体は応答に含めない（内部表現のため）。
 *
 * GET 一覧・POST の作成結果・PUT の更新結果で同じ形を返すため、行の型は
 * 呼び出し側の列セットに合わせて汎用にする。reward_pack_names が無い行
 * （列未デプロイ窓の縮退）は旧列だけで解決される（resolve の規約）。
 */
function mapAdditionalRewardRow<
  T extends {
    collection_name?: string | null;
    reward_pack_names?: unknown;
    guaranteed_rarities?: unknown;
    guaranteed_count?: unknown;
  },
>(
  row: T,
): Omit<T, "reward_pack_names" | "guaranteed_rarities" | "guaranteed_count"> & {
  collection_names: string[];
  guaranteed_rarities: string[];
  guaranteed_count: number;
} {
  const { reward_pack_names, guaranteed_rarities, guaranteed_count, ...rest } = row;
  return {
    ...rest,
    collection_names: resolveEffectiveRewardPackNames(reward_pack_names, row.collection_name),
    // 確定列が無い行（列未デプロイ窓の縮退・確定なしの INSERT の RETURNING）は
    // 「確定なし」と同義なので [] / 0 に正規化する。応答の形は常に同じにする。
    guaranteed_rarities: normalizeStoredGuaranteedRarities(guaranteed_rarities),
    guaranteed_count: normalizeStoredGuaranteedCount(guaranteed_count),
  };
}

/**
 * listAdditionalRewardsPg の各列セレクトと 2 段フォールバックチェイン (#663)
 *
 * collection_name 列欠落を raid-options 列欠落より先に判定する。raid 側の
 * フォールバックは draw_count/is_raid_limited を巻き込んで初期化するため、
 * collection_name
 * 側のフォールバック取得がさらに raid 列欠落で失敗した場合は、そのままより
 * 少ない列セット（最終フォールバック）へ続けてカスケードする。
 */
async function listAdditionalRewardsWithoutGuaranteePg(
  streamerId: string,
): Promise<AdditionalRewardRowWithoutGuarantee[]> {
  const selectFull = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select(ADDITIONAL_REWARD_RESPONSE_COLUMNS)
          .from(streamerAdditionalGachaRewardsWithPackNamesTable)
          .where(eq(streamerAdditionalGachaRewardsWithPackNamesTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsWithPackNamesTable.created_at));
      },
      "Additional Rewards API: GET(full)",
      { idempotent: true },
    );

  const selectWithoutCollectionName = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select(ADDITIONAL_REWARD_COLUMNS_WITHOUT_COLLECTION_NAME)
          .from(streamerAdditionalGachaRewardsTable)
          .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsTable.created_at));
      },
      "Additional Rewards API: GET(no collection_name)",
      { idempotent: true },
    );

  const selectMinimal = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsTable.id,
            reward_id: streamerAdditionalGachaRewardsTable.reward_id,
            reward_name: streamerAdditionalGachaRewardsTable.reward_name,
            created_at: streamerAdditionalGachaRewardsTable.created_at,
          })
          .from(streamerAdditionalGachaRewardsTable)
          .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsTable.created_at));
      },
      "Additional Rewards API: GET(minimal)",
      { idempotent: true },
    );

  try {
    const rows = await selectFull();
    return rows.map((row) => mapAdditionalRewardRow(row));
  } catch (error) {
    // Issue #1994: reward_pack_names 列のみ未デプロイなら、新列を除く
    // collection_name ありの中間列セットで再試行し、collection_names は
    // 旧単一列だけで解決する。collection_name 欠落フォールバックより先に
    // 判定する（列名の部分一致誤検知を避けるため、名前で厳密判定する）。
    if (isMissingRewardPackNamesColumnError(error)) {
      try {
        const rows = await withDbRetry(
          async () => {
            const { db } = await getDb();
            return db
              .select(ADDITIONAL_REWARD_LEGACY_RESPONSE_COLUMNS)
              .from(streamerAdditionalGachaRewardsTable)
              .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId))
              .orderBy(asc(streamerAdditionalGachaRewardsTable.created_at));
          },
          "Additional Rewards API: GET(no reward_pack_names)",
          { idempotent: true },
        );
        // collection_names は旧列から解決する（[] 固定にすると、旧列に1パックが
        // 入っている報酬が「すべてのカード」に見え、編集保存でパックが消える）。
        return rows.map((row) => mapAdditionalRewardRow(row));
      } catch (packNamesError) {
        // 中間列セットも失敗した場合は、従来の欠落チェインへ誤判定なく委ねる。
        if (isMissingCollectionNameColumn(packNamesError as GenericDbError)) {
          try {
            const rows = await selectWithoutCollectionName();
            return rows.map((row) => ({ ...row, collection_name: null, collection_names: [] as string[] }));
          } catch (error2) {
            if (isRaidOptionsSchemaErrorPg(error2)) {
              const rows = await selectMinimal();
              return rows.map((row) => ({ ...row, draw_count: 1, is_raid_limited: false, collection_name: null, collection_names: [] as string[] }));
            }
            throw error2;
          }
        }
        if (isRaidOptionsSchemaErrorPg(packNamesError)) {
          const rows = await selectMinimal();
          return rows.map((row) => ({ ...row, draw_count: 1, is_raid_limited: false, collection_name: null, collection_names: [] as string[] }));
        }
        throw packNamesError;
      }
    }
    if (isMissingCollectionNameColumn(error as GenericDbError)) {
      try {
        const rows = await selectWithoutCollectionName();
        return rows.map((row) => ({ ...row, collection_name: null, collection_names: [] as string[] }));
      } catch (error2) {
        if (isRaidOptionsSchemaErrorPg(error2)) {
          const rows = await selectMinimal();
          return rows.map((row) => ({ ...row, draw_count: 1, is_raid_limited: false, collection_name: null, collection_names: [] as string[] }));
        }
        throw error2;
      }
    }
    if (isRaidOptionsSchemaErrorPg(error)) {
      const rows = await selectMinimal();
      return rows.map((row) => ({ ...row, draw_count: 1, is_raid_limited: false, collection_name: null, collection_names: [] as string[] }));
    }
    throw error;
  }
}



/**
 * 追加報酬の一覧（確定列込み）。最初に確定列まで含む全列を1クエリで読み、通常運用では
 * 追加の往復を増やさない。列欠落（42703）だけ従来チェイン
 * （listAdditionalRewardsWithoutGuaranteePg）へ委ね、確定なし（[] / 0）を補う。
 * #2130: それ以外の失敗（接続断など）は再スローする。以前は全エラーで縮退していたため、
 * 確定列 SELECT が一時的な接続断で失敗した直後に従来チェインが成功すると、確定ありの
 * 報酬が guaranteed_count: 0 で返る表示上の誤りになっていた。
 * 従来チェインは自分で列欠落を判別し、列欠落以外のエラーは再スローするため、
 * 接続障害などを握りつぶして「確定なし」に見せることはない。
 * 確定列の 42703 が isRaidOptionsSchemaErrorPg（draw_count 判定）に拾われて 503 に
 * 化けないのは、そちらの判定が従来チェイン内のエラーにしか適用されないため。
 */
async function listAdditionalRewardsPg(streamerId: string): Promise<AdditionalRewardRow[]> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select(ADDITIONAL_REWARD_GUARANTEE_RESPONSE_COLUMNS)
          .from(streamerAdditionalGachaRewardsWithGuaranteeTable)
          .where(eq(streamerAdditionalGachaRewardsWithGuaranteeTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsWithGuaranteeTable.created_at));
      },
      "Additional Rewards API: GET(with guarantee)",
      { idempotent: true },
    );
    return rows.map((row) => mapAdditionalRewardRow(row));
  } catch (error) {
    // 列欠落（42703）だけを縮退対象にする。確定列・reward_pack_names・
    // collection_name・raid 列のいずれが欠けても従来チェインが列セットを
    // 段階的に落として処理する。接続断など他の失敗は「確定なし」の一覧を
    // 返して誤表示するより、エラーとして返す方が正しい（#2130）。
    if (!isPgMissingColumnError(error)) {
      throw error;
    }
    const rows = await listAdditionalRewardsWithoutGuaranteePg(streamerId);
    return rows.map((row) => ({ ...row, guaranteed_rarities: [], guaranteed_count: 0 }));
  }
}

async function listAdditionalRewards(streamerId: string): Promise<AdditionalRewardRow[]> {
  // #663: 読み取り専用のため PlanetScale の単一接続を使用。
  return listAdditionalRewardsPg(streamerId);

}

/**
 * GET: ストリーマーの追加報酬一覧を取得
 * Fetch additional gacha rewards for the current streamer
 */
export async function GET(request: NextRequest) {
  const session = await getSession();

  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId);
  const rateLimitResult = await checkRateLimit(rateLimits.streamerSettings, identifier);

  if (!rateLimitResult.success) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED },
      {
        status: 429,
        headers: {
          "X-RateLimit-Limit": String(rateLimitResult.limit),
          "X-RateLimit-Remaining": String(rateLimitResult.remaining),
          "X-RateLimit-Reset": String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  try {
    // Get streamer info to verify ownership
    // ストリーマー情報を取得して所有権を確認
    const streamerId = await getOwnedStreamerIdForRewards(session.twitchUserId);

    if (!streamerId) {
      return NextResponse.json({ error: ERROR_MESSAGES.STREAMER_NOT_FOUND }, { status: 404 });
    }

    let rewards: AdditionalRewardRow[];
    try {
      rewards = await listAdditionalRewards(streamerId);
    } catch (error) {
      return handleDatabaseError(error, "Additional Rewards API: GET");
    }

    // キャッシュを無効化して、削除後も常に最新のデータを返す
    // Disable caching to ensure fresh data is returned after deletions
    return NextResponse.json(rewards || [], {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
      },
    });
  } catch (error) {
    return handleApiError(error, "Additional Rewards API: GET");
  }
}

// ---------------------------------------------------------------------------
// POST: ownership lookup + insert (read+write mixed → PlanetScale の単一接続)
// ---------------------------------------------------------------------------

interface StreamerForAdditionalRewardPost {
  id: string;
  channel_point_reward_id: string | null;
  card_pack_names: string[];
  // レアリティ確定枠の対象レアリティの存在検証に使う（既定4種 + 配信者定義）。
  custom_rarities: string[];
}

interface GetStreamerForAdditionalRewardPostResult {
  streamer: StreamerForAdditionalRewardPost | null;
  cardPackNamesUnavailable: boolean;
}

async function getStreamerForAdditionalRewardPostPg(
  twitchUserId: string
): Promise<GetStreamerForAdditionalRewardPostResult> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_reward_id: streamersTable.channel_point_reward_id,
            card_pack_names: streamersTable.card_pack_names,
            custom_rarities: streamersTable.custom_rarities,
          })
          .from(streamersTable)
          .where(eq(streamersTable.twitch_user_id, twitchUserId))
          .limit(1);
      },
      "Additional Rewards API: POST ownership lookup",
      { idempotent: true },
    );
    return { streamer: rows[0] ?? null, cardPackNamesUnavailable: false };
  } catch (error) {
    if (isMissingCardPackNamesColumnError(error as GenericDbError)) {
      try {
        const rows = await withDbRetry(
          async () => {
            const { db } = await getDb();
            return db
              .select({
                id: streamersTable.id,
                channel_point_reward_id: streamersTable.channel_point_reward_id,
                custom_rarities: streamersTable.custom_rarities,
              })
              .from(streamersTable)
              .where(eq(streamersTable.twitch_user_id, twitchUserId))
              .limit(1);
          },
          "Additional Rewards API: POST ownership lookup (no card_pack_names)",
          { idempotent: true },
        );
        const row = rows[0] ?? null;
        return {
          streamer: row ? { ...row, card_pack_names: [] as string[] } : null,
          cardPackNamesUnavailable: true,
        };
      } catch {
        // 揃える(この SELECT はエラーを 500 化しない既存の swallow パターン)。
        return { streamer: null, cardPackNamesUnavailable: true };
      }
    }
    return { streamer: null, cardPackNamesUnavailable: false };
  }
}

async function getStreamerForAdditionalRewardPost(
  twitchUserId: string
): Promise<GetStreamerForAdditionalRewardPostResult> {
  // #663: 読み書き混在(このあと INSERT する)のため PlanetScale の単一接続を使用。
  return getStreamerForAdditionalRewardPostPg(twitchUserId);
}

type InsertAdditionalRewardOutcome =
  // collectionNameStripped: 列未デプロイ窓で要求したパック割り当ての一部を
  // 書けなかった場合に true（PUT の同名フラグと同じ契約）。
  //   - reward_pack_names 列欠落（Issue #1994）: 旧列（先頭要素）には書けたが
  //     2要素以上の割り当ての2要素目以降が保存されなかった。0/1 要素は旧列だけで
  //     完全に表せるため立てない。
  //   - collection_name 列欠落: パック変更が全て未反映。
  | { kind: "ok"; reward: unknown; collectionNameStripped?: boolean }
  | { kind: "raid-options-unavailable"; error: unknown }
  // 確定が有効な作成で、確定列が未デプロイ（503。黙って確定なしで作らない）。
  | { kind: "guarantee-unavailable"; error: unknown }
  | { kind: "conflict" }
  | { kind: "error"; error: unknown };

async function insertAdditionalRewardPg(
  insertPayload: Record<string, unknown>
): Promise<InsertAdditionalRewardOutcome> {
  // Issue #1994（PR #1995 必須1）: Drizzle は定義に無いキーを INSERT 列から黙って
  // 捨てるため、本体定義へ reward_pack_names を渡しても SQL に出ず配列列が書かれなかった。
  // payload に配列列を含むときだけ拡張定義で INSERT する。含まないとき（パック指定なしの
  // 作成、または下の 42703 フォールバックで剥がした後の再試行）は本体定義に戻す。
  // INSERT と引数なし returning() は定義の全列を列挙するので、拡張定義のまま再試行すると
  // migration 未適用の窓で RETURNING 側から 42703 が再発する（判定を呼び出しごとに行う理由）。
  // omitCollectionName: collection_name 列欠落窓の再試行用。Drizzle の insert は
  // values に無い列も `default` としてテーブル定義の全列を列挙するため、キーを
  // delete するだけでは列を剥がせず、物理的に collection_name を持たない定義へ
  // 切り替える必要がある（Issue #2005 任意2。reward_pack_names の有無でさらに
  // 2分岐するため、定義は4通りの組み合わせになる）。
  const runInsert = (payload: Record<string, unknown>, omitCollectionName = false) =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        // レアリティ確定枠: payload に確定列を含む（= 確定が有効な作成）ときだけ拡張定義で
        // INSERT する。拡張定義は確定列と reward_pack_names の両方を列挙するが、確定列を持つ
        // DB には先行 migration の列も必ずあるため、omitCollectionName 系の縮退は組み合わせない。
        if ("guaranteed_count" in payload) {
          return db
            .insert(streamerAdditionalGachaRewardsWithGuaranteeTable)
            .values(payload as typeof streamerAdditionalGachaRewardsWithGuaranteeTable.$inferInsert)
            .returning();
        }
        if ("reward_pack_names" in payload) {
          return db
            .insert(
              omitCollectionName
                ? streamerAdditionalGachaRewardsPackNamesOnlyTable
                : streamerAdditionalGachaRewardsWithPackNamesTable
            )
            .values(payload as typeof streamerAdditionalGachaRewardsWithPackNamesTable.$inferInsert)
            .returning();
        }
        return db
          .insert(
            omitCollectionName
              ? streamerAdditionalGachaRewardsWithoutCollectionNameTable
              : streamerAdditionalGachaRewardsTable
          )
          .values(payload as typeof streamerAdditionalGachaRewardsTable.$inferInsert)
          .returning();
      },
      "Additional Rewards API: POST insert",
      // ON CONFLICT の無い新規行 INSERT のため非冪等（既定 = リトライなし）
    );

  const classifyError = (error: unknown): InsertAdditionalRewardOutcome => {
                          if (isRaidOptionsSchemaErrorPg(error)) {
      return { kind: "raid-options-unavailable", error };
    }
    // getSqlState でチェーン（トップレベル→cause）全体から SQLSTATE を拾う
    // (Fable厳格レビュー指摘・高2)。Drizzle にラップされたエラーはトップレベルに
    // code を持たないため、旧実装のトップレベルのみの参照だと重複挿入
    // (UNIQUE(streamer_id, reward_id) 違反)が常に { kind: "error" }（500）に
    // 分類され、本来返すべき 409 conflict にならなかった。
    if (getSqlState(error) === "23505") {
      return { kind: "conflict" };
    }
    return { kind: "error", error };
  };

  try {
    const rows = await runInsert(insertPayload);
    return { kind: "ok", reward: rows[0] ?? null };
  } catch (error) {
    // 確定列が未デプロイ（42703 かつ列名が確定列）。確定が有効な作成は黙って確定なしへ
    // 落とさず 503 にする。他の欠落列のフォールバックより先に判定する（列名の誤検知防止）。
    if ("guaranteed_count" in insertPayload && isPgMissingNamedColumnError(error, GUARANTEE_COLUMN_NAMES)) {
      return { kind: "guarantee-unavailable", error };
    }
    // Issue #393: deploy-window safety. Strip collection_name and retry if the
    // column is not migrated yet. Must run BEFORE the raid-options check because
    // both match the same generic missing-column shape; otherwise we would
    // return a misleading 503.
    // Issue #1994: reward_pack_names 列のみ未デプロイなら新列だけ剥がし、
    // 旧単一列（先頭要素ミラー）への書き込みを続行する。collection_name の
    // 部分一致検知より先に判定する（列名の誤検知防止）。
    //
    // Issue #1996 (任意2+3): PostgreSQL は1回の失敗で欠落列を1つしか報告しない。
    // reward_pack_names と collection_name が同時に未適用の環境では、先に報告
    // された列を剥がした再試行でもう1列が 42703 になり得るため、2列のフォール
    // バックを繰り返しチェインにする（settings ルートの同一構造と対称）。
    // 剥がした配列列が2要素以上なら「旧列（先頭要素）だけでは表せない欠損」が
    // 発生するため、collectionNameStripped フラグで呼び出し元へ知らせる
    // （これまで POST は欠落を返さず通常の成功に見えた）。
    let currentError: unknown = error;
    let collectionNameStripped = false;
    // collection_name を INSERT から物理的に除いた定義へ切り替えたか。
    // 一度剥がしたら後続の再試行でも縮退定義を維持する必要があるため、ループの
    // 状態として持つ（キー削除だけでは再発する。runInsert のコメント参照）。
    let collectionNameOmitted = false;
    for (let packBindingFallbackRound = 0; packBindingFallbackRound < 2 && currentError; packBindingFallbackRound++) {
      if (isMissingRewardPackNamesColumnError(currentError) && "reward_pack_names" in insertPayload) {
        const strippedPackNames = insertPayload.reward_pack_names;
        delete insertPayload.reward_pack_names;
        collectionNameStripped ||= Array.isArray(strippedPackNames) && strippedPackNames.length > 1;
        try {
          const rows = await runInsert(insertPayload, collectionNameOmitted);
          return { kind: "ok", reward: rows[0] ?? null, collectionNameStripped };
        } catch (retryError) {
          currentError = retryError;
          continue;
        }
      }
      if (isMissingCollectionNameColumn(currentError as GenericDbError) && "collection_name" in insertPayload) {
        delete insertPayload.collection_name;
        collectionNameOmitted = true;
        collectionNameStripped = true;
        try {
          const rows = await runInsert(insertPayload, collectionNameOmitted);
          return { kind: "ok", reward: rows[0] ?? null, collectionNameStripped };
        } catch (retryError) {
          currentError = retryError;
          continue;
        }
      }
      break;
    }
    return classifyError(currentError);
  }
}

async function insertAdditionalReward(
  insertPayload: Record<string, unknown>
): Promise<InsertAdditionalRewardOutcome> {
  // #663: 読み書き混在のため PlanetScale の単一接続を使用。
  return insertAdditionalRewardPg(insertPayload);
}

/**
 * POST: 新しい追加報酬を登録
 * Register a new additional gacha reward
 */
export async function POST(request: NextRequest) {
  // Content-Type validation - must be the first check
  const contentTypeValidation = validateContentType(request, "application/json");
  if (contentTypeValidation) {
    return contentTypeValidation;
  }

  const csrfValidation = await validateCSRFToken(request);
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.FORBIDDEN },
      { status: 403 }
    );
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
          "X-RateLimit-Limit": String(rateLimitResult.limit),
          "X-RateLimit-Remaining": String(rateLimitResult.remaining),
          "X-RateLimit-Reset": String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  try {

    const body = await request.json();
    const { rewardId, rewardName, drawCount, isRaidLimited } = body;

    // Issue #1994: optional multi-pack binding. 複数形 collectionNames（配列）
    // を正規とし、旧単一形 collectionName も受理する（併用は曖昧なので 400）。
    const collectionNamesResult = resolveCollectionNamesField(body, "collectionNames", "collectionName");
    if (!collectionNamesResult.ok) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    if (!rewardId) {
      return NextResponse.json({ error: ERROR_MESSAGES.MISSING_REWARD_ID }, { status: 400 });
    }

    // Issue #836: rewardId は Twitch の報酬 ID（UUID）形式を要求する。
    // 非 UUID が保存されると EventSub 購読条件（condition.reward_id）と不整合を起こす。
    if (!validateRewardId(rewardId).valid) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    // rewardName は文字列 + 長さ上限 + 制御文字禁止（null は許可）。
    if (!validateRewardName(rewardName).valid) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    const normalizedDrawCount = drawCount === undefined ? 1 : Number(drawCount);
    // Issue #641: upper bound raised from 10 to 15 (fixed limit, confirmed by owner).
    if (!Number.isInteger(normalizedDrawCount) || normalizedDrawCount < 1 || normalizedDrawCount > 15) {
      return NextResponse.json(
        { error: "drawCount must be an integer between 1 and 15" },
        { status: 400 }
      );
    }

    if (isRaidLimited !== undefined && typeof isRaidLimited !== "boolean") {
      return NextResponse.json(
        { error: "isRaidLimited must be a boolean" },
        { status: 400 }
      );
    }

    // レアリティ確定枠（任意）。形・範囲（0〜drawCount、単発は0のみ）はここで検証し、
    // 対象レアリティの存在検証は streamer.custom_rarities が要るため下で行う。
    const guaranteeResult = resolveGuaranteeFields(body, normalizedDrawCount);
    if (!guaranteeResult.ok) {
      return NextResponse.json({ error: guaranteeResult.reason }, { status: 400 });
    }

    // Get streamer info to verify ownership
    // ストリーマー情報を取得して所有権を確認
    const { streamer, cardPackNamesUnavailable } = await getStreamerForAdditionalRewardPost(
      session.twitchUserId
    );

    if (!streamer) {
      return NextResponse.json({ error: ERROR_MESSAGES.STREAMER_NOT_FOUND }, { status: 404 });
    }

    // Check if main reward is set (additional rewards require main reward to be configured first)
    // メイン報酬が設定されているか確認（追加報酬はメイン報酬設定後のみ追加可能）
    if (!streamer.channel_point_reward_id) {
      return NextResponse.json(
        { error: "メインの引き換えを先に設定してください" },
        { status: 400 }
      );
    }

    // Check if the reward is already the main reward
    // メイン報酬と同じIDでないか確認
    if (streamer.channel_point_reward_id === rewardId) {
      return NextResponse.json(
        { error: "このチャネルポイント引き換えはメインの引き換えとして既に設定されています" },
        { status: 400 }
      );
    }

    // Issue #393再設計: 追加報酬に更新エンドポイントは無い(作成/削除のみ)ため、
    // 非null値は常に「新規紐付け」として扱い、事前登録済みパック名であることを
    // 要求する(Issue #269のプレミアムゲートは廃止。パック管理モーダルでの
    // 追加時のみゲートする設計に変更したため、ここではmembership検証のみ行う)。
    const registeredPackNames: string[] = Array.isArray(streamer.card_pack_names)
      ? streamer.card_pack_names
      : [];
    // Issue #555: DEFAULT_PACK_SENTINEL is a reserved value that can never be a
    // member of card_pack_names (isReservedCollectionName rejects registering
    // it), so the ordinary membership check would always reject it. Every
    // streamer implicitly has this pseudo-pack (their unclassified cards), so
    // membership validation is skipped for it entirely; existence is verified
    // separately below via checkCollectionHasActiveCards.
    // Issue #1994: membership 検証は全要素へ（DEFAULT_PACK_SENTINEL は
    // findUnregisteredRewardPackName 内部で免除）。POST は常に新規紐付けのため
    // 現在値は空配列を渡す。
    if (
      collectionNamesResult.value !== undefined &&
      !cardPackNamesUnavailable &&
      findUnregisteredRewardPackName(collectionNamesResult.value, [], registeredPackNames) !== null
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_REGISTERED }, { status: 400 });
    }

    // レアリティ確定枠の対象が既定4種または配信者の custom_rarities に存在することを検証する
    // （POST は現在値が無いので「変更なし」免除は無い）。
    const guarantee = guaranteeResult.value;
    if (
      guarantee &&
      guarantee.count > 0 &&
      findUnknownGuaranteeRarity(
        guarantee.rarities,
        Array.isArray(streamer.custom_rarities) ? streamer.custom_rarities : [],
      ) !== null
    ) {
      return NextResponse.json({ error: "guaranteedRarities contains an unknown rarity" }, { status: 400 });
    }

    // デプロイ窓でmembership検証ができない間は、新しいパック紐付けの書き込み
    // 自体を見送る(報酬自体の作成は続行)。
    const collectionNameSkippedDeployWindow =
      cardPackNamesUnavailable &&
      collectionNamesResult.value !== undefined &&
      collectionNamesResult.value.length > 0;

    // Issue #393: when a pack is bound, ensure it actually has active cards so the
    // reward never resolves to an empty draw pool at redemption time. Skip the
    // check during the deploy window (column not migrated yet) and when the
    // assignment could not be persisted anyway.
    // Issue #1994: 複数割り当てでは紐付く各パックへ同じ検査を行う。
    if (collectionNamesResult.value !== undefined && !collectionNameSkippedDeployWindow) {
      // Issue #1996 (任意9): 複数パックの存在検査は1本の GROUP BY クエリに集約する。
      const existenceByPack = await checkCollectionsHaveActiveCards(streamer.id, collectionNamesResult.value);
      for (const name of collectionNamesResult.value) {
        if (existenceByPack.get(name) === "absent") {
          return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_FOUND }, { status: 400 });
        }
      }
    }

    // Insert the new additional reward
    // 新しい追加報酬を挿入
    // collection_name / reward_pack_names は値が指定された場合のみ含める。
    // 未指定の通常作成では列を含めないことで、列が未デプロイでも作成を壊さない。
    // Issue #1994: 両列を同じ INSERT で書き、旧列には先頭要素をミラーする。
    const insertPayload: Record<string, unknown> = {
      streamer_id: streamer.id,
      reward_id: rewardId,
      reward_name: rewardName || null,
      draw_count: normalizedDrawCount,
      is_raid_limited: isRaidLimited ?? false,
    };
    if (collectionNamesResult.value !== undefined && !collectionNameSkippedDeployWindow) {
      insertPayload.reward_pack_names = collectionNamesResult.value;
      insertPayload.collection_name = toLegacyCollectionName(collectionNamesResult.value);
    }
    // 確定は有効（count>0）のときだけ payload に載せる。確定なしの作成は DB 既定値（[] / 0）に
    // 任せ、確定列が未デプロイでも従来どおり作成できるようにする。
    if (guarantee && guarantee.count > 0) {
      insertPayload.guaranteed_rarities = guarantee.rarities;
      insertPayload.guaranteed_count = guarantee.count;
    }

    const insertOutcome = await insertAdditionalReward(insertPayload);

    if (insertOutcome.kind === "guarantee-unavailable") {
      logger.warn("Additional reward guarantee schema is not ready; refusing to create a reward without its guarantee", {
        rewardId,
        streamerId: streamer.id,
        error: (insertOutcome.error as { message?: string } | null | undefined)?.message,
      });
      return NextResponse.json({ error: GUARANTEE_SCHEMA_PENDING_MESSAGE }, { status: 503 });
    }

    if (insertOutcome.kind === "raid-options-unavailable") {
      const errForLog = insertOutcome.error as { message?: string } | null | undefined;
      logger.warn("Additional reward options schema is not ready; refusing to create a 1-draw fallback reward", {
        rewardId,
        streamerId: streamer.id,
        requestedDrawCount: normalizedDrawCount,
        error: errForLog?.message,
      });
      return NextResponse.json(
        { error: RAID_OPTIONS_SCHEMA_PENDING_MESSAGE },
        { status: 503 }
      );
    }

    if (insertOutcome.kind === "conflict") {
      return NextResponse.json(
        { error: "このチャネルポイント引き換えは既に追加されています" },
        { status: 409 }
      );
    }

    if (insertOutcome.kind === "error") {
      return handleDatabaseError(insertOutcome.error, "Additional Rewards API: POST");
    }

    // Issue #1994: 応答の形を GET と揃える（collection_names に解決済み配列、生の
    // reward_pack_names は出さない）。作成直後の行は配列列と旧列を同じ INSERT で
    // 書いているので、ここでの解決結果は要求した割り当てと一致する。
    const insertedRow = insertOutcome.reward as
      | ({ collection_name?: string | null; reward_pack_names?: unknown } & Record<string, unknown>)
      | null;
    const newReward = insertedRow ? mapAdditionalRewardRow({ collection_name: null, ...insertedRow }) : null;

    logger.info(
      `Additional reward registered: streamerId=${streamer.id}, rewardId=${rewardId}, rewardName=${rewardName}, drawCount=${normalizedDrawCount}, raidLimited=${isRaidLimited ?? false}`
    );

    return NextResponse.json({
      success: true,
      reward: newReward,
      // card_pack_names 列欠落（membership検証不能で見送り）または
      // reward_pack_names / collection_name 列欠落（INSERT時ストリップ）の
      // どちらでも、パック割り当てが反映されなかったことを応答で明示する。
      ...(collectionNameSkippedDeployWindow || insertOutcome.collectionNameStripped
        ? { collectionNameSkippedDeployWindow: true }
        : {}),
    });
  } catch (error) {
    return handleApiError(error, "Additional Rewards API: POST");
  }
}

// ---------------------------------------------------------------------------
// PUT: ownership lookup + update (read+write mixed → PlanetScale の単一接続)
// ---------------------------------------------------------------------------

/**
 * 更新対象の追加報酬の現在状態（collection_name）を取得する pg 実装。
 *
 * PUT は「登録解除済みパックの再送信（孤立参照の維持）」を許可する
 * （isRegisteredOrUnchanged の currentValue 判定）ため、更新前に現在値を
 * 読む必要がある。0 行なら null を返し、呼び出し元が 404 を返す。
 * collection_name 列未デプロイ窓では列を外して再試行し null を補完する。
 */
async function getAdditionalRewardForUpdatePg(
  streamerId: string,
  rewardId: string,
): Promise<{
  reward: { id: string; collection_name: string | null; reward_pack_names?: unknown } | null;
  collectionNameUnavailable: boolean;
  error: unknown;
}> {
  const selectWithCollectionName = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsWithPackNamesTable.id,
            collection_name: streamerAdditionalGachaRewardsWithPackNamesTable.collection_name,
            reward_pack_names: streamerAdditionalGachaRewardsWithPackNamesTable.reward_pack_names,
          })
          .from(streamerAdditionalGachaRewardsWithPackNamesTable)
          .where(
            and(
              eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
              eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId)
            )
          )
          .limit(1);
      },
      "Additional Rewards API: PUT lookup",
      { idempotent: true },
    );

  const selectWithoutCollectionName = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ id: streamerAdditionalGachaRewardsTable.id })
          .from(streamerAdditionalGachaRewardsTable)
          .where(
            and(
              eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
              eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId)
            )
          )
          .limit(1);
      },
      "Additional Rewards API: PUT lookup (no collection_name)",
      { idempotent: true },
    );

  try {
    const rows = await selectWithCollectionName();
    return { reward: rows[0] ?? null, collectionNameUnavailable: false, error: null };
  } catch (error) {
    // Issue #1994: reward_pack_names 列のみ未デプロイなら新列だけ外して再試行し、
    // 旧単一列だけで現在値を解決する。collection_name 欠落より先に判定する。
    if (isMissingRewardPackNamesColumnError(error)) {
      try {
        const rows = await withDbRetry(
          async () => {
            const { db } = await getDb();
            return db
              .select({
                id: streamerAdditionalGachaRewardsTable.id,
                collection_name: streamerAdditionalGachaRewardsTable.collection_name,
              })
              .from(streamerAdditionalGachaRewardsTable)
              .where(
                and(
                  eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
                  eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId)
                )
              )
              .limit(1);
          },
          "Additional Rewards API: PUT lookup (no reward_pack_names)",
          { idempotent: true },
        );
        return { reward: rows[0] ?? null, collectionNameUnavailable: false, error: null };
      } catch (packNamesError) {
        if (!isMissingCollectionNameColumn(packNamesError as GenericDbError)) {
          return { reward: null, collectionNameUnavailable: false, error: packNamesError };
        }
        // collection_name も無い場合は従来のフォールバックへ続行する。
      }
    }
    if (isMissingCollectionNameColumn(error as GenericDbError)) {
      try {
        const rows = await selectWithoutCollectionName();
        const row = rows[0] ?? null;
        return {
          reward: row ? { ...row, collection_name: null } : null,
          collectionNameUnavailable: true,
          error: null,
        };
      } catch (fallbackError) {
        return { reward: null, collectionNameUnavailable: true, error: fallbackError };
      }
    }
    return { reward: null, collectionNameUnavailable: false, error };
  }
}

/**
 * PUT 用: 更新対象の確定枠の現在状態（draw_count / guaranteed_*）を読む。
 *
 * 既存の更新前 lookup（getAdditionalRewardForUpdatePg）に列を足さず別クエリにするのは、
 * その lookup が collection_name / reward_pack_names の列欠落フォールバックを多段に持つため、
 * 確定列を織り込むと組み合わせが爆発するから。PUT は設定画面の保存でしか呼ばれない低頻度
 * 経路なので、1往復の追加を許容する。
 *
 * - available: 確定列が存在するか。false の窓では確定の書き込みを行わず、確定ありの保存は 503、
 *   確定なし（count=0 のクリア）は書き込み不要として無視する。
 * - drawCount: 現在の連数（列欠落窓などで読めなければ null）。drawCount 未指定の PUT が確定枚数を
 *   検証するとき、および draw_count を変える PUT が保証の切り詰め要否を判断するときに使う。
 * 列欠落以外のエラーは握りつぶさず例外として投げる（呼び出し側が 500 にする）。
 */
async function getGuaranteeStateForUpdatePg(
  streamerId: string,
  rewardId: string,
): Promise<{
  available: boolean;
  drawCount: number | null;
  rarities: string[];
  count: number;
  // #2130: CAS 用の生値。正規化前の列値をそのまま返す（null = SQL NULL、
  // undefined = 列を読めなかった = CAS しない）。
  raritiesRaw: unknown;
  countRaw: unknown;
}> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            draw_count: streamerAdditionalGachaRewardsWithGuaranteeTable.draw_count,
            guaranteed_rarities: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_rarities,
            guaranteed_count: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_count,
          })
          .from(streamerAdditionalGachaRewardsWithGuaranteeTable)
          .where(
            and(
              eq(streamerAdditionalGachaRewardsWithGuaranteeTable.streamer_id, streamerId),
              eq(streamerAdditionalGachaRewardsWithGuaranteeTable.reward_id, rewardId),
            ),
          )
          .limit(1);
      },
      "Additional Rewards API: PUT guarantee lookup",
      { idempotent: true },
    );
    const row = rows[0];
    return {
      available: true,
      drawCount: row && Number.isInteger(Number(row.draw_count)) ? Number(row.draw_count) : null,
      rarities: normalizeStoredGuaranteedRarities(row?.guaranteed_rarities),
      count: normalizeStoredGuaranteedCount(row?.guaranteed_count),
      raritiesRaw: row?.guaranteed_rarities,
      countRaw: row?.guaranteed_count,
    };
  } catch (error) {
    if (!isPgMissingNamedColumnError(error, GUARANTEE_COLUMN_NAMES)) {
      throw error;
    }
  }
  // 確定列が未デプロイ: draw_count だけ読む。draw_count 列自体が無い窓（raid 列より古い）は
  // 後続の UPDATE が 503 にするため、ここでは drawCount: null で続行する。
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ draw_count: streamerAdditionalGachaRewardsTable.draw_count })
          .from(streamerAdditionalGachaRewardsTable)
          .where(
            and(
              eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
              eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId),
            ),
          )
          .limit(1);
      },
      "Additional Rewards API: PUT guarantee lookup (no guarantee columns)",
      { idempotent: true },
    );
    return {
      available: false,
      drawCount: rows[0] && Number.isInteger(Number(rows[0].draw_count)) ? Number(rows[0].draw_count) : null,
      rarities: [],
      count: 0,
      raritiesRaw: undefined,
      countRaw: undefined,
    };
  } catch (error) {
    if (isRaidOptionsSchemaErrorPg(error)) {
      return { available: false, drawCount: null, rarities: [], count: 0, raritiesRaw: undefined, countRaw: undefined };
    }
    throw error;
  }
}

type UpdateAdditionalRewardOutcome =
  // collectionNameStripped: 列未デプロイ窓で要求したパック変更の一部または全部を
  // 書けなかった場合に true。呼び出し元へ伝え、応答に collectionNameSkippedDeployWindow
  // として反映する（黙って破棄しない）。
  //   - collection_name 列欠落: SET から collection_name を剥がした（パック変更が全て未反映）。
  //   - reward_pack_names 列欠落（Issue #1994）: 旧列（先頭要素）には書けたが、2要素以上の
  //     割り当ての2要素目以降が保存されなかった。0/1 要素は旧列だけで完全に表せるため立てない。
  // writtenFields: 実際に SET へ出した列（ログ用。剥がした列を含めず障害調査を誤誘導しない）。
  | { kind: "ok"; reward: unknown; collectionNameStripped?: boolean; writtenFields: string[] }
  | { kind: "not-found" }
  // lookup 後に collection_name / reward_pack_names が別リクエストで変わった場合の CAS 不一致。
  // 「削除済み」とは区別し、呼び出し元で 409 + 再取得へ誘導する。
  | { kind: "conflict" }
  // collection_name 列未デプロイ窓でパック変更のみの更新を送ると、ストリップ後に
  // 更新フィールドが空になる。空 SET は Drizzle が "No values to set" で throw する
  // ため、実行前に no-op へ分岐させる（500 にしない）。
  | { kind: "no-op"; collectionNameStripped?: boolean }
  // draw_count / is_raid_limited 列未デプロイ窓（POST と同じ 503 扱い）。
  | { kind: "raid-options-unavailable"; error: unknown }
  // 確定列が未デプロイ（lookup 後に列が消えた等の競合でのみ到達。503）。
  | { kind: "guarantee-unavailable"; error: unknown }
  | { kind: "error"; error: unknown };

/**
 * 成功時 RETURNING の列セット。
 * - full: 通常スキーマ（collection_name + reward_pack_names）。
 * - legacy: reward_pack_names 列未デプロイ窓（Issue #1994）。collection_name は残して
 *   collection_names を旧列から解決する。
 * - minimal: collection_name 列も無い窓（#393 由来の既存縮退）。
 */
type UpdateReturningMode = "full" | "legacy" | "minimal";

/** CAS（楽観排他）で WHERE に含める、lookup 時点の現在値。undefined の項目は比較しない。 */
interface UpdateCasExpectation {
  collectionName?: string | null;
  // Issue #1994: lookup で読めた生の reward_pack_names（列未デプロイ窓では undefined）。
  packNames?: unknown[];
  // #2130: lookup で読めた確定枠の生値（guaranteed_rarities / guaranteed_count）。
  // 確定フィールドを明示的に書く更新でのみ設定する。孤立レアリティ免除
  // （findUnknownGuaranteeRarity の currentRarities）は「lookup 時点の現在値と
  // 同じ」ことを根拠にするため、lookup〜UPDATE の間に別リクエストが確定枠を
  // 変えると、削除済みレアリティ名を古いタブが書き戻せてしまう。現在値を
  // WHERE に含めてその競合を0行更新として検出する（packNames と同じ CAS）。
  guaranteeRarities?: unknown;
  guaranteeCount?: unknown;
}

/**
 * 追加報酬の更新（collection_name / reward_pack_names / draw_count）を実行する pg 実装。
 *
 * POST の insertAdditionalRewardPg と同じく、列未デプロイ窓では当該列を剥がして
 * 再試行する（それ以外の失敗は握りつぶさない）。
 * 通常スキーマでは collection_name と reward_pack_names の現在値を CAS 条件へ含め、
 * 0行更新を concurrent conflict として検出する。列未デプロイ窓では参照できない列を
 * CAS から外し、collection_name まで無い窓では0行を not-found とする。
 */
async function updateAdditionalRewardPg(
  streamerId: string,
  rewardId: string,
  updatePayload: Record<string, unknown>,
  expected: UpdateCasExpectation | undefined,
  // 確定列が存在する DB か（呼び出し側の事前 lookup で判明済み）。true のとき通常の RETURNING に
  // 確定列を含める。false の窓では含めない（RETURNING で 42703 が再発するため）。
  withGuarantee: boolean,
): Promise<UpdateAdditionalRewardOutcome> {
  // 列未デプロイ窓では RETURNING にも欠落列を含めない。SET から外しても RETURNING 側で
  // 42703 が再発するため（レビュー指摘対応。Issue #1994 必須3: 枚数だけの PUT でも
  // RETURNING の reward_pack_names で 42703 になり500になっていた）。
  // 成功時の RETURNING は GET（listAdditionalRewardsPg の selectFull）と同じ
  // 明示列に揃え、API 全体で streamer_id の有無を統一する（streamer_id は返さない）。
  const returningColumns = (mode: UpdateReturningMode) =>
    mode === "full"
      ? withGuarantee
        ? ADDITIONAL_REWARD_GUARANTEE_RESPONSE_COLUMNS
        : ADDITIONAL_REWARD_RESPONSE_COLUMNS
      : mode === "legacy"
        ? ADDITIONAL_REWARD_LEGACY_RESPONSE_COLUMNS
        : ADDITIONAL_REWARD_COLUMNS_WITHOUT_COLLECTION_NAME;

  const runUpdate = (
    payload: Record<string, unknown>,
    mode: UpdateReturningMode,
    cas: UpdateCasExpectation | undefined,
  ) =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        const predicates = [
          eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
          eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId),
        ];
        // lookup → membership 判定 → UPDATE の間で割り当てが変わると、lookup 時点では
        // 「現在値と同じ」として許可した登録解除済みパックを stale なリクエストが後から
        // 書き戻せる。通常スキーマでは現在値を WHERE に含める compare-and-swap にし、
        // その競合を0行更新として検出する。列未デプロイ窓はその列自体を参照できないため外す。
        if (cas?.collectionName !== undefined) {
          predicates.push(
            cas.collectionName === null
              ? isNull(streamerAdditionalGachaRewardsTable.collection_name)
              : eq(streamerAdditionalGachaRewardsTable.collection_name, cas.collectionName),
          );
        }
        // Issue #1994: 旧列は先頭要素のミラーなので、[A,B] → [A,C] のように先頭が同じ
        // 競合は旧列の比較だけでは検出できない。配列列も JSONB の等値比較で CAS に含める
        // （JSONB の = は要素順まで含めた構造比較。保存側は常に正規化済み配列を書く）。
        if (cas?.packNames !== undefined) {
          predicates.push(eq(streamerAdditionalGachaRewardsWithPackNamesTable.reward_pack_names, cas.packNames as string[]));
        }
        // #2130: 確定枠の現在値も CAS に含める。lookup 時点の値から正規化・免除判定を
        // 行うため、間に別リクエストが確定枠を変えると古い値の書き戻しになり得る。
        // JSONB の等値比較は要素順まで含む構造比較（packNames と同じ）。
        // 列自体は更新対象テーブルの定義が変わっても同じ物理テーブルを指すため、
        // SET に確定列が無い更新（本来ここには来ない）でも SQL は成立する。
        if (cas?.guaranteeRarities !== undefined) {
          predicates.push(
            cas.guaranteeRarities === null
              ? isNull(streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_rarities)
              : eq(streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_rarities, cas.guaranteeRarities as string[]),
          );
        }
        if (cas?.guaranteeCount !== undefined) {
          predicates.push(
            cas.guaranteeCount === null
              ? isNull(streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_count)
              : eq(streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_count, Number(cas.guaranteeCount)),
          );
        }
        // Issue #1994（PR #1995 必須1）: Drizzle の .set() は定義に無いキーを SET から黙って
        // 捨てる。payload に reward_pack_names を含むときだけ拡張定義で UPDATE し、
        // 含まないとき（枚数だけの更新・列欠落で剥がした後の再試行）は本体定義を使う。
        // 確定列（guaranteed_*）を SET に含むときは確定列込みの定義を使う（上と同じ理由）。
        // 拡張定義は reward_pack_names も持つので、パックと確定を同時に書く更新も1文で済む。
        const query = "guaranteed_count" in payload
          ? db
              .update(streamerAdditionalGachaRewardsWithGuaranteeTable)
              .set(payload as typeof streamerAdditionalGachaRewardsWithGuaranteeTable.$inferInsert)
              .where(and(...predicates))
          : "reward_pack_names" in payload
          ? db
              .update(streamerAdditionalGachaRewardsWithPackNamesTable)
              .set(payload as typeof streamerAdditionalGachaRewardsWithPackNamesTable.$inferInsert)
              .where(and(...predicates))
          : db
              .update(streamerAdditionalGachaRewardsTable)
              .set(payload as typeof streamerAdditionalGachaRewardsTable.$inferInsert)
              .where(and(...predicates));
        return query.returning(returningColumns(mode));
      },
      "Additional Rewards API: PUT update",
      {
        // CAS付きで割り当てを「別の値」へ変える更新は、初回COMMIT成功後に応答だけ
        // 失われると再試行時の CAS が0行になり、成功済みなのに409へ誤分類し得る。
        // そのためこのケースだけ接続断リトライを禁止する。旧列だけでなく配列列の変更
        // （先頭が同じ [A,B] → [A,C]）も同じ理由で対象にする。
        // draw_countのみ・同値更新・列未デプロイ再試行は最終状態が同じで CAS 条件も
        // 維持されるため、従来どおり冪等リトライを許可する。
        // #2130: 確定枠を明示的に書く更新も同じ理由で対象にする。CAS 付きで確定枠を
        // 「別の値」へ変える更新は、初回COMMIT成功後に応答だけ失われると再試行時の
        // CAS が0行になり、成功済みなのに409へ誤分類し得る。
        idempotent: !(
          ("collection_name" in payload &&
            cas?.collectionName !== undefined &&
            payload.collection_name !== cas.collectionName) ||
          ("reward_pack_names" in payload &&
            cas?.packNames !== undefined &&
            JSON.stringify(payload.reward_pack_names) !== JSON.stringify(cas.packNames)) ||
          ("guaranteed_count" in payload &&
            cas?.guaranteeCount !== undefined &&
            payload.guaranteed_count !== cas.guaranteeCount) ||
          ("guaranteed_rarities" in payload &&
            cas?.guaranteeRarities !== undefined &&
            JSON.stringify(payload.guaranteed_rarities) !== JSON.stringify(cas.guaranteeRarities))
        ),
      },
    );

  // 空 SET を実行すると Drizzle が throw するため、実行前に空チェックで no-op へ分岐。
  // collectionNameStripped はストリップ後の再試行から引き継ぐ。
  // 初回は常に (false, "full") で呼び、再試行だけがストリップ由来の値を渡す
  // （引数はすべて必須とし、引数の組み合わせ解釈を固定する）。
  const tryUpdate = async (
    payload: Record<string, unknown>,
    collectionNameStripped: boolean,
    mode: UpdateReturningMode,
    cas: UpdateCasExpectation | undefined,
  ): Promise<UpdateAdditionalRewardOutcome> => {
    if (Object.keys(payload).length === 0) return { kind: "no-op", collectionNameStripped };
    const rows = await runUpdate(payload, mode, cas);
    if (rows.length === 0) {
      // CAS 条件が1つでもあれば0行は「行が無い」ではなく「現在値が変わった」
      // 可能性を優先して conflict にする（行の存在は呼び出し側の lookup で確認済み。
      // packNames 導入時と同じ分類。#2130 で guarantee CAS も同じ扱いにする）。
      const hasCas =
        cas !== undefined &&
        (cas.collectionName !== undefined ||
          cas.packNames !== undefined ||
          cas.guaranteeRarities !== undefined ||
          cas.guaranteeCount !== undefined);
      return hasCas ? { kind: "conflict" } : { kind: "not-found" };
    }
    return { kind: "ok", reward: rows[0] ?? null, collectionNameStripped, writtenFields: Object.keys(payload) };
  };

  // collection_name 列欠落の再試行: SET・RETURNING・CAS から collection_name を外す
  // （reward_pack_names は collection_name より後発の列なので、旧列が無い環境には無い）。
  const retryWithoutCollectionName = async (
    payload: Record<string, unknown>,
    previouslyStripped: boolean,
  ): Promise<UpdateAdditionalRewardOutcome> => {
    // 呼び出し元の updatePayload をミューテートせず、コピーから剥がして再試行する
    // （同じオブジェクトを delete すると、呼び出し元のログ・テストが壊れる）。
    // ストリップフラグは「SET に collection_name があり、実際に剥がした」場合
    // だけ立て、drawCount のみの更新で「パック変更は反映待ち」と誤表示しない。
    const stripped = { ...payload };
    const hadCollectionName = "collection_name" in stripped;
    delete stripped.collection_name;
    delete stripped.reward_pack_names;
    try {
      return await tryUpdate(stripped, previouslyStripped || hadCollectionName, "minimal", undefined);
    } catch (retryError) {
      if (isRaidOptionsSchemaErrorPg(retryError)) {
        return { kind: "raid-options-unavailable", error: retryError };
      }
      // ストリップ後の再試行が失敗した場合は、他分岐と同じ handleDatabaseError
      // （{ kind: "error" }）へ寄せて分類を揃える。
      return { kind: "error", error: retryError };
    }
  };

  try {
    return await tryUpdate(updatePayload, false, "full", expected);
  } catch (error) {
    // 確定列が未デプロイ（42703 かつ列名が確定列）。事前 lookup で列の存在を確認済みなので
    // 通常は到達しない（競合時のみ）。確定を黙って落とさず 503 にする。
    // 他の欠落列フォールバックより先に判定する（列名の誤検知防止）。
    if (isPgMissingNamedColumnError(error, GUARANTEE_COLUMN_NAMES)) {
      return { kind: "guarantee-unavailable", error };
    }
    // CHECK 違反のうち確定枠の整合制約（guarantee_consistent）だけを 409 にする。
    // アプリ層で検証済みの値でも、lookup と UPDATE の間に別リクエストが draw_count を
    // 変えると起こりうる競合なので、500 ではなく 409（再取得して再編集）にする。
    // 他の CHECK 制約違反は検証漏れのバグなので 409 にせず { kind: "error" }（500）へ。
    if (isGuaranteeConsistentViolation(error)) {
      return { kind: "conflict" };
    }
    // Issue #1994: reward_pack_names 列のみ未デプロイの窓。SET に配列列が無い枚数だけの
    // 更新でも、成功時 RETURNING の reward_pack_names で 42703 になる（必須3）ため、
    // 「SET にあるか」ではなく列欠落エラーそのもので分岐する。配列列を SET・RETURNING・
    // CAS から外し、旧単一列（先頭要素ミラー）と collection_name の CAS は維持して再試行する。
    // collection_name の部分一致検知より先に判定する（列名の誤検知防止）。
    if (isMissingRewardPackNamesColumnError(error)) {
      const stripped = { ...updatePayload };
      const strippedPackNames = stripped.reward_pack_names;
      delete stripped.reward_pack_names;
      const lostExtraPacks = Array.isArray(strippedPackNames) && strippedPackNames.length > 1;
      // #2130: 確定枠の CAS は reward_pack_names 列の欠落とは独立して維持する
      // （確定列が存在する環境で pack_names 列だけ欠ける窓でも、確定枠の
      // stale write 防止を外さない）。
      const legacyCas: UpdateCasExpectation | undefined =
        expected &&
        (expected.collectionName !== undefined ||
          expected.guaranteeRarities !== undefined ||
          expected.guaranteeCount !== undefined)
          ? {
              ...(expected.collectionName !== undefined ? { collectionName: expected.collectionName } : {}),
              ...(expected.guaranteeRarities !== undefined ? { guaranteeRarities: expected.guaranteeRarities } : {}),
              ...(expected.guaranteeCount !== undefined ? { guaranteeCount: expected.guaranteeCount } : {}),
            }
          : undefined;
      try {
        return await tryUpdate(stripped, lostExtraPacks, "legacy", legacyCas);
      } catch (retryError) {
        if (isMissingCollectionNameColumn(retryError as GenericDbError)) {
          return retryWithoutCollectionName(stripped, lostExtraPacks);
        }
        if (isRaidOptionsSchemaErrorPg(retryError)) {
          return { kind: "raid-options-unavailable", error: retryError };
        }
        return { kind: "error", error: retryError };
      }
    }
    // collection_name 列未デプロイ窓: 成功時の RETURNING に collection_name が
    // 含まれるため、SET が draw_count のみの更新でも 42703 になり得る。そのため
    // 「collection_name が SET にある」だけでなく、列欠落エラーそのもので
    // 再試行へ分岐する。
    if (isMissingCollectionNameColumn(error as GenericDbError)) {
      return retryWithoutCollectionName(updatePayload, false);
    }
    // draw_count / is_raid_limited 列未デプロイ窓は POST と同じ 503 扱い
    // （接続断・権限エラーは isRaidOptionsSchemaErrorPg が除外するため握りつぶさない）。
    if (isRaidOptionsSchemaErrorPg(error)) {
      return { kind: "raid-options-unavailable", error };
    }
    return { kind: "error", error };
  }
}

/**
 * PUT: 追加報酬の設定（紐付くカードパック・排出枚数）を更新する。
 * 追加報酬は作成/削除のみだったため、グループの変更は「削除して作り直し」を
 * 強いていた。UI の編集操作からこのエンドポイントを呼び、既存の EventSub
 * サブスクリプション（報酬 ID ベース）を維持したまま設定だけを更新する。
 */
export async function PUT(request: NextRequest) {
  // Content-Type validation - must be the first check
  // JSON body を要求する状態変更 API のため POST と同じく最初に検証する。
  const contentTypeValidation = validateContentType(request, "application/json");
  if (contentTypeValidation) {
    return contentTypeValidation;
  }

  // 状態変更 API のため CSRF 検証を最初に行う (#736。DELETE と同一方針)。
  const csrfValidation = await validateCSRFToken(request);
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.FORBIDDEN },
      { status: 403 }
    );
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
          "X-RateLimit-Limit": String(rateLimitResult.limit),
          "X-RateLimit-Remaining": String(rateLimitResult.remaining),
          "X-RateLimit-Reset": String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  try {
    const body = await request.json();
    // body が null / 配列 / 非オブジェクトの場合は destructuring で TypeError に
    // なり 500 になるため、400 で拒否する（POST と同じ既存パターンの PUT 側対応）。
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }
    const { rewardId, drawCount } = body as Record<string, unknown>;

    // Issue #1994: optional multi-pack binding for this additional reward.
    // undefined = 変更なし、null/[] = 全カードへ戻す、配列 = パック和集合へ紐付け。
    // 旧単一形 collectionName も受理する（併用は曖昧なので 400）。
    const collectionNamesResult = resolveCollectionNamesField(body, "collectionNames", "collectionName");
    if (!collectionNamesResult.ok) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // rewardId は後続の string 引数へ渡すため、ここで string へ narrowing する
    // （unknown のままでは typecheck が失敗する。レビュー指摘対応）。
    if (typeof rewardId !== "string" || rewardId.trim() === "") {
      return NextResponse.json({ error: ERROR_MESSAGES.MISSING_REWARD_ID }, { status: 400 });
    }

    // Issue #836: rewardId は Twitch の報酬 ID（UUID）形式を要求する（POST と同一）。
    if (!validateRewardId(rewardId).valid) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 });
    }

    // drawCount: true 等の非数値は Number() で 1 に化けるため、number 型を要求する
    // （POST と同じ既存挙動を見直した PUT 側の堅牢化）。
    if (drawCount !== undefined && typeof drawCount !== "number") {
      return NextResponse.json(
        { error: "drawCount must be an integer between 1 and 15" },
        { status: 400 }
      );
    }
    const normalizedDrawCount = drawCount;
    // Issue #641: upper bound raised from 10 to 15 (fixed limit, confirmed by owner).
    if (
      normalizedDrawCount !== undefined &&
      (!Number.isInteger(normalizedDrawCount) || normalizedDrawCount < 1 || normalizedDrawCount > 15)
    ) {
      return NextResponse.json(
        { error: "drawCount must be an integer between 1 and 15" },
        { status: 400 }
      );
    }

    // Get streamer info to verify ownership + registered pack catalog
    // ストリーマー情報を取得して所有権と登録済みパック名を確認
    const { streamer, cardPackNamesUnavailable } = await getStreamerForAdditionalRewardPost(
      session.twitchUserId
    );

    if (!streamer) {
      return NextResponse.json({ error: ERROR_MESSAGES.STREAMER_NOT_FOUND }, { status: 404 });
    }

    // 更新対象の現在値を読み、存在確認と「値が変わらない再送信」判定に使う。
    const currentResult = await getAdditionalRewardForUpdatePg(streamer.id, rewardId);
    if (currentResult.error) {
      return handleDatabaseError(currentResult.error, "Additional Rewards API: PUT lookup");
    }
    if (!currentResult.reward) {
      // 対象の追加報酬が存在しない（別タブ等で削除済み）。報酬不在を意味する
      // 専用文言を返す（STREAMER_NOT_FOUND は英語かつ実態と合わないため）。
      return NextResponse.json(
        { error: ERROR_MESSAGES.ADDITIONAL_REWARD_NOT_FOUND },
        { status: 404 }
      );
    }

    const registeredPackNames: string[] = Array.isArray(streamer.card_pack_names)
      ? streamer.card_pack_names
      : [];

    // Issue #1994: 現在の実効割り当て（配列列 + 旧列ミラーから解決）。
    const currentEffectiveNames = resolveEffectiveRewardPackNames(
      currentResult.reward.reward_pack_names,
      currentResult.reward.collection_name,
    );

    // Issue #393再設計: POST と同じ membership 検証。ただし PUT は既存紐付けの
    // 再送信（現在値と同一）も許可するため、現在の実効割り当て集合を
    // 「変更なし」の基準にする（孤立参照を壊さない）。
    // Issue #555: DEFAULT_PACK_SENTINEL は予約値のため membership 検証をスキップ
    // （findUnregisteredRewardPackName が内部で免除する）。
    if (
      collectionNamesResult.value !== undefined &&
      !cardPackNamesUnavailable &&
      findUnregisteredRewardPackName(
        collectionNamesResult.value,
        currentEffectiveNames,
        registeredPackNames
      ) !== null
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_REGISTERED }, { status: 400 });
    }

    const nextEffectiveNames = collectionNamesResult.value ?? currentEffectiveNames;
    const namesChanged =
      collectionNamesResult.value !== undefined &&
      (collectionNamesResult.value.length !== currentEffectiveNames.length ||
        collectionNamesResult.value.some((name, i) => name !== currentEffectiveNames[i]));

    // デプロイ窓で membership 検証ができない間は、新しいパック紐付けの書き込み
    // 自体を見送る（現在値の維持は続行。POST と同じ方針）。
    // 現在値と同じ割り当ての再送は「変更要求」ではないため対象外にし、
    // 「反映待ち」の誤表示を防ぐ。
    // センチネル（デフォルトパックのみ）と現在値維持の要素は登録不要のため、
    // 見送り対象は「新たに紐付く非センチネル要素がある」ときだけにする。
    const collectionNameSkippedDeployWindow =
      cardPackNamesUnavailable &&
      namesChanged &&
      nextEffectiveNames.some(
        (name) => name !== DEFAULT_PACK_SENTINEL && !currentEffectiveNames.includes(name),
      );

    // Issue #393: 紐付け先が変わる場合のみ、アクティブカードの存在を確認する
    // （空プールになる紐付けは拒否。POST と同じ #1 方針）。
    // Issue #1994: 複数割り当てでは「新たに紐付く各パック」へ同じ検査を行う。
    if (namesChanged && !collectionNameSkippedDeployWindow) {
      // Issue #1996 (任意9): 新たに紐付くパックの存在検査を直列 SELECT ではなく
      // 1本の GROUP BY クエリに集約する（settings ルートと同じ対応）。
      const newlyBoundPackNames = nextEffectiveNames.filter(
        (name) => !currentEffectiveNames.includes(name)
      );
      const existenceByPack = await checkCollectionsHaveActiveCards(streamer.id, newlyBoundPackNames);
      for (const name of newlyBoundPackNames) {
        if (existenceByPack.get(name) === "absent") {
          return NextResponse.json({ error: ERROR_MESSAGES.COLLECTION_NOT_FOUND }, { status: 400 });
        }
      }
    }

    // （位置の理由）確定枠の状態読み取りはパック検証・アクティブカード検査の後ろに置く。
    // 追加の SELECT が先頭側に入ると、同じ追加報酬の検証系クエリの並びがずれるため。
    // レアリティ確定枠: 現在状態を読み、確定フィールドの検証（連数との整合・対象の存在）と、
    // draw_count だけが変わる更新での保証の解除/切り詰めに使う。
    // 常に読む（確定にも連数にも触れない更新でも）。availability が分かっていないと、RETURNING に
    // 確定列を含められず、確定ありの報酬を更新した応答が guaranteed_count: 0 に化けるため。
    let guaranteeState: Awaited<ReturnType<typeof getGuaranteeStateForUpdatePg>>;
    try {
      guaranteeState = await getGuaranteeStateForUpdatePg(streamer.id, rewardId);
    } catch (error) {
      return handleDatabaseError(error, "Additional Rewards API: PUT guarantee lookup");
    }
    // 検証に使う連数 = リクエストの drawCount（変更後）、無ければ現在値。読めない窓は単発扱い
    // （確定は 0 しか通らず、確定ありの保存は下で 503）。
    const nextDrawCount = normalizedDrawCount ?? guaranteeState.drawCount ?? 1;
    const guaranteeResult = resolveGuaranteeFields(body as Record<string, unknown>, nextDrawCount);
    if (!guaranteeResult.ok) {
      return NextResponse.json({ error: guaranteeResult.reason }, { status: 400 });
    }
    const guarantee = guaranteeResult.value;
    if (guarantee && guarantee.count > 0) {
      if (!guaranteeState.available) {
        // 確定列が未デプロイの窓で、確定が有効な保存は黙って落とさず拒否する。
        return NextResponse.json({ error: GUARANTEE_SCHEMA_PENDING_MESSAGE }, { status: 503 });
      }
      // 現在値と同じ要素は免除する（削除済みカスタムレアリティが残っていても、連数等の
      // 他の編集で保存できなくならないように。パックの孤立参照と同じ方針）。
      if (
        findUnknownGuaranteeRarity(
          guarantee.rarities,
          Array.isArray(streamer.custom_rarities) ? streamer.custom_rarities : [],
          guaranteeState.rarities,
        ) !== null
      ) {
        return NextResponse.json({ error: "guaranteedRarities contains an unknown rarity" }, { status: 400 });
      }
    }

    // 更新するフィールドを構築。collection_name / reward_pack_names は値が
    // 指定された場合のみ含め、列未デプロイ窓でも更新自体を壊さない
    // （POST と同じ方針）。両列を同じ UPDATE で書き、旧列には先頭要素をミラーする。
    const updatePayload: Record<string, unknown> = {};
    if (collectionNamesResult.value !== undefined && !collectionNameSkippedDeployWindow) {
      updatePayload.reward_pack_names = collectionNamesResult.value;
      updatePayload.collection_name = toLegacyCollectionName(collectionNamesResult.value);
    }
    if (normalizedDrawCount !== undefined) {
      updatePayload.draw_count = normalizedDrawCount;
    }
    if (guaranteeState.available) {
      if (guarantee) {
        // 確定フィールドが明示された更新: 検証済みの値をそのまま書く（count=0 は [] へ正規化済み）。
        updatePayload.guaranteed_rarities = guarantee.rarities;
        updatePayload.guaranteed_count = guarantee.count;
      } else if (normalizedDrawCount !== undefined && normalizedDrawCount !== guaranteeState.drawCount) {
        // 確定フィールド無しで連数だけ変わる更新: 同じ UPDATE 内の SQL 式で保証を整合させる。
        //   - 単発化（<=1）: 保証を解除（count=0, rarities=[]）。CHECK は単発の確定を禁じる。
        //   - 連数が確定枚数を下回る: 枚数を新しい連数へ切り詰める（対象レアリティは維持）。
        // 事前 lookup の値から app 側で計算して書くと、lookup と UPDATE の間に保証が別リクエスト
        // で変わったとき CHECK 違反（23514）で 500 になる。DB が UPDATE 時点の行で評価する式にして
        // 競合を避ける（式は冪等なので接続断の再試行も安全）。更新後の値は RETURNING で応答へ返す。
        updatePayload.guaranteed_count = sql`CASE WHEN ${normalizedDrawCount}::int <= 1 THEN 0 ELSE LEAST(guaranteed_count, ${normalizedDrawCount}::int) END`;
        updatePayload.guaranteed_rarities = sql`CASE WHEN ${normalizedDrawCount}::int <= 1 THEN '[]'::jsonb ELSE guaranteed_rarities END`;
      }
    }

    if (Object.keys(updatePayload).length === 0) {
      // 変更なしのリクエスト。更新自体は無意味なので現状維持として返す。
      // reward は含めない（成功時は DB 行全体、ここは取得していない列もある
      // ため形が揃わない。クライアントは応答本文を使わず再取得する）。
      // card_pack_names 列未デプロイ窓でパック変更のみを送るとここへ来るため、
      // パック変更が破棄されたことをフラグで明示する（他の分岐と対称）。
      return NextResponse.json({
        success: true,
        unchanged: true,
        ...(collectionNameSkippedDeployWindow ? { collectionNameSkippedDeployWindow: true } : {}),
      });
    }

    // collection_name を実際に書く更新だけ CAS 対象にする。
    // drawCount-only や deploy-window で pack 書き込みを見送った更新は、
    // 同時に pack が変わっても直交する変更なので不要な409にしない。
    // Issue #1994: 配列列は lookup で読めた（= 列が存在する）ときだけ CAS に含める。
    const writesPackBinding = "collection_name" in updatePayload && !currentResult.collectionNameUnavailable;
    const currentPackNamesColumn = currentResult.reward.reward_pack_names;
    // #2130: 確定フィールドを明示的に書く更新（guarantee が確定値を持つ）は、
    // lookup 時点の確定枠の生値を CAS に含める。drawCount 変更に伴う SQL 式での
    // 保証調整（guarantee 未指定）は UPDATE 時点の行で評価されるため CAS 不要。
    // 生値が読めていない（undefined）ときは CAS から外す（= 比較不能なので
    // 保証なし更新と同じ扱い。available=true なら通常は必ず読めている）。
    const writesGuaranteeFields =
      guarantee !== undefined && guaranteeState.available &&
      (guaranteeState.raritiesRaw !== undefined || guaranteeState.countRaw !== undefined);
    const casExpectation: UpdateCasExpectation | undefined =
      (writesPackBinding || writesGuaranteeFields)
        ? {
            ...(writesPackBinding
              ? {
                  collectionName: currentResult.reward.collection_name,
                  ...(Array.isArray(currentPackNamesColumn) ? { packNames: currentPackNamesColumn } : {}),
                }
              : {}),
            ...(writesGuaranteeFields
              ? {
                  ...(guaranteeState.raritiesRaw !== undefined ? { guaranteeRarities: guaranteeState.raritiesRaw } : {}),
                  ...(guaranteeState.countRaw !== undefined ? { guaranteeCount: guaranteeState.countRaw } : {}),
                }
              : {}),
          }
        : undefined;
    const updateOutcome = await updateAdditionalRewardPg(
      streamer.id,
      rewardId,
      updatePayload,
      casExpectation,
      guaranteeState.available,
    );

    if (updateOutcome.kind === "guarantee-unavailable") {
      logger.warn("Additional reward guarantee schema is not ready; refusing to update", {
        rewardId,
        streamerId: streamer.id,
        error: (updateOutcome.error as { message?: string } | null | undefined)?.message,
      });
      return NextResponse.json({ error: GUARANTEE_SCHEMA_PENDING_MESSAGE }, { status: 503 });
    }

    if (updateOutcome.kind === "not-found") {
      // collection_name 列未デプロイ窓で CAS を使えない場合に、lookup 後の削除が
      // 起きると到達し得る。通常スキーマの concurrent mutation は下の conflict。
      return NextResponse.json(
        { error: ERROR_MESSAGES.ADDITIONAL_REWARD_NOT_FOUND },
        { status: 404 }
      );
    }

    if (updateOutcome.kind === "conflict") {
      return NextResponse.json(
        { error: ERROR_MESSAGES.ADDITIONAL_REWARD_CONCURRENT_UPDATE },
        { status: 409 }
      );
    }

    if (updateOutcome.kind === "no-op") {
      // collection_name 列未デプロイ窓でパック変更のみの更新が破棄された場合。
      // 成功扱いにしつつ、ストリップが起きたことを応答で明示する（黙って破棄しない）。
      // unchanged は「DB は変わっていない」ことを他の分岐と対称に伝える。
      return NextResponse.json({
        success: true,
        unchanged: true,
        ...(updateOutcome.collectionNameStripped || collectionNameSkippedDeployWindow
          ? { collectionNameSkippedDeployWindow: true }
          : {}),
      });
    }

    if (updateOutcome.kind === "raid-options-unavailable") {
      const errForLog = updateOutcome.error as { message?: string } | null | undefined;
      logger.warn("Additional reward raid options schema is not ready; refusing to update draws", {
        rewardId,
        streamerId: streamer.id,
        error: errForLog?.message,
      });
      return NextResponse.json(
        { error: PUT_RAID_OPTIONS_SCHEMA_PENDING_MESSAGE },
        { status: 503 }
      );
    }

    if (updateOutcome.kind === "error") {
      return handleDatabaseError(updateOutcome.error, "Additional Rewards API: PUT");
    }

    // 実際に SET へ出した列をログに出す（列欠落で剥がした collection_name /
    // reward_pack_names は書いていないため含めず、障害調査時の誤誘導を防ぐ）。
    logger.info(
      `Additional reward updated: streamerId=${streamer.id}, rewardId=${rewardId}, fields=${updateOutcome.writtenFields.join(",")}`
    );

    // Issue #1994: 応答の reward を GET と同じ形（collection_names に解決済み配列、生の
    // reward_pack_names は出さない）にする。RETURNING が minimal（collection_name 列も無い窓）
    // の行は collection_name: null を補ってから解決する。
    const updatedRow = updateOutcome.reward as
      | ({ collection_name?: string | null; reward_pack_names?: unknown } & Record<string, unknown>)
      | null;

    return NextResponse.json({
      success: true,
      reward: updatedRow ? mapAdditionalRewardRow({ collection_name: null, ...updatedRow }) : null,
      // card_pack_names 列欠落（既存）または collection_name 列欠落（ストリップ）の
      // どちらでも、パック変更が反映されなかったことを応答で明示する。
      ...((updateOutcome.collectionNameStripped || collectionNameSkippedDeployWindow)
        ? { collectionNameSkippedDeployWindow: true }
        : {}),
    });
  } catch (error) {
    return handleApiError(error, "Additional Rewards API: PUT");
  }
}

// ---------------------------------------------------------------------------
// DELETE: ownership lookup + delete (read+write mixed → PlanetScale の単一接続)
// ---------------------------------------------------------------------------

async function getOwnedStreamerIdForRewardsWritePg(twitchUserId: string): Promise<string | null> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({ id: streamersTable.id })
          .from(streamersTable)
          .where(eq(streamersTable.twitch_user_id, twitchUserId))
          .limit(1);
      },
      "Additional Rewards API: DELETE ownership lookup",
      { idempotent: true },
    );
    return rows[0]?.id ?? null;
  } catch {
    return null;
  }
}

interface DeleteAllAdditionalRewardsResult {
  error: unknown;
  deletedCount: number | null;
}

async function deleteAllAdditionalRewardsPg(streamerId: string): Promise<DeleteAllAdditionalRewardsResult> {
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .delete(streamerAdditionalGachaRewardsTable)
          .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId));
      },
      "Additional Rewards API: DELETE ALL",
      // フィルタ指定の DELETE は再実行しても最終状態が同じ（2回目は0行削除）ため冪等
      { idempotent: true },
    );
    // 公開APIの既存契約は deletedCount=null。削除対象のIDを返す必要はないため
    // RETURNING を付けず、不要な結果ペイロードとメモリ使用を避ける。
    return { error: null, deletedCount: null };
  } catch (error) {
    return { error, deletedCount: null };
  }
}

async function deleteAdditionalRewardByIdPg(streamerId: string, rewardId: string): Promise<{ error: unknown }> {
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .delete(streamerAdditionalGachaRewardsTable)
          .where(
            and(
              eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId),
              eq(streamerAdditionalGachaRewardsTable.reward_id, rewardId)
            )
          );
      },
      "Additional Rewards API: DELETE",
      { idempotent: true },
    );
    return { error: null };
  } catch (error) {
    return { error };
  }
}

/**
 * DELETE: 追加報酬を削除
 * Delete additional gacha reward(s)
 * - ?rewardId=xxx: Delete specific reward
 * - ?deleteAll=true: Delete all additional rewards for the streamer
 */
export async function DELETE(request: NextRequest) {
  // 状態変更 API のため CSRF 検証を最初に行う (#736)。POST には既に存在するが
  // DELETE ハンドラだけ検証漏れがあった。
  const csrfValidation = await validateCSRFToken(request);
  if (!csrfValidation.valid) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.FORBIDDEN },
      { status: 403 }
    );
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
          "X-RateLimit-Limit": String(rateLimitResult.limit),
          "X-RateLimit-Remaining": String(rateLimitResult.remaining),
          "X-RateLimit-Reset": String(rateLimitResult.reset),
        },
      }
    );
  }

  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
  }

  try {
    const url = new URL(request.url);
    const rewardId = url.searchParams.get("rewardId");
    const deleteAll = url.searchParams.get("deleteAll") === "true";

    // Get streamer info to verify ownership
    // ストリーマー情報を取得して所有権を確認
    const streamerId = await getOwnedStreamerIdForRewardsWritePg(session.twitchUserId);

    if (!streamerId) {
      return NextResponse.json({ error: ERROR_MESSAGES.STREAMER_NOT_FOUND }, { status: 404 });
    }

    if (deleteAll) {
      // Delete all additional rewards for this streamer
      // このストリーマーの全ての追加報酬を削除
      const { error, deletedCount } = await deleteAllAdditionalRewardsPg(streamerId);
      if (error) {
        return handleDatabaseError(error, "Additional Rewards API: DELETE ALL");
      }
      logger.info(
        `All additional rewards deleted: streamerId=${streamerId}, count=${deletedCount}`
      );
      return NextResponse.json({ success: true, deletedCount });
    } else if (rewardId) {
      // Delete specific reward
      // 特定の報酬を削除
      const { error } = await deleteAdditionalRewardByIdPg(streamerId, rewardId);
      if (error) {
        return handleDatabaseError(error, "Additional Rewards API: DELETE");
      }
      logger.info(
        `Additional reward deleted: streamerId=${streamerId}, rewardId=${rewardId}`
      );
      return NextResponse.json({ success: true });
    } else {
      return NextResponse.json(
        { error: "rewardId または deleteAll パラメータが必要です" },
        { status: 400 }
      );
    }
  } catch (error) {
    return handleApiError(error, "Additional Rewards API: DELETE");
  }
}
