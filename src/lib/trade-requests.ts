import { alias } from "drizzle-orm/pg-core";
import {
  and,
  asc,
  desc,
  eq,
  inArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import {
  cards as cardsTable,
  streamers as streamersTable,
  streamerTradeDisplay,
  tradeRequestChoices as tradeRequestChoicesTable,
  tradeRequestProposals as tradeRequestProposalsTable,
  tradeRequests as tradeRequestsTable,
  tradeRequestWantedOptions as tradeRequestWantedOptionsTable,
  users as usersTable,
  userCards as userCardsTable,
} from "@/lib/db/schema";
import { collectedStreamerIdsSubquery } from "@/lib/collected-streamers";
import {
  acceptStateFromCounts,
  maskTradeCards,
  normalizeSnapshot,
  parseCopyCounts,
  qualifiedColumn,
  TRADE_PAGE_SIZE,
  tradeEnabledGate,
  viewerUserIdOf,
  waitForTradeRetry,
  withTradeWantableColumnFallback,
  type TradeCanAccept,
  type TradeCardSnapshot,
  type TradeStreamerSummary,
  type TradeUserSummary,
  type TradeWantedOption,
} from "@/lib/trade";
import { logger } from "@/lib/logger.server";
import { tradeUnownedVisibleSql } from "@/lib/unowned-card-visibility";
import {
  TRADE_REQUEST_MAX_ACTIVE_PROPOSALS,
  TRADE_REQUEST_MAX_CHOICE_QUANTITY,
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_OPEN,
  TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST,
  TRADE_REQUEST_MAX_WANTED,
} from "@/lib/trade-request-limits";
import { isCanonicalUuid } from "@/lib/uuid-validation";

// =============================================================================
// トレード募集（複数候補 choice / 提案募集 open）サービス
// 設計書: tasks/plans/trade-requests.md v4、DB: 20261222120000_trade_requests.sql
//
// 募集の一覧・詳細・作成・キャンセル、choice 応諾、open への提案
// （作成・取り下げ・採用）を扱う。すべての書き込みは DB RPC が所有権・拘束・
// ゲートを検証し、このモジュールは RPC 呼び出しと読み取り時のマスクを担う。
// =============================================================================

export {
  TRADE_REQUEST_MAX_ACTIVE_PROPOSALS,
  TRADE_REQUEST_MAX_CHOICE_QUANTITY,
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_OPEN,
  TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST,
};

export type TradeRequestMode = "choice" | "open";
export type TradeRequestStatus = "open" | "completed" | "cancelled";
export type TradeRequestProposalStatus =
  | "active"
  | "won"
  | "lost"
  | "withdrawn"
  | "cancelled";

export type TradeRequestServiceErrorCode =
  | "TRADE_REQUEST_NOT_FOUND"
  | "TRADE_REQUEST_NOT_OPEN"
  | "TRADE_REQUEST_UNAVAILABLE"
  | "TRADE_REQUEST_LIMIT"
  | "TRADE_REQUEST_ID_CONFLICT"
  | "TRADE_REQUEST_SELF_ACTION"
  | "TRADE_REQUEST_BUSY"
  | "TRADE_REQUEST_UNAUTHORIZED"
  | "PROPOSAL_NOT_FOUND"
  | "PROPOSAL_NOT_ACTIVE"
  | "PROPOSAL_ALREADY_EXISTS"
  | "PROPOSAL_INVALID"
  | "PROPOSAL_LIMIT"
  | "TRADE_DISABLED"
  | "TRADE_CARD_NOT_OWNED"
  | "TRADE_SAME_CARD"
  | "TRADE_WANTED_CARD_UNAVAILABLE"
  | "TRADE_WANTED_CARD_NOT_WANTABLE"
  | "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED"
  | "TRADE_OFFERED_CARD_INACTIVE"
  | "TRADE_NOT_ENOUGH_CARDS"
  | "INVALID_REQUEST";

export type TradeRequestChoiceDto = {
  position: number;
  cardId: string | null;
  /** Copies of this candidate offered if the acceptor chooses it (1..200). */
  quantity: number;
  card: TradeCardSnapshot;
};

export type TradeRequestDto = {
  id: string;
  requester: TradeUserSummary | null;
  wantedCardId: string | null;
  wantedStreamerId: string;
  wantedStreamer: TradeStreamerSummary | null;
  wantedCard: TradeCardSnapshot;
  mode: TradeRequestMode;
  offeredStreamerId: string | null;
  offeredStreamer: TradeStreamerSummary | null;
  choices: TradeRequestChoiceDto[];
  status: TradeRequestStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  acceptedBy: TradeUserSummary | null;
  isOwnRequest?: boolean;
  /** 閲覧者が A を1枚出せるか（所持と空きの状態。1枚基準）。 */
  canAccept?: TradeCanAccept;
  /** 閲覧者が A を何枚所持しているか（自分の募集には付かない）。 */
  wantedOwnedCount?: number;
  /**
   * 欲しいカードが2種類以上あるときだけ付く（choice のみ）。出品者以外には、その人が
   * いま渡せる条件を満たすカードだけを返す。wantedCard / canAccept / wantedOwnedCount は
   * この中の代表1種類の値になる。
   */
  wantedOptions?: TradeWantedOption[];
};

export type TradeRequestProposalDto = {
  id: string;
  requestId: string;
  proposer: TradeUserSummary | null;
  offeredCardId: string | null;
  offeredStreamerId: string;
  offeredCard: TradeCardSnapshot;
  wantedCardId: string | null;
  wantedStreamerId: string;
  wantedCard: TradeCardSnapshot;
  status: TradeRequestProposalStatus;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  isOwnProposal?: boolean;
  /** 募集主が提案の B を払えるか（active な提案のみ）。 */
  canAccept?: TradeCanAccept;
  /** 募集主が B を何枚所持しているか（募集主向けのみ）。 */
  wantedOwnedCount?: number;
};

/** 詳細画面と API が返す形（募集本体＋閲覧者に見せてよい提案一覧）。 */
export type TradeRequestDetailLike = {
  request: TradeRequestDto;
  proposals: TradeRequestProposalDto[];
};

/**
 * 成立時に返すマスク済みカード。応諾モーダルの成功表示と、提案採用の
 * 成功表示に使う。所持しているコピーを示す user_card id は返さない。
 */
export type TradeRequestCompletedDto = {
  tradeRequestId: string;
  receivedCard: TradeCardSnapshot;
  givenCard: TradeCardSnapshot;
  receivedQuantity: number;
  givenQuantity: number;
  idempotentReplay: boolean;
};

/** One candidate of a choice request, sent by the creation API. */
export type TradeRequestChoiceInput = {
  cardId: string;
  quantity: number;
};

type RpcFailure = { success: false; error: string };
type RpcSuccess = { success: true; [key: string]: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** RPC の業務エラー JSONB をサービスコードへ変換する。 */
function mapRpcError(error: string): TradeRequestServiceErrorCode {
  switch (error) {
    case "USER_NOT_FOUND":
      return "TRADE_REQUEST_UNAUTHORIZED";
    case "INVALID_REQUEST":
    case "INVALID_ARGUMENTS":
      return "INVALID_REQUEST";
    case "REQUEST_NOT_FOUND":
      return "TRADE_REQUEST_NOT_FOUND";
    case "REQUEST_NOT_OPEN":
      return "TRADE_REQUEST_NOT_OPEN";
    case "REQUEST_INVALID":
      return "TRADE_REQUEST_UNAVAILABLE";
    case "REQUEST_ID_CONFLICT":
      return "TRADE_REQUEST_ID_CONFLICT";
    case "REQUEST_LIMIT":
      return "TRADE_REQUEST_LIMIT";
    case "SELF_ACCEPT_FORBIDDEN":
    case "SELF_PROPOSAL_FORBIDDEN":
      return "TRADE_REQUEST_SELF_ACTION";
    case "PROPOSAL_NOT_FOUND":
      return "PROPOSAL_NOT_FOUND";
    case "PROPOSAL_NOT_ACTIVE":
      return "PROPOSAL_NOT_ACTIVE";
    case "PROPOSAL_ALREADY_EXISTS":
      return "PROPOSAL_ALREADY_EXISTS";
    case "PROPOSAL_INVALID":
      return "PROPOSAL_INVALID";
    case "PROPOSAL_LIMIT":
      return "PROPOSAL_LIMIT";
    case "TRADE_DISABLED":
      return "TRADE_DISABLED";
    case "CARD_NOT_OWNED":
      return "TRADE_CARD_NOT_OWNED";
    case "SAME_CARD":
      return "TRADE_SAME_CARD";
    case "WANTED_CARD_UNAVAILABLE":
      return "TRADE_WANTED_CARD_UNAVAILABLE";
    case "WANTED_CARD_NOT_WANTABLE":
      return "TRADE_WANTED_CARD_NOT_WANTABLE";
    case "WANTED_CARD_NOT_ALLOWED_FOR_OFFERED":
      return "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED";
    case "OFFERED_CARD_INACTIVE":
      return "TRADE_OFFERED_CARD_INACTIVE";
    case "NOT_ENOUGH_CARDS":
      return "TRADE_NOT_ENOUGH_CARDS";
    default:
      // Unknown business errors must not be silently treated as success.
      return "INVALID_REQUEST";
  }
}

/** SQL の uuid[] 引数へ安全に渡すための配列リテラル（要素は正規化済み UUID のみ）。 */
function uuidArrayLiteral(ids: readonly string[]): string {
  return `{${ids.join(",")}}`;
}

/** SQL の smallint[] 引数へ渡す配列リテラル（整数のみ）。 */
function smallintArrayLiteral(values: readonly number[]): string {
  return `{${values.join(",")}}`;
}

/**
 * トレード RPC を呼ぶ。40P01（デッドロック）は同じ requestId のまま1回だけ
 * 再試行し、それでも尽きたら TRADE_REQUEST_BUSY を返す（既存 accept と同じ方針）。
 */
async function callTradeRequestRpc<T extends RpcSuccess | RpcFailure>(
  context: string,
  query: (sqlClient: { db: unknown; sql: unknown }) => Promise<unknown>,
): Promise<{ kind: "ok"; result: T } | { kind: "error"; code: TradeRequestServiceErrorCode }> {
  const attempt = async (): Promise<T> => {
    const { db, sql: sqlClient } = await getDb();
    const raw = await query({ db, sql: sqlClient });
    if (!isRecord(raw) || typeof raw.success !== "boolean") {
      throw new Error(`${context}: RPC returned an invalid response`);
    }
    if (raw.success === false) {
      if (typeof raw.error !== "string") {
        throw new Error(`${context}: RPC failure without an error code`);
      }
      return raw as RpcFailure as T;
    }
    return raw as T;
  };
  try {
    let result: T;
    try {
      result = await attempt();
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code !== "40P01") throw error;
      await waitForTradeRetry(Math.floor(Math.random() * 51));
      result = await attempt();
    }
    if (result.success === false) {
      return { kind: "error", code: mapRpcError(result.error) };
    }
    return { kind: "ok", result };
  } catch (error) {
    if ((error as { code?: unknown })?.code === "40P01") {
      return { kind: "error", code: "TRADE_REQUEST_BUSY" };
    }
    throw error;
  }
}

// -----------------------------------------------------------------------------
// 読み取り SQL ヘルパー
// -----------------------------------------------------------------------------

const requesterMeta = alias(usersTable, "request_requester");
const acceptorMeta = alias(usersTable, "request_acceptor");
const wantedStreamerMeta = alias(streamersTable, "request_wanted_streamer");
const offeredStreamerMeta = alias(streamersTable, "request_offered_streamer");
const proposerMeta = alias(usersTable, "proposal_proposer");
const proposalWantedStreamerMeta = alias(streamersTable, "proposal_wanted_streamer");
const proposalOfferedStreamerMeta = alias(streamersTable, "proposal_offered_streamer");

/** 募集（choice / open）だけに絞る条件。オファーは trade-direct-offers.ts が扱う。 */
const notDirectOffer = inArray(tradeRequestsTable.mode, ["choice", "open"]);

function streamerSummaryFields<
  T extends
    | typeof wantedStreamerMeta
    | typeof offeredStreamerMeta
    | typeof proposalWantedStreamerMeta
    | typeof proposalOfferedStreamerMeta,
>(table: T) {
  return {
    id: table.id,
    twitchUsername: table.twitch_username,
    twitchDisplayName: table.twitch_display_name,
    twitchProfileImageUrl: table.twitch_profile_image_url,
  };
}

function userSummaryFields<T extends typeof requesterMeta | typeof acceptorMeta | typeof proposerMeta>(
  table: T,
) {
  return {
    id: table.id,
    twitchUsername: table.twitch_username,
    twitchDisplayName: table.twitch_display_name,
    twitchProfileImageUrl: table.twitch_profile_image_url,
  };
}

type JoinedStreamer = {
  id: string | null;
  twitchUsername: string | null;
  twitchDisplayName: string | null;
  twitchProfileImageUrl: string | null;
} | null;

type JoinedUser = {
  id: string | null;
  twitchUsername: string | null;
  twitchDisplayName: string | null;
  twitchProfileImageUrl: string | null;
} | null;

function toStreamerSummary(row: JoinedStreamer): TradeStreamerSummary | null {
  if (!row?.id) return null;
  return {
    id: row.id,
    twitchUsername: row.twitchUsername ?? "",
    twitchDisplayName: row.twitchDisplayName ?? "",
    twitchProfileImageUrl: row.twitchProfileImageUrl ?? null,
  };
}

function toUserSummary(row: JoinedUser): TradeUserSummary | null {
  if (!row?.id) return null;
  return {
    twitchUsername: row.twitchUsername ?? "",
    twitchDisplayName: row.twitchDisplayName ?? "",
    twitchProfileImageUrl: row.twitchProfileImageUrl ?? null,
  };
}

/**
 * カードが指定ユーザーから可視か（active かつ 所持 OR 配信者がトレードで未所持カードを見せている）。
 * 既存 cardVisibleTo() と同じ規則を行・画像のマスク前判定として SQL に埋め込む。
 * 相関先の別名は固定で、他の副問合せと衝突しないよう固有の名前を使う。
 */
function cardVisibleSql(
  cardIdExpr: SQL,
  viewerUserId: SQL | null,
  /** 所持していなくても見えるとみなす追加の条件（ログイン閲覧者だけに効く）。 */
  alsoVisible: SQL = sql`FALSE`,
): SQL {
  const unownedVisible = tradeUnownedVisibleSql(
    alias(streamerTradeDisplay, "req_visible_streamer"),
    "row",
  );
  if (!viewerUserId) {
    return sql<boolean>`EXISTS (
      SELECT 1
      FROM ${cardsTable} AS req_visible_card
      INNER JOIN ${streamersTable} AS req_visible_streamer
        ON req_visible_streamer.id = req_visible_card.streamer_id
      WHERE req_visible_card.id = ${cardIdExpr}
        AND req_visible_card.is_active = TRUE
        AND ${unownedVisible}
    )`;
  }
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM ${cardsTable} AS req_visible_card
    INNER JOIN ${streamersTable} AS req_visible_streamer
      ON req_visible_streamer.id = req_visible_card.streamer_id
    WHERE req_visible_card.id = ${cardIdExpr}
      AND req_visible_card.is_active = TRUE
      AND (
        ${unownedVisible}
        OR ${alsoVisible}
        OR EXISTS (
          SELECT 1
          FROM ${userCardsTable} AS req_visible_owned
          WHERE req_visible_owned.user_id = ${viewerUserId}
            AND req_visible_owned.card_id = req_visible_card.id
        )
      )
  )`;
}

/**
 * 一覧・詳細・応諾の公開条件（§4.3）。
 * status = 'open' はここに含めない（詳細は当事者に終了済みも見せるため、呼び出し側で扱う）。
 */
function requestPublicConditions(viewerUserId: SQL | null, withoutWantable: boolean): SQL[] {
  // 自分の募集・出品は、配信者があとから未所持カードを非公開にしても一覧から消さない
  // （通常出品の openOfferConditions と同じ例外。無効になったカードは対象外のまま）。
  const isOwn = viewerUserId
    ? sql`${qualifiedColumn(tradeRequestsTable.requester_user_id)} = ${viewerUserId}`
    : undefined;
  const choiceVisible = sql<boolean>`NOT EXISTS (
    SELECT 1
    FROM ${tradeRequestChoicesTable} AS req_choice_visible
    WHERE req_choice_visible.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
      AND (
        req_choice_visible.card_id IS NULL
        OR NOT ${cardVisibleSql(sql`req_choice_visible.card_id`, viewerUserId, isOwn)}
      )
  )`;
  return [
    ...wantedCardGates(withoutWantable, (cardId) => cardVisibleSql(cardId, viewerUserId, isOwn)),
    or(
      eq(tradeRequestsTable.mode, "open"),
      and(eq(tradeRequestsTable.mode, "choice"), choiceGate(), choiceVisible)!,
    )!,
  ];
}

/**
 * 募集1件が挙げている欲しいカードの一覧（position 順の副問い合わせ）。1種類目は
 * trade_requests の列、2種類目以降は trade_request_wanted_options にある。
 */
function wantedCardsSql(): SQL {
  return sql`(
    SELECT
      1::smallint AS position,
      ${qualifiedColumn(tradeRequestsTable.wanted_card_id)} AS card_id,
      ${qualifiedColumn(tradeRequestsTable.wanted_card_snapshot)} AS card_snapshot
    UNION ALL
    SELECT req_wanted_option.position, req_wanted_option.card_id, req_wanted_option.card_snapshot
    FROM ${tradeRequestWantedOptionsTable} AS req_wanted_option
    WHERE req_wanted_option.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
  )`;
}

/**
 * 欲しいカード1種類が、交換に使える状態か（有効・交換対象・候補側の配信者の制限）。
 * 制限は候補側の配信者ごとの設定なので、候補が無い open 募集（offered_streamer_id が
 * NULL）には当たらない。
 */
function wantedCardUsableSql(
  cardId: SQL,
  withoutWantable: boolean,
  visible?: (cardId: SQL) => SQL,
): SQL {
  return sql<boolean>`(
    EXISTS (
      SELECT 1
      FROM ${cardsTable} AS req_wanted_card
      WHERE req_wanted_card.id = ${cardId}
        AND req_wanted_card.is_active = TRUE
        ${withoutWantable ? sql`` : sql`AND req_wanted_card.trade_wantable = TRUE`}
    )
    AND (
      NOT EXISTS (
        SELECT 1
        FROM trade_wanted_allowlist_rules AS req_rule
        WHERE req_rule.streamer_id = ${qualifiedColumn(tradeRequestsTable.offered_streamer_id)}
      )
      OR EXISTS (
        SELECT 1
        FROM trade_wanted_allowlist_items AS req_item
        WHERE req_item.streamer_id = ${qualifiedColumn(tradeRequestsTable.offered_streamer_id)}
          AND req_item.wanted_card_id = ${cardId}
      )
    )
    ${visible ? sql`AND ${visible(cardId)}` : sql``}
  )`;
}

/**
 * 求めるカード側の条件。複数挙げているときは、どれか1種類でも使えれば応じられる
 * （渡す候補は1つでも欠けると全体が不成立になるが、欲しいカードは OR なので残りで続く）。
 */
function wantedCardGates(withoutWantable: boolean, visible?: (cardId: SQL) => SQL): SQL[] {
  return [
    tradeEnabledGate(tradeRequestsTable.wanted_streamer_id),
    sql<boolean>`EXISTS (
      SELECT 1
      FROM ${wantedCardsSql()} AS req_wanted
      WHERE ${wantedCardUsableSql(sql`req_wanted.card_id`, withoutWantable, visible)}
    )`,
  ];
}

/**
 * 指定したカードを、閲覧者が渡せる欲しいカードとして挙げている募集だけに絞る条件。
 * 公開条件と同じ可視性・有効性・wantable・allowlist を要求し、非表示の option や
 * 使えない option の所属をフィルタ一致から探れないようにする。
 */
export function wantsCard(
  cardId: string,
  viewerUserId: SQL | null,
  withoutWantable: boolean,
): SQL {
  const isOwn = viewerUserId
    ? sql`${qualifiedColumn(tradeRequestsTable.requester_user_id)} = ${viewerUserId}`
    : undefined;
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${wantedCardsSql()} AS req_wanted_filter
    WHERE req_wanted_filter.card_id = ${cardId}::uuid
      AND ${wantedCardUsableSql(
        sql`req_wanted_filter.card_id`,
        withoutWantable,
        (id) => cardVisibleSql(id, viewerUserId, isOwn),
      )}
  )`;
}

