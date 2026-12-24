/**
 * 機能ガイド（/guide/features）の「どのカテゴリ・項目を、どの順に描くか」と、文言へ差し込む値。
 *
 * page.tsx から Next.js のルート以外の export を出せない（`next build` が拒否する）ため、
 * 一覧ページ・カテゴリページ・サイドバーが共有するデータはこのモジュールに置く。
 */
import {
  MAX_CARD_EXCHANGE_ITEMS,
  MAX_CARD_EXCHANGE_OUTPUTS,
  MAX_CARD_EXCHANGE_QUANTITY,
  MAX_CARD_EXCHANGE_RULES,
} from "@/lib/card-exchange/constants";
import { MAX_ISSUANCE_COUNT_CAP } from "@/lib/card-issuance";
import {
  ALBUM_GRID_SIZE_MAX,
  ALBUM_GRID_SIZE_MIN,
  DEFAULT_ALBUM_GRID_SIZE,
} from "@/lib/collection-album";
import {
  CARD_EXCHANGE_UI_VISIBLE,
  MAX_CARD_PACK_NAMES,
  MAX_CUSTOM_RARITIES,
  MAX_RARITY_KEY_LENGTH,
  SOUND_UPLOAD_CONFIG,
  UPLOAD_CONFIG,
} from "@/lib/constants";
import { MAX_GACHA_SOUND_RULES } from "@/lib/gacha-sound-rules";
import { MAX_GIF_EXTENDED_DISPLAY_MS } from "@/lib/overlay-display-duration";
import {
  PLAN_MAX_IMAGE_WIDTH,
  PLAN_MAX_UPLOAD_SIZE,
  PLAN_STORAGE_BONUS,
} from "@/lib/plan-constants";
import { MAX_COLLECTION_NAME_LENGTH } from "@/lib/validation/collection-name";
import { MAX_GUARANTEED_COUNT } from "@/lib/validation/gacha-guarantee";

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
// セクションごとに /guide/features/<section> という URL を持ち、セクション id（#cards など）と
// 項目 id（#cards-register など）はキーから導出する。キーを変えない限り URL もアンカーも変わらない
// ので、他ページや外部からのリンクを安定して張れる。ページを分ける前の /guide/features#cards-register
// 形式のリンクは、一覧ページの FeaturesLegacyHashRedirect が新しい URL へ転送する。
//
// 並びは「配信者がカードを用意する順」: カード → パック → ガチャ設定 → 演出 → 公開・履歴 →
// 交換所 → トレード → 支援特典。href を持つセクションは詳細な案内ページへの導線（重複して詳述しない）。
//
// allFeatureSections は公開前の機能も含む全定義で、messages と1対1に対応する。ページが描くのは
// 下の featureSections（公開中のものだけ）。
const allFeatureSections = [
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
    items: ["rewards", "multi", "guarantee", "raid"],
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
    key: "exchange",
    items: ["overview", "settings", "restrictions"],
  },
  {
    key: "trade",
    items: ["overview", "directOffer", "request", "settings", "wanted"],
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

// 公式交換所は入口UIを公開するまで（CARD_EXCHANGE_UI_VISIBLE=false）一覧に載せない。使えない
// 機能の説明を出さないためで、/guide の交換所の節と同じ扱い（tasks/plans/card-exchange-shop.md §6.3）。
// ここで除くと、一覧・目次・前後リンク・静的パスがすべて追従し、/guide/features/exchange は 404 になる。
export const featureSections = allFeatureSections.filter(
  ({ key }) => CARD_EXCHANGE_UI_VISIBLE || key !== "exchange",
);

// 支援特典（助力・ご贔屓・Twitchサブスク特典）で使える機能に付ける「支援機能」バッジ。
// キーは `<section>.<item>`。バッジは1種類だけにする（「一部が支援特典」のような中間の種類は、
// どこまでが誰でも使えるのかがバッジから読み取れないため設けない）。
// 載せていない項目はバッジを出さない。画像の最大幅や保存容量のように、誰でも使えて上限だけが
// 特典で変わる項目は、バッジではなく各項目の文言で説明する。
//
// パックは、サーバー側で制限しているのは新しいパック名の登録だけ（src/lib/plan-gate.ts が basic
// を拒否する）。ただしパックを複数作れない状態では機能全体が使えないため、パックのカテゴリは
// 全項目を支援機能として扱う。特典が切れたあとも使える操作は packs.planBoundary の文言で説明する。
// packs.completion は、特典がなくてもデフォルトパックには報酬を設定できる（設定の API に特典の
// 判定がない）。中間の種類のバッジは設けないためバッジは残し、この例外は項目の説明文で伝える。
// 項目の文言を変えて対象が変わるときは、ここも合わせて直す。
// tests/unit/public-help-pages.test.ts が、キーが実在する項目を指していることと、パックの
// 全項目にバッジがあることを検査する。
export const featurePlans = {
  "packs.overview": "support",
  "packs.assignment": "support",
  "packs.weights": "support",
  "packs.completion": "support",
  "packs.planBoundary": "support",
  "stream.soundAdvanced": "support",
  "plans.inquiries": "support",
  "plans.extras": "support",
  "plans.twitchSub": "support",
} as const satisfies Record<string, "support">;

export type FeaturePlan = (typeof featurePlans)[keyof typeof featurePlans];

/** 項目の支援特典バッジの種類。バッジが不要な項目は null。 */
export function getFeaturePlan(section: string, item: string): FeaturePlan | null {
  return (featurePlans as Record<string, FeaturePlan>)[`${section}.${item}`] ?? null;
}

// OBS のカスタム CSS（ブラウザソースの設定）で使える貼り付け用のサンプル。CSS はロケールに
// 依存しないコードなので messages ではなくここに置き、説明文だけを
// featuresPage.sections.stream.items.customCss.samples.<key> に持つ（キーはテストが
// 1対1で突き合わせる）。selector は、オーバーレイが保守用に付けている data 属性
// （src/app/overlay/[streamerId]/page.tsx の data-overlay-card / data-overlay-card-fallback）
// だけを使う。Tailwind の utility class や DOM 階層は内部実装で変わりうるため使わない。
// 手順と注意点の詳細は docs/obs-card-css-customization.md。
export const customCssSampleKeys = ["border", "filter", "fallback", "transparent"] as const;

export const customCssSamples: Record<(typeof customCssSampleKeys)[number], string> = {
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
export const customCssAnchorId = "stream-customCss";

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
export const placeholderValues = {
  maxCustomRarities: MAX_CUSTOM_RARITIES,
  maxRarityNameLength: MAX_RARITY_KEY_LENGTH,
  maxCardPacks: MAX_CARD_PACK_NAMES,
  maxPackNameLength: MAX_COLLECTION_NAME_LENGTH,
  maxIssuance: MAX_ISSUANCE_COUNT_CAP,
  maxDrawCount: MAX_GUARANTEED_COUNT,
  maxGuaranteed: MAX_GUARANTEED_COUNT,
  maxSoundRules: MAX_GACHA_SOUND_RULES,
  // GIFカードの表示時間を延ばす上限。オーバーレイが実際に使う定数から秒に直す。
  gifMaxSeconds: MAX_GIF_EXTENDED_DISPLAY_MS / 1000,
  soundMaxMb: SOUND_UPLOAD_CONFIG.MAX_FILE_SIZE / BYTES_PER_MB,
  soundFormats: SOUND_UPLOAD_CONFIG.ALLOWED_EXTENSIONS.map((extension) => extension.toUpperCase()).join(", "),
  albumMin: ALBUM_GRID_SIZE_MIN,
  albumMax: ALBUM_GRID_SIZE_MAX,
  albumDefault: DEFAULT_ALBUM_GRID_SIZE,
  maxExchangeRules: MAX_CARD_EXCHANGE_RULES,
  maxExchangeQuantity: MAX_CARD_EXCHANGE_QUANTITY,
  maxExchangeItems: MAX_CARD_EXCHANGE_ITEMS,
  maxExchangeOutputs: MAX_CARD_EXCHANGE_OUTPUTS,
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
