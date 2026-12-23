// -----------------------------------------------------------------------------
// 交換の実行(サーバー専用)。execute_card_exchange RPC の呼び出し。
// 設計の正本: tasks/plans/card-exchange-shop.md §4.3 / §5.3 / §7。
//
// 所有権の移動・在庫・ロック・冪等性はすべて RPC が1トランザクションで行う。ここは
// 引数を渡すことと、結果を確かめることと、デッドロックの再試行だけを担う。
// -----------------------------------------------------------------------------

import { eq } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { getSqlState } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { cardExchangeRules as rulesTable } from "@/lib/db/schema";
import { waitForTradeRetry } from "@/lib/trade";

import { isCardExchangeRpcError, type CardExchangeRpcError } from "./errors";
import {
  buildCardExchangeMosaicImageUrl,
  maskMosaicSuccessOutputCard,
} from "./mosaic";
import { asJsonRecord, parseConsumedItems, parseSnapshotCard } from "./snapshot";
import type { CardExchangeRequest } from "./validation";
import type { CardExchangeSuccess } from "./viewer-types";

export type CardExchangeOutcome =
  | { kind: "ok"; result: CardExchangeSuccess }
  /** RPC が業務上の理由で拒否した。何も書かれていない。 */
  | { kind: "rejected"; code: CardExchangeRpcError; remaining?: number }
  /** 再試行してもデッドロックになった。トランザクションは巻き戻っている。 */
  | { kind: "busy" };

/**
 * RPC の戻り値を確かめる。知らないコードや欠けた項目は例外にする(API は 500)。
 * 壊れた応答を成功として画面に返さないため。
 */
function parseRpcResult(value: unknown): CardExchangeOutcome {
  const record = asJsonRecord(value);
  if (record?.success === false) {
    if (!isCardExchangeRpcError(record.error)) {
      throw new Error(`execute_card_exchange returned an unknown error: ${String(record.error)}`);
    }
    return {
      kind: "rejected",
      code: record.error,
      // OUTPUT_SOLD_OUT だけが残りの在庫を添える。
      ...(typeof record.remaining === "number" ? { remaining: record.remaining } : {}),
    };
  }

  const outputCard = parseSnapshotCard(record?.outputCard);
  const consumedItems = parseConsumedItems(record?.consumedItems);
  if (
    record?.success !== true
    || typeof record.transactionId !== "string"
    || typeof record.sets !== "number"
    || typeof record.grantedCount !== "number"
    || !outputCard
    || !consumedItems
  ) {
    throw new Error("execute_card_exchange returned an invalid response");
  }
  return {
    kind: "ok",
    result: {
      success: true,
      transactionId: record.transactionId,
      sets: record.sets,
      grantedCount: record.grantedCount,
      outputCard,
      consumedItems,
      idempotentReplay: record.idempotentReplay === true,
    },
  };
}

async function callExecuteCardExchange(
  twitchUserId: string,
  request: CardExchangeRequest,
): Promise<unknown> {
  const { sql: query } = await getDb();
  const { expected, items } = request;
  // 本番の postgres.js は fetch_types:false で JS の配列をバインドできない。配列は
  // PostgreSQL の配列リテラルの文字列にして渡し、サーバー側でキャストする。中身は
  // 解析済みの UUID と整数だけで、値はプレースホルダー経由(文字列連結で SQL は作らない)。
  const cardIds = `{${items.map((item) => item.cardId).join(",")}}`;
  const quantities = `{${items.map((item) => item.quantity).join(",")}}`;
  const rows = await query<Array<{ result: unknown }>>`
      SELECT public.execute_card_exchange(
        ${twitchUserId}::text,
        ${request.ruleId}::uuid,
        ${expected.ruleType}::text,
        ${expected.inputRarity}::text,
        ${expected.inputCardId}::uuid,
        ${expected.inputQuantity}::smallint,
        ${expected.outputCardId}::uuid,
        ${expected.outputQuantity}::smallint,
        ${cardIds}::text::uuid[],
        ${quantities}::text::smallint[],
        ${request.requestId}::uuid
      ) AS result
    `;
  return rows[0]?.result;
}