/** 候補側の、閲覧者に依存しない条件（候補の存在・トレード設定）。 */
function choiceGate(): SQL {
  return sql<boolean>`(
    EXISTS (
      SELECT 1
      FROM ${tradeRequestChoicesTable} AS req_choice_exists
      WHERE req_choice_exists.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
    )
    AND EXISTS (
      SELECT 1
      FROM ${streamersTable} AS req_offered_streamer
      WHERE req_offered_streamer.id = ${qualifiedColumn(tradeRequestsTable.offered_streamer_id)}
        AND req_offered_streamer.trade_enabled = TRUE
    )
    AND (
      ${qualifiedColumn(tradeRequestsTable.offered_streamer_id)}
        = ${qualifiedColumn(tradeRequestsTable.wanted_streamer_id)}
      OR (
        EXISTS (
          SELECT 1
          FROM ${streamersTable} AS req_cross_offered
          WHERE req_cross_offered.id = ${qualifiedColumn(tradeRequestsTable.offered_streamer_id)}
            AND req_cross_offered.cross_channel_trade_enabled = TRUE
        )
        AND EXISTS (
          SELECT 1
          FROM ${streamersTable} AS req_cross_wanted
          WHERE req_cross_wanted.id = ${qualifiedColumn(tradeRequestsTable.wanted_streamer_id)}
            AND req_cross_wanted.cross_channel_trade_enabled = TRUE
        )
      )
    )
  )`;
}

