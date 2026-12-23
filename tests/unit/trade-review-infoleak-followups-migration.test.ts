import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectNonAdditiveStatements } from '../../scripts/lib/db-migrate-core.js'

// トレードのレビュー後続修正 migration(20261217120000_trade_review_infoleak_followups.sql):
//   1. place_trade_auction_bid(6引数)の QUANTITY_MISMATCH を、非公開オークションの
//      存在確認(AUCTION_NOT_FOUND / AUCTION_NOT_OPEN)より後へ移す
//   2. create_trade_offer の所有確認をカード定義の判定より前へ移す
// RPC の挙動(実際のエラー順序)は実 PostgreSQL の
// tests/integration/trade-multi-copy-pg.test.ts「review follow-ups」で検証する。
// ここでは、直前の定義に「設計した変更」だけを加えたものであることと、
// 加法性・権限の不変条件を文字列で固定する。

const read = (name: string) =>
  readFileSync(join(process.cwd(), 'db/planetscale/migrations', name), 'utf8')

const migration = read('20261217120000_trade_review_infoleak_followups.sql')
const previous = read('20261211000000_trade_multi_copy_listing.sql')

/** 実行コード(行コメント・ブロックコメントを除去) */
function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
}

function functionBody(sql: string, header: RegExp): string {
  const start = sql.search(header)
  expect(start, `function not found: ${header}`).toBeGreaterThanOrEqual(0)
  const end = sql.indexOf('\n$$;', start) + '\n$$;'.length
  return code(sql.slice(start, end))
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.trim())
    .join('\n')
    .replace(/^CREATE FUNCTION/, 'CREATE OR REPLACE FUNCTION')
}

function applyChanges(source: string, changes: Array<[before: string, after: string]>): string {
  return changes.reduce((current, [before, after]) => {
    expect(current.split(before).length - 1, `anchor must occur exactly once:\n${before}`).toBe(1)
    return current.replace(before, () => after)
  }, source)
}

function header(name: string, params: string[]): RegExp {
  const list = params.map((param) => `\\n  ${param}`).join(',')
  return new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${name}\\(${list}\\n\\)`)
}

const PLACE6_PARAMS = [
  'p_twitch_user_id text',
  'p_auction_id uuid',
  'p_bid_card_id uuid',
  'p_quantity smallint',
  'p_request_id uuid',
  'p_expected_offered_quantity smallint',
]
const PLACE6 = header('place_trade_auction_bid', PLACE6_PARAMS)
const OFFER6 = header('create_trade_offer', [
  'p_twitch_user_id text',
  'p_offered_card_id uuid',
  'p_offered_quantity smallint',
  'p_wanted_card_id uuid',
  'p_wanted_quantity smallint',
  'p_request_id uuid',
])

describe('trade review infoleak followups migration: 宣言と加法性', () => {
  it('PlanetScale transaction migrationとして宣言し、アプリ先行指定は付けない', () => {
    expect(migration).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    expect(migration).not.toMatch(/^-- app-first/m)
  })

  it('db-migrate の非加法ガードにかからない', () => {
    expect(detectNonAdditiveStatements(migration)).toEqual([])
  })

  it('関数の外には COMMENT と権限の文しか無い', () => {
    const sql = code(migration)
    expect(sql).not.toMatch(/\bDROP\b/i)
    const outsideFunctions = sql.replace(/CREATE (OR REPLACE )?FUNCTION[\s\S]*?\n\$\$;/g, '')
    const kinds = outsideFunctions
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean)
      .map((statement) => statement.split(/\s+/).slice(0, 2).join(' '))
    const allowed = new Set([
      'COMMENT ON',
      'REVOKE ALL',
      'GRANT EXECUTE',
    ])
    for (const kind of kinds) {
      expect(allowed.has(kind), `unexpected statement: ${kind}`).toBe(true)
    }
  })
})

describe('trade review infoleak followups migration: 直前の定義からの差分', () => {
  it('place_trade_auction_bid は QUANTITY_MISMATCH の移動だけを加えたもの', () => {
    // code() は行コメントと空行を落とすので、アンカーもその形で書く。
    const qtyBlock = `  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');
  END IF;
`
    const gateAnchor = `  IF v_auction.offered_card_id IS NULL OR v_offered_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_FOUND');
  END IF;
`
    const expected = applyChanges(functionBody(previous, PLACE6), [
      [qtyBlock, ''],
      [gateAnchor, `${gateAnchor}${qtyBlock.replace(/\n$/, '')}\n`],
    ])
    expect(functionBody(migration, PLACE6)).toBe(expected)
  })

  it('create_trade_offer は所有確認の追加だけを加えたもの', () => {
    const anchor = `  SELECT * INTO v_offered_card FROM public.cards WHERE id = p_offered_card_id;
`
    const ownership = `  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards
    WHERE user_id = v_user_id AND card_id = p_offered_card_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;
`
    const expected = applyChanges(functionBody(previous, OFFER6), [
      [anchor, ownership + anchor],
    ])
    expect(functionBody(migration, OFFER6)).toBe(expected)
  })

  it('シグネチャと権限は変えない(service_role のみ)', () => {
    for (const sig of [
      'public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid)',
      'public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint)',
    ]) {
      expect(migration).toContain(`REVOKE ALL ON FUNCTION ${sig} FROM PUBLIC, anon, authenticated;`)
      expect(migration).toContain(`GRANT EXECUTE ON FUNCTION ${sig} TO service_role;`)
    }
  })
})
