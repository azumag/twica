import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { detectNonAdditiveStatements } from "../../scripts/lib/db-migrate-core.js";

/**
 * 候補つき出品の欲しいカード複数化（20261224030000_trade_multi_wanted.sql）の
 * 契約テスト。RPC の実挙動は tests/integration/trade-requests-pg.test.ts が実
 * PostgreSQL で検証し、ここでは追加のみ・権限・既存 RPC を変えないことを固定する。
 */
const migration = readFileSync(
  join(process.cwd(), "db/planetscale/migrations/20261224030000_trade_multi_wanted.sql"),
  "utf8",
);

function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

describe("trade multi-wanted migration", () => {
  it("is an additive PlanetScale transaction migration with lock_timeout", () => {
    expect(migration).toMatch(
      /^-- migration-transaction: required\n-- migration-providers: planetscale\n/,
    );
    expect(migration).not.toMatch(/^-- app-first/m);
    const statements = code(migration).split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'");
    expect(detectNonAdditiveStatements(migration)).toEqual([]);
    const sql = code(migration);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bALTER TABLE\b/i);
  });

  it("stores only the second and later wanted cards in a cascading table", () => {
    const sql = code(migration);
    expect(sql).toContain("CREATE TABLE public.trade_request_wanted_options");
    expect(sql).toContain(
      "request_id uuid NOT NULL REFERENCES public.trade_requests(id) ON DELETE CASCADE",
    );
    expect(sql).toContain("position smallint NOT NULL CHECK (position BETWEEN 2 AND 5)");
    expect(sql).toContain("card_id uuid REFERENCES public.cards(id) ON DELETE SET NULL");
    expect(sql).toContain("PRIMARY KEY (request_id, position)");
    expect(sql).toContain(
      "CONSTRAINT trade_request_wanted_options_card_unique UNIQUE (request_id, card_id)",
    );
    expect(sql).toContain(
      "CREATE INDEX idx_trade_request_wanted_options_card_id\n  ON public.trade_request_wanted_options (card_id)",
    );
  });

  it("adds a new create RPC and an overloaded accept RPC, and guards the old accept", () => {
    const sql = code(migration);
    expect(sql).toContain(
      "CREATE FUNCTION public.create_trade_request_multi_wanted(",
    );
    expect(sql).toContain(
      "CREATE FUNCTION public.accept_trade_request_choice(\n  p_twitch_user_id text,\n  p_trade_request_id uuid,\n  p_request_id uuid,\n  p_chosen_position smallint,\n  p_given_card_id uuid\n)",
    );
    // 既存の4引数版はシグネチャを変えず、位置1削除時に残りの選択肢があれば
    // キャンセルしない分岐だけを足す（新しい表の行は旧アプリでは作られない）。
    expect(sql).toContain("CREATE OR REPLACE FUNCTION public.accept_trade_request_choice(");
    expect(sql).toContain("SELECT 1 FROM public.trade_request_wanted_options o");
    expect(sql).toContain("WHERE o.request_id = v_request.id AND o.card_id IS NOT NULL");
    expect(sql).not.toContain(
      "CREATE OR REPLACE FUNCTION public.create_trade_request(",
    );
    // 作成は既存 RPC に検証・拘束・履歴を任せ、欲しいカードの追加分だけを保存する。
    expect(sql).toContain("v_result := public.create_trade_request(");
    // 応諾は選んだ欲しいカードを1種類目と入れ替えてから既存の応諾へ渡す。
    expect(sql).toContain("UPDATE public.trade_requests\n    SET wanted_card_id = v_option.card_id");
    expect(sql).toContain("WHEN SQLSTATE 'TWR01' THEN");
    // option の所属を探れないよう、選択可否を所属と独立に検証し、option 行は
    // カード削除との競合に備えてロックしてから読む。
    expect(sql).toContain("IF NOT public.trade_request_card_visible(v_user_id, p_given_card_id)");
    expect(sql).toContain(
      "WHERE request_id = v_request.id AND card_id = p_given_card_id\n  FOR UPDATE;",
    );
    expect(sql).toContain("IF v_request.wanted_card_id IS DISTINCT FROM p_given_card_id THEN");
  });

  it("grants the new table and RPCs only to service_role", () => {
    const sql = code(migration);
    expect(sql).toContain(
      "REVOKE ALL ON TABLE public.trade_request_wanted_options FROM PUBLIC, anon, authenticated;",
    );
    expect(sql).toContain(
      "GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_request_wanted_options TO service_role;",
    );
    for (const signature of [
      "create_trade_request_multi_wanted(text, uuid[], uuid[], smallint[], uuid)",
      "accept_trade_request_choice(text, uuid, uuid, smallint, uuid)",
    ]) {
      expect(sql).toContain(
        `REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC, anon, authenticated;`,
      );
      expect(sql).toContain(
        `GRANT EXECUTE ON FUNCTION public.${signature} TO service_role;`,
      );
    }
  });
});
