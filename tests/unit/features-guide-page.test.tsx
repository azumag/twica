import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cloneElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";

/**
 * /guide/features（一覧）と /guide/features/<section>（カテゴリ別）を、実際の ja/en の
 * メッセージカタログで描画する。
 *
 * getTranslations は messages/*.json を引く関数でモックし、キーの欠落・値のないプレースホルダー・
 * <b> タグつきの文言を t()（rich ではない呼び出し）で描画することを「例外」にする。next-intl 自体は
 * エラーをログに出してキーのパス（や生の "{name}"）を表示するだけなので、片方の言語で文言が
 * 欠けても本番まで気づけないため。プレースホルダーはページが渡すのと同じ値（上限は実定数）で埋める。
 * `{name, number}` は発行上限に使う ICU の数値書式。
 *
 * ページは async の Server Component を入れ子にする（共通の枠・バッジ）。React Testing Library は
 * async コンポーネントを描画できないため、expandServer で呼び出して通常の要素へ展開してから描画する。
 */
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  locale: { current: "ja" as "ja" | "en" },
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/components/PublicFooter", () => ({ default: () => <footer data-testid="public-footer" /> }));
// 展開ヘルパーが関数コンポーネントを直接呼ぶため、フックを使う実物の Link / client component は置き換える
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
// ダッシュボードと共通のサイドバー外枠（クライアント）。ドロワーの開閉は別のテストの範囲なので、
// ここでは目次（nav）と本文をそのまま並べるだけにする
vi.mock("@/components/DashboardShell", () => ({
  default: ({ nav, children }: { nav: ReactNode; children: ReactNode }) => (
    <div data-testid="dashboard-shell">
      <aside>{nav}</aside>
      <div>{children}</div>
    </div>
  ),
}));
vi.mock("@/components/FeaturesLegacyHashRedirect", () => ({
  default: ({ sectionKeys }: { sectionKeys: readonly string[] }) => (
    <span data-testid="legacy-redirect" data-keys={sectionKeys.join(",")} />
  ),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
}));
vi.mock("next-intl/server", async () => {
  const { readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const React = await import("react");
  const catalogs = {
    ja: JSON.parse(readFileSync(join(process.cwd(), "messages/ja.json"), "utf8")),
    en: JSON.parse(readFileSync(join(process.cwd(), "messages/en.json"), "utf8")),
  } as Record<string, Record<string, unknown>>;
  return {
    getTranslations: async (namespace: string) => {
      const lookup = (key: string) => {
        let value: unknown = catalogs[mocks.locale.current];
        for (const part of `${namespace}.${key}`.split(".")) {
          value = (value as Record<string, unknown> | undefined)?.[part];
        }
        if (typeof value !== "string") {
          throw new Error(`MISSING_MESSAGE(${mocks.locale.current}): ${namespace}.${key}`);
        }
        return value;
      };
      const fill = (key: string, text: string, values?: Record<string, unknown>) =>
        text.replace(/\{(\w+)(, number)?\}/g, (_placeholder, name: string, numberStyle?: string) => {
          if (!values || !(name in values)) {
            throw new Error(`MISSING_VALUE(${mocks.locale.current}): ${namespace}.${key} needs {${name}}`);
          }
          const raw = values[name];
          return numberStyle ? Number(raw).toLocaleString("en-US") : String(raw);
        });
      const t = (key: string, values?: Record<string, unknown>) => {
        const text = lookup(key);
        // タグつきの文言を t() で描画すると、next-intl は FORMATTING_ERROR にする
        if (/<\/?\w+>/.test(text)) throw new Error(`RICH_TEXT_WITH_PLAIN_T(${mocks.locale.current}): ${namespace}.${key}`);
        return fill(key, text, values);
      };
      t.rich = (key: string, values?: Record<string, unknown>) => {
        const text = fill(key, lookup(key), values);
        const parts: ReactNode[] = [];
        let last = 0;
        for (const match of text.matchAll(/<(\w+)>([\s\S]*?)<\/\1>/g)) {
          const handler = values?.[match[1]];
          if (typeof handler !== "function") {
            throw new Error(`MISSING_TAG(${mocks.locale.current}): ${namespace}.${key} needs <${match[1]}>`);
          }
          parts.push(text.slice(last, match.index));
          parts.push(React.createElement(React.Fragment, { key: parts.length }, handler(match[2])));
          last = match.index + match[0].length;
        }
        parts.push(text.slice(last));
        return React.createElement(React.Fragment, null, ...parts);
      };
      return t;
    },
  };
});

import FeaturesGuidePage, { metadata } from "@/app/guide/features/page";
import FeatureSectionPage, {
  dynamicParams,
  generateMetadata,
  generateStaticParams,
} from "@/app/guide/features/[section]/page";
import {
  MAX_CARD_EXCHANGE_ITEMS,
  MAX_CARD_EXCHANGE_OUTPUTS,
  MAX_CARD_EXCHANGE_QUANTITY,
  MAX_CARD_EXCHANGE_RULES,
} from "@/lib/card-exchange/constants";
import { MAX_ISSUANCE_COUNT_CAP } from "@/lib/card-issuance";
import { ALBUM_GRID_SIZE_MAX, ALBUM_GRID_SIZE_MIN } from "@/lib/collection-album";
import { MAX_CARD_PACK_NAMES, MAX_CUSTOM_RARITIES } from "@/lib/constants";
import { customCssSampleKeys, featurePlans, featureSections } from "@/lib/features-guide";
import { PLAN_MAX_IMAGE_WIDTH, PLAN_STORAGE_BONUS } from "@/lib/plan-constants";
import { MAX_GUARANTEED_COUNT } from "@/lib/validation/gacha-guarantee";

type Messages = {
  featuresPage: {
    title: string;
    lead: string;
    overviewLink: string;
    usagesLink: string;
    tocAria: string;
    pagerAria: string;
    guideLink: string;
    labels: Record<string, string>;
    plan: Record<string, string>;
    cssPreview: Record<string, string>;
    sections: Record<
      string,
      { title: string; summary: string; link?: string; items: Record<string, { title: string; description: string }> }
    >;
  };
  guidePage: { home: string };
  header: { dashboard: string };
};

function readMessages(locale: "ja" | "en"): Messages {
  return JSON.parse(readFileSync(join(process.cwd(), `messages/${locale}.json`), "utf8"));
}

/** async の Server Component を呼び出して、通常の要素のツリーへ展開する。 */
async function expandServer(node: ReactNode): Promise<ReactNode> {
  if (node === null || node === undefined || typeof node === "boolean") return node;
  if (typeof node === "string" || typeof node === "number") return node;
  if (Array.isArray(node)) return Promise.all(node.map(expandServer));
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === "function") {
    const result = await (element.type as (props: unknown) => unknown)(element.props);
    const expanded = await expandServer(result as ReactNode);
    return isValidElement(expanded) && element.key !== null ? cloneElement(expanded, { key: element.key }) : expanded;
  }
  const { children } = element.props;
  if (children === undefined) return element;
  const expandedChildren = Array.isArray(children)
    ? await Promise.all(children.map(expandServer))
    : [await expandServer(children)];
  return cloneElement(element, undefined, ...expandedChildren);
}

