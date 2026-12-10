import { type NextRequest, NextResponse } from "next/server";
import { getSession, canUseStreamerFeatures, type Session } from "@/lib/session";

import { handleDatabaseError } from "@/lib/error-handler";
import { checkRateLimit, rateLimits, getRateLimitIdentifier } from "@/lib/rate-limit";
import { ERROR_MESSAGES } from "@/lib/constants";
import { ADDITIONAL_SCOPES } from "@/lib/twitch/scopes";
import { getTwitchAccessToken, hasScope } from "@/lib/twitch/token-manager";
import { isReauthRequiredTokenError, handleTwitchTokenError } from "@/lib/twitch/token-error-handler";
import {
  deriveEventSubStatus,
  type EventSubSubscriptionForStatus,
} from "@/lib/twitch/eventsub-status";
import { logPerf, perfStart } from "@/lib/perf";
import { logger } from "@/lib/logger.server";
import { fetchTwitchApi } from "@/lib/twitch/app-token";
// チャネルポイント連携の読み取りは PlanetScale の単一接続を使う。
// getDb() は withDbRetry の queryFn 内で取得する。
import { asc, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";

import { withDbRetry } from "@/lib/db/retry";
import { isPgMissingColumnError, isPgMissingNamedColumnError } from "@/lib/db/errors";
import { isMissingCollectionNameColumn, isMissingRewardPackNamesColumnError } from "@/lib/collections/collection-existence";
import {
  streamers as streamersTable,
  streamerAdditionalGachaRewards as streamerAdditionalGachaRewardsTable,
  streamerAdditionalGachaRewardsWithGuarantee as streamerAdditionalGachaRewardsWithGuaranteeTable,
  streamerAdditionalGachaRewardsWithPackNames as streamerAdditionalGachaRewardsWithPackNamesTable,
} from "@/lib/db/schema";
import { resolveEffectiveRewardPackNames } from "@/lib/validation/collection-name";
import {
  normalizeStoredGuaranteedCount,
  normalizeStoredGuaranteedRarities,
} from "@/lib/validation/gacha-guarantee";
import {
  getChannelPointsAccessState,
  persistChannelPointsCapability,
  recordChannelPointsApiFailure,
} from "@/lib/twitch/channel-points-access";

const TWITCH_API_URL = "https://api.twitch.tv/helix";

interface TwitchReward {
  id: string;
  title: string;
  cost: number;
  is_enabled: boolean;
}





interface TwitchRewardsResult {
  rewards: TwitchReward[];
  requiresReauth?: boolean;
  // Twitch APIが一時的に失敗した（429/5xx/その他非2xx）ことを示す。
  // #788: この場合は保存済みcapability確定状態を破壊しない。
  temporarilyUnavailable?: boolean;
  // 401/403を受けた場合のみ設定。呼び出し元がDB確定状態を同期するために使う。
  capabilitySyncStatus?: 401 | 403;
}

async function getTwitchRewards(twitchUserId: string): Promise<TwitchRewardsResult> {
  const accessToken = await getTwitchAccessToken(twitchUserId);
  if (!accessToken) {
    return { rewards: [], requiresReauth: true };
  }

  const response = await fetch(
    `${TWITCH_API_URL}/channel_points/custom_rewards?broadcaster_id=${twitchUserId}`,
    {
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Client-Id": process.env.NEXT_PUBLIC_TWITCH_CLIENT_ID!,
      },
    }
  );

  if (response.status === 401) {
    return { rewards: [], requiresReauth: true, capabilitySyncStatus: 401 };
  }

  // #788: 403を「Affiliateではない」固定文言(旧affiliateRequired契約)ではなく、
  // Capability状態ベースの契約へ置き換える。呼び出し元がDBのcapabilityを
  // unavailableへ同期する。
  if (response.status === 403) {
    return { rewards: [], capabilitySyncStatus: 403 };
  }

  if (!response.ok) {
    // 429/5xx等の一時失敗。DB確定状態は破壊しない。
    return { rewards: [], temporarilyUnavailable: true };
  }

  const data = await response.json();
  return { rewards: data.data || [] };
}

