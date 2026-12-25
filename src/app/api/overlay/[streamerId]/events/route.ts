import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, gt, or } from "drizzle-orm";
import { handleApiError, handleDatabaseError } from "@/lib/error-handler";
import {
  checkRateLimit,
  getRateLimitIdentifier,
  rateLimits,
  retryAfterSeconds,
} from "@/lib/rate-limit";
import { ERROR_MESSAGES } from "@/lib/constants";
import type { Rarity } from "@/types/database";
import type { ApiRateLimitResponse } from "@/types/api";
import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import { readCardAnimationDurations } from "@/lib/card-animation-duration";
import { readCardSounds } from "@/lib/card-sound";
import {
  gachaHistory as gachaHistoryTable,
  cards as cardsTable,
} from "@/lib/db/schema";
import {
  buildPollingRealtimeEvents,
  isValidOverlayHistoryId,
  isValidStreamerId,
} from "@/lib/overlay-realtime/contract";
import { resolveOverlayRealtimeConfigVersion } from "@/lib/overlay-realtime/resolve-config";
import { getOverlayDemoEvent } from "@/lib/overlay/demo-event-store";
import { reportOverlayPollingPresence } from "@/lib/overlay-realtime/polling-presence";
import { normalizeOverlayHistoryTimestamp } from "@/lib/overlay-history-cursor";

// A redemption produces at most 15 rows. The larger bounded page keeps one
// batch together and gives gap recovery headroom without an unbounded query.
const OVERLAY_EVENT_ROW_LIMIT = 100;

interface RouteParams {
  params: Promise<{ streamerId: string }>;
}

interface OverlayHistoryCard {
  id: string;
  name: string;
  description: string | null;
  image_url: string | null;
  // #899: 余白（fit）モードの余白色
  image_padding_color?: string | null;
  // #1025: GIF アニメーション 1 ループ分の総時間（ミリ秒）。NULL = 延長情報なし。
  // デプロイ窓（migration 未適用）では列が読めないためキー自体を省略する。
  animation_duration_ms?: number | null;
  // #809: カード単位の音声。有効な設定があるときだけキーを出す
  sound_url?: string;
  sound_volume?: number;
  rarity: Rarity;
}

interface OverlayHistoryRow {
  id: string;
  event_id: string | null;
  redeemed_at: string;
  user_twitch_username: string | null;
  reward_id: string | null;
  card: OverlayHistoryCard | null;
}

/**
 * Read the authoritative PlanetScale history in stable `(redeemed_at, id)`
 * order. The ID tie-breaker is required because all rows in a multi-draw can
 * share one timestamp; advancing by time alone would skip a split page.
 *
 * #954: 以前は image_padding_color を明示 select に追加すると当該列が migration
 * 未適用の環境でこのポーリングエンドポイントが丸ごと失敗するため、「まず新列
 * 込みで試す→42703 検知時に列を落として再試行する」deploy-window フォールバック
 * （#899 PR #903）を持っていたが、#834 (PR #953) と同じ手順で PlanetScale 本番・
 * preview の information_schema.columns 実測により image_padding_color の実在を
 * 確認したため撤去した（Issue #954）。常に列を含む単一経路。
 */
