import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function readSource(path: string) {
  return readFileSync(join(process.cwd(), path), "utf8");
}

const jaMessages = JSON.parse(readSource("messages/ja.json"));
const enMessages = JSON.parse(readSource("messages/en.json"));

/**
 * ページ側の配列リテラル（`const <name> = [...]`）に列挙されたメッセージキーを抜き出す。
 * 型注釈付き（`const x: readonly string[] = [...]`）でも拾えるようにしている。
 */
function listedKeys(source: string, arrayName: string): string[] {
  const match = source.match(new RegExp(`const ${arrayName}\\b[^=]*=\\s*\\[([^\\]]*)\\]`));
  if (!match) throw new Error(`${arrayName} not found`);
  return quotedStrings(match[1]);
}

/** `stepSubsteps` の 1エントリ（`"streamer.step2": [...]`）に列挙された substep キー。 */
function listedSubstepKeys(source: string, stepPath: string): string[] {
  const escaped = stepPath.replace(/\./g, "\\.");
  const match = source.match(new RegExp(`"${escaped}":\\s*\\[([^\\]]*)\\]`));
  if (!match) throw new Error(`stepSubsteps entry not found: ${stepPath}`);
  return quotedStrings(match[1]);
}

/**
 * ページ側の配列（`const <name> = [ { <prop>: "x", ... }, ... ] as const`）から、各要素の
 * `<prop>` の値を並び順どおりに抜き出す。図解ページは「キー + アイコン」のオブジェクト配列で
 * 表示順と文言キーを持つ。
 */
function listedProps(source: string, arrayName: string, prop: string): string[] {
  const match = source.match(new RegExp(`const ${arrayName}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\]\\s*as const`));
  if (!match) throw new Error(`${arrayName} not found`);
  return [...match[1].matchAll(new RegExp(`\\b${prop}: "([^"]+)"`, "g"))].map((m) => m[1]);
}