async function getSubscriptionsByUserId(
  userId: string,
): Promise<EventSubSubscriptionForStatus[]> {
  const allData: EventSubSubscriptionForStatus[] = [];
  let cursor: string | undefined;

  do {
    const url = new URL(`${TWITCH_API_URL}/eventsub/subscriptions`);
    url.searchParams.set("user_id", userId);
    url.searchParams.set("first", "100");
    if (cursor) url.searchParams.set("after", cursor);

    const response = await fetchTwitchApi(url.toString());

    if (!response.ok) {
      throw new Error(`Failed to fetch EventSub subscriptions: status=${response.status}`);
    }

    const data = await response.json();
    allData.push(...(data.data || []));
    cursor = data.pagination?.cursor;
  } while (cursor);

  return allData;
}

/**
 * Issue #690: getAdditionalRewards の pg 直結実装。
 *
 * - フル select（id, reward_id, reward_name, draw_count, is_raid_limited,
 *   collection_name, created_at）を streamer_id で絞り込み created_at 昇順に取得する。
 *   collection_name（#393 で追加）を含めるのは、bootstrap 経由で表示する追加報酬
 *   一覧のパックバッジが「すべてのカード」に化ける不具合の修正のため
 *   （/api/streamer/additional-rewards の listAdditionalRewardsPg は既に含んでいた）。
 * - draw_count・is_raid_limited は migration 00041 で追加されたため、rolling
 *   deploy の短い窓だけ SQLSTATE 42703 を検知して縮退クエリへ切り替える。
 *   任意の message 文字列ではなく SQLSTATE を根拠にし、接続障害や権限エラーを
 *   migration 遅延として握りつぶさない。
 * - 列欠落は collection_name → raid-options の順に1つずつ剥がして再試行する
 *   3段フォールバックチェイン（/api/streamer/additional-rewards の
 *   listAdditionalRewardsPg と同一構造。collection_name 欠落のとき最初に
 *   minimal へ落とすと draw_count/is_raid_limited まで失うため順序が重要）。
 * - フォールバック時は draw_count: 1 / is_raid_limited: false / collection_name:
 *   null を補完する（streamerAdditionalGachaRewards schema の DEFAULT 値と一致）。
 * - Issue #1994（PR #1995 必須2）: 複数パック割り当て（reward_pack_names）も読み、
 *   GET /api/streamer/additional-rewards と同じ collection_names（resolveEffectiveRewardPackNames
 *   で解決した実効割り当て）を返す。UI（ChannelPointSettings）は初回表示の追加報酬一覧を
 *   この応答から組むため、collection_names が無いと旧列（先頭要素）だけで [A,B] が [A] に
 *   見え、編集保存で B が消えていた。生の reward_pack_names は応答に含めない（GET と同じ）。
 *   reward_pack_names 列のみ未デプロイ（42703）の窓では従来の全列 SELECT へ縮退し、
 *   collection_names は旧列から解決する。route.ts は HTTP メソッド以外を export できない
 *   （Next.js の制約）ため、GET 側の listAdditionalRewardsPg とは同じ順序で複製している。
 * - withDbRetry 内で発生した例外はそのまま伝播させる（呼び出し元の
 *   GET ハンドラの try/catch が handleApiError で 500 を返す既存挙動を維持）。
 */
/**
 * 追加報酬の一覧（確定列込み）。最初に確定列（guaranteed_rarities / guaranteed_count）まで含む
 * 全列を1クエリで読み、通常運用では追加の往復を増やさない。列欠落（42703）だけ従来チェイン
 * （getAdditionalRewardsWithoutGuaranteePg）へ委ね、確定なし（[] / 0）を補う。
 * #2130: それ以外の失敗（接続断など）は再スローする。以前は全エラーで縮退していたため、
 * 確定列 SELECT が一時的な接続断で失敗した直後に従来チェインが成功すると、確定ありの
 * 報酬が guaranteed_count: 0 で返る表示上の誤りになっていた（streamer/
 * additional-rewards の GET と同じ修正）。従来チェインは自分で列欠落を判別し、
 * 列欠落以外のエラーは再スローするため、接続障害などを握りつぶして「確定なし」に
 * 見せることはない。
 */
