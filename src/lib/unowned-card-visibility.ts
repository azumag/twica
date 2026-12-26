/**
 * 未所持カードの項目別公開設定（Issue #2070 フォローアップ / PR2）。
 *
 * 背景:
 * - streamers.show_unowned_cards は「未所持カードをコレクションに表示するか」の
 *   マスタースイッチ。false なら未所持カード自体を出さない。
 * - 旧 streamers.show_unowned_card_details は「未所持カードの名前・画像・説明を
 *   まとめて公開するか」の単一フラグだった。#2113 のアプリ先行スライスで
 *   参照・ミラー書込みをすべて撤去した。列そのものは後続リリースの DROP
 *   migration（app-first ヘッダー付き）で消える。整合 migration（#2112）で
 *   新旧列の食い違い行は解消済みのため、旧列の値に意味はない。
 * - show_unowned_card_name / show_unowned_card_image /
 *   show_unowned_card_description の3列が項目ごとの公開を決める唯一の正本。
 *
 * このモジュールは DB に依存しない純関数だけを置く。コレクション画面（RSC）と
 * クライアントコンポーネントの両方から同じ規則を参照でき、規則の二重実装による
 * 公開・非公開の食い違いを防ぐのが目的。
 *
 * 最重要の原則:
 * 「非公開項目の実値（名前・画像URL・説明）を RSC ペイロード / API レスポンスへ
 *   載せない」。判定結果（boolean）だけをクライアントへ渡し、実値のマスクは
 *   サーバー側（RSC）で行う。クライアント側のマスクは表示上の保険であり、
 *   ペイロード防御の代わりにはならない。
 */

import type { AnyColumn } from "drizzle-orm";
import { sql, type SQL } from "drizzle-orm/sql";

import type { UnownedDisplay } from "@/lib/unowned-display";

/**
 * resolveUnownedCardVisibility の入力。
 *
 * streamers 行そのものではなく「必要な列だけ」を受け取る。呼び出し側は
 * `Streamer` 型の行をそのまま渡せる（構造的部分型）。
 *
 * 新3列を optional / null 許容にしているのは、デプロイ窓（migration 未適用の間に
 * アプリだけが先にデプロイされた状態）では STREAMERS_SAFE_COLUMNS へ縮退した
 * 再試行側の行に新3列が存在せず、実行時に undefined になるため。型を必須の
 * boolean にすると「取れなかったこと」を表現できず、誤って false 扱いで
 * 個別判定に流れてしまう。
 */
export interface UnownedCardVisibilityRow {
  /** 未所持カードを表示するかのマスタースイッチ。 */
  show_unowned_cards: boolean | null | undefined;
  /** 未所持カードの名前を公開するか（新列）。 */
  show_unowned_card_name?: boolean | null;
  /** 未所持カードの画像を公開するか（新列）。 */
  show_unowned_card_image?: boolean | null;
  /** 未所持カードの説明を公開するか（新列）。 */
  show_unowned_card_description?: boolean | null;
}

/** 項目別の公開可否。true の項目だけ実値を表示・送信してよい。 */
export interface UnownedCardItemVisibility {
  name: boolean;
  image: boolean;
  description: boolean;
}

/**
 * 全項目非公開の既定値。React コンポーネントの props 既定値として使う。
 * 呼び出し側が公開設定を渡し忘れた場合は「何も出さない」に倒す（fail-closed）。
 */
export const HIDDEN_UNOWNED_CARD_ITEM_VISIBILITY: Readonly<UnownedCardItemVisibility> =
  Object.freeze({ name: false, image: false, description: false });

function hiddenVisibility(): UnownedCardItemVisibility {
  // 呼び出し側が返り値を書き換えても共有定数へ影響しないよう、毎回新しい
  // オブジェクトを返す（純関数としての契約を保つ）。
  return { name: false, image: false, description: false };
}

/**
 * streamers 行の公開設定から、未所持カードの項目別公開可否を解決する。
 *
 * 規則（この順で評価する。順序自体が意味を持つ）:
 *
 * a. show_unowned_cards が true でなければ全項目 false。
 *    マスタースイッチは「未所持カードをそもそも見せるか」を決める最上位の設定で、
 *    項目別フラグより常に優先する。false の配信者のカードは、項目別フラグが
 *    過去の設定や手動更新で true のまま残っていても一切公開してはならない。
 *
 * b. 新3列の値をそのまま採用する。
 *    undefined / null や非 boolean が混入した場合は `=== true` で false に倒す
 *    （fail-closed）。#2113 までは旧 show_unowned_card_details からの導出と
 *    旧アプリの OFF 取りこぼしガードがあったが、整合 migration（#2112）で
 *    データ上の食い違いは解消済みで、ミラー書込みの停止により旧列は今後
 *    更新されないため撤去した。
 */
export function resolveUnownedCardVisibility(
  row: UnownedCardVisibilityRow,
): UnownedCardItemVisibility {
  // 規則 a: マスタースイッチが明示的に true のときだけ先へ進む。
  if (row.show_unowned_cards !== true) {
    return hiddenVisibility();
  }

  // 規則 b: 新3列をそのまま採用する。undefined / null は `=== true` で
  // false に倒れるため、部分的な欠落でも fail-closed になる。
  return {
    name: row.show_unowned_card_name === true,
    image: row.show_unowned_card_image === true,
    description: row.show_unowned_card_description === true,
  };
}

