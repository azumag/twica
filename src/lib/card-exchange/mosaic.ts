// -----------------------------------------------------------------------------
// 公式交換所のモザイク表示(サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §0.1 の D6(変更履歴) / §3.7 / §5.2。
//
// 配信者がルールごとに「受け取りカードをモザイク表示」をオンにすると、その受け取り
// カードは「1枚も持っていない視聴者」にだけモザイク表示する。カード名は表示し、
// 未所持の視聴者へは元画像 URL を一切送らない(API 応答にも含めない)。代わりに
// /api/card-exchange/[streamerId]/mosaic/[cardId]?v=<元URLのSHA-256先頭16桁> を返し、
// そのルートが Cloudflare Images binding で作った 16px の PNG を配る。
//
// 所持判定は user_cards の行の有無だけで行う。拘束中(出品・入札中)のコピーでも
// 「所持している」として扱う(要件)。ここで trade_copy_locked は使わない。
// DB アクセスは既存の方式に従い inArray(個別のバインド値へ展開される)だけを使い、
// 配列そのものをバインドしない(本番の postgres.js は fetch_types:false で配列が壊れる)。
// -----------------------------------------------------------------------------

import { and, eq, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import {
  cardExchangeRules as rulesTable,
  cards as cardsTable,
  userCards as userCardsTable,
} from "@/lib/db/schema";
import { viewerUserIdOf } from "@/lib/trade";

import type { CardExchangeCardView, CardExchangeSuccess } from "./viewer-types";

type Db = Awaited<ReturnType<typeof getDb>>["db"];

/** モザイク画像の幅(px)。16px を表示側で pixelated 拡大してモザイクに見せる。 */
export const CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH = 16;
/**
 * 元画像として取得する上限(10MB)。カード画像の最大はプラン上限 10MB(plan-constants)に
 * 合わせる。Content-Length とストリームの実バイト数の両方で打ち切る(ヘッダーを偽る
 * 応答でもサーバーのメモリを守るため)。
 */
export const CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES = 10 * 1024 * 1024;

/** 元画像 URL の SHA-256(16進小文字)。 */
async function sourceHashOf(imageUrl: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(imageUrl));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return hex;
}

/**
 * 生成済みモザイクを置く R2 のキー。Images の変換枠は月単位で他の画像変換と共有する
 * ため、一度作ったモザイクを保存して使い回し、同じ画像で枠を使うのを1回にする。
 * 元 URL が変われば別のキーになる。幅を含めるのは、幅を変えたとき古い画像を
 * 使わないため。カード削除後の残りは1件数百バイトなので回収しない。
 */
export async function buildCardExchangeMosaicStorageKey(originalImageUrl: string): Promise<string> {
  return `mosaic/w${CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH}/${await sourceHashOf(originalImageUrl)}.png`;
}

/**
 * 未所持の視聴者に返すモザイク画像の URL(アプリ内の相対パス)。
 * 元画像 URL そのものは含めず、クエリには元 URL のハッシュだけを入れる。
 */
export async function buildCardExchangeMosaicImageUrl(
  streamerId: string,
  cardId: string,
  originalImageUrl: string,
): Promise<string> {
  const version = (await sourceHashOf(originalImageUrl)).slice(0, 16);
  return `/api/card-exchange/${encodeURIComponent(streamerId)}/mosaic/${encodeURIComponent(cardId)}?v=${version}`;
}

/**
 * 配信者の「有効かつ mosaic_output=true」のルールの受け取りカード id を返す。
 * cardId を渡すとそのカードに絞る(1行だけ読む)。
 */
export async function listEnabledMosaicOutputCardIds(
  db: Db,
  streamerId: string,
  cardId?: string,
): Promise<Set<string>> {
  const query = db
    .select({ outputCardId: rulesTable.output_card_id })
    .from(rulesTable)
    .where(
      and(
        eq(rulesTable.streamer_id, streamerId),
        eq(rulesTable.enabled, true),
        eq(rulesTable.mosaic_output, true),
        ...(cardId === undefined ? [] : [eq(rulesTable.output_card_id, cardId)]),
      ),
    );
  const rows = cardId === undefined ? await query : await query.limit(1);
  // 想定外の行(モックや将来の列追加)で別カードを対象にしないよう、文字列の id だけを入れる。
  return new Set(rows.map((row) => row.outputCardId).filter((id): id is string => typeof id === "string"));
}

/**
 * モザイク対象カードのうち、閲覧者が1枚も持っていないカードだけを、モザイク表示用の
 * カードビューに差し替えた Map を返す(キーはカード id)。所持しているカードと対象外の
 * カードは Map に含めない(呼び出し側は元のビューをそのまま使う)。
 *
 * 所有判定は viewer の user_cards 行を1クエリで引く。拘束中かどうかは見ない(要件:
 * 拘束中のコピーでも所持扱い)。元画像が無いカードは imageUrl を null のままにし、
 * モザイク画像ルートへ誘導しない(呼び出し側で伏せ絵になる)。
 */
