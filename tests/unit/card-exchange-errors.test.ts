import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  CARD_EXCHANGE_RPC_ERRORS,
  CARD_EXCHANGE_RPC_ERROR_STATUS,
  CARD_EXCHANGE_SAVE_DB_ERRORS,
  CARD_EXCHANGE_SAVE_ERROR_STATUS,
  isCardExchangeRpcError,
  mapCardExchangeSaveDbError,
} from '@/lib/card-exchange/errors'

// 公式交換所のエラー対応表(設計 tasks/plans/card-exchange-shop.md §5.1 / §7 / §8)。

function readMigration(name: string): string {
  return readFileSync(join(process.cwd(), 'db/planetscale/migrations', name), 'utf8')
}

// execute_card_exchange の最新の定義を持つ migration。
// ルール保存トリガーは初期 migration に定義されており、2ファイルを結合すると旧 RPC の
// INPUT_UNAVAILABLE まで抽出されてしまうため、RPC 用とトリガー用で分けて読み込む。
const rpcMigration = readMigration('20261210120000_allow_capped_card_exchange_input.sql')
const triggerMigration = readMigration('20261210000000_add_card_exchange_shop.sql')

describe('交換 RPC のエラー', () => {
  it('コードと HTTP ステータスの対応を固定する', () => {
    expect(CARD_EXCHANGE_RPC_ERROR_STATUS).toEqual({
      RULE_NOT_FOUND: 409,
      RULE_DISABLED: 409,
      RULE_CHANGED: 409,
      INVALID_QUANTITY: 400,
      LIMIT_EXCEEDED: 400,
      INVALID_SELECTION: 409,
      INPUT_UNAVAILABLE: 409,
      NOT_ENOUGH_COPIES: 409,
      OUTPUT_UNAVAILABLE: 409,
      OUTPUT_SOLD_OUT: 409,
    })
  })

  it('既知コードの集合は、migration の RPC が返すコードと、旧 RPC 互換のコードに一致する', () => {
    const returned = new Set(
      [...rpcMigration.matchAll(/'error',\s*'([A-Z_]+)'/g)].map((match) => match[1]),
    )
    // INPUT_UNAVAILABLE は現在の RPC は返さないが、アプリが migration より先に出た間は
    // 旧 RPC が返すので、対応表に残している。
    expect(returned.has('INPUT_UNAVAILABLE')).toBe(false)
    expect([...CARD_EXCHANGE_RPC_ERRORS].sort()).toEqual([...returned, 'INPUT_UNAVAILABLE'].sort())
  })

  it('RAISE されるコード・未知の値・プロトタイプ上の名前は既知にしない', () => {
    expect(isCardExchangeRpcError('INPUT_UNAVAILABLE')).toBe(true)
    for (const value of [
      'USER_NOT_FOUND',
      'INVALID_ARGUMENTS',
      'CARD_EXCHANGE_CONSUME_MISMATCH',
      'toString',
      '',
      undefined,
      null,
      409,
    ]) {
      expect(isCardExchangeRpcError(value)).toBe(false)
    }
  })
})

describe('ルール保存のエラー', () => {
  it('事前検証のコードと HTTP ステータスの対応を固定する', () => {
    expect(CARD_EXCHANGE_SAVE_ERROR_STATUS).toEqual({
      INVALID_REQUEST: 400,
      EXCHANGE_RULE_LIMIT: 400,
      EXCHANGE_RULE_DUPLICATE: 400,
      EXCHANGE_RULE_SELF_LOOP: 400,
      EXCHANGE_RULE_UNKNOWN_RARITY: 400,
      EXCHANGE_RULE_REWARD_OUTPUT: 400,
      EXCHANGE_RULE_IMMUTABLE: 400,
      EXCHANGE_RULE_CYCLE: 400,
      EXCHANGE_RULE_NOT_FOUND: 404,
      EXCHANGE_RULE_FOREIGN_CARD: 404,
    })
  })

  it.each([
    ['P0750', 400, 'EXCHANGE_RULE_IMMUTABLE'],
    ['P0751', 404, 'EXCHANGE_RULE_FOREIGN_CARD'],
    ['P0752', 400, 'EXCHANGE_RULE_LIMIT'],
    ['P0753', 409, 'EXCHANGE_RULE_CYCLE'],
    ['40P01', 409, 'EXCHANGE_RULE_SAVE_CONFLICT'],
  ])('SQLSTATE %s は %i %s', (sqlState, status, code) => {
    expect(mapCardExchangeSaveDbError({ code: sqlState })).toEqual({ status, code })
    // Drizzle は PostgresError を cause に包む。
    expect(
      mapCardExchangeSaveDbError(new Error('Failed query', { cause: { code: sqlState } })),
    ).toEqual({ status, code })
  })

  it('migration のトリガーが投げる SQLSTATE とメッセージを、すべて同じコードへ変換する', () => {
    const raised = [
      ...triggerMigration.matchAll(/ERRCODE = '(P\d{4})', MESSAGE = '([A-Z_]+)'/g),
    ].map((match) => [match[1], match[2]])
    expect(raised).toHaveLength(4)
    for (const [sqlState, message] of raised) {
      expect(CARD_EXCHANGE_SAVE_DB_ERRORS.get(sqlState)?.code).toBe(message)
    }
  })

  it('表に無い例外は null(呼び出し側が 503 / 500 を決める)', () => {
    for (const error of [{ code: '42P01' }, { code: '23505' }, new Error('boom'), null, 'P0753']) {
      expect(mapCardExchangeSaveDbError(error)).toBeNull()
    }
  })
})