async function getAdditionalRewardsPg(streamerId: string) {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsWithGuaranteeTable.id,
            reward_id: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_id,
            reward_name: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_name,
            draw_count: streamerAdditionalGachaRewardsWithGuaranteeTable.draw_count,
            is_raid_limited: streamerAdditionalGachaRewardsWithGuaranteeTable.is_raid_limited,
            collection_name: streamerAdditionalGachaRewardsWithGuaranteeTable.collection_name,
            reward_pack_names: streamerAdditionalGachaRewardsWithGuaranteeTable.reward_pack_names,
            guaranteed_rarities: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_rarities,
            guaranteed_count: streamerAdditionalGachaRewardsWithGuaranteeTable.guaranteed_count,
            created_at: streamerAdditionalGachaRewardsWithGuaranteeTable.created_at,
          })
          .from(streamerAdditionalGachaRewardsWithGuaranteeTable)
          .where(eq(streamerAdditionalGachaRewardsWithGuaranteeTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsWithGuaranteeTable.created_at));
      },
      "getAdditionalRewards:with-guarantee",
      { idempotent: true },
    );
    return rows.map((row) => {
      const { reward_pack_names, guaranteed_rarities, guaranteed_count, ...rest } = row;
      return {
        ...rest,
        collection_names: resolveEffectiveRewardPackNames(reward_pack_names, row.collection_name),
        guaranteed_rarities: normalizeStoredGuaranteedRarities(guaranteed_rarities),
        guaranteed_count: normalizeStoredGuaranteedCount(guaranteed_count),
      };
    });
  } catch (error) {
    // 列欠落（42703）だけを縮退対象にする。接続断など他の失敗は「確定なし」の
    // 一覧を返して誤表示するより、エラーとして返す方が正しい（#2130）。
    if (!isPgMissingColumnError(error)) {
      throw error;
    }
    const rows = await getAdditionalRewardsWithoutGuaranteePg(streamerId);
    return rows.map((row) => ({ ...row, guaranteed_rarities: [] as string[], guaranteed_count: 0 }));
  }
}

