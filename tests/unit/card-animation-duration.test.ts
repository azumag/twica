import { describe, expect, it } from "vitest";
import {
  normalizeAnimationDurationMs,
  MAX_ANIMATION_DURATION_MS,
} from "@/lib/card-animation-duration";

describe("normalizeAnimationDurationMs", () => {
  it("accepts positive integers within the cap", () => {
    expect(normalizeAnimationDurationMs(1500)).toBe(1500);
    expect(normalizeAnimationDurationMs(1)).toBe(1);
    expect(normalizeAnimationDurationMs(MAX_ANIMATION_DURATION_MS)).toBe(MAX_ANIMATION_DURATION_MS);
  });

  it("rejects non-integers, non-numbers, zero and negatives as null", () => {
    expect(normalizeAnimationDurationMs(1.5)).toBeNull();
    expect(normalizeAnimationDurationMs("1500")).toBeNull();
    expect(normalizeAnimationDurationMs(0)).toBeNull();
    expect(normalizeAnimationDurationMs(-100)).toBeNull();
    expect(normalizeAnimationDurationMs(null)).toBeNull();
    expect(normalizeAnimationDurationMs(undefined)).toBeNull();
    expect(normalizeAnimationDurationMs(Number.NaN)).toBeNull();
  });

  it("rejects over-cap values as null rather than clamping (no queue monopolization)", () => {
    expect(normalizeAnimationDurationMs(MAX_ANIMATION_DURATION_MS + 1)).toBeNull();
  });
});