/**
 * 3項目すべてが公開されているか。
 *
 * 完了報酬（PackCompletionRewards）のように「未所持カードの詳細をまとめて見せる」
 * 既存 UI の条件として使う。項目別公開が導入されても、部分公開のカードを
 * 報酬一覧へ出すと「説明だけ非公開のはずが報酬カードとして実値が載る」といった
 * 抜けが生まれるため、既存挙動を保つ保守的な条件（全項目公開）に限定する。
 */
export function allUnownedCardItemsVisible(
  visibility: UnownedCardItemVisibility,
): boolean {
  return visibility.name && visibility.image && visibility.description;
}

// -----------------------------------------------------------------------------
// SQL 版の解決規則（トレード API 用）
//
// なぜ SQL に同じ規則を持つのか:
// - トレードの一覧・作成・応諾は「閲覧者が見てよい行/名前/画像か」を SQL の
//   WHERE / JOIN 条件で先に絞る（ページングや hasMore の件数から隠しカードの
//   存在が漏れないようにするため）。RSC のように行を取得してから TS で判定する
//   方式だと、行数や LIMIT の結果自体が side channel になる。
// - そのため resolveUnownedCardVisibility() と同じ規則を SQL でも表現する必要が
//   ある。2箇所に規則が分かれるため、**この2つは常に同値でなければならない**。
//   変更するときは tests/unit/unowned-card-visibility-sql.test.ts の
//   TS/SQL 同値テストと、tests/integration/trade-visibility-pg.test.ts の
//   実 PostgreSQL テストを必ず更新すること。
//
// 規則との対応:
//   a. show_unowned_cards = TRUE を外側の条件にする（マスタースイッチ）。
//   b. 対象項目の列が TRUE のときだけ公開。#2113 で旧列からの導出
//      （withoutItemColumns 経路）と OFF 取りこぼしガードは撤去した。
//
// NULL の扱い: 新3列は migration で NOT NULL DEFAULT false。万一 NULL が
// 混入しても `= TRUE` は NULL（≠TRUE）になるため fail-closed（非公開）になる。
// resolve の `=== true` と同じ方向へ倒れる。
// -----------------------------------------------------------------------------

/** 未所持カードの公開対象項目。 */
export type UnownedCardVisibilityItem = "name" | "image" | "description";

/**
 * unownedCardItemVisibleSql() が参照する streamers の列。
 *
 * テーブルそのものではなく列だけを受け取るのは、呼び出し側が相関サブクエリの
 * 別名（visible_streamer / image_streamer など）を渡せるようにするため。
 * drizzle の `${column}` は WHERE 句では `"別名"."列"` に展開されるので、
 * 外側の streamers 行を安全に参照できる。
 */
export interface UnownedCardVisibilityColumns {
  show_unowned_cards: AnyColumn;
  show_unowned_card_name: AnyColumn;
  show_unowned_card_image: AnyColumn;
  show_unowned_card_description: AnyColumn;
}

/**
 * resolveUnownedCardVisibility() の item 判定を SQL の boolean 式にする。
 *
 * 返り値は「その streamer の未所持カードについて、item を公開してよいか」だけを
 * 表す。所持している場合の判定（所持 ≥ 1 なら常に公開）は呼び出し側が
 * OR で足す。これは resolve が「未所持カードの公開設定」だけを扱い、所持の
 * 可否を知らないのと同じ責務分担である。
 *
 * @param streamer 相関サブクエリ内の streamers 別名の列一式。
 * @param item 判定する項目。
 */
export function unownedCardItemVisibleSql(
  streamer: UnownedCardVisibilityColumns,
  item: UnownedCardVisibilityItem,
): SQL {
  const itemColumn =
    item === "name"
      ? streamer.show_unowned_card_name
      : item === "image"
        ? streamer.show_unowned_card_image
        : streamer.show_unowned_card_description;

  // 規則 a（マスタースイッチ）→ b（項目列）の順。
  return sql<boolean>`(
    ${streamer.show_unowned_cards} = TRUE
    AND ${itemColumn} = TRUE
  )`;
}

/** コレクション公開設定の boolean 列を、同じ見え方の段階に直す。 */
export function displayFromVisibility(row: UnownedCardVisibilityRow): UnownedDisplay {
  if (row.show_unowned_cards !== true) return "hidden";
  const { name, image } = resolveUnownedCardVisibility(row);
  if (name) return image ? "image" : "text";
  return image ? "image_only" : "number";
}

export interface TradeUnownedDisplayColumns extends UnownedCardVisibilityColumns {
  trade_unowned_display: AnyColumn;
}

/**
 * トレードで未所持カードの行・名前・画像を見せてよいか（所持の判定は呼び出し側が OR で足す）。
 *
 * trade_unowned_display が NULL の間は COALESCE でコレクション公開設定に従う。
 * 行の規則は DB 関数 trade_request_card_visible() にもあるので、変えるときは両方直す。
 */
export function tradeUnownedVisibleSql(
  streamer: TradeUnownedDisplayColumns,
  what: "row" | "name" | "image",
): SQL {
  const display = streamer.trade_unowned_display;
  if (what === "row") {
    return sql<boolean>`COALESCE(${display} <> 'hidden', ${streamer.show_unowned_cards} = TRUE)`;
  }
  const revealed = what === "name" ? sql`'text', 'image'` : sql`'image_only', 'image'`;
  return sql<boolean>`COALESCE(${display} IN (${revealed}), ${unownedCardItemVisibleSql(streamer, what)})`;
}