async function getAdditionalRewardsWithoutGuaranteePg(streamerId: string) {
  // 0段目（Issue #1994）: reward_pack_names まで含む全列。通常はここで成功する。
  const selectWithPackNames = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsWithPackNamesTable.id,
            reward_id: streamerAdditionalGachaRewardsWithPackNamesTable.reward_id,
            reward_name: streamerAdditionalGachaRewardsWithPackNamesTable.reward_name,
            draw_count: streamerAdditionalGachaRewardsWithPackNamesTable.draw_count,
            is_raid_limited: streamerAdditionalGachaRewardsWithPackNamesTable.is_raid_limited,
            collection_name: streamerAdditionalGachaRewardsWithPackNamesTable.collection_name,
            reward_pack_names: streamerAdditionalGachaRewardsWithPackNamesTable.reward_pack_names,
            created_at: streamerAdditionalGachaRewardsWithPackNamesTable.created_at,
          })
          .from(streamerAdditionalGachaRewardsWithPackNamesTable)
          .where(eq(streamerAdditionalGachaRewardsWithPackNamesTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsWithPackNamesTable.created_at));
      },
      "getAdditionalRewards:with-pack-names",
      { idempotent: true },
    );

  // 1段目: reward_pack_names 未デプロイ窓向けの全列（collection_name を含む）。
  const selectFull = () =>
    withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsTable.id,
            reward_id: streamerAdditionalGachaRewardsTable.reward_id,
            reward_name: streamerAdditionalGachaRewardsTable.reward_name,
            draw_count: streamerAdditionalGachaRewardsTable.draw_count,
            is_raid_limited: streamerAdditionalGachaRewardsTable.is_raid_limited,
            collection_name: streamerAdditionalGachaRewardsTable.collection_name,
            created_at: streamerAdditionalGachaRewardsTable.created_at,
          })
          .from(streamerAdditionalGachaRewardsTable)
          .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsTable.created_at));
      },
      "getAdditionalRewards",
      // 読み取り専用クエリのため冪等（idempotent: true でリトライを opt-in）
      { idempotent: true },
    );

  // 2段目: collection_name 未デプロイ窓向け（draw_count / is_raid_limited は残す）。
  const selectWithoutCollectionName = () =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: streamerAdditionalGachaRewardsTable.id,
            reward_id: streamerAdditionalGachaRewardsTable.reward_id,
            reward_name: streamerAdditionalGachaRewardsTable.reward_name,
            draw_count: streamerAdditionalGachaRewardsTable.draw_count,
            is_raid_limited: streamerAdditionalGachaRewardsTable.is_raid_limited,
            created_at: streamerAdditionalGachaRewardsTable.created_at,
          })
          .from(streamerAdditionalGachaRewardsTable)
          .where(eq(streamerAdditionalGachaRewardsTable.streamer_id, streamerId))
          .orderBy(asc(streamerAdditionalGachaRewardsTable.created_at));
      },
      "getAdditionalRewards:no-collection-name",
      { idempotent: true },
    );

  // 3段目: draw_count / is_raid_limited 未デプロイ窓向けの最小列セット。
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
      "getAdditionalRewards:minimal",
      { idempotent: true },
    );

  // collection_names は全分岐で付ける（旧列しか無い分岐は旧列から、旧列も無い分岐は []）。
  const withCollectionNames = <T extends { collection_name: string | null; reward_pack_names?: unknown }>(
    row: T,
  ) => {
    const { reward_pack_names, ...rest } = row;
    return {
      ...rest,
      collection_names: resolveEffectiveRewardPackNames(reward_pack_names, row.collection_name),
    };
  };

  // 1〜3段目: reward_pack_names 列が無い窓の従来チェイン（旧列 collection_name までの縮退）。
  // priorError は0段目の失敗。reward_pack_names 欠落なら旧来の全列で再試行する。
  // collection_name / raid 列の欠落なら selectFull も同じ列で失敗するだけなので
  // 再実行せず、そのエラーから従来どおり縮退を続ける（デプロイ窓で無駄な往復を増やさない）。
  const selectWithoutPackNames = async (priorError: unknown) => {
    try {
      if (!isMissingRewardPackNamesColumnError(priorError)) {
        throw priorError;
      }
      return await selectFull();
    } catch (error) {
      // collection_name 欠落（42703 かつ列名一致）だけを剥がす。それ以外の
      // 42703（raid 列）や接続障害は誤って縮退させない。
      if (isMissingCollectionNameColumn(error)) {
        try {
          const rows = await selectWithoutCollectionName();
          return rows.map((row) => ({ ...row, collection_name: null }));
        } catch (error2) {
          if (isPgMissingNamedColumnError(error2, ["draw_count", "is_raid_limited"])) {
            const rows = await selectMinimal();
            return rows.map((row) => ({
              ...row,
              draw_count: 1,
              is_raid_limited: false,
              collection_name: null,
            }));
          }
          throw error2;
        }
      }
      if (isPgMissingNamedColumnError(error, ["draw_count", "is_raid_limited"])) {
        const rows = await selectMinimal();
        return rows.map((row) => ({
          ...row,
          draw_count: 1,
          is_raid_limited: false,
          collection_name: null,
        }));
      }
      throw error;
    }
  };

  let packNamesError: unknown;
  try {
    const rows = await selectWithPackNames();
    return rows.map(withCollectionNames);
  } catch (error) {
    packNamesError = error;
    // 列欠落（42703 かつ列名一致）だけを従来チェインへ縮退させる。それ以外（接続障害
    // など）は握りつぶさず伝播させる。reward_pack_names だけでなく旧来の列名も見るのは、
    // PostgreSQL が SELECT 列のうち最初に見つけた欠落列だけを報告するため。
    // collection_name / draw_count が無い古いスキーマでは reward_pack_names も無いが、
    // エラーには先に並ぶ旧列の名前が出る。従来チェインはそれぞれを自分で判別する。
    if (
      !isPgMissingNamedColumnError(packNamesError, [
        "reward_pack_names",
        "collection_name",
        "draw_count",
        "is_raid_limited",
      ])
    ) {
      throw packNamesError;
    }
  }

  return (await selectWithoutPackNames(packNamesError)).map(withCollectionNames);
}

async function getAdditionalRewards(streamerId: string) {
  // 追加報酬は PlanetScale の単一接続から取得する。
  return getAdditionalRewardsPg(streamerId);
}

/**
 * Issue #690: getOwnedStreamer の pg 直結実装。
 *
 * - streamers.twitch_user_id は UNIQUE 制約（migration
 *   00001）を持つため「0 行または 1 行」しか返り得ない。Drizzle 側は
 *   `.limit(1)` + `rows[0] ?? null` で取得する
 *   （src/lib/twitch/token-manager.ts の getBotAccountForChatPg と同じ
 *   パターン）。
 * - raid_gacha_draw_count は migration 00043 で追加されたため、42703 の
 *   デプロイ窓だけ縮退し、raid_gacha_draw_count: 0 を補完する。
 * - postgres.js の例外は `{ streamer: null, error }` に写像する。
 *   呼び出し元（GET ハンドラ）は `if (streamerError) return
 *   handleDatabaseError(...)` という既存の分岐をそのまま使い続けられる
 *   （呼び出し側コードは 1 文字も変更していない）。
 */
