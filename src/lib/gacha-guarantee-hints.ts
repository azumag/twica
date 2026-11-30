import { resolveRarityWeightsForPool } from "@/lib/rarity-weight-calculator";
import { DEFAULT_PACK_SENTINEL } from "@/lib/validation/collection-name";

/**
 * レアリティ確定枠の設定画面で使う、純粋な判定ヘルパー（API・抽選には使わない）。
 *
 * 設定 UI は保存を妨げずに「このままだと確定枠は通常抽選にフォールバックする」ことを
 * 注意書きで知らせる。抽選側（GachaService.executeGachaWithoutRepeatProtection）の
 * フォールバック条件と同じ規則で判定する。
 */

/** クイックプリセット。順序の定義が無いカスタムレアリティは含めない。 */
export const GUARANTEE_PRESETS = [
  { id: "rareUp", rarities: ["rare", "epic", "legendary"] },
  { id: "epicUp", rarities: ["epic", "legendary"] },
  { id: "legendaryOnly", rarities: ["legendary"] },
] as const;

/** 選択中レアリティがプリセットと同じ集合ならその id（バッジを「エピック以上」と短く表示する用）。 */
export function matchGuaranteePreset(rarities: readonly string[]): (typeof GUARANTEE_PRESETS)[number]["id"] | null {
  const set = new Set(rarities);
  const hit = GUARANTEE_PRESETS.find(
    (preset) => preset.rarities.length === set.size && preset.rarities.every((r) => set.has(r)),
  );
  return hit?.id ?? null;
}

/** 確定枚数>0 なのに対象レアリティが未選択（保存すると API が 400 を返す組み合わせ）。 */
export function isGuaranteeIncomplete(count: number, rarities: readonly string[]): boolean {
  return count > 0 && rarities.length === 0;
}

export interface GuaranteeHintCard {
  rarity: string;
  collection_name: string | null;
  is_active?: boolean | null;
}

export interface GuaranteeHintInput {
  rarities: readonly string[];
  /** 報酬に割り当てたパック（[] = 全カード）。 */
  packNames: readonly string[];
  cards: readonly GuaranteeHintCard[];
  rarityWeights: Record<string, number> | null | undefined;
  rarityWeightsScope: string | null | undefined;
  packRarityWeights: Record<string, Record<string, number>> | null | undefined;
}

export type GuaranteePoolHint = "no_cards" | "zero_weight" | null;

/**
 * 確定プールが空（no_cards）か、自動配分で対象レアリティの重みが全て 0（zero_weight）かを返す。
 * 発行上限による売り切れは設定時点では分からないため考慮しない（抽選側が実行時に
 * 通常プールへフォールバックする）。
 *
 * 重みの解決は抽選と同じ: 2パック以上はグローバル重み、1パックはそのパックの解決結果、
 * パック未指定（全カード）は自動配分を使わない（drop_rate ベース）ので zero_weight にならない。
 */
export function getGuaranteePoolHint(input: GuaranteeHintInput): GuaranteePoolHint {
  const { rarities, packNames, cards, rarityWeights, rarityWeightsScope, packRarityWeights } = input;
  if (rarities.length === 0) return null;

  const includeDefaultPack = packNames.includes(DEFAULT_PACK_SENTINEL);
  const namedPacks = packNames.filter((name) => name !== DEFAULT_PACK_SENTINEL);
  const inScope = (card: GuaranteeHintCard) =>
    packNames.length === 0 ||
    (card.collection_name === null ? includeDefaultPack : namedPacks.includes(card.collection_name));

  const rarityFilter = new Set(rarities);
  const guaranteedPool = cards.filter(
    (card) => card.is_active !== false && inScope(card) && rarityFilter.has(card.rarity),
  );
  if (guaranteedPool.length === 0) return "no_cards";

  const globalWeights =
    rarityWeights && Object.keys(rarityWeights).length > 0 ? rarityWeights : null;
  const resolved =
    packNames.length >= 2
      ? globalWeights
      : packNames.length === 1
        ? resolveRarityWeightsForPool(rarityWeightsScope, rarityWeights, packRarityWeights, packNames[0])
        : null;
  if (!resolved) return null;

  const hasPositiveWeight = guaranteedPool.some((card) => {
    const weight = resolved[card.rarity];
    return typeof weight === "number" && Number.isFinite(weight) && weight > 0;
  });
  return hasPositiveWeight ? null : "zero_weight";
}
