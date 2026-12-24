import { describe, expect, it } from 'vitest'

import {
  parseCardExchangeRequestBody,
  parseCardExchangeRulesBody,
  planCardExchangeRulesSave,
  type CardExchangeRuleDraft,
  type CardExchangeSaveSnapshot,
  type CardExchangeStoredRule,
} from '@/lib/card-exchange/validation'

// 公式交換所の body の解析と検証(設計 tasks/plans/card-exchange-shop.md §5.1 / §5.3 / §8)。

const uuid = (n: number) => `abcdef00-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
const A = uuid(1)
const B = uuid(2)
const X = uuid(3)
const Y = uuid(4)
const FOREIGN = uuid(99)
const RULE_1 = uuid(101)
const RULE_2 = uuid(102)

const rarityRule = (overrides: Record<string, unknown> = {}) => ({
  ruleType: 'rarity',
  inputRarity: 'common',
  inputQuantity: 1,
  outputCardId: X,
  outputQuantity: 1,
  enabled: true,
  ...overrides,
})

const cardRule = (overrides: Record<string, unknown> = {}) => ({
  ruleType: 'card',
  inputCardId: A,
  inputQuantity: 10,
  outputCardId: X,
  outputQuantity: 1,
  enabled: true,
  ...overrides,
})

describe('parseCardExchangeRulesBody', () => {
  it('2種類の形を受け、使わない側の列を null にそろえる。id が無ければ新しいルール', () => {
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule(), cardRule({ id: RULE_1 })] })).toEqual({
      ok: true,
      rules: [
        {
          id: null,
          ruleType: 'rarity',
          inputRarity: 'common',
          inputCardId: null,
          inputQuantity: 1,
          outputCardId: X,
          outputQuantity: 1,
          enabled: true,
        },
        {
          id: RULE_1,
          ruleType: 'card',
          inputRarity: null,
          inputCardId: A,
          inputQuantity: 10,
          outputCardId: X,
          outputQuantity: 1,
          enabled: true,
        },
      ],
      deleteRuleIds: [],
    })
  })

  it('空配列を受ける(削除は deleteRuleIds でだけ行う)', () => {
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [] })).toEqual({
      ok: true,
      rules: [],
      deleteRuleIds: [],
    })
  })

  it('mosaicOutput は省略でき、指定されたら boolean だけを受ける', () => {
    const omitted = parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule()] })
    expect(omitted.ok).toBe(true)
    if (omitted.ok) expect(omitted.rules[0]).not.toHaveProperty('mosaicOutput')

    const specified = parseCardExchangeRulesBody({
      deleteRuleIds: [],
      rules: [rarityRule({ mosaicOutput: true }), cardRule({ mosaicOutput: false })],
    })
    expect(specified).toMatchObject({
      ok: true,
      rules: [{ mosaicOutput: true }, { mosaicOutput: false }],
    })
  })

  it.each(['true', 1, null, {}, []])(
    'mosaicOutput が boolean でない値 %j は INVALID_REQUEST',
    (mosaicOutput) => {
      expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule({ mosaicOutput })] })).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
        ruleIndex: 0,
      })
    },
  )

  it('mosaicInput は省略でき、指定されたら boolean だけを受ける(カード個別ルールのみ true 可)', () => {
    const omitted = parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [cardRule()] })
    expect(omitted.ok).toBe(true)
    if (omitted.ok) expect(omitted.rules[0]).not.toHaveProperty('mosaicInput')

    const specified = parseCardExchangeRulesBody({
      deleteRuleIds: [],
      rules: [cardRule({ mosaicInput: true }), rarityRule({ mosaicInput: false })],
    })
    expect(specified).toMatchObject({
      ok: true,
      rules: [{ mosaicInput: true }, { mosaicInput: false }],
    })
  })

  it('レアリティ別ルールの mosaicInput=true は INVALID_REQUEST(入力カードが無い)', () => {
    expect(
      parseCardExchangeRulesBody({
        deleteRuleIds: [],
        rules: [rarityRule({ mosaicInput: true })],
      }),
    ).toEqual({ ok: false, code: 'INVALID_REQUEST', ruleIndex: 0 })
  })

  it.each(['true', 1, null, {}, []])(
    'mosaicInput が boolean でない値 %j は INVALID_REQUEST',
    (mosaicInput) => {
      expect(
        parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [cardRule({ mosaicInput })] }),
      ).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
        ruleIndex: 0,
      })
    },
  )

  it('UUID は小文字へ、レアリティは trim + NFC へ正規化する', () => {
    const result = parseCardExchangeRulesBody({
      deleteRuleIds: [],
      rules: [
        // "e" + 結合アクセントは、NFC で1文字の "é" になる。
        rarityRule({ inputRarity: '  Poké  ', outputCardId: X.toUpperCase() }),
        cardRule({ id: RULE_1.toUpperCase(), inputCardId: A.toUpperCase(), outputCardId: Y }),
      ],
    })
    expect(result).toMatchObject({
      ok: true,
      rules: [
        { inputRarity: 'Poké', outputCardId: X },
        { id: RULE_1, inputCardId: A },
      ],
    })
  })

  it.each([undefined, null, 'rules', [], {}, { rules: {} }, { rules: null }])(
    'body が %j なら INVALID_REQUEST',
    (body) => {
      expect(parseCardExchangeRulesBody(body)).toEqual({ ok: false, code: 'INVALID_REQUEST' })
    },
  )

  it.each(['inputQuantity', 'outputQuantity'])('%s は 1 と 100 を受ける', (field) => {
    for (const value of [1, 100]) {
      expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule({ [field]: value })] }).ok).toBe(true)
    }
  })

  it.each(['inputQuantity', 'outputQuantity'])('%s は範囲外と整数以外を拒否する', (field) => {
    for (const value of [0, 101, -1, 1.5, Number.NaN, '5', null, undefined]) {
      expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule({ [field]: value })] })).toEqual({
        ok: false,
        code: 'INVALID_REQUEST',
        ruleIndex: 0,
      })
    }
  })

  it('レアリティ名は40文字まで', () => {
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule({ inputRarity: 'a'.repeat(40) })] }).ok).toBe(true)
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rarityRule({ inputRarity: 'a'.repeat(41) })] }).ok).toBe(false)
  })

  it.each([
    ['空白だけのレアリティ', rarityRule({ inputRarity: '   ' })],
    ['文字列でないレアリティ', rarityRule({ inputRarity: 1 })],
    ['制御文字', rarityRule({ inputRarity: 'a\u0000b' })],
    ['Bidi 制御文字', rarityRule({ inputRarity: 'a‮b' })],
    ['レアリティ別なのに入力カードがある', rarityRule({ inputCardId: A })],
    ['レアリティ別なのにレアリティが無い', rarityRule({ inputRarity: undefined })],
    ['カード個別なのにレアリティがある', cardRule({ inputRarity: 'common' })],
    ['カード個別なのに入力カードが無い', cardRule({ inputCardId: null })],
    ['入力カードが UUID でない', cardRule({ inputCardId: 'card-1' })],
    ['受け取りカードが UUID でない', rarityRule({ outputCardId: 'card-1' })],
    ['未知の種類', rarityRule({ ruleType: 'pack' })],
    ['enabled が無い', rarityRule({ enabled: undefined })],
    ['enabled が文字列', rarityRule({ enabled: 'true' })],
    ['id が UUID でない', rarityRule({ id: 'rule-1' })],
    ['行がオブジェクトでない', null],
  ])('%s は INVALID_REQUEST', (_label, rule) => {
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [rule] })).toEqual({
      ok: false,
      code: 'INVALID_REQUEST',
      ruleIndex: 0,
    })
  })

  it('使わない側の列は null でもよい', () => {
    expect(
      parseCardExchangeRulesBody({
        deleteRuleIds: [],
        rules: [rarityRule({ inputCardId: null }), cardRule({ inputRarity: null, outputCardId: Y })],
      }).ok,
    ).toBe(true)
  })

  it('同じ id の行が2つあれば INVALID_REQUEST(大文字小文字の違いは同じ id)', () => {
    expect(
      parseCardExchangeRulesBody({
        deleteRuleIds: [],
        rules: [rarityRule({ id: RULE_1 }), cardRule({ id: RULE_1.toUpperCase() })],
      }),
    ).toEqual({ ok: false, code: 'INVALID_REQUEST', ruleIndex: 1 })
  })

  it('入力と受け取りが同じカード個別ルールは自己ループ(正規化後に比べる)', () => {
    expect(
      parseCardExchangeRulesBody({ deleteRuleIds: [], rules: [cardRule({ outputCardId: A.toUpperCase() })] }),
    ).toEqual({ ok: false, code: 'EXCHANGE_RULE_SELF_LOOP', ruleIndex: 0 })
  })

  it.each([
    ['レアリティ別', [rarityRule(), rarityRule({ inputRarity: ' common ', inputQuantity: 5 })]],
    ['カード個別', [cardRule(), cardRule({ inputCardId: A.toUpperCase(), inputQuantity: 5 })]],
  ])('%s で同じ (入力, 受け取り) の組は、レートが違っても重複', (_label, rules) => {
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules })).toEqual({
      ok: false,
      code: 'EXCHANGE_RULE_DUPLICATE',
      ruleIndex: 1,
    })
  })

  it('同じ入力でも受け取りが違えば何本でも置ける(D5)', () => {
    expect(
      parseCardExchangeRulesBody({
        deleteRuleIds: [],
        rules: [
          rarityRule(),
          rarityRule({ outputCardId: Y }),
          cardRule(),
          cardRule({ outputCardId: Y }),
        ],
      }).ok,
    ).toBe(true)
  })

  it('総数は100本まで', () => {
    const rules = (count: number) =>
      Array.from({ length: count }, (_, i) => rarityRule({ inputRarity: `r${i}` }))
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: rules(100) }).ok).toBe(true)
    expect(parseCardExchangeRulesBody({ deleteRuleIds: [], rules: rules(101) })).toEqual({
      ok: false,
      code: 'EXCHANGE_RULE_LIMIT',
    })
  })

  it('deleteRuleIds は正規化してそのまま返す', () => {
    expect(
      parseCardExchangeRulesBody({ deleteRuleIds: [RULE_1.toUpperCase(), RULE_2], rules: [] }),
    ).toEqual({ ok: true, rules: [], deleteRuleIds: [RULE_1, RULE_2] })
  })

  it.each([
    ['無い', { rules: [] }],
    ['配列でない', { deleteRuleIds: RULE_1, rules: [] }],
    ['UUID でない', { deleteRuleIds: ['rule-1'], rules: [] }],
    ['重複', { deleteRuleIds: [RULE_1, RULE_1.toUpperCase()], rules: [] }],
    ['101件を超える', { deleteRuleIds: Array.from({ length: 101 }, (_, i) => uuid(2000 + i)), rules: [] }],
  ])('deleteRuleIds が%sなら INVALID_REQUEST', (_label, body) => {
    expect(parseCardExchangeRulesBody(body)).toEqual({ ok: false, code: 'INVALID_REQUEST' })
  })

  it('rules に残した id と同じ id を消すのは矛盾するので拒否する', () => {
    expect(
      parseCardExchangeRulesBody({ deleteRuleIds: [RULE_1], rules: [rarityRule({ id: RULE_1 })] }),
    ).toEqual({ ok: false, code: 'INVALID_REQUEST' })
  })
})

// ---------------------------------------------------------------------------
// planCardExchangeRulesSave
// ---------------------------------------------------------------------------

const PLAIN = { isCompletionReward: false }

const snapshot = (overrides: Partial<CardExchangeSaveSnapshot> = {}): CardExchangeSaveSnapshot => ({
  existingRules: [],
  rarities: new Set(['common', 'rare']),
  cards: new Map([
    [A, PLAIN],
    [B, PLAIN],
    [X, PLAIN],
    [Y, PLAIN],
  ]),
  ...overrides,
})

const storedRarity: CardExchangeStoredRule = {
  id: RULE_1,
  ruleType: 'rarity',
  inputRarity: 'common',
  inputCardId: null,
  inputQuantity: 1,
  outputCardId: X,
  outputQuantity: 1,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: false,
}

const storedCard: CardExchangeStoredRule = {
  id: RULE_2,
  ruleType: 'card',
  inputRarity: null,
  inputCardId: A,
  inputQuantity: 10,
  outputCardId: B,
  outputQuantity: 1,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: false,
}

const newCardRule = (inputCardId: string, outputCardId: string): CardExchangeRuleDraft => ({
  id: null,
  ruleType: 'card',
  inputRarity: null,
  inputCardId,
  inputQuantity: 1,
  outputCardId,
  outputQuantity: 1,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: false,
})

describe('planCardExchangeRulesSave: 差分', () => {
  it('内容の変わらない行は何もせず、id の無い行は追加、deleteRuleIds の行は削除する', () => {
    const added = newCardRule(B, Y)
    expect(
      planCardExchangeRulesSave(
        [storedRarity, added],
        snapshot({ existingRules: [storedRarity, storedCard] }),
        [RULE_2],
      ),
    ).toEqual({ ok: true, plan: { deleteIds: [RULE_2], updates: [], inserts: [added] } })
  })

  it.each<[string, CardExchangeStoredRule]>([
    ['レアリティ別', storedRarity],
    ['カード個別', storedCard],
  ])('body に無い保存済みの%sルールと同じ組の新規行は重複として拒否する', (_label, stored) => {
    // 他のタブが追加した行を知らずに同じ組を追加した場合。素通りすると DB の
    // UNIQUE 違反になり、原因の分からない 500 が返る。
    const added = { ...stored, id: null, inputQuantity: 7 } as CardExchangeRuleDraft
    expect(
      planCardExchangeRulesSave([added], snapshot({ existingRules: [stored] }), []),
    ).toEqual({ ok: false, code: 'EXCHANGE_RULE_DUPLICATE', ruleIndex: 0 })
  })

  it('同じ保存で削除するルールと同じ組なら追加できる(削除して作り直す操作)', () => {
    const added = { ...storedCard, id: null } as CardExchangeRuleDraft
    expect(
      planCardExchangeRulesSave([added], snapshot({ existingRules: [storedCard] }), [RULE_2]),
    ).toEqual({ ok: true, plan: { deleteIds: [RULE_2], updates: [], inserts: [added] } })
  })

  it.each([
    ['inputQuantity', { inputQuantity: 2 }],
    ['outputQuantity', { outputQuantity: 2 }],
    ['enabled', { enabled: false }],
  ])('%s の変更は UPDATE', (_label, change) => {
    const changed = { ...storedRarity, ...change }
    expect(
      planCardExchangeRulesSave([changed], snapshot({ existingRules: [storedRarity] }), []),
    ).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [
          {
            id: RULE_1,
            inputQuantity: changed.inputQuantity,
            outputQuantity: changed.outputQuantity,
            enabled: changed.enabled,
            mosaicOutput: false,
            mosaicInput: false,
          },
        ],
        inserts: [],
      },
    })
  })

  it.each<[string, CardExchangeRuleDraft]>([
    ['種類', { ...newCardRule(A, X), id: RULE_1 }],
    ['入力レアリティ', { ...storedRarity, inputRarity: 'rare' } as CardExchangeRuleDraft],
    ['受け取りカード', { ...storedRarity, outputCardId: Y }],
  ])('保存済みルールの%sは変えられない', (_label, changed) => {
    expect(
      planCardExchangeRulesSave([changed], snapshot({ existingRules: [storedRarity] }), []),
    ).toEqual({ ok: false, code: 'EXCHANGE_RULE_IMMUTABLE', ruleIndex: 0 })
  })

  it('保存済みルールの入力カードは変えられない', () => {
    expect(
      planCardExchangeRulesSave(
        [{ ...storedCard, inputCardId: Y } as CardExchangeRuleDraft],
        snapshot({ existingRules: [storedCard] }),
        [],
      ),
    ).toEqual({ ok: false, code: 'EXCHANGE_RULE_IMMUTABLE', ruleIndex: 0 })
  })

  it('保存済みに無い id は EXCHANGE_RULE_NOT_FOUND', () => {
    expect(planCardExchangeRulesSave([storedRarity], snapshot(), [])).toEqual({
      ok: false,
      code: 'EXCHANGE_RULE_NOT_FOUND',
      ruleIndex: 0,
    })
  })

  it('既存行で mosaicOutput が省略されたら保存済みの現在値を維持する(古いタブの保存対策)', () => {
    const storedOn = { ...storedRarity, mosaicOutput: true }
    const withoutMosaic = { ...storedOn, mosaicOutput: undefined }
    expect(
      planCardExchangeRulesSave([withoutMosaic], snapshot({ existingRules: [storedOn] }), []),
    ).toEqual({
      ok: true,
      plan: { deleteIds: [], updates: [], inserts: [] },
    })

    // 他の項目を変える保存でも、省略されたモザイク設定は現在値のまま更新に含まれる。
    const changed = { ...withoutMosaic, outputQuantity: 2 }
    expect(
      planCardExchangeRulesSave([changed], snapshot({ existingRules: [storedOn] }), []),
    ).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [
          {
            id: RULE_1,
            inputQuantity: 1,
            outputQuantity: 2,
            enabled: true,
            mosaicOutput: true,
            mosaicInput: false,
          },
        ],
        inserts: [],
      },
    })
  })

  it('mosaicOutput の明示的な変更は UPDATE、新規行の省略は false になる', () => {
    expect(
      planCardExchangeRulesSave(
        [{ ...storedRarity, mosaicOutput: true }],
        snapshot({ existingRules: [storedRarity] }),
        [],
      ),
    ).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [
          {
            id: RULE_1,
            inputQuantity: 1,
            outputQuantity: 1,
            enabled: true,
            mosaicOutput: true,
            mosaicInput: false,
          },
        ],
        inserts: [],
      },
    })

    const newWithoutMosaic = { ...newCardRule(A, X), mosaicOutput: undefined }
    expect(planCardExchangeRulesSave([newWithoutMosaic], snapshot(), [])).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [],
        inserts: [{ ...newWithoutMosaic, mosaicOutput: false, mosaicInput: false }],
      },
    })
  })

  it('既存行の mosaicInput は省略されても現在値を維持し、mosaicOutput とは独立に更新できる', () => {
    const storedBoth = { ...storedCard, mosaicOutput: true, mosaicInput: true }
    const omitted = { ...storedBoth, mosaicOutput: undefined, mosaicInput: undefined }
    expect(
      planCardExchangeRulesSave([omitted], snapshot({ existingRules: [storedBoth] }), []),
    ).toEqual({
      ok: true,
      plan: { deleteIds: [], updates: [], inserts: [] },
    })

    // 受け取り側は ON のまま、入力側だけを省略(= OFF から ON へ)しても、それぞれ独立に扱う。
    const storedOutputOn = { ...storedCard, mosaicOutput: true, mosaicInput: false }
    const inputOn = { ...storedOutputOn, mosaicOutput: undefined, mosaicInput: true }
    expect(
      planCardExchangeRulesSave([inputOn], snapshot({ existingRules: [storedOutputOn] }), []),
    ).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [
          {
            id: RULE_2,
            inputQuantity: 10,
            outputQuantity: 1,
            enabled: true,
            mosaicOutput: true,
            mosaicInput: true,
          },
        ],
        inserts: [],
      },
    })
  })

  it('新規行の mosaicInput は省略で false になり、レアリティ別ルールでは true を拒否する', () => {
    const newWithoutInput = { ...newCardRule(A, X), mosaicInput: undefined }
    expect(planCardExchangeRulesSave([newWithoutInput], snapshot(), [])).toEqual({
      ok: true,
      plan: {
        deleteIds: [],
        updates: [],
        inserts: [{ ...newWithoutInput, mosaicOutput: false, mosaicInput: false }],
      },
    })

    // parse を通さず plan を直接呼ぶ経路でも、レアリティ別ルールの true は拒否する。
    expect(
      planCardExchangeRulesSave(
        [{ ...storedRarity, id: null, mosaicInput: true }],
        snapshot(),
        [],
      ),
    ).toEqual({ ok: false, code: 'INVALID_REQUEST', ruleIndex: 0 })
  })

  it('body に無い保存済みルールは deleteRuleIds に無い限り残る(古いタブの保存で他のタブの追加分を消さない)', () => {
    // 別のタブで追加された storedCard を知らないタブの保存。storedCard は消えない。
    expect(
      planCardExchangeRulesSave(
        [storedRarity],
        snapshot({ existingRules: [storedRarity, storedCard] }),
        [],
      ),
    ).toEqual({ ok: true, plan: { deleteIds: [], updates: [], inserts: [] } })
  })

  it('deleteRuleIds にあっても DB に無い id は無視する(他のタブが先に消した場合の冪等な再送)', () => {
    expect(
      planCardExchangeRulesSave([storedRarity], snapshot({ existingRules: [storedRarity] }), [RULE_2]),
    ).toEqual({ ok: true, plan: { deleteIds: [], updates: [], inserts: [] } })
  })
})

describe('planCardExchangeRulesSave: DB の状態との突き合わせ', () => {
  it.each([
    ['受け取りカード', newCardRule(A, FOREIGN)],
    ['入力カード', newCardRule(FOREIGN, X)],
  ])('%sが自分のカードでなければ EXCHANGE_RULE_FOREIGN_CARD', (_label, rule) => {
    expect(planCardExchangeRulesSave([rule], snapshot(), [])).toEqual({
      ok: false,
      code: 'EXCHANGE_RULE_FOREIGN_CARD',
      ruleIndex: 0,
    })
  })

  // 保存した後で状態が変わった行は、内容を変えなければ再保存できる(他の行の編集を妨げない)。
  // 新しい行と、内容を変える行は拒否する。
  it.each<[string, CardExchangeStoredRule, Partial<CardExchangeSaveSnapshot>]>([
    ['EXCHANGE_RULE_UNKNOWN_RARITY', storedRarity, { rarities: new Set(['rare']) }],
    [
      'EXCHANGE_RULE_REWARD_OUTPUT',
      storedRarity,
      { cards: new Map([[X, { isCompletionReward: true }]]) },
    ],
  ])('%s: 新規と変更は拒否し、無変更の再保存は通す', (code, stored, state) => {
    const rejected = { ok: false, code, ruleIndex: 0 }
    expect(planCardExchangeRulesSave([{ ...stored, id: null }], snapshot(state), [])).toEqual(rejected)

    const withStored = snapshot({ ...state, existingRules: [stored] })
    expect(
      planCardExchangeRulesSave([{ ...stored, outputQuantity: 2 }], withStored, []),
    ).toEqual(rejected)
    expect(planCardExchangeRulesSave([stored], withStored, [])).toEqual({
      ok: true,
      plan: { deleteIds: [], updates: [], inserts: [] },
    })
  })

  it('コンプ報酬カードは入力にはできる(E4)', () => {
    const state = snapshot({
      cards: new Map([
        [A, { isCompletionReward: true }],
        [X, PLAIN],
      ]),
    })
    expect(planCardExchangeRulesSave([newCardRule(A, X)], state, []).ok).toBe(true)
  })

  it('循環があれば、循環をなす行の位置と id を返す(無効のルールも辺に数える)', () => {
    const disabled = { ...storedCard, enabled: false }
    expect(
      planCardExchangeRulesSave(
        [storedRarity, disabled, newCardRule(B, A)],
        snapshot({ existingRules: [storedRarity, disabled] }),
        [],
      ),
    ).toEqual({
      ok: false,
      code: 'EXCHANGE_RULE_CYCLE',
      cycle: [
        { ruleIndex: 1, id: RULE_2 },
        { ruleIndex: 2, id: null },
      ],
    })
  })

  it('循環の片側を削除する保存は通る(保存後の集合で判定する)', () => {
    expect(
      planCardExchangeRulesSave([newCardRule(B, A)], snapshot({ existingRules: [storedCard] }), [RULE_2]).ok,
    ).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// parseCardExchangeRequestBody
// ---------------------------------------------------------------------------

const rarityRequest = (
  items: unknown,
  rate: { inputQuantity?: number; outputQuantity?: number } = {},
) => ({
  ruleId: RULE_1,
  requestId: uuid(500),
  expected: {
    ruleType: 'rarity',
    inputRarity: 'common',
    inputQuantity: 1,
    outputCardId: X,
    outputQuantity: 1,
    ...rate,
  },
  items,
})

const cardRequest = (items: unknown) => ({
  ruleId: RULE_2,
  requestId: uuid(501),
  expected: {
    ruleType: 'card',
    inputCardId: A,
    inputQuantity: 10,
    outputCardId: X,
    outputQuantity: 1,
  },
  items,
})

describe('parseCardExchangeRequestBody', () => {
  it('レアリティ別は複数カードを混ぜて出せる。UUID は小文字へ正規化する', () => {
    const body = rarityRequest(
      [
        { cardId: A.toUpperCase(), quantity: 3 },
        { cardId: B, quantity: 7 },
      ],
      { inputQuantity: 10 },
    )
    expect(
      parseCardExchangeRequestBody({
        ...body,
        ruleId: RULE_1.toUpperCase(),
        requestId: body.requestId.toUpperCase(),
      }),
    ).toEqual({
      ok: true,
      request: {
        ruleId: RULE_1,
        requestId: body.requestId,
        expected: {
          ruleType: 'rarity',
          inputRarity: 'common',
          inputCardId: null,
          inputQuantity: 10,
          outputCardId: X,
          outputQuantity: 1,
        },
        items: [
          { cardId: A, quantity: 3 },
          { cardId: B, quantity: 7 },
        ],
      },
    })
  })

  it('カード個別は入力カード1種類を K×N 枚', () => {
    expect(parseCardExchangeRequestBody(cardRequest([{ cardId: A, quantity: 20 }])).ok).toBe(true)
  })

  const one = [{ cardId: A, quantity: 1 }]
  it.each<[string, unknown]>([
    ['body が null', null],
    ['expected が無い', { ...rarityRequest(one), expected: undefined }],
    ['ruleId が不正', { ...rarityRequest(one), ruleId: 'x' }],
    ['requestId が無い', { ...rarityRequest(one), requestId: undefined }],
    ['expected の枚数が範囲外', rarityRequest(one, { inputQuantity: 0 })],
    ['items が配列でない', rarityRequest({})],
    ['items が空', rarityRequest([])],
    ['要素がオブジェクトでない', rarityRequest([null])],
    ['cardId が不正', rarityRequest([{ cardId: 'x', quantity: 1 }])],
    ['quantity が 0', rarityRequest([{ cardId: A, quantity: 0 }])],
    ['quantity が小数', rarityRequest([{ cardId: A, quantity: 1.5 }])],
    ['quantity が文字列', rarityRequest([{ cardId: A, quantity: '1' }])],
    ['カードが重複', rarityRequest([...one, { cardId: A.toUpperCase(), quantity: 1 }])],
    ['カード個別で別のカード', cardRequest([{ cardId: B, quantity: 10 }])],
    [
      'カード個別で2種類',
      cardRequest([
        { cardId: A, quantity: 10 },
        { cardId: B, quantity: 10 },
      ]),
    ],
  ])('%s は INVALID_REQUEST', (_label, body) => {
    expect(parseCardExchangeRequestBody(body)).toEqual({ ok: false, code: 'INVALID_REQUEST' })
  })

  it('合計が N の倍数でなければ INVALID_QUANTITY', () => {
    expect(parseCardExchangeRequestBody(cardRequest([{ cardId: A, quantity: 15 }]))).toEqual({
      ok: false,
      code: 'INVALID_QUANTITY',
    })
  })

  it('出す枚数は200まで', () => {
    expect(parseCardExchangeRequestBody(rarityRequest([{ cardId: A, quantity: 200 }])).ok).toBe(true)
    expect(
      parseCardExchangeRequestBody(
        rarityRequest([
          { cardId: A, quantity: 200 },
          { cardId: B, quantity: 1 },
        ]),
      ),
    ).toEqual({ ok: false, code: 'LIMIT_EXCEEDED' })
  })

  it('受け取る枚数(K×M)は200まで', () => {
    const rate = { outputQuantity: 100 }
    expect(
      parseCardExchangeRequestBody(rarityRequest([{ cardId: A, quantity: 2 }], rate)).ok,
    ).toBe(true)
    expect(parseCardExchangeRequestBody(rarityRequest([{ cardId: A, quantity: 3 }], rate))).toEqual({
      ok: false,
      code: 'LIMIT_EXCEEDED',
    })
  })

  it('items が200行を超えれば LIMIT_EXCEEDED', () => {
    const items = Array.from({ length: 201 }, (_, i) => ({ cardId: uuid(1000 + i), quantity: 1 }))
    expect(parseCardExchangeRequestBody(rarityRequest(items))).toEqual({
      ok: false,
      code: 'LIMIT_EXCEEDED',
    })
  })
})