async function renderIndex() {
  return render((await expandServer(await FeaturesGuidePage())) as ReactElement);
}

async function renderSection(section: string) {
  const page = await FeatureSectionPage({ params: Promise.resolve({ section }) });
  return render((await expandServer(page)) as ReactElement);
}

const sectionKeys = featureSections.map(({ key }) => key);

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

  it("renders the overview for anonymous visitors: title, legend, a card per category and the footer", async () => {
    const page = readMessages(locale).featuresPage;
    const { container } = await renderIndex();

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(page.title);
    // 各カテゴリのカードは、カテゴリごとの URL へのリンクを持つ
    for (const section of sectionKeys) {
      const link = container.querySelector(`main ol a[href="/guide/features/${section}"]`);
      expect(link, `${locale}: card link ${section}`).toHaveTextContent(page.sections[section].title);
      for (const item of featureSections.find(({ key }) => key === section)!.items) {
        expect(
          container.querySelector(`main ol a[href="/guide/features/${section}#${section}-${item}"]`),
          `${locale}: card item ${section}-${item}`,
        ).not.toBeNull();
      }
    }
    // 一覧ではカテゴリの項目の詳細を描かない（ページを分けている）
    expect(container.querySelectorAll("article")).toHaveLength(0);
    // 一覧ではカードパックの欄に1つだけ「支援機能」タグ（/plans へのリンク）を付け、凡例は置かない
    const overviewBadges = container.querySelectorAll("main ol [data-plan]");
    expect(overviewBadges).toHaveLength(1);
    expect(overviewBadges[0]).toHaveAttribute("data-plan", "support");
    expect(overviewBadges[0]).toHaveAttribute("href", "/plans");
    expect(overviewBadges[0]).toHaveTextContent(page.plan.support);
    expect(screen.getByTestId("legacy-redirect")).toHaveAttribute("data-keys", sectionKeys.join(","));
    expect(screen.getByTestId("public-footer")).toBeInTheDocument();
    // 未ログインでもホームへ戻れる（/guide と同じヘッダー）
    expect(screen.getByRole("link", { name: readMessages(locale).guidePage.home })).toHaveAttribute("href", "/");
    expect(screen.getByRole("link", { name: page.guideLink })).toHaveAttribute(
      "href",
      "/guide",
    );
  });

  it("lists every category in the sidebar, marks the current one and nests only its items", async () => {
    const page = readMessages(locale).featuresPage;

    // 一覧ページ: 概要が現在のページ
    const overview = await renderIndex();
    let nav = screen.getByRole("navigation", { name: page.tocAria });
    expect(within(nav).getByRole("link", { name: page.overviewLink })).toHaveAttribute("aria-current", "page");
    for (const section of sectionKeys) {
      const link = within(nav).getByRole("link", { name: page.sections[section].title });
      expect(link).toHaveAttribute("href", `/guide/features/${section}`);
      expect(link).not.toHaveAttribute("aria-current");
    }
    // 現在のカテゴリが無いので、項目のアンカーは出ない
    expect(nav.querySelectorAll('a[href^="#"]')).toHaveLength(0);
    // カテゴリ一覧の外に活用例への導線がある（このページ群が現在地になることはない）
    const usagesOnOverview = within(nav).getByRole("link", { name: page.usagesLink });
    expect(usagesOnOverview).toHaveAttribute("href", "/usages");
    expect(usagesOnOverview).not.toHaveAttribute("aria-current");
    overview.unmount();

    for (const section of sectionKeys) {
      const view = await renderSection(section);
      nav = screen.getByRole("navigation", { name: page.tocAria });
      expect(within(nav).getByRole("link", { name: page.overviewLink })).not.toHaveAttribute("aria-current");
      for (const other of sectionKeys) {
        const link = within(nav).getByRole("link", { name: page.sections[other].title });
        if (other === section) expect(link).toHaveAttribute("aria-current", "page");
        else expect(link).not.toHaveAttribute("aria-current");
      }
      // 項目のアンカーは現在のカテゴリの分だけ（全カテゴリの全項目を並べない）
      const items = featureSections.find(({ key }) => key === section)!.items;
      expect([...nav.querySelectorAll('a[href^="#"]')].map((a) => a.getAttribute("href"))).toEqual(
        items.map((item) => `#${section}-${item}`),
      );
      const usages = within(nav).getByRole("link", { name: page.usagesLink });
      expect(usages).toHaveAttribute("href", "/usages");
      expect(usages).not.toHaveAttribute("aria-current");
      view.unmount();
    }
  });

  it("renders one page per category with stable anchor ids and a reference-style item body", async () => {
    const page = readMessages(locale).featuresPage;

    for (const section of sectionKeys) {
      const { container, unmount } = await renderSection(section);
      expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(page.sections[section].title);
      expect(container.querySelector(`section#${section}`), `${locale}: section ${section}`).not.toBeNull();

      const items = featureSections.find(({ key }) => key === section)!.items;
      const articles = [...container.querySelectorAll("article")];
      expect(articles.map((article) => article.id)).toEqual(items.map((item) => `${section}-${item}`));
      for (const article of articles) {
        // 見出し → 概要の説明文（ラベルなし）→ 設定場所 / 仕様・注意点（ラベルつき）の順
        const [heading, description] = [article.querySelector("h2")!, article.querySelector(":scope > p")!];
        expect(heading.textContent?.trim().length ?? 0).toBeGreaterThan(0);
        expect(description.textContent?.trim().length ?? 0).toBeGreaterThan(0);
        expect(heading.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect([...article.querySelectorAll("dt")].map((dt) => dt.textContent)).toEqual([
          page.labels.where,
          page.labels.notes,
        ]);
        for (const dd of article.querySelectorAll("dd")) {
          expect(dd.textContent?.trim().length ?? 0).toBeGreaterThan(0);
        }
        // 「できること」のラベルは付けない
        expect(article.textContent).not.toContain(locale === "ja" ? "できること" : "What it does");
        // 解決されなかったプレースホルダーやタグが画面に出ていない
        expect(article.textContent).not.toMatch(/\{\w+|<\/?b>/);
      }
      unmount();
    }
  });

  it("shows support-benefit badges on the marked items only, with a legend on pages that have them", async () => {
    const page = readMessages(locale).featuresPage;

    for (const section of sectionKeys) {
      const { container, unmount } = await renderSection(section);
      // バッジは、対象の項目の見出しの横に、その種類の文言で出て /plans へリンクする
      for (const article of container.querySelectorAll("article")) {
        const key = `${section}.${article.id.slice(section.length + 1)}`;
        const badge = article.querySelector("[data-plan]");
        if (key in featurePlans) {
          const plan = featurePlans[key as keyof typeof featurePlans];
          expect(badge, `${locale}: badge ${key}`).toHaveAttribute("data-plan", plan);
          expect(badge, `${locale}: badge href ${key}`).toHaveAttribute("href", "/plans");
          expect(badge).toHaveTextContent(page.plan[plan]);
        } else {
          expect(badge, `${locale}: no badge ${key}`).toBeNull();
        }
      }
      unmount();
    }
  });

  it("makes the important parts bold with <strong> instead of printing the tags", async () => {
    const { container } = await renderSection("stream");
    const chat = container.querySelector("#stream-chat")!;
    const bold = [...chat.querySelectorAll("strong")].map((node) => node.textContent);
    expect(bold.length).toBeGreaterThan(0);
    // 利用者が最初に気づくべき前提: チャット通知にはTwitchの追加権限の再認証が必要
    expect(bold.join("|")).toContain(
      locale === "ja" ? "Twitchアカウントの追加権限の再認証が必要です" : "re-authorize additional permissions on your Twitch account",
    );
    expect(container.textContent).not.toMatch(/<\/?b>/);
  });

  it("prints no raw placeholder and fills the limits from the code constants", async () => {
    const text = new Map<string, string>();
    for (const section of sectionKeys) {
      const { container, unmount } = await renderSection(section);
      expect(container.textContent ?? "").not.toMatch(/\{\w+/);
      for (const article of container.querySelectorAll("article")) text.set(article.id, article.textContent ?? "");
      unmount();
    }

    expect(text.get("cards-customRarity")).toContain(String(MAX_CUSTOM_RARITIES));
    expect(text.get("cards-issuanceLimit")).toContain(MAX_ISSUANCE_COUNT_CAP.toLocaleString("en-US"));
    expect(text.get("packs-overview")).toContain(String(MAX_CARD_PACK_NAMES));
    expect(text.get("gacha-multi")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(text.get("gacha-guarantee")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(text.get("gacha-raid")).toContain(String(MAX_GUARANTEED_COUNT));
    expect(text.get("collection-album")).toContain(String(ALBUM_GRID_SIZE_MIN));
    expect(text.get("collection-album")).toContain(String(ALBUM_GRID_SIZE_MAX));
    expect(text.get("plans-storage")).toContain(String(PLAN_STORAGE_BONUS.support / 1024 / 1024));
    expect(text.get("plans-image")).toContain(String(PLAN_MAX_IMAGE_WIDTH.patron));
  });

  it("shows each custom CSS sample before and after, with the preview CSS scoped to the preview", async () => {
    const page = readMessages(locale).featuresPage;
    const { container } = await renderSection("stream");

    const withSamples = [...container.querySelectorAll("article")].filter((article) => article.querySelector("pre"));
    expect(withSamples.map((article) => article.id)).toEqual(["stream-customCss"]);
    const article = withSamples[0];
    const code = [...article.querySelectorAll("pre code")].map((node) => node.textContent ?? "");
    expect(code).toHaveLength(customCssSampleKeys.length);
    // 安定した data 属性を selector に使う（Tailwind の class 名ではない）
    expect(code.join("\n")).toContain('[data-overlay-card="true"]');
    expect(code.join("\n")).toContain('[data-overlay-card-fallback="true"]');

    // サンプルごとに適用前・適用後の2枚が並び、見出しは文言カタログから
    const previews = [...article.querySelectorAll("figure")];
    expect(previews).toHaveLength(customCssSampleKeys.length);
    previews.forEach((figure, index) => {
      const sample = customCssSampleKeys[index];
      const states = [...figure.querySelectorAll("[data-css-preview]")];
      expect(states.map((state) => state.getAttribute("data-css-preview"))).toEqual(["before", "after"]);
      expect(states.map((state) => state.querySelector("figcaption")?.textContent)).toEqual([
        page.cssPreview.before,
        page.cssPreview.after,
      ]);
      // どちらにもミニチュアのカードがあり、適用後だけにサンプルの CSS が当たる（枠の内側に限る）
      for (const state of states) expect(state.querySelector('[data-overlay-card="true"]')).not.toBeNull();
      expect(states[0].querySelector("style")).toBeNull();
      const css = states[1].querySelector("style")?.textContent ?? "";
      expect(css, `${locale}: ${sample}`).toContain(`.css-preview-${sample}-after {`);
      expect(css).not.toMatch(/^html|^body|\nhtml,|\nbody \{/);
      // 画像は読み込まない・装飾なので支援技術に出さない
      expect(figure.querySelector("img")).toBeNull();
      expect(figure.querySelectorAll('[aria-hidden="true"]')).toHaveLength(2);
      expect(figure).toHaveTextContent(page.cssPreview.note);
    });
    // 代替表示のサンプルは、代替表示を持つカードに当てる
    expect(previews[customCssSampleKeys.indexOf("fallback")].querySelector('[data-overlay-card-fallback="true"]')).not.toBeNull();
    expect(previews[customCssSampleKeys.indexOf("border")].querySelector('[data-overlay-card-fallback="true"]')).toBeNull();
  });

  it("links the trade section to the illustrated guide and the plans section to /plans", async () => {
    const page = readMessages(locale).featuresPage;

    const trade = await renderSection("trade");
    expect(trade.container.querySelector(`section#trade a[href="/guide/trade"]`)).toHaveTextContent(
      page.sections.trade.link!,
    );
    trade.unmount();
    const plans = await renderSection("plans");
    expect(plans.container.querySelector(`section#plans a[href="/plans"]`)).toHaveTextContent(page.sections.plans.link!);
    plans.unmount();
    // リンクを持つのはこの2セクションだけ（トレードの詳細はこのページで重複して書かない）
    for (const section of sectionKeys.filter((key) => !["trade", "plans"].includes(key))) {
      const view = await renderSection(section);
      expect(view.container.querySelectorAll("section > p a"), `${locale}: ${section}`).toHaveLength(0);
      view.unmount();
    }
  });

  it("links to the previous and next category at the end of each page", async () => {
    const page = readMessages(locale).featuresPage;

    for (const [index, section] of sectionKeys.entries()) {
      const { container, unmount } = await renderSection(section);
      const pager = screen.getByRole("navigation", { name: page.pagerAria });
      const prev = pager.querySelector('a[rel="prev"]');
      const next = pager.querySelector('a[rel="next"]');
      if (index === 0) expect(prev).toBeNull();
      else expect(prev).toHaveAttribute("href", `/guide/features/${sectionKeys[index - 1]}`);
      if (index === sectionKeys.length - 1) expect(next).toBeNull();
      else expect(next).toHaveAttribute("href", `/guide/features/${sectionKeys[index + 1]}`);
      expect(container.querySelector("main")).not.toBeNull();
      unmount();
    }
  });

  it("builds metadata from the category title and 404s for an unknown category", async () => {
    const page = readMessages(locale).featuresPage;
    for (const section of sectionKeys) {
      const meta = await generateMetadata({ params: Promise.resolve({ section }) });
      expect(meta.title).toBe(`${page.sections[section].title} - TwiCa`);
    }
    expect(await generateMetadata({ params: Promise.resolve({ section: "nope" }) })).toEqual({});
    await expect(FeatureSectionPage({ params: Promise.resolve({ section: "nope" }) })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});

describe("/guide/features routing and header", () => {
  it("has a static URL for every category and no others", () => {
    expect(generateStaticParams()).toEqual(sectionKeys.map((section) => ({ section })));
    // 一覧にないカテゴリは動的に生成せず 404 にする
    expect(dynamicParams).toBe(false);
  });

  it("shows the dashboard button for logged-in users instead of the home link", async () => {
    mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
    await renderIndex();
    expect(screen.getByRole("link", { name: readMessages("ja").header.dashboard })).toHaveAttribute(
      "href",
      "/dashboard",
    );
    expect(screen.queryByRole("link", { name: readMessages("ja").guidePage.home })).toBeNull();
  });

  it("shows the same header on a category page", async () => {
    mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
    await renderSection("cards");
    expect(screen.getByRole("link", { name: readMessages("ja").header.dashboard })).toHaveAttribute(
      "href",
      "/dashboard",
    );
  });

  it("exports static English metadata like the other public help pages", () => {
    expect(metadata.title).toBe("TwiCa Features - TwiCa");
    expect(metadata.description).toBeTruthy();
  });
});

describe("/guide/features exchange section (CARD_EXCHANGE_UI_VISIBLE)", () => {
  // featureSections はモジュールの読み込み時に決まるので、定数を差し替えてから読み込み直す。
  // 実際の定数の値（公開前は false）に依存せず、両方の状態を検査する。
  async function loadWithExchangeVisible(visible: boolean) {
    vi.resetModules();
    vi.doMock("@/lib/constants", async (importOriginal) => ({
      ...(await importOriginal<typeof import("@/lib/constants")>()),
      CARD_EXCHANGE_UI_VISIBLE: visible,
    }));
    const { featureSections: sections } = await import("@/lib/features-guide");
    return {
      keys: sections.map(({ key }) => key),
      indexPage: await import("@/app/guide/features/page"),
      sectionPage: await import("@/app/guide/features/[section]/page"),
    };
  }

  afterEach(() => {
    vi.doUnmock("@/lib/constants");
    vi.resetModules();
  });

  it.each(["ja", "en"] as const)("renders the section between collection and trade when visible (%s)", async (locale) => {
    mocks.locale.current = locale;
    const page = readMessages(locale).featuresPage;
    const { keys, indexPage, sectionPage } = await loadWithExchangeVisible(true);

    expect(keys.slice(keys.indexOf("collection"), keys.indexOf("trade") + 1)).toEqual([
      "collection",
      "exchange",
      "trade",
    ]);
    expect(sectionPage.generateStaticParams()).toContainEqual({ section: "exchange" });

    const overview = render((await expandServer(await indexPage.default())) as ReactElement);
    expect(overview.container.querySelector('main ol a[href="/guide/features/exchange"]')).toHaveTextContent(
      page.sections.exchange.title,
    );
    overview.unmount();

    const element = await sectionPage.default({ params: Promise.resolve({ section: "exchange" }) });
    const { container } = render((await expandServer(element)) as ReactElement);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(page.sections.exchange.title);
    expect([...container.querySelectorAll("article")].map((article) => article.id)).toEqual([
      "exchange-overview",
      "exchange-settings",
      "exchange-restrictions",
    ]);
    expect(container.textContent).not.toMatch(/\{\w+|<\/?b>/);
    const settings = container.querySelector("#exchange-settings")?.textContent ?? "";
    for (const limit of [
      MAX_CARD_EXCHANGE_RULES,
      MAX_CARD_EXCHANGE_QUANTITY,
      MAX_CARD_EXCHANGE_ITEMS,
      MAX_CARD_EXCHANGE_OUTPUTS,
    ]) {
      expect(settings).toContain(String(limit));
    }
    expect(container.querySelector('a[rel="prev"]')).toHaveAttribute("href", "/guide/features/collection");
    expect(container.querySelector('a[rel="next"]')).toHaveAttribute("href", "/guide/features/trade");
  });

  it("leaves the section out of the overview, the static paths and its URL when not visible", async () => {
    const { keys, indexPage, sectionPage } = await loadWithExchangeVisible(false);

    expect(keys).not.toContain("exchange");
    expect(sectionPage.generateStaticParams()).not.toContainEqual({ section: "exchange" });
    const { container } = render((await expandServer(await indexPage.default())) as ReactElement);
    expect(container.querySelector('a[href^="/guide/features/exchange"]')).toBeNull();
    const params = Promise.resolve({ section: "exchange" });
    expect(await sectionPage.generateMetadata({ params })).toEqual({});
    await expect(sectionPage.default({ params })).rejects.toThrow("NEXT_NOT_FOUND");
  });
});
