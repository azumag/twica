// -----------------------------------------------------------------------------
// cards.sound_url / cards.sound_volume（#809, 20261221140000_card_sound.sql）の
// 読み書きヘルパー。
//
// カードごとに表示時再生する音声の公開 URL（R2）と音量を保持する。
// overlay はカード表示の開始時にこの音声を再生する。
//
// 列は cards 本体の Drizzle 定義ではなく schema.ts の cardSound にある
// （理由は schema.ts のコメント参照）。そのため GET /api/cards 等の無指定 select は
// この列を返さず、ここで別に読み書きする。
//
// デプロイ窓（migration 未適用、issue #788）では列が無く 42703 になる:
//   - 読み取り: 「音声なし」（migration 前は実際に全カードが無音で、列の NULL 既定とも
//     一致するため近似ではなく正確）。
//   - 書き込み: 保存できないので false を返し、呼び出し側はカード作成・編集自体を
//     失敗させずにスキップする（card-animation-duration と同じ扱い）。
// -----------------------------------------------------------------------------

import { eq, inArray } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import { isPgMissingNamedColumnError } from "@/lib/db/errors";
import { withDbRetry } from "@/lib/db/retry";
import { cardSound } from "@/lib/db/schema";

export interface CardSoundSetting {
  sound_url: string | null;
  sound_volume: number | null;
}

export function isMissingCardSoundColumnError(error: unknown): boolean {
  return isPgMissingNamedColumnError(error, ["sound_url", "sound_volume"]);
}

/**
 * クライアント由来の音量を保存可能な整数（0-100）へ正規化する。
 * 不正値（非数・小数・範囲外）は null（= 既定音量）へ丸める。
 */
export function normalizeCardSoundVolume(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (!Number.isInteger(value)) return null;
  if (value < 0 || value > 100) return null;
  return value;
}

/** sound_url として許容する最大長。contract の 64KiB ファンアウト上限を考慮した bounded 文字列 */
export const MAX_CARD_SOUND_URL_LENGTH = 1024;

export function normalizeCardSoundUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_CARD_SOUND_URL_LENGTH) return null;
  return trimmed;
}

/**
 * カード1件の音声設定を更新する。
 * デプロイ窓では false を返す（呼び出し側はスキップとして扱う）。
 */
export async function writeCardSound(
  cardId: string,
  streamerId: string,
  setting: CardSoundSetting,
): Promise<boolean> {
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .update(cardSound)
          .set({ sound_url: setting.sound_url, sound_volume: setting.sound_volume })
          .where(eq(cardSound.id, cardId));
      },
      "writeCardSound",
    );
    return true;
  } catch (error) {
    if (isMissingCardSoundColumnError(error)) return false;
    throw error;
  }
}

/**
 * 複数カードの音声設定を id → 値の Map で返す。
 * デプロイ窓では空 Map を返す（= 全カード音声なし）。
 */
export async function readCardSounds(
  cardIds: string[],
): Promise<Map<string, CardSoundSetting>> {
  const result = new Map<string, CardSoundSetting>();
  if (cardIds.length === 0) return result;
  try {
    const rows = await withDbRetry(
      async () => {
        const { db } = await getDb();
        return db
          .select({
            id: cardSound.id,
            sound_url: cardSound.sound_url,
            sound_volume: cardSound.sound_volume,
          })
          .from(cardSound)
          .where(inArray(cardSound.id, cardIds))
          // id は主キーなので一致行数は cardIds.length が上界。
          // （モックの fluent chain は limit で終端する前提のテストとも整合する）
          .limit(cardIds.length);
      },
      "readCardSounds",
      { idempotent: true },
    );
    for (const row of rows) {
      result.set(row.id, { sound_url: row.sound_url, sound_volume: row.sound_volume });
    }
    return result;
  } catch (error) {
    if (isMissingCardSoundColumnError(error)) return new Map();
    throw error;
  }
}

/**
 * カード行に音声設定を合成する。既存の行オブジェクトは変更せず、
 * 新しいオブジェクトを返す（withCardTradeWantable と同じ契約）。
 * 音声が無いカードには sound_url: null / sound_volume: null を載せる。
 */
export async function withCardSounds<T extends { id: string }>(
  cards: T[],
): Promise<Array<T & CardSoundSetting>> {
  if (cards.length === 0) return [];
  const sounds = await readCardSounds(cards.map((card) => card.id));
  return cards.map((card) => {
    const setting = sounds.get(card.id);
    return {
      ...card,
      sound_url: setting?.sound_url ?? null,
      sound_volume: setting?.sound_volume ?? null,
    };
  });
}
