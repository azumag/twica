import {
  MAX_CUSTOM_RARITIES,
  MAX_RARITY_KEY_LENGTH,
  RARITIES,
  RARITY_BIDI_OVERRIDE_REGEX,
  RARITY_CONTROL_CHAR_REGEX,
} from "@/lib/constants";

/**
 * 複数連ガチャ（streamer_additional_gacha_rewards）の「レアリティ確定枠」の検証・正規化。
 *
 * 意味: draw_count 連のうち末尾 guaranteed_count 枠は、guaranteed_rarities のいずれかの
 * レアリティから抽選する（例: 10連でエピック以上が1枚確定 = count 1 / ["epic","legendary"]）。
 *
 * DB の CHECK（20261130120000_add_additional_reward_guaranteed_rarities.sql）と同じ不変条件を
 * アプリ層でも先に検証し、CHECK 違反（23514）を 500 ではなく 400 で返せるようにする。
 * 定数は migration の CHECK と必ず一致させる
 * （tests/unit/additional-reward-guarantee-migration.test.ts で検査）。
 */

/** 確定枠の対象レアリティ数の上限 = 既定レアリティ4種 + カスタムレアリティ上限。 */
export const MAX_GUARANTEED_RARITIES = RARITIES.length + MAX_CUSTOM_RARITIES;

/** 確定枚数の上限 = draw_count の上限（#641）。 */
export const MAX_GUARANTEED_COUNT = 15;

/**
 * guaranteedRarities の「生配列」の件数上限（#2130）。
 * 重複を大量に含む巨大配列での O(n) 走査を入口で打ち切るためのもので、
 * 重複除去後の件数上限 MAX_GUARANTEED_RARITIES とは別の制約。
 * 正当な入力（重複を含んでも数十件）は十分に収まる値にする。
 */
export const MAX_GUARANTEED_RARITIES_INPUT = 1024;

/**
 * デプロイ窓（新列が未作成の間）に PostgreSQL が 42703 で報告する列名。
 * isPgMissingNamedColumnError と組み合わせて「確定列の欠落」だけを検知する。
 */
export const GUARANTEE_COLUMN_NAMES = ["guaranteed_rarities", "guaranteed_count"] as const;

/** 既定レアリティの value 集合（custom_rarities へ重複登録できない予約名と同じ集合）。 */
const DEFAULT_RARITY_VALUES: ReadonlySet<string> = new Set(RARITIES.map((r) => r.value));

export interface RewardGuarantee {
  rarities: string[];
  count: number;
}

export type GuaranteeFieldResult =
  // value: undefined = リクエストに確定フィールドが無い（= 変更しない）
  | { ok: true; value: RewardGuarantee | undefined }
  | { ok: false; reason: string };

/**
 * DB（JSONB）から読んだ guaranteed_rarities を string[] へ正規化する。
 * 配列でない値・文字列でない要素・空文字は捨て、先頭出現を残して重複を除く。
 * 既存の孤立データ（削除済みカスタムレアリティなど）はここでは検証しない
 * （読み取りを壊さない。存在検証は保存時の validateGuaranteeRarityMembership）。
 */
