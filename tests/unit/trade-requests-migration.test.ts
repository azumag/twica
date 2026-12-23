import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { detectNonAdditiveStatements } from "../../scripts/lib/db-migrate-core.js";

/**
 * トレード募集（20261222120000_trade_requests.sql）の契約テスト。
 * 実 RPC の挙動は tests/integration/trade-requests-pg.test.ts で実 PostgreSQL に
 * 対して検証し、ここでは SQL の文字列だけでは見落としやすい不変条件を固定する:
 *   - 追加のみ・lock_timeout・runtime ロールへの限定公開
 *   - 既存の trade_copy_locked 系 4引数版を残し、トリガーから新判定を呼ぶこと
 *   - 全 FK 列と逆引き列のインデックス（CASCADE / 逆引き性能）
 *   - RPC のシグネチャと主要な検証順序（冪等リプレイが状態判定より前）
 *   - アプリ側の定数と DB CHECK の一致
 * 設計書: tasks/plans/trade-requests.md v4。
 */

const migration = readFileSync(
  join(process.cwd(), "db/planetscale/migrations/20261222120000_trade_requests.sql"),
  "utf8",
);
const tradeSource = readFileSync(join(process.cwd(), "src/lib/trade-requests.ts"), "utf8");
const limitsSource = readFileSync(
  join(process.cwd(), "src/lib/trade-request-limits.ts"),
  "utf8",
);

/** 実行コード（行コメント・ブロックコメントを除去） */
function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
}

/** 指定シグネチャの関数定義本文を取り出す。 */
function functionBody(name: string, params: string[]): string {
  const paramPattern = params.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*,\\s*");
  const re = new RegExp(
    `CREATE (?:OR REPLACE )?FUNCTION public\\.${name}\\(\\s*${paramPattern}\\s*\\)[\\s\\S]*?\\n\\$\\$;`,
  );
  const match = code(migration).match(re);
  expect(match, `function not found: ${name}(${params.join(", ")})`).not.toBeNull();
  return match![0];
}

const REQUEST_COLS = [
  "requester_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE",
  "wanted_card_id uuid REFERENCES cards(id) ON DELETE SET NULL",
  "wanted_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE",
  "offered_streamer_id uuid REFERENCES streamers(id) ON DELETE CASCADE",
  "accepted_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL",
];
const CHOICE_COLS = [
  "request_id uuid NOT NULL REFERENCES trade_requests(id) ON DELETE CASCADE",
  "card_id uuid REFERENCES cards(id) ON DELETE SET NULL",
  "streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE",
];
const PROPOSAL_COLS = [
  "request_id uuid NOT NULL REFERENCES trade_requests(id) ON DELETE CASCADE",
  "proposer_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE",
  "offered_card_id uuid REFERENCES cards(id) ON DELETE SET NULL",
  "offered_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE",
  "wanted_card_id uuid REFERENCES cards(id) ON DELETE SET NULL",
  "wanted_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE",
];

