// -----------------------------------------------------------------------------
// 公式交換所の視聴者向けの読み取り(サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §3.2 / §3.5.4 / §3.7 / §5.2。
//
// ここが返す「交換に出せるカード」は案内であって、判定の正本ではない。所有・拘束・
// レアリティ・除外集合は、交換のたびに execute_card_exchange がロックの下で確かめる。
// ただし画面と RPC がずれると「選べたのに交換できない」になるので、同じ規則で絞る:
//   - 拘束の判定は trade.ts の copyLockedExpr(= DB 関数 trade_copy_locked)を使う。
//     ここで独自の判定を書かない。
//   - レアリティ別の入力から外す受け取りカードの集合((I1))は、無効のルールを含む
//     「配信者のすべてのルール」で作る。無効のルールを返さないのは rules[] だけ。
//
// DB アクセスは Drizzle のクエリビルダー経由で、`inArray` と行単位の読み取りだけを
// 使う(本番の postgres.js は fetch_types:false で配列が壊れる。streamer-rules.ts 参照)。
// -----------------------------------------------------------------------------

import { and, asc, count, eq, inArray, or, sql } from "drizzle-orm";

import { RARITIES } from "@/lib/constants";
import { getDb } from "@/lib/db/client";
import { withDbRetry } from "@/lib/db/retry";
import {
  cardExchangeRules as rulesTable,
  cards as cardsTable,
  packCompletionRewards as rewardsTable,
  userCards as userCardsTable,
} from "@/lib/db/schema";
import { copyLockedExpr, qualifiedColumn, viewerUserIdOf } from "@/lib/trade";

import { collectEnabledMosaicCardIds, maskMosaicCardViews } from "./mosaic";
import type {
  CardExchangeCardView,
  CardExchangeCopyCounts,
  CardExchangeEligibleCard,
  CardExchangeRuleView,
  CardExchangeShopView,
} from "./viewer-types";

type Db = Awaited<ReturnType<typeof getDb>>["db"];

async function selectAllRules(db: Db, streamerId: string) {
  return db
    .select({
      id: rulesTable.id,
      ruleType: rulesTable.rule_type,
      inputRarity: rulesTable.input_rarity,
      inputCardId: rulesTable.input_card_id,
      inputQuantity: rulesTable.input_quantity,
      outputCardId: rulesTable.output_card_id,
      outputQuantity: rulesTable.output_quantity,
      enabled: rulesTable.enabled,
      mosaicOutput: rulesTable.mosaic_output,
      mosaicInput: rulesTable.mosaic_input,
    })
    .from(rulesTable)
    .where(eq(rulesTable.streamer_id, streamerId))
    .orderBy(asc(rulesTable.created_at), asc(rulesTable.id));
}

const cardColumns = {
  id: cardsTable.id,
  name: cardsTable.name,
  rarity: cardsTable.rarity,
  imageUrl: cardsTable.image_url,
  imagePaddingColor: cardsTable.image_padding_color,
  maxIssuanceCount: cardsTable.max_issuance_count,
};

/** 応答に載せる列だけを写す。行を展開(spread)すると内部の列が漏れる。 */
function toCardView(card: CardExchangeCardView): CardExchangeCardView {
  return {
    id: card.id,
    name: card.name,
    rarity: card.rarity,
    imageUrl: card.imageUrl,
    imagePaddingColor: card.imagePaddingColor,
  };
}

/** レアリティの並び: 既定の4種が先、その後ろにカスタム(名前のコード順)。 */
function compareRarities(a: string, b: string): number {
  const rank = (rarity: string) => {
    const index = RARITIES.findIndex((item) => item.value === rarity);
    return index === -1 ? RARITIES.length : index;
  };
  return rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0);
}

const EMPTY_SHOP: CardExchangeShopView = {
  rules: [],
  eligibleByRarity: {},
  eligibleByCard: {},
  outputUsage: {},
};

/**
 * 配信者の交換所を、この視聴者の所持状況つきで返す。
 *
 * テーブルが無い(migration 前)場合は 42P01 がそのまま投げられるので、呼び出し側の
 * API が 503 にする。
 */
