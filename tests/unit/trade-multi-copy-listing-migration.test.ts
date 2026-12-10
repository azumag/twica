import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { detectNonAdditiveStatements } from '../../scripts/lib/db-migrate-core.js'

// トレードの出品側の複数枚指定(通常出品・オークション、1〜200枚)の migration
// (20261211000000_trade_multi_copy_listing.sql)。設計は
// tasks/plans/trade-multi-copy-listing.md。
// RPC の挙動そのもの(移転・拘束・互換ラッパー)は実 PostgreSQL の
// tests/integration/trade-multi-copy-pg.test.ts と tests/fixtures/trade-auction-concurrency.sh
// で検証する。ここでは、レビューで目視に頼りがちな不変条件を文字列で固定する:
//   - expand のみ(DROP や既存データの書き換えが無い)
//   - 出品枚数の上限が DB の CHECK・作成 RPC・アプリの定数で一致する
//   - 差し替える関数は、直前の定義に「設計した変更」だけを加えたもの
//   - 旧シグネチャは出品枚数1を期待するラッパーになる / 4引数の create_trade_auction は残る
//   - 新しい関数・テーブルは runtime ロールだけに公開する

const read = (name: string) =>
  readFileSync(join(process.cwd(), 'db/planetscale/migrations', name), 'utf8')

const migration = read('20261211000000_trade_multi_copy_listing.sql')
/** accept / bid / 成立可否判定の直前の定義 */
const allowlist = read('20261124000000_trade_wanted_allowlist_per_streamer.sql')
/** 拘束判定・トリガー・settle の直前の定義 */
const auctions = read('20261018030000_trade_auctions.sql')

/** 実行コード(行コメント・ブロックコメントを除去) */
function code(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
}

/**
 * `CREATE [OR REPLACE] FUNCTION <header> ... \n$$;` を取り出し、コメントと空行を落とす。
 * CREATE は OR REPLACE に正規化する(新旧の宣言の違いは比較対象にしない)。
 */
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

/**
 * 直前の定義へ「設計した変更」を順に適用する。結果が新しい定義と完全一致すれば、
 * 差分はここに列挙した変更だけだと言える。変更元がちょうど1回現れることも確認する
 * (0回なら適用されないまま素通りし、2回以上ならどこを変えるのかが曖昧になる)。
 */
function applyChanges(source: string, changes: Array<[before: string, after: string]>): string {
  return changes.reduce((current, [before, after]) => {
    expect(current.split(before).length - 1, `anchor must occur exactly once:\n${before}`).toBe(1)
    // 置換文字列の `$$` が解釈されないように関数で渡す。
    return current.replace(before, () => after)
  }, source)
}

const lines = (...rows: string[]) => rows.join('\n')

