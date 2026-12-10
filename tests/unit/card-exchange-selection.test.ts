import { describe, expect, it } from 'vitest'

import {
  findDepletedCards,
  maxCardExchangeSets,
  maxCardRuleSets,
  selectAllCopies,
  selectDuplicateCopies,
} from '@/lib/card-exchange/selection'

// 公式交換所の枚数選択の計算(設計 tasks/plans/card-exchange-shop.md §6.2 / §8)。

const card = (cardId: string, ownedCount: number, availableCount = ownedCount) => ({
  cardId,
  ownedCount,
  availableCount,
})
const item = (cardId: string, quantity: number) => ({ cardId, quantity })
const rate = (inputQuantity: number, outputQuantity = 1) => ({ inputQuantity, outputQuantity })

const CARDS = [card('a', 5), card('b', 3), card('c', 1)]

describe('まとめて選ぶ', () => {
  it('「被った分」は各カードを1枚ずつ残す', () => {
    expect(selectDuplicateCopies(CARDS, rate(1))).toEqual([item('a', 4), item('b', 2)])
  })

  it('「すべて」は最後の1枚も選ぶ(D4)', () => {
    expect(selectAllCopies(CARDS, rate(1))).toEqual([item('a', 5), item('b', 3), item('c', 1)])
  })

  it('拘束中のコピーは数えない。「被った分」は拘束されていないコピーを1枚残す', () => {
    const locked = [card('a', 5, 2), card('b', 2, 0)]
    expect(selectDuplicateCopies(locked, rate(1))).toEqual([item('a', 1)])
    expect(selectAllCopies(locked, rate(1))).toEqual([item('a', 2)])
  })

  it('合計を N の倍数へ切り下げ、選んだ枚数が少ないカードから外す', () => {
    // 9枚 → 8枚。外す1枚は c。
    expect(selectAllCopies(CARDS, rate(4))).toEqual([item('a', 5), item('b', 3)])
    // 9枚 → 5枚。外す4枚は c の1枚と b の3枚。
    expect(selectAllCopies(CARDS, rate(5))).toEqual([item('a', 5)])
    // 「被った分」6枚 → 4枚。外す2枚は b。
    expect(selectDuplicateCopies(CARDS, rate(4))).toEqual([item('a', 4)])
  })

  it('同じ枚数ならカード id の昇順に外す。結果は渡した順のまま', () => {
    expect(selectAllCopies([card('b', 2), card('a', 2)], rate(3))).toEqual([
      item('b', 2),
      item('a', 1),
    ])
  })

  it('1セットに満たなければ何も選ばない', () => {
    expect(selectAllCopies(CARDS, rate(10))).toEqual([])
    expect(selectDuplicateCopies([card('a', 1), card('b', 1)], rate(1))).toEqual([])
    expect(selectAllCopies([], rate(1))).toEqual([])
  })

  it('1回の上限(出す200)に切り詰め、少ないカードから外す', () => {
    expect(selectAllCopies([card('a', 150), card('b', 100)], rate(1))).toEqual([
      item('a', 150),
      item('b', 50),
    ])
    // N=3 なら 66 セット = 198 枚。
    expect(selectAllCopies([card('a', 500)], rate(3))).toEqual([item('a', 198)])
  })

  it('1回の上限(受け取る200)にも切り詰める', () => {
    expect(selectAllCopies([card('a', 500)], rate(1, 100))).toEqual([item('a', 2)])
  })
})

describe('セット数の上限', () => {
  it.each([
    [1, 1, 200],
    [3, 1, 66],
    [1, 3, 66],
    [100, 100, 2],
    [10, 1, 20],
  ])('N=%i, M=%i なら %i セットまで', (inputQuantity, outputQuantity, expected) => {
    expect(maxCardExchangeSets({ inputQuantity, outputQuantity })).toBe(expected)
  })

  it('カード個別の「最大」は、手持ちと1回の上限の小さい方', () => {
    expect(maxCardRuleSets(25, rate(10))).toBe(2)
    expect(maxCardRuleSets(9, rate(10))).toBe(0)
    expect(maxCardRuleSets(10_000, rate(1, 3))).toBe(66)
    expect(maxCardRuleSets(0, rate(1))).toBe(0)
  })
})

describe('findDepletedCards', () => {
  it('手元から無くなるカードと、拘束中の分だけが残るカードを分ける', () => {
    const cards = [
      card('vanish', 2),
      card('locked-only', 3, 2),
      card('remains', 3),
      card('not-selected', 1, 0),
    ]
    expect(
      findDepletedCards(cards, [item('vanish', 2), item('locked-only', 2), item('remains', 2)]),
    ).toEqual({ vanishing: [cards[0]], lockedOnly: [cards[1]] })
  })

  it('選んでいない(0枚の)カードは警告しない', () => {
    expect(findDepletedCards([card('a', 1, 0)], [item('a', 0)])).toEqual({
      vanishing: [],
      lockedOnly: [],
    })
  })
})
