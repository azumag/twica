// -----------------------------------------------------------------------------
// 公式交換所のモザイク表示(サーバー専用)。
// 設計の正本: tasks/plans/card-exchange-shop.md §0.1 の D6(変更履歴) / §3.7 / §5.2。
//
// 配信者がルールごとに「受け取りカードをモザイク表示」をオンにすると、その受け取り
// カードは「1枚も持っていない視聴者」にだけモザイク表示する。カード名は表示し、
// 未所持の視聴者へは元画像 URL を一切送らない(API 応答にも含めない)。代わりに
// /api/card-exchange/[streamerId]/mosaic/[cardId]?v=<元URLのSHA-256先頭16桁> を返し、
// そのルートが R2 に保存済みの 16px の PNG を検証して配る。
//
// モザイク画像は Cloudflare Images の変換では作らない。配信者本人の設定画面
// (ブラウザ)が元画像を同一オリジンの配信者向けルート経由で読み込み、canvas で
// 幅16pxに縮小して PNG を作り、PUT /api/streamer/card-exchange-mosaic/[cardId]?v=...
// で保存する。サーバーは保存時と表示時の両方で PNG の中身を検証する(fail-closed)。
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
/** モザイク画像の高さの上限(px)。縦長画像でも 64px を超える解像度を残さない。 */
export const CARD_EXCHANGE_MOSAIC_IMAGE_MAX_HEIGHT = 64;
/**
 * 元画像として取得する上限(10MB)。カード画像の最大はプラン上限 10MB(plan-constants)に
 * 合わせる。Content-Length とストリームの実バイト数の両方で打ち切る(ヘッダーを偽る
 * 応答でもサーバーのメモリを守るため)。
 */
export const CARD_EXCHANGE_MOSAIC_SOURCE_MAX_BYTES = 10 * 1024 * 1024;
/**
 * 保存・配布するモザイク PNG の上限(64KB)。幅16pxの極小画像なので十分な余裕がある。
 * 壊れた画像・縮小されていない画像を配らないための検証境界でもある。
 */
export const CARD_EXCHANGE_MOSAIC_PNG_MAX_BYTES = 64 * 1024;
/** モザイク URL の v に載せる元 URL ハッシュの先頭桁数。 */
export const CARD_EXCHANGE_MOSAIC_VERSION_LENGTH = 16;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const PNG_IHDR_TYPE = [0x49, 0x48, 0x44, 0x52] as const;
/**
 * PNG 署名(8) + IHDR の長さ(4) + 型(4) + 幅(4) + 高さ(4)。幅・高さを読むのに
 * 必要な最小長で、ここから先の IHDR データや CRC は画像の判定に使わない
 * (壊れた残りはブラウザがデコードできず伏せ絵になる)。旧実装の検証済み出力と同じ
 * 24 バイトのテスト用最小 PNG も通せるようにしておく。
 */
const PNG_IHDR_MIN_BYTES = 24;

/** 元画像 URL の SHA-256(16進小文字)。 */
export async function cardExchangeMosaicSourceHash(imageUrl: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(imageUrl));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return hex;
}

/**
 * 元画像 URL として取得・キー生成に使ってよい形かを確かめる。https のみを許可し、
 * 認証情報入り URL(user:pass@...)は拒否する。http へのフォールバックはしない。
 * 視聴者向けルートと配信者向けルートの両方が同じ判定を使う。
 */
export function parseCardExchangeMosaicSourceUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * PNG の中身が「モザイク用の小さな PNG」として妥当かを検証する。
 * 署名・IHDR チャンク(長さ13・型 IHDR)・幅1〜16px・高さ1〜64px・64KB以下を
 * すべて満たすときだけ true を返す。content-type の申告や保存元は信用せず、
 * 中身で判定する(fail-closed)。
 */
export function verifyCardExchangeMosaicPng(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PNG_IHDR_MIN_BYTES) return false;
  if (bytes.byteLength > CARD_EXCHANGE_MOSAIC_PNG_MAX_BYTES) return false;
  if (PNG_SIGNATURE.some((value, index) => bytes[index] !== value)) return false;
  // IHDR は PNG の必ず最初のチャンク。長さと型まで確認してから幅・高さを読む。
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13) return false;
  if (PNG_IHDR_TYPE.some((value, index) => bytes[12 + index] !== value)) return false;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width < 1 || width > CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH) return false;
  if (height < 1 || height > CARD_EXCHANGE_MOSAIC_IMAGE_MAX_HEIGHT) return false;
  return true;
}

/**
 * ストリームから PNG を読み、64KB を超えた時点で打ち切って検証する。
 * 上限超過・不正な PNG は null。ストリーム自体の読み取り失敗は呼び出し側へ投げる
 * (R2 障害と不正データを呼び出し側が区別できるようにするため)。
 */
export async function readCardExchangeMosaicPng(
  stream: ReadableStream<Uint8Array> | null,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!stream) return null;
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > CARD_EXCHANGE_MOSAIC_PNG_MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return verifyCardExchangeMosaicPng(bytes) ? bytes : null;
}

/**
 * 元 URL のハッシュから保存キーを作る。配信者ごとに分けるのは、同じ外部画像 URL を
 * 複数の配信者が使っているときに、片方の配信者のモザイクがもう片方の保存分を
 * 上書きしないため。幅を含めるのは、幅を変えたとき古い画像を使わないため。
 * カード削除後の残りは1件数百バイトなので回収しない。
 */
export function buildCardExchangeMosaicStorageKeyFromHash(
  streamerId: string,
  sourceHash: string,
): string {
  return `mosaic/w${CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH}/${streamerId}/${sourceHash}.png`;
}

/** 元画像 URL から保存キーを作る。 */
export async function buildCardExchangeMosaicStorageKey(
  streamerId: string,
  originalImageUrl: string,
): Promise<string> {
  return buildCardExchangeMosaicStorageKeyFromHash(
    streamerId,
    await cardExchangeMosaicSourceHash(originalImageUrl),
  );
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
  const version = (await cardExchangeMosaicSourceHash(originalImageUrl))
    .slice(0, CARD_EXCHANGE_MOSAIC_VERSION_LENGTH);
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