/**
 * 出品ボード・ハブのコレクション別一覧に並べる候補つき出品の条件。
 * 募集一覧と同じ公開条件を使い、一覧に出たものは必ず詳細でも応じられるようにする。
 */
export function openChoiceListingConditions(
  viewerUserId: SQL | null,
  withoutWantable: boolean,
): SQL[] {
  return [
    eq(tradeRequestsTable.status, "open"),
    eq(tradeRequestsTable.mode, "choice"),
    ...requestPublicConditions(viewerUserId, withoutWantable),
  ];
}

/**
 * マイトレードに並べる、自分の候補つき出品の条件。成立したものは成立時に
 * trade_offers へ履歴行が作られるので、二重に出ないよう除く。
 */
export function myChoiceListingConditions(
  viewerUserId: SQL,
  status?: TradeRequestStatus,
): SQL[] {
  return [
    eq(tradeRequestsTable.requester_user_id, viewerUserId),
    eq(tradeRequestsTable.mode, "choice"),
    inArray(tradeRequestsTable.status, status ? [status] : ["open", "cancelled"]),
  ];
}

/**
 * 閲覧者がそのカードのコピーを何枚所有し、そのうち何枚が拘束されていないか。
 * 既存の acceptStateFor と同じ規則（trade_copy_locked）。応諾可能判定と
 * 所持数表示の両方に使う。wantedQuantity は常に1（募集は1枚）。
 */
function copyCountsForCardSql(
  viewerUserId: SQL,
  cardIdExpr: SQL,
): SQL<unknown> {
  return sql<unknown>`(
    SELECT jsonb_build_object(
      'owned', count(*),
      'free', count(*) FILTER (
        WHERE NOT public.trade_copy_locked(req_owned_copy.id)
      )
    )
    FROM ${userCardsTable} AS req_owned_copy
    WHERE req_owned_copy.user_id = ${viewerUserId}
      AND req_owned_copy.card_id = ${cardIdExpr}
  )`;
}

/** 4状態を1枚基準で導く（owned=0 → not_owned / free=0 → all_listed / yes）。 */
function canAcceptFromCounts(counts: unknown): {
  canAccept: TradeCanAccept;
  ownedCount: number;
} | null {
  const parsed = parseCopyCounts(counts);
  if (!parsed) return null;
  return {
    canAccept: acceptStateFromCounts(parsed, 1),
    ownedCount: parsed.owned,
  };
}

// -----------------------------------------------------------------------------
// DTO 組み立て（マスク込み）
// -----------------------------------------------------------------------------

type TradeRequestRow = typeof tradeRequestsTable.$inferSelect;
type TradeRequestChoiceRow = typeof tradeRequestChoicesTable.$inferSelect;
type TradeRequestProposalRow = typeof tradeRequestProposalsTable.$inferSelect;

type RequestListRow = {
  request: TradeRequestRow;
  viewerUserId: string | null;
  requester: JoinedUser;
  acceptedBy: JoinedUser;
  wantedStreamer: JoinedStreamer;
  offeredStreamer: JoinedStreamer;
  acceptCounts?: unknown;
};

function requestListFields(viewerUserId: SQL | null) {
  return {
    request: {
      id: tradeRequestsTable.id,
      requester_user_id: tradeRequestsTable.requester_user_id,
      wanted_card_id: tradeRequestsTable.wanted_card_id,
      wanted_streamer_id: tradeRequestsTable.wanted_streamer_id,
      wanted_card_snapshot: tradeRequestsTable.wanted_card_snapshot,
      mode: tradeRequestsTable.mode,
      offered_streamer_id: tradeRequestsTable.offered_streamer_id,
      status: tradeRequestsTable.status,
      request_id: tradeRequestsTable.request_id,
      accepted_by_user_id: tradeRequestsTable.accepted_by_user_id,
      accepted_request_id: tradeRequestsTable.accepted_request_id,
      accepted_choice_position: tradeRequestsTable.accepted_choice_position,
      accepted_proposal_id: tradeRequestsTable.accepted_proposal_id,
      accepted_user_card_id: tradeRequestsTable.accepted_user_card_id,
      completed_at: tradeRequestsTable.completed_at,
      created_at: tradeRequestsTable.created_at,
      updated_at: tradeRequestsTable.updated_at,
    },
    viewerUserId: viewerUserId
      ? sql<string | null>`${viewerUserId}`
      : sql<string | null>`NULL::uuid`,
    requester: userSummaryFields(requesterMeta),
    acceptedBy: userSummaryFields(acceptorMeta),
    wantedStreamer: streamerSummaryFields(wantedStreamerMeta),
    offeredStreamer: streamerSummaryFields(offeredStreamerMeta),
  };
}