export async function getCardExchangeShop(
  streamerId: string,
  twitchUserId: string,
): Promise<CardExchangeShopView> {
  return withDbRetry(
    async () => {
      const { db } = await getDb();
      const allRules = await selectAllRules(db, streamerId);
      const enabledRules = allRules.filter((rule) => rule.enabled);
      if (enabledRules.length === 0) return EMPTY_SHOP;

      // モザイク表示の対象: 有効ルールの (mosaic_output の受け取りカード) ∪
      // (mosaic_input の入力カード)。この和集合を応答のどこに現れるカードにも同じように
      // 適用し、対象カードが未所持なら、受け取りカードとしても、カード個別ルールの
      // 入力カードとしても元画像 URL を送らない(設計 D6 の変更履歴)。
      // ルールの読み取りは既存の全件クエリを使い回し、他経路(履歴・成功応答・モザイク
      // ルート)と同じ collectEnabledMosaicCardIds で集合を作る。
      const mosaicCardIds = collectEnabledMosaicCardIds(enabledRules);

      // (I1) の除外集合。有効/無効も種類も問わない。
      const allOutputIds = new Set(allRules.map((rule) => rule.outputCardId));
      const inputCardIds = [
        ...new Set(enabledRules.flatMap((rule) => (rule.inputCardId ? [rule.inputCardId] : []))),
      ];
      const inputRarities = [
        ...new Set(enabledRules.flatMap((rule) => (rule.inputRarity ? [rule.inputRarity] : []))),
      ];
      const referencedIds = [
        ...new Set([...enabledRules.map((rule) => rule.outputCardId), ...inputCardIds]),
      ];

      // ルールに出てくるカード。公開設定に関係なく表示する(D6 / E1)。
      const referencedCards = await db
        .select(cardColumns)
        .from(cardsTable)
        .where(and(eq(cardsTable.streamer_id, streamerId), inArray(cardsTable.id, referencedIds)))
        .orderBy(asc(cardsTable.rarity_order), asc(cardsTable.name), asc(cardsTable.id));
      const cardById = new Map(referencedCards.map((card) => [card.id, card]));

      // モザイク対象の未所持カードだけを差し替えたビュー。所持判定は user_cards を
      // 1クエリだけ読む(対象カードが無ければクエリも発行しない。拘束中のコピーも所持)。
      const maskedMosaicCards = await maskMosaicCardViews({
        db,
        streamerId,
        twitchUserId,
        cards: referencedCards.map((card) => toCardView(card)),
        mosaicCardIds,
      });
      const viewCard = (card: CardExchangeCardView): CardExchangeCardView =>
        maskedMosaicCards.get(card.id) ?? toCardView(card);

      const rewardRows = await db
        .select({ cardId: rewardsTable.reward_card_id })
        .from(rewardsTable)
        .where(eq(rewardsTable.streamer_id, streamerId));
      const rewardCardIds = new Set(rewardRows.map((row) => row.cardId));

      // 残り在庫は上限付きの受け取りカードだけ数える。数え方は RPC・ガチャと同じ
      // 「全利用者の現在の所有数」(D2、#592)。
      const limitedOutputIds = [...new Set(enabledRules.map((rule) => rule.outputCardId))].filter(
        (id) => cardById.get(id)?.maxIssuanceCount != null,
      );
      const issuedRows = limitedOutputIds.length === 0
        ? []
        : await db
            .select({ cardId: userCardsTable.card_id, issued: count() })
            .from(userCardsTable)
            .where(inArray(userCardsTable.card_id, limitedOutputIds))
            .groupBy(userCardsTable.card_id);
      const issuedByCardId = new Map(issuedRows.map((row) => [row.cardId, Number(row.issued)]));

      // 本人の所持カードのうち、どれかの有効ルールの入力になりうるものを、カードごとに
      // 1行で数える。count は bigint で、postgres.js は文字列で返すので mapWith(Number)。
      const ownedRows = await db
        .select({
          ...cardColumns,
          ownedCount: sql<number>`count(*)`.mapWith(Number),
          availableCount: sql<number>`count(*) FILTER (
            WHERE NOT ${copyLockedExpr(qualifiedColumn(userCardsTable.id), false)}
          )`.mapWith(Number),
        })
        .from(userCardsTable)
        .innerJoin(cardsTable, eq(cardsTable.id, userCardsTable.card_id))
        .where(
          and(
            eq(userCardsTable.user_id, viewerUserIdOf(twitchUserId)),
            eq(cardsTable.streamer_id, streamerId),
            or(
              inArray(cardsTable.rarity, inputRarities),
              inArray(cardsTable.id, inputCardIds),
            ),
          ),
        )
        .groupBy(cardsTable.id)
        .orderBy(asc(cardsTable.rarity_order), asc(cardsTable.name), asc(cardsTable.id));
      const ownedByCardId = new Map(ownedRows.map((row) => [row.id, row]));

      const rules: CardExchangeRuleView[] = [];
      for (const rule of enabledRules) {
        const output = cardById.get(rule.outputCardId);
        const input = rule.inputCardId ? cardById.get(rule.inputCardId) : null;
        // 上の読み取りの間にカードが削除された(ルールも CASCADE で消える)。
        if (!output || input === undefined) continue;
        const base = {
          id: rule.id,
          inputQuantity: rule.inputQuantity,
          outputQuantity: rule.outputQuantity,
          outputCard: {
            ...viewCard(output),
            remainingStock: output.maxIssuanceCount === null
              ? null
              : Math.max(0, output.maxIssuanceCount - (issuedByCardId.get(output.id) ?? 0)),
          },
        };
        const outputAllowed = !rewardCardIds.has(output.id);
        if (input) {
          rules.push({
            ...base,
            ruleType: "card",
            inputRarity: null,
            inputCard: viewCard(input),
            available: outputAllowed,
          });
        } else {
          rules.push({
            ...base,
            ruleType: "rarity",
            // 種類と入力列の対応は CHECK card_exchange_rules_input_shape が保証する。
            inputRarity: rule.inputRarity as string,
            inputCard: null,
            available: outputAllowed,
          });
        }
      }
      // 種類 → 入力 → 作成順。sort は安定なので、同じ入力の中は SELECT の作成順が残る。
      const cardOrder = new Map(referencedCards.map((card, index) => [card.id, index]));
      rules.sort((a, b) => {
        if (a.ruleType === "rarity" && b.ruleType === "rarity") {
          return compareRarities(a.inputRarity, b.inputRarity);
        }
        if (a.ruleType === "card" && b.ruleType === "card") {
          return (cardOrder.get(a.inputCard.id) ?? 0) - (cardOrder.get(b.inputCard.id) ?? 0);
        }
        return a.ruleType === "rarity" ? -1 : 1;
      });

      // レアリティ名は配信者が自由に付けられる("constructor" 等もある)。素の {} に
      // 代入せず Object.fromEntries で自前のプロパティとして作る。
      const eligibleByRarity: Record<string, CardExchangeEligibleCard[]> = Object.fromEntries(
        inputRarities.map((rarity) => [
          rarity,
          ownedRows
            // §3.2 の条件(同じレアリティ・どのルールの受け取りカードでもない)。
            // 拘束の条件は availableCount に反映済み。発行上限の有無は問わない。
            .filter((card) => card.rarity === rarity && !allOutputIds.has(card.id))
            .map((card) => {
              // ownedRows は本人の所持カードだけなので通常はモザイク対象にならないが、
              // 応答のどこにも元 URL を漏らさないよう同じビュー変換を通す。
              const view = viewCard(card);
              return {
                ...view,
                cardId: card.id,
                ownedCount: card.ownedCount,
                availableCount: card.availableCount,
              };
            }),
        ]),
      );

      const eligibleByCard: Record<string, CardExchangeCopyCounts> = Object.fromEntries(
        inputCardIds.map((cardId) => {
          const owned = ownedByCardId.get(cardId);
          return [
            cardId,
            {
              cardId,
              ownedCount: owned?.ownedCount ?? 0,
              availableCount: owned?.availableCount ?? 0,
            },
          ];
        }),
      );

      // 2段階交換の案内(§6.2): 受け取ったカードを、次にどのルールで使えるか。
      const shownOutputIds = new Set(rules.map((rule) => rule.outputCard.id));
      const outputUsage: Record<string, string[]> = {};
      for (const rule of rules) {
        if (rule.ruleType !== "card" || !rule.available) continue;
        if (!shownOutputIds.has(rule.inputCard.id)) continue;
        (outputUsage[rule.inputCard.id] ??= []).push(rule.id);
      }

      return { rules, eligibleByRarity, eligibleByCard, outputUsage };
    },
    "card-exchange:shop",
    { idempotent: true },
  );
}