/**
 * URL の配信者とは別の配信者のルールか。
 *
 * RPC はルール id だけで引き、URL の streamerId を知らないので、ここで確かめる。
 * ルールが見つからない場合は false を返して RPC に任せる。RPC は冪等リプレイを
 * ルールより先に判定するので、ここで「無い」と返すと、交換が成立した後にルールが
 * 削除された場合の再送が、成功ではなく失敗になってしまう。
 * ルールの streamer_id は id ごとに不変(DB トリガー)なので、確認と RPC の間の競合は無い。
 */
async function ruleBelongsToAnotherStreamer(ruleId: string, streamerId: string): Promise<boolean> {
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb();
      return db
        .select({ streamerId: rulesTable.streamer_id })
        .from(rulesTable)
        .where(eq(rulesTable.id, ruleId))
        .limit(1);
    },
    "card-exchange:rule-owner",
    { idempotent: true },
  );
  return rows.length > 0 && rows[0].streamerId !== streamerId;
}

/**
 * 交換成功応答の受け取りカードも、モザイク対象集合(有効ルールの受け取りカードの
 * mosaic_output と、カード個別ルールの入力カードの mosaic_input の和集合)に入って
 * いて未所持の視聴者には元画像 URL を返さない。成功直後の通常経路では受け取りコピーを
 * 付与済みなので所持扱いになるが、同じ requestId の再送(冪等リプレイ)は交換時点の
 * スナップショットを返すため、その後にコピーを失っていると未所持のまま元 URL が
 * 返りうる。画面はこの応答の imageUrl を使わないが、API 応答に元 URL を一切含めない
 * ためここで確認する。受け取りカードが別ルールの入力カードとして対象になっている
 * 場合も、同じ集合で隠す(maskMosaicSuccessOutputCard が共通の集合を作る)。
 */
async function maskOutputCardForViewer(
  outcome: CardExchangeOutcome,
  input: { twitchUserId: string; streamerId: string },
): Promise<CardExchangeOutcome> {
  if (outcome.kind !== "ok") return outcome;
  const outputCard = outcome.result.outputCard;
  try {
    const result = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return maskMosaicSuccessOutputCard({
          db,
          streamerId: input.streamerId,
          twitchUserId: input.twitchUserId,
          result: outcome.result,
        });
      },
      "card-exchange:mask-output",
      { idempotent: true },
    );
    return { ...outcome, result };
  } catch {
    // DB 障害でモザイク対象や所持を確認できないときは、元画像 URL を返さない側へ倒す
    // (fail-closed)。交換自体は確定済みなので成功のまま返し、画像だけモザイク URL にする。
    if (!outputCard.imageUrl) return outcome;
    const imageUrl = await buildCardExchangeMosaicImageUrl(
      input.streamerId,
      outputCard.id,
      outputCard.imageUrl,
    );
    return {
      ...outcome,
      result: {
        ...outcome.result,
        outputCard: { ...outputCard, imageUrl, mosaic: true },
      },
    };
  }
}

/**
 * 交換を実行する。
 *
 * 40P01(同じコピーに触るトレードや、入力カードの削除とのデッドロック)は、同じ
 * requestId で1回だけ再試行し、2回目も 40P01 なら busy を返す(trade-auction.ts と
 * 同じ方針。withDbRetry は 40P01 を再試行しない)。RPC は requestId で冪等なので、
 * 再試行しても交換は多くても1回分になる。
 *
 * RPC は withDbRetry で包まない。接続断で結果が分からない場合は画面が同じ requestId で
 * 再送し、成立していれば前回の結果が返る。
 */
export async function executeCardExchange(input: {
  twitchUserId: string;
  streamerId: string;
  request: CardExchangeRequest;
}): Promise<CardExchangeOutcome> {
  const { twitchUserId, streamerId, request } = input;
  if (await ruleBelongsToAnotherStreamer(request.ruleId, streamerId)) {
    return { kind: "rejected", code: "RULE_NOT_FOUND" };
  }

  let result: unknown;
  try {
    result = await callExecuteCardExchange(twitchUserId, request);
  } catch (error) {
    if (getSqlState(error) !== "40P01") throw error;
    // 短い full jitter。再試行は1回だけ(続くなら利用者に返す)。
    await waitForTradeRetry(Math.floor(Math.random() * 51));
    try {
      result = await callExecuteCardExchange(twitchUserId, request);
    } catch (retryError) {
      if (getSqlState(retryError) === "40P01") return { kind: "busy" };
      throw retryError;
    }
  }
  return maskOutputCardForViewer(parseRpcResult(result), { twitchUserId, streamerId });
}