/** 募集 DTO の土台（choices 差し込み前）。マスクは後段で行う。 */
function toRequestDtoBase(
  row: RequestListRow,
  context: "list" | "create",
): TradeRequestDto {
  const request = row.request;
  const isOwnRequest = row.viewerUserId !== null && request.requester_user_id === row.viewerUserId;
  const dto: TradeRequestDto = {
    id: request.id,
    requester: toUserSummary(row.requester),
    wantedCardId: request.wanted_card_id,
    wantedStreamerId: request.wanted_streamer_id,
    wantedStreamer: toStreamerSummary(row.wantedStreamer),
    wantedCard: normalizeSnapshot(request.wanted_card_snapshot),
    mode: (request.mode === "choice" ? "choice" : "open") as TradeRequestMode,
    offeredStreamerId: request.offered_streamer_id,
    offeredStreamer: toStreamerSummary(row.offeredStreamer),
    choices: [],
    status: (request.status === "completed" || request.status === "cancelled"
      ? request.status
      : "open") as TradeRequestStatus,
    createdAt: request.created_at,
    updatedAt: request.updated_at,
    completedAt: request.completed_at,
    acceptedBy: toUserSummary(row.acceptedBy),
  };
  if (row.viewerUserId !== null) {
    dto.isOwnRequest = isOwnRequest;
  }
  // 自分以外のログイン閲覧者にだけ、A の所持数と応諾可否を付ける。
  if (context !== "create" && row.viewerUserId !== null && !isOwnRequest) {
    const counts = canAcceptFromCounts(row.acceptCounts);
    if (counts) {
      dto.canAccept = counts.canAccept;
      dto.wantedOwnedCount = counts.ownedCount;
    }
  }
  return dto;
}

/**
 * ページ分の募集 DTO をマスクする。choice カードも wanted カードも
 * 同じ maskTradeCards 一回で処理し、名前・画像・#N を閲覧者基準でそろえる。
 */
async function maskRequestDtos(
  items: RequestItem[],
  viewerUserId: string | null,
): Promise<TradeRequestDto[]> {
  if (items.length === 0) return [];
  const refs = items.flatMap(({ dto, choices }) => [
    { cardId: dto.wantedCardId, snapshot: dto.wantedCard },
    ...choices.map(({ row, dto: choice }) => ({
      cardId: choice.cardId ?? row.card_id,
      snapshot: choice.card,
    })),
    ...(dto.wantedOptions ?? []).map((option) => ({ cardId: option.cardId, snapshot: option.card })),
  ]);
  const masked = await maskTradeCards(refs, viewerUserId);
  let cursor = 0;
  return items.map(({ dto, choices }) => {
    const wantedCard = masked[cursor++]!;
    const maskedChoices = choices.map(({ dto: choice }) => {
      const card = masked[cursor++]!;
      return { ...choice, card };
    });
    const wantedOptions = dto.wantedOptions?.map((option) => ({
      ...option,
      card: masked[cursor++]!,
    }));
    return {
      ...dto,
      wantedCard,
      choices: maskedChoices,
      ...(wantedOptions ? { wantedOptions } : {}),
    };
  });
}

type WantedOptionRow = {
  request_id: string;
  card_id: string | null;
  card_snapshot: unknown;
  usable: boolean;
  counts: unknown;
};

/**
 * 欲しいカードを2種類以上挙げている募集について、全種類（1種類目を含む）を position 順に
 * 読む。1種類だけの募集は行を返さず、従来どおり trade_requests の列だけで表示する。
 * usable は、この閲覧者が渡すカードとして選べるか（一覧に出す条件と同じ式）。
 */
async function loadWantedOptions(
  requestIds: readonly string[],
  viewerUserId: SQL | null,
): Promise<Map<string, WantedOptionRow[]>> {
  const map = new Map<string, WantedOptionRow[]>();
  if (requestIds.length === 0) return map;
  const cardId = sql`req_wanted.card_id`;
  const rows = await withTradeWantableColumnFallback((withoutWantable) =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            request_id: tradeRequestsTable.id,
            card_id: sql<string | null>`${cardId}`,
            card_snapshot: sql<unknown>`req_wanted.card_snapshot`,
            usable: sql<boolean>`${wantedCardUsableSql(cardId, withoutWantable, (id) =>
              cardVisibleSql(
                id,
                viewerUserId,
                viewerUserId
                  ? sql`${qualifiedColumn(tradeRequestsTable.requester_user_id)} = ${viewerUserId}`
                  : sql`FALSE`,
              ))}`,
            counts: viewerUserId
              ? copyCountsForCardSql(viewerUserId, cardId)
              : sql<unknown>`NULL`,
          })
          .from(tradeRequestsTable)
          .innerJoin(sql`LATERAL ${wantedCardsSql()} AS req_wanted`, sql`TRUE`)
          .where(and(
            inArray(tradeRequestsTable.id, [...requestIds]),
            // 成立後の wanted_card_id は実際に渡されたカード。残りの選択肢は出さない。
            sql`${qualifiedColumn(tradeRequestsTable.status)} <> 'completed'`,
            sql`EXISTS (
              SELECT 1 FROM ${tradeRequestWantedOptionsTable} AS req_has_option
              WHERE req_has_option.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
            )`,
          ))
          .orderBy(tradeRequestsTable.id, sql`req_wanted.position`);
      },
      "trade-requests:wanted-options",
      { idempotent: true },
    ),
  );
  for (const row of rows) {
    const list = map.get(row.request_id);
    if (list) list.push(row);
    else map.set(row.request_id, [row]);
  }
  return map;
}

/**
 * 欲しいカードの全種類を DTO に載せる。出品者本人には全部（削除済みも）を見せ、それ以外の
 * 閲覧者には渡せる条件を満たすものだけを返す（公開されていないカードの存在も伝えない）。
 */
function applyWantedOptions(dto: TradeRequestDto, rows: WantedOptionRow[] | undefined): void {
  if (!rows) return;
  const own = dto.isOwnRequest === true;
  const options = rows
    .filter((row) => own || row.usable === true)
    .map((row): TradeWantedOption => {
      const counts = own ? null : canAcceptFromCounts(row.counts);
      return {
        cardId: row.card_id,
        card: normalizeSnapshot(row.card_snapshot),
        ...(counts ? { canAccept: counts.canAccept, ownedCount: counts.ownedCount } : {}),
      };
    });
  // 代表は、渡せるもの → 所持しているもの（出品中など）→ 先頭 の順で選ぶ。行のボタンや
  // 「応じられない理由」が、選択肢のうち最も良い状態を表すようにするため。
  const representative =
    options.find((option) => option.canAccept === "yes")
    ?? options.find((option) => option.canAccept === "all_listed")
    ?? options.find((option) => option.cardId !== null)
    ?? options[0];
  if (!representative) return;
  dto.wantedCardId = representative.cardId;
  dto.wantedCard = representative.card;
  if (representative.canAccept !== undefined) {
    dto.canAccept = representative.canAccept;
    dto.wantedOwnedCount = representative.ownedCount;
  } else {
    // 1種類目（trade_requests.wanted_card_id）の所持数から付いた値を、
    // 代表に選んだ別のカードの値として残さない。
    delete dto.canAccept;
    delete dto.wantedOwnedCount;
  }
  if (options.length > 1) dto.wantedOptions = options;
}

async function loadChoicesByRequestIds(
  requestIds: readonly string[],
): Promise<Map<string, TradeRequestChoiceRow[]>> {
  const map = new Map<string, TradeRequestChoiceRow[]>();
  if (requestIds.length === 0) return map;
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select()
        .from(tradeRequestChoicesTable)
        .where(inArray(tradeRequestChoicesTable.request_id, [...requestIds]))
        .orderBy(asc(tradeRequestChoicesTable.request_id), asc(tradeRequestChoicesTable.position));
    },
    "trade-requests:choices",
    { idempotent: true },
  );
  for (const row of rows) {
    const list = map.get(row.request_id);
    if (list) list.push(row);
    else map.set(row.request_id, [row]);
  }
  return map;
}

function choiceDtoFromRow(row: TradeRequestChoiceRow): TradeRequestChoiceDto {
  return {
    position: row.position,
    cardId: row.card_id,
    quantity: Number(row.quantity),
    card: normalizeSnapshot(row.card_snapshot),
  };
}

type RequestItem = {
  dto: TradeRequestDto;
  choices: Array<{ row: TradeRequestChoiceRow; dto: TradeRequestChoiceDto }>;
};

function toRequestItem(
  row: RequestListRow,
  choicesByRequest: Map<string, TradeRequestChoiceRow[]>,
  wantedByRequest: Map<string, WantedOptionRow[]>,
): RequestItem {
  const dto = toRequestDtoBase(row, "list");
  applyWantedOptions(dto, wantedByRequest.get(row.request.id));
  const choiceRows = choicesByRequest.get(row.request.id) ?? [];
  const choices = choiceRows.map((choiceRow) => ({
    row: choiceRow,
    dto: choiceDtoFromRow(choiceRow),
  }));
  dto.choices = choices.map(({ dto: choice }) => choice);
  return { dto, choices };
}

// -----------------------------------------------------------------------------
// 一覧
// -----------------------------------------------------------------------------

/**
 * 指定した id の候補つき出品を、出品一覧の行に必要な項目つきで返す。どの id を
 * 出してよいかは、id を選んだ側の SQL（openChoiceListingConditions /
 * myChoiceListingConditions）が既に判定している。
 *
 * tradeable はマイトレードの「応じられなくなった出品」の判定で、通常出品の
 * tradeableStateFor と同じく、閲覧者に依存する可視性は含めない。
 */
