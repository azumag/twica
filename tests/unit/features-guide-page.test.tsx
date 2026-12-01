import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

/**
 * /guide/features renders from the real ja/en message catalogs.
 *
 * getTranslations is mocked with a resolver over the actual messages/*.json that THROWS on a
 * missing key or a placeholder without a value. next-intl itself would only log the error and
 * print the key path (or the raw "{name}"), so a message missing from one locale would otherwise
 * reach production without failing any test. Placeholders are filled the way the page passes
 * them: the numbers come from the code constants, not from text typed into the messages.
 * `{name, number}` is the ICU number style used for the large issue limit.
 */
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  locale: { current: "ja" as "ja" | "en" },
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/components/PublicFooter", () => ({ default: () => <footer data-testid="public-footer" /> }));
vi.mock("next-intl/server", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const catalogs = {
    ja: JSON.parse(readFileSync(join(process.cwd(), "messages/ja.json"), "utf8")),
    en: JSON.parse(readFileSync(join(process.cwd(), "messages/en.json"), "utf8")),
  } as Record<string, Record<string, unknown>>;
  return {
    getTranslations: async (namespace: string) => (key: string, values?: Record<string, string | number>) => {
      let value: unknown = catalogs[mocks.locale.current];
      for (const part of `${namespace}.${key}`.split(".")) {
        value = (value as Record<string, unknown> | undefined)?.[part];
      }
      if (typeof value !== "string") {
        throw new Error(`MISSING_MESSAGE(${mocks.locale.current}): ${namespace}.${key}`);
      }
      return value.replace(/\{(\w+)(, number)?\}/g, (_placeholder, name: string, numberStyle?: string) => {
        if (!values || !(name in values)) {
          throw new Error(`MISSING_VALUE(${mocks.locale.current}): ${namespace}.${key} needs {${name}}`);
        }
        const raw = values[name];
        return numberStyle ? Number(raw).toLocaleString("en-US") : String(raw);
      });
    },
  };
});

import FeaturesGuidePage, { metadata } from "@/app/guide/features/page";
import { MAX_ISSUANCE_COUNT_CAP } from "@/lib/card-issuance";
import { ALBUM_GRID_SIZE_MAX, ALBUM_GRID_SIZE_MIN } from "@/lib/collection-album";
import { MAX_CARD_PACK_NAMES, MAX_CUSTOM_RARITIES } from "@/lib/constants";
import { PLAN_MAX_IMAGE_WIDTH, PLAN_STORAGE_BONUS } from "@/lib/plan-constants";
import { MAX_GUARANTEED_COUNT } from "@/lib/validation/gacha-guarantee";

function readMessages(locale: "ja" | "en") {
  return JSON.parse(readFileSync(join(process.cwd(), `messages/${locale}.json`), "utf8"));
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.locale.current = "ja";
  mocks.getSession.mockResolvedValue(null);
});

