import { customCssSamples, type customCssSampleKeys } from "@/lib/features-guide";

/**
 * 機能ガイドの「OBSのカスタムCSS」のサンプルを、適用前後の見た目で見せるための設定と変換。
 *
 * 適用するのは、ガイドに載せているのと同じ customCssSamples の文字列（表示しているコードと見た目が
 * ずれない）。サンプルの selector はオーバーレイが付けている data 属性
 * （data-overlay-card / data-overlay-card-fallback）なので、ミニチュアのカードに同じ属性を付けるだけで、
 * 実際のオーバーレイと同じように当たる。
 *
 * ガイド自身の表示を壊さないよう、CSS はプレビュー専用のクラスの内側にだけ当てる
 * （CSS ネスティング: `.scope { <サンプル> }`）。srcDoc の iframe と dangerouslySetInnerHTML は
 * XSS シンクとして lint で禁止されているため使わない（React は <style> の文字列をエスケープせず
 * そのまま出す）。流し込むのは定数だけで、利用者の入力は入らない。
 */

export type CustomCssSampleKey = (typeof customCssSampleKeys)[number];

interface PreviewConfig {
  /** card: 通常のカード / fallback: 画像を読み込めなかったときの代替表示を持つカード */
  variant: "card" | "fallback";
  /** plain: 単色の舞台 / checker: 市松模様（透明な部分が見える） */
  stage: "plain" | "checker";
  /** true のとき、適用前から枠の背景を不透明にしておく（「他のCSSで不透明になった」状況の再現） */
  opaqueBefore?: boolean;
}

export const customCssPreviewConfig: Record<CustomCssSampleKey, PreviewConfig> = {
  border: { variant: "card", stage: "plain" },
  filter: { variant: "card", stage: "plain" },
  fallback: { variant: "fallback", stage: "plain" },
  // 「ほかのCSSで背景が不透明になったときに、透明へ戻す」ので、適用前は不透明にして、
  // 市松模様の上で透明になる様子を見せる。
  transparent: { variant: "card", stage: "checker", opaqueBefore: true },
};

/** 舞台の背景（プレビュー枠の外側）。市松模様は透明な部分が見えるようにするため。 */
export const PREVIEW_STAGE_BACKGROUND = {
  plain: "#0f172a",
  checker: "conic-gradient(#374151 25%, #1f2937 0 50%, #374151 0 75%, #1f2937 0) 0 0 / 16px 16px",
} as const;

/** 「他のCSSで不透明になった」状況の枠の背景（opaqueBefore のとき、適用前後とも最初から付ける）。 */
export const PREVIEW_OPAQUE_BACKGROUND = "#4b5563";

/**
 * サンプルをプレビュー枠（`scopeClass` のクラスを持つ要素）の内側だけに当てる CSS へ変換する。
 *
 * - 文書全体を指す `html, body { … }` は、プレビュー枠そのもの（ネスティングの `&`）へ読み替える。
 *   サンプルでこの形をとるのは「背景を透明に戻す」だけで、枠の背景を透明にする意味になる。
 * - それ以外の selector（`[data-overlay-card="true"]` など）は、そのまま枠の内側のカードに当たる。
 */
export function scopeSampleCss(sample: CustomCssSampleKey, scopeClass: string): string {
  if (!/^[a-z][a-z0-9-]*$/.test(scopeClass)) throw new Error(`invalid scope class: ${scopeClass}`);
  const css = customCssSamples[sample];
  // 流し込むのは定数のみ。`</style` が混ざる変更を早期に検知する。
  if (/<\/style/i.test(css)) throw new Error(`customCssSamples.${sample} must not contain </style`);
  const rewritten = css.replace(/(^|\n)html,\s*body\s*\{/g, "$1& {");
  return `.${scopeClass} {\n${rewritten}\n}`;
}