async function getOverlayHistoryRows(
  streamerId: string,
  since: string,
  afterId: string | null
): Promise<OverlayHistoryRow[]> {
  const loadRows = async () => {
    const { db } = await getDb();
    const rows = await db
      .select({
        id: gachaHistoryTable.id,
        event_id: gachaHistoryTable.event_id,
        redeemed_at: gachaHistoryTable.redeemed_at,
        user_twitch_username: gachaHistoryTable.user_twitch_username,
        reward_id: gachaHistoryTable.reward_id,
        card_id: cardsTable.id,
        card_name: cardsTable.name,
        card_description: cardsTable.description,
        card_image_url: cardsTable.image_url,
        card_image_padding_color: cardsTable.image_padding_color,
        card_rarity: cardsTable.rarity,
      })
      .from(gachaHistoryTable)
      .leftJoin(cardsTable, eq(gachaHistoryTable.card_id, cardsTable.id))
      .where(
        and(
          eq(gachaHistoryTable.streamer_id, streamerId),
          afterId
            ? or(
                gt(gachaHistoryTable.redeemed_at, since),
                and(
                  eq(gachaHistoryTable.redeemed_at, since),
                  gt(gachaHistoryTable.id, afterId)
                )
              )
            : gt(gachaHistoryTable.redeemed_at, since)
        )
      )
      .orderBy(
        asc(gachaHistoryTable.redeemed_at),
        asc(gachaHistoryTable.id)
      )
      .limit(OVERLAY_EVENT_ROW_LIMIT);

    return rows.map((row): OverlayHistoryRow => ({
      id: row.id,
      event_id: row.event_id,
      // The SQL `gt(redeemed_at, since)` predicate excludes NULL. Drizzle
      // retains schema nullability in the result type, so narrow the proven
      // query invariant at this single conversion boundary.
      redeemed_at: row.redeemed_at as string,
      user_twitch_username: row.user_twitch_username,
      reward_id: row.reward_id,
      card:
        row.card_id === null
          ? null
          : {
              id: row.card_id,
              name: row.card_name as string,
              description: row.card_description,
              image_url: row.card_image_url,
              image_padding_color: row.card_image_padding_color,
              rarity: row.card_rarity as Rarity,
            },
    }));
  };

  // This endpoint polls every three seconds. One retry covers brief database
  // failures without allowing a large request backlog during an outage.
  const retryOptions = { idempotent: true, maxRetries: 1 } as const;
  // getDb belongs inside the retry callback so connection acquisition and
  // the idempotent SELECT share the same bounded retry policy.
  const rows = await withDbRetry(loadRows, "overlayEvents", retryOptions);

  // #1025: animation_duration_ms は cards 本体の Drizzle 定義に無い列のため
  // （schema.ts の cardAnimationDuration 参照）JOIN へは混ぜず、表示された
  // カード id 束だけを別クエリで引いて合成する。行が無い poll（大半）では
  // 追加クエリは走らない。デプロイ窓では空 Map でキー省略 = 延長情報なし。
  const cardIds = rows.flatMap((row) => (row.card ? [row.card.id] : []));
  if (cardIds.length > 0) {
    const durations = await readCardAnimationDurations(cardIds);
    // #809: カード音声も狭い定義列のため同じ id 束で一度だけ読み、
    // 有効な URL があるときだけキーを出す（デプロイ窓では空 Map に縮退）。
    const sounds = await readCardSounds(cardIds);
    for (const row of rows) {
      // null（非GIF・静止画）ではキー自体を付けない: realtime contract と同じく
      // 省略と null を同義（固定秒数）にして payload を小さく保つ
      const duration = row.card ? durations.get(row.card.id) : undefined;
      if (row.card && typeof duration === "number" && duration > 0) {
        row.card.animation_duration_ms = duration;
      }
      if (!row.card) continue;
      const setting = sounds.get(row.card.id);
      if (!setting?.sound_url) continue;
      row.card.sound_url = setting.sound_url;
      if (typeof setting.sound_volume === "number") {
        row.card.sound_volume = setting.sound_volume;
      }
    }
  }
  return rows;
}

/**
 * Public gap-recovery transport for OBS overlays.
 *
 * Durable Objects WebSockets provide the primary low-latency delivery path;
 * this endpoint always reads committed PlanetScale history so reconnects and
 * the polling-only kill switch cannot lose a draw.
 */
