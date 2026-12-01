import Link from "next/link";
import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { getSession } from "@/lib/session";
import PublicFooter from "@/components/PublicFooter";
import { MAX_ISSUANCE_COUNT_CAP } from "@/lib/card-issuance";
import {
  ALBUM_GRID_SIZE_MAX,
  ALBUM_GRID_SIZE_MIN,
  DEFAULT_ALBUM_GRID_SIZE,
} from "@/lib/collection-album";
import {
  MAX_CARD_PACK_NAMES,
  MAX_CUSTOM_RARITIES,
  MAX_RARITY_KEY_LENGTH,
  SOUND_UPLOAD_CONFIG,
  UPLOAD_CONFIG,
} from "@/lib/constants";
import { MAX_GACHA_SOUND_RULES } from "@/lib/gacha-sound-rules";
import {
  PLAN_MAX_IMAGE_WIDTH,
  PLAN_MAX_UPLOAD_SIZE,
  PLAN_STORAGE_BONUS,
} from "@/lib/plan-constants";
import { MAX_COLLECTION_NAME_LENGTH } from "@/lib/validation/collection-name";
import { MAX_GUARANTEED_COUNT } from "@/lib/validation/gacha-guarantee";

export const metadata: Metadata = {
  title: "What You Can Do with TwiCa - TwiCa",
  description:
    "A reference of TwiCa features: card packs, guaranteed rarity slots, custom rarities, issue limits, album view, trading and support benefits.",
};

// 「TwiCaでできること」の辞書的リファレンス。/guide（はじめての手順）と /guide/trade（トレードの
// 図解）を補い、カードパック・確定枠・カスタムレアリティ・発行上限・アルバム表示などの仕様と
// 設定場所を横断して引けるようにする。文言はすべて messages の featuresPage.* から取得する
// （tsx に文言を持たない）。
//
// 下の配列は「どのセクション・項目を、どの順に描くか」だけを持つ。項目の文言は
// featuresPage.sections.<section>.items.<item>.{title,can,where,notes} の4キーで、セクションの
// 文言は featuresPage.sections.<section>.{title,summary}（href があるセクションは link も）。
// tests/unit/public-help-pages.test.ts の同期テストが、配列と messages（ja/en 両方）が
// 過不足なく1対1に対応していることを強制する。項目を増減するときは配列と messages の両方を直す。
//
// セクション id（#cards など）と項目 id（#cards-register など）はキーから導出する。キーを変えない
// 限りアンカーは変わらないので、他ページや外部からの #リンクを安定して張れる。
//
// 並びは「配信者がカードを用意する順」: カード → パック → ガチャ設定 → 演出 → 公開・履歴 →
// トレード → 支援特典。href を持つセクションは詳細な案内ページへの導線（重複して詳述しない）。
const featureSections = [
  {
    key: "cards",
    items: ["register", "display", "dropRate", "customRarity", "issuanceLimit"],
  },
  {
    key: "packs",
    items: ["overview", "assignment", "weights", "completion", "planBoundary"],
  },
  {
    key: "gacha",
    items: ["rewards", "multi", "guarantee", "raid", "repeat"],
  },
  {
    key: "stream",
    items: ["overlay", "customCss", "sound", "soundAdvanced", "chat"],
  },
  {
    key: "collection",
    items: ["album", "unowned", "live", "history", "stats"],
  },
  {
    key: "trade",
    items: ["overview", "settings", "wanted"],
    href: "/guide/trade",
  },
  {
    key: "plans",
    items: ["storage", "image", "inquiries", "extras", "twitchSub"],
    href: "/plans",
  },
] as const satisfies readonly {
  key: string;
  items: readonly string[];
  href?: string;
}[];

// OBS のカスタム CSS（ブラウザソースの設定）で使える貼り付け用のサンプル。CSS はロケールに
// 依存しないコードなので messages ではなくここに置き、説明文だけを
// featuresPage.sections.stream.items.customCss.samples.<key> に持つ（キーはテストが
// 1対1で突き合わせる）。selector は、オーバーレイが保守用に付けている data 属性
// （src/app/overlay/[streamerId]/page.tsx の data-overlay-card / data-overlay-card-fallback）
// だけを使う。Tailwind の utility class や DOM 階層は内部実装で変わりうるため使わない。
// 手順と注意点の詳細は docs/obs-card-css-customization.md。
const customCssSampleKeys = ["border", "filter", "fallback", "transparent"] as const;

