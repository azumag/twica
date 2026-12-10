// 公式交換所のカード個別ルールの循環検出(純関数)。
// 設計の正本: tasks/plans/card-exchange-shop.md §3.5 / §5.1。
//
// なぜ循環を禁じるか: 交換グラフ(カード = 頂点、「u を消して v を作る交換」= 辺 u → v)に
// 循環があると、1周の倍率の積が 1 を超えるレートで無限にカードを増やせる。
// レアリティ別ルールの辺は実行時の除外((I1))で循環に乗れないようにしてあるので、
// 保存時に調べるのは「カード個別ルールの辺だけからなるグラフ」((I2))でよい。
//
// DB の遅延トリガー card_exchange_rules_assert_graph も同じ不変条件を強制する。ここでの
// 判定は、利用者に「どの行が循環しているか」を示すための API 層の事前検証。

/** カード個別ルール1本 = グラフの辺 inputCardId → outputCardId。 */
export type CardExchangeRuleEdge<Key> = {
  /**
   * 呼び出し側がルールを特定するためのキー。保存済みのルールは id でよいが、これから
   * INSERT する行にはまだ id が無いので、呼び出し側が body 内の位置などから作れるように
   * 型を固定しない。
   */
  key: Key;
  inputCardId: string;
  outputCardId: string;
};

/**
 * 循環があれば、その循環をなすルールのキーを辿る順に返す。無ければ null。
 *
 * - 返る列は閉路になる: 各ルールの outputCardId は次のルールの inputCardId で、
 *   最後のルールの outputCardId は最初のルールの inputCardId。
 * - 循環が複数あっても1つだけ返す(直して再保存すれば、次の循環が見つかる)。
 * - 自己ループ(A → A)は長さ 1 の循環。
 * - 無効(enabled=false)のルールも呼び出し側は渡すこと。有効・無効の切り替えで
 *   循環を作れないように、無効のルールも辺として数える(設計書 §3.5.2)。
 * - カード id は呼び出し側が小文字へ正規化済みであること(表記違いは別の頂点になる)。
 *
 * 結果は入力の順だけで決まる(同じ入力なら同じ列を返す)。
 *
 * 深さ優先探索で「探索中の経路」に戻る辺(後退辺)を探す、有向グラフの閉路検出の定石。
 * 辺は最大 100 本(ルール総数の上限)なので、再帰の深さは問題にならない。
 */
export function findCardExchangeCycle<Key>(
  edges: readonly CardExchangeRuleEdge<Key>[],
): Key[] | null {
  const outgoing = new Map<string, CardExchangeRuleEdge<Key>[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.inputCardId);
    if (list) list.push(edge);
    else outgoing.set(edge.inputCardId, [edge]);
  }

  // 'visiting' = いまの探索経路上にある。'done' = その先をすべて調べて循環が無かった。
  // done を覚えておくことで、合流(ダイヤモンド形)を循環と取り違えず、再探索もしない。
  const state = new Map<string, "visiting" | "done">();
  // 探索経路の辺。path[i] は経路上の i 番目の頂点から出る辺。
  const path: CardExchangeRuleEdge<Key>[] = [];

  const visit = (cardId: string): Key[] | null => {
    state.set(cardId, "visiting");
    for (const edge of outgoing.get(cardId) ?? []) {
      const nextState = state.get(edge.outputCardId);
      if (nextState === "done") continue;
      path.push(edge);
      if (nextState === "visiting") {
        // 後退辺。経路のうち、戻り先の頂点から出る辺より後ろが循環そのもの
        // (それより前は、循環へ入るまでの道のりなので含めない)。
        const start = path.findIndex((step) => step.inputCardId === edge.outputCardId);
        return path.slice(start).map((step) => step.key);
      }
      const cycle = visit(edge.outputCardId);
      if (cycle) return cycle;
      path.pop();
    }
    state.set(cardId, "done");
    return null;
  };

  for (const cardId of outgoing.keys()) {
    if (state.has(cardId)) continue;
    const cycle = visit(cardId);
    if (cycle) return cycle;
  }
  return null;
}
