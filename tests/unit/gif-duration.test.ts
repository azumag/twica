import { describe, expect, it } from "vitest";
import { parseGifAnimationDurationMs } from "@/lib/gif-duration";

/**
 * 最小構成の GIF バイナリを組み立てるヘルパー。
 * Header + LSD(GCTなし) + [GCE(delay) + Image] * frames + Trailer
 * 画像データ自体はデコードされないため、パーサが構造を辿れる最低限だけを置く。
 */
function buildGif(frameDelaysCs: number[]): Buffer {
  const parts: number[] = [];
  // Header + Logical Screen Descriptor (1x1, no GCT)
  parts.push(...Buffer.from("GIF89a", "ascii"));
  parts.push(1, 0, 1, 0, 0, 0, 0);

  for (const delayCs of frameDelaysCs) {
    // Graphic Control Extension
    parts.push(0x21, 0xf9, 4, 0, delayCs & 0xff, (delayCs >> 8) & 0xff, 0, 0);
    // Image Descriptor (1x1, no LCT)
    parts.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0);
    // LZW min code size + 1 data sub-block (2 bytes) + terminator
    parts.push(2, 2, 0x44, 0x01, 0);
  }
  // Trailer
  parts.push(0x3b);
  return Buffer.from(parts);
}

describe("parseGifAnimationDurationMs", () => {
  it("sums frame delays across multiple frames (centiseconds → ms)", () => {
    // 50cs(500ms) × 3 フレーム = 1500ms
    expect(parseGifAnimationDurationMs(buildGif([50, 50, 50]))).toBe(1500);
  });

  it("normalizes zero/very-short delays to 100ms per frame (browser parity)", () => {
    // delay=0 は主要ブラウザで約100msで再生される。生値合計(0ms)では実再生時間と大きくずれる
    expect(parseGifAnimationDurationMs(buildGif([0, 0, 0]))).toBe(300);
    // 1cs(10ms) も同様に 100ms へ正規化する
    expect(parseGifAnimationDurationMs(buildGif([1, 1]))).toBe(200);
    // 2cs 以上は生値を使う
    expect(parseGifAnimationDurationMs(buildGif([2, 2]))).toBe(40);
  });

  it("returns null for a single-frame (non-animated) GIF", () => {
    expect(parseGifAnimationDurationMs(buildGif([50]))).toBeNull();
  });

  it("returns null for non-GIF content", () => {
    expect(parseGifAnimationDurationMs(Buffer.from("not a gif at all...."))).toBeNull();
    expect(parseGifAnimationDurationMs(Buffer.alloc(0))).toBeNull();
  });

  it("accepts GIF87a signature as well", () => {
    const gif = buildGif([10, 10]);
    Buffer.from("GIF87a", "ascii").copy(gif, 0);
    // 10cs = 100ms ≥ 正規化床なので 100*2 = 200ms
    expect(parseGifAnimationDurationMs(gif)).toBe(200);
  });

  it("returns null for truncated input", () => {
    const gif = buildGif([50, 50]);
    expect(parseGifAnimationDurationMs(gif.subarray(0, 14))).toBeNull();
  });

  it("handles a GIF with a global color table", () => {
    const parts: number[] = [];
    parts.push(...Buffer.from("GIF89a", "ascii"));
    // GCT flag set, size exponent 0 → 2^(0+1)=2 colors × 3 bytes = 6 bytes
    parts.push(1, 0, 1, 0, 0x80, 0, 0);
    parts.push(0, 0, 0, 255, 255, 255);
    for (const delayCs of [30, 30]) {
      parts.push(0x21, 0xf9, 4, 0, delayCs, 0, 0, 0);
      parts.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0);
      parts.push(2, 2, 0x44, 0x01, 0);
    }
    parts.push(0x3b);
    expect(parseGifAnimationDurationMs(Buffer.from(parts))).toBe(600);
  });

  it("skips comment/application extensions without counting them as frames", () => {
    const parts: number[] = [];
    parts.push(...Buffer.from("GIF89a", "ascii"));
    parts.push(1, 0, 1, 0, 0, 0, 0);
    // Comment extension: 0x21 0xFE, sub-block(3,"abc"), terminator
    parts.push(0x21, 0xfe, 3, 97, 98, 99, 0);
    // NETSCAPE application extension (looping) — must not affect the result
    parts.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0", "ascii"), 3, 1, 0, 0, 0);
    for (const delayCs of [25, 25]) {
      parts.push(0x21, 0xf9, 4, 0, delayCs, 0, 0, 0);
      parts.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0);
      parts.push(2, 2, 0x44, 0x01, 0);
    }
    parts.push(0x3b);
    expect(parseGifAnimationDurationMs(Buffer.from(parts))).toBe(500);
  });

  it("ignores loop count: infinite-loop GIFs still yield one loop duration", () => {
    // loop count = 0 (無限) の NETSCAPE extension があっても 1 ループ分だけを返す。
    // 上のテストが loop=0 を既に含むため、ここでは 2 フレーム 500ms が返ることを固定する
    const parts: number[] = [];
    parts.push(...Buffer.from("GIF89a", "ascii"));
    parts.push(1, 0, 1, 0, 0, 0, 0);
    parts.push(0x21, 0xff, 11, ...Buffer.from("NETSCAPE2.0", "ascii"), 3, 1, 0, 0, 0);
    for (const delayCs of [25, 25]) {
      parts.push(0x21, 0xf9, 4, 0, delayCs, 0, 0, 0);
      parts.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0);
      parts.push(2, 2, 0x44, 0x01, 0);
    }
    parts.push(0x3b);
    const result = parseGifAnimationDurationMs(Buffer.from(parts));
    expect(result).toBe(500);
  });
});