function quotedStrings(body: string): string[] {
  return [...body.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}

describe("FAQ page", () => {
  it("adds a localized public FAQ route", () => {
    const source = readSource("src/app/faq/page.tsx");

    expect(source).toContain('getTranslations("faqPage")');
    expect(source).toContain('href="/about"');
    expect(jaMessages.faqPage.title).toBe("よくある質問");
    expect(enMessages.faqPage.title).toBe("FAQ");
  });

  it("links the about page support button to FANBOX only", () => {
    const source = readSource("src/app/about/page.tsx");

    expect(source).toContain('href="https://azumag.fanbox.cc/"');
    expect(source).not.toContain("ofuse.me");
    expect(jaMessages.aboutPage.support.button).toBe("FANBOXで支援する");
    expect(enMessages.aboutPage.support.button).toBe("Support on FANBOX");
  });

  it("adds a localized usage ideas route (#852)", () => {
    const source = readSource("src/app/usages/page.tsx");

    expect(source).toContain('getTranslations("usagesPage")');
    expect(jaMessages.usagesPage.title).toBe("TwiCaの活用例");
    expect(enMessages.usagesPage.title).toBe("TwiCa Use Cases");
  });

  it("tells streamers to get permission before making a card of someone else", () => {
    // 知り合い配信者のカードは他人の名前と画像を使う。許可を取る注意書きが文言の改稿で
    // 落ちないように固定する。
    expect(jaMessages.usagesPage.acquaintanceStreamers.description).toContain("許可");
    expect(enMessages.usagesPage.acquaintanceStreamers.description).toContain("permission");
  });

  it("renders the shared public footer on every public page", () => {
    const pages = [
      "src/app/page.tsx",
      "src/app/guide/page.tsx",
      "src/app/usages/page.tsx",
      "src/app/guide/trade/page.tsx",
      // 機能ガイド（一覧と各カテゴリ）のフッターは、共通の枠が描く（下の features guide page で、
      // 両ページがこの枠を使うことを検査する）
      "src/components/FeaturesGuideFrame.tsx",
      "src/app/about/page.tsx",
      "src/app/privacy/page.tsx",
      "src/app/tos/page.tsx",
      "src/app/releases/page.tsx",
      "src/app/plans/page.tsx",
      "src/app/faq/page.tsx",
      "src/app/live/page.tsx",
    ];

    for (const page of pages) {
      const source = readSource(page);

      expect(source).toContain('import PublicFooter from "@/components/PublicFooter"');
      expect(source).toContain("<PublicFooter />");
      expect(source).not.toContain('getTranslations("footer")');
    }
  });

  it("keeps the public footer link set in one place", () => {
    const source = readSource("src/components/PublicFooter.tsx");

    expect(source).toContain("PUBLIC_FOOTER_LINKS");
    expect(source).toContain('href: "/guide"');
    expect(source).toContain('href: "/guide/features"');
    expect(source).toContain('href: "/usages"');
    expect(source).toContain('href: "/faq"');
    expect(source).toContain('href: "/tos"');
    expect(source).toContain('href: "/about"');
    expect(source).toContain('href: "/privacy"');
    expect(source).toContain('href: "/releases"');
  });
});

describe("top page live-directory navigation", () => {
  it("places the live-directory link in content navigation instead of top bars", () => {
    const home = readSource("src/app/page.tsx");
    const dashboardNav = readSource("src/components/DashboardNav.tsx");

    expect(readSource("src/components/Header.tsx")).not.toContain('href="/live"');
    expect(readSource("src/components/TopPageHeader.tsx")).not.toContain('href="/live"');
    expect(home).toContain('href="/live"');
    expect(home.indexOf('t("hero.streamerGuide")')).toBeLessThan(
      home.indexOf('t("hero.liveDirectory")'),
    );
    expect(home).toContain("border-gray-600 bg-gray-800");
    expect(dashboardNav).toContain('href: "/live"');
  });

  it("describes the live-directory CTA as a TwiCa channel directory in both locales", () => {
    // /live には配信中一覧だけでなく全アクティブチャネルのランキングもあるため、
    // CTAを「配信中だけを見る」という旧来の意味へ戻さず、ロケール間でも対象を揃える。
    expect(jaMessages.topPage.hero.liveDirectory).toBe("利用中のチャネルを見る");
    expect(enMessages.topPage.hero.liveDirectory).toBe("Browse TwiCa channels");
  });
});

/**
 * 非Affiliateでも配信者機能を有効化できることの案内は、告知（お知らせ）だけでなく
 * /guide と /faq に恒久的に載せる。告知は既読で消えるため、恒久ページ側の記述が
 * 「アフィリエイト必須」へ巻き戻ると案内が完全に失われる。
 *
 * アサートは必ず「ロケールごとに別のマーカー」で行う。ja/en 共通の選択的正規表現
 * （/User Settings|ユーザー設定/ 等）にすると、両ロケールの文面が入れ替わっていても
 * 通ってしまい、巻き戻り検知として空虚になる。
 */
describe("streamer enablement documentation", () => {
  const locales = [
    { name: "ja", messages: jaMessages },
    { name: "en", messages: enMessages },
  ] as const;

  it("does not present Affiliate/Partner as a hard requirement in the guide", () => {
    // 旧文言「※ Twitchアフィリエイトまたはパートナーのステータスが必要です。」からの
    // 巻き戻りを、ロケール別の断定フレーズで検出する
    expect(jaMessages.guidePage.streamer.requirement).toContain("アフィリエイト／パートナーでなくてもチャネルポイントを利用できます");
    expect(enMessages.guidePage.streamer.requirement).toContain("Affiliate or Partner status is not required");
  });

  it("documents the explicit opt-in steps with the labels the UI actually renders", () => {
    const guideSource = readSource("src/app/guide/page.tsx");

    // サブ手順は <p> 内の "1. 2. 3." テキストではなく実際の <ol> で描画する
    expect(guideSource).toContain("stepSubsteps");
    expect(guideSource).toContain('"streamer.step2":');
    expect(guideSource).toContain("<ol");

    const substepKeys = listedSubstepKeys(guideSource, "streamer.step2");
    expect(substepKeys).toEqual(["substep1", "substep2", "substep3"]);

    for (const { name, messages } of locales) {
      const step2 = messages.guidePage.streamer.step2;
      const access = messages.channelPointsAccess;

      for (const key of substepKeys) {
        expect(step2[key], `${name}.step2.${key}`).toBeTruthy();
      }

      // 手順に登場する操作ラベルは channelPointsAccess / header の実値と文字列一致させる。
      // 状態メッセージは文末の句点だけ落として引用しているため正規化して比較する。
      const stripTrailingPunctuation = (text: string) => text.replace(/[。.]$/, "");
      const quoted = [step2.description, ...substepKeys.map((key) => step2[key])].join("\n");

      for (const label of [
        access.title,
        access.reauth.button,
        access.available.enableButton,
        messages.header.userSettings,
        stripTrailingPunctuation(access.available.message),
      ]) {
        expect(quoted, `${name}: ${label}`).toContain(label);
      }
    }
  });

  it("answers the non-Affiliate enablement question in the FAQ", () => {
    for (const { name, messages } of locales) {
      expect(messages.faqPage.streamer.enableStreamer.question, name).toBeTruthy();
      expect(messages.faqPage.streamer.enableStreamer.answer, name).toContain(
        messages.channelPointsAccess.available.enableButton
      );
      // 「利用できません」と表示された場合の対処（再判定）もトラブルシュートに載せる
      expect(messages.faqPage.trouble.channelPointsUnavailable.answer, name).toContain(
        messages.channelPointsAccess.unavailable.recheckButton
      );
      expect(messages.faqPage.trouble.capabilityLost.answer, name).toBeTruthy();
    }

    // 有効化済みユーザーがcapabilityを失った状態（capabilityLostWarning）では、同じ画面に
    // 再判定/再連携のボタンが無い（ChannelPointsAccessSection の enabled 分岐は警告文と
    // 配信設定リンクのみを描画する）。復旧経路はFAQ側でしか案内されないので、行き先の
    // 記述が消えないよう各ロケールでその画面を指す語を固定する（faqPage.setup.answer 等の
    // 既存FAQと同じ呼び方に合わせる）。
    expect(jaMessages.faqPage.trouble.capabilityLost.answer).toContain("配信設定");
    expect(enMessages.faqPage.trouble.capabilityLost.answer).toContain("Stream Settings");

    const faqSource = readSource("src/app/faq/page.tsx");
    expect(faqSource).toContain('"enableStreamer"');
    expect(faqSource).toContain('"channelPointsUnavailable"');
    expect(faqSource).toContain('"capabilityLost"');
  });

  it("actually renders the streamer sections on the guide and FAQ pages", () => {
    // キー配列が存在するだけでは案内は表示されない。配列を描画へ渡している箇所が
    // 消えると、見出しだけの空セクションになっても他のアサートは全て通ってしまう。
    const guideSource = readSource("src/app/guide/page.tsx");
    expect(guideSource).toContain('<StepList scope="viewer" steps={viewerSteps} t={t} />');
    expect(guideSource).toContain('<StepList scope="streamer" steps={streamerSteps} t={t} />');
    expect(guideSource).toContain('{t("streamer.requirement")}');
    expect(guideSource).toContain("{tips.map(");

    const faqSource = readSource("src/app/faq/page.tsx");
    for (const arrayName of ["viewerQuestions", "streamerQuestions", "troubleQuestions"]) {
      expect(faqSource).toContain(`keys={${arrayName}}`);
    }
  });

  it("keeps the guide/FAQ key lists in sync with the message catalogs", () => {
    const guideSource = readSource("src/app/guide/page.tsx");
    const faqSource = readSource("src/app/faq/page.tsx");

    const stepKeys = (section: Record<string, unknown>) =>
      Object.keys(section).filter((key) => /^step\d+$/.test(key));

    // ガイドの手順はカード番号が配列順（index + 1）から導出されるため、順序も一致させる
    expect(listedKeys(guideSource, "viewerSteps")).toEqual(stepKeys(jaMessages.guidePage.viewer));
    expect(listedKeys(guideSource, "streamerSteps")).toEqual(stepKeys(jaMessages.guidePage.streamer));
    expect(listedKeys(guideSource, "tips")).toEqual(
      Object.keys(jaMessages.guidePage.tips).filter((key) => /^tip\d+$/.test(key))
    );

    // FAQ の表示順はプロダクト判断でメッセージのキー順に縛られないため、集合だけ比較する
    for (const [arrayName, scope] of [
      ["viewerQuestions", "viewer"],
      ["streamerQuestions", "streamer"],
      ["troubleQuestions", "trouble"],
    ] as const) {
      expect([...listedKeys(faqSource, arrayName)].sort()).toEqual(
        Object.keys(jaMessages.faqPage[scope])
          .filter((key) => key !== "title")
          .sort()
      );
    }

    // 列挙されたステップの子キーが両ロケールに揃っていること。集合が一致していても
    // title/description が欠けると、画面にキーパスがそのまま表示される
    for (const { name, messages } of locales) {
      for (const scope of ["viewer", "streamer"] as const) {
        for (const key of stepKeys(messages.guidePage[scope])) {
          expect(messages.guidePage[scope][key].title, `${name}.${scope}.${key}.title`).toBeTruthy();
          expect(
            messages.guidePage[scope][key].description,
            `${name}.${scope}.${key}.description`
          ).toBeTruthy();
        }
      }
    }

    // 活用例ページ（#852）: グリッドの表示順は配列順なので厳密比較する。
    // メタ情報キー（title/metaDescription/lead/getStarted）は配列対象外。
    const usageSource = readSource("src/app/usages/page.tsx");
    const usageKeys = Object.keys(jaMessages.usagesPage).filter(
      (key) => !["title", "metaDescription", "lead", "getStarted"].includes(key)
    );
    expect(listedKeys(usageSource, "usages")).toEqual(usageKeys);
    for (const { name, messages } of locales) {
      for (const key of usageKeys) {
        for (const child of ["title", "description", "example", "feature"] as const) {
          expect(messages.usagesPage[key][child], `${name}.usagesPage.${key}.${child}`).toBeTruthy();
        }
      }
    }
    expect(usageSource).toContain("{usages.map(");
  });

  it("points non-streamers on the dashboard at the enablement flow", () => {
    // ロケール別マーカーで、アフィリエイト必須の断定へ戻っていないことを見る
    expect(jaMessages.dashboard.overview.streamerInfoText).toContain(
      "ユーザー設定の「チャネルポイント / 配信者機能」から配信者機能を有効化できます"
    );
    expect(enMessages.dashboard.overview.streamerInfoText).toContain(
      'enable streamer features from "Channel Points / Streamer Features" in User Settings'
    );
    expect(jaMessages.topPage.streamerInfo.description).toContain("アフィリエイト／パートナーでなくても");
    expect(enMessages.topPage.streamerInfo.description).toContain(
      "Affiliate or Partner status is not required"
    );

    for (const { name, messages } of locales) {
      expect(messages.dashboard.overview.streamerInfoAccountLink, name).toBeTruthy();
      expect(messages.dashboard.overview.streamerInfoGuideLink, name).toBeTruthy();
    }

    // !isStreamer の枠から、実際の操作場所（アンカー付き）と手順ページへ飛べること
    const dashboardSource = readSource("src/app/dashboard/page.tsx");
    expect(dashboardSource).toContain('href="/dashboard/account#channel-points"');
    expect(dashboardSource).toContain('href="/guide#streamer"');
    expect(dashboardSource).toContain('t("overview.streamerInfoAccountLink")');
    expect(dashboardSource).toContain('t("overview.streamerInfoGuideLink")');

    // アンカー先は fetch 解決前の loading / エラー分岐でも存在しないとスクロールできない
    const sectionSource = readSource("src/components/ChannelPointsAccessSection.tsx");
    expect(sectionSource).toContain('const SECTION_ANCHOR_ID = "channel-points"');
    expect(sectionSource.match(/id=\{SECTION_ANCHOR_ID\}/g)).toHaveLength(3);

    // ID だけではブラウザ標準のハッシュスクロールが効かないことを preview 実機で確認済み
    // （scrollY が 0 のまま）。自前スクロールを外すとリンクが機能しなくなるため固定する。
    expect(sectionSource).toContain("function useAnchorScroll(");
    expect(sectionSource).toContain("useAnchorScroll()");
    expect(sectionSource).toContain("scrollIntoView(");
    // loading の解決を待つと実機で約12秒スクロールされず、その間の手動スクロールを奪う。
    // マウント時に一度だけ実行する（依存配列は空）ことを固定する。
    expect(sectionSource).toMatch(/scrollIntoView\(\{ block: "start" \}\);\s*\}, \[\]\);/);
    expect(readSource("src/app/page.tsx")).toContain('t("streamerInfo.description")');
  });

  it("keeps ja/en key parity for the guide, FAQ and the surfaces they replace", () => {
    const collectKeys = (value: unknown, prefix = ""): string[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([key, child]) => [
            prefix + key,
            ...collectKeys(child, `${prefix}${key}.`),
          ])
        : [];

    for (const scope of [
      "guidePage",
      "faqPage",
      "usagesPage",
      "tradeGuidePage",
      "featuresPage",
      "channelPointsAccess",
    ] as const) {
      expect(collectKeys(jaMessages[scope]).sort(), scope).toEqual(collectKeys(enMessages[scope]).sort());
    }
    expect(collectKeys(jaMessages.topPage.streamerInfo).sort()).toEqual(
      collectKeys(enMessages.topPage.streamerInfo).sort()
    );
    expect(collectKeys(jaMessages.dashboard.overview).sort()).toEqual(
      collectKeys(enMessages.dashboard.overview).sort()
    );
  });
});