describe("trade requests migration: 宣言・加法性・権限", () => {
  it("PlanetScale transaction migration として宣言し、先頭で lock_timeout を設定する", () => {
    expect(migration).toMatch(
      /^-- migration-transaction: required\n-- migration-providers: planetscale\n/,
    );
    const statements = code(migration).split(";").map((s) => s.trim()).filter(Boolean);
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'");
    expect(migration).not.toMatch(/^-- app-first/m);
  });

  it("db-migrate の非加法ガードにかからない（既存テーブル・列の破壊的変更なし）", () => {
    expect(detectNonAdditiveStatements(migration)).toEqual([]);
    const sql = code(migration);
    expect(sql).not.toMatch(/\bDROP\b/i);
    expect(sql).not.toMatch(/\bALTER TABLE\b/i);
  });

  it("新テーブル・新関数は runtime ロールにだけ公開し、PUBLIC/anon/authenticated から剥奪する", () => {
    const sql = code(migration);
    for (const table of [
      "trade_requests",
      "trade_request_choices",
      "trade_request_choice_extra_copies",
      "trade_request_proposals",
    ]) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`);
      expect(sql).toContain(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${table} TO service_role;`,
      );
    }
    const functions: Array<[string, string]> = [
      ["trade_copy_request_locked", "uuid"],
      ["trade_copy_locked_excluding", "uuid, uuid, uuid, uuid, uuid, uuid"],
      ["trade_copy_locked_excluding", "uuid, uuid, uuid, uuid"],
      ["trade_copy_locked", "uuid"],
      ["trade_offers_enforce_copy_lock", ""],
      ["trade_request_card_visible", "uuid, uuid"],
      ["trade_request_choices_json", "uuid"],
      ["trade_request_create_matches", "uuid, uuid, text, uuid[], smallint[]"],
      ["trade_request_proposal_matches", "uuid, uuid, uuid"],
      ["create_trade_request", "text, uuid, uuid[], smallint[], uuid"],
      ["cancel_trade_request", "text, uuid"],
      ["accept_trade_request_choice", "text, uuid, uuid, smallint"],
      ["create_trade_request_proposal", "text, uuid, uuid, uuid"],
      ["withdraw_trade_request_proposal", "text, uuid, uuid"],
      ["accept_trade_request_proposal", "text, uuid, uuid, uuid"],
    ];
    for (const [name, params] of functions) {
      expect(sql).toContain(
        `REVOKE ALL ON FUNCTION public.${name}(${params}) FROM PUBLIC, anon, authenticated;`,
      );
      expect(sql).toContain(
        `GRANT EXECUTE ON FUNCTION public.${name}(${params}) TO service_role;`,
      );
    }
  });
});

