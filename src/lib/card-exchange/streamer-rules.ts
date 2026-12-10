// -----------------------------------------------------------------------------
// 公式交換所のルールの読み書き(配信者側。サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §3.1 / §4.1.1 / §5.1 / §6.1。
//
// このファイルが担うのは次の3つ:
//   1. 配信者の設定画面の初期値(getCardExchangeRuleSettings)
//   2. 保存 API 用の差分更新(saveCardExchangeRules)
//   3. カード編集画面の注記用の「交換所の入力に使っているカード」の一覧
//      (listCardExchangeInputCardIds)
//
// 検証と差分の組み立ては validation.ts の純関数に任せ、ここは DB の現状を読んで
// 渡すことと、決まった順序で書くことだけを行う。同じ規則は DB のトリガー・CHECK・
// partial UNIQUE にもある(最後の砦)。
//
// DB アクセスは Drizzle のクエリビルダー経由にする。本番の postgres.js は
// fetch_types:false(src/lib/db/client.ts)で配列のバインドと array_agg の結果が
// 壊れるため、`inArray`(個別のバインド値へ展開される)と行単位の読み取りだけを使う
// (trade-wanted-restrictions.ts と同じ理由)。
// -----------------------------------------------------------------------------

import { and, asc, count, eq, inArray, isNotNull, sql } from "drizzle-orm";