const customCssSamples: Record<(typeof customCssSampleKeys)[number], string> = {
  // 内部のカード枠は選ばず、カード全体の疑似要素で外枠を足す（内部 DOM の変更に強い）。
  border: `[data-overlay-card="true"] {
  position: relative;
}

[data-overlay-card="true"]::before {
  content: "";
  position: absolute;
  inset: -10px;
  border: 4px solid #ffffff;
  border-radius: 24px;
  box-shadow: 0 0 24px rgba(255, 255, 255, 0.65);
  pointer-events: none;
}`,
  // transform は TwiCa の表示・非表示アニメーションと衝突するので、filter を使う。
  filter: `[data-overlay-card="true"] {
  filter: drop-shadow(0 0 18px rgba(120, 180, 255, 0.8));
}`,
  fallback: `[data-overlay-card-fallback="true"] {
  border: 2px dashed rgba(255, 255, 255, 0.7);
}`,
  transparent: `html,
body {
  background: transparent !important;
  overflow: hidden;
}`,
};

// サンプルを添える項目のアンカー id（<section>-<item>）。
const customCssAnchorId = "stream-customCss";

const BYTES_PER_MB = 1024 * 1024;

/**
 * 文言へ差し込む上限・プラン値。文言には数値を直書きせず、サーバーが実際の判定に使っている
 * 定数をここで集めて渡す（定数を変えればガイドも追従し、「コードは変えたのにガイドが古い」を防ぐ）。
 *
 * - maxDrawCount: 複数連ガチャ（追加の引き換え）とレイドガチャの上限。確定枚数の上限
 *   MAX_GUARANTEED_COUNT は定義上「draw_count の上限と同じ」（gacha-guarantee.ts、#641）で、
 *   追加の引き換え API・レイドガチャ API の上限もこれと同じ値。ずれたときは
 *   tests/unit/public-help-pages.test.ts が検知する。
 * - 素地のストレージ容量は UPLOAD_CONFIG.USER_STORAGE_LIMIT、支援プランの値は plan-constants の
 *   プラン別テーブル（twitch_sub は patron と同じ値なので patron を使う）。
 * - 容量・ファイルサイズは MB で表示する（/plans の表記と同じ単位）。
 */
const placeholderValues = {
  maxCustomRarities: MAX_CUSTOM_RARITIES,
  maxRarityNameLength: MAX_RARITY_KEY_LENGTH,
  maxCardPacks: MAX_CARD_PACK_NAMES,
  maxPackNameLength: MAX_COLLECTION_NAME_LENGTH,
  maxIssuance: MAX_ISSUANCE_COUNT_CAP,
  maxDrawCount: MAX_GUARANTEED_COUNT,
  maxGuaranteed: MAX_GUARANTEED_COUNT,
  maxSoundRules: MAX_GACHA_SOUND_RULES,
  soundMaxMb: SOUND_UPLOAD_CONFIG.MAX_FILE_SIZE / BYTES_PER_MB,
  soundFormats: SOUND_UPLOAD_CONFIG.ALLOWED_EXTENSIONS.map((extension) => extension.toUpperCase()).join(", "),
  albumMin: ALBUM_GRID_SIZE_MIN,
  albumMax: ALBUM_GRID_SIZE_MAX,
  albumDefault: DEFAULT_ALBUM_GRID_SIZE,
  basicStorageMb: UPLOAD_CONFIG.USER_STORAGE_LIMIT / BYTES_PER_MB,
  supportStorageMb: PLAN_STORAGE_BONUS.support / BYTES_PER_MB,
  patronStorageMb: PLAN_STORAGE_BONUS.patron / BYTES_PER_MB,
  basicWidth: PLAN_MAX_IMAGE_WIDTH.basic,
  supportWidth: PLAN_MAX_IMAGE_WIDTH.support,
  patronWidth: PLAN_MAX_IMAGE_WIDTH.patron,
  basicSizeMb: PLAN_MAX_UPLOAD_SIZE.basic / BYTES_PER_MB,
  supportSizeMb: PLAN_MAX_UPLOAD_SIZE.support / BYTES_PER_MB,
  patronSizeMb: PLAN_MAX_UPLOAD_SIZE.patron / BYTES_PER_MB,
};

const linkClassName =
  "text-purple-300 underline-offset-2 hover:text-purple-200 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";

