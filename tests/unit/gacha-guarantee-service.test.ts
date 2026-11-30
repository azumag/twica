import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getTableName } from 'drizzle-orm'
import { GachaService } from '@/lib/services/gacha'
import { getDb } from '@/lib/db/client'
import { logger } from '@/lib/logger.server'
import { CARD_ISSUANCE_MESSAGES } from '@/lib/card-issuance'
import { mockSecureRandomUnit } from '../utils/secure-random'

// レアリティ確定枠: N連の末尾 guaranteed_count 枠だけが確定プールから抽選され、確定プールが
// 空・重み0・limit_reached で尽きたときは通常プールへフォールバックすることを検証する。
// 通常枠の抽選は直前カード回避の確率的アルゴリズム（selectWeightedCardMinimizingRepeat）を
// 通るため、通常枠のカード ID は断定せず、確定枠の「レアリティ」と「どの枠に確定を渡したか」
// を検証する（単一候補しか取れないプールでだけカード ID を断定する）。

vi.mock('@/lib/sentry/error-handler', () => ({
  reportError: vi.fn(),
  reportApiError: vi.fn(),
  logErrorFromLogger: vi.fn(),
}))

vi.mock('@/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('@/lib/db/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db/client')>()
  return { ...actual, getDb: vi.fn() }
})

const mockGetDb = vi.mocked(getDb)
const mockWarn = vi.mocked(logger.warn)

type QueueEntry = { value?: unknown[]; error?: unknown }

interface RecordedSelect {
  table: string
  fields: string[]
}

interface RpcResult {
  is_duplicate?: boolean
  limit_reached?: boolean
  history_id?: string
  cards?: unknown[]
}

/** execute_gacha_transaction_with_chat_outbox の名前付き引数の並び（gacha.ts）。 */
const RPC_ARG = { eventId: 0, cardId: 3 } as const

function installFixture(options: {
  streamer?: Record<string, unknown>
  additional?: QueueEntry[]
  cards: Array<Record<string, unknown>>
  /** gacha_history の event_id（N連の完了済みprefix。EventSub再送の途中再開用）。 */
  completedEventIds?: string[]
  /** RPC の応答を card_id と呼び出し番号から決める。未指定は常に成功。 */
  rpc?: (cardId: string, callIndex: number) => RpcResult
}) {
  const selects: RecordedSelect[] = []
  const rpcCalls: unknown[][] = []
  const cursors = new Map<string, number>()

  const tables: Record<string, QueueEntry[]> = {
    streamers: [{ value: [{ ...baseStreamer, ...options.streamer }] }],
    streamer_additional_gacha_rewards: options.additional ?? [{ value: [] }],
    cards: [{ value: options.cards }],
    gacha_history_event_tombstones: [{ value: [] }],
  }

  const select = vi.fn((fields: Record<string, unknown>) => {
    const record: RecordedSelect = { table: '', fields: Object.keys(fields) }
    selects.push(record)
    const builder: Record<string, unknown> = {}
    const chain = vi.fn(() => builder)
    Object.assign(builder, {
      from: vi.fn((table: Parameters<typeof getTableName>[0]) => {
        record.table = getTableName(table)
        return builder
      }),
      where: chain,
      limit: chain,
      orderBy: chain,
      then: (onFulfilled: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) => {
        let entry: QueueEntry
        if (record.table === 'gacha_history') {
          // card_id = 直前カード読み取り（反復抑制）、event_id = 完了済みprefixの判定。
          entry = record.fields.includes('card_id')
            ? { value: [] }
            : { value: (options.completedEventIds ?? []).map((event_id) => ({ event_id })) }
        } else {
          const queue = tables[record.table] ?? []
          const cursor = cursors.get(record.table) ?? 0
          cursors.set(record.table, cursor + 1)
          entry = queue.length === 0 ? { value: [] } : queue[Math.min(cursor, queue.length - 1)]
        }
        const promise = entry.error ? Promise.reject(entry.error) : Promise.resolve(entry.value ?? [])
        return promise.then(onFulfilled, onRejected)
      },
    })
    return builder
  })

  const sql = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    if (strings.join(' ').includes('get_issued_card_counts')) {
      return Promise.resolve([{ result: {} }])
    }
    const callIndex = rpcCalls.length
    rpcCalls.push(values)
    const result = options.rpc?.(String(values[RPC_ARG.cardId]), callIndex) ?? {}
    return Promise.resolve([{ result: { is_duplicate: false, limit_reached: false, history_id: 'h', ...result } }])
  })

  mockGetDb.mockResolvedValue({ db: { select } as never, sql: sql as never })

  const rarityById = new Map(options.cards.map((card) => [String(card.id), String(card.rarity)]))
  return {
    selects,
    rpcCalls,
    rpcCardIds: () => rpcCalls.map((call) => String(call[RPC_ARG.cardId])),
    rpcRarities: () => rpcCalls.map((call) => rarityById.get(String(call[RPC_ARG.cardId])) ?? '?'),
    rpcEventIds: () => rpcCalls.map((call) => String(call[RPC_ARG.eventId])),
  }
}