/**
 * カードトレードの使い方ガイド（/guide/trade）。
 * ページ側の配列とメッセージの1対1対応、画面上のボタン名との一致、実画面と図解の見た目の一致、
 * 導線（トレード画面側からだけリンクする）を固定する。数値・ルールの根拠は PR 本文の対応表を参照。
 * 描画結果（全文言が画面に出ること・図解の figcaption・数値が定数と一致すること）は
 * tests/unit/trade-guide-page.test.tsx と tests/unit/trade-guide-components.test.tsx が担う。
 */
describe("trade guide page", () => {
  const locales = [
    { name: "ja", messages: jaMessages },
    { name: "en", messages: enMessages },
  ] as const;
  const source = readSource("src/app/guide/trade/page.tsx");

  // ページ側の配列（const 名）→ メッセージ側のパスと、そのパス直下のメタキー（配列の対象外）。
  // 配列の `key:` の並びがメッセージのキー順と一致することを確かめる（番号・表示順は配列順）。
  const keyedArrays = [
    ["chooseCards", ["choose"], ["title"]],
    ["termKeys", ["start", "terms"], []],
    ["acceptSteps", ["accept", "steps"], ["title"]],
    ["offerSteps", ["offer", "steps"], ["title"]],
    [
      "offerRules",
      ["offer", "rules"],
      ["summary", "crossTitle", "inChannelCaption", "crossCaption", "streamerA", "streamerB", "sideA", "sideB", "condition"],
    ],
    ["sellerSteps", ["auction", "seller"], ["title", "note"]],
    ["bidderSteps", ["auction", "bidder"], ["title"]],
    ["auctionRules", ["auction", "rules"], ["summary", "statusTitle", "status"]],
    ["directOfferSteps", ["directOffer", "steps"], ["title"]],
    ["directOfferRules", ["directOffer", "rules"], ["summary"]],
    ["requestSteps", ["request", "steps"], ["title"]],
    ["requestRules", ["request", "rules"], ["summary"]],
    ["phaseChips", ["auction", "rules", "status"], []],
    ["faqItems", ["faq"], ["title", "reasonLabel", "actionLabel"]],
  ] as const;

  // 本文のセクション（h2）。視聴者向けが先、配信者向けが最後（ページの並びはページテストが固定する）。
  const sectionIds = ["choose", "start", "accept", "offer", "auction", "directOffer", "request", "faq", "streamer"] as const;

  function at(root: Record<string, unknown>, path: readonly string[]) {
    return path.reduce<Record<string, unknown>>((node, key) => node[key] as Record<string, unknown>, root);
  }

  it("adds a localized public route that renders without login", () => {
    expect(source).toContain('getTranslations("tradeGuidePage")');
    expect(source).toContain("getSession()");
    // 公開ページなので認証必須の分岐（redirect）を持たない
    expect(source).not.toContain("redirect(");
    // 図解中心のページだが Server Component のまま（<details> 以外の操作を持たない）
    expect(source).not.toContain('"use client"');
    expect(jaMessages.tradeGuidePage.title).toBe("カードトレードの使い方");
    expect(enMessages.tradeGuidePage.title).toBe("How to Use Card Trading");
  });

  it("keeps the page arrays in sync with the message catalogs (order included)", () => {
    for (const [arrayName, path, meta] of keyedArrays) {
      const catalogKeys = Object.keys(at(jaMessages.tradeGuidePage, path)).filter((key) => !(meta as readonly string[]).includes(key));
      // 番号は配列順（index + 1）から導出されるため、順序も一致させる
      expect(listedProps(source, arrayName, "key"), arrayName).toEqual(catalogKeys);
    }
    // 配列の要素は ja/en 両方に存在する
    for (const { name, messages } of locales) {
      for (const [arrayName, path] of keyedArrays) {
        const node = at(messages.tradeGuidePage, path);
        for (const key of listedProps(source, arrayName, "key")) {
          expect(node[key], `${name}.${path.join(".")}.${key}`).toBeTruthy();
        }
      }
    }
    // セクションの id は、メッセージのセクション（title を持つもの）に1対1で対応する
    for (const id of sectionIds) {
      expect(source, id).toContain(`id="${id}"`);
      expect(jaMessages.tradeGuidePage[id].title, id).toBeTruthy();
      expect(enMessages.tradeGuidePage[id].title, id).toBeTruthy();
    }
  });

  it("has one row per visibility question (<key>, <key>AllItems, <key>SomeItems, <key>NoUnowned) in both locales", () => {
    for (const { name, messages } of locales) {
      const visibility = messages.tradeGuidePage.streamer.visibility;
      for (const key of listedProps(source, "visibilityRows", "key")) {
        for (const suffix of ["", "AllItems", "SomeItems", "NoUnowned"]) {
          expect(visibility[`${key}${suffix}`], `${name}.${key}${suffix}`).toBeTruthy();
        }
      }
      // #2070 フォローアップ (C4b): 項目別公開とマスターOFFの2軸ではなく、
      // 「すべて公開 / 一部だけ公開 / 未所持カードを表示しない」の3列で説明する。
      for (const header of ["allItems", "someItems", "noUnowned"]) {
        expect(visibility[header], `${name}.${header}`).toBeTruthy();
      }
    }
  });

  it("keeps the ja/en tradeGuidePage structure identical and puts no fixed limit in the copy", () => {
    const collect = (value: unknown, prefix = ""): string[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([key, child]) => [prefix + key, ...collect(child, `${prefix}${key}.`)])
        : [];
    expect(collect(jaMessages.tradeGuidePage).sort()).toEqual(collect(enMessages.tradeGuidePage).sort());

    // 上限（欲しい枚数10・渡す枚数200）・選択期限（72）・最長期限（168）はメッセージに直書きしない。
    // コード定数からプレースホルダーで差し込む（定数を変えてもガイドが古くならない）。
    for (const { name, messages } of locales) {
      const copy = JSON.stringify(messages.tradeGuidePage);
      expect(copy, name).not.toMatch(/(?<![\d.])(10|72|168|200)(?![\d])/);
    }
  });

  it("passes the limits from the code constants, not from literals in the page", () => {
    for (const constant of [
      "TRADE_MAX_OPEN_OFFERS",
      "TRADE_MAX_WANTED_QUANTITY",
      "TRADE_MAX_OFFERED_QUANTITY",
      "TRADE_AUCTION_DURATIONS_HOURS",
      "TRADE_AUCTION_SELECTION_HOURS",
      "TRADE_MAX_ACTIVE_BIDS",
      "TRADE_MAX_BID_QUANTITY",
      // #2081: コレクション別一覧の先頭表示件数も同じくコード定数から差し込む
      "TRADE_COLLECTION_PREVIEW_SIZE",
      "EXAMPLE_COLLECTION_TOTAL",
      "TRADE_REQUEST_MAX_CHOICES",
      "TRADE_REQUEST_MAX_OPEN",
      "TRADE_REQUEST_MAX_CHOICE_QUANTITY",
      "TRADE_REQUEST_MAX_ACTIVE_PROPOSALS",
      "TRADE_REQUEST_MAX_PROPOSALS_PER_REQUEST",
    ]) {
      expect(source, constant).toContain(constant);
    }
    // 値そのものは、ここで実コードの定義と突き合わせる（定数が変わったらガイドの確認を促す）。
    const tradeSource = readSource("src/lib/trade.ts");
    const auctionSource = readSource("src/lib/trade-auction.ts");
    expect(tradeSource).toMatch(/export const TRADE_COLLECTION_PREVIEW_SIZE = 5;/);
    expect(tradeSource).toMatch(/export const TRADE_MAX_OPEN_OFFERS = 10;/);
    expect(tradeSource).toMatch(/export const TRADE_MAX_WANTED_QUANTITY = 10;/);
    expect(tradeSource).toMatch(/export const TRADE_MAX_OFFERED_QUANTITY = 200;/);
    expect(auctionSource).toMatch(/TRADE_AUCTION_DURATIONS_HOURS = \[24, 72, 168\] as const;/);
    expect(auctionSource).toMatch(/TRADE_AUCTION_SELECTION_HOURS = 72;/);
    expect(auctionSource).toMatch(/TRADE_MAX_ACTIVE_BIDS = 10;/);
    expect(auctionSource).toMatch(/TRADE_MAX_BID_QUANTITY = 10;/);
    // 期限のラベルは出品フォームと同じ messages（24時間 / 3日 / 7日）を時間数で引く
    expect(source).toContain('24: "createAuctionDuration24h"');
    expect(source).toContain('72: "createAuctionDuration3d"');
    expect(source).toContain('168: "createAuctionDuration7d"');
    expect(readSource("src/components/TradeCreateForm.tsx")).toContain('24: "createAuctionDuration24h"');
  });

  it("quotes the labels the trade UI actually renders (so the guide and screens use the same words)", () => {
    // ガイドが画面上のボタン名・見出しとズレると、読んだ人が画面で探せない。
    // 引用するラベルは messages の実値と文字列一致させる（ロケール別に取得するので、
    // ja/en の文面が入れ替わっても通らない）。
    for (const { name, messages } of locales) {
      const everything = JSON.stringify(messages.tradeGuidePage);
      const trade = messages.trade;
      // 長い案内文・件数つきの文言は、ガイドが引用する冒頭の部分だけを比較する
      const head = (text: string, pattern: RegExp) => text.split(pattern)[0];
      const labels: Record<string, string> = {
        // #2081 の入口: サイドバー項目とトレードハブの見出し・ボタン
        "navigation.trade": messages.navigation.trade,
        "trade.hubTitle": trade.hubTitle,
        "trade.hubCreateButton": trade.hubCreateButton,
        "trade.myTradesTitle": trade.myTradesTitle,
        "trade.collectionsTitle": trade.collectionsTitle,
        // コレクション別一覧の操作（展開・並び替え）のラベル
        "trade.collectionExpand": trade.collectionExpand,
        "trade.collectionSortLabel": trade.collectionSortLabel,
        "trade.collectionSortNewest": trade.collectionSortNewest,
        "trade.collectionSortEndingSoon": trade.collectionSortEndingSoon,
        // 統一された出品フローのステップ見出しと種別
        "trade.createFlowStepKindTitle": trade.createFlowStepKindTitle,
        "trade.createFlowStepGiveTitle": trade.createFlowStepGiveTitle,
        "trade.createFlowStepWantTitle": trade.createFlowStepWantTitle,
        "trade.createKindOffer": trade.createKindOffer,
        "trade.createKindAuction": trade.createKindAuction,
        "trade.createAuctionStep1Title": trade.createAuctionStep1Title,
        "trade.createAuctionStep2Title": trade.createAuctionStep2Title,
        // FAQ が引用するフローの状態メッセージ（冒頭の文だけ）
        "trade.createFlowNoCollections": head(trade.createFlowNoCollections, /[.。]/),
        "trade.createFlowWantCrossDisabled": trade.createFlowWantCrossDisabled,
        "trade.collectionTradeButton": trade.collectionTradeButton,
        "trade.tabInChannel": trade.tabInChannel,
        "trade.tabCrossChannel": trade.tabCrossChannel,
        "trade.tabAuction": trade.tabAuction,
        // オファー: タブ名、画面のボタン・印・設定名
        "trade.hubTabOffers": trade.hubTabOffers,
        "directOffers.hub.collectionsTitle": messages.directOffers.hub.collectionsTitle,
        "directOffers.sendButton": messages.directOffers.sendButton,
        "directOffers.acceptButton": messages.directOffers.acceptButton,
        "directOffers.declineButton": messages.directOffers.declineButton,
        "directOffers.recommendedBadge": messages.directOffers.recommendedBadge,
        "directOffers.nameSetting.label": messages.directOffers.nameSetting.label,
        "directOffers.settings.enabled": messages.directOffers.settings.enabled,
        "directOffers.settings.cardDisplay": messages.directOffers.settings.cardDisplay,
        "directOffers.settings.namesAllowed": messages.directOffers.settings.namesAllowed,
        // 候補つき出品: 作成フォームの切り替え、一覧の印、応じるボタン
        "trade.createCandidatesToggle": trade.createCandidatesToggle,
        "trade.candidatesBadge": trade.candidatesBadge,
        "trade.acceptCandidatesButton": trade.acceptCandidatesButton,
        // 募集: タブ名、提案する・採用するボタン
        "trade.hubTabRequests": trade.hubTabRequests,
        "trade.requestCreateButton": trade.requestCreateButton,
        "trade.requestDetailLink": trade.requestDetailLink,
        "trade.requestAcceptChoiceButton": trade.requestAcceptChoiceButton,
        "trade.requestProposalSubmit": trade.requestProposalSubmit,
        "trade.myRequestsTitle": trade.myRequestsTitle,
        "trade.requestProposalAcceptButton": trade.requestProposalAcceptButton,
        "trade.myTradesLink": trade.myTradesLink,
        "trade.createSubmitButton": trade.createSubmitButton,
        "trade.acceptButton": trade.acceptButton,
        "trade.acceptButtonNotOwned": trade.acceptButtonNotOwned,
        "trade.acceptButtonNotEnough": trade.acceptButtonNotEnough,
        "trade.confirmModalSubmitButton": trade.confirmModalSubmitButton,
        "trade.cancelOfferButton": trade.cancelOfferButton,
        "trade.myTradesTabOpen": trade.myTradesTabOpen,
        "trade.myTradesTabAuction": trade.myTradesTabAuction,
        "trade.createStep1Title": trade.createStep1Title,
        "trade.createStep2Title": trade.createStep2Title,
        "trade.createConfirmTitle": trade.createConfirmTitle,
        "trade.createStep2QuantityLabel": trade.createStep2QuantityLabel,
        "trade.auctionRowDetailLink": trade.auctionRowDetailLink,
        "trade.auctionBidFormTitle": trade.auctionBidFormTitle,
        "trade.auctionScopeCrossChannel": trade.auctionScopeCrossChannel,
        "trade.auctionBidChangeTitle": trade.auctionBidChangeTitle,
        "trade.auctionWithdrawButton": trade.auctionWithdrawButton,
        "trade.auctionBidUnsettleableBadge": trade.auctionBidUnsettleableBadge,
        "trade.auctionSettleButton": trade.auctionSettleButton,
        "trade.auctionSettleConfirmButton": trade.auctionSettleConfirmButton,
        "trade.myAuctionsSettleLink": trade.myAuctionsSettleLink,
        "trade.myTradesUnavailableBadge": trade.myTradesUnavailableBadge,
        "tradeSettings.form.tradeEnabled": messages.tradeSettings.form.tradeEnabled,
        "tradeSettings.form.crossChannelEnabled": messages.tradeSettings.form.crossChannelEnabled,
        "cardManager.form.tradeWantable": messages.cardManager.form.tradeWantable,
        "cardVisibilitySettings.form.showUnowned": messages.cardVisibilitySettings.form.showUnowned,
        // #2070 フォローアップ (C4b): ガイドは「未所持カードの扱い」の見出しと
        // 説明を引用する。旧 showDetails（一括公開）は廃止した。
        "cardVisibilitySettings.form.itemsTitle": messages.cardVisibilitySettings.form.itemsTitle,
        // 取引が失敗したときに画面へ出る文言（「うまくいかないとき」の見出しとして引用している）
        "trade.errorTradeDisabled": trade.errorTradeDisabled,
        "trade.errorTradeOfferedCardInactive": trade.errorTradeOfferedCardInactive,
        "trade.errorTradeAlreadyCompletedOrInvalid": trade.errorTradeAlreadyCompletedOrInvalid,
        "trade.errorTradeOfferLimit": head(trade.errorTradeOfferLimit, /\s?[（(]/),
        "trade.errorTradeAuctionBidLimit": head(trade.errorTradeAuctionBidLimit, /\s?[（(]/),
        "trade.errorTradeCardAlreadyListed": trade.errorTradeCardAlreadyListed,
        "trade.errorTradeWantedCardNotWantable": trade.errorTradeWantedCardNotWantable,
        "trade.errorTradeAuctionExpired": trade.errorTradeAuctionExpired,
        // #2117: FAQ が引用する「交換対象の制限」の案内文（出品フォーム／入札）
        "trade.createStep2RestrictedNotice": trade.createStep2RestrictedNotice,
        "trade.auctionBidRestrictedNotice": trade.auctionBidRestrictedNotice,
      };
      for (const [path, label] of Object.entries(labels)) {
        // エラー文言は文末の句点だけ落として引用しているため正規化して比較する。
        // JSON.stringify は " を \" にエスケープするため、比較側も同じ形に揃える。
        const escaped = JSON.stringify(label.replace(/[。.]$/, "")).slice(1, -1);
        expect(everything, `${name}: ${path} = ${label}`).toContain(escaped);
      }
    }
  });

  it("draws its mock-ups with the classes of the real screens (drift guard)", () => {
    // 図解の見た目は実コンポーネントのコピー（実コンポーネントはクライアント状態を持つので
    // 公開ページでは使えない）。実画面のクラスが変わったらここで気づけるよう、コピー元の
    // 文字列が実ファイルにまだ存在することを固定する。
    const status = readSource("src/components/TradeAuctionStatus.tsx");
    const chips = readSource("src/components/trade-guide/PhaseChips.tsx");
    for (const phase of ["bidding", "selecting", "completed", "expired", "cancelled"] as const) {
      const cls = chips.match(new RegExp(`${phase}: "([^"]+)"`))?.[1];
      expect(cls, phase).toBeTruthy();
      expect(status, `TradeAuctionStatus ${phase}`).toContain(`${phase}: "${cls}"`);
    }
    // 「成立できない入札」バッジ
    expect(readSource("src/components/TradeAuctionRow.tsx")).toContain("rounded bg-yellow-700 px-2 py-0.5 text-yellow-50");
    expect(chips).toContain('unsettleable: "bg-yellow-700 text-yellow-50"');

    // トレード設定パネルのトグル・ステータスピル
    const settings = readSource("src/components/TradeSettings.tsx");
    const mock = readSource("src/components/trade-guide/TradeSettingsMock.tsx");
    for (const cls of [
      "h-6 w-11 rounded-full",
      "after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:border",
      "peer-checked:bg-purple-600",
      "peer-checked:after:translate-x-full",
      "bg-green-500/20 text-green-400",
      "bg-gray-500/20 text-gray-400",
      "rounded-xl bg-gray-800 p-6",
    ]) {
      expect(settings, `TradeSettings: ${cls}`).toContain(cls);
    }
    expect(mock).toContain("bg-purple-600 after:translate-x-full");
    expect(mock).toContain("after:left-[2px] after:top-[2px] after:h-5 after:w-5 after:rounded-full after:border");

    // ボードのタブ・「トレード」ボタン
    const board = readSource("src/app/trade/[streamerId]/page.tsx");
    const tabs = readSource("src/components/trade-guide/BoardTabsMock.tsx");
    expect(board).toContain("shrink-0 rounded-lg px-4 py-2 text-sm");
    expect(board).toContain('"bg-purple-600 text-white" : "bg-gray-800 text-gray-300');
    expect(tabs).toContain("rounded-lg px-4 py-2 text-sm");
    expect(tabs).toContain('"bg-purple-600 text-white" : "bg-gray-800 text-gray-300"');
    expect(readSource("src/components/StreamerCollection.tsx")).toContain(
      "rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white",
    );
    expect(tabs).toContain("rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white");

    // #2081 ハブのモック: サイドバー項目（アクティブ色）、ハブの「出品する」ボタン、
    // コレクション別一覧の「全N件を見る」ボタンは実画面と同じクラスを使う
    const nav = readSource("src/components/DashboardNav.tsx");
    const hub = readSource("src/app/trade/page.tsx");
    const collections = readSource("src/components/TradeCollections.tsx");
    const hubMock = readSource("src/components/trade-guide/HubMock.tsx");
    expect(nav).toContain('href: "/trade"');
    expect(nav).toContain("bg-purple-600 text-white");
    for (const desktopStyle of ["lg:bg-purple-500/15", "lg:text-purple-100"]) {
      expect(nav).toContain(desktopStyle);
      expect(hubMock).toContain(desktopStyle);
    }
    expect(hub).toContain("rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white");
    expect(hubMock).toContain("rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white");
    expect(collections).toContain("rounded-lg bg-gray-700 px-3 py-1 text-xs text-white");
    expect(hubMock).toContain("rounded-lg bg-gray-700 px-3 py-1 text-xs text-white");

    // 「求めるカード」チェックボックス（accent-purple-500 の h-4 w-4）と数量バッジ
    expect(readSource("src/components/CardManager.tsx")).toContain('className="mt-0.5 h-4 w-4 rounded accent-purple-500"');
    expect(readSource("src/components/TradeCardSummary.tsx")).toContain(
      "rounded bg-purple-600 px-1.5 py-0.5 text-xs font-semibold text-white",
    );
    expect(readSource("src/components/trade-guide/CardTile.tsx")).toContain(
      "rounded bg-purple-600 px-1.5 py-0.5 text-xs font-semibold text-white",
    );
  });

  it("builds the diagrams from presentational components that hold no copy, data or state", () => {
    const dir = "src/components/trade-guide";
    const files = readdirSync(join(process.cwd(), dir)).filter((file) => /\.(tsx|ts)$/.test(file));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readSource(`${dir}/${file}`);
      expect(text, file).not.toContain('"use client"');
      expect(text, file).not.toMatch(/useState|useEffect|fetch\(|getTranslations\(|useTranslations/);
      // 日本語の文言は messages 側にだけ置く（コメントは対象外）
      const code = text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect(code, file).not.toMatch(/[぀-ヿ一-鿿]/);
    }
  });

  /**
   * 用語の統一。ガイドの読みにくさの大きな原因は「同じものを別の言葉で呼ぶ」ことだったので、
   * 統一で使わないと決めた語が視聴者向けの文言に出てこないことを固定する。
   *   - 視聴者向け = 配信者向けセクション（streamer.*）以外のすべての文言
   *   - 画面に実在する文言の引用（trade 名前空間のエラー文など）は、画面どおりでなければ
   *     探せないので許可する。引用部分を取り除いてから検査する。
   *   - 配信者向けでは、画面のチェック名どおり「求めるカード」を使い、意味を一度だけ補足する。
   */
  describe("terminology", () => {
    const leavesOf = (value: unknown, prefix = ""): [string, string][] =>
      typeof value === "string"
        ? [[prefix, value]]
        : Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
            leavesOf(child, prefix ? `${prefix}.${key}` : key),
          );

    // 画面の実文言（trade 名前空間）。長いものから順に取り除く（短い文言が長い文言の一部のことがある）。
    function withoutScreenQuotes(text: string, trade: Record<string, string>) {
      const quotes = Object.values(trade)
        .map((value) => value.replace(/[。.]$/, ""))
        .filter((value) => value.length >= 4)
        .sort((a, b) => b.length - a.length);
      return quotes.reduce((rest, quote) => rest.split(quote).join(""), text);
    }

    // 視聴者向けで使わない語（理由は左）。
    const bannedJa: [string, RegExp][] = [
      ["画面では「欲しいカード」。「求めるカード」は配信者向け設定の引用だけ", /求めるカード/],
      ["「流札」ではなく「だれとも交換されずに終了」（チップの実文言だけ）", /流札/],
      ["持ち主が変わらないので「戻る」とは書かない（また使える）", /戻(る|り|す|っ|せ)/],
      ["「移動」「解放」「拘束」ではなく「また使える」「使えない」", /移動|解放|拘束/],
      ["「渡す」「もらう」に統一", /譲る|譲っ|受け取|引き渡|手渡/],
      ["「応じる」に統一", /応諾|承諾|受諾/],
      // 「オファー」は 20261224010000 で機能名になったので禁止しない（出品・入札の言い換えには使わない）
      ["「入札」に統一", /落札/],
      ["ログインの説明は画面が案内するので書かない", /ログイン/],
    ];
    const bannedEn: [string, RegExp][] = [
      // "request" は募集の機能名になったので許可し、カードを指す "requested" だけを禁止する
      ["the card you want, not \"requested\" (the streamer part may quote the checkbox)", /\brequested\b/i],
      ["\"no deal\" is the one word for an auction that ends without a trade", /\bexpire/i],
      ["cards are \"free to use again\", not \"returned\" / \"released\" (ownership never changes)", /\breturn|\breleas|\block(ed)?\b/i],
      ["\"give\" / \"get\", not \"hand over\"", /hand(s|ed|ing)? over|\breceive/i],
      ["\"trade\", not \"swap\" / \"exchange\"", /\bswap|\bexchang/i],
      ["login is explained by the screen", /log ?in|sign ?in/i],
    ];

    it.each([
      ["ja", jaMessages, bannedJa],
      ["en", enMessages, bannedEn],
    ] as const)("keeps the %s viewer copy to the agreed words", (name, messages, banned) => {
      const viewerLeaves = leavesOf(messages.tradeGuidePage).filter(([path]) => !path.startsWith("streamer."));
      expect(viewerLeaves.length).toBeGreaterThan(40);
      for (const [path, text] of viewerLeaves) {
        const rest = withoutScreenQuotes(text, messages.trade);
        for (const [why, pattern] of banned) {
          expect(rest, `${name}: ${path} (${why})`).not.toMatch(pattern);
        }
      }
    });

    it("uses the screen's word for the streamer-side checkbox and explains it exactly once", () => {
      const ja = leavesOf(jaMessages.tradeGuidePage).filter(([path]) => path.startsWith("streamer."));
      const en = leavesOf(enMessages.tradeGuidePage).filter(([path]) => path.startsWith("streamer."));
      // 画面のチェック名は「求めるカード」/ "requested"
      expect(jaMessages.cardManager.form.tradeWantable).toContain("求めるカード");
      expect(enMessages.cardManager.form.tradeWantable).toContain("requested");
      // ja: 補足は streamer.wantable.description の一度だけ
      const jaGloss = ja.filter(([, text]) => text.includes("視聴者が欲しいカードとして指定すること"));
      expect(jaGloss.map(([path]) => path)).toEqual(["streamer.wantable.description"]);
      expect(jaMessages.tradeGuidePage.streamer.wantable.description).toContain(jaMessages.cardManager.form.tradeWantable);
      // en: 同様に「requested = a viewer picks it as a card they want」を一度だけ
      const enGloss = en.filter(([, text]) => /means a viewer picks the card as a card they want/.test(text));
      expect(enGloss.map(([path]) => path)).toEqual(["streamer.wantable.description"]);
      expect(enMessages.tradeGuidePage.streamer.wantable.description).toContain(enMessages.cardManager.form.tradeWantable);
    });

    it("glosses \"cross-channel\" where the tab is first introduced and uses the tab's own name after that", () => {
      for (const [name, messages, gloss] of [
        ["ja", jaMessages, "ほかのチャネルのカードとの交換"],
        ["en", enMessages, "trades with cards of other channels"],
      ] as const) {
        const find = messages.tradeGuidePage.accept.steps.find.description as string;
        expect(find, name).toContain(messages.trade.tabCrossChannel);
        expect(find, name).toContain(gloss);
      }
    });

    it("says what happens to a card in a listing or bid the same way everywhere (it can be used again)", () => {
      for (const [name, messages, phrase] of [
        ["ja", jaMessages, "また使え"],
        ["en", enMessages, "free to use again"],
      ] as const) {
        const page = messages.tradeGuidePage;
        for (const text of [
          page.offer.rules.locked,
          page.auction.seller.note,
          page.auction.bidder.wait.description,
          page.auction.timeline.completed,
        ]) {
          expect(text, name).toContain(phrase);
        }
      }
    });
  });

  it("is linked from the trade screens and the feature reference, not from /guide, the footer or the top page", () => {
    // トレードは公開済みの機能（CARD_TRADE_UI_VISIBLE = true）。図解ガイドへの導線は
    // トレード画面（TradeGuideLink）と /guide/features の「カードトレード」セクションに集約し、
    // /guide・フッター・トップページ・活用例からは直接リンクしない
    // （一般向けの案内は /guide/features 経由にして、導線の重複を増やさない）。
    expect(readSource("src/lib/constants.ts")).toMatch(/export const CARD_TRADE_UI_VISIBLE = true/);
    for (const path of [
      "src/app/guide/page.tsx",
      "src/app/usages/page.tsx",
      "src/components/PublicFooter.tsx",
      "src/app/page.tsx",
    ]) {
      const publicSource = readSource(path);
      expect(publicSource, path).not.toContain("/guide/trade");
      expect(publicSource, path).not.toContain("TradeGuideLink");
    }

    // 機能リファレンスは、トレードの詳細を重複して書かず /guide/trade へ誘導する
    expect(readSource("src/lib/features-guide.ts")).toContain('href: "/guide/trade"');

    expect(readSource("src/components/TradeGuideLink.tsx")).toContain('href="/guide/trade"');
    for (const path of [
      "src/app/trade/page.tsx",
      "src/app/trade/new/page.tsx",
      "src/app/trade/[streamerId]/page.tsx",
      "src/app/trade/[streamerId]/auctions/[auctionId]/page.tsx",
    ]) {
      const tradeSource = readSource(path);
      expect(tradeSource, path).toContain("<TradeGuideLink ");
      expect(tradeSource, path).toContain('getTranslations("tradeGuidePage")');
    }
    for (const { name, messages } of locales) {
      expect(messages.tradeGuidePage.entryLink, name).toBeTruthy();
    }
  });
});

/**
 * TwiCa の機能一覧（/guide/features）。
 * ページ側の配列とメッセージの1対1対応、上限値を文言へ直書きせず実定数から差し込むこと、
 * 文言が引用する画面上のラベルが実画面と一致すること、導線（フッター・/guide）を固定する。
 * 描画結果（目次・アンカー・プレースホルダーの解決）は tests/unit/features-guide-page.test.tsx が担う。
 */
describe("features guide page", () => {
  const locales = [
    { name: "ja", messages: jaMessages },
    { name: "en", messages: enMessages },
  ] as const;
  // 配列・上限の定数・CSS サンプルは features-guide.ts に置く（page.tsx から Next.js のルート以外を
  // export できないため）。ページ側（一覧・カテゴリ・共通の枠）のソースは別に読む。
  const source = readSource("src/lib/features-guide.ts");
  const frameSource = readSource("src/components/FeaturesGuideFrame.tsx");
  const indexSource = readSource("src/app/guide/features/page.tsx");
  const sectionSource = readSource("src/app/guide/features/[section]/page.tsx");

  /** features-guide.ts の featureSections から、セクションキー・項目キー・href を並び順どおりに抜き出す。 */
  const pageSections = [
    ...source.matchAll(/key: "(\w+)",\s*items: \[([^\]]*)\],?(?:\s*href: "([^"]+)",?)?/g),
  ].map((match) => ({ key: match[1], items: quotedStrings(match[2]), href: match[3] }));

  const itemFields = ["title", "description", "where", "notes"] as const;

  /** ICU のプレースホルダー（`{name}` / `{name, number}`）を取り除いた文言。 */
  const withoutPlaceholders = (text: string) => text.replace(/\{[^}]*\}/g, "");

  const leaves = (value: unknown, path = ""): [string, string][] =>
    typeof value === "string"
      ? [[path, value]]
      : Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
          leaves(child, path ? `${path}.${key}` : key),
        );

  it("adds localized public routes that render without login, with the shared footer", () => {
    // 一覧（/guide/features）とカテゴリ（/guide/features/<section>）は、どちらも共通の枠を使う。
    // 枠がヘッダー（ログイン状態の表示）・サイドバー・フッターを持つ。
    for (const page of [indexSource, sectionSource]) {
      expect(page).toContain('getTranslations("featuresPage")');
      expect(page).toContain('import FeaturesGuideFrame from "@/components/FeaturesGuideFrame"');
      expect(page).toContain("<FeaturesGuideFrame ");
      expect(page).not.toContain("redirect(");
      // Server Component のまま（操作を持たない辞書ページ）
      expect(page).not.toContain('"use client"');
    }
    expect(frameSource).toContain('getTranslations("featuresPage")');
    expect(frameSource).toContain("getSession()");
    expect(frameSource).not.toContain("redirect(");
    // 目次自体は Server Component（現在のカテゴリは props で受け取る）。サイドバーの外枠と
    // ドロワーは、ダッシュボードと同じ DashboardShell（見た目・挙動をそろえるため）に任せる
    expect(frameSource).not.toContain('"use client"');
    expect(frameSource).toContain('import DashboardShell from "@/components/DashboardShell"');
    expect(frameSource).toContain("<DashboardShell nav={nav}>");
    // DashboardNav と同じリンクのクラス（lg 以上は薄い紫の背景、ドロワーは紫の塗り）
    expect(frameSource).toContain("bg-purple-600 text-white lg:bg-purple-500/15 lg:text-purple-100");
    // DashboardShell が読む navigation 名前空間は、root の provider に含まれている
    expect(readSource("src/i18n/client-namespaces.ts")).toMatch(/ROOT_CLIENT_NAMESPACES = \[[^\]]*"navigation"/);
    // コメントで usePathname に触れるため語そのものではなく、フック元の import が無いことを見る
    expect(frameSource).not.toContain("next/navigation");
    expect(frameSource).toContain('import PublicFooter from "@/components/PublicFooter"');
    expect(frameSource).toContain("<PublicFooter />");
    expect(jaMessages.featuresPage.title).toBe("TwiCaの機能一覧");
    expect(enMessages.featuresPage.title).toBe("TwiCa Features");
  });

  it("gives every category its own static URL and 404s for anything else", () => {
    // ルート以外の export は page.tsx に置けない（next build が拒否する）ので、配列は lib にある
    for (const page of [indexSource, sectionSource]) {
      expect(page).not.toMatch(/export const featureSections/);
    }
    expect(sectionSource).toContain("export const dynamicParams = false");
    expect(sectionSource).toContain("export function generateStaticParams()");
    expect(sectionSource).toContain("notFound()");
  });

  it("keeps the page arrays in sync with the message catalogs (order included)", () => {
    expect(pageSections.length).toBeGreaterThan(0);
    for (const { name, messages } of locales) {
      const sections = messages.featuresPage.sections;
      // セクションの並びは配列順
      expect(pageSections.map((section) => section.key), name).toEqual(Object.keys(sections));
      for (const { key, items, href } of pageSections) {
        // 項目の並びも配列順。配列に無い項目が messages にだけ残る（逆も）ことを防ぐ
        expect(items, `${name}.${key}`).toEqual(Object.keys(sections[key].items));
        for (const item of items) {
          for (const field of itemFields) {
            expect(sections[key].items[item][field], `${name}.${key}.${item}.${field}`).toBeTruthy();
          }
          // 項目は title/can/where/notes の4キーだけ（OBS のカスタムCSSの項目だけ、貼り付け用サンプルの
          // 説明 samples を持つ。キーは page.tsx の customCssSampleKeys と1対1）
          const expectedFields = `${key}.${item}` === "stream.customCss" ? [...itemFields, "samples"] : [...itemFields];
          expect(Object.keys(sections[key].items[item]), `${name}.${key}.${item}`).toEqual(expectedFields);
        }
        expect(sections[key].title, `${name}.${key}.title`).toBeTruthy();
        expect(sections[key].summary, `${name}.${key}.summary`).toBeTruthy();
        // 詳細ページへの導線（href）を持つセクションだけが link を持つ
        expect(Boolean(sections[key].link), `${name}.${key}.link`).toBe(Boolean(href));
      }
    }
    // ラベルと目次の文言
    for (const { name, messages } of locales) {
      for (const key of [
        "title",
        "lead",
        "guideLink",
        "tocAria",
        "overviewLink",
        "pagerAria",
        "prevSection",
        "nextSection",
      ]) {
        expect(messages.featuresPage[key], `${name}.${key}`).toBeTruthy();
      }
      // 概要（description）は見出しの直後の説明文として読ませるのでラベルを持たない。
      // ラベルは設定場所と仕様・注意点だけ
      expect(Object.keys(messages.featuresPage.labels), name).toEqual(["where", "notes"]);
      // 支援機能バッジの文言は、バッジの種類と1対1
      expect(Object.keys(messages.featuresPage.plan), name).toEqual(["support"]);
      // カスタム CSS サンプルの見た目プレビューの文言
      expect(Object.keys(messages.featuresPage.cssPreview), name).toEqual(["before", "after", "note"]);
    }
  });

  it("marks support-benefit features with badges that point at real items", () => {
    const plans = [...source.matchAll(/^ {2}"(\w+)\.(\w+)": "(support)",$/gm)].map((match) => ({
      section: match[1],
      item: match[2],
      plan: match[3],
    }));
    expect(plans.length).toBeGreaterThan(0);
    for (const { section, item } of plans) {
      // 実在しない項目のバッジ（項目の削除・改名で取り残されたもの）を残さない
      const entry = pageSections.find((candidate) => candidate.key === section);
      expect(entry, `badge section ${section}`).toBeDefined();
      expect(entry!.items, `badge item ${section}.${item}`).toContain(item);
    }
    // 「支援機能」バッジは、特典を前提にしている項目だけ
    const supportItems = plans.map(({ section, item }) => `${section}.${item}`).sort();
    expect(supportItems).toEqual([
      "packs.assignment",
      "packs.completion",
      "packs.overview",
      "packs.planBoundary",
      "packs.weights",
      "plans.extras",
      "plans.inquiries",
      "plans.twitchSub",
      "stream.soundAdvanced",
    ]);
    // パックはカテゴリ全体を支援機能として扱う。項目を足したときのバッジの付け忘れを検知する
    const packItems = pageSections.find((section) => section.key === "packs")!.items;
    expect(packItems.length).toBeGreaterThan(0);
    for (const item of packItems) {
      expect(supportItems, `packs.${item}`).toContain(`packs.${item}`);
    }
    // 支援特典はバッジで示すので、見出しに（支援特典）を重ねない
    for (const { name, messages } of locales) {
      expect(messages.featuresPage.sections.stream.items.soundAdvanced.title, name).not.toMatch(
        /支援特典|support benefit/i,
      );
    }
  });

  it("keeps the reference to features users set up, not internal behavior", () => {
    // 反復抑制は設定のない内部の挙動で、使い方の説明ではないので載せない
    expect(pageSections.find((section) => section.key === "gacha")!.items).not.toContain("repeat");
    for (const { name, messages } of locales) {
      expect(JSON.stringify(messages.featuresPage), name).not.toMatch(/反復抑制|repeat suppression/i);
    }
  });

  it("marks the important parts in bold with <b> tags, in the same places in ja and en", () => {
    // 太字は項目の説明・設定場所・仕様の文言だけ（見出し・要約・ラベルには付けない）。
    // タグつきの文言は t() では描画できない（next-intl がエラーにする）ため、ページ側は t.rich を使う
    expect(sectionSource).toContain("t.rich(");
    const boldCounts = (messages: typeof jaMessages) => {
      const counts: Record<string, number> = {};
      for (const [sectionKey, section] of Object.entries(messages.featuresPage.sections) as [
        string,
        { title: string; summary: string; items: Record<string, Record<string, unknown>> },
      ][]) {
        expect(section.title + section.summary, sectionKey).not.toMatch(/<\/?b>/);
        for (const [itemKey, item] of Object.entries(section.items)) {
          for (const [field, value] of Object.entries(item)) {
            if (typeof value !== "string") continue;
            const opens = (value.match(/<b>/g) ?? []).length;
            const closes = (value.match(/<\/b>/g) ?? []).length;
            const path = `${sectionKey}.${itemKey}.${field}`;
            // 開閉が揃い、入れ子にしない。太字にする欄は description / where / notes だけ
            expect(opens, path).toBe(closes);
            expect(value, path).not.toMatch(/<b>(?:(?!<\/b>)[\s\S])*<b>/);
            expect(value, path).not.toMatch(/<\/b>\s*<b>/);
            if (opens > 0) {
              expect(["description", "where", "notes"], path).toContain(field);
              counts[path] = opens;
            }
            // b 以外のタグは使わない（rich の対応表は b だけ）
            expect(value.replace(/<\/?b>/g, ""), path).not.toMatch(/<\/?[a-z]+>/i);
          }
          expect(item.title as string, `${sectionKey}.${itemKey}.title`).not.toMatch(/<\/?b>/);
        }
      }
      return counts;
    };
    const jaBold = boldCounts(jaMessages);
    const enBold = boldCounts(enMessages);
    expect(Object.keys(jaBold).length).toBeGreaterThan(0);
    // 同じ欄に同じ数だけ（片方の言語だけ強調が抜ける・増えるのを防ぐ）
    expect(enBold).toEqual(jaBold);
    // 利用者が最初に気づくべき前提（例: チャット通知の再認証）は太字になっている
    expect(jaMessages.featuresPage.sections.stream.items.chat.notes).toContain(
      "<b>Twitchアカウントの追加権限の再認証が必要です</b>",
    );
  });

  it("previews every OBS custom CSS sample before and after, from the same CSS shown as code", () => {
    const previewSource = readSource("src/lib/features-guide-css-preview.ts");
    const componentSource = readSource("src/components/FeatureCssPreview.tsx");
    // 各サンプルに見た目の設定がある（キー漏れは型でも防ぐが、実行時にも一覧と突き合わせる）
    const configKeys = [...previewSource.matchAll(/^ {2}(\w+): \{ variant:/gm)].map((match) => match[1]);
    expect([...configKeys].sort()).toEqual([...listedKeys(source, "customCssSampleKeys")].sort());
    // 文書を HTML 文字列として組み立てる XSS シンクは使わない（lint でも禁止）。CSS はスコープして当てる
    // （コメントでこれらに触れて理由を説明しているので、コメントを除いたコードだけを見る）
    const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const text of [previewSource, componentSource]) {
      expect(withoutComments(text)).not.toMatch(/srcDoc|srcdoc|dangerouslySetInnerHTML|innerHTML/);
    }
    expect(componentSource).toContain("scopeSampleCss(");
    expect(previewSource).toContain("customCssSamples[");
  });

  it("pairs every OBS custom CSS sample with a caption and uses only the stable data attributes", () => {
    const sampleKeys = listedKeys(source, "customCssSampleKeys");
    expect(sampleKeys.length).toBeGreaterThan(0);
    for (const { name, messages } of locales) {
      const samples = messages.featuresPage.sections.stream.items.customCss.samples;
      expect(Object.keys(samples), name).toEqual(sampleKeys);
      for (const key of sampleKeys) expect(samples[key], `${name}.${key}`).toBeTruthy();
    }
    // サンプルの selector は、オーバーレイが保守用に付けている data 属性（と html/body）だけ。
    // Tailwind の utility class や DOM 階層に依存する selector は、内部実装の変更で壊れるため入れない。
    const overlay = readSource("src/app/overlay/[streamerId]/page.tsx");
    expect(overlay).toContain('data-overlay-card="true"');
    expect(overlay).toContain('data-overlay-card-fallback="true"');
    const cssBlock = source.slice(source.indexOf("  border: `"), source.indexOf("const customCssAnchorId"));
    const selectors = [...cssBlock.matchAll(/^([^\s{}/][^{}\n]*)\{/gm)].map((m) => m[1].trim().replace(/,$/, ""));
    expect(selectors.length).toBeGreaterThan(0);
    for (const selector of selectors) {
      expect(selector, selector).toMatch(/^(\[data-overlay-card(-fallback)?="true"\](::before)?|html|body)$/);
    }
    // サンプルを添える項目の id が、実在する項目を指している
    expect(source).toContain('const customCssAnchorId = "stream-customCss"');
  });

  it("links the trade section to /guide/trade and the plans section to /plans only", () => {
    expect(pageSections.filter((section) => section.href).map((section) => [section.key, section.href])).toEqual([
      ["trade", "/guide/trade"],
      ["plans", "/plans"],
    ]);
  });

  it("keeps the ja/en featuresPage structure identical", () => {
    const paths = (messages: unknown) => leaves(messages).map(([path]) => path).sort();
    expect(paths(jaMessages.featuresPage)).toEqual(paths(enMessages.featuresPage));
    // 目次・ガイドからの導線文言とフッターのラベルも両ロケールにある
    for (const { name, messages } of locales) {
      expect(messages.guidePage.featuresLink.title, name).toBeTruthy();
      expect(messages.guidePage.featuresLink.description, name).toBeTruthy();
      expect(messages.guidePage.featuresLink.cta, name).toBeTruthy();
      expect(messages.footer.features, name).toBeTruthy();
    }
  });

  it("puts no fixed limit in the copy (limits are injected from the code constants)", () => {
    // 上限・プラン値は文言へ直書きしない。0 と 1（「空欄なら無制限、1なら完全ユニーク」「0で無効」
    // など仕様上の値）以外の数字を禁止する。解像度の呼称「4K」だけは上限ではないため除く。
    for (const { name, messages } of locales) {
      for (const [path, text] of leaves(messages.featuresPage)) {
        const plain = withoutPlaceholders(text).replace(/4K/g, "");
        expect(plain, `${name}.${path}`).not.toMatch(/[2-9]|\d{2,}/);
      }
    }
  });

  it("passes the limits from the code constants, not from literals in the page", () => {
    for (const constant of [
      "MAX_CUSTOM_RARITIES",
      "MAX_RARITY_KEY_LENGTH",
      "MAX_CARD_PACK_NAMES",
      "MAX_COLLECTION_NAME_LENGTH",
      "MAX_ISSUANCE_COUNT_CAP",
      "MAX_GUARANTEED_COUNT",
      "MAX_GACHA_SOUND_RULES",
      "SOUND_UPLOAD_CONFIG",
      "ALBUM_GRID_SIZE_MIN",
      "ALBUM_GRID_SIZE_MAX",
      "DEFAULT_ALBUM_GRID_SIZE",
      "UPLOAD_CONFIG",
      "PLAN_STORAGE_BONUS",
      "PLAN_MAX_IMAGE_WIDTH",
      "PLAN_MAX_UPLOAD_SIZE",
    ]) {
      expect(source, constant).toContain(constant);
    }

    // 文言で使うプレースホルダーは、すべてページが値を渡している（渡し忘れは画面に {name} が出る）
    const passed = new Set(
      [...source.slice(source.indexOf("const placeholderValues = {")).matchAll(/^ {2}(\w+):/gm)].map((m) => m[1]),
    );
    const used = new Set<string>();
    for (const { name, messages } of locales) {
      for (const [path, text] of leaves(messages.featuresPage)) {
        // 前後のカテゴリへのリンクの {title} は、上限ではなく移動先の見出しで、ページが直接渡す
        if (path === "prevSection" || path === "nextSection") {
          expect(text.match(/\{\w+\}/g), `${name}.${path}`).toEqual(["{title}"]);
          expect(sectionSource, path).toContain(`t("${path}", { title:`);
          continue;
        }
        for (const match of text.matchAll(/\{(\w+)(?:, number)?\}/g)) {
          used.add(match[1]);
          expect(passed.has(match[1]), `${name}.${path} needs {${match[1]}}`).toBe(true);
        }
      }
    }
    // 渡しているのに使っていない値（文言から消えた上限の取り残し）も残さない
    expect([...passed].sort()).toEqual([...used].sort());
  });

  it("matches the limits the server actually enforces", () => {
    // 複数連・レイドガチャ・確定枚数の上限は同じ 15。ページは MAX_GUARANTEED_COUNT を
    // maxDrawCount にも使うので、追加の引き換え API・レイドガチャ API の上限と値が
    // ずれたらここで検知する（ずれたらガイドの定数の取り方を見直すこと）。
    expect(readSource("src/lib/validation/gacha-guarantee.ts")).toMatch(/export const MAX_GUARANTEED_COUNT = 15;/);
    expect(readSource("src/app/api/streamer/additional-rewards/route.ts")).toContain(
      "drawCount must be an integer between 1 and 15",
    );
    expect(readSource("src/app/api/streamer/raid-gacha/route.ts")).toContain(
      "drawCount must be an integer between 0 and 15",
    );
    // 機能の公開状態: トレードは公開済み、重複カードのバッジ設定は隠れている（ガイドに載せない）
    const constants = readSource("src/lib/constants.ts");
    expect(constants).toMatch(/export const CARD_TRADE_UI_VISIBLE = true/);
    expect(constants).toMatch(/export const DUPLICATE_DISPLAY_TIER_SETTINGS_UI_VISIBLE = false/);
    for (const { name, messages } of locales) {
      const copy = JSON.stringify(messages.featuresPage);
      // 支援機能のバッジ（plan バッジ）は公開機能なので、「バッジ」単独ではなく重複との組み合わせを見る
      expect(copy, name).not.toMatch(/重複カード|重複.{0,12}バッジ|バッジ.{0,12}重複|duplicate/i);
    }
  });

  it("quotes the labels the screens actually render (so the reference and the screens use the same words)", () => {
    // ja は「…」、en は “…” でラベルを引用する。入れ子の引用（ja の『…』）は、画面側の「…」と
    // 同じ形にそろえてから突き合わせる。
    const quotes = {
      ja: { open: "「", close: "」" },
      en: { open: "“", close: "”" },
    } as const;
    const normalize = (text: string) => text.replace(/『/g, "「").replace(/』/g, "」");
    // ラベルではない引用（予約されたパック名の接頭辞の説明）
    // OBS 側の画面名（カスタムCSS欄）も TwiCa の画面にはない
    const notLabels = new Set(["__"]);

    for (const { name, messages } of locales) {
      const { open, close } = quotes[name];
      // 画面に出る文言。参照ガイド自身（featuresPage / guidePage）は除く。
      const screens = normalize(
        Object.entries(messages as Record<string, unknown>)
          .filter(([namespace]) => !["featuresPage", "guidePage"].includes(namespace))
          .flatMap(([, value]) => leaves(value).map(([, text]) => text))
          .join("\n"),
      );
      const missing: string[] = [];
      for (const [path, text] of leaves(messages.featuresPage)) {
        for (const match of normalize(text).matchAll(new RegExp(`${open}([^${close}]+)${close}`, "g"))) {
          if (!notLabels.has(match[1]) && !screens.includes(match[1])) missing.push(`${path}: ${match[1]}`);
        }
      }
      // 失敗時に全画面文言を出力しないよう、見つからなかった引用だけを比較する
      expect(missing, name).toEqual([]);
    }
  });

  it("is reachable from the public footer and from the guide page", () => {
    const footer = readSource("src/components/PublicFooter.tsx");
    expect(footer).toContain('href: "/guide/features"');
    expect(footer).toContain('label: "features"');

    const guide = readSource("src/app/guide/page.tsx");
    expect(guide).toContain('href="/guide/features"');
    expect(guide).toContain('t("featuresLink.title")');
    expect(guide).toContain('t("featuresLink.description")');
    expect(guide).toContain('t("featuresLink.cta")');
  });
});

/**
 * 支援特典ページ（/plans）。特典一覧には「現在実装されている特典」だけを載せ、実装していない
 * 先の予定は載せない。
 */
describe("plans page", () => {
  const source = readSource("src/app/plans/page.tsx");

  it("does not announce planned benefits", () => {
    // 「今後予定している特典」の節は削除した。動画カード対応など未実装のものを特典として
    // 見せない（全期間統計はプランで制限していない機能なので特典ではない）
    expect(source).not.toContain("今後予定している特典");
    expect(source).not.toContain("動画カード");
    expect(source).not.toContain("全期間統計");
  });

  it("lists the implemented per-pack rarity distribution among the support and patron benefits", () => {
    // 助力・ご贔屓の2枚のカードに1回ずつ（Twitchサブスク特典は「ご贔屓と同等」の1行で足りる）
    expect(source.match(/パック別のレアリティ排出率設定/g)).toHaveLength(2);
    expect(source).toContain("ご贔屓と同等の特典");
    // 既に載せている実装済みの特典も残っている
    for (const benefit of ["支援者向け問い合わせフォーム", "カードパックの追加登録", "効果音の詳細設定"]) {
      expect(source.match(new RegExp(benefit, "g")), benefit).toHaveLength(2);
    }
  });
});