export async function loadChoiceListings(
  ids: readonly string[],
  twitchUserId?: string,
): Promise<Array<TradeRequestDto & { tradeable: boolean }>> {
  if (ids.length === 0) return [];
  const viewerUserId = twitchUserId ? viewerUserIdOf(twitchUserId) : null;
  const [rows, choicesByRequest, wantedByRequest] = await Promise.all([
    withTradeWantableColumnFallback((withoutWantable) =>
      withDbRetry(
        async () => {
          const { db } = await getDb();
          return db
            .select({
              ...requestListFields(viewerUserId),
              acceptCounts: viewerUserId
                ? copyCountsForCardSql(
                    viewerUserId,
                    qualifiedColumn(tradeRequestsTable.wanted_card_id),
                  )
                : sql<unknown>`NULL`,
              tradeable: sql<boolean>`(
                ${qualifiedColumn(tradeRequestsTable.status)} = 'open'
                AND ${and(...wantedCardGates(withoutWantable), choiceGate())!}
                AND NOT EXISTS (
                  SELECT 1
                  FROM ${tradeRequestChoicesTable} AS req_choice_active
                  LEFT JOIN ${cardsTable} AS req_choice_card
                    ON req_choice_card.id = req_choice_active.card_id
                  WHERE req_choice_active.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
                    AND req_choice_card.is_active IS NOT TRUE
                )
              )`,
            })
            .from(tradeRequestsTable)
            .leftJoin(requesterMeta, eq(requesterMeta.id, tradeRequestsTable.requester_user_id))
            .leftJoin(acceptorMeta, eq(acceptorMeta.id, tradeRequestsTable.accepted_by_user_id))
            .leftJoin(
              wantedStreamerMeta,
              eq(wantedStreamerMeta.id, tradeRequestsTable.wanted_streamer_id),
            )
            .leftJoin(
              offeredStreamerMeta,
              eq(offeredStreamerMeta.id, tradeRequestsTable.offered_streamer_id),
            )
            .where(inArray(tradeRequestsTable.id, [...ids]));
        },
        "trade-requests:choice-listings",
        { idempotent: true },
      ),
    ),
    loadChoicesByRequestIds(ids),
    loadWantedOptions(ids, viewerUserId),
  ]);
  const masked = await maskRequestDtos(
    rows.map((row) => toRequestItem(row, choicesByRequest, wantedByRequest)),
    rows[0]?.viewerUserId ?? null,
  );
  return masked.map((dto, index) => ({ ...dto, tradeable: rows[index]!.tradeable === true }));
}

/**
 * 公開中の募集一覧（閲覧者が所持するコレクションを求めるもの）。
 * 閲覧者依存の canAccept / wantedOwnedCount を含む。ログイン済みを前提とする
 * （API ルートが認証を要求する）。streamerId は求めるカード A の配信者。
 */
export async function listTradeRequests(input: {
  twitchUserId: string;
  streamerId?: string;
  /** 指定した種類だけに絞る。募集タブは提案募集（open）だけを出す。 */
  mode?: TradeRequestMode;
  page: number;
}): Promise<{
  requests: TradeRequestDto[];
  page: number;
  pageSize: number;
  hasMore: boolean;
}> {
  if (input.page < 1) {
    return { requests: [], page: input.page, pageSize: TRADE_PAGE_SIZE, hasMore: false };
  }
  const viewerUserId = viewerUserIdOf(input.twitchUserId);
  const offset = (input.page - 1) * TRADE_PAGE_SIZE;

  const rows: RequestListRow[] = await withTradeWantableColumnFallback((withoutWantable) =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        const conditions: SQL[] = [
          eq(tradeRequestsTable.status, "open"),
          ...requestPublicConditions(viewerUserId, withoutWantable),
          sql<boolean>`${tradeRequestsTable.wanted_streamer_id} IN ${collectedStreamerIdsSubquery(
            input.twitchUserId,
          )}`,
        ];
        if (input.streamerId) {
          conditions.push(eq(tradeRequestsTable.wanted_streamer_id, input.streamerId));
        }
        if (input.mode) conditions.push(eq(tradeRequestsTable.mode, input.mode));
        return db
          .select({
            ...requestListFields(viewerUserId),
            acceptCounts: viewerUserId
              ? copyCountsForCardSql(
                  viewerUserId,
                  qualifiedColumn(tradeRequestsTable.wanted_card_id),
                )
              : sql<unknown>`NULL`,
          })
          .from(tradeRequestsTable)
          .leftJoin(requesterMeta, eq(requesterMeta.id, tradeRequestsTable.requester_user_id))
          .leftJoin(acceptorMeta, eq(acceptorMeta.id, tradeRequestsTable.accepted_by_user_id))
          .leftJoin(
            wantedStreamerMeta,
            eq(wantedStreamerMeta.id, tradeRequestsTable.wanted_streamer_id),
          )
          .leftJoin(
            offeredStreamerMeta,
            eq(offeredStreamerMeta.id, tradeRequestsTable.offered_streamer_id),
          )
          .where(and(...conditions))
          .orderBy(desc(tradeRequestsTable.created_at), desc(tradeRequestsTable.id))
          .limit(TRADE_PAGE_SIZE + 1)
          .offset(offset);
      },
      "trade-requests:list",
      { idempotent: true },
    ),
  );

  const hasMore = rows.length > TRADE_PAGE_SIZE;
  const pageRows = hasMore ? rows.slice(0, TRADE_PAGE_SIZE) : rows;
  const viewerResolved = rows[0]?.viewerUserId ?? null;
  const pageIds = pageRows.map((row) => row.request.id);
  const [choicesByRequest, wantedByRequest] = await Promise.all([
    loadChoicesByRequestIds(pageIds),
    loadWantedOptions(pageIds, viewerUserId),
  ]);
  const items = pageRows.map((row) => toRequestItem(row, choicesByRequest, wantedByRequest));
  const masked = await maskRequestDtos(items, viewerResolved);
  return { requests: masked, page: input.page, pageSize: TRADE_PAGE_SIZE, hasMore };
}

/**
 * 閲覧者自身の募集（全 status・ゲートで絞らない）と、閲覧者が提案した
 * 提案一覧。キャンセル・提案取り下げの導線に使う。
 */
export async function listMyTradeRequests(
  twitchUserId: string,
  /** 指定した種類の募集だけに絞る。提案一覧には影響しない。 */
  mode?: TradeRequestMode,
): Promise<{
  requests: TradeRequestDto[];
  proposals: TradeRequestProposalDto[];
}> {
  const viewerUserId = viewerUserIdOf(twitchUserId);

  const requestRows: RequestListRow[] = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select({ ...requestListFields(viewerUserId) })
        .from(tradeRequestsTable)
        .leftJoin(requesterMeta, eq(requesterMeta.id, tradeRequestsTable.requester_user_id))
        .leftJoin(acceptorMeta, eq(acceptorMeta.id, tradeRequestsTable.accepted_by_user_id))
        .leftJoin(
          wantedStreamerMeta,
          eq(wantedStreamerMeta.id, tradeRequestsTable.wanted_streamer_id),
        )
        .leftJoin(
          offeredStreamerMeta,
          eq(offeredStreamerMeta.id, tradeRequestsTable.offered_streamer_id),
        )
        // オファー（mode='offer'）は同じ表に入るが、専用の画面で扱う。
        .where(and(
          eq(tradeRequestsTable.requester_user_id, viewerUserId),
          mode ? eq(tradeRequestsTable.mode, mode) : notDirectOffer,
        ))
        // 進行中（open）を必ず先頭に残す。終了済みが50件を超えても
        // キャンセルが必要な自分の募集が一覧から押し出されないようにする。
        .orderBy(
          sql`CASE WHEN ${tradeRequestsTable.status} = 'open' THEN 0 ELSE 1 END`,
          desc(tradeRequestsTable.created_at),
          desc(tradeRequestsTable.id),
        )
        .limit(50);
    },
    "trade-requests:mine-list",
    { idempotent: true },
  );

  // 募集が0件でも、自分の提案一覧のマスクには閲覧者 id が必要。
  const resolvedViewer =
    requestRows[0]?.viewerUserId ?? (await resolveTradeUserId(twitchUserId));
  const requestIds = requestRows.map((row) => row.request.id);
  const [choicesByRequest, wantedByRequest] = await Promise.all([
    loadChoicesByRequestIds(requestIds),
    loadWantedOptions(requestIds, viewerUserId),
  ]);
  const requestItems = requestRows.map((row) => toRequestItem(row, choicesByRequest, wantedByRequest));
  const requests = await maskRequestDtos(requestItems, resolvedViewer);

  const proposalData = await loadProposalRows({
    where: eq(tradeRequestProposalsTable.proposer_user_id, viewerUserId),
    copyCountsViewerUserId: null,
    requesterWantedFilter: false,
  });
  const proposals = await maskProposalDtos(proposalData, resolvedViewer);
  return { requests, proposals };
}

// -----------------------------------------------------------------------------
// 詳細
// -----------------------------------------------------------------------------