export async function GET(
  request: NextRequest,
  { params }: RouteParams
): Promise<NextResponse> {
  try {
    const { streamerId } = await params;
    if (!isValidStreamerId(streamerId)) {
      return NextResponse.json(
        { error: "Invalid streamer ID" },
        { status: 400 }
      );
    }

    const { searchParams } = new URL(request.url);
    const since = normalizeOverlayHistoryTimestamp(searchParams.get("since"));
    if (!since) {
      return NextResponse.json(
        { error: "Invalid since parameter" },
        { status: 400 }
      );
    }
    const demoSinceParam = searchParams.get("demoSince");
    const demoSince = demoSinceParam
      ? normalizeOverlayHistoryTimestamp(demoSinceParam)
      : null;
    if (demoSinceParam && !demoSince) {
      return NextResponse.json(
        { error: "Invalid demoSince parameter" },
        { status: 400 }
      );
    }

    const afterIdParam = searchParams.get("afterId");
    const afterId =
      afterIdParam && isValidOverlayHistoryId(afterIdParam) ? afterIdParam : null;
    if (afterIdParam && !afterId) {
      return NextResponse.json(
        { error: "Invalid afterId parameter" },
        { status: 400 }
      );
    }
    const wantsRealtimeV1 = searchParams.get("contract") === "v1";

    const identifier = await getRateLimitIdentifier(request);
    const rateLimitResult = await checkRateLimit(
      rateLimits.overlayEventsGet,
      identifier
    );
    if (!rateLimitResult.success) {
      return NextResponse.json<ApiRateLimitResponse>(
        {
          error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED,
          retryAfter: retryAfterSeconds(rateLimitResult.reset),
        },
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

    // Only new authenticated clients attach this header, at most every five
    // minutes. Register the best-effort binding task after the existing rate
    // limit, without delaying history on the presence registry's response.
    await reportOverlayPollingPresence(streamerId, request.headers.get("x-twica-presence"));

    // Start the optional KV read together with the PlanetScale query. Awaiting
    // them serially would add KV latency to every active overlay even though
    // the two stores and their cursors are independent.
    const demoEventPromise = demoSince
      ? getOverlayDemoEvent(streamerId, demoSince).catch(() => null)
      : Promise.resolve(null);

    let overlayHistoryRows: OverlayHistoryRow[];
    let demoEvent: Awaited<ReturnType<typeof getOverlayDemoEvent>>;
    try {
      [overlayHistoryRows, demoEvent] = await Promise.all([
        getOverlayHistoryRows(streamerId, since, afterId),
        demoEventPromise,
      ]);
    } catch (error) {
      return handleDatabaseError(error, "Overlay Events API");
    }

    const events = overlayHistoryRows
      .map((row) => {
        if (!row.card) return null;
        return {
          id: row.id,
          eventId: row.event_id,
          redeemedAt: row.redeemed_at,
          userTwitchUsername: row.user_twitch_username ?? "Unknown",
          rewardId: row.reward_id,
          card: row.card,
        };
      })
      .filter((event): event is NonNullable<typeof event> => event !== null);

    // Demo delivery is best-effort, unlike committed history. It shares this
    // response to eliminate the former always-on `/demo-events` request, but a
    // transient KV outage must never make PlanetScale gap recovery fail. The
    // independent demo cursor also prevents an operator test from advancing
    // the authoritative `(redeemed_at, history_id)` business cursor.
    // Advance by the last database row, including a defensive left-join miss.
    // Using the filtered display list could otherwise query the same tail row
    // forever and prevent later committed rows from being reached.
    const lastHistoryRow =
      overlayHistoryRows[overlayHistoryRows.length - 1] ?? null;
    // Never expose the database driver's signed-offset/microsecond wire value
    // as the next public cursor. A canonical UTC cursor avoids query-string
    // plus-sign ambiguity on every later OBS poll even if an intermediary
    // applies form-decoding semantics. The row already passed through the
    // same database timestamp contract used by the query predicate, so a
    // normalization failure indicates a server-side invariant violation.
    const normalizedNextCursor = lastHistoryRow
      ? normalizeOverlayHistoryTimestamp(lastHistoryRow.redeemed_at)
      : null;
    if (lastHistoryRow && !normalizedNextCursor) {
      throw new Error("Invalid redeemed_at value returned by the database");
    }

    return NextResponse.json({
      // Existing OBS pages retain the legacy row shape. New controllers opt
      // into V1 to avoid returning duplicate card payloads during rollout.
      ...(wantsRealtimeV1
        ? { realtimeEvents: buildPollingRealtimeEvents(streamerId, events) }
        : { events }),
      nextCursor: lastHistoryRow
        ? {
            redeemedAt: normalizedNextCursor,
            historyId: lastHistoryRow.id,
          }
        : null,
      ...(demoSince ? { demoEvent } : {}),
      overlayVersion: process.env.NEXT_PUBLIC_OVERLAY_VERSION ?? "dev",
      // Rollout/rollback signal carried on a request the overlay already makes.
      //
      // Polling-only/disconnected overlays already call this endpoint, so they
      // can learn a transport change from the same response without a second
      // config request. A healthy DO connection performs history recovery only
      // at startup/reconnect or after a sequence gap; its room notice and the
      // infrequent reconciliation covers steady-state changes and gapless
      // post-commit publish failures.
      //
      // Computed through the shared resolver so this value can never disagree
      // with what the config endpoint would return.
      realtimeConfigVersion: resolveOverlayRealtimeConfigVersion(streamerId),
    });
  } catch (error) {
    return handleApiError(error, "Overlay Events API");
  }
}