import type { Metadata } from "next";
import { getTranslations } from "next-intl/server";
import { findBotLinkStreamer } from "@/lib/twitch/bot-link";
import StartBotLinkButton from "./StartBotLinkButton";

export const metadata: Metadata = {
  title: "TwiCa",
  // URL に1回限りのトークンが入るため、外部へ Referer を送らず検索にも載せない。
  // no-referrer は開始 API の Origin 検証に影響し得るため、自サイト内だけに送る same-origin にする
  referrer: "same-origin",
  robots: { index: false, follow: false },
};

const RETRYABLE_RESULTS = ["cancelled", "same_account", "failed"] as const;

/**
 * 配信者が発行した連携リンクの着地点（別ブラウザで開く。TwiCa のログインは不要）。
 * 開いただけで Twitch へ飛ばさず、誰のチャットに使われるかを先に見せる。第三者が
 * 送りつけたリンクで、気付かないまま許可してしまうのを防ぐため。
 */
export default async function BotLinkPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string | string[]; result?: string | string[] }>;
}) {
  const { token, result } = await searchParams;
  const t = await getTranslations("botLinkPage");
  const done = result === "done";
  const streamer = !done && typeof token === "string" ? await findBotLinkStreamer(token) : null;
  const retryResult = RETRYABLE_RESULTS.find((value) => value === result);

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-900 px-4">
      <div className="w-full max-w-md rounded-lg bg-gray-800 p-6 text-white">
        <h1 className="mb-4 text-xl font-bold">{t("title")}</h1>
        {done ? (
          <p>{t("done")}</p>
        ) : streamer && typeof token === "string" ? (
          <>
            {retryResult && (
              <p role="alert" className="mb-4 text-sm text-red-400">{t(`results.${retryResult}`)}</p>
            )}
            <p className="mb-3">{t("description", { name: streamer.name })}</p>
            <p className="mb-3 text-sm text-gray-300">{t("switchHint")}</p>
            <p className="mb-5 text-sm text-yellow-400">{t("warning")}</p>
            <StartBotLinkButton token={token} label={t("start")} errorLabel={t("startFailed")} />
          </>
        ) : (
          <p>{t("expired")}</p>
        )}
      </div>
    </main>
  );
}
