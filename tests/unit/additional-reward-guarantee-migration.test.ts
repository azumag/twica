import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { resolve } from "path";
import { MAX_CUSTOM_RARITIES, RARITIES } from "@/lib/constants";
import {
  GUARANTEE_COLUMN_NAMES,
  MAX_GUARANTEED_COUNT,
  MAX_GUARANTEED_RARITIES,
} from "@/lib/validation/gacha-guarantee";

// レアリティ確定枠 migration の契約テスト。既存の migration テストと同じく SQL テキストへの
// 静的アサーションで、実DB実行ではない（実DB適用は CI の planetscale-migration-postgres が担う）。
const MIGRATIONS_DIR = resolve(__dirname, "../../db/planetscale/migrations");
const MIGRATION_FILE = "20261130120000_add_additional_reward_guaranteed_rarities.sql";
const PREVIOUS_FILE = "20261126120000_reconcile_unowned_card_visibility_items.sql";

const sql = readFileSync(resolve(MIGRATIONS_DIR, MIGRATION_FILE), "utf8");

/** コメントを落として空白を1つに潰す（書式差でなく意味の差だけを比べるため）。 */
function normalize(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}
const body = normalize(sql);

describe(`additional reward guarantee migration (${MIGRATION_FILE})`, () => {
  it("sorts after the previous newest migration", () => {
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    expect(files.indexOf(MIGRATION_FILE)).toBeGreaterThan(files.indexOf(PREVIOUS_FILE));
  });

  it("declares the transactional planetscale migration header and is not app-first (additive columns)", () => {
    expect(sql).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/);
    // 加法的な列追加は DB 先行で構わない。app-first を付けると昇格時に不要な分割を強いる。
    expect(sql).not.toMatch(/^-- app-first:/m);
  });

  it("adds guaranteed_rarities as NOT NULL JSONB default '[]' idempotently", () => {
    expect(body).toMatch(
      /ALTER TABLE public\.streamer_additional_gacha_rewards ADD COLUMN IF NOT EXISTS guaranteed_rarities JSONB NOT NULL DEFAULT '\[\]'::jsonb;/i,
    );
  });

  it("adds guaranteed_count as NOT NULL INTEGER default 0 idempotently", () => {
    expect(body).toMatch(
      /ALTER TABLE public\.streamer_additional_gacha_rewards ADD COLUMN IF NOT EXISTS guaranteed_count INTEGER NOT NULL DEFAULT 0;/i,
    );
  });

  it.each([
    "streamer_additional_gacha_rewards_guaranteed_rarities_valid",
    "streamer_additional_gacha_rewards_guaranteed_count_valid",
    "streamer_additional_gacha_rewards_guarantee_consistent",
  ])("re-applies %s idempotently (drop before add)", (constraint) => {
    expect(body).toMatch(new RegExp(`DROP CONSTRAINT IF EXISTS ${constraint};`, "i"));
    expect(body).toMatch(new RegExp(`ADD CONSTRAINT ${constraint} CHECK \\(`, "i"));
  });

  it("keeps the rarities array bound equal to the app constant (4 defaults + MAX_CUSTOM_RARITIES)", () => {
    const match = body.match(
      /jsonb_typeof\(guaranteed_rarities\) = 'array' AND jsonb_array_length\(guaranteed_rarities\) <= (\d+)/i,
    );
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_GUARANTEED_RARITIES);
    expect(MAX_GUARANTEED_RARITIES).toBe(RARITIES.length + MAX_CUSTOM_RARITIES);
    expect(MAX_GUARANTEED_RARITIES).toBe(54);
  });

  it("keeps the count bound equal to the app constant (0..15)", () => {
    const match = body.match(/guaranteed_count >= 0 AND guaranteed_count <= (\d+)/i);
    expect(match).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_GUARANTEED_COUNT);
  });

  it("requires a multi-draw, count <= draw_count and a non-empty rarity list whenever the guarantee is active", () => {
    expect(body).toMatch(
      /guaranteed_count = 0 OR \( draw_count >= 2 AND guaranteed_count <= draw_count AND jsonb_array_length\(guaranteed_rarities\) > 0 \)/i,
    );
  });

  it("only touches the additional rewards table (no backfill, no other table)", () => {
    expect(body).not.toMatch(/\bUPDATE\b|\bINSERT\b|\bDELETE\b/i);
    const tables = [...body.matchAll(/ALTER TABLE ([\w.]+)/gi)].map((m) => m[1]);
    expect(new Set(tables)).toEqual(new Set(["public.streamer_additional_gacha_rewards"]));
  });

  it("names exactly the columns the app uses to detect the deploy window (42703)", () => {
    for (const column of GUARANTEE_COLUMN_NAMES) {
      expect(body).toContain(`ADD COLUMN IF NOT EXISTS ${column} `);
    }
    expect(GUARANTEE_COLUMN_NAMES).toHaveLength(2);
  });
});