type ProposalListRow = {
  proposal: TradeRequestProposalRow;
  requesterUserId: string | null;
  requester: JoinedUser;
  proposer: JoinedUser;
  offeredStreamer: JoinedStreamer;
  wantedStreamer: JoinedStreamer;
  requestStatus: string;
  requestMode: string;
  proposalCounts?: unknown;
};

async function loadProposalRows(input: {
  where: SQL;
  /** 募集主視点で B の所持数/応諾可否を計算するユーザー（null なら計算しない）。 */
  copyCountsViewerUserId: SQL | null;
  /** 募集主向け一覧で、B が募集主に可視の提案だけに絞るか。 */
  requesterWantedFilter: boolean;
}): Promise<Array<{ row: ProposalListRow; wantedCardVisible: boolean }>> {
  const conditions: SQL[] = [input.where];
  if (input.requesterWantedFilter && input.copyCountsViewerUserId) {
    conditions.push(sql<boolean>`(
      ${qualifiedColumn(tradeRequestProposalsTable.wanted_card_id)} IS NOT NULL
      AND ${cardVisibleSql(
        qualifiedColumn(tradeRequestProposalsTable.wanted_card_id),
        input.copyCountsViewerUserId,
      )}
    )`);
  }
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select({
          proposal: tradeRequestProposalsTable,
          requesterUserId: tradeRequestsTable.requester_user_id,
          requester: userSummaryFields(requesterMeta),
          proposer: userSummaryFields(proposerMeta),
          offeredStreamer: streamerSummaryFields(proposalOfferedStreamerMeta),
          wantedStreamer: streamerSummaryFields(proposalWantedStreamerMeta),
          requestStatus: tradeRequestsTable.status,
          requestMode: tradeRequestsTable.mode,
          proposalCounts:
            input.copyCountsViewerUserId && input.requesterWantedFilter
              ? copyCountsForCardSql(
                  input.copyCountsViewerUserId,
                  qualifiedColumn(tradeRequestProposalsTable.wanted_card_id),
                )
              : sql<unknown>`NULL`,
        })
        .from(tradeRequestProposalsTable)
        .innerJoin(tradeRequestsTable, eq(tradeRequestsTable.id, tradeRequestProposalsTable.request_id))
        .leftJoin(requesterMeta, eq(requesterMeta.id, tradeRequestsTable.requester_user_id))
        .leftJoin(proposerMeta, eq(proposerMeta.id, tradeRequestProposalsTable.proposer_user_id))
        .leftJoin(
          proposalOfferedStreamerMeta,
          eq(proposalOfferedStreamerMeta.id, tradeRequestProposalsTable.offered_streamer_id),
        )
        .leftJoin(
          proposalWantedStreamerMeta,
          eq(proposalWantedStreamerMeta.id, tradeRequestProposalsTable.wanted_streamer_id),
        )
        .where(and(...conditions))
        // active を必ず先頭に残す（終了済みが50件を超えても提出中・採用待ちの
        // 提案が一覧から押し出されないようにする）。
        .orderBy(
          sql`CASE WHEN ${tradeRequestProposalsTable.status} = 'active' THEN 0 ELSE 1 END`,
          desc(tradeRequestProposalsTable.created_at),
          desc(tradeRequestProposalsTable.id),
        )
        .limit(50);
    },
    "trade-requests:proposals",
    { idempotent: true },
  );
  return rows.map((row) => ({ row, wantedCardVisible: true }));
}

function toProposalDtoBase(
  row: ProposalListRow,
  viewerUserId: string | null,
  context: "requester" | "owner" | "mine",
): TradeRequestProposalDto {
  const proposal = row.proposal;
  const isOwnProposal =
    viewerUserId !== null && proposal.proposer_user_id === viewerUserId;
  const dto: TradeRequestProposalDto = {
    id: proposal.id,
    requestId: proposal.request_id,
    proposer: toUserSummary(row.proposer),
    offeredCardId: proposal.offered_card_id,
    offeredStreamerId: proposal.offered_streamer_id,
    offeredCard: normalizeSnapshot(proposal.offered_card_snapshot),
    wantedCardId: proposal.wanted_card_id,
    wantedStreamerId: proposal.wanted_streamer_id,
    wantedCard: normalizeSnapshot(proposal.wanted_card_snapshot),
    status: proposal.status as TradeRequestProposalStatus,
    createdAt: proposal.created_at,
    updatedAt: proposal.updated_at,
    completedAt: proposal.completed_at,
  };
  if (viewerUserId !== null) {
    dto.isOwnProposal = isOwnProposal;
  }
  // 募集主の詳細画面で、未成立の提案だけ B の所持数・応諾可否を付ける。
  if (
    context === "requester"
    && row.requestStatus === "open"
    && proposal.status === "active"
  ) {
    const counts = canAcceptFromCounts(row.proposalCounts);
    if (counts) {
      dto.canAccept = counts.canAccept;
      dto.wantedOwnedCount = counts.ownedCount;
    }
  }
  return dto;
}

async function maskProposalDtos(
  rows: Array<{ row: ProposalListRow; wantedCardVisible: boolean }>,
  viewerUserId: string | null,
  context: "requester" | "owner" | "mine" = "requester",
): Promise<TradeRequestProposalDto[]> {
  const items = rows
    .map(({ row }) => ({ row, dto: toProposalDtoBase(row, viewerUserId, context) }));
  if (items.length === 0) return [];
  const refs = items.flatMap(({ dto }) => [
    { cardId: dto.offeredCardId, snapshot: dto.offeredCard },
    { cardId: dto.wantedCardId, snapshot: dto.wantedCard },
  ]);
  const masked = await maskTradeCards(refs, viewerUserId);
  return items.map(({ dto }, index) => ({
    ...dto,
    offeredCard: masked[index * 2]!,
    wantedCard: masked[index * 2 + 1]!,
  }));
}

/**
 * 募集詳細。表示できるのは「募集主」「成立相手」「提案者本人」「open かつ
 * 公開条件を満たす閲覧者」だけ。満たさない場合は null（API は 404）。
 * 提案一覧は募集主には全件（B が募集主に可視のものだけ）、
 * 提案者には自分の提案だけを返す。
 */
export async function getTradeRequestDetail(input: {
  requestId: string;
  twitchUserId?: string;
}): Promise<{ request: TradeRequestDto; proposals: TradeRequestProposalDto[] } | null> {
  if (!isCanonicalUuid(input.requestId)) return null;
  const viewerUserId = input.twitchUserId ? viewerUserIdOf(input.twitchUserId) : null;

  const rows: RequestListRow[] = await withTradeWantableColumnFallback((withoutWantable) =>
    withDbRetry(
      async () => {
        const { db } = await getDb();
        const publicConditions = [
          eq(tradeRequestsTable.status, "open"),
          ...requestPublicConditions(viewerUserId, withoutWantable),
        ];
        const visibility = viewerUserId
          ? or(
              and(...publicConditions)!,
              eq(tradeRequestsTable.requester_user_id, viewerUserId),
              eq(tradeRequestsTable.accepted_by_user_id, viewerUserId),
              sql<boolean>`EXISTS (
                SELECT 1
                FROM ${tradeRequestProposalsTable} AS req_own_proposal
                WHERE req_own_proposal.request_id = ${qualifiedColumn(tradeRequestsTable.id)}
                  AND req_own_proposal.proposer_user_id = ${viewerUserId}
              )`,
            )!
          : and(...publicConditions)!;
        return db
          .select({
            ...requestListFields(viewerUserId),
            acceptCounts: viewerUserId
              ? copyCountsForCardSql(
                  viewerUserId,
                  qualifiedColumn(tradeRequestsTable.wanted_card_id),
                )
              : sql<unknown>`NULL`,
          })
          .from(tradeRequestsTable)
          .leftJoin(requesterMeta, eq(requesterMeta.id, tradeRequestsTable.requester_user_id))
          .leftJoin(acceptorMeta, eq(acceptorMeta.id, tradeRequestsTable.accepted_by_user_id))
          .leftJoin(
            wantedStreamerMeta,
            eq(wantedStreamerMeta.id, tradeRequestsTable.wanted_streamer_id),
          )
          .leftJoin(
            offeredStreamerMeta,
            eq(offeredStreamerMeta.id, tradeRequestsTable.offered_streamer_id),
          )
          .where(
            // オファーを除く: この詳細は当事者に相手の実名を返すため、匿名の
            // オファーをここから読めてはいけない。
            and(eq(tradeRequestsTable.id, input.requestId), notDirectOffer, visibility),
          )
          .limit(1);
      },
      "trade-requests:detail",
      { idempotent: true },
    ),
  );
  const row = rows[0];
  if (!row) return null;
  const resolvedViewer = row.viewerUserId;
  const isRequester = resolvedViewer !== null && row.request.requester_user_id === resolvedViewer;

  const [choicesByRequest, wantedByRequest] = await Promise.all([
    loadChoicesByRequestIds([row.request.id]),
    loadWantedOptions([row.request.id], viewerUserId),
  ]);
  const [maskedRequest] = await maskRequestDtos(
    [toRequestItem(row, choicesByRequest, wantedByRequest)],
    resolvedViewer,
  );

  // 提案一覧の取得範囲: 募集主なら全件、それ以外のログイン閲覧者なら自分の提案だけ。
  let proposals: TradeRequestProposalDto[] = [];
  if (resolvedViewer !== null) {
    if (isRequester) {
      const proposalRows = await loadProposalRows({
        where: eq(tradeRequestProposalsTable.request_id, row.request.id),
        copyCountsViewerUserId: viewerUserId,
        requesterWantedFilter: true,
      });
      proposals = await maskProposalDtos(proposalRows, resolvedViewer, "requester");
    } else if (row.request.status === "open") {
      const proposalRows = await loadProposalRows({
        where: and(
          eq(tradeRequestProposalsTable.request_id, row.request.id),
          eq(tradeRequestProposalsTable.proposer_user_id, resolvedViewer),
        )!,
        copyCountsViewerUserId: null,
        requesterWantedFilter: false,
      });
      // 終了済みでも当事者（提案者）なら自分の提案だけは見られるように、
      // status 条件は付けない。
      proposals = await maskProposalDtos(proposalRows, resolvedViewer, "owner");
    } else {
      const proposalRows = await loadProposalRows({
        where: and(
          eq(tradeRequestProposalsTable.request_id, row.request.id),
          eq(tradeRequestProposalsTable.proposer_user_id, resolvedViewer),
        )!,
        copyCountsViewerUserId: null,
        requesterWantedFilter: false,
      });
      proposals = await maskProposalDtos(proposalRows, resolvedViewer, "owner");
    }
  }
  return { request: maskedRequest!, proposals };
}

