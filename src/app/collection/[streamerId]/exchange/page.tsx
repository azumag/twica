import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import CardExchangeShop from "@/components/card-exchange/CardExchangeShop";
import { getStreamerById } from "@/lib/dashboard-data";
import { getSession } from "@/lib/session";

/**
 * 公式交換所(視聴者向け)。設計: tasks/plans/card-exchange-shop.md §6.2。
 *
 * このページは CARD_EXCHANGE_UI_VISIBLE に関係なく直接開ける。フラグが隠すのは
 * 入口のボタンだけで(§6.3)、公開前の preview での確認はこの URL を開いて行う。
 *
 * 見出しはサーバーで描き、ルールと所持カードはクライアントが API から読む
 * (交換のたびに読み直すため)。
 */
export default async function CardExchangePage({
  params,
}: {
  params: Promise<{ streamerId: string }>;
}) {
  const { streamerId } = await params;
  const session = await getSession();
  if (!session) {
    const returnTo = encodeURIComponent(`/collection/${streamerId}/exchange`);
    redirect(`/api/auth/twitch/login?redirect=true&returnTo=${returnTo}`);
  }

  const streamer = await getStreamerById(streamerId);
  if (!streamer) {
    notFound();
  }
  const t = await getTranslations("cardExchange.shop");

  return (
    <div className="min-h-screen bg-gray-900 p-4 sm:p-6 lg:p-8">
      <div className="mx-auto max-w-4xl">
        <Link
          href={`/collection/${streamer.id}`}
          className="text-sm text-purple-300 hover:text-purple-200 hover:underline"
        >
          {t("backToCollection")}
        </Link>
        <h1 className="mt-3 break-words text-2xl font-bold text-white">
          {t("title", { streamerName: streamer.twitch_display_name })}
        </h1>
        <p className="mb-6 mt-2 text-sm text-gray-400">{t("description")}</p>
        <CardExchangeShop streamerId={streamer.id} />
      </div>
    </div>
  );
}
