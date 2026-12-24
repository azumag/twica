import { describe, expect, it } from "vitest";

import { newestFirst } from "@/lib/trade-listings";
import type { TradeOfferDto } from "@/lib/trade";

/**
 * 一覧の合成順は、ページ範囲を決めた SQL の ORDER BY created_at DESC, id DESC と
 * 一致していなければならない。ずれるとページの境目で行が重複・欠落する。
 */
function listing(id: string, createdAt: string): TradeOfferDto {
  return { id, createdAt } as TradeOfferDto;
}

describe("newestFirst", () => {
  it("orders timestamps that differ only below a millisecond by their fractional digits", () => {
    // Date.parse はどちらも同じミリ秒に丸める。SQL はマイクロ秒で比べるので、
    // ここで小数部を見ないと .000001 の行と .000002 の行の順が入れ替わる。
    const later = listing("00000000-0000-4000-8000-000000000001", "2026-12-24T12:00:00.000002+00:00");
    const earlier = listing("00000000-0000-4000-8000-000000000002", "2026-12-24T12:00:00.000001+00:00");
    expect([earlier, later].sort(newestFirst).map((row) => row.id)).toEqual([
      later.id,
      earlier.id,
    ]);
  });

  it("pads shorter fractional parts so .5 sorts after .49", () => {
    const later = listing("00000000-0000-4000-8000-000000000003", "2026-12-24T12:00:00.5+00:00");
    const earlier = listing("00000000-0000-4000-8000-000000000004", "2026-12-24T12:00:00.49+00:00");
    expect([earlier, later].sort(newestFirst).map((row) => row.id)).toEqual([
      later.id,
      earlier.id,
    ]);
  });

  it("breaks exact timestamp ties by id descending, like the SQL", () => {
    const larger = listing("00000000-0000-4000-8000-00000000000b", "2026-12-24T12:00:00.123456+00:00");
    const smaller = listing("00000000-0000-4000-8000-00000000000a", "2026-12-24T12:00:00.123456+00:00");
    expect([smaller, larger].sort(newestFirst).map((row) => row.id)).toEqual([
      larger.id,
      smaller.id,
    ]);
  });
});