describe("trade requests migration: テーブル・FK・CHECK・インデックス", () => {
  const sql = code(migration);

  it("trade_requests の全 FK に ON DELETE と単独インデックスがある", () => {
    const table = sql.slice(
      sql.indexOf("CREATE TABLE public.trade_requests"),
      sql.indexOf("CREATE UNIQUE INDEX idx_trade_requests_requester_request"),
    );
    for (const col of REQUEST_COLS) expect(table).toContain(col);
    for (const idx of [
      "CREATE INDEX idx_trade_requests_requester_user_id ON public.trade_requests (requester_user_id);",
      "CREATE INDEX idx_trade_requests_wanted_card_id ON public.trade_requests (wanted_card_id);",
      "CREATE INDEX idx_trade_requests_wanted_streamer_id ON public.trade_requests (wanted_streamer_id);",
      "CREATE INDEX idx_trade_requests_offered_streamer_id ON public.trade_requests (offered_streamer_id);",
      "CREATE INDEX idx_trade_requests_accepted_by_user_id ON public.trade_requests (accepted_by_user_id);",
      "CREATE INDEX idx_trade_requests_accepted_proposal_id ON public.trade_requests (accepted_proposal_id);",
      "CREATE INDEX idx_trade_requests_accepted_user_card_id ON public.trade_requests (accepted_user_card_id);",
    ]) {
      expect(sql).toContain(idx);
    }
    // 成立状態の CHECK は accepted_by_user_id の削除（SET NULL）と衝突しない。
    const completion = table.slice(table.indexOf("CONSTRAINT trade_requests_completion CHECK"));
    expect(completion).toMatch(
      /status = 'completed'\s+AND accepted_request_id IS NOT NULL\s+AND accepted_user_card_id IS NOT NULL/,
    );
    expect(completion).not.toMatch(
      /status = 'completed'[\s\S]*?AND accepted_by_user_id IS NOT NULL/,
    );
    expect(completion).toContain("status <> 'completed'");
  });

  it("trade_request_choices の全 FK と逆引きインデックスがある", () => {
    const table = sql.slice(
      sql.indexOf("CREATE TABLE public.trade_request_choices"),
      sql.indexOf("CREATE TABLE public.trade_request_choice_extra_copies"),
    );
    for (const col of CHOICE_COLS) expect(table).toContain(col);
    for (const idx of [
      "CREATE INDEX idx_trade_request_choices_user_card_id ON public.trade_request_choices (user_card_id);",
      "CREATE INDEX idx_trade_request_choices_card_id ON public.trade_request_choices (card_id);",
      "CREATE INDEX idx_trade_request_choices_streamer_id ON public.trade_request_choices (streamer_id);",
    ]) {
      expect(sql).toContain(idx);
    }
    expect(table).toContain("CONSTRAINT trade_request_choices_card_unique UNIQUE (request_id, card_id)");
    expect(table).toContain(
      "CONSTRAINT trade_request_choices_user_card_unique UNIQUE (request_id, user_card_id)",
    );
    expect(table).toContain("CHECK (position BETWEEN 1 AND 5)");
    expect(table).toContain(
      "quantity smallint NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 200)",
    );
  });

  it("trade_request_choice_extra_copies の FK・複合主キー・逆引きインデックスがある", () => {
    const table = sql.slice(
      sql.indexOf("CREATE TABLE public.trade_request_choice_extra_copies"),
      sql.indexOf("CREATE TABLE public.trade_request_proposals"),
    );
    expect(table).toContain("request_id uuid NOT NULL");
    expect(table).toContain("position smallint NOT NULL");
    expect(table).toContain("user_card_id uuid NOT NULL");
    expect(table).toContain("PRIMARY KEY (request_id, position, user_card_id)");
    expect(table).toContain(
      "FOREIGN KEY (request_id, position)\n    REFERENCES public.trade_request_choices (request_id, position) ON DELETE CASCADE",
    );
    expect(sql).toContain(
      "CREATE INDEX idx_trade_request_choice_extra_copies_user_card_id\n  ON public.trade_request_choice_extra_copies (user_card_id);",
    );
  });

  it("trade_request_proposals の全 FK と逆引きインデックス、1人1提案の部分UNIQUEがある", () => {
    const table = sql.slice(
      sql.indexOf("CREATE TABLE public.trade_request_proposals"),
      sql.indexOf("CREATE TRIGGER update_trade_request_proposals_updated_at"),
    );
    for (const col of PROPOSAL_COLS) expect(table).toContain(col);
    for (const idx of [
      "CREATE INDEX idx_trade_request_proposals_request_id ON public.trade_request_proposals (request_id);",
      "CREATE INDEX idx_trade_request_proposals_proposer_user_id ON public.trade_request_proposals (proposer_user_id);",
      "CREATE INDEX idx_trade_request_proposals_offered_user_card_id\n  ON public.trade_request_proposals (offered_user_card_id);",
      "CREATE INDEX idx_trade_request_proposals_offered_card_id ON public.trade_request_proposals (offered_card_id);",
      "CREATE INDEX idx_trade_request_proposals_wanted_card_id ON public.trade_request_proposals (wanted_card_id);",
      "CREATE INDEX idx_trade_request_proposals_offered_streamer_id\n  ON public.trade_request_proposals (offered_streamer_id);",
      "CREATE INDEX idx_trade_request_proposals_wanted_streamer_id\n  ON public.trade_request_proposals (wanted_streamer_id);",
      "CREATE INDEX idx_trade_request_proposals_accepted_user_card_id\n  ON public.trade_request_proposals (accepted_user_card_id);",
    ]) {
      expect(sql).toContain(idx);
    }
    expect(sql).toContain(
      "CREATE UNIQUE INDEX idx_trade_request_proposals_proposer_idempotency\n  ON public.trade_request_proposals (proposer_user_id, request_idempotency);",
    );
    expect(sql).toContain(
      "CREATE UNIQUE INDEX idx_trade_request_proposals_active_request_proposer\n  ON public.trade_request_proposals (request_id, proposer_user_id) WHERE status = 'active';",
    );
    expect(sql).toContain("update_updated_at_column()");
  });
});

