import Image from "next/image";
import Link from "next/link";
import { getTranslations } from "next-intl/server";
import type { Streamer, Card, Rarity } from "@/types/database";
import { getRarityDisplayInfo, getRarityStylePresentation } from "@/lib/rarity";
import type { RarityStyles } from "@/lib/rarity-styles";
import {
  duplicateTierBadgeClass,
  resolveDuplicateTier,
  sanitizeDuplicateDisplayTiers,
} from "@/lib/duplicate-display-tiers";

/**
 * レアリティの表示情報（ラベル + クラス + CSS変数）を返す。
 * カスタムレアリティも正しく表示するため共通ヘルパに集約。
 *
 * styles に配信者の rarity_styles を渡すと、カスタムレアリティの色を
 * CSS 変数経由で適用する（Issue #1783）。未設定なら従来のプリセットのまま。
 */
const getRarityInfo = (rarity: Rarity, styles?: RarityStyles | null) =>
  getRarityStylePresentation(rarity, styles);

interface CardWithDetails extends Card {
  streamer: Streamer;
  count: number;
}

interface CardDetailProps {
  card: CardWithDetails;
  streamer: Streamer;
}

/**
 * CardDetail - Server component that displays detailed card information
 * カード詳細表示用サーバーコンポーネント
 *
 * Shows the card image in full size (especially for portrait images),
 * along with title, description, and owned count.
 * カード画像をフルサイズで表示（特に縦長画像の場合）、
 * タイトル、説明、所有枚数も表示
 */
export default async function CardDetail({ card, streamer }: CardDetailProps) {
  const t = await getTranslations("cardDetail");
  const tCollection = await getTranslations("collection");
  const tCardManager = await getTranslations("cardManager");

  // #1783: 配信者の rarity_styles を当てる。列が未デプロイの環境では undefined に
  // なり、従来のプリセット色へフォールバックする。
  const rarityInfo = getRarityInfo(card.rarity, streamer.rarity_styles);
  const rarityLabel = getRarityDisplayInfo(card.rarity).label;

  // Issue #1782: 配信者がレアリティ別に設定した「被り枚数 → 表示段階」のしきい値を、
  // このカードの所有枚数から解決する。デプロイ窓で列が未作成の間は undefined に
  // なるため sanitize で空マップへ倒し、段階 0（バッジなし）に fail-closed する。
  const duplicateTier = resolveDuplicateTier(
    sanitizeDuplicateDisplayTiers(streamer.duplicate_display_tiers),
    card.rarity,
    card.count
  );

  return (
    <div className="min-h-screen bg-gray-900 p-4 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-2xl">
        {/* Back link to collection */}
        {/* コレクションへの戻りリンク */}
        <Link
          href={`/collection/${streamer.id}`}
          className="mb-6 inline-flex items-center text-purple-400 hover:text-purple-300 transition-colors"
        >
          <span className="mr-2">←</span>
          {t("backToCollection")}
        </Link>

        {/* Card container */}
        {/* カードコンテナ */}
        <div className="rounded-xl bg-gray-800 overflow-hidden shadow-lg">
          {/* Card image - displayed without cropping */}
          {/* カード画像 - トリミングなしで表示 */}
          {card.image_url ? (
            <div className="relative w-full flex justify-center bg-gray-700">
              {/* unoptimized: Images are already optimized during upload */}
              {/* unoptimized: アップロード時に既に最適化済み */}
              <Image
                src={card.image_url}
                alt={card.name}
                width={800}
                height={1118}
                className="w-full h-auto max-h-[70vh] object-contain"
                priority
                unoptimized
              />
            </div>
          ) : (
            <div className="w-full aspect-square bg-gray-700 flex items-center justify-center text-gray-500">
              No Image
            </div>
          )}

          {/* Card info section */}
          {/* カード情報セクション */}
          <div className="p-6">
            {/* Title and rarity */}
            {/* タイトルとレアリティ */}
            <div className="mb-4 flex flex-wrap items-start gap-2">
              <h1 className="mr-auto text-2xl font-bold text-white">{card.name}</h1>
              {!card.is_active && (
                <span className="rounded-full bg-amber-500/15 px-3 py-1 text-sm font-medium text-amber-300 ring-1 ring-inset ring-amber-400/30">
                  {tCardManager("status.paused")}
                </span>
              )}
              <span
                className={`rounded-full px-3 py-1 text-white text-sm shrink-0 ${rarityInfo.colorClass}`}
                style={rarityInfo.styleVars}
              >
                {rarityLabel}
              </span>
              {/* Issue #1782: 被りカードの表示段階バッジ。コレクション一覧と同じ
                  段階判定（同一ライブラリ）を使うため、一覧と詳細で食い違わない。 */}
              {duplicateTier > 0 && (
                <span
                  className={`rounded-full px-3 py-1 text-sm font-medium ${duplicateTierBadgeClass(duplicateTier)}`}
                >
                  {tCollection("duplicateTier.badge", { tier: String(duplicateTier) })}
                </span>
              )}
            </div>

            {/* Description */}
            {/* 説明 */}
            {/* 自由入力なので、改行位置の無い長い文字列でも枠内で折り返す */}
            {card.description && (
              <p className="text-gray-300 mb-4 whitespace-pre-wrap wrap-anywhere">
                {card.description}
              </p>
            )}

            {/* Owned count */}
            {/* 所有枚数 */}
            <div className="flex items-center gap-2 text-gray-400">
              <span className="text-lg">
                {t("ownedCount", { count: card.count })}
              </span>
            </div>
          </div>
        </div>

        {/* Back to full collection link */}
        {/* フルコレクションへの戻りリンク */}
        <div className="mt-8 text-center">
          <Link
            href="/dashboard/collection"
            className="text-purple-400 hover:text-purple-300 transition-colors"
          >
            {tCollection("viewCollection")} →
          </Link>
        </div>
      </div>
    </div>
  );
}