describe.each(["ja", "en"] as const)("/guide/features (%s)", (locale) => {
  beforeEach(() => {
    mocks.locale.current = locale;
  });

  it("renders for anonymous visitors with the title, a table of contents and the footer", async () => {
    const page = readMessages(locale).featuresPage;
    render(await FeaturesGuidePage());

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(page.title);
    const toc = screen.getByRole("navigation", { name: page.tocAria });
    // 目次には全セクションが並び、各セクションの項目へのリンクもある
    for (const [section, entry] of Object.entries(page.sections) as [string, { title: string; items: Record<string, { title: string }> }][]) {
      expect(within(toc).getByRole("link", { name: entry.title })).toHaveAttribute("href", `#${section}`);
      for (const item of Object.keys(entry.items)) {
        const link = toc.querySelector(`a[href="#${section}-${item}"]`);
        expect(link, `${locale}: toc link ${section}-${item}`).not.toBeNull();
      }
    }
    expect(screen.getByTestId("public-footer")).toBeInTheDocument();
    // 未ログインでもホームへ戻れる（/guide と同じヘッダー）
    expect(screen.getByRole("link", { name: readMessages(locale).guidePage.home })).toHaveAttribute("href", "/");
    expect(screen.getByRole("link", { name: page.guideLink })).toHaveAttribute("href", "/guide");
  });

  it("gives every section and item a stable anchor id and all three fields", async () => {
    const page = readMessages(locale).featuresPage;
    const { container } = render(await FeaturesGuidePage());

    // セクションは messages の並び順どおり（並びの正本は page.tsx の配列で、同期テストが一致を保証する）
    expect([...container.querySelectorAll("main > section")].map((section) => section.id)).toEqual(
      Object.keys(page.sections),
    );
    for (const [section, entry] of Object.entries(page.sections) as [string, { items: Record<string, unknown> }][]) {
      const sectionElement = container.querySelector(`section#${section}`);
      expect(sectionElement, `${locale}: section ${section}`).not.toBeNull();
      expect([...sectionElement!.querySelectorAll("article")].map((article) => article.id)).toEqual(
        Object.keys(entry.items).map((item) => `${section}-${item}`),
      );
      for (const article of sectionElement!.querySelectorAll("article")) {
        // できること / 設定場所 / 仕様・注意点 の3項目が、すべて本文つきで並ぶ
        expect([...article.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual([
          page.labels.can,
          page.labels.where,
          page.labels.notes,
        ]);
        for (const dd of article.querySelectorAll("dd")) {
          expect(dd.textContent?.trim().length ?? 0).toBeGreaterThan(0);
        }
      }
    }
  });

  it("prints no raw placeholder and fills the limits from the code constants", async () => {
    const { container } = render(await FeaturesGuidePage());
    const text = container.textContent ?? "";

    // 解決されなかったプレースホルダー（{name}）が画面に出ていない
    expect(text).not.toMatch(/\{\w+/);

    const section = (id: string) => container.querySelector(`#${id}`)?.textContent ?? "";
    expect(section("cards-customRarity")).toContain(String(MAX_CUSTOM_RARITIES));
    expect(section("cards-issuanceLimit")).toContain(MAX_ISSUANCE_COUNT_CAP.toLocaleString("en-US"));
    expect(section("packs-overview")).toContain(String(MAX_CARD_PACK_NAMES));
    expect(section("gacha-multi")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(section("gacha-guarantee")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(section("gacha-raid")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(section("collection-album")).toContain(String(ALBUM_GRID_SIZE_MIN));
    expect(section("collection-album")).toContain(String(ALBUM_GRID_SIZE_MAX));
    expect(section("plans-storage")).toContain(String(PLAN_STORAGE_BONUS.support / 1024 / 1024));
    expect(section("plans-image")).toContain(String(PLAN_MAX_IMAGE_WIDTH.patron));
  });

  it("shows the copy-paste CSS samples only under the OBS custom CSS item", async () => {
    const { container } = render(await FeaturesGuidePage());

    const withSamples = [...container.querySelectorAll("article")].filter((article) => article.querySelector("pre"));
    expect(withSamples.map((article) => article.id)).toEqual(["stream-customCss"]);
    const code = [...withSamples[0].querySelectorAll("pre code")].map((node) => node.textContent ?? "");
    expect(code).toHaveLength(Object.keys(readMessages(locale).featuresPage.sections.stream.items.customCss.samples).length);
    // 安定した data 属性を selector に使う（Tailwind の class 名ではない）
    expect(code.join("\n")).toContain('[data-overlay-card="true"]');
    expect(code.join("\n")).toContain('[data-overlay-card-fallback="true"]');
  });

  it("links the trade section to the illustrated guide and the plans section to /plans", async () => {
    const page = readMessages(locale).featuresPage;
    const { container } = render(await FeaturesGuidePage());

    const tradeLink = container.querySelector("section#trade")!.querySelector(`a[href="/guide/trade"]`);
    expect(tradeLink).toHaveTextContent(page.sections.trade.link);
    const plansLink = container.querySelector("section#plans")!.querySelector(`a[href="/plans"]`);
    expect(plansLink).toHaveTextContent(page.sections.plans.link);
    // リンクを持つのはこの2セクションだけ（トレードの詳細はこのページで重複して書かない）
    expect(container.querySelectorAll("main section > p a")).toHaveLength(2);
  });
});

describe("/guide/features header", () => {
  it("shows the dashboard button for logged-in users instead of the home link", async () => {
    mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
    render(await FeaturesGuidePage());
    expect(screen.getByRole("link", { name: readMessages("ja").header.dashboard })).toHaveAttribute(
      "href",
      "/dashboard",
    );
    expect(screen.queryByRole("link", { name: readMessages("ja").guidePage.home })).toBeNull();
  });

  it("exports static English metadata like the other public help pages", () => {
    expect(metadata.title).toBe("What You Can Do with TwiCa - TwiCa");
    expect(metadata.description).toBeTruthy();
  });
});