/** 引数の並びで関数のオーバーロードを特定する正規表現を作る。 */
function header(name: string, params: string[]): RegExp {
  const list = params.map((param) => `\\n  ${param}`).join(',')
  return new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${name}\\(${list}\\n\\)`)
}

const ACCEPT4 = header('accept_trade_offer', [
  'p_twitch_user_id text',
  'p_trade_offer_id uuid',
  'p_request_id uuid',
  'p_expected_quantity smallint',
])
const ACCEPT5 = header('accept_trade_offer', [
  'p_twitch_user_id text',
  'p_trade_offer_id uuid',
  'p_request_id uuid',
  'p_expected_wanted_quantity smallint',
  'p_expected_offered_quantity smallint',
])
const PLACE5_PARAMS = [
  'p_twitch_user_id text',
  'p_auction_id uuid',
  'p_bid_card_id uuid',
  'p_quantity smallint',
  'p_request_id uuid',
]
const PLACE5 = header('place_trade_auction_bid', PLACE5_PARAMS)
const PLACE6 = header('place_trade_auction_bid', [...PLACE5_PARAMS, 'p_expected_offered_quantity smallint'])
const SETTLE4_PARAMS = [
  'p_twitch_user_id text',
  'p_auction_id uuid',
  'p_bid_id uuid',
  'p_request_id uuid',
]
const SETTLE4 = header('settle_trade_auction', SETTLE4_PARAMS)
const SETTLE5 = header('settle_trade_auction', [...SETTLE4_PARAMS, 'p_expected_offered_quantity smallint'])
const byName = (name: string) => new RegExp(`CREATE (OR REPLACE )?FUNCTION public\\.${name}\\(`)

describe('trade multi copy listing migration: 宣言と加法性', () => {
  it('PlanetScale transaction migrationとして宣言し、最初の文で lock_timeout を設定する', () => {
    expect(migration).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale\n/)
    const statements = code(migration).split(';').map((s) => s.trim()).filter(Boolean)
    expect(statements[0]).toBe("SET LOCAL lock_timeout = '5s'")
    // DB 先行で安全な設計なので、アプリ先行の指定は付けない。
    expect(migration).not.toMatch(/^-- app-first/m)
  })

  it('db-migrate の非加法ガードにかからない', () => {
    expect(detectNonAdditiveStatements(migration)).toEqual([])
  })

  it('関数の外には、列・子テーブル・索引・COMMENT・権限の文しか無い', () => {
    const sql = code(migration)
    expect(sql).not.toMatch(/\bDROP\b/i)
    const outsideFunctions = sql.replace(/CREATE (OR REPLACE )?FUNCTION[\s\S]*?\n\$\$;/g, '')
    const kinds = outsideFunctions
      .split(';')
      .map((statement) => statement.trim())
      .filter(Boolean)
      .map((statement) => statement.split(/\s+/).slice(0, 3).join(' '))
    const allowed = new Set([
      'SET LOCAL lock_timeout',
      'ALTER TABLE public.trade_offers',
      'ALTER TABLE public.trade_auctions',
      'CREATE TABLE public.trade_offer_extra_copies',
      'CREATE TABLE public.trade_auction_extra_copies',
      'CREATE INDEX idx_trade_offer_extra_copies_user_card_id',
      'CREATE INDEX idx_trade_auction_extra_copies_user_card_id',
      'COMMENT ON COLUMN',
      'COMMENT ON TABLE',
      'COMMENT ON FUNCTION',
      'REVOKE ALL ON',
      'GRANT SELECT, INSERT,',
      'GRANT EXECUTE ON',
    ])
    for (const kind of kinds) expect(allowed, `unexpected statement: ${kind}`).toContain(kind)
  })

  it('NULL 安全のため array_length を使わず cardinality で件数を比較する', () => {
    const sql = code(migration)
    expect(sql).not.toMatch(/\barray_length\b/i)
    // 出品の全コピーを数える比較はすべて coalesce 付き(NULL なら 0 になり fail-closed)。
    const comparisons = sql.match(/\bcardinality\(/g) ?? []
    const guarded = sql.match(/coalesce\(cardinality\(\w+\), 0\)/g) ?? []
    expect(comparisons.length).toBeGreaterThan(0)
    expect(guarded.length).toBe(comparisons.length)
  })
})

describe('trade multi copy listing migration: 列と子テーブル', () => {
  const sql = code(migration)
  const maxOffered = Number(
    readFileSync(join(process.cwd(), 'src/lib/trade.ts'), 'utf8').match(
      /export const TRADE_MAX_OFFERED_QUANTITY = (\d+);/,
    )?.[1],
  )

  it('offered_quantity は既定値1の NOT NULL 列で、CHECK の上限がアプリの定数と一致する', () => {
    expect(maxOffered).toBe(200)
    for (const table of ['trade_offers', 'trade_auctions']) {
      expect(sql).toContain(
        lines(
          `ALTER TABLE public.${table}`,
          '  ADD COLUMN offered_quantity smallint NOT NULL DEFAULT 1,',
          `  ADD CONSTRAINT ${table}_offered_quantity_range`,
          `    CHECK (offered_quantity BETWEEN 1 AND ${maxOffered});`,
        ),
      )
    }
  })

  it('作成 RPC の枚数チェックも同じ上限を使う', () => {
    for (const name of ['create_trade_offer', 'create_trade_auction']) {
      expect(functionBody(migration, byName(name))).toContain(
        `p_offered_quantity < 1 OR p_offered_quantity > ${maxOffered}`,
      )
    }
  })

  it('子テーブルは親にだけ FK を持ち、user_card_id の索引は UNIQUE にしない', () => {
    for (const [table, parentColumn, parentTable] of [
      ['trade_offer_extra_copies', 'offer_id', 'trade_offers'],
      ['trade_auction_extra_copies', 'auction_id', 'trade_auctions'],
    ]) {
      expect(sql).toContain(`CREATE TABLE public.${table} (`)
      expect(sql).toContain(`${parentColumn} uuid NOT NULL REFERENCES public.${parentTable}(id) ON DELETE CASCADE`)
      expect(sql).toContain(`PRIMARY KEY (${parentColumn}, user_card_id)`)
      expect(sql).toMatch(
        new RegExp(`CREATE INDEX idx_${table}_user_card_id\\n\\s+ON public\\.${table} \\(user_card_id\\)`),
      )
    }
    expect(sql).not.toMatch(/CREATE UNIQUE INDEX/i)
    expect(sql).not.toMatch(/REFERENCES public\.user_cards/)
  })
})

describe('trade multi copy listing migration: 拘束の判定', () => {
  it('LANGUAGE sql の関数は参照先より後に定義する(作成時に本体が検証されるため)', () => {
    const at = (text: string) => {
      const index = migration.indexOf(text)
      expect(index, text).toBeGreaterThanOrEqual(0)
      return index
    }
    const childTables = at('CREATE TABLE public.trade_auction_extra_copies')
    const excluding = at('CREATE FUNCTION public.trade_copy_locked_excluding(')
    expect(at('CREATE FUNCTION public.trade_offer_copy_ids(')).toBeGreaterThan(childTables)
    expect(excluding).toBeGreaterThan(childTables)
    expect(at('CREATE OR REPLACE FUNCTION public.trade_copy_locked(')).toBeGreaterThan(excluding)
  })

  it('trade_copy_locked_excluding は5つの拘束経路すべてを列挙し、除外は IS DISTINCT FROM で書く', () => {
    const body = functionBody(migration, byName('trade_copy_locked_excluding'))
    expect(body.match(/\bEXISTS \(/g)).toHaveLength(5)
    expect(body).toContain('o.offered_user_card_id = p_user_card_id')
    expect(body).toContain('FROM public.trade_offer_extra_copies oe')
    expect(body).toContain('a.offered_user_card_id = p_user_card_id')
    expect(body).toContain('FROM public.trade_auction_extra_copies ae')
    expect(body).toContain('FROM public.trade_auction_bid_items i')
    expect(body.match(/o\.id IS DISTINCT FROM p_offer_id/g)).toHaveLength(2)
    expect(body.match(/a\.id IS DISTINCT FROM p_auction_id/g)).toHaveLength(2)
    expect(body.match(/b\.id IS DISTINCT FROM p_bid_id/g)).toHaveLength(1)
    expect(body).not.toMatch(/<> p_(offer|auction|bid)_id/)
    // 時刻に依存する判定を含むので STABLE にしない。
    expect(body).toContain('LANGUAGE sql VOLATILE')
  })

  it('trade_copy_locked は除外なしの trade_copy_locked_excluding だけを呼ぶ', () => {
    expect(functionBody(migration, byName('trade_copy_locked'))).toBe(
      lines(
        'CREATE OR REPLACE FUNCTION public.trade_copy_locked(p_user_card_id uuid) RETURNS boolean',
        'LANGUAGE sql VOLATILE AS $$',
        '  SELECT public.trade_copy_locked_excluding(p_user_card_id, NULL::uuid, NULL::uuid, NULL::uuid)',
        '$$;',
      ),
    )
  })

  it('trade_copy_auction_locked の変更はオークションの追加コピーの条件だけ', () => {
    const expected = applyChanges(functionBody(auctions, byName('trade_copy_auction_locked')), [
      [
        lines('    OR EXISTS (', '      SELECT 1', '      FROM public.trade_auction_bid_items i'),
        lines(
          '    OR EXISTS (',
          '      SELECT 1',
          '      FROM public.trade_auction_extra_copies ae',
          '      JOIN public.trade_auctions a ON a.id = ae.auction_id',
          '      WHERE ae.user_card_id = p_user_card_id',
          "        AND a.status = 'open'",
          '        AND public.trade_auction_holds_cards(a.id)',
          '    )',
          '    OR EXISTS (',
          '      SELECT 1',
          '      FROM public.trade_auction_bid_items i',
        ),
      ],
    ])
    expect(functionBody(migration, byName('trade_copy_auction_locked'))).toBe(expected)
  })

  it('トリガー関数の変更は通常出品の追加コピーの拘束判定だけ', () => {
    const expected = applyChanges(functionBody(auctions, byName('trade_offers_enforce_copy_lock')), [
      [
        '  IF public.trade_copy_auction_locked(NEW.offered_user_card_id) THEN',
        lines(
          '  IF public.trade_copy_auction_locked(NEW.offered_user_card_id)',
          '     OR public.trade_copy_offer_extra_locked(NEW.offered_user_card_id) THEN',
        ),
      ],
    ])
    expect(functionBody(migration, byName('trade_offers_enforce_copy_lock'))).toBe(expected)
  })
})

describe('trade multi copy listing migration: 作成 RPC', () => {
  it.each(['create_trade_offer', 'create_trade_auction'])(
    '%s は 全候補ロック → 再リプレイ確認 → 最古の N 枚を選定 → 再ロックと数え直し → 親子の INSERT の順',
    (name) => {
      const body = functionBody(migration, byName(name))
      const positions = [
        '    AND NOT public.trade_copy_locked(id)\n  ORDER BY id\n  FOR UPDATE;',
        'LIMIT p_offered_quantity',
        'PERFORM 1 FROM public.user_cards WHERE id = ANY (v_copy_ids) ORDER BY id FOR UPDATE;',
        'IF v_locked_count <> p_offered_quantity THEN',
        'v_copy_ids[1]',
        'FROM unnest(v_copy_ids[2:]) AS extra(user_card_id);',
        'IF v_extra_count <> p_offered_quantity - 1 THEN',
      ].map((text) => {
        const index = body.indexOf(text)
        expect(index, text).toBeGreaterThanOrEqual(0)
        return index
      })
      expect(positions).toEqual([...positions].sort((a, b) => a - b))
      // 冪等リプレイは先頭と、候補ロックの後の2回。
      expect(body.match(/'idempotentReplay', true/g)).toHaveLength(2)
      expect(body).toContain('ORDER BY uc.obtained_at ASC, uc.id ASC')
    },
  )

  it('4引数の create_trade_auction は置き換えない(5引数のオーバーロードを追加するだけ)', () => {
    const definitions = code(migration).match(/FUNCTION public\.create_trade_auction\(\n[\s\S]*?\) RETURNS/g)
    // 定義(CREATE FUNCTION ... RETURNS)は5引数版の1つだけ。
    expect(definitions).toHaveLength(1)
    expect(definitions![0]).toContain('p_offered_quantity smallint')
    expect(code(migration)).not.toContain('p_user_card_id uuid,\n  p_duration_hours')
    expect(code(migration)).not.toMatch(/CREATE OR REPLACE FUNCTION public\.create_trade_auction\(/)
    // 曖昧なオーバーロードになるので DEFAULT は使わない。
    expect(definitions![0]).not.toMatch(/\bDEFAULT\b/i)
  })
})

describe('trade multi copy listing migration: accept_trade_offer', () => {
  it('5引数版は直前の4引数版に、枚数の照合と出品側 N 枚の対応だけを加えたもの', () => {
    const expected = applyChanges(functionBody(allowlist, ACCEPT4), [
      [
        lines('  p_expected_quantity smallint', ') RETURNS jsonb'),
        lines(
          '  p_expected_wanted_quantity smallint,',
          '  p_expected_offered_quantity smallint',
          ') RETURNS jsonb',
        ),
      ],
      [
        '  v_offered_card_owner_check uuid;',
        lines(
          '  v_offered_ids uuid[];',
          '  v_offered_owned_count integer;',
          '  v_offered_update_count integer;',
          '  v_lock_ids uuid[];',
        ),
      ],
      [
        '     OR p_expected_quantity IS NULL THEN',
        '     OR p_expected_wanted_quantity IS NULL OR p_expected_offered_quantity IS NULL THEN',
      ],
      [
        "\n      'receivedUserCardId', v_offer.offered_user_card_id,",
        lines(
          '',
          "      'receivedUserCardId', v_offer.offered_user_card_id,",
          "      'receivedUserCardIds', to_jsonb(public.trade_offer_copy_ids(v_offer.id)),",
          "      'offeredQuantity', v_offer.offered_quantity,",
        ),
      ],
      [
        '  IF v_offer.wanted_quantity <> p_expected_quantity THEN',
        lines(
          '  IF v_offer.wanted_quantity <> p_expected_wanted_quantity',
          '     OR v_offer.offered_quantity <> p_expected_offered_quantity THEN',
        ),
      ],
      // 出品コピー1枚のロックと応諾者の候補ロック → まとめて id 昇順の1文
      [
        lines(
          '  SELECT id INTO v_offered_card_owner_check',
          '  FROM user_cards',
          '  WHERE id = v_offer.offered_user_card_id',
          '    AND user_id = v_offer.offerer_user_id',
          '  FOR UPDATE;',
          '  IF NOT FOUND THEN',
          "    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;",
          "    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');",
          '  END IF;',
          '  PERFORM 1',
          '  FROM user_cards',
          '  WHERE user_id = v_user_id',
          '    AND card_id = v_offer.wanted_card_id',
          '    AND NOT public.trade_copy_locked(id)',
          '  FOR UPDATE;',
        ),
        lines(
          '  v_offered_ids := public.trade_offer_copy_ids(v_offer.id);',
          '  SELECT array_agg(lock_target.id) INTO v_lock_ids',
          '  FROM (',
          '    SELECT unnest(v_offered_ids) AS id',
          '    UNION',
          '    SELECT uc.id',
          '    FROM public.user_cards uc',
          '    WHERE uc.user_id = v_user_id',
          '      AND uc.card_id = v_offer.wanted_card_id',
          '      AND NOT public.trade_copy_locked(uc.id)',
          '  ) AS lock_target;',
          '  PERFORM 1',
          '  FROM public.user_cards',
          '  WHERE id = ANY (v_lock_ids)',
          '  ORDER BY id',
          '  FOR UPDATE;',
          '  SELECT count(*) INTO v_offered_owned_count',
          '  FROM public.user_cards',
          '  WHERE id = ANY (v_offered_ids)',
          '    AND user_id = v_offer.offerer_user_id;',
          '  IF coalesce(cardinality(v_offered_ids), 0) <> v_offer.offered_quantity',
          '     OR v_offered_owned_count <> v_offer.offered_quantity THEN',
          "    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;",
          "    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');",
          '  END IF;',
          '  IF EXISTS (',
          '    SELECT 1',
          '    FROM unnest(v_offered_ids) AS offered(user_card_id)',
          '    WHERE public.trade_copy_locked_excluding(offered.user_card_id, v_offer.id, NULL::uuid, NULL::uuid)',
          '  ) THEN',
          "    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;",
          "    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');",
          '  END IF;',
        ),
      ],
      [
        '  IF COALESCE(array_length(v_payer_user_card_ids, 1), 0) < v_offer.wanted_quantity THEN',
        '  IF coalesce(cardinality(v_payer_user_card_ids), 0) < v_offer.wanted_quantity THEN',
      ],
      [
        lines(
          '  UPDATE user_cards SET user_id = v_user_id, obtained_at = now()',
          '    WHERE id = v_offer.offered_user_card_id;',
        ),
        lines(
          '  UPDATE user_cards SET user_id = v_user_id, obtained_at = now()',
          '    WHERE id = ANY (v_offered_ids) AND user_id = v_offer.offerer_user_id;',
          '  GET DIAGNOSTICS v_offered_update_count = ROW_COUNT;',
          '  IF v_offered_update_count <> v_offer.offered_quantity THEN',
          "    RAISE EXCEPTION 'TRADE_OFFER_TRANSFER_MISMATCH';",
          '  END IF;',
        ),
      ],
      [
        "\n    'receivedUserCardId', v_offer.offered_user_card_id,",
        lines(
          '',
          "    'receivedUserCardId', v_offer.offered_user_card_id,",
          "    'receivedUserCardIds', to_jsonb(v_offered_ids),",
          "    'offeredQuantity', v_offer.offered_quantity,",
        ),
      ],
      [
        "\n    'givenUserCardId', v_payer_user_card_ids[1],",
        lines(
          '',
          "    'givenUserCardId', v_payer_user_card_ids[1],",
          "    'givenUserCardIds', to_jsonb(v_payer_user_card_ids),",
        ),
      ],
    ])
    expect(functionBody(migration, ACCEPT5)).toBe(expected)
  })

  it('4引数版は「受け取る枚数1」で5引数版を呼ぶだけ(引数名は変えない)', () => {
    expect(functionBody(migration, ACCEPT4)).toBe(
      lines(
        'CREATE OR REPLACE FUNCTION public.accept_trade_offer(',
        '  p_twitch_user_id text,',
        '  p_trade_offer_id uuid,',
        '  p_request_id uuid,',
        '  p_expected_quantity smallint',
        ') RETURNS jsonb',
        'LANGUAGE plpgsql',
        'AS $$',
        'BEGIN',
        '  RETURN public.accept_trade_offer(',
        '    p_twitch_user_id, p_trade_offer_id, p_request_id, p_expected_quantity, 1::smallint',
        '  );',
        'END;',
        '$$;',
      ),
    )
  })

  it('3引数版は変更しない(定義は4引数版と5引数版の2つだけ)', () => {
    expect(code(migration).match(/CREATE (OR REPLACE )?FUNCTION public\.accept_trade_offer\(/g)).toHaveLength(2)
  })
})

describe('trade multi copy listing migration: オークションの RPC', () => {
  it('入札の6引数版は直前の5引数版に、枚数の照合と出品側 N 枚の対応だけを加えたもの', () => {
    const expected = applyChanges(functionBody(allowlist, PLACE5), [
      [
        lines('  p_request_id uuid', ') RETURNS jsonb'),
        lines('  p_request_id uuid,', '  p_expected_offered_quantity smallint', ') RETURNS jsonb'),
      ],
      [
        '  v_locked_count integer;',
        lines('  v_locked_count integer;', '  v_offered_ids uuid[];', '  v_offered_owned_count integer;'),
      ],
      [
        '     OR p_quantity IS NULL OR p_request_id IS NULL THEN',
        '     OR p_quantity IS NULL OR p_request_id IS NULL OR p_expected_offered_quantity IS NULL THEN',
      ],
      [
        '  IF p_quantity < 1 OR p_quantity > 10 THEN',
        lines(
          '  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN',
          "    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');",
          '  END IF;',
          '  IF p_quantity < 1 OR p_quantity > 10 THEN',
        ),
      ],
      [
        lines(
          '  PERFORM 1',
          '  FROM public.user_cards',
          '  WHERE (user_id = v_user_id AND card_id = p_bid_card_id)',
          '     OR id = v_auction.offered_user_card_id',
        ),
        lines(
          '  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);',
          '  PERFORM 1',
          '  FROM public.user_cards',
          '  WHERE (user_id = v_user_id AND card_id = p_bid_card_id)',
          '     OR id = ANY (v_offered_ids)',
        ),
      ],
      [
        lines(
          '  IF NOT EXISTS (',
          '    SELECT 1 FROM public.user_cards',
          '    WHERE id = v_auction.offered_user_card_id AND user_id = v_auction.seller_user_id',
          '  ) OR EXISTS (',
          '    SELECT 1 FROM public.trade_offers',
          "    WHERE offered_user_card_id = v_auction.offered_user_card_id AND status = 'open'",
          '  ) THEN',
        ),
        lines(
          '  SELECT count(*) INTO v_offered_owned_count',
          '  FROM public.user_cards',
          '  WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;',
          '  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity',
          '     OR v_offered_owned_count <> v_auction.offered_quantity',
          '     OR EXISTS (',
          '       SELECT 1',
          '       FROM unnest(v_offered_ids) AS offered(user_card_id)',
          '       WHERE public.trade_copy_locked_excluding(offered.user_card_id, NULL::uuid, v_auction.id, NULL::uuid)',
          '     ) THEN',
        ),
      ],
      [
        '  IF COALESCE(array_length(v_copy_ids, 1), 0) < p_quantity THEN',
        '  IF coalesce(cardinality(v_copy_ids), 0) < p_quantity THEN',
      ],
    ])
    expect(functionBody(migration, PLACE6)).toBe(expected)
  })

  it('成立の5引数版は直前の4引数版に、枚数の照合と出品側 N 枚の対応だけを加えたもの', () => {
    const expected = applyChanges(functionBody(auctions, SETTLE4), [
      [
        lines('  p_request_id uuid', ') RETURNS jsonb'),
        lines('  p_request_id uuid,', '  p_expected_offered_quantity smallint', ') RETURNS jsonb'),
      ],
      ['  v_item_ids uuid[];', lines('  v_item_ids uuid[];', '  v_offered_ids uuid[];')],
      [
        '     OR p_request_id IS NULL THEN',
        '     OR p_request_id IS NULL OR p_expected_offered_quantity IS NULL THEN',
      ],
      [
        "\n      'givenUserCardId', v_auction.offered_user_card_id,",
        lines(
          '',
          "      'givenUserCardId', v_auction.offered_user_card_id,",
          "      'givenUserCardIds', to_jsonb(public.trade_auction_copy_ids(v_auction.id)),",
          "      'offeredQuantity', v_auction.offered_quantity,",
        ),
      ],
      [
        "  IF v_auction.status <> 'open' THEN",
        lines(
          '  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN',
          "    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');",
          '  END IF;',
          "  IF v_auction.status <> 'open' THEN",
        ),
      ],
      [
        lines(
          '  PERFORM 1 FROM public.user_cards',
          '  WHERE id = ANY (v_item_ids || v_auction.offered_user_card_id)',
        ),
        lines(
          '  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);',
          '  PERFORM 1 FROM public.user_cards',
          '  WHERE id = ANY (v_item_ids || v_offered_ids)',
        ),
      ],
      [
        '    + count(*) FILTER (WHERE id = v_auction.offered_user_card_id AND user_id = v_auction.seller_user_id)',
        '    + count(*) FILTER (WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id)',
      ],
      [
        lines(
          '  WHERE id = ANY (v_item_ids || v_auction.offered_user_card_id);',
          '  IF v_owned_count <> v_bid.quantity + 1 THEN',
        ),
        lines(
          '  WHERE id = ANY (v_item_ids || v_offered_ids);',
          '  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity',
          '     OR v_owned_count <> v_bid.quantity + v_auction.offered_quantity THEN',
        ),
      ],
      // 拘束経路の自前の列挙 → trade_copy_locked_excluding
      [
        lines(
          '  FROM unnest(v_item_ids || v_auction.offered_user_card_id) AS target(user_card_id)',
          '  WHERE EXISTS (',
          '      SELECT 1 FROM public.trade_offers o',
          "      WHERE o.offered_user_card_id = target.user_card_id AND o.status = 'open'",
          '    )',
          '    OR EXISTS (',
          '      SELECT 1 FROM public.trade_auctions other_auction',
          '      WHERE other_auction.offered_user_card_id = target.user_card_id',
          '        AND other_auction.id <> v_auction.id',
          "        AND other_auction.status = 'open'",
          '        AND public.trade_auction_holds_cards(other_auction.id)',
          '    )',
          '    OR EXISTS (',
          '      SELECT 1',
          '      FROM public.trade_auction_bid_items other_item',
          '      JOIN public.trade_auction_bids other_bid ON other_bid.id = other_item.bid_id',
          '      WHERE other_item.user_card_id = target.user_card_id',
          '        AND other_bid.id <> v_bid.id',
          "        AND other_bid.status = 'active'",
          '        AND public.trade_auction_holds_cards(other_bid.auction_id)',
          '    );',
        ),
        lines(
          '  FROM unnest(v_item_ids || v_offered_ids) AS target(user_card_id)',
          '  WHERE public.trade_copy_locked_excluding(target.user_card_id, NULL::uuid, v_auction.id, v_bid.id);',
        ),
      ],
      [
        lines(
          '    WHERE id = v_auction.offered_user_card_id AND user_id = v_auction.seller_user_id;',
          '  GET DIAGNOSTICS v_update_count = ROW_COUNT;',
          '  IF v_update_count <> 1 THEN',
        ),
        lines(
          '    WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;',
          '  GET DIAGNOSTICS v_update_count = ROW_COUNT;',
          '  IF v_update_count <> v_auction.offered_quantity THEN',
        ),
      ],
      [
        lines("    'bidId', v_bid.id,", "    'givenUserCardId', v_auction.offered_user_card_id,"),
        lines(
          "    'bidId', v_bid.id,",
          "    'givenUserCardId', v_auction.offered_user_card_id,",
          "    'givenUserCardIds', to_jsonb(v_offered_ids),",
          "    'offeredQuantity', v_auction.offered_quantity,",
        ),
      ],
    ])
    expect(functionBody(migration, SETTLE5)).toBe(expected)
  })

  it.each([
    [
      '入札の5引数版',
      PLACE5,
      'public.place_trade_auction_bid(\n    p_twitch_user_id, p_auction_id, p_bid_card_id, p_quantity, p_request_id, 1::smallint\n  );',
    ],
    [
      '成立の4引数版',
      SETTLE4,
      'public.settle_trade_auction(\n    p_twitch_user_id, p_auction_id, p_bid_id, p_request_id, 1::smallint\n  );',
    ],
  ])('%s は「出品は1枚」で新しい版を呼び、QUANTITY_MISMATCH を AUCTION_NOT_OPEN に読み替える', (_label, signature, call) => {
    const body = functionBody(migration, signature)
    expect(body).toContain(`v_result := ${call}`)
    expect(body).toContain(
      lines(
        "  IF v_result->>'error' = 'QUANTITY_MISMATCH' THEN",
        "    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');",
        '  END IF;',
        '  RETURN v_result;',
      ),
    )
    // ラッパーは何も書かない。
    expect(body).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE)\b/)
  })

  it('成立可否の判定の変更は、出品の全コピーの所有確認だけ', () => {
    const name = byName('trade_auction_bid_unsettleable_reason')
    const expected = applyChanges(functionBody(allowlist, name), [
      [
        '  v_item_count integer;',
        lines('  v_item_count integer;', '  v_offered_ids uuid[];', '  v_offered_owned_count integer;'),
      ],
      [
        lines(
          '  IF NOT EXISTS (',
          '    SELECT 1 FROM public.user_cards',
          '    WHERE id = v_auction.offered_user_card_id AND user_id = v_auction.seller_user_id',
          '  ) THEN',
        ),
        lines(
          '  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);',
          '  SELECT count(*) INTO v_offered_owned_count',
          '  FROM public.user_cards',
          '  WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;',
          '  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity',
          '     OR v_offered_owned_count <> v_auction.offered_quantity THEN',
        ),
      ],
    ])
    expect(functionBody(migration, name)).toBe(expected)
  })

  it('取り下げ・取消・拘束期間の関数は変更しない', () => {
    expect(code(migration)).not.toMatch(
      /CREATE (OR REPLACE )?FUNCTION public\.(withdraw_trade_auction_bid|cancel_trade_auction|trade_auction_holds_cards)\(/,
    )
  })
})

describe('trade multi copy listing migration: 権限', () => {
  const sql = code(migration)

  it.each(['trade_offer_extra_copies', 'trade_auction_extra_copies'])(
    'テーブル %s は runtime ロールだけに公開する',
    (table) => {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`)
      expect(sql).toContain(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.${table} TO service_role;`)
    },
  )

  const callable = [
    'trade_offer_copy_ids(uuid)',
    'trade_auction_copy_ids(uuid)',
    'trade_copy_offer_extra_locked(uuid)',
    'trade_copy_locked_excluding(uuid, uuid, uuid, uuid)',
    'trade_copy_auction_locked(uuid)',
    'trade_copy_locked(uuid)',
    'create_trade_offer(text, uuid, smallint, uuid, smallint, uuid)',
    'accept_trade_offer(text, uuid, uuid, smallint, smallint)',
    'accept_trade_offer(text, uuid, uuid, smallint)',
    'create_trade_auction(text, uuid, smallint, integer, uuid)',
    'place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint)',
    'place_trade_auction_bid(text, uuid, uuid, smallint, uuid)',
    'settle_trade_auction(text, uuid, uuid, uuid, smallint)',
    'settle_trade_auction(text, uuid, uuid, uuid)',
    'trade_auction_bid_unsettleable_reason(uuid)',
  ]

  it.each(callable)('関数 %s は runtime ロールだけが実行できる', (signature) => {
    expect(sql).toContain(`REVOKE ALL ON FUNCTION public.${signature} FROM PUBLIC, anon, authenticated;`)
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION public.${signature} TO service_role;`)
  })

  it('migration が定義する関数はすべて権限の指定がある', () => {
    const defined = [...sql.matchAll(/CREATE (?:OR REPLACE )?FUNCTION public\.(\w+)\(/g)].map((m) => m[1])
    const revoked = [...sql.matchAll(/REVOKE ALL ON FUNCTION public\.(\w+)\(/g)].map((m) => m[1])
    // オーバーロードがあるので、名前ごとの個数で突き合わせる。
    expect([...revoked].sort()).toEqual([...defined].sort())
  })
})