// -----------------------------------------------------------------------------
// 書き込み RPC（作成・キャンセル・choice 応諾・提案）
// -----------------------------------------------------------------------------

/** ユーザー解決（マスク用に users.id が必要）。 */
async function resolveTradeUserId(
  twitchUserId: string,
): Promise<string | null> {
  const rows = await withDbRetry(
    async () => {
      const { sql: query } = await getDb();
      return query<Array<{ id: string }>>`
        SELECT id FROM public.users WHERE twitch_user_id = ${twitchUserId} LIMIT 1
      `;
    },
    "trade-requests:resolve-user",
    { idempotent: true },
  );
  return rows[0]?.id ?? null;
}

/**
 * 募集作成。候補 cards は指定順に choice へ登録される。
 * 成功時は作成した募集の id と最小限の DTO（マスク済み）を返す。
 */
export async function createTradeRequest(input: {
  twitchUserId: string;
  wantedCardId: string;
  /** 欲しいカードの2種類目以降（候補つき出品だけ。応じる人は全部のうち1種類を渡す）。 */
  otherWantedCardIds?: readonly string[];
  choices: readonly TradeRequestChoiceInput[];
  requestId: string;
}): Promise<
  | { kind: "ok"; request: TradeRequestDto }
  | { kind: "error"; code: TradeRequestServiceErrorCode }
