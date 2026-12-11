import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const source = readFileSync(
  join(process.cwd(), "src/app/releases/page.tsx"),
  "utf8",
);

describe("releases page", () => {
  it("places the December release ahead of the previous August release", () => {
    const december = source.indexOf("2026年12月アップデート");
    const august = source.indexOf("2026年8月アップデート");

    expect(december).toBeGreaterThanOrEqual(0);
    expect(august).toBeGreaterThan(december);
    expect(source).toContain("2026-12-11");
  });

  it("documents the main user-facing changes since August", () => {
    // 8月以降に利用者が使えるようになった機能と、詳しい説明への公開ページの導線を固定する。
    // ログインが必要な /trade ではなく、誰でも読めるガイドへリンクする。
    expect(source).toContain("カードトレードとオークション");
    expect(source).toContain('href="/guide/trade"');
    expect(source).toContain('href="/guide/features/exchange"');
    expect(source).toContain('href="/guide/features"');
    expect(source).toContain("レアリティ確定枠");
    expect(source).toContain("パックコンプリート報酬");
    // コンプ報酬の設定には支援プランの判定がなく、特典がなくてもデフォルトパックには
    // 設定できる。見出しで支援機能と言い切らず、使える範囲を本文で伝える。
    expect(source).not.toContain("パックコンプリート報酬（支援機能）");
    expect(source).toContain("支援特典がなくても、デフォルトパックのみには報酬を設定できます。");
    expect(source).toContain("アルバム表示とマイコレクションの整理");
  });

  it("places the August release ahead of the previous July release", () => {
    const august = source.indexOf("2026年8月アップデート");
    const july = source.indexOf("2026年7月アップデート");

    expect(august).toBeGreaterThanOrEqual(0);
    expect(july).toBeGreaterThan(august);
    expect(source).toContain("2026-08-12");
  });

  it("documents the main user-facing changes since the previous release", () => {
    // コミット名の羅列ではなく、利用者が確認・操作できる成果と恒久ページへの
    // 導線を固定する。内部CIだけの変更はリリースノート契約に含めない。
    expect(source).toContain('href="/live"');
    expect(source).toContain("ランキングは直近7日間と全期間を切り替えられます");
    expect(source).toContain("HEIC・HEIF画像");
    expect(source).toContain('href="/usages"');
    expect(source).toContain("配信者機能の利用対象を拡大");
    expect(source).toContain('href="/guide"');
    expect(source).toContain("メンテナンス中の引き換え保全");
    expect(source).toContain("Twitch連携の復旧案内");
    expect(source).toContain("セキュリティと長時間運用");
  });
});
