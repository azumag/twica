import { describe, expect, it } from 'vitest'

import { findCardExchangeCycle, type CardExchangeRuleEdge } from '@/lib/card-exchange/graph'

// 公式交換所のカード個別ルールの循環検出(設計 tasks/plans/card-exchange-shop.md §3.5 / §8)。

const edge = (key: string, inputCardId: string, outputCardId: string) => ({
  key,
  inputCardId,
  outputCardId,
})

describe('findCardExchangeCycle', () => {
  it('ルールが無ければ循環は無い', () => {
    expect(findCardExchangeCycle([])).toBeNull()
  })

  it('自己ループは長さ1の循環', () => {
    expect(findCardExchangeCycle([edge('r1', 'A', 'A')])).toEqual(['r1'])
  })

  it('2-循環のルールを辿る順に返す', () => {
    expect(findCardExchangeCycle([edge('r1', 'A', 'B'), edge('r2', 'B', 'A')])).toEqual(['r1', 'r2'])
  })

  it('長い循環では、循環へ入るまでのルールを含めない', () => {
    expect(
      findCardExchangeCycle([
        edge('tail', 'X', 'A'),
        edge('ab', 'A', 'B'),
        edge('bc', 'B', 'C'),
        edge('cd', 'C', 'D'),
        edge('da', 'D', 'A'),
      ]),
    ).toEqual(['ab', 'bc', 'cd', 'da'])
  })

  it('分岐して合流するだけ(ダイヤモンド形)なら循環ではない', () => {
    expect(
      findCardExchangeCycle([
        edge('ab', 'A', 'B'),
        edge('ac', 'A', 'C'),
        edge('bd', 'B', 'D'),
        edge('cd', 'C', 'D'),
        edge('de', 'D', 'E'),
      ]),
    ).toBeNull()
  })

  it('同じ向きの辺が複数あっても循環ではない', () => {
    expect(findCardExchangeCycle([edge('r1', 'A', 'B'), edge('r2', 'A', 'B')])).toBeNull()
  })

  it('最初の連結成分に無くても見つける', () => {
    expect(
      findCardExchangeCycle([
        edge('ab', 'A', 'B'),
        edge('cd', 'C', 'D'),
        edge('dc', 'D', 'C'),
      ]),
    ).toEqual(['cd', 'dc'])
  })

  it('キーは呼び出し側の型のまま返す(idの無い新しい行を位置で指せる)', () => {
    expect(
      findCardExchangeCycle([
        { key: 0, inputCardId: 'A', outputCardId: 'B' },
        { key: 1, inputCardId: 'B', outputCardId: 'A' },
      ]),
    ).toEqual([0, 1])
  })
})

// ---------------------------------------------------------------------------
// 総当たり・ランダムグラフの突き合わせ
// ---------------------------------------------------------------------------
// 正解は推移閉包(Floyd–Warshall 法)で求める: どれかの頂点 v について「v から v へ
// 長さ1以上の経路がある」なら循環がある。

function hasCycleByTransitiveClosure(size: number, matrix: boolean[][]): boolean {
  const reach = matrix.map((row) => [...row])
  for (let via = 0; via < size; via++) {
    for (let from = 0; from < size; from++) {
      if (!reach[from][via]) continue
      for (let to = 0; to < size; to++) {
        if (reach[via][to]) reach[from][to] = true
      }
    }
  }
  return reach.some((row, vertex) => row[vertex])
}

/** 返ったキーの列が、実在する辺をつないだ単純な閉路になっていること。 */
function isSimpleCycle(edges: CardExchangeRuleEdge<number>[], keys: number[]): boolean {
  if (keys.length === 0) return false
  const steps = keys.map((key) => edges[key])
  const visited = new Set(steps.map((step) => step.inputCardId))
  return (
    visited.size === steps.length
    && steps.every(
      (step, index) => step.outputCardId === steps[(index + 1) % steps.length].inputCardId,
    )
  )
}

/** 食い違いがあれば内容を返す(1件ごとに expect を呼ぶと遅いので、まとめて検証する)。 */
function checkGraph(size: number, matrix: boolean[][]): { cyclic: boolean; problem: string | null } {
  const edges: CardExchangeRuleEdge<number>[] = []
  for (let from = 0; from < size; from++) {
    for (let to = 0; to < size; to++) {
      if (matrix[from][to]) {
        edges.push({ key: edges.length, inputCardId: `v${from}`, outputCardId: `v${to}` })
      }
    }
  }
  const expected = hasCycleByTransitiveClosure(size, matrix)
  const cycle = findCardExchangeCycle(edges)
  const ok = expected ? cycle !== null && isSimpleCycle(edges, cycle) : cycle === null
  return {
    cyclic: expected,
    problem: ok ? null : JSON.stringify({ size, matrix, expected, cycle }),
  }
}

/** 再現できる乱数(mulberry32)。失敗したときに同じグラフをもう一度作れるようにする。 */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

describe('findCardExchangeCycle と推移閉包の突き合わせ', () => {
  it('頂点4つまでの全辺集合(自己ループを含む)で判定が一致する', () => {
    let checked = 0
    let problem: string | null = null
    for (let size = 1; size <= 4 && !problem; size++) {
      // 辺の候補は size × size 本。各ビットが1本の有無を表す。
      for (let mask = 0; mask < 2 ** (size * size) && !problem; mask++) {
        const matrix = Array.from({ length: size }, (_, from) =>
          Array.from({ length: size }, (_, to) => (mask & (1 << (from * size + to))) !== 0),
        )
        problem = checkGraph(size, matrix).problem
        checked++
      }
    }
    expect(problem).toBeNull()
    expect(checked).toBe(2 + 16 + 512 + 65536)
  })

  it('頂点5〜8のランダムなグラフで判定が一致する', () => {
    // 8頂点の全辺集合は 2^64 通りで列挙できないので、種を固定して抽出する。
    const random = seededRandom(20261210)
    const seen = { cyclic: 0, acyclic: 0 }
    let problem: string | null = null
    for (let size = 5; size <= 8 && !problem; size++) {
      for (let trial = 0; trial < 1000 && !problem; trial++) {
        // 辺の密度を変えて、循環のあるグラフと無いグラフの両方を作る。
        const density = random() * 0.35
        const matrix = Array.from({ length: size }, () =>
          Array.from({ length: size }, () => random() < density),
        )
        const result = checkGraph(size, matrix)
        problem = result.problem
        seen[result.cyclic ? 'cyclic' : 'acyclic']++
      }
    }
    expect(problem).toBeNull()
    expect(seen.cyclic).toBeGreaterThan(100)
    expect(seen.acyclic).toBeGreaterThan(100)
  })
})
