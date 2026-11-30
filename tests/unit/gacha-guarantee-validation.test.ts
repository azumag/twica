import { describe, expect, it } from "vitest";
import {
  MAX_GUARANTEED_COUNT,
  MAX_GUARANTEED_RARITIES,
  MAX_GUARANTEED_RARITIES_INPUT,
  findUnknownGuaranteeRarity,
  normalizeStoredGuaranteedCount,
  normalizeStoredGuaranteedRarities,
  planGuaranteeRarityRemoval,
  resolveGuaranteeFields,
} from "@/lib/validation/gacha-guarantee";
import { MAX_RARITY_KEY_LENGTH } from "@/lib/constants";

describe("resolveGuaranteeFields", () => {
  it("returns value undefined (no change) when neither field is present", () => {
    expect(resolveGuaranteeFields({ drawCount: 5 }, 5)).toEqual({ ok: true, value: undefined });
  });

  it("accepts a valid count and normalizes rarities (trim, NFC, dedupe keeping first)", () => {
    const result = resolveGuaranteeFields(
      { guaranteedCount: 2, guaranteedRarities: [" epic ", "legendary", "epic", "épique"] },
      10,
    );
    expect(result).toEqual({
      ok: true,
      value: { count: 2, rarities: ["epic", "legendary", "épique"] },
    });
  });

  it("normalizes count 0 to an empty rarity list regardless of the rarities sent", () => {
    expect(resolveGuaranteeFields({ guaranteedCount: 0, guaranteedRarities: ["epic"] }, 10)).toEqual({
      ok: true,
      value: { count: 0, rarities: [] },
    });
    expect(resolveGuaranteeFields({ guaranteedCount: 0 }, 10)).toEqual({
      ok: true,
      value: { count: 0, rarities: [] },
    });
  });

  it("allows count equal to drawCount but rejects more", () => {
    expect(resolveGuaranteeFields({ guaranteedCount: 10, guaranteedRarities: ["epic"] }, 10).ok).toBe(true);
    expect(resolveGuaranteeFields({ guaranteedCount: 11, guaranteedRarities: ["epic"] }, 10).ok).toBe(false);
  });

  it("only allows 0 for a single draw (drawCount <= 1)", () => {
    expect(resolveGuaranteeFields({ guaranteedCount: 0 }, 1).ok).toBe(true);
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: ["epic"] }, 1).ok).toBe(false);
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: ["epic"] }, 0).ok).toBe(false);
  });

  it.each([
    ["non-integer", 1.5],
    ["negative", -1],
    ["string", "1"],
    ["null", null],
    ["above the max", MAX_GUARANTEED_COUNT + 1],
  ])("rejects a %s guaranteedCount", (_label, value) => {
    expect(resolveGuaranteeFields({ guaranteedCount: value, guaranteedRarities: ["epic"] }, 15).ok).toBe(false);
  });

  it("rejects rarities sent without a count (no partial updates)", () => {
    expect(resolveGuaranteeFields({ guaranteedRarities: ["epic"] }, 10).ok).toBe(false);
  });

  it("requires at least one rarity when count > 0", () => {
    expect(resolveGuaranteeFields({ guaranteedCount: 1 }, 10).ok).toBe(false);
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: [] }, 10).ok).toBe(false);
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: "epic" }, 10).ok).toBe(false);
  });

  it.each([
    ["non-string element", [1]],
    ["empty after trim", ["  "]],
    ["control character", ["ep\u0000ic"]],
    ["bidi override", ["ep‮ic"]],
    ["too long", ["x".repeat(MAX_RARITY_KEY_LENGTH + 1)]],
  ])("rejects a rarity list with a %s", (_label, rarities) => {
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: rarities }, 10).ok).toBe(false);
  });

  it("accepts the maximum length and the maximum number of distinct rarities", () => {
    const max = Array.from({ length: MAX_GUARANTEED_RARITIES }, (_, i) => `r${i}`);
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: max }, 10).ok).toBe(true);
    expect(
      resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: ["x".repeat(MAX_RARITY_KEY_LENGTH)] }, 10).ok,
    ).toBe(true);
    expect(
      resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: [...max, "overflow"] }, 10).ok,
    ).toBe(false);
  });

  it("counts the limit after de-duplication", () => {
    const duplicated = Array.from({ length: MAX_GUARANTEED_RARITIES * 2 }, () => "epic");
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: duplicated }, 10)).toEqual({
      ok: true,
      value: { count: 1, rarities: ["epic"] },
    });
  });

  it("rejects a raw array longer than the input cap before de-duplication (#2130)", () => {
    // 重複を大量に並べた巨大配列は、重複除去後の件数チェックに届く前に
    // 生配列長の上限で弾く（O(n) 走査の入口ゲート）。
    const oversized = Array.from({ length: MAX_GUARANTEED_RARITIES_INPUT + 1 }, () => "epic");
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: oversized }, 10).ok).toBe(false);
    const atCap = Array.from({ length: MAX_GUARANTEED_RARITIES_INPUT }, () => "epic");
    expect(resolveGuaranteeFields({ guaranteedCount: 1, guaranteedRarities: atCap }, 10)).toEqual({
      ok: true,
      value: { count: 1, rarities: ["epic"] },
    });
  });
});

