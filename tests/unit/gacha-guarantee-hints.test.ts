import { describe, expect, it } from "vitest";
import {
  getGuaranteePoolHint,
  isGuaranteeIncomplete,
  matchGuaranteePreset,
} from "@/lib/gacha-guarantee-hints";
import { DEFAULT_PACK_SENTINEL } from "@/lib/validation/collection-name";

const card = (rarity: string, collection_name: string | null = null, is_active = true) => ({
  rarity,
  collection_name,
  is_active,
});

const base = {
  rarityWeights: null,
  rarityWeightsScope: "global",
  packRarityWeights: null,
} as const;

describe("matchGuaranteePreset", () => {
  it("matches presets as sets regardless of order", () => {
    expect(matchGuaranteePreset(["legendary", "epic"])).toBe("epicUp");
    expect(matchGuaranteePreset(["epic", "rare", "legendary"])).toBe("rareUp");
    expect(matchGuaranteePreset(["legendary"])).toBe("legendaryOnly");
  });
  it("returns null for any other selection", () => {
    expect(matchGuaranteePreset(["epic"])).toBeNull();
    expect(matchGuaranteePreset(["epic", "legendary", "mythic"])).toBeNull();
    expect(matchGuaranteePreset([])).toBeNull();
  });
});

describe("isGuaranteeIncomplete", () => {
  it("is true only for count > 0 with no rarities", () => {
    expect(isGuaranteeIncomplete(1, [])).toBe(true);
    expect(isGuaranteeIncomplete(0, [])).toBe(false);
    expect(isGuaranteeIncomplete(2, ["epic"])).toBe(false);
  });
});

describe("getGuaranteePoolHint", () => {
  it("returns null when nothing is selected", () => {
    expect(getGuaranteePoolHint({ ...base, rarities: [], packNames: [], cards: [] })).toBeNull();
  });

  it("reports no_cards when no active card of the target rarities exists (all packs)", () => {
    expect(
      getGuaranteePoolHint({ ...base, rarities: ["legendary"], packNames: [], cards: [card("common"), card("epic")] }),
    ).toBe("no_cards");
  });

  it("ignores inactive cards", () => {
    expect(
      getGuaranteePoolHint({ ...base, rarities: ["epic"], packNames: [], cards: [card("epic", null, false)] }),
    ).toBe("no_cards");
  });

  it("scopes the pool to the selected packs, with __default__ meaning uncategorized cards", () => {
    const cards = [card("epic", "weapons"), card("legendary", null)];
    expect(getGuaranteePoolHint({ ...base, rarities: ["epic"], packNames: ["weapons"], cards })).toBeNull();
    expect(getGuaranteePoolHint({ ...base, rarities: ["epic"], packNames: ["characters"], cards })).toBe("no_cards");
    expect(getGuaranteePoolHint({ ...base, rarities: ["legendary"], packNames: ["weapons"], cards })).toBe("no_cards");
    expect(
      getGuaranteePoolHint({ ...base, rarities: ["legendary"], packNames: ["weapons", DEFAULT_PACK_SENTINEL], cards }),
    ).toBeNull();
  });

  it("reports zero_weight when auto weights give every target rarity present in the pack 0%", () => {
    const cards = [card("legendary", "weapons"), card("common", "weapons")];
    expect(
      getGuaranteePoolHint({
        rarities: ["legendary"],
        packNames: ["weapons"],
        cards,
        rarityWeights: { common: 100, legendary: 0 },
        rarityWeightsScope: "global",
        packRarityWeights: null,
      }),
    ).toBe("zero_weight");
    // 重みに無いレアリティも 0 扱い（computeEffectiveWeights と同じ）。
    expect(
      getGuaranteePoolHint({
        rarities: ["legendary"],
        packNames: ["weapons"],
        cards,
        rarityWeights: { common: 100 },
        rarityWeightsScope: "global",
        packRarityWeights: null,
      }),
    ).toBe("zero_weight");
  });

  it("does not warn when at least one target rarity in the pool has a positive weight", () => {
    const cards = [card("legendary", "weapons"), card("epic", "weapons")];
    expect(
      getGuaranteePoolHint({
        rarities: ["epic", "legendary"],
        packNames: ["weapons"],
        cards,
        rarityWeights: { epic: 10, legendary: 0 },
        rarityWeightsScope: "global",
        packRarityWeights: null,
      }),
    ).toBeNull();
  });

  it("does not use auto weights for an all-packs reward (manual drop_rate draw)", () => {
    expect(
      getGuaranteePoolHint({
        rarities: ["legendary"],
        packNames: [],
        cards: [card("legendary")],
        rarityWeights: { common: 100 },
        rarityWeightsScope: "global",
        packRarityWeights: null,
      }),
    ).toBeNull();
  });

  it("uses the per-pack override for a single pack and the global weights for 2+ packs", () => {
    const cards = [card("legendary", "weapons"), card("legendary", "characters")];
    const weights = {
      rarityWeights: { legendary: 5 },
      rarityWeightsScope: "per_pack",
      packRarityWeights: { weapons: { legendary: 0 } },
    };
    expect(getGuaranteePoolHint({ ...weights, rarities: ["legendary"], packNames: ["weapons"], cards })).toBe(
      "zero_weight",
    );
    expect(getGuaranteePoolHint({ ...weights, rarities: ["legendary"], packNames: ["characters"], cards })).toBeNull();
    expect(
      getGuaranteePoolHint({ ...weights, rarities: ["legendary"], packNames: ["weapons", "characters"], cards }),
    ).toBeNull();
  });

  it("treats an empty rarity_weights object as manual mode", () => {
    expect(
      getGuaranteePoolHint({
        rarities: ["legendary"],
        packNames: ["weapons"],
        cards: [card("legendary", "weapons")],
        rarityWeights: {},
        rarityWeightsScope: "global",
        packRarityWeights: null,
      }),
    ).toBeNull();
  });
});
