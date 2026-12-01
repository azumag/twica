import { describe, expect, it } from "vitest";
import { customCssSampleKeys, customCssSamples } from "@/lib/features-guide";
import { customCssPreviewConfig, scopeSampleCss } from "@/lib/features-guide-css-preview";

/**
 * カスタム CSS サンプルのプレビューは、ガイドに載せているのと同じ CSS を、プレビュー枠の内側だけに
 * 当てる。ガイド自身の表示（html / body）を触らないこと、サンプルの中身を落とさないことを固定する。
 */
describe("scopeSampleCss", () => {
  it("has a preview setting for every sample", () => {
    expect(Object.keys(customCssPreviewConfig).sort()).toEqual([...customCssSampleKeys].sort());
  });

  it.each(customCssSampleKeys)("scopes the %s sample to the preview and keeps its declarations", (sample) => {
    const scoped = scopeSampleCss(sample, "css-preview-test");
    expect(scoped.startsWith(".css-preview-test {")).toBe(true);
    expect(scoped.endsWith("}")).toBe(true);
    // 文書全体を指す selector は残さない（ガイド自身の表示を変えてしまうため）
    expect(scoped).not.toMatch(/(^|\n)\s*(html|body)\b/);
    // 宣言（プロパティと値）は、載せているサンプルから1つも落とさない
    const declarations = [...customCssSamples[sample].matchAll(/^\s+([\w-]+: [^;]+;)$/gm)].map((match) => match[1]);
    expect(declarations.length).toBeGreaterThan(0);
    for (const declaration of declarations) expect(scoped).toContain(declaration);
  });

  it("rewrites the document-wide rule to the preview root itself", () => {
    expect(scopeSampleCss("transparent", "css-preview-test")).toContain("& {");
    // 透明に戻すサンプルだけが文書全体を指す。ほかは selector をそのまま枠の内側に当てる
    expect(scopeSampleCss("border", "css-preview-test")).toContain('[data-overlay-card="true"]');
    expect(scopeSampleCss("border", "css-preview-test")).not.toContain("& {");
  });

  it("rejects a scope class that is not a plain class name", () => {
    expect(() => scopeSampleCss("border", "a b")).toThrow();
    expect(() => scopeSampleCss("border", "a{}")).toThrow();
  });
});