/**
 * TwiCa でできること一覧（機能リファレンス）。ログイン不要の公開ページ。
 * A public reference page listing what TwiCa can do, where to set it, and its limits.
 */
export default async function FeaturesGuidePage() {
  const session = await getSession();
  const t = await getTranslations("featuresPage");
  const tGuide = await getTranslations("guidePage");
  const tHeader = await getTranslations("header");

  return (
    <div className="min-h-screen bg-gray-900">
      <header className="border-b border-gray-800">
        <div className="container mx-auto px-4 py-4">
          <nav className="flex items-center justify-between">
            <Link href="/" className="text-xl font-bold text-white">
              TwiCa
            </Link>
            {session ? (
              <Link
                href="/dashboard"
                className="rounded-lg bg-purple-600 px-4 py-2 text-white hover:bg-purple-700"
              >
                {tHeader("dashboard")}
              </Link>
            ) : (
              <Link href="/" className="text-gray-400 hover:text-white">
                {tGuide("home")}
              </Link>
            )}
          </nav>
        </div>
      </header>

      <main className="container mx-auto max-w-4xl px-4 py-10 sm:py-12">
        <h1 className="mb-3 text-3xl font-bold text-white">{t("title")}</h1>
        <p className="mb-2 text-gray-300">{t("lead")}</p>
        <p className="mb-8 text-sm">
          <Link href="/guide" className={linkClassName}>
            {t("guideLink")}
          </Link>
        </p>

        {/* カテゴリ別の目次。セクションと、その中の各項目へのアンカーリンク。 */}
        <nav
          aria-label={t("tocAria")}
          className="mb-12 rounded-xl border border-gray-700 bg-gray-800 p-6"
        >
          <h2 className="mb-4 text-lg font-semibold text-white">{t("tocTitle")}</h2>
          <ol className="space-y-4">
            {featureSections.map(({ key: section, items }) => (
              <li key={section}>
                <a href={`#${section}`} className={`font-semibold ${linkClassName}`}>
                  {t(`sections.${section}.title`)}
                </a>
                <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                  {items.map((item) => (
                    <li key={item}>
                      <a href={`#${section}-${item}`} className="text-gray-400 hover:text-white">
                        {t(`sections.${section}.items.${item}.title`, placeholderValues)}
                      </a>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ol>
        </nav>

        {featureSections.map((entry) => {
          const { key: section, items } = entry;
          // href は一部のセクションだけが持つ（as const の判別のため in で絞る）。
          const href = "href" in entry ? entry.href : undefined;

          return (
            <section key={section} id={section} className="mb-12 scroll-mt-8">
              <h2 className="mb-2 text-2xl font-semibold text-purple-400">
                {t(`sections.${section}.title`)}
              </h2>
              <p className="mb-4 text-gray-300">{t(`sections.${section}.summary`)}</p>
              {href && (
                <p className="mb-6 text-sm">
                  <Link href={href} className={linkClassName}>
                    {t(`sections.${section}.link`)}
                  </Link>
                </p>
              )}

              <div className="space-y-4">
                {items.map((item) => (
                  <article
                    key={item}
                    id={`${section}-${item}`}
                    className="scroll-mt-8 rounded-xl bg-gray-800 p-6"
                  >
                    <h3 className="mb-3 text-lg font-semibold text-white">
                      {t(`sections.${section}.items.${item}.title`, placeholderValues)}
                    </h3>
                    <dl className="space-y-3 text-gray-300">
                      {(["can", "where", "notes"] as const).map((field) => (
                        <div key={field}>
                          <dt className="text-sm font-semibold text-purple-300">
                            {t(`labels.${field}`)}
                          </dt>
                          <dd className="mt-1">
                            {t(`sections.${section}.items.${item}.${field}`, placeholderValues)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {`${section}-${item}` === customCssAnchorId && (
                      <ul className="mt-4 space-y-4">
                        {customCssSampleKeys.map((sample) => (
                          <li key={sample}>
                            <p className="mb-1 text-sm text-gray-300">
                              {t(`sections.${section}.items.${item}.samples.${sample}`)}
                            </p>
                            <pre className="overflow-x-auto rounded-lg bg-black/40 p-4 text-sm text-gray-200">
                              <code>{customCssSamples[sample]}</code>
                            </pre>
                          </li>
                        ))}
                      </ul>
                    )}
                  </article>
                ))}
              </div>
            </section>
          );
        })}
      </main>

      <PublicFooter />
    </div>
  );
}