async function getOwnedStreamerPg(twitchUserId: string): Promise<{
  streamer: { id: string; channel_point_reward_id: string | null; raid_gacha_draw_count: number } | null;
  error: unknown;
}> {
  try {
    const rows = await withDbRetry(
      async () => {
        // 規約: getDb() は queryFn の中で呼ぶ（src/lib/db/retry.ts 参照）
        const { db } = await getDb();
        return db
          .select({
            id: streamersTable.id,
            channel_point_reward_id: streamersTable.channel_point_reward_id,
            raid_gacha_draw_count: streamersTable.raid_gacha_draw_count,
          })
          .from(streamersTable)
          .where(eq(streamersTable.twitch_user_id, twitchUserId))
          .limit(1);
      },
      "getOwnedStreamer",
      { idempotent: true },
    );
    return { streamer: rows[0] ?? null, error: null };
  } catch (error) {
    if (!isPgMissingColumnError(error)) {
      // 既存パターン（announcements 等）に倣い、pg 経路の例外を { streamer, error }
      // 形状に写像する。呼び出し元は error があれば handleDatabaseError で
      // 500 を返す既存分岐をそのまま使う。
      return { streamer: null, error };
    }
    try {
      // デプロイ窓フォールバック（42703 undefined_column）: raid_gacha_draw_count
      // を含めない縮退クエリへ切り替え、PostgREST 版と同じデフォルト値
      // （raid_gacha_draw_count: 0）を補って返す。
      const rows = await withDbRetry(
        async () => {
          const { db } = await getDb();
          return db
            .select({
              id: streamersTable.id,
              channel_point_reward_id: streamersTable.channel_point_reward_id,
            })
            .from(streamersTable)
            .where(eq(streamersTable.twitch_user_id, twitchUserId))
            .limit(1);
        },
        "getOwnedStreamer:raid-state-fallback",
        { idempotent: true },
      );
      const row = rows[0];
      return {
        streamer: row ? { ...row, raid_gacha_draw_count: 0 } : null,
        error: null,
      };
    } catch (fallbackError) {
      return { streamer: null, error: fallbackError };
    }
  }
}

async function getOwnedStreamer(twitchUserId: string) {
  // 所有者確認は PlanetScale の単一接続から取得する。
  return getOwnedStreamerPg(twitchUserId);
}