export function normalizeStoredGuaranteedRarities(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

/** DB から読んだ guaranteed_count を 0〜MAX の整数へ正規化する（列欠落・不正値は 0）。 */
export function normalizeStoredGuaranteedCount(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return 0;
  return Math.min(n, MAX_GUARANTEED_COUNT);
}

/**
 * リクエスト body の guaranteedCount / guaranteedRarities を検証し、保存形へ正規化する。
 *
 * - どちらのキーも無い: `value: undefined`（変更なし）。
 * - 片方だけ指定: 常に 400 にする。count だけ・rarities だけの部分更新を許すと
 *   「count=2 だけ送って対象レアリティが古いまま」のような意図しない組み合わせが
 *   できるため、確定枠は count と rarities をセットで送らせる。
 *   ただし count=0 のときは rarities を省略できる（= 確定なしへのクリア）。
 * - guaranteedCount: 0〜effectiveDrawCount の整数。effectiveDrawCount<=1（単発）は 0 のみ。
 * - guaranteedRarities: 文字列配列。trim + NFC 正規化後、1〜MAX_RARITY_KEY_LENGTH 文字、
 *   制御文字・Bidi override 禁止、重複は先頭出現を残して除去、要素数は MAX_GUARANTEED_RARITIES 以下。
 *   count=0 のときは入力に関わらず [] へ正規化する（CHECK と意味を揃える）。
 *   count>0 のときは1件以上必須。
 *
 * レアリティ名が既定4種か配信者の custom_rarities に存在するかは DB 状態が必要なため、
 * 呼び出し側が validateGuaranteeRarityMembership で行う。
 */
export function resolveGuaranteeFields(
  body: Record<string, unknown>,
  effectiveDrawCount: number,
): GuaranteeFieldResult {
  const countProvided = Object.hasOwn(body, "guaranteedCount");
  const raritiesProvided = Object.hasOwn(body, "guaranteedRarities");

  if (!countProvided && !raritiesProvided) {
    return { ok: true, value: undefined };
  }
  if (!countProvided) {
    return { ok: false, reason: "guaranteedCount is required when guaranteedRarities is given" };
  }

  const count = body.guaranteedCount;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 0 || count > MAX_GUARANTEED_COUNT) {
    return { ok: false, reason: `guaranteedCount must be an integer between 0 and ${MAX_GUARANTEED_COUNT}` };
  }
  // 単発（draw_count<=1）に確定枠は無い。count>draw_count も CHECK 違反になるため先に拒否する。
  if (count > Math.max(effectiveDrawCount, 0) || (effectiveDrawCount <= 1 && count > 0)) {
    return { ok: false, reason: "guaranteedCount must not exceed drawCount (and must be 0 for a single draw)" };
  }

  if (count === 0) {
    // 確定なしは常に空配列へ正規化。rarities が送られていても形だけ検証せず捨てる
    // （UI が「0枚に戻した」ときに選択状態を送ってきても保存形は一意にする）。
    return { ok: true, value: { rarities: [], count: 0 } };
  }

  if (!raritiesProvided || !Array.isArray(body.guaranteedRarities)) {
    return { ok: false, reason: "guaranteedRarities must be an array when guaranteedCount > 0" };
  }
  // 生配列の長さをループ前に制限する（#2130）。重複除去後の件数チェックだけでは、
  // 同一要素を大量に並べた巨大配列の走査を止められないため、入口で弾く。
  if (body.guaranteedRarities.length > MAX_GUARANTEED_RARITIES_INPUT) {
    return { ok: false, reason: `guaranteedRarities must have at most ${MAX_GUARANTEED_RARITIES_INPUT} entries` };
  }

  const seen = new Set<string>();
  const rarities: string[] = [];
  for (const raw of body.guaranteedRarities as unknown[]) {
    if (typeof raw !== "string") {
      return { ok: false, reason: "guaranteedRarities must contain only strings" };
    }
    const key = raw.trim().normalize("NFC");
    if (
      key.length < 1
      || key.length > MAX_RARITY_KEY_LENGTH
      || RARITY_CONTROL_CHAR_REGEX.test(key)
      || RARITY_BIDI_OVERRIDE_REGEX.test(key)
    ) {
      return { ok: false, reason: "guaranteedRarities contains an invalid rarity name" };
    }
    if (seen.has(key)) continue;
    seen.add(key);
    rarities.push(key);
    // 巨大配列での O(n) 処理を避けるため、重複除去後の件数が上限を超えた時点で打ち切る。
    if (rarities.length > MAX_GUARANTEED_RARITIES) {
      return { ok: false, reason: `guaranteedRarities must have at most ${MAX_GUARANTEED_RARITIES} entries` };
    }
  }
  if (rarities.length === 0) {
    return { ok: false, reason: "guaranteedRarities must have at least one rarity when guaranteedCount > 0" };
  }

  return { ok: true, value: { rarities, count } };
}

/**
 * #2130: custom_rarities から削除・改名（一覧から旧名が外れた）された
 * レアリティ名を、保存済みの確定枠へ伝播するための純粋関数。
 * streamer/settings の保存時に各追加報酬の guaranteed_rarities / guaranteed_count
 * へ適用する。
 *
 * - removedNames に含まれる名前だけを取り除く。既定レアリティや残存する
 *   カスタムレアリティは対象外。新名の自動追加はしない（確定枠は明示的な
 *   オプトイン集合であり、改名先を推測で足すと意図しないレアリティが
 *   確定対象になる）。
 * - 取り除いた結果が空になるときは count も 0 にする（DB の CHECK
 *   streamer_additional_gacha_rewards_guarantee_consistent が count>0 に
 *   1件以上のレアリティを要求するため）。残りがあるときは既存の枚数を
 *   維持する（枚数は連数との関係でのみ制約され、対象集合の縮小では変わらない）。
 * - 取り除く対象が無い（= 書き換え不要）ときは null を返す。
 */
export function planGuaranteeRarityRemoval(
  storedRarities: unknown,
  storedCount: unknown,
  removedNames: readonly string[],
): { rarities: string[]; count: number } | null {
  // 既定レアリティは custom_rarities に現れないため removedNames には来ないはずだが、
  // 万一混ざっても確定枠から既定名を消さないよう除外しておく。
  const removed = new Set(removedNames.filter((name) => !DEFAULT_RARITY_VALUES.has(name)));
  const current = normalizeStoredGuaranteedRarities(storedRarities);
  const next = current.filter((name) => !removed.has(name));
  if (next.length === current.length) return null;
  return {
    rarities: next,
    count: next.length === 0 ? 0 : normalizeStoredGuaranteedCount(storedCount),
  };
}

/**
 * 保存時の存在検証: 指定レアリティが既定4種または配信者の custom_rarities に含まれるか。
 * 含まれない最初の名前を返す（全て許可なら null）。
 *
 * `currentRarities`（PUT で DB に既にある値）と同じ要素は免除する。配信者がカスタム
 * レアリティを削除した後も、他の項目（連数やパック）を編集しただけで保存が 400 に
 * ならないようにするため（パックの findUnregisteredRewardPackName と同じ「孤立参照は
 * 値を変えない限り壊れない」方針）。POST では現在値が無いので空配列を渡す。
 */
export function findUnknownGuaranteeRarity(
  next: readonly string[],
  customRarities: readonly string[],
  currentRarities: readonly string[] = [],
): string | null {
  for (const name of next) {
    if (DEFAULT_RARITY_VALUES.has(name)) continue;
    if (customRarities.includes(name)) continue;
    if (currentRarities.includes(name)) continue;
    return name;
  }
  return null;
}
