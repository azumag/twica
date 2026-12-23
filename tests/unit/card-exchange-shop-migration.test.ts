import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// 公式交換所(20261210000000_add_card_exchange_shop.sql、設計 tasks/plans/card-exchange-shop.md)。
// RPC・トリガー・制約の挙動は実 PostgreSQL の tests/integration/card-exchange-pg.test.ts と
// tests/fixtures/card-exchange-concurrency.sh で検証する。ここでは、レビューで目視に
// 頼りがちな宣言・権限・ロックの取り方を文字列で固定する。

const migration = readFileSync(
  join(process.cwd(), 'db/planetscale/migrations/20261210000000_add_card_exchange_shop.sql'),
  'utf8',
)

/** 実行コード(行コメント・ブロックコメントを除去) */
function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
}

/** `CREATE FUNCTION public.<name>(` から本体の終わりの `$$;` まで */
function functionDefinition(name: string): string {
  const sql = code(migration)
  const start = sql.indexOf(`CREATE FUNCTION public.${name}(`)
  expect(start).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('$$;', start)
  expect(end).toBeGreaterThan(start)
  return sql.slice(start, end)
}

const FUNCTIONS = ['card_exchange_rules_guard', 'card_exchange_rules_assert_graph', 'execute_card_exchange']
const TABLES = ['card_exchange_rules', 'card_exchange_transactions']

