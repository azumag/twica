import { describe, expect, it } from "vitest";
import {
  effectiveDisplayDurationMs,
  MAX_GIF_EXTENDED_DISPLAY_MS,
} from "@/lib/overlay-display-duration";

describe("effectiveDisplayDurationMs", () => {
  it("returns the fixed duration when no animation metadata exists", () => {
    expect(effectiveDisplayDurationMs(6, null)).toBe(6000);
    expect(effectiveDisplayDurationMs(6, undefined)).toBe(6000);
  });

  it("extends the display window when the GIF loop is longer than the fixed duration", () => {
    // 8秒のGIF: 固定6秒を8秒へ延長する（1ループを見せ切る）
    expect(effectiveDisplayDurationMs(6, 8000)).toBe(8000);
  });

  it("never shortens below the fixed duration even for a short GIF", () => {
    // 2秒のGIF: 固定6秒を維持する（延長のみで短縮はしない）
    expect(effectiveDisplayDurationMs(6, 2000)).toBe(6000);
  });

  it("caps the extension at 15 seconds so long GIFs cannot stall the queue", () => {
    expect(effectiveDisplayDurationMs(6, 60_000)).toBe(MAX_GIF_EXTENDED_DISPLAY_MS);
    expect(MAX_GIF_EXTENDED_DISPLAY_MS).toBe(15_000);
  });

  it("treats non-positive or non-finite durations as no metadata", () => {
    expect(effectiveDisplayDurationMs(6, 0)).toBe(6000);
    expect(effectiveDisplayDurationMs(6, -100)).toBe(6000);
    expect(effectiveDisplayDurationMs(6, Number.NaN)).toBe(6000);
    expect(effectiveDisplayDurationMs(6, Number.POSITIVE_INFINITY)).toBe(6000);
  });

  it("respects operator-configured fixed durations as the baseline", () => {
    // 固定10秒運用なら 8秒のGIFでは延長しない
    expect(effectiveDisplayDurationMs(10, 8000)).toBe(10_000);
    // 固定2秒運用なら 8秒のGIFで8秒へ延長する
    expect(effectiveDisplayDurationMs(2, 8000)).toBe(8000);
  });
});