> {
  const wantedCardIds = [input.wantedCardId, ...(input.otherWantedCardIds ?? [])];
  if (
    wantedCardIds.some((cardId) => !isCanonicalUuid(cardId))
    || wantedCardIds.length > TRADE_REQUEST_MAX_WANTED
    || new Set(wantedCardIds).size !== wantedCardIds.length
    // 提案募集（候補なし）は、提案者が渡すカードを1種類に決めている。
    || (wantedCardIds.length > 1 && input.choices.length === 0)
    || !isCanonicalUuid(input.requestId)
    || input.choices.length > TRADE_REQUEST_MAX_CHOICES
    || new Set(input.choices.map((choice) => choice.cardId)).size !== input.choices.length
    || input.choices.some(
      (choice) =>
        !isCanonicalUuid(choice.cardId)
        || !Number.isInteger(choice.quantity)
        || choice.quantity < 1
        || choice.quantity > TRADE_REQUEST_MAX_CHOICE_QUANTITY,
    )
  ) {
    return { kind: "error", code: "INVALID_REQUEST" };
  }
  const cardIdsLiteral = uuidArrayLiteral(input.choices.map((choice) => choice.cardId));
  const quantitiesLiteral = smallintArrayLiteral(input.choices.map((choice) => choice.quantity));
  const outcome = await callTradeRequestRpc<{
    success: true;
    request: TradeRequestRow;
    choices: TradeRequestChoiceRow[];
    idempotentReplay: boolean;
  }>("create_trade_request", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = wantedCardIds.length > 1
      ? await query`
          SELECT public.create_trade_request_multi_wanted(
            ${input.twitchUserId}::text,
            ${uuidArrayLiteral(wantedCardIds)}::text::uuid[],
            ${cardIdsLiteral}::text::uuid[],
            ${quantitiesLiteral}::text::smallint[],
            ${input.requestId}::uuid
          ) AS result
        `
      : await query`
          SELECT public.create_trade_request(
            ${input.twitchUserId}::text,
            ${input.wantedCardId}::uuid,
            ${cardIdsLiteral}::text::uuid[],
            ${quantitiesLiteral}::text::smallint[],
            ${input.requestId}::uuid
          ) AS result
        `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  const { request, choices } = outcome.result;
  if (!isRecord(request) || !Array.isArray(choices)) {
    throw new Error("create_trade_request: malformed success response");
  }
  const requestRow = request as unknown as TradeRequestRow;
  const choiceRows = choices as unknown as TradeRequestChoiceRow[];
  // 作成者は必ず募集主。requester summary は response に含めない（null）。
  const row: RequestListRow = {
    request: requestRow,
    viewerUserId: requestRow.requester_user_id,
    requester: null,
    acceptedBy: null,
    wantedStreamer: null,
    offeredStreamer: null,
  };
  const item = {
    dto: toRequestDtoBase(row, "create"),
    choices: choiceRows.map((choiceRow) => ({
      row: choiceRow,
      dto: choiceDtoFromRow(choiceRow),
    })),
  };
  item.dto.choices = item.choices.map(({ dto: choice }) => choice);
  try {
    const wantedByRequest = await loadWantedOptions(
      [requestRow.id],
      viewerUserIdOf(input.twitchUserId),
    );
    applyWantedOptions(item.dto, wantedByRequest.get(requestRow.id));
    const [masked] = await maskRequestDtos([item], requestRow.requester_user_id);
    return { kind: "ok", request: masked! };
  } catch (error) {
    // COMMIT 後のマスク読み取り失敗で、成立済みの募集作成を 500 にしない。
    // 名前・画像・番号は fail-closed で空にする。
    logger.warn("trade request: post-commit card mask failed; returning blank snapshots", {
      error: error instanceof Error ? error.message : String(error),
    });
    const blank = (snapshot: TradeCardSnapshot): TradeCardSnapshot => ({
      ...snapshot,
      name: "",
      imageUrl: null,
      collectionNumber: null,
    });
    return {
      kind: "ok",
      request: {
        ...item.dto,
        wantedCard: blank(item.dto.wantedCard),
        choices: item.dto.choices.map((choice) => ({
          ...choice,
          card: blank(choice.card),
        })),
        ...(item.dto.wantedOptions
          ? {
              wantedOptions: item.dto.wantedOptions.map((option) => ({
                ...option,
                card: blank(option.card),
              })),
            }
          : {}),
      },
    };
  }
}

/** 募集のキャンセル（募集主のみ）。 */
export async function cancelTradeRequest(input: {
  twitchUserId: string;
  requestId: string;
}): Promise<{ kind: "ok"; id: string } | { kind: "error"; code: TradeRequestServiceErrorCode }> {
  if (!isCanonicalUuid(input.requestId)) return { kind: "error", code: "INVALID_REQUEST" };
  const outcome = await callTradeRequestRpc<{
    success: true;
    tradeRequestId: string;
  }>("cancel_trade_request", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = await query`
      SELECT public.cancel_trade_request(
        ${input.twitchUserId}::text,
        ${input.requestId}::uuid
      ) AS result
    `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  return { kind: "ok", id: input.requestId };
}

/** マスク後の成立カード2枚を返す（COMMIT 後のマスク失敗は fail-closed で空にする）。 */
async function maskCompletedCards(input: {
  viewerUserId: string;
  receivedCardId: string | null;
  receivedSnapshot: unknown;
  givenCardId: string | null;
  givenSnapshot: unknown;
}): Promise<{ receivedCard: TradeCardSnapshot; givenCard: TradeCardSnapshot }> {
  const received = normalizeSnapshot(input.receivedSnapshot);
  const given = normalizeSnapshot(input.givenSnapshot);
  try {
    const masked = await maskTradeCards(
      [
        { cardId: input.receivedCardId, snapshot: received },
        { cardId: input.givenCardId, snapshot: given },
      ],
      input.viewerUserId,
    );
    return { receivedCard: masked[0]!, givenCard: masked[1]! };
  } catch (error) {
    logger.warn("trade request: post-commit card mask failed; returning blank snapshots", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      receivedCard: { ...received, name: "", imageUrl: null, collectionNumber: null },
      givenCard: { ...given, name: "", imageUrl: null, collectionNumber: null },
    };
  }
}

/**
 * `givenCardId` を送らない古い画面・API 呼び出し向けに、レスポンスの代表
 * `wantedCard` と同じ規則で、この閲覧者が渡せる欲しいカードを1種類選ぶ。
 * 候補が1種類の募集と完了済み募集（冪等リプレイ）は null を返し、既存の
 * 4引数RPC経路をそのまま使う。位置1のカードが削除されていても残りの option を
 * 選ぶので、旧経路の「wanted_card_id が NULL なら募集をキャンセル」に落ちない。
 */
async function resolveDefaultGivenCardId(
  requestId: string,
  viewerUserId: string,
): Promise<string | null> {
  const rows = (await loadWantedOptions([requestId], sql`${viewerUserId}::uuid`))
    .get(requestId);
  if (!rows || rows.length === 0) return null;
  const usable = rows
    .filter((row) => row.usable === true)
    .map((row) => ({ cardId: row.card_id, counts: canAcceptFromCounts(row.counts) }));
  const representative =
    usable.find((row) => row.counts?.canAccept === "yes")
    ?? usable.find((row) => row.counts?.canAccept === "all_listed")
    ?? usable.find((row) => row.cardId !== null)
    ?? usable[0];
  if (representative?.cardId) return representative.cardId;
  // 渡せる条件を満たす option が無くても、位置1が削除済みなら残りの option を
  // 選んで 5引数RPC に渡す。4引数へ落ちて募集ごとキャンセルされるのを防ぐ。
  return rows.find((row) => row.card_id !== null)?.card_id ?? null;
}

/** choice 募集への応諾。選ばれた位置の候補と A を交換する。 */
export async function acceptTradeRequestChoice(input: {
  twitchUserId: string;
  requestId: string;
  chosenPosition: number;
  /**
   * 応じる人が渡すカード（欲しいカードのどれか1種類）。省略すると1種類目を渡す
   * （この項目を送らない、開いたままの古い画面のため）。
   */
  givenCardId?: string;
  requestIdempotency: string;
}): Promise<
  | { kind: "ok"; data: TradeRequestCompletedDto }
  | { kind: "error"; code: TradeRequestServiceErrorCode }
> {
  if (
    !isCanonicalUuid(input.requestId)
    || !isCanonicalUuid(input.requestIdempotency)
    || !Number.isInteger(input.chosenPosition)
    || input.chosenPosition < 1
    || input.chosenPosition > TRADE_REQUEST_MAX_CHOICES
    || (input.givenCardId !== undefined && !isCanonicalUuid(input.givenCardId))
  ) {
    return { kind: "error", code: "INVALID_REQUEST" };
  }
  const viewerUserId = await resolveTradeUserId(input.twitchUserId);
  if (!viewerUserId) return { kind: "error", code: "TRADE_REQUEST_UNAUTHORIZED" };
  const givenCardId = input.givenCardId
    ?? await resolveDefaultGivenCardId(input.requestId, viewerUserId);

  const outcome = await callTradeRequestRpc<{
    success: true;
    tradeRequestId: string;
    receivedCardSnapshot: unknown;
    givenCardSnapshot: unknown;
    receivedCardId: string | null;
    givenCardId: string | null;
    receivedQuantity?: number;
    givenQuantity?: number;
    idempotentReplay: boolean;
  }>("accept_trade_request_choice", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = givenCardId === null
      ? await query`
          SELECT public.accept_trade_request_choice(
            ${input.twitchUserId}::text,
            ${input.requestId}::uuid,
            ${input.requestIdempotency}::uuid,
            ${input.chosenPosition}::smallint
          ) AS result
        `
      : await query`
          SELECT public.accept_trade_request_choice(
            ${input.twitchUserId}::text,
            ${input.requestId}::uuid,
            ${input.requestIdempotency}::uuid,
            ${input.chosenPosition}::smallint,
            ${givenCardId}::uuid
          ) AS result
        `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  const result = outcome.result;
  const cards = await maskCompletedCards({
    viewerUserId,
    receivedCardId: typeof result.receivedCardId === "string" ? result.receivedCardId : null,
    receivedSnapshot: result.receivedCardSnapshot,
    givenCardId: typeof result.givenCardId === "string" ? result.givenCardId : null,
    givenSnapshot: result.givenCardSnapshot,
  });
  return {
    kind: "ok",
    data: {
      tradeRequestId: input.requestId,
      receivedCard: cards.receivedCard,
      givenCard: cards.givenCard,
      receivedQuantity:
        typeof result.receivedQuantity === "number" ? result.receivedQuantity : 1,
      givenQuantity: typeof result.givenQuantity === "number" ? result.givenQuantity : 1,
      idempotentReplay: result.idempotentReplay === true,
    },
  };
}

/** open 募集への提案作成。提案者は A の空きコピーを1枚拘束し、B を求める。 */
export async function createTradeRequestProposal(input: {
  twitchUserId: string;
  requestId: string;
  wantedCardId: string;
  requestIdempotency: string;
}): Promise<{ kind: "ok"; proposalId: string } | { kind: "error"; code: TradeRequestServiceErrorCode }> {
  if (
    !isCanonicalUuid(input.requestId)
    || !isCanonicalUuid(input.wantedCardId)
    || !isCanonicalUuid(input.requestIdempotency)
  ) {
    return { kind: "error", code: "INVALID_REQUEST" };
  }
  const outcome = await callTradeRequestRpc<{
    success: true;
    proposal: TradeRequestProposalRow;
    idempotentReplay: boolean;
  }>("create_trade_request_proposal", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = await query`
      SELECT public.create_trade_request_proposal(
        ${input.twitchUserId}::text,
        ${input.requestId}::uuid,
        ${input.wantedCardId}::uuid,
        ${input.requestIdempotency}::uuid
      ) AS result
    `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  const proposal = outcome.result.proposal;
  if (!isRecord(proposal) || typeof proposal.id !== "string") {
    throw new Error("create_trade_request_proposal: malformed success response");
  }
  return { kind: "ok", proposalId: proposal.id };
}

/** 提案の取り下げ（提案者のみ）。 */
export async function withdrawTradeRequestProposal(input: {
  twitchUserId: string;
  requestId: string;
  proposalId: string;
}): Promise<{ kind: "ok"; proposalId: string } | { kind: "error"; code: TradeRequestServiceErrorCode }> {
  if (!isCanonicalUuid(input.requestId) || !isCanonicalUuid(input.proposalId)) {
    return { kind: "error", code: "INVALID_REQUEST" };
  }
  const outcome = await callTradeRequestRpc<{
    success: true;
    proposalId: string;
    idempotentReplay: boolean;
  }>("withdraw_trade_request_proposal", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = await query`
      SELECT public.withdraw_trade_request_proposal(
        ${input.twitchUserId}::text,
        ${input.requestId}::uuid,
        ${input.proposalId}::uuid
      ) AS result
    `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  return { kind: "ok", proposalId: input.proposalId };
}

/** 提案の採用（募集主のみ）。提案の A と募集主の B を交換する。 */
export async function acceptTradeRequestProposal(input: {
  twitchUserId: string;
  requestId: string;
  proposalId: string;
  requestIdempotency: string;
}): Promise<
  | { kind: "ok"; data: TradeRequestCompletedDto }
  | { kind: "error"; code: TradeRequestServiceErrorCode }
> {
  if (
    !isCanonicalUuid(input.requestId)
    || !isCanonicalUuid(input.proposalId)
    || !isCanonicalUuid(input.requestIdempotency)
  ) {
    return { kind: "error", code: "INVALID_REQUEST" };
  }
  const viewerUserId = await resolveTradeUserId(input.twitchUserId);
  if (!viewerUserId) return { kind: "error", code: "TRADE_REQUEST_UNAUTHORIZED" };

  const outcome = await callTradeRequestRpc<{
    success: true;
    tradeRequestId: string;
    receivedCardSnapshot: unknown;
    givenCardSnapshot: unknown;
    receivedCardId: string | null;
    givenCardId: string | null;
    receivedQuantity?: number;
    givenQuantity?: number;
    idempotentReplay: boolean;
  }>("accept_trade_request_proposal", async ({ sql: sqlClient }) => {
    const query = sqlClient as (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
    const rows = await query`
      SELECT public.accept_trade_request_proposal(
        ${input.twitchUserId}::text,
        ${input.requestId}::uuid,
        ${input.proposalId}::uuid,
        ${input.requestIdempotency}::uuid
      ) AS result
    `;
    return (Array.isArray(rows) ? rows[0] : undefined)?.result;
  });
  if (outcome.kind === "error") return outcome;
  const result = outcome.result;
  const cards = await maskCompletedCards({
    viewerUserId,
    receivedCardId: typeof result.receivedCardId === "string" ? result.receivedCardId : null,
    receivedSnapshot: result.receivedCardSnapshot,
    givenCardId: typeof result.givenCardId === "string" ? result.givenCardId : null,
    givenSnapshot: result.givenCardSnapshot,
  });
  return {
    kind: "ok",
    data: {
      tradeRequestId: input.requestId,
      receivedCard: cards.receivedCard,
      givenCard: cards.givenCard,
      receivedQuantity:
        typeof result.receivedQuantity === "number" ? result.receivedQuantity : 1,
      givenQuantity: typeof result.givenQuantity === "number" ? result.givenQuantity : 1,
      idempotentReplay: result.idempotentReplay === true,
    },
  };
}