export async function GET(request: NextRequest) {
  const startedAt = perfStart();
  const diagnostics = request.nextUrl.searchParams.get("diagnostics") === "1";
  // Issue #1018: catch内で「ログイン済み配信者の恒久トークン失効か」を判定する
  // ためにtry外までsessionを保持する。getSession()自体の失敗は従来どおり
  // catchへ伝播し500になる。
  let session: Session | null = null;

  try {
    session = await getSession();
    const identifier = await getRateLimitIdentifier(request, session?.twitchUserId);
    const rateLimitResult = await checkRateLimit(rateLimits.twitchRewardsGet, identifier);

    if (!rateLimitResult.success) {
      return NextResponse.json(
        { error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED },
        { status: 429 },
      );
    }

    if (!session || !canUseStreamerFeatures(session)) {
      return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 });
    }

    const hasRequiredScope = await hasScope(
      session.twitchUserId,
      ADDITIONAL_SCOPES.CHANNEL_READ_REDEMPTIONS,
    );

    if (!hasRequiredScope) {
      const accessState = await getChannelPointsAccessState(session.twitchUserId);
      return NextResponse.json({
        hasRequiredScope: false,
        rewards: [],
        requiresReauth: true,
        capability: accessState?.capability ?? "unknown",
        capabilityCheckedAt: accessState?.checkedAt ?? null,
      });
    }

    const { rewards, requiresReauth, temporarilyUnavailable, capabilitySyncStatus } =
      await getTwitchRewards(session.twitchUserId);

    if (capabilitySyncStatus) {
      await recordChannelPointsApiFailure(session.twitchUserId, capabilitySyncStatus);
    }
    let accessState = await getChannelPointsAccessState(session.twitchUserId);

    // #788 子E #793 Fableレビュー Major-2: Twitch APIが実際に200で成功したにもかかわらず、
    // 保存済みcapabilityが古いunavailable/reauth_required/unknownのままだと、報酬一覧は
    // 正常に返るのにUIが「利用不可」エラーを表示し続けてしまう（オンボーディング完了後の
    // 自己回復手段が手動再判定しかない状態）。実際の200成功を根拠にavailableへ回復させる。
    // 既にavailableなら無駄な書き込みをしない。
    if (!capabilitySyncStatus && !requiresReauth && !temporarilyUnavailable && accessState?.capability !== "available") {
      // Fableレビュー Major-B: この自己回復はあくまで補助的な同期であり、
      // 失敗（デプロイ窓・maintenance中の書き込み不可等）してもTwitchから実際に
      // 取得できた報酬一覧を返すレスポンス自体を巻き込んではならない
      // （401/403同期のrecordChannelPointsApiFailureと同じ「握りつぶす」方針に揃える）。
      try {
        await persistChannelPointsCapability(session.twitchUserId, {
          capability: "available",
          reason: "ok",
          httpStatus: 200,
          definitive: true,
        });
        accessState = await getChannelPointsAccessState(session.twitchUserId);
      } catch (error) {
        logger.warn("Channel Point Bootstrap API: failed to self-heal capability to available (ignored)", {
          twitchUserId: session.twitchUserId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const responsePayload: Record<string, unknown> = {
      hasRequiredScope: true,
      rewards,
      requiresReauth,
      temporarilyUnavailable: temporarilyUnavailable === true,
      capability: accessState?.capability ?? "unknown",
      capabilityCheckedAt: accessState?.checkedAt ?? null,
    };

    if (diagnostics && !requiresReauth) {
      const { streamer, error: streamerError } = await getOwnedStreamer(session.twitchUserId);
      if (streamerError) return handleDatabaseError(streamerError, "Channel Point Bootstrap API");
      if (!streamer) return NextResponse.json({ error: ERROR_MESSAGES.STREAMER_NOT_FOUND }, { status: 404 });

      const subscriptions = await getSubscriptionsByUserId(session.twitchUserId);
      const expectedCallbackUrl = `${process.env.NEXT_PUBLIC_APP_URL}/api/twitch/eventsub`;
      const subscriptionsWithDebug = subscriptions.map((sub) => ({
        ...sub,
        debug: {
          expectedCallbackUrl,
          callbackMatch: sub.transport?.callback === expectedCallbackUrl,
        },
      }));
      const status = deriveEventSubStatus(
        subscriptionsWithDebug,
        streamer.channel_point_reward_id || "",
      );

      responsePayload.subscriptions = subscriptionsWithDebug;
      responsePayload.eventSubStatus = status.rewardStatus;
      responsePayload.raidEventSubStatus = status.raidStatus;
      responsePayload.additionalRewards = await getAdditionalRewards(streamer.id);
      responsePayload.raidGiftDrawCount = streamer.raid_gacha_draw_count ?? 0;
    }

    return NextResponse.json(responsePayload);
  } catch (error) {
    // Issue #1018 / #1088: トークン恒久失効(NO_TOKEN / REFRESH_FAILED の400・401)は
    // 汎用500ではなく401+requiresReauthを返し、クライアント(ChannelPointSettings)が
    // step-up再認証CTAを表示できるようにする。判定と記録は共通ヘルパ
    // (`@/lib/twitch/token-error-handler`)へ集約し、emotes / rewards GET・POST と
    // 同一のbody契約・同一の診断記録経路(recordApiError→errorsテーブル→
    // auto-generated bug report)を共有する。一過性5xx/network/DB起因のrefresh失敗は
    // 再認証で回復しないため500を維持する。capability確定状態はreauth_requiredへ同期する
    // (recordChannelPointsApiFailureは内部で失敗を吸収するため応答に影響しない)。
    if (session && isReauthRequiredTokenError(error)) {
      await recordChannelPointsApiFailure(session.twitchUserId, 401);
    }
    return handleTwitchTokenError(error, "Channel Point Bootstrap API");
  } finally {
    logPerf("api", "channel-point-bootstrap", startedAt, { diagnostics });
  }
}