describe("findUnknownGuaranteeRarity", () => {
  it("accepts the four default rarities without any custom rarity", () => {
    expect(findUnknownGuaranteeRarity(["common", "rare", "epic", "legendary"], [])).toBeNull();
  });

  it("accepts the streamer's custom rarities and reports the first unknown name", () => {
    expect(findUnknownGuaranteeRarity(["epic", "mythic"], ["mythic"])).toBeNull();
    expect(findUnknownGuaranteeRarity(["epic", "mythic", "ghost"], ["mythic"])).toBe("ghost");
  });

  it("exempts names already stored on the reward (orphaned custom rarity stays editable)", () => {
    expect(findUnknownGuaranteeRarity(["ghost"], [], ["ghost"])).toBeNull();
    expect(findUnknownGuaranteeRarity(["ghost", "new-ghost"], [], ["ghost"])).toBe("new-ghost");
  });
});

describe("planGuaranteeRarityRemoval (#2130)", () => {
  it("removes deleted/renamed custom rarity names and keeps the stored count", () => {
    expect(
      planGuaranteeRarityRemoval(["epic", "mythic", "legendary"], 2, ["mythic"]),
    ).toEqual({ rarities: ["epic", "legendary"], count: 2 });
  });

  it("returns count 0 when nothing remains (CHECK consistency)", () => {
    expect(planGuaranteeRarityRemoval(["mythic"], 1, ["mythic"])).toEqual({
      rarities: [],
      count: 0,
    });
  });

  it("returns null when no stored rarity was removed", () => {
    expect(planGuaranteeRarityRemoval(["epic"], 1, ["mythic"])).toBeNull();
    expect(planGuaranteeRarityRemoval([], 0, ["mythic"])).toBeNull();
    expect(planGuaranteeRarityRemoval(null, undefined, ["mythic"])).toBeNull();
  });

  it("does not remove default rarities even if listed in removedNames", () => {
    // 呼び出し側は custom_rarities の差分だけを渡すが、防御的に既定名が
    // removedNames に混ざっても保存値からは取り除かない。
    expect(planGuaranteeRarityRemoval(["epic", "mythic"], 1, ["epic", "mythic"])).toEqual({
      rarities: ["epic"],
      count: 1,
    });
  });
});

describe("stored value normalizers", () => {
  it("normalizes JSONB rarities: drops non-strings/empties and de-duplicates", () => {
    expect(normalizeStoredGuaranteedRarities(["epic", "epic", 1, "", null, "legendary"])).toEqual(["epic", "legendary"]);
    expect(normalizeStoredGuaranteedRarities(null)).toEqual([]);
    expect(normalizeStoredGuaranteedRarities("epic")).toEqual([]);
  });

  it("normalizes the stored count to 0..max integers", () => {
    expect(normalizeStoredGuaranteedCount(3)).toBe(3);
    expect(normalizeStoredGuaranteedCount("4")).toBe(4);
    expect(normalizeStoredGuaranteedCount(undefined)).toBe(0);
    expect(normalizeStoredGuaranteedCount(-2)).toBe(0);
    expect(normalizeStoredGuaranteedCount(2.5)).toBe(0);
    expect(normalizeStoredGuaranteedCount(99)).toBe(MAX_GUARANTEED_COUNT);
  });
});
