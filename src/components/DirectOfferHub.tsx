import Image from "next/image";
import Link from "next/link";
import { getTranslations } from "next-intl/server";

import DirectOfferList from "@/components/DirectOfferList";
import { DirectOfferNameSetting } from "@/components/DirectOfferSettings";
import { DIRECT_OFFERS_HUB_PATH, directOfferPath } from "@/lib/trade-client";
import type { DirectOfferHubData } from "@/lib/trade-page-data";

const HEADING_CLASS = "mb-4 text-xl font-semibold text-white";

/** ハブの「オファー」タブの中身。data が null のときは取得失敗（再読み込みを促す）。 */
export default async function DirectOfferHub({
  data,
  canUseStreamerFeatures,
}: {
  data: DirectOfferHubData | null;
  /** 設定欄（/dashboard/account の配信者向け部分）を開ける人か。 */
  canUseStreamerFeatures: boolean;
}) {
  const [t, tTrade] = await Promise.all([
    getTranslations("directOffers"),
    getTranslations("trade"),
  ]);
  if (!data) {
    return (
      <div
        role="alert"
        className="flex flex-col items-center gap-3 rounded-xl bg-red-900/40 p-4 text-sm text-red-200 sm:flex-row sm:justify-between"
      >
        <span>{t("loadError")}</span>
        <Link
          href={DIRECT_OFFERS_HUB_PATH}
          className="shrink-0 rounded-lg bg-gray-700 px-4 py-2 text-white hover:bg-gray-600"
        >
          {tTrade("retryButton")}
        </Link>
      </div>
    );
  }
  const showOwnSettingsLink = canUseStreamerFeatures && data.ownChannelDisabled;
  return (
    <div className="flex flex-col gap-10">
      <section aria-labelledby="direct-offer-received">
        <h2 id="direct-offer-received" className={HEADING_CLASS}>
          {t("hub.receivedTitle")}
        </h2>
        <DirectOfferList offers={data.received} emptyText={t("hub.receivedEmpty")} />
      </section>

      <section aria-labelledby="direct-offer-collections">
        <h2 id="direct-offer-collections" className="mb-1 text-xl font-semibold text-white">
          {t("hub.collectionsTitle")}
        </h2>
        <p className="mb-4 text-sm text-gray-400">{t("hub.collectionsHelp")}</p>
        {data.collections.length === 0 ? (
          <p className="rounded-xl bg-gray-800 p-6 text-center text-gray-300">
            {t("hub.collectionsEmpty")}
          </p>
        ) : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {data.collections.map((streamer) => (
              <li key={streamer.id}>
                <Link
                  href={directOfferPath(streamer.id)}
                  prefetch={false}
                  className="flex items-center gap-3 rounded-xl bg-gray-800 p-4 transition-colors hover:bg-gray-700"
                >
                  {streamer.profileImageUrl && (
                    // unoptimized: Twitch CDN のアイコン（交換所タブと同じ）。
                    <Image
                      src={streamer.profileImageUrl}
                      alt=""
                      width={40}
                      height={40}
                      className="h-10 w-10 shrink-0 rounded-full"
                      unoptimized
                    />
                  )}
                  <span className="min-w-0 break-words font-semibold text-white">
                    {streamer.displayName}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {/* オフのコレクションの注記。主な操作の邪魔をしないよう、一覧の下に小さく出す。 */}
        {(data.hasDisabled || showOwnSettingsLink) && (
          <p className="mt-3 text-xs text-gray-500">
            {t("hub.disabledNote")}
            {showOwnSettingsLink && (
              <>
                {" "}
                <Link
                  href="/dashboard/account"
                  className="text-purple-300 underline hover:text-purple-200"
                >
                  {t("hub.ownSettingsLink")}
                </Link>
              </>
            )}
          </p>
        )}
      </section>

      <section aria-labelledby="direct-offer-sent">
        <h2 id="direct-offer-sent" className={HEADING_CLASS}>
          {t("hub.sentTitle")}
        </h2>
        <DirectOfferList offers={data.sent} emptyText={t("hub.sentEmpty")} />
      </section>

      <DirectOfferNameSetting initialShowName={data.showName} />
    </div>
  );
}
