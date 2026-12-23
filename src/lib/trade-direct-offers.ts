import { createCollectionNumberMap } from "@/lib/collection-utils";
import { getDb } from "@/lib/db/client";
import { getSqlState, isPgFunctionNotFoundError, isPgMissingColumnError, isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { getRarityRank } from "@/lib/rarity";
import { normalizeSnapshot, waitForTradeRetry, type TradeCardSnapshot } from "@/lib/trade";
import { openHolderRef, sealHolderRef } from "@/lib/trade-offer-ref";
import { TRADE_REQUEST_MAX_CHOICES } from "@/lib/trade-request-limits";
import { isCanonicalUuid } from "@/lib/uuid-validation";

// =============================================================================
// オファー（特定の所有者への交換の申し込み）
// 設計: tasks/plans/trade-direct-offers.md、DB: 20261224000000_trade_direct_offers.sql
//
// このモジュールが守る不変条件:
//   1. 相手の users.id / Twitch ID を戻り値に含めない。名前とアイコンは「配信者が許し、
//      かつ本人が選んだ」ときだけ SQL の段階で取り出す（匿名なら NULL のまま届く）。
//   2. 閲覧者が持っていないカードは、配信者の card_display に従って maskOfferCard() を
//      通してから返す。既存の maskTradeCards は別の設定（show_unowned_*）で判定するため
//      使わない。
//   3. 匿名の相手について、持っているカードの総数が分かる値を返さない。カードランキングを
//      公開している配信者では種類数が名前付きで出ており、突き合わせられるため。
// =============================================================================

export type OfferCardDisplay = "image" | "text" | "number";
export const OFFER_CARD_DISPLAYS: readonly OfferCardDisplay[] = ["image", "text", "number"];

export const DIRECT_OFFER_HOLDERS_PAGE_SIZE = 20;
/** 相手の検索で調べる人数の上限（1枚のカードにつき）。拘束判定が1人ずつ走るため。 */
const HOLDER_SCAN_LIMIT = 200;
/** 相手の一覧で見せる、持っているカードの枚数。 */
const HOLDER_PREVIEW_CARDS = 4;
/**
 * 匿名の相手について見せる件数の段階（不変条件3）。上限で切るだけだと、少ししか持って
 * いない人は表示件数がそのまま総数になるため、必ず総数より少ない段階へ切り下げる。
 */
const ANONYMOUS_HELD_STEPS = [1, 3, 6, 12] as const;
const ANONYMOUS_RECOMMENDED_STEPS = [1, 3, 5] as const;

/** 総数より少ない最大の段階。総数が1以下のときは区別できないので最小の段階にする。 */
function stepBelow(steps: readonly number[], total: number): number {
  return steps.findLast((step) => step < total) ?? steps[0]!;
}

/** 匿名の相手について見せる、持っているカードの種類数。 */
export function anonymousHeldLimit(total: number): number {
  return stepBelow(ANONYMOUS_HELD_STEPS, total);
}

const NAMED_HELD_CARDS_LIMIT = 500;
/** 「おすすめ」を付ける候補の最大数。匿名の相手の未所持を全部は明かさない（不変条件3）。 */
export const RECOMMENDED_CANDIDATES_MAX = 5;
const PRESELECTED_CANDIDATES_MAX = 3;
const OFFER_LIST_LIMIT = 50;

export type DirectOfferErrorCode =
  | "UNAUTHORIZED"
  | "INVALID_REQUEST"
  | "TRADE_BUSY"
  | "TRADE_CARD_NOT_OWNED"
  | "TRADE_SAME_CARD"
  | "TRADE_NOT_ENOUGH_CARDS"
  | "TRADE_WANTED_CARD_UNAVAILABLE"
  | "TRADE_WANTED_CARD_NOT_WANTABLE"
  | "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED"
  | "TRADE_OFFERED_CARD_INACTIVE"
  | "DIRECT_OFFER_DISABLED"
  | "DIRECT_OFFER_NOT_READY"
  | "DIRECT_OFFER_NOT_FOUND"
  | "DIRECT_OFFER_NOT_OPEN"
  | "DIRECT_OFFER_UNAVAILABLE"
  | "DIRECT_OFFER_LIMIT"
  | "DIRECT_OFFER_ALREADY_SENT"
  | "DIRECT_OFFER_RECIPIENT_UNAVAILABLE"
  | "DIRECT_OFFER_CONFLICT";

export type DirectOfferStreamer = {
  id: string;
  displayName: string;
  profileImageUrl: string | null;
};

/** null = 匿名。 */
export type DirectOfferPartner = { displayName: string; profileImageUrl: string | null } | null;

export type DirectOfferCard = TradeCardSnapshot & { cardId: string | null };

export type DirectOfferDto = {
  id: string;
  role: "received" | "sent";
  status: "open" | "completed" | "declined" | "cancelled";
  partner: DirectOfferPartner;
  streamer: DirectOfferStreamer;
  /** 送り手が欲しいカード（受け手から見ると渡すカード）。 */
  wantedCard: DirectOfferCard;
  choices: Array<{ position: number; card: DirectOfferCard; chosen: boolean; usable: boolean }>;
  /** いま成立させられるか。received かつ open のときだけ意味を持つ。 */
  acceptState: "ok" | "unavailable" | "no_free_copy";
  createdAt: string;
};

export type DirectOfferStreamerSettings = {
  enabled: boolean;
  cardDisplay: OfferCardDisplay;
  namesAllowed: boolean;
};

// -----------------------------------------------------------------------------
// 純関数（表示範囲・候補の予想）
// -----------------------------------------------------------------------------

/** 未知の値は最も狭い「番号のみ」に倒す（fail-closed）。 */
export function parseOfferCardDisplay(value: unknown): OfferCardDisplay {
  return value === "image" || value === "text" ? value : "number";
}

/**
 * 閲覧者に見せてよい範囲だけを残す。持っているカードは常に全部見える。
 * 「番号のみ」ではレアリティも落とす（番号以外の手掛かりを出さない）。
 */
export function maskOfferCard(
  card: DirectOfferCard,
  owned: boolean,
  display: OfferCardDisplay,
): DirectOfferCard {
  if (owned || display === "image") return card;
  if (display === "text") return { ...card, imageUrl: null };
  return { ...card, name: "", rarity: "", imageUrl: null };
}

export type OfferCandidate = {
  cardId: string;
  card: DirectOfferCard;
  /** 他の取引に使っていない枚数。 */
  freeCount: number;
  recommended: boolean;
  preselected: boolean;
};

/**
 * 相手が欲しそうな候補を予想して並べる。
 *
 * 1. 相手が持っていないカードを「おすすめ」候補にする。
 * 2. その中で、自分が2枚以上空きを持つもの（渡しても手元に残る）→ レアリティの高いもの、の順。
 * 3. 先頭 RECOMMENDED_CANDIDATES_MAX 件（匿名の相手では、該当数より少ない段階）だけに印を付ける。残りはレアリティ順に並べ、相手が
 *    持っているかどうかは分からないようにする（不変条件3）。
 *
 * 初期選択は、おすすめのうち手元に残るものだけ。最後の1枚を既定で差し出さない。
 *
 * 相手の公開中の出品・募集で分かる「欲しいカード」は使わない。名前付きの出品と匿名の相手が
 * 結び付いてしまうため。
 */
export function rankOfferCandidates(
  candidates: ReadonlyArray<{ cardId: string; card: DirectOfferCard; freeCount: number }>,
  holderCardIds: ReadonlySet<string>,
  anonymous: boolean,
): OfferCandidate[] {
  const byRarity = (
    a: { cardId: string; card: DirectOfferCard },
    b: { cardId: string; card: DirectOfferCard },
  ) =>
    // getRarityRank は未知のレアリティで Infinity を返す。差を取ると NaN になるので大小で比べる。
    compare(getRarityRank(a.card.rarity), getRarityRank(b.card.rarity))
    || compare(a.card.collectionNumber ?? 0, b.card.collectionNumber ?? 0)
    || a.cardId.localeCompare(b.cardId);
  const missing = candidates.filter(
    (item) => item.freeCount > 0 && !holderCardIds.has(item.cardId),
  );
  // 該当する全部に印を付けると「印が無い = 持っている」と分かるので、匿名の相手では減らす。
  const recommendedMax = anonymous
    ? stepBelow(ANONYMOUS_RECOMMENDED_STEPS, missing.length)
    : RECOMMENDED_CANDIDATES_MAX;
  const recommended = missing
    .sort((a, b) => compare(b.freeCount >= 2 ? 1 : 0, a.freeCount >= 2 ? 1 : 0) || byRarity(a, b))
    .slice(0, recommendedMax);
  const recommendedIds = new Set(recommended.map((item) => item.cardId));
  const preselectedIds = new Set(
    recommended
      .filter((item) => item.freeCount >= 2)
      .slice(0, PRESELECTED_CANDIDATES_MAX)
      .map((item) => item.cardId),
  );
  const rest = candidates
    .filter((item) => item.freeCount > 0 && !recommendedIds.has(item.cardId))
    .sort(byRarity);
  return [...recommended, ...rest].map((item) => ({
    ...item,
    recommended: recommendedIds.has(item.cardId),
    preselected: preselectedIds.has(item.cardId),
  }));
}

function compare(a: number, b: number): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** migration 未適用の窓（表・列・関数が無い）か。 */
export function isDirectOfferSchemaMissing(error: unknown): boolean {
  return (
    isPgMissingTableError(error)
    || isPgMissingColumnError(error)
    || isPgFunctionNotFoundError(error)
  );
}

// -----------------------------------------------------------------------------
// 読み取り
// -----------------------------------------------------------------------------

/** 要素は DB から読んだ UUID か検証済みの UUID だけ。 */
const uuidArray = (ids: readonly string[]) => `{${ids.join(",")}}`;

function read<T>(name: string, query: (sql: SqlClient) => Promise<T>): Promise<T> {
  return withDbRetry(
    async () => {
      const { sql } = await getDb();
      return query(sql);
    },
    `trade-direct-offers:${name}`,
    { idempotent: true },
  );
}
type SqlClient = Awaited<ReturnType<typeof getDb>>["sql"];

async function resolveUserId(twitchUserId: string): Promise<string | null> {
  const rows = await read("resolve-user", (sql) => sql<Array<{ id: string }>>`
    SELECT id FROM public.users WHERE twitch_user_id = ${twitchUserId} LIMIT 1
  `);
  return rows[0]?.id ?? null;
}

type CatalogRow = {
  id: string;
  streamerId: string;
  name: string;
  rarity: string;
  imageUrl: string | null;
  isActive: boolean;
  card_number: number | null;
  created_at: string;
  owned: boolean;
};
type Catalog = Map<string, { row: CatalogRow; card: DirectOfferCard }>;

/**
 * 配信者の全カード（無効化されたものを含む）と、閲覧者が持っているか。
 * 番号はコレクション画面と同じ createCollectionNumberMap を同じ集合に使うので、
 * 「番号のみ」でも閲覧者がコレクション画面の番号と突き合わせられる。
 * created_at は to_json で ISO 8601 にする（ドライバーの型変換設定に依存しない）。
 */
async function loadCatalog(streamerIds: readonly string[], viewerUserId: string): Promise<Catalog> {
  const catalog: Catalog = new Map();
  if (streamerIds.length === 0) return catalog;
  const rows = await read("catalog", (sql) => sql<CatalogRow[]>`
    SELECT
      c.id, c.streamer_id AS "streamerId", c.name, c.rarity, c.image_url AS "imageUrl",
      c.is_active AS "isActive", c.card_number,
      to_json(c.created_at) #>> '{}' AS created_at,
      EXISTS (
        SELECT 1 FROM public.user_cards uc
        WHERE uc.card_id = c.id AND uc.user_id = ${viewerUserId}::uuid
      ) AS owned
    FROM public.cards c
    WHERE c.streamer_id = ANY (${uuidArray(streamerIds)}::uuid[])
  `);
  const byStreamer = new Map<string, CatalogRow[]>();
  for (const row of rows) {
    byStreamer.set(row.streamerId, [...(byStreamer.get(row.streamerId) ?? []), row]);
  }
  for (const streamerRows of byStreamer.values()) {
    const numbers = createCollectionNumberMap(streamerRows);
    for (const row of streamerRows) {
      catalog.set(row.id, {
        row,
        card: {
          cardId: row.id,
          name: row.name,
          rarity: row.rarity,
          imageUrl: row.imageUrl,
          collectionNumber: numbers.get(row.id) ?? null,
        },
      });
    }
  }
  return catalog;
}

/**
 * オファーのコレクション選択。選べるのは「カードを持っていて、配信者がトレードと
 * オファーの両方をオンにしている」ものだけ。
 */
export async function listDirectOfferCollections(twitchUserId: string): Promise<{
  collections: DirectOfferStreamer[];
  /** 持っているのにオフのコレクションがあるか（注記を出すかどうか）。 */
  hasDisabled: boolean;
  /** 閲覧者自身のチャネルがオフか（設定へのリンクを出すかどうか）。 */
  ownChannelDisabled: boolean;
}> {
  const rows = await read("collections", (sql) => sql<
    Array<DirectOfferStreamer & { enabled: boolean; collected: boolean; own: boolean }>
  >`
    WITH collected AS (
      SELECT DISTINCT c.streamer_id
      FROM public.user_cards uc
      JOIN public.users u ON u.id = uc.user_id
      JOIN public.cards c ON c.id = uc.card_id
      WHERE u.twitch_user_id = ${twitchUserId}
    )
    SELECT
      s.id, s.twitch_display_name AS "displayName",
      s.twitch_profile_image_url AS "profileImageUrl",
      (s.trade_enabled AND COALESCE(o.enabled, false)) AS enabled,
      s.id IN (SELECT streamer_id FROM collected) AS collected,
      s.twitch_user_id = ${twitchUserId} AS own
    FROM public.streamers s
    LEFT JOIN public.trade_offer_streamer_settings o ON o.streamer_id = s.id
    WHERE s.twitch_user_id = ${twitchUserId} OR s.id IN (SELECT streamer_id FROM collected)
    ORDER BY s.twitch_display_name, s.id
  `);
  return {
    collections: rows
      .filter((row) => row.collected && row.enabled)
      .map(({ id, displayName, profileImageUrl }) => ({ id, displayName, profileImageUrl })),
    hasDisabled: rows.some((row) => row.collected && !row.enabled),
    ownChannelDisabled: rows.some((row) => row.own && !row.enabled),
  };
}

export type DirectOfferHolder = {
  ref: string;
  partner: DirectOfferPartner;
  /** 持っているカードの一部。 */
  cards: DirectOfferCard[];
};

export type DirectOfferFlow = {
  streamer: DirectOfferStreamer;
  /** 1. 欲しいカードの選択肢。ほかの人が持っていて、求められるカードだけ。 */
  wantedCards: Array<{ card: DirectOfferCard; owned: boolean }>;
  /** 選んだカード（選択肢に無い値は null）。 */
  wanted: DirectOfferCard | null;
  /** 2. 相手の選択肢（wanted があり、相手が決まっていないとき）。 */
  holders: { items: DirectOfferHolder[]; page: number; hasMore: boolean } | null;
  /** 3. 選んだ相手と、こちらの候補。 */
  target: {
    ref: string;
    partner: DirectOfferPartner;
    heldCards: DirectOfferCard[];
    candidates: OfferCandidate[];
  } | null;
};

/**
 * /trade/offers/[streamerId] の1画面分。null = このコレクションではオファーを使えない
 * （持っていない・オフ・存在しない、を区別しない）。
 */
export async function loadDirectOfferFlow(input: {
  twitchUserId: string;
  streamerId: string;
  wantedCardId: string | null;
  holderRef: string | null;
  page: number;
}): Promise<DirectOfferFlow | null> {
  const [streamerRow] = await read("gate", (sql) => sql<
    Array<DirectOfferStreamer & { viewerUserId: string; cardDisplay: string; namesAllowed: boolean }>
  >`
    SELECT
      s.id, s.twitch_display_name AS "displayName",
      s.twitch_profile_image_url AS "profileImageUrl",
      u.id AS "viewerUserId", o.card_display AS "cardDisplay", o.names_allowed AS "namesAllowed"
    FROM public.streamers s
    JOIN public.trade_offer_streamer_settings o ON o.streamer_id = s.id AND o.enabled
    JOIN public.users u ON u.twitch_user_id = ${input.twitchUserId}
    WHERE s.id = ${input.streamerId}::uuid
      AND s.trade_enabled
      AND EXISTS (
        SELECT 1 FROM public.user_cards uc
        JOIN public.cards c ON c.id = uc.card_id
        WHERE uc.user_id = u.id AND c.streamer_id = s.id
      )
  `);
  if (!streamerRow) return null;
  const { viewerUserId, namesAllowed } = streamerRow;
  const display = parseOfferCardDisplay(streamerRow.cardDisplay);

  const [catalog, wantableRows] = await Promise.all([
    loadCatalog([input.streamerId], viewerUserId),
    read("wantable", (sql) => sql<Array<{ id: string }>>`
      SELECT c.id
      FROM public.cards c
      WHERE c.streamer_id = ${input.streamerId}::uuid
        AND public.trade_direct_offer_gate(c.id) IS NULL
        AND EXISTS (
          SELECT 1 FROM public.user_cards uc
          WHERE uc.card_id = c.id AND uc.user_id <> ${viewerUserId}::uuid
        )
    `),
  ]);
  const show = (cardId: string): DirectOfferCard | null => {
    const entry = catalog.get(cardId);
    return entry ? maskOfferCard(entry.card, entry.row.owned, display) : null;
  };
  const wantedCards = wantableRows
    .flatMap(({ id }) => {
      const card = show(id);
      return card ? [{ card, owned: catalog.get(id)!.row.owned }] : [];
    })
    // 持っていないカードを先に。同じ中では番号順（レアリティ順にすると、番号のみの
    // 表示でも並びからレアリティが分かる）。
    .sort(
      (a, b) =>
        Number(a.owned) - Number(b.owned)
        || (a.card.collectionNumber ?? 0) - (b.card.collectionNumber ?? 0),
    );
  const flow: DirectOfferFlow = {
    streamer: {
      id: streamerRow.id,
      displayName: streamerRow.displayName,
      profileImageUrl: streamerRow.profileImageUrl,
    },
    wantedCards,
    wanted: wantedCards.find(({ card }) => card.cardId === input.wantedCardId)?.card ?? null,
    holders: null,
    target: null,
  };
  const wantedCardId = flow.wanted?.cardId;
  if (!wantedCardId) return flow;

  const holderUserId = input.holderRef
    ? await openHolderRef({
        ref: input.holderRef,
        viewerTwitchUserId: input.twitchUserId,
        wantedCardId,
      })
    : null;
  const holderRows = await loadHolders({
    viewerUserId,
    wantedCardId,
    namesAllowed,
    holderUserId,
    page: input.page,
  });

  const target = holderUserId ? holderRows[0] : undefined;
  if (target) {
    const [heldAll, freeRows] = await Promise.all([
      loadHeldCardIds({
        userIds: [target.userId],
        streamerId: input.streamerId,
        viewerUserId,
        wantedCardId,
        limitPerUser: NAMED_HELD_CARDS_LIMIT,
      }),
      read("free-copies", (sql) => sql<Array<{ cardId: string; freeCount: number }>>`
        SELECT uc.card_id AS "cardId",
          (count(*) FILTER (WHERE NOT public.trade_copy_locked(uc.id)))::int AS "freeCount"
        FROM public.user_cards uc
        JOIN public.cards c ON c.id = uc.card_id
        WHERE uc.user_id = ${viewerUserId}::uuid
          AND c.streamer_id = ${input.streamerId}::uuid
          AND c.is_active
          AND c.id <> ${wantedCardId}::uuid
        GROUP BY uc.card_id
      `),
    ]);
    const held = heldAll.get(target.userId) ?? { cardIds: [], total: 0 };
    flow.target = {
      ref: input.holderRef!,
      partner: target.partner,
      heldCards: visibleHeld(held, target.partner).flatMap((cardId) => show(cardId) ?? []),
      candidates: rankOfferCandidates(
        freeRows.map(({ cardId, freeCount }) => ({
          cardId,
          freeCount,
          card: catalog.get(cardId)!.card,
        })),
        new Set(held.cardIds),
        target.partner === null,
      ),
    };
    return flow;
  }

  // 参照が失効した・相手がもう持っていないときは、相手の選択からやり直す。
  const listRows = holderUserId
    ? await loadHolders({ viewerUserId, wantedCardId, namesAllowed, holderUserId: null, page: 1 })
    : holderRows;
  const pageRows = listRows.slice(0, DIRECT_OFFER_HOLDERS_PAGE_SIZE);
  const held = await loadHeldCardIds({
    userIds: pageRows.map((row) => row.userId),
    streamerId: input.streamerId,
    viewerUserId,
    wantedCardId,
    limitPerUser: HOLDER_PREVIEW_CARDS,
  });
  flow.holders = {
    items: await Promise.all(
      pageRows.map(async (row) => ({
        ref: await sealHolderRef({
          holderUserId: row.userId,
          viewerTwitchUserId: input.twitchUserId,
          wantedCardId,
        }),
        partner: row.partner,
        cards: visibleHeld(held.get(row.userId) ?? { cardIds: [], total: 0 }, row.partner).flatMap(
          (cardId) => show(cardId) ?? [],
        ),
      })),
    ),
    page: holderUserId ? 1 : input.page,
    hasMore: listRows.length > DIRECT_OFFER_HOLDERS_PAGE_SIZE,
  };
  return flow;
}

/**
 * 欲しいカードの空きコピーを持つ人。userId はサーバー内だけで使い、画面へは
 * sealHolderRef した参照で渡す。
 *
 * 並びは「閲覧者と欲しいカードごとに固定のハッシュ順」。カードを変えると順番も変わるので、
 * 同じ匿名の人を別のカードの一覧と順番で結び付けられない。入手日時などの手掛かりを出さず、特定の人に
 * オファーが集中しないようにもなる。拘束判定（trade_copy_locked）は1枚ずつ走るので、
 * 先に HOLDER_SCAN_LIMIT 人へ絞ってから評価する。すでに同じカードのオファーを送っている
 * 相手は、作成 RPC が拒否するので出さない。
 */
async function loadHolders(input: {
  viewerUserId: string;
  wantedCardId: string;
  namesAllowed: boolean;
  /** 1人だけを確かめるとき。 */
  holderUserId: string | null;
  page: number;
}): Promise<Array<{ userId: string; partner: DirectOfferPartner }>> {
  const rows = await read("holders", (sql) => sql<
    Array<{ userId: string; displayName: string | null; profileImageUrl: string | null }>
  >`
    WITH scanned AS MATERIALIZED (
      SELECT d.user_id, md5(
        d.user_id::text || ${input.viewerUserId}::text || ${input.wantedCardId}::text
      ) AS sort_key
      FROM (
        SELECT DISTINCT uc.user_id
        FROM public.user_cards uc
        WHERE uc.card_id = ${input.wantedCardId}::uuid
          AND uc.user_id <> ${input.viewerUserId}::uuid
          AND (${input.holderUserId}::uuid IS NULL OR uc.user_id = ${input.holderUserId}::uuid)
      ) d
      ORDER BY 2
      LIMIT ${HOLDER_SCAN_LIMIT}
    )
    SELECT
      h.user_id AS "userId",
      CASE WHEN ${input.namesAllowed}::boolean AND us.show_name
        THEN u.twitch_display_name END AS "displayName",
      CASE WHEN ${input.namesAllowed}::boolean AND us.show_name
        THEN u.twitch_profile_image_url END AS "profileImageUrl"
    FROM scanned h
    JOIN public.users u ON u.id = h.user_id
    LEFT JOIN public.trade_offer_user_settings us ON us.user_id = h.user_id
    WHERE EXISTS (
        SELECT 1 FROM public.user_cards uc
        WHERE uc.user_id = h.user_id
          AND uc.card_id = ${input.wantedCardId}::uuid
          AND NOT public.trade_copy_locked(uc.id)
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.trade_requests r
        WHERE r.requester_user_id = ${input.viewerUserId}::uuid
          AND r.recipient_user_id = h.user_id
          AND r.wanted_card_id = ${input.wantedCardId}::uuid
          AND r.mode = 'offer' AND r.status = 'open'
      )
    ORDER BY h.sort_key
    LIMIT ${DIRECT_OFFER_HOLDERS_PAGE_SIZE + 1}
    OFFSET ${(input.page - 1) * DIRECT_OFFER_HOLDERS_PAGE_SIZE}
  `);
  return rows.map((row) => ({
    userId: row.userId,
    partner: toPartner(row.displayName, row.profileImageUrl),
  }));
}

function toPartner(displayName: string | null, profileImageUrl: string | null): DirectOfferPartner {
  return displayName === null ? null : { displayName, profileImageUrl };
}

/** total は持っている種類数。サーバー内だけで使い、戻り値の DTO には入れない（不変条件3）。 */
type HeldCards = { cardIds: string[]; total: number };

function visibleHeld(held: HeldCards, partner: DirectOfferPartner): string[] {
  return partner ? held.cardIds : held.cardIds.slice(0, anonymousHeldLimit(held.total));
}

/**
 * 各人が持っている有効なカード（種類）。欲しいカードを先頭に、残りは人・閲覧者・欲しい
 * カードごとに固定のハッシュ順で上限まで。欲しいカードを混ぜるのは、別のカードから見た
 * ときに同じ並びが出ると、匿名の同じ人だと分かり、見える分をつなぎ合わせられるため。
 */
async function loadHeldCardIds(input: {
  userIds: readonly string[];
  streamerId: string;
  viewerUserId: string;
  wantedCardId: string;
  limitPerUser: number;
}): Promise<Map<string, HeldCards>> {
  const { userIds, streamerId, viewerUserId, wantedCardId, limitPerUser } = input;
  const held = new Map<string, HeldCards>();
  if (userIds.length === 0) return held;
  const rows = await read("held-cards", (sql) => sql<
    Array<{ userId: string; cardId: string; total: number }>
  >`
    SELECT x.user_id AS "userId", x.card_id AS "cardId", x.total
    FROM (
      SELECT d.user_id, d.card_id, row_number() OVER (
        PARTITION BY d.user_id
        ORDER BY (d.card_id = ${wantedCardId}::uuid) DESC,
          md5(d.card_id::text || d.user_id::text || ${viewerUserId}::text || ${wantedCardId}::text)
      ) AS rn,
      (count(*) OVER (PARTITION BY d.user_id))::int AS total
      FROM (
        SELECT DISTINCT uc.user_id, uc.card_id
        FROM public.user_cards uc
        JOIN public.cards c ON c.id = uc.card_id
        WHERE uc.user_id = ANY (${uuidArray(userIds)}::uuid[])
          AND c.streamer_id = ${streamerId}::uuid
          AND c.is_active
      ) d
    ) x
    WHERE x.rn <= ${limitPerUser}
    ORDER BY x.user_id, x.rn
  `);
  for (const { userId, cardId, total } of rows) {
    held.set(userId, { cardIds: [...(held.get(userId)?.cardIds ?? []), cardId], total });
  }
  return held;
}

type OfferRow = {
  id: string;
  status: string;
  declined: boolean;
  wantedCardId: string | null;
  wantedSnapshot: unknown;
  streamerId: string;
  streamerName: string;
  streamerImageUrl: string | null;
  cardDisplay: string;
  partnerName: string | null;
  partnerImageUrl: string | null;
  chosenPosition: number | null;
  createdAt: string;
  gateOpen: boolean;
  hasFreeCopy: boolean;
  choices: Array<{ position: number; cardId: string | null; snapshot: unknown }> | null;
};

/** 受け取ったオファーと送ったオファー（進行中を先頭に、それぞれ直近50件）。 */
export async function listMyDirectOffers(twitchUserId: string): Promise<{
  received: DirectOfferDto[];
  sent: DirectOfferDto[];
}> {
  const viewerUserId = await resolveUserId(twitchUserId);
  if (!viewerUserId) return { received: [], sent: [] };
  const load = (role: "received" | "sent") =>
    read(`list-${role}`, (sql) => sql<OfferRow[]>`
      SELECT
        r.id, r.status, r.declined_at IS NOT NULL AS declined,
        r.wanted_card_id AS "wantedCardId", r.wanted_card_snapshot AS "wantedSnapshot",
        s.id AS "streamerId", s.twitch_display_name AS "streamerName",
        s.twitch_profile_image_url AS "streamerImageUrl",
        COALESCE(o.card_display, 'number') AS "cardDisplay",
        CASE WHEN COALESCE(o.names_allowed, true) AND us.show_name
          THEN p.twitch_display_name END AS "partnerName",
        CASE WHEN COALESCE(o.names_allowed, true) AND us.show_name
          THEN p.twitch_profile_image_url END AS "partnerImageUrl",
        r.accepted_choice_position AS "chosenPosition",
        to_json(r.created_at) #>> '{}' AS "createdAt",
        (r.status = 'open' AND public.trade_direct_offer_gate(r.wanted_card_id) IS NULL) AS "gateOpen",
        (r.status = 'open' AND r.recipient_user_id = ${viewerUserId}::uuid AND EXISTS (
          SELECT 1 FROM public.user_cards uc
          WHERE uc.user_id = ${viewerUserId}::uuid
            AND uc.card_id = r.wanted_card_id
            AND NOT public.trade_copy_locked(uc.id)
        )) AS "hasFreeCopy",
        (
          SELECT jsonb_agg(
            jsonb_build_object('position', c.position, 'cardId', c.card_id, 'snapshot', c.card_snapshot)
            ORDER BY c.position
          )
          FROM public.trade_request_choices c WHERE c.request_id = r.id
        ) AS choices
      FROM public.trade_requests r
      JOIN public.streamers s ON s.id = r.wanted_streamer_id
      LEFT JOIN public.trade_offer_streamer_settings o ON o.streamer_id = s.id
      JOIN public.users p ON p.id = CASE WHEN ${role === "received"}::boolean
        THEN r.requester_user_id ELSE r.recipient_user_id END
      LEFT JOIN public.trade_offer_user_settings us ON us.user_id = p.id
      WHERE r.mode = 'offer'
        AND ((${role === "received"}::boolean AND r.recipient_user_id = ${viewerUserId}::uuid)
          OR (${role === "sent"}::boolean AND r.requester_user_id = ${viewerUserId}::uuid))
      ORDER BY (r.status = 'open') DESC, r.created_at DESC, r.id DESC
      LIMIT ${OFFER_LIST_LIMIT}
    `);
  const [received, sent] = await Promise.all([load("received"), load("sent")]);
  const catalog = await loadCatalog(
    [...new Set([...received, ...sent].map((row) => row.streamerId))],
    viewerUserId,
  );
  const toDto = (row: OfferRow, role: "received" | "sent"): DirectOfferDto => {
    const display = parseOfferCardDisplay(row.cardDisplay);
    // カード定義が削除されていたらスナップショットを使う。所持は証明できないので伏せる側に倒す。
    const show = (cardId: string | null, snapshot: unknown): DirectOfferCard => {
      const entry = cardId ? catalog.get(cardId) : undefined;
      return entry
        ? maskOfferCard(entry.card, entry.row.owned, display)
        : maskOfferCard({ ...normalizeSnapshot(snapshot), cardId: null }, false, display);
    };
    return {
      id: row.id,
      role,
      status: row.declined
        ? "declined"
        : row.status === "open" || row.status === "completed"
          ? row.status
          : "cancelled",
      partner: toPartner(row.partnerName, row.partnerImageUrl),
      streamer: {
        id: row.streamerId,
        displayName: row.streamerName,
        profileImageUrl: row.streamerImageUrl,
      },
      wantedCard: show(row.wantedCardId, row.wantedSnapshot),
      choices: (row.choices ?? []).map((choice) => ({
        position: choice.position,
        card: show(choice.cardId, choice.snapshot),
        chosen: row.status === "completed" && choice.position === row.chosenPosition,
        usable: Boolean(choice.cardId && catalog.get(choice.cardId)?.row.isActive),
      })),
      acceptState: !row.gateOpen ? "unavailable" : row.hasFreeCopy ? "ok" : "no_free_copy",
      createdAt: row.createdAt,
    };
  };
  return {
    received: received.map((row) => toDto(row, "received")),
    sent: sent.map((row) => toDto(row, "sent")),
  };
}

/** 返事を待っている受信オファーの件数（ハブのタブのバッジ）。 */
export async function countPendingDirectOffers(twitchUserId: string): Promise<number> {
  const rows = await read("pending-count", (sql) => sql<Array<{ count: number }>>`
    SELECT count(*)::int AS count
    FROM public.trade_requests r
    JOIN public.users u ON u.id = r.recipient_user_id
    WHERE u.twitch_user_id = ${twitchUserId} AND r.mode = 'offer' AND r.status = 'open'
  `);
  return rows[0]?.count ?? 0;
}

// -----------------------------------------------------------------------------
// 設定
// -----------------------------------------------------------------------------

export async function getDirectOfferStreamerSettings(
  streamerId: string,
): Promise<DirectOfferStreamerSettings> {
  const [row] = await read("streamer-settings", (sql) => sql<
    Array<{ enabled: boolean; cardDisplay: string; namesAllowed: boolean }>
  >`
    SELECT enabled, card_display AS "cardDisplay", names_allowed AS "namesAllowed"
    FROM public.trade_offer_streamer_settings WHERE streamer_id = ${streamerId}::uuid
  `);
  return row
    ? { ...row, cardDisplay: parseOfferCardDisplay(row.cardDisplay) }
    : { enabled: false, cardDisplay: "number", namesAllowed: true };
}

/** 配信者はセッションから解決する。配信者行が無ければ false。 */
export async function saveDirectOfferStreamerSettings(
  twitchUserId: string,
  settings: DirectOfferStreamerSettings,
): Promise<boolean> {
  const rows = await read("save-streamer-settings", (sql) => sql<Array<{ streamer_id: string }>>`
    INSERT INTO public.trade_offer_streamer_settings (streamer_id, enabled, card_display, names_allowed)
    SELECT s.id, ${settings.enabled}::boolean, ${settings.cardDisplay}::text, ${settings.namesAllowed}::boolean
    FROM public.streamers s WHERE s.twitch_user_id = ${twitchUserId}
    ON CONFLICT (streamer_id) DO UPDATE SET
      enabled = EXCLUDED.enabled,
      card_display = EXCLUDED.card_display,
      names_allowed = EXCLUDED.names_allowed
    RETURNING streamer_id
  `);
  return rows.length > 0;
}

export async function getDirectOfferShowName(twitchUserId: string): Promise<boolean> {
  const rows = await read("user-settings", (sql) => sql<Array<{ showName: boolean }>>`
    SELECT us.show_name AS "showName"
    FROM public.trade_offer_user_settings us
    JOIN public.users u ON u.id = us.user_id
    WHERE u.twitch_user_id = ${twitchUserId}
  `);
  return rows[0]?.showName === true;
}

export async function saveDirectOfferShowName(
  twitchUserId: string,
  showName: boolean,
): Promise<boolean> {
  const rows = await read("save-user-settings", (sql) => sql<Array<{ user_id: string }>>`
    INSERT INTO public.trade_offer_user_settings (user_id, show_name)
    SELECT u.id, ${showName}::boolean FROM public.users u WHERE u.twitch_user_id = ${twitchUserId}
    ON CONFLICT (user_id) DO UPDATE SET show_name = EXCLUDED.show_name
    RETURNING user_id
  `);
  return rows.length > 0;
}

// -----------------------------------------------------------------------------
// 書き込み RPC
// -----------------------------------------------------------------------------

export type DirectOfferResult = { ok: true; offerId: string } | { ok: false; code: DirectOfferErrorCode };

const RPC_ERROR_CODES: Record<string, DirectOfferErrorCode> = {
  USER_NOT_FOUND: "UNAUTHORIZED",
  INVALID_REQUEST: "INVALID_REQUEST",
  SELF_ACCEPT_FORBIDDEN: "INVALID_REQUEST",
  SAME_CARD: "TRADE_SAME_CARD",
  CARD_NOT_OWNED: "TRADE_CARD_NOT_OWNED",
  NOT_ENOUGH_CARDS: "TRADE_NOT_ENOUGH_CARDS",
  OFFERED_CARD_INACTIVE: "TRADE_OFFERED_CARD_INACTIVE",
  WANTED_CARD_UNAVAILABLE: "TRADE_WANTED_CARD_UNAVAILABLE",
  WANTED_CARD_NOT_WANTABLE: "TRADE_WANTED_CARD_NOT_WANTABLE",
  WANTED_CARD_NOT_ALLOWED_FOR_OFFERED: "TRADE_WANTED_CARD_NOT_ALLOWED_FOR_OFFERED",
  TRADE_DISABLED: "DIRECT_OFFER_DISABLED",
  RECIPIENT_NOT_HOLDING: "DIRECT_OFFER_RECIPIENT_UNAVAILABLE",
  REQUEST_LIMIT: "DIRECT_OFFER_LIMIT",
  ALREADY_OFFERED: "DIRECT_OFFER_ALREADY_SENT",
  REQUEST_ID_CONFLICT: "DIRECT_OFFER_CONFLICT",
  REQUEST_NOT_FOUND: "DIRECT_OFFER_NOT_FOUND",
  REQUEST_NOT_OPEN: "DIRECT_OFFER_NOT_OPEN",
  REQUEST_INVALID: "DIRECT_OFFER_UNAVAILABLE",
};

/**
 * RPC を1回呼ぶ。デッドロック（40P01）は同じ引数のまま1回だけ再試行する（募集・出品と
 * 同じ方針。冪等キーと状態検査があるので二重には成立しない）。
 */
async function callOfferRpc(
  offerId: string | null,
  query: (sql: SqlClient) => Promise<ReadonlyArray<{ result: unknown }>>,
): Promise<DirectOfferResult> {
  const attempt = async (): Promise<DirectOfferResult> => {
    const { sql } = await getDb();
    const raw = (await query(sql))[0]?.result as
      | { success?: unknown; error?: unknown; offerId?: unknown }
      | undefined;
    if (raw?.success === true) {
      const id = typeof raw.offerId === "string" ? raw.offerId : offerId;
      if (id) return { ok: true, offerId: id };
    }
    const code = typeof raw?.error === "string" ? RPC_ERROR_CODES[raw.error] : undefined;
    // 未知の応答を成功にも業務エラーにも読み替えない（500 にして記録する）。
    if (!code) throw new Error("trade direct offer: RPC returned an invalid response");
    return { ok: false, code };
  };
  try {
    try {
      return await attempt();
    } catch (error) {
      if (getSqlState(error) !== "40P01") throw error;
      await waitForTradeRetry(Math.floor(Math.random() * 51));
      return await attempt();
    }
  } catch (error) {
    if (getSqlState(error) === "40P01") return { ok: false, code: "TRADE_BUSY" };
    if (isDirectOfferSchemaMissing(error)) return { ok: false, code: "DIRECT_OFFER_NOT_READY" };
    throw error;
  }
}

export async function createDirectOffer(input: {
  twitchUserId: string;
  holderRef: string;
  wantedCardId: string;
  choiceCardIds: readonly string[];
  requestId: string;
}): Promise<DirectOfferResult> {
  if (
    !isCanonicalUuid(input.wantedCardId)
    || !isCanonicalUuid(input.requestId)
    || input.choiceCardIds.length < 1
    || input.choiceCardIds.length > TRADE_REQUEST_MAX_CHOICES
    || !input.choiceCardIds.every((id) => isCanonicalUuid(id))
  ) {
    return { ok: false, code: "INVALID_REQUEST" };
  }
  const recipientUserId = await openHolderRef({
    ref: input.holderRef,
    viewerTwitchUserId: input.twitchUserId,
    wantedCardId: input.wantedCardId,
  });
  if (!recipientUserId) return { ok: false, code: "DIRECT_OFFER_RECIPIENT_UNAVAILABLE" };
  return callOfferRpc(null, (sql) => sql<Array<{ result: unknown }>>`
    SELECT public.create_trade_direct_offer(
      ${input.twitchUserId}::text, ${recipientUserId}::uuid, ${input.wantedCardId}::uuid,
      ${uuidArray(input.choiceCardIds)}::uuid[], ${input.requestId}::uuid
    ) AS result
  `);
}

export async function acceptDirectOffer(input: {
  twitchUserId: string;
  offerId: string;
  position: number;
  requestId: string;
}): Promise<DirectOfferResult> {
  return callOfferRpc(input.offerId, (sql) => sql<Array<{ result: unknown }>>`
    SELECT public.accept_trade_direct_offer(
      ${input.twitchUserId}::text, ${input.offerId}::uuid,
      ${input.requestId}::uuid, ${input.position}::smallint
    ) AS result
  `);
}

export async function declineDirectOffer(input: {
  twitchUserId: string;
  offerId: string;
}): Promise<DirectOfferResult> {
  return callOfferRpc(input.offerId, (sql) => sql<Array<{ result: unknown }>>`
    SELECT public.decline_trade_direct_offer(
      ${input.twitchUserId}::text, ${input.offerId}::uuid
    ) AS result
  `);
}

/** 送り手の取消。募集と同じ RPC（所有者と open の検査が同じで、候補の拘束も解ける）。 */
export async function cancelDirectOffer(input: {
  twitchUserId: string;
  offerId: string;
}): Promise<DirectOfferResult> {
  return callOfferRpc(input.offerId, (sql) => sql<Array<{ result: unknown }>>`
    SELECT public.cancel_trade_request(
      ${input.twitchUserId}::text, ${input.offerId}::uuid
    ) AS result
  `);
}