const baseCard = {
  description: null,
  image_url: null,
  image_padding_color: null,
  drop_rate: 1,
  max_issuance_count: null,
  intra_rarity_weight: 1,
}

const baseStreamer = {
  id: 'streamer-1',
  channel_point_reward_id: 'main-reward',
  channel_point_collection_name: null as string | null,
  channel_point_pack_names: [] as string[],
  chat_announcement_enabled: false,
  chat_announcement_template: null,
  chat_announcement_multi_template: null,
  chat_announcement_multi_show_cards: true,
  raid_gacha_active_until: null,
  rarity_weights: null as Record<string, number> | null,
  rarity_weights_scope: null as string | null,
  pack_rarity_weights: null as Record<string, Record<string, number>> | null,
  default_card_pack_name: null,
}

const additionalEvent = {
  broadcaster_user_id: 'broadcaster-1',
  user_id: 'user-1',
  user_login: 'viewer',
  user_name: 'Viewer',
  reward: { id: 'additional-reward', cost: 300 },
}

const additionalRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'a1',
  draw_count: 5,
  is_raid_limited: false,
  collection_name: null,
  reward_pack_names: [],
  guaranteed_rarities: ['epic', 'legendary'],
  guaranteed_count: 2,
  ...overrides,
})

const card = (id: string, rarity: string, extra: Record<string, unknown> = {}) => ({
  ...baseCard,
  id,
  name: id,
  rarity,
  ...extra,
})

const mixedPool = [
  card('c1', 'common', { drop_rate: 100 }),
  card('c2', 'common', { drop_rate: 100 }),
  card('c3', 'common', { drop_rate: 100 }),
  card('e1', 'epic'),
  card('l1', 'legendary'),
]