describe("trade requests migration: コピー拘束の組み込み", () => {
  it("trade_copy_locked_excluding の6引数版が募集候補と active 提案を拘束する", () => {
    const body = functionBody("trade_copy_locked_excluding", [
      "p_user_card_id uuid",
      "p_offer_id uuid",
      "p_auction_id uuid",
      "p_bid_id uuid",
      "p_request_id uuid",
      "p_proposal_id uuid",
    ]);
    expect(body).toContain("FROM public.trade_request_choices c");
    expect(body).toContain("JOIN public.trade_requests r ON r.id = c.request_id");
    expect(body).toContain("AND r.status = 'open'");
    expect(body).toContain("AND r.id IS DISTINCT FROM p_request_id");
    expect(body).toContain("FROM public.trade_request_proposals p");
    expect(body).toContain("AND p.status = 'active'");
    expect(body).toContain("AND p.id IS DISTINCT FROM p_proposal_id");
    expect(body).toContain("FROM public.trade_request_choice_extra_copies ce");
    expect(body).toContain("JOIN public.trade_request_choices c\n        ON c.request_id = ce.request_id AND c.position = ce.position");
  });

  it("既存4引数版と trade_copy_locked は6引数版へ NULL を渡す互換ラッパーとして残る", () => {
    const four = functionBody("trade_copy_locked_excluding", [
      "p_user_card_id uuid",
      "p_offer_id uuid",
      "p_auction_id uuid",
      "p_bid_id uuid",
    ]);
    expect(four).toContain(
      "SELECT public.trade_copy_locked_excluding(\n    p_user_card_id, p_offer_id, p_auction_id, p_bid_id, NULL::uuid, NULL::uuid\n  )",
    );
    const one = functionBody("trade_copy_locked", ["p_user_card_id uuid"]);
    expect(one).toContain(
      "SELECT public.trade_copy_locked_excluding(\n    p_user_card_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid\n  )",
    );
  });

  it("trade_offers_enforce_copy_lock は既存2判定に加えて募集側の判定を呼ぶ", () => {
    const body = functionBody("trade_offers_enforce_copy_lock", []);
    expect(body).toContain("public.trade_copy_auction_locked(NEW.offered_user_card_id)");
    expect(body).toContain("public.trade_copy_offer_extra_locked(NEW.offered_user_card_id)");
    expect(body).toContain("public.trade_copy_request_locked(NEW.offered_user_card_id)");
    expect(body).toContain("MESSAGE = 'TRADE_CARD_LOCKED'");
    // 代表コピーどうしの重複は従来どおり部分UNIQUEの23505に任せる。
    expect(body).not.toContain("NOT public.trade_copy_locked(NEW.offered_user_card_id)");
  });

  it("trade_copy_request_locked は open な募集候補と active 提案の両方を見る", () => {
    const body = functionBody("trade_copy_request_locked", ["p_user_card_id uuid"]);
    expect(body).toContain("FROM public.trade_request_choices c");
    expect(body).toContain("FROM public.trade_request_choice_extra_copies ce");
    expect(body).toContain("FROM public.trade_request_proposals p");
    expect(body).toContain("p.offered_user_card_id = p_user_card_id");
    expect(body).toContain("p.status = 'active'");
  });
});