import { RARITIES } from "@/lib/constants";
import { getDb } from "@/lib/db/client";
import { isPgMissingTableError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import {
  cardExchangeRules as rulesTable,
  cards as cardsTable,
  packCompletionRewards as rewardsTable,
  streamers as streamersTable,
  userCards as userCardsTable,
} from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";

import { mapCardExchangeSaveDbError, type CardExchangeSaveDbError } from "./errors";
import {
  planCardExchangeRulesSave,
  type CardExchangeRuleDraft,
  type CardExchangeSavePlanResult,
  type CardExchangeStoredRule,
} from "./validation";

type Db = Awaited<ReturnType<typeof getDb>>["db"];
/** 通常の接続とトランザクションのどちらからでも読めるようにするための型。 */
type DbExecutor = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/** 設定画面のカード選択肢と、行ごとの警告の判定に使う情報。 */
export type CardExchangeSettingsCard = {
  id: string;
  name: string;
  rarity: string;
  isActive: boolean;
  /** null = 発行上限なし。上限があるカードは交換に出せない(D1)。 */
  maxIssuanceCount: number | null;
  /** 上限があるカードの残り在庫(上限 - 現在の所有数。0 未満にはしない)。上限なしは null。 */
  remainingStock: number | null;
  /** パックコンプ報酬のカード。受け取りカードにできない(設計書 §3.1)。 */
  isCompletionReward: boolean;
};

export type CardExchangeRuleSettings = {
  /** 配信者の全カード(無効カードを含む。受け取りカードにも入力にも使えるため。D3)。 */
  cards: CardExchangeSettingsCard[];
  rules: CardExchangeStoredRule[];
  /** レアリティ別ルールで選べるレアリティ(既定 4 種 + custom_rarities)。 */
  rarities: string[];
};

/**
 * 配信者のレアリティ一覧。作り方は dashboard-data.ts の getStreamerCollectionSettings と
 * 同じ(既定の後ろにカスタム、重複は1つに畳む)。
 */
function rarityList(customRarities: unknown): string[] {
  const custom = Array.isArray(customRarities)
    ? customRarities.filter((value): value is string => typeof value === "string")
    : [];
  return [...new Set<string>([...RARITIES.map((rarity) => rarity.value), ...custom])];
}

/**
 * 配信者の保存済みルール(全件)。並びは作成順。保存では行ごとに clock_timestamp() を
 * 入れるので、画面で追加した順がそのまま残る(id は同時刻だった場合の決定用)。
 */
async function selectRules(executor: DbExecutor, streamerId: string): Promise<CardExchangeStoredRule[]> {
  const rows = await executor
    .select({
      id: rulesTable.id,
      ruleType: rulesTable.rule_type,
      inputRarity: rulesTable.input_rarity,
      inputCardId: rulesTable.input_card_id,
      inputQuantity: rulesTable.input_quantity,
      outputCardId: rulesTable.output_card_id,
      outputQuantity: rulesTable.output_quantity,
      enabled: rulesTable.enabled,
    })
    .from(rulesTable)
    .where(eq(rulesTable.streamer_id, streamerId))
    .orderBy(asc(rulesTable.created_at), asc(rulesTable.id));

  return rows.map((row) => {
    const common = {
      id: row.id,
      inputQuantity: row.inputQuantity,
      outputCardId: row.outputCardId,
      outputQuantity: row.outputQuantity,
      enabled: row.enabled,
    };
    // 種類と入力列の対応は CHECK card_exchange_rules_input_shape が保証する。
    return row.ruleType === "card"
      ? { ...common, ruleType: "card" as const, inputRarity: null, inputCardId: row.inputCardId as string }
      : { ...common, ruleType: "rarity" as const, inputRarity: row.inputRarity as string, inputCardId: null };
  });
}

async function selectCompletionRewardCardIds(executor: DbExecutor, streamerId: string): Promise<Set<string>> {
  const rows = await executor
    .select({ cardId: rewardsTable.reward_card_id })
    .from(rewardsTable)
    .where(eq(rewardsTable.streamer_id, streamerId));
  return new Set(rows.map((row) => row.cardId));
}

/**
 * 設定画面の初期値。取得に失敗した場合(migration 前でテーブルが無い、DB 障害)は null を
 * 返し、呼び出し側の画面は「準備中」を出す(アカウントページ全体は落とさない。設計書 §9)。
 */
export async function getCardExchangeRuleSettings(
  streamerId: string,
): Promise<CardExchangeRuleSettings | null> {
  try {
    return await withDbRetry(
      async () => {
        const { db } = await getDb();
        // ルールを最初に読む。テーブルが無いデプロイ窓では、他のクエリを投げる前に終わる。
        const rules = await selectRules(db, streamerId);
        const [streamer] = await db
          .select({ customRarities: streamersTable.custom_rarities })
          .from(streamersTable)
          .where(eq(streamersTable.id, streamerId))
          .limit(1);
        const cards = await db
          .select({
            id: cardsTable.id,
            name: cardsTable.name,
            rarity: cardsTable.rarity,
            isActive: cardsTable.is_active,
            maxIssuanceCount: cardsTable.max_issuance_count,
          })
          .from(cardsTable)
          .where(eq(cardsTable.streamer_id, streamerId))
          .orderBy(asc(cardsTable.rarity_order), asc(cardsTable.name), asc(cardsTable.id));
        const rewardCardIds = await selectCompletionRewardCardIds(db, streamerId);

        // 残り在庫は上限付きカードだけ数える(大半は上限なしで、数える必要が無い)。
        // 数え方は交換 RPC・ガチャと同じ「現在の所有数」(D2、#592)。
        const limitedCardIds = cards
          .filter((card) => card.maxIssuanceCount !== null)
          .map((card) => card.id);
        const issuedRows = limitedCardIds.length === 0
          ? []
          : await db
              .select({ cardId: userCardsTable.card_id, issued: count() })
              .from(userCardsTable)
              .where(inArray(userCardsTable.card_id, limitedCardIds))
              .groupBy(userCardsTable.card_id);
        const issuedByCardId = new Map(issuedRows.map((row) => [row.cardId, Number(row.issued)]));

        return {
          cards: cards.map((card) => ({
            id: card.id,
            name: card.name,
            rarity: card.rarity,
            // is_active は nullable(DEFAULT true)。明示的な false だけを無効として扱う。
            isActive: card.isActive !== false,
            maxIssuanceCount: card.maxIssuanceCount,
            remainingStock: card.maxIssuanceCount === null
              ? null
              : Math.max(0, card.maxIssuanceCount - (issuedByCardId.get(card.id) ?? 0)),
            isCompletionReward: rewardCardIds.has(card.id),
          })),
          rules,
          rarities: rarityList(streamer?.customRarities),
        };
      },
      "card-exchange:settings",
      { idempotent: true },
    );
  } catch (error) {
    if (!isPgMissingTableError(error)) {
      logger.error("getCardExchangeRuleSettings failed", { error });
    }
    return null;
  }
}

/**
 * カード個別ルールの入力に使われているカード id。カード編集画面で、発行上限を付ける前に
 * 「交換所の入力に使われています」と注記するため(設計書 §3.1)。
 *
 * 注記だけの用途なので、失敗してもカード管理画面は落とさず、注記なしにする。
 */
export async function listCardExchangeInputCardIds(streamerId: string): Promise<string[]> {
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .selectDistinct({ cardId: rulesTable.input_card_id })
          .from(rulesTable)
          .where(and(eq(rulesTable.streamer_id, streamerId), isNotNull(rulesTable.input_card_id)));
      },
      "card-exchange:input-card-ids",
      { idempotent: true },
    );
    return rows.flatMap((row) => (row.cardId ? [row.cardId] : []));
  } catch (error) {
    if (!isPgMissingTableError(error)) {
      logger.error("listCardExchangeInputCardIds failed", { error });
    }
    return [];
  }
}

export type SaveCardExchangeRulesResult =
  /** 保存後のルール全件。新しい行にも id が付く。 */
  | { kind: "ok"; rules: CardExchangeStoredRule[] }
  /** API 層の事前検証で拒否した。何も書いていない。 */
  | { kind: "invalid"; failure: Extract<CardExchangeSavePlanResult, { ok: false }> }
  /** DB が拒否した(事前検証と書き込みの間で状態が変わった)。全体がロールバックされている。 */
  | { kind: "db-error"; error: CardExchangeSaveDbError };