function missingColumn(column: string) {
  return Object.assign(new Error(`column streamer_additional_gacha_rewards.${column} does not exist`), { code: '42703' })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockSecureRandomUnit(0.3)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('executeGachaForEventSub: guaranteed rarity slots', () => {
  it('draws the LAST guaranteed_count slots from the guaranteed rarities (5 draws, 2 guaranteed)', async () => {
    const fixture = installFixture({
      additional: [{ value: [additionalRow()] }],
      cards: mixedPool,
    })
    const service = new GachaService()
    const lowLevel = vi.spyOn(service, 'executeGachaWithoutRepeatProtection')

    const result = await service.executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-g' })

    expect(result.success).toBe(true)
    expect(fixture.rpcCalls).toHaveLength(5)
    // 確定フィルタを渡した枠は index 3,4 だけ（index >= drawCount - count）。
    const passed = lowLevel.mock.calls.map(([params]) => params.guaranteedRarities)
    expect(passed.slice(0, 3)).toEqual([undefined, undefined, undefined])
    expect(passed[3]).toEqual(['epic', 'legendary'])
    expect(passed[4]).toEqual(['epic', 'legendary'])
    // 確定枠で実際に当たったカードは epic/legendary。
    const rarities = fixture.rpcRarities()
    expect(['epic', 'legendary']).toContain(rarities[3])
    expect(['epic', 'legendary']).toContain(rarities[4])
  })

  it('gives every draw a guarantee when guaranteed_count equals draw_count', async () => {
    const fixture = installFixture({
      additional: [{ value: [additionalRow({ draw_count: 3, guaranteed_count: 3, guaranteed_rarities: ['legendary'] })] }],
      cards: mixedPool,
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-all' })

    expect(result.success).toBe(true)
    expect(fixture.rpcCardIds()).toEqual(['l1', 'l1', 'l1'])
  })

  it('does not apply any guarantee when guaranteed_count is 0 or the reward is a single draw', async () => {
    for (const row of [
      additionalRow({ guaranteed_count: 0, guaranteed_rarities: [] }),
      additionalRow({ draw_count: 1, guaranteed_count: 1 }),
    ]) {
      const fixture = installFixture({ additional: [{ value: [row] }], cards: mixedPool })
      const service = new GachaService()
      const lowLevel = vi.spyOn(service, 'executeGachaWithoutRepeatProtection')

      const result = await service.executeGachaForEventSub({ event: additionalEvent, eventId: `ev-none-${row.draw_count}` })

      expect(result.success).toBe(true)
      expect(fixture.rpcCalls).toHaveLength(Number(row.draw_count))
      expect(lowLevel.mock.calls.every(([params]) => params.guaranteedRarities === undefined)).toBe(true)
    }
  })

  it('draws the guaranteed slot only from the guaranteed pool even when the normal pool is full of other rarities', async () => {
    // 通常プールは common がほぼ全て（drop_rate 100 vs 1）。確定枠が通常抽選だった場合に epic を
    // 引く確率は無視できるので、確定枠が epic/legendary になるのは確定プールを使った証拠。
    const fixture = installFixture({
      additional: [{ value: [additionalRow({ draw_count: 2, guaranteed_count: 1, guaranteed_rarities: ['epic'] })] }],
      cards: mixedPool,
    })

    await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-pool' })

    expect(fixture.rpcCardIds()[1]).toBe('e1')
  })

  it('renormalizes manual drop_rate inside the guaranteed pool (a weight-0 card is never picked)', async () => {
    const fixture = installFixture({
      additional: [{ value: [additionalRow({ draw_count: 2, guaranteed_count: 1, guaranteed_rarities: ['epic', 'legendary'] })] }],
      cards: [
        card('c1', 'common', { drop_rate: 100 }),
        card('e1', 'epic', { drop_rate: 0 }),
        card('l1', 'legendary', { drop_rate: 2 }),
      ],
    })

    await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-manual' })

    expect(fixture.rpcCardIds()[1]).toBe('l1')
  })

  it('applies auto-mode weights inside the guaranteed pool (pack scope): only rarities with weight > 0 are drawn', async () => {
    const fixture = installFixture({
      streamer: { rarity_weights: { common: 90, epic: 0, legendary: 10 }, rarity_weights_scope: 'global' },
      additional: [{
        value: [additionalRow({
          draw_count: 2,
          guaranteed_count: 1,
          collection_name: 'weapons',
          reward_pack_names: ['weapons'],
          guaranteed_rarities: ['epic', 'legendary'],
        })],
      }],
      cards: [card('c1', 'common'), card('e1', 'epic'), card('l1', 'legendary')],
    })

    await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-auto' })

    // epic は重み 0 なので確定プールの選択対象外。残る legendary だけが選ばれる。
    expect(fixture.rpcCardIds()[1]).toBe('l1')
    expect(mockWarn).not.toHaveBeenCalledWith('Guaranteed rarity draw fell back to the normal pool', expect.anything())
  })

  it('falls back to the normal pool (and warns) when the pack has no card of the guaranteed rarities', async () => {
    const fixture = installFixture({
      additional: [{ value: [additionalRow()] }],
      cards: [card('c1', 'common'), card('c2', 'common'), card('r1', 'rare')],
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-empty' })

    expect(result.success).toBe(true)
    expect(fixture.rpcCalls).toHaveLength(5)
    expect(fixture.rpcRarities().every((rarity) => rarity === 'common' || rarity === 'rare')).toBe(true)
    expect(mockWarn).toHaveBeenCalledWith(
      'Guaranteed rarity draw fell back to the normal pool',
      expect.objectContaining({ reason: 'guaranteed pool is empty', guaranteedRarities: ['epic', 'legendary'] }),
    )
  })

  it('falls back to the normal pool when auto-mode weights make every guaranteed rarity unselectable', async () => {
    const fixture = installFixture({
      streamer: { rarity_weights: { common: 100, epic: 0, legendary: 0 }, rarity_weights_scope: 'global' },
      additional: [{
        value: [additionalRow({
          draw_count: 2,
          guaranteed_count: 1,
          collection_name: 'weapons',
          reward_pack_names: ['weapons'],
        })],
      }],
      cards: [card('c1', 'common'), card('e1', 'epic'), card('l1', 'legendary')],
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-zero' })

    // 通常プールでも epic/legendary は重み 0 なので common だけが当たる＝ガチャは失敗しない。
    expect(result.success).toBe(true)
    expect(fixture.rpcCardIds()).toEqual(['c1', 'c1'])
    expect(mockWarn).toHaveBeenCalledWith(
      'Guaranteed rarity draw fell back to the normal pool',
      expect.objectContaining({ reason: 'guaranteed pool has no selectable weight' }),
    )
  })

  it('falls back to the normal pool when limit_reached exhausts the guaranteed pool, never re-picking the sold-out card', async () => {
    const fixture = installFixture({
      additional: [{ value: [additionalRow({ draw_count: 2, guaranteed_count: 1, guaranteed_rarities: ['epic'] })] }],
      cards: [card('c1', 'common'), card('c2', 'common'), card('e1', 'epic')],
      // e1 は発行枠を他の引き換えに先取りされている（limit_reached）。
      rpc: (cardId) => (cardId === 'e1' ? { limit_reached: true } : {}),
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-limit' })

    expect(result.success).toBe(true)
    if (result.success) {
      expect(result.data.cards?.every((c) => c.rarity === 'common')).toBe(true)
    }
    const ids = fixture.rpcCardIds()
    // 確定枠（最後の draw）は先に e1 を試し、limit_reached 後は同じ e1 を再選択しない。
    expect(ids).toContain('e1')
    const lastDrawAttempts = ids.slice(ids.lastIndexOf('e1'))
    expect(lastDrawAttempts.slice(1).every((id) => id !== 'e1')).toBe(true)
    expect(mockWarn).toHaveBeenCalledWith(
      'Guaranteed rarity draw fell back to the normal pool',
      expect.objectContaining({ reason: 'guaranteed pool is empty' }),
    )
  })

  it('returns sold out only when the normal pool is exhausted as well', async () => {
    installFixture({
      additional: [{ value: [additionalRow({ draw_count: 2, guaranteed_count: 1, guaranteed_rarities: ['epic'] })] }],
      cards: [card('e1', 'epic')],
      rpc: () => ({ limit_reached: true }),
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-sold' })

    expect(result.success).toBe(false)
    if (!result.success) expect(result.error).toBe(CARD_ISSUANCE_MESSAGES.soldOut)
  })

  it('gives the guaranteed pool its own limit_reached budget, then falls back to the normal pool (#2130)', async () => {
    // 確定プール（epic 5枚）が全て limit_reached でも、従来の共有上限5回では
    // 通常プールの再試行余地を食い潰して soldOut になり得た。#2130 で
    // プール別に上限を分け、確定側5回で打ち止め→通常プールへ縮退する。
    const epicIds = ['e1', 'e2', 'e3', 'e4', 'e5']
    const fixture = installFixture({
      additional: [{ value: [additionalRow({ draw_count: 2, guaranteed_count: 2, guaranteed_rarities: ['epic'] })] }],
      cards: [...epicIds.map((id) => card(id, 'epic')), card('c1', 'common'), card('c2', 'common')],
      rpc: (cardId) => (epicIds.includes(cardId) ? { limit_reached: true } : {}),
    })

    const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-separate-caps' })

    expect(result.success).toBe(true)
    // 確定プール側は上限5回で打ち止め（epic への試行は draw あたり5回まで）。
    // 両 draw が確定枠なので epic 試行は合計10回、残り2回は通常プールの common。
    expect(fixture.rpcRarities().filter((rarity) => rarity === 'epic')).toHaveLength(10)
    expect(fixture.rpcRarities().filter((rarity) => rarity === 'common')).toHaveLength(2)
    expect(mockWarn).toHaveBeenCalledWith(
      'Guaranteed rarity draw fell back to the normal pool',
      expect.objectContaining({ reason: 'guaranteed pool retries exhausted' }),
    )
  })

  describe('EventSub redelivery resuming a partially completed batch (resumeFromIndex > 0)', () => {
    const fiveCards = Array.from({ length: 5 }, (_, i) => ({ id: `persisted-${i}` }))

    it('resuming at index 3 still treats both remaining draws as guaranteed slots', async () => {
      const fixture = installFixture({
        additional: [{ value: [additionalRow()] }],
        cards: mixedPool,
        completedEventIds: ['ev-r', 'ev-r:2', 'ev-r:3'],
        rpc: () => ({ cards: fiveCards }),
      })

      const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-r' })

      expect(result.success).toBe(true)
      expect(fixture.rpcEventIds()).toEqual(['ev-r:4', 'ev-r:5'])
      expect(fixture.rpcRarities().every((rarity) => rarity === 'epic' || rarity === 'legendary')).toBe(true)
    })

    it('resuming at index 4 applies the guarantee to the single remaining (last) draw', async () => {
      const fixture = installFixture({
        additional: [{ value: [additionalRow()] }],
        cards: mixedPool,
        completedEventIds: ['ev-r', 'ev-r:2', 'ev-r:3', 'ev-r:4'],
        rpc: () => ({ cards: fiveCards }),
      })

      const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-r' })

      expect(result.success).toBe(true)
      expect(fixture.rpcEventIds()).toEqual(['ev-r:5'])
      expect(['epic', 'legendary']).toContain(fixture.rpcRarities()[0])
    })

    it('resuming before the guaranteed tail leaves earlier slots unguaranteed and guarantees the tail', async () => {
      const fixture = installFixture({
        additional: [{ value: [additionalRow()] }],
        cards: mixedPool,
        completedEventIds: ['ev-r', 'ev-r:2'],
        rpc: () => ({ cards: fiveCards }),
      })
      const service = new GachaService()
      const lowLevel = vi.spyOn(service, 'executeGachaWithoutRepeatProtection')

      const result = await service.executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-r' })

      expect(result.success).toBe(true)
      expect(fixture.rpcEventIds()).toEqual(['ev-r:3', 'ev-r:4', 'ev-r:5'])
      expect(lowLevel.mock.calls.map(([params]) => params.guaranteedRarities !== undefined)).toEqual([false, true, true])
    })
  })

  describe('deploy window (new columns not migrated yet)', () => {
    it('re-reads without the guarantee columns on 42703 and draws normally (no guarantee)', async () => {
      const fixture = installFixture({
        additional: [
          { error: missingColumn('guaranteed_rarities') },
          { value: [additionalRow({ guaranteed_rarities: undefined, guaranteed_count: undefined })] },
        ],
        cards: mixedPool,
      })
      const service = new GachaService()
      const lowLevel = vi.spyOn(service, 'executeGachaWithoutRepeatProtection')

      const result = await service.executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-dw1' })

      expect(result.success).toBe(true)
      const additionalSelects = fixture.selects.filter((s) => s.table === 'streamer_additional_gacha_rewards')
      expect(additionalSelects).toHaveLength(2)
      expect(additionalSelects[0].fields).toContain('guaranteed_count')
      expect(additionalSelects[1].fields).not.toContain('guaranteed_count')
      expect(additionalSelects[1].fields).toContain('reward_pack_names')
      expect(lowLevel.mock.calls.every(([params]) => params.guaranteedRarities === undefined)).toBe(true)
    })

    it('falls through to the legacy column set when reward_pack_names is reported missing first', async () => {
      const fixture = installFixture({
        additional: [
          { error: missingColumn('reward_pack_names') },
          { value: [{ id: 'a1', draw_count: 2, is_raid_limited: false, collection_name: null }] },
        ],
        cards: mixedPool,
      })

      const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-dw2' })

      expect(result.success).toBe(true)
      const additionalSelects = fixture.selects.filter((s) => s.table === 'streamer_additional_gacha_rewards')
      // reward_pack_names が先に欠落報告されたら、確定列だけを外した中間定義を試さず旧定義へ進む。
      expect(additionalSelects).toHaveLength(2)
      expect(additionalSelects[1].fields).not.toContain('reward_pack_names')
      expect(additionalSelects[1].fields).not.toContain('guaranteed_count')
    })

    it('goes guarantee-less → legacy when both columns are missing and the intermediate read fails on reward_pack_names', async () => {
      const fixture = installFixture({
        additional: [
          { error: missingColumn('guaranteed_count') },
          { error: missingColumn('reward_pack_names') },
          { value: [{ id: 'a1', draw_count: 2, is_raid_limited: false, collection_name: null }] },
        ],
        cards: mixedPool,
      })

      const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-dw3' })

      expect(result.success).toBe(true)
      expect(fixture.selects.filter((s) => s.table === 'streamer_additional_gacha_rewards')).toHaveLength(3)
    })

    it('does not swallow unrelated read errors as a missing guarantee column', async () => {
      installFixture({
        additional: [{ error: new Error('connection terminated') }],
        cards: mixedPool,
      })

      const result = await new GachaService().executeGachaForEventSub({ event: additionalEvent, eventId: 'ev-dw4' })

      expect(result.success).toBe(false)
      if (!result.success) expect(result.error).toContain('Database error checking additional reward')
    })
  })
})