describe("trade requests migration: RPC の検証順序", () => {
  it("create_trade_request は冪等リプレイを所有・可視性判定より前に置き、並行再送をロック後に再確認する", () => {
    const body = functionBody("create_trade_request", [
      "p_twitch_user_id text",
      "p_wanted_card_id uuid",
      "p_choice_card_ids uuid[]",
      "p_choice_quantities smallint[]",
      "p_request_id uuid",
    ]);
    const replay = body.indexOf("WHERE requester_user_id = v_user_id AND request_id = p_request_id");
    const owned = body.indexOf("RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED')");
    const lock = body.indexOf("ORDER BY uc.id\n    FOR UPDATE");
    const recheck = body.indexOf("SELECT * INTO v_existing FROM public.trade_requests");
    const limit = body.indexOf("IF v_open_count >= 10 THEN");
    expect(replay).toBeGreaterThan(-1);
    expect(replay).toBeLessThan(owned);
    expect(lock).toBeGreaterThan(-1);
    expect(recheck).toBeGreaterThan(lock);
    expect(recheck).toBeLessThan(limit);
    expect(body).toContain("ON CONFLICT (requester_user_id, request_id) DO NOTHING");
    expect(body).toContain("public.trade_request_create_matches");
    // 候補ごとの枚数検証と、代表 + 追加コピーの登録。
    expect(body).toContain("q.quantity < 1 OR q.quantity > 200");
    expect(body).toContain("v_choice_quantities[v_pos]");
    // 選定した ID を再ロックして所有・非拘束を数え直し、INSERT では選び直さない
    // （並行して空いた/別の出品が確保したコピーとの二重拘束を防ぐ）。
    expect(body).toContain(
      "PERFORM 1\n    FROM public.user_cards uc\n    WHERE uc.id = ANY(v_all_ids)\n    ORDER BY uc.id\n    FOR UPDATE;",
    );
    expect(body).toContain("IF v_locked_count <> cardinality(v_all_ids) THEN");
    expect(body).toContain(
      "v_pinned_ids := v_all_ids[(v_offset + 1):(v_offset + v_choice_quantities[v_pos])];",
    );
    expect(body.match(/array_agg\(picked\.id/g)).toHaveLength(1);
    expect(body).toContain("INSERT INTO public.trade_request_choice_extra_copies");
    expect(body).toContain("TRADE_REQUEST_CHOICE_EXTRA_INSERT_MISMATCH");
  });

  it("trade_request_create_matches は候補の並び順に依存せず card_id と quantity の集合で比較する", () => {
    const body = functionBody("trade_request_create_matches", [
      "p_trade_request_id uuid",
      "p_wanted_card_id uuid",
      "p_mode text",
      "p_choice_ids uuid[]",
      "p_choice_quantities smallint[]",
    ]);
    expect(body).toContain("coalesce(cardinality(p_choice_quantities), 0)");
    expect(body).toContain("c.quantity = x.quantity");
    expect(body).toContain("x.quantity = c.quantity");
    expect(body).not.toContain("WITH ORDINALITY");
  });

  it("accept_trade_request_choice はリプレイを状態・可視性より前に判定し、選んだ候補だけロックする", () => {
    const body = functionBody("accept_trade_request_choice", [
      "p_twitch_user_id text",
      "p_trade_request_id uuid",
      "p_request_id uuid",
      "p_chosen_position smallint",
    ]);
    const replay = body.indexOf("IF v_request.status = 'completed'");
    const notOpen = body.indexOf("IF v_request.status <> 'open' THEN");
    const visible = body.indexOf("public.trade_request_card_visible");
    expect(replay).toBeGreaterThan(-1);
    expect(replay).toBeLessThan(notOpen);
    expect(notOpen).toBeLessThan(visible);
    const lock = body.indexOf("SELECT array_agg(lock_target.id) INTO v_lock_ids");
    expect(lock).toBeGreaterThan(-1);
    expect(body.slice(lock, lock + 900)).toContain("unnest(v_choice_copy_ids) AS chosen(id)");
    expect(body).toContain("FROM public.trade_request_choice_extra_copies ce");
    expect(body).toContain("cardinality(v_choice_copy_ids) <> v_choice.quantity");
    expect(body).toContain("public.trade_copy_locked_excluding(");
    expect(body).toContain(
      "uc.id, NULL::uuid, NULL::uuid, NULL::uuid, v_request.id, NULL::uuid",
    );
    expect(body).toContain("IF v_choice_update_count <> v_choice.quantity THEN");
    expect(body).toContain("INSERT INTO public.trade_offer_extra_copies");
    expect(body).toContain("INSERT INTO public.trade_offers");
  });

  it("create_trade_request_proposal は users 行ロック後にリプレイを再確認し、A の所有確認を可視性より前に置く", () => {
    const body = functionBody("create_trade_request_proposal", [
      "p_twitch_user_id text",
      "p_trade_request_id uuid",
      "p_wanted_card_id uuid",
      "p_request_id uuid",
    ]);
    const firstReplay = body.indexOf("WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id");
    const lock = body.indexOf("PERFORM 1 FROM public.users WHERE id = v_user_id FOR NO KEY UPDATE");
    const secondReplay = body.indexOf("WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id", firstReplay + 1);
    const owned = body.indexOf("IF NOT EXISTS (\n    SELECT 1 FROM public.user_cards\n    WHERE user_id = v_user_id AND card_id = v_request.wanted_card_id");
    expect(firstReplay).toBeGreaterThan(-1);
    expect(lock).toBeGreaterThan(-1);
    expect(secondReplay).toBeGreaterThan(lock);
    expect(owned).toBeGreaterThan(secondReplay);
    expect(body).toContain("idx_trade_request_proposals_proposer_idempotency");
    expect(body).toContain("idx_trade_request_proposals_active_request_proposer");
    expect(body).toContain("public.trade_request_proposal_matches");
  });

  it("accept_trade_request_proposal はリプレイを状態判定より前に置き、採用後の他提案を lost にする", () => {
    const body = functionBody("accept_trade_request_proposal", [
      "p_twitch_user_id text",
      "p_trade_request_id uuid",
      "p_proposal_id uuid",
      "p_request_id uuid",
    ]);
    const replay = body.indexOf("IF v_request.status = 'completed'");
    const notOpen = body.indexOf("IF v_request.status <> 'open' THEN");
    expect(replay).toBeGreaterThan(-1);
    expect(replay).toBeLessThan(notOpen);
    expect(body).toContain("SET status = 'lost'");
    expect(body).toContain("INSERT INTO public.trade_offers");
    // A（募集の欲しいカード）の削除だけが募集全体と全 active 提案を閉じる。
    // 提案側の求めるカード B が削除された場合は、その提案だけを cancelled にする。
    expect(body).toMatch(
      /IF v_request\.wanted_card_id IS NULL THEN[\s\S]*?WHERE request_id = v_request\.id AND status = 'active';/,
    );
    expect(body).toMatch(
      /IF v_proposal\.offered_card_id IS NULL\n\s+OR v_proposal\.wanted_card_id IS NULL THEN\n\s+UPDATE public\.trade_request_proposals\n\s+SET status = 'cancelled', updated_at = now\(\)\n\s+WHERE id = v_proposal\.id;/,
    );
  });
});

describe("trade requests: アプリ定数と DB の一致", () => {
  it("候補上限・募集上限・提案上限がアプリと DB の CHECK/RPC で一致する", () => {
    expect(limitsSource).toContain("export const TRADE_REQUEST_MAX_CHOICES = 5;");
    expect(limitsSource).toContain("export const TRADE_REQUEST_MAX_OPEN = 10;");
    expect(limitsSource).toContain("export const TRADE_REQUEST_MAX_ACTIVE_PROPOSALS = 10;");
    expect(limitsSource).toContain("export const TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST = 20;");
    expect(limitsSource).toContain("export const TRADE_REQUEST_MAX_CHOICE_QUANTITY = 200;");
    // 共有定数は service から re-export される。
    expect(tradeSource).toContain("TRADE_REQUEST_MAX_CHOICE_QUANTITY");
    expect(code(migration)).toContain("CHECK (position BETWEEN 1 AND 5)");
    expect(code(migration)).toContain("CHECK (quantity BETWEEN 1 AND 200)");
    expect(code(migration)).toContain("accepted_choice_position BETWEEN 1 AND 5");
    expect(code(migration)).toContain("IF v_open_count >= 10 THEN");
    expect(code(migration)).toContain("IF v_proposal_count >= 10 THEN");
    expect(code(migration)).toContain("IF v_request_proposal_count >= 20 THEN");
    expect(code(migration)).toContain("q.quantity < 1 OR q.quantity > 200");
  });
});