/**
 * 配信者のルールを、`rules`(保存後の全体。parseCardExchangeRulesBody の結果)へ差分更新する。
 *
 * 1トランザクションで次の順に行う(設計書 §5.1):
 *   1. 配信者のルール advisory ロックを排他で取る。キーは DB トリガー
 *      card_exchange_rules_guard と同じで、他の保存と、交換 RPC(共有で取る)を直列にする。
 *      ロックの後に現状を読むので、検証した内容が書き込むまで古くならない
 *      (カード削除の CASCADE はこのロックを取らない。それで起きる矛盾は DB が拒否する)。
 *      DELETE だけの保存でもトリガーはロックを取らないため、ここで取る必要がある。
 *   2. DELETE → UPDATE → INSERT。この順なら、2つのルールの受け取りカードを入れ替える
 *      ような保存でも、途中で partial UNIQUE にぶつからない。UPDATE は一意性の対象列に
 *      触れない。内容が変わらない行は書かず、id を保つ(交換中の視聴者を
 *      RULE_CHANGED に巻き込まないため。設計書 §3.6)。
 *
 * ルール総数の上限(P0752)と循環(P0753)は遅延トリガーなので、文の実行時ではなく
 * COMMIT で投げられる。そのため db.transaction(...) の await 全体を try で囲む。
 *
 * withDbRetry は既定(非冪等)で使う。接続断で COMMIT の成否が分からないときに再実行すると、
 * id の無い行をもう一度 INSERT しようとするため。40P01 も再試行せず、配信者に再保存してもらう。
 */
export async function saveCardExchangeRules(input: {
  streamerId: string;
  rules: CardExchangeRuleDraft[];
}): Promise<SaveCardExchangeRulesResult> {
  const { streamerId, rules } = input;
  try {
    return await withDbRetry(async () => {
      const { db } = await getDb();
      return db.transaction(async (tx): Promise<SaveCardExchangeRulesResult> => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext('twica.card_exchange_rules:' || ${streamerId}::uuid::text)::bigint)`,
        );

        // トランザクション内は1接続なので、読み取りは直列に行う。
        const existingRules = await selectRules(tx, streamerId);
        const [streamer] = await tx
          .select({ customRarities: streamersTable.custom_rarities })
          .from(streamersTable)
          .where(eq(streamersTable.id, streamerId))
          .limit(1);
        // この配信者のカードに限って読む。ここに無いカードを指す行は、他配信者のカードと
        // 存在しないカードを区別せずに拒否される。
        const cards = await tx
          .select({ id: cardsTable.id, maxIssuanceCount: cardsTable.max_issuance_count })
          .from(cardsTable)
          .where(eq(cardsTable.streamer_id, streamerId));
        const rewardCardIds = await selectCompletionRewardCardIds(tx, streamerId);

        const planned = planCardExchangeRulesSave(rules, {
          existingRules,
          rarities: new Set(rarityList(streamer?.customRarities)),
          cards: new Map(
            cards.map((card) => [
              card.id,
              {
                hasIssuanceLimit: card.maxIssuanceCount !== null,
                isCompletionReward: rewardCardIds.has(card.id),
              },
            ]),
          ),
        });
        if (!planned.ok) return { kind: "invalid", failure: planned };
        const { deleteIds, updates, inserts } = planned.plan;

        if (deleteIds.length > 0) {
          await tx
            .delete(rulesTable)
            .where(and(eq(rulesTable.streamer_id, streamerId), inArray(rulesTable.id, deleteIds)));
        }
        for (const update of updates) {
          await tx
            .update(rulesTable)
            .set({
              input_quantity: update.inputQuantity,
              output_quantity: update.outputQuantity,
              enabled: update.enabled,
              // 自動更新トリガーは無いので、書く側が設定する。
              updated_at: sql`now()`,
            })
            .where(and(eq(rulesTable.streamer_id, streamerId), eq(rulesTable.id, update.id)));
        }
        if (inserts.length > 0) {
          await tx.insert(rulesTable).values(
            inserts.map((rule) => ({
              streamer_id: streamerId,
              rule_type: rule.ruleType,
              input_rarity: rule.inputRarity,
              input_card_id: rule.inputCardId,
              input_quantity: rule.inputQuantity,
              output_card_id: rule.outputCardId,
              output_quantity: rule.outputQuantity,
              enabled: rule.enabled,
              // now() はトランザクション内で同じ値になり、再読み込みで並びが崩れる。
              created_at: sql`clock_timestamp()`,
            })),
          );
        }

        return { kind: "ok", rules: await selectRules(tx, streamerId) };
      });
    }, "card-exchange:save");
  } catch (error) {
    const mapped = mapCardExchangeSaveDbError(error);
    if (mapped) return { kind: "db-error", error: mapped };
    throw error;
  }
}
