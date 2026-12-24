import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { cardAnimationDuration } from "@/lib/db/schema";
import { logger } from "@/lib/logger.server";
import {
  readCardAnimationDurations,
  writeCardAnimationDurationMs,
  normalizeAnimationDurationMs,
  MAX_ANIMATION_DURATION_MS,
} from "@/lib/card-animation-duration";

vi.mock("@/lib/logger.server", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function mockSelect(where: () => Promise<unknown>) {
  vi.mocked(getDb).mockResolvedValue({
    db: { select: () => ({ from: () => ({ where }) }) },
    sql: {},
  } as never);
}

describe("readCardAnimationDurations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("カード id ごとの値を返す", async () => {
    mockSelect(async () => [{ id: "card-1", animation_duration_ms: 1500 }]);
    await expect(readCardAnimationDurations(["card-1"])).resolves.toEqual(
      new Map([["card-1", 1500]]),
    );
  });

  it("DB エラーでも throw せず空 Map へ縮退し、警告を残す", async () => {
    // 補足情報の失敗で overlay の結果配信（publish / 履歴 poll）を止めないための契約。
    mockSelect(async () => {
      throw Object.assign(new Error("permission denied"), { code: "42501" });
    });
    await expect(readCardAnimationDurations(["card-1"])).resolves.toEqual(new Map());
    expect(logger.warn).toHaveBeenCalledWith(
      "Failed to read card animation durations; using the fixed display time",
      expect.anything(),
    );
  });
});

describe("writeCardAnimationDurationMs", () => {
  it("カード id と配信者 id の両方で更新対象を絞る", async () => {
    const where = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getDb).mockResolvedValue({
      db: { update: () => ({ set: () => ({ where }) }) },
      sql: {},
    } as never);
    await expect(writeCardAnimationDurationMs("card-1", "streamer-1", 1500)).resolves.toBe(true);
    expect(where).toHaveBeenCalledWith(
      and(
        eq(cardAnimationDuration.id, "card-1"),
        eq(cardAnimationDuration.streamer_id, "streamer-1"),
      ),
    );
  });
});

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