describe('card exchange shop migration', () => {
  it('PlanetScale transaction migrationとして宣言し、app-first は付けない(加法的な変更)', () => {
    expect(migration).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    // ヘッダーの書式は docs/QA.md「migrationとアプリの適用順序」の `-- app-first: <PR>(理由)`。
    expect(migration).not.toMatch(/^-- app-first:/m)
  })

  it('最初の文で SET LOCAL lock_timeout を設定する(トランザクション内だけに効く)', () => {
    const statements = code(migration).split(';').map((s) => s.trim()).filter(Boolean)
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'")
  })

  it('既存のテーブル・関数を変えない(新しい2テーブルと3関数を足すだけ)', () => {
    const sql = code(migration)
    expect(sql.match(/CREATE TABLE public\.(\w+)/g)).toEqual(TABLES.map((t) => `CREATE TABLE public.${t}`))
    expect(sql.match(/CREATE FUNCTION public\.(\w+)/g)).toEqual(
      FUNCTIONS.map((f) => `CREATE FUNCTION public.${f}`),
    )
    expect(sql).not.toMatch(/ALTER TABLE|CREATE OR REPLACE|DROP /)
  })

  it.each(FUNCTIONS)('%s は SECURITY INVOKER で search_path を固定する', (name) => {
    const definition = functionDefinition(name)
    expect(definition).toContain('SECURITY INVOKER')
    expect(definition).toContain('SET search_path = public, pg_temp')
    expect(definition).not.toContain('SECURITY DEFINER')
  })

  it('テーブルは PUBLIC / anon / authenticated から権限を外し、service_role にだけ付ける', () => {
    const sql = code(migration)
    const tables = TABLES.map((table) => `public\\.${table}`).join(', ')
    expect(sql).toMatch(new RegExp(`REVOKE ALL ON TABLE ${tables}\\s+FROM PUBLIC, anon, authenticated;`))
    expect(sql).toMatch(
      new RegExp(`GRANT SELECT, INSERT, UPDATE, DELETE\\s+ON TABLE ${tables} TO service_role;`),
    )
    // service_role 以外への GRANT が1つも無い
    for (const grant of sql.match(/GRANT [^;]+;/g) ?? []) {
      expect(grant).toMatch(/TO service_role;$/)
    }
  })

  it.each(FUNCTIONS)('%s の実行権限は service_role だけ', (name) => {
    const sql = code(migration)
    expect(sql).toMatch(
      new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM PUBLIC, anon, authenticated;`),
    )
    expect(sql).toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\)\\s+TO service_role;`))
  })

  it('グラフの検査は COMMIT 時に実行する(同一トランザクション内の一時的な循環を許す)', () => {
    expect(code(migration)).toMatch(
      /CREATE CONSTRAINT TRIGGER card_exchange_rules_assert_graph\s+AFTER INSERT ON public\.card_exchange_rules\s+DEFERRABLE INITIALLY DEFERRED/,
    )
    expect(code(migration)).toMatch(
      /CREATE TRIGGER card_exchange_rules_guard\s+BEFORE INSERT OR UPDATE ON public\.card_exchange_rules/,
    )
  })

  it('保存は排他、交換は共有で、同じキーの advisory lock を取る', () => {
    expect(functionDefinition('card_exchange_rules_guard')).toMatch(
      /pg_advisory_xact_lock\(\s*hashtext\('twica\.card_exchange_rules:' \|\| /,
    )
    expect(functionDefinition('execute_card_exchange')).toMatch(
      /pg_advisory_xact_lock_shared\(\s*hashtext\('twica\.card_exchange_rules:' \|\| /,
    )
  })

  it('交換 RPC は 利用者ロック → ルール共有ロック → カード行 → user_cards の順にロックする', () => {
    const body = functionDefinition('execute_card_exchange')
    const positions = [
      body.search(/hashtext\('twica\.card_exchange:' \|\| /),
      body.search(/pg_advisory_xact_lock_shared\(/),
      body.search(/FOR KEY SHARE/),
      body.search(/FROM public\.user_cards[^;]*?ORDER BY id\s+FOR UPDATE/),
    ]
    expect(positions.every((p) => p >= 0)).toBe(true)
    expect(positions).toEqual([...positions].sort((a, b) => a - b))
  })
})

// 入力カードの発行上限の制限を撤廃した置き換え(20261210120000)。挙動は実 PostgreSQL の
// 統合テストで検証し、ここでは宣言・権限と「受け取り側の在庫判定を残したこと」を固定する。
describe('allow capped card exchange input migration', () => {
  const replacement = readFileSync(
    join(process.cwd(), 'db/planetscale/migrations/20261210120000_allow_capped_card_exchange_input.sql'),
    'utf8',
  )
  const sql = code(replacement)

  it('PlanetScale transaction migrationとして宣言し、app-first は付けない', () => {
    expect(replacement).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    expect(replacement).not.toMatch(/^-- app-first:/m)
  })

  it('execute_card_exchange だけを、SECURITY INVOKER と固定 search_path のまま置き換える', () => {
    expect(sql.match(/CREATE (OR REPLACE )?FUNCTION public\.\w+/g)).toEqual([
      'CREATE OR REPLACE FUNCTION public.execute_card_exchange',
    ])
    expect(sql).toContain('LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp')
    expect(sql).not.toContain('SECURITY DEFINER')
    expect(sql).toMatch(/COMMENT ON FUNCTION public\.execute_card_exchange\(/)
  })

  it('実行権限は service_role だけ', () => {
    expect(sql).toMatch(
      /REVOKE ALL ON FUNCTION public\.execute_card_exchange\([^)]*\)\s+FROM PUBLIC, anon, authenticated;/,
    )
    expect(sql.match(/GRANT [^;]+;/g)).toEqual([
      expect.stringMatching(/^GRANT EXECUTE ON FUNCTION public\.execute_card_exchange\([^)]*\)\s+TO service_role;$/),
    ])
  })

  it('入力カードの発行上限では拒否せず、受け取りカードの在庫判定(D2)は残す', () => {
    expect(sql).not.toContain('INPUT_UNAVAILABLE')
    expect(sql).not.toContain('c.max_issuance_count')
    expect(sql).not.toContain('v_input_card.max_issuance_count')
    expect(sql).toContain('IF v_output_card.max_issuance_count IS NOT NULL THEN')
    expect(sql).toContain("'error', 'OUTPUT_SOLD_OUT'")
  })
})

// 交換ルールごとのモザイク表示(20261224000000)。加法的な列追加だけで、既存の RPC・
// トリガー・制約には触れないこと、PlanetScale のトランザクション migration として
// ロック待ちを 5 秒で打ち切ることを固定する。
describe('card exchange mosaic migration', () => {
  const mosaic = readFileSync(
    join(process.cwd(), 'db/planetscale/migrations/20261224000000_card_exchange_mosaic.sql'),
    'utf8',
  )
  const sql = code(mosaic)

  it('PlanetScale transaction migrationとして宣言し、app-first は付けない(既定 false の加法的列)', () => {
    expect(mosaic).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    expect(mosaic).not.toMatch(/^-- app-first:/m)
  })

  it('最初の文で SET LOCAL lock_timeout を設定する', () => {
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean)
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'")
  })

  it('card_exchange_rules にだけ mosaic_output boolean NOT NULL DEFAULT false を足す', () => {
    expect(sql).toContain(
      'ALTER TABLE public.card_exchange_rules\n  ADD COLUMN mosaic_output boolean NOT NULL DEFAULT false',
    )
    expect(sql.match(/ALTER TABLE public\.(\w+)/g)).toEqual(['ALTER TABLE public.card_exchange_rules'])
    expect(sql).not.toMatch(/CREATE |DROP |CREATE OR REPLACE|UPDATE |DELETE /)
  })
})

// 交換に出すカードのモザイク表示(20261224020000)。受け取り側(20261224000000)とは独立した
// 加法的な列追加で、レアリティ別ルールでは true を許さない CHECK を付けることを固定する。
describe('card exchange mosaic input migration', () => {
  const mosaicInput = readFileSync(
    join(process.cwd(), 'db/planetscale/migrations/20261224020000_card_exchange_mosaic_input.sql'),
    'utf8',
  )
  const sql = code(mosaicInput)

  it('PlanetScale transaction migrationとして宣言し、app-first は付けない(既定 false の加法的列)', () => {
    expect(mosaicInput).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    expect(mosaicInput).not.toMatch(/^-- app-first:/m)
  })

  it('最初の文で SET LOCAL lock_timeout を設定する', () => {
    const statements = sql.split(';').map((s) => s.trim()).filter(Boolean)
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'")
  })

  it('card_exchange_rules に mosaic_input と、rarity ルールでは false を強制する CHECK を足す', () => {
    expect(sql).toContain(
      'ALTER TABLE public.card_exchange_rules\n'
      + '  ADD COLUMN mosaic_input boolean NOT NULL DEFAULT false',
    )
    expect(sql).toContain(
      'ALTER TABLE public.card_exchange_rules\n'
      + '  ADD CONSTRAINT card_exchange_rules_mosaic_input_card_only\n'
      + "    CHECK (rule_type = 'card' OR NOT mosaic_input)",
    )
    expect([...new Set(sql.match(/ALTER TABLE public\.(\w+)/g))]).toEqual([
      'ALTER TABLE public.card_exchange_rules',
    ])
    expect(sql).not.toMatch(/CREATE |DROP |CREATE OR REPLACE|UPDATE |DELETE /)
  })
})
