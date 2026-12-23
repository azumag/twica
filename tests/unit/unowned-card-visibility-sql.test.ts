import { describe, expect, it } from "vitest";

import { sql as drizzleSql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { streamers } from "@/lib/db/schema";
import {
  resolveUnownedCardVisibility,
  unownedCardItemVisibleSql,
} from "@/lib/unowned-card-visibility";

/**
 * SQL 版の未所持カード項目別公開（unownedCardItemVisibleSql）が、
 * TypeScript の resolveUnownedCardVisibility と同じ規則を表現して
 * いることを SQL テキストで固定する。
 *
 * #2113: 旧列からの導出（withoutItemColumns 経路）と OFF 取りこぼしガード
 * （旧規則 c）は撤去済み。SQL はマスタースイッチと対象項目列の AND だけを
 * 表現し、旧 show_unowned_card_details を一切参照しない。
 *
 * 実際の行解決（相関 EXISTS・NULL・is_active の組み合わせ）は
 * tests/integration/trade-visibility-pg.test.ts が実 PostgreSQL で検証する。
 */
/** 引用符は判定に不要なので落として、列名と式だけを比較する。 */
const render = (fragment: SQL) =>
  new PgDialect().sqlToQuery(drizzleSql`${fragment}`).sql.replace(/"/g, "");

const columns = {
  show_unowned_cards: streamers.show_unowned_cards,
  show_unowned_card_name: streamers.show_unowned_card_name,
  show_unowned_card_image: streamers.show_unowned_card_image,
  show_unowned_card_description: streamers.show_unowned_card_description,
};

describe("unownedCardItemVisibleSql: resolver との同値規則", () => {
  it.each(["name", "image", "description"] as const)(
    "rule a + b: %s はマスタースイッチと対象列の AND",
    (item) => {
      const sql = render(unownedCardItemVisibleSql(columns, item));
      expect(sql).toContain("streamers.show_unowned_cards = TRUE");
      expect(sql).toContain(`streamers.show_unowned_card_${item} = TRUE`);
    },
  );

  it("旧 show_unowned_card_details を一切参照しない（#2113）", () => {
    for (const item of ["name", "image", "description"] as const) {
      const sql = render(unownedCardItemVisibleSql(columns, item));
      expect(sql).not.toContain("show_unowned_card_details");
    }
  });

  it("項目ごとに参照する列が異なる（名前と画像の独立公開）", () => {
    const nameSql = render(unownedCardItemVisibleSql(columns, "name"));
    const imageSql = render(unownedCardItemVisibleSql(columns, "image"));
    expect(nameSql).toContain("streamers.show_unowned_card_name = TRUE");
    expect(nameSql).not.toContain("show_unowned_card_image");
    expect(imageSql).toContain("streamers.show_unowned_card_image = TRUE");
    expect(imageSql).not.toContain("show_unowned_card_name");
  });
});

describe("resolveUnownedCardVisibility: SQL と対応する TS 規則", () => {
  const resolved = (
    overrides: Partial<Parameters<typeof resolveUnownedCardVisibility>[0]>,
  ) => resolveUnownedCardVisibility({
    show_unowned_cards: true,
    show_unowned_card_name: false,
    show_unowned_card_image: false,
    show_unowned_card_description: false,
    ...overrides,
  });

  it("name-only / image-only は独立に解決する", () => {
    expect(resolved({ show_unowned_card_name: true })).toEqual({
      name: true,
      image: false,
      description: false,
    });
    expect(resolved({ show_unowned_card_image: true })).toEqual({
      name: false,
      image: true,
      description: false,
    });
  });

  it("マスタースイッチ a は SQL と同じ方向へ倒れる", () => {
    expect(resolved({
      show_unowned_cards: false,
      show_unowned_card_name: true,
      show_unowned_card_image: true,
      show_unowned_card_description: true,
    })).toEqual({ name: false, image: false, description: false });
  });
});