export async function maskMosaicCardViews(input: {
  db: Db;
  streamerId: string;
  twitchUserId: string;
  cards: readonly CardExchangeCardView[];
  mosaicOutputCardIds: ReadonlySet<string>;
}): Promise<Map<string, CardExchangeCardView>> {
  const { db, streamerId, twitchUserId, cards, mosaicOutputCardIds } = input;
  const candidates = new Map<string, CardExchangeCardView>();
  for (const card of cards) {
    if (mosaicOutputCardIds.has(card.id)) candidates.set(card.id, card);
  }
  if (candidates.size === 0) return new Map();

  // 閲覧者が1枚でも持っているカード id。拘束中(出品・入札中)のコピーも user_cards に
  // 行があるので所持に数える。inArray のみで配列バインドを避ける(既存の方式)。
  const ownedRows = await db
    .select({ cardId: userCardsTable.card_id })
    .from(userCardsTable)
    .where(
      and(
        eq(userCardsTable.user_id, viewerUserIdOf(twitchUserId)),
        inArray(userCardsTable.card_id, [...candidates.keys()]),
      ),
    );
  const ownedCardIds = new Set(ownedRows.map((row) => row.cardId));

  const masked = new Map<string, CardExchangeCardView>();
  for (const [cardId, card] of candidates) {
    if (ownedCardIds.has(cardId)) continue;
    const originalImageUrl = card.imageUrl;
    if (!originalImageUrl) {
      // 元画像が無いカードは null のまま(モザイクルートも 404 になる)。
      masked.set(cardId, { ...card, imageUrl: null, mosaic: true });
      continue;
    }
    masked.set(cardId, {
      ...card,
      imageUrl: await buildCardExchangeMosaicImageUrl(streamerId, cardId, originalImageUrl),
      mosaic: true,
    });
  }
  return masked;
}

/**
 * モザイク画像ルート GET /api/card-exchange/[streamerId]/mosaic/[cardId] の認可判定。
 * その配信者の「有効かつ mosaic_output=true」のルールの受け取りカードでなければ
 * eligible: false。カード定義が見つからない(削除済み・他配信者)場合も false。
 */
export async function findMosaicSourceImage(
  db: Db,
  streamerId: string,
  cardId: string,
): Promise<{ eligible: boolean; imageUrl: string | null }> {
  const rules = await db
    .select({ id: rulesTable.id })
    .from(rulesTable)
    .where(
      and(
        eq(rulesTable.streamer_id, streamerId),
        eq(rulesTable.output_card_id, cardId),
        eq(rulesTable.enabled, true),
        eq(rulesTable.mosaic_output, true),
      ),
    )
    .limit(1);
  if (rules.length === 0) return { eligible: false, imageUrl: null };

  // ルールのトリガーは受け取りカードが同じ配信者のカードであることを保存時に強制するが、
  // 念のためカード定義側でも配信者を確かめる(他配信者のカードを引かない)。
  const cards = await db
    .select({ imageUrl: cardsTable.image_url })
    .from(cardsTable)
    .where(and(eq(cardsTable.id, cardId), eq(cardsTable.streamer_id, streamerId)))
    .limit(1);
  if (cards.length === 0) return { eligible: false, imageUrl: null };
  return { eligible: true, imageUrl: cards[0].imageUrl };
}

/**
 * 交換成功応答の outputCard も、未所持の視聴者にはモザイク表示用の URL に差し替える。
 * 成功直後は受け取りコピーを付与しているので通常は所持扱いになるが、同じ requestId の
 * 再送(冪等リプレイ)や並行操作で手元から失われた後でも、元画像 URL を返さないための
 * 防御。元画像 URL が無いカードは、モザイク対象で未所持なら imageUrl を null のまま
 * mosaic: true にする(shop / history と同じ契約)。
 */
export async function maskMosaicSuccessOutputCard(input: {
  db: Db;
  streamerId: string;
  twitchUserId: string;
  result: CardExchangeSuccess;
}): Promise<CardExchangeSuccess> {
  const { result } = input;
  const outputCard = result.outputCard;
  const mosaicOutputCardIds = await listEnabledMosaicOutputCardIds(
    input.db,
    input.streamerId,
    outputCard.id,
  );
  if (!mosaicOutputCardIds.has(outputCard.id)) return result;
  const masked = await maskMosaicCardViews({
    db: input.db,
    streamerId: input.streamerId,
    twitchUserId: input.twitchUserId,
    cards: [outputCard],
    mosaicOutputCardIds,
  });
  const next = masked.get(outputCard.id);
  return next ? { ...result, outputCard: next } : result;
}
