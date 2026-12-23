import Image from "next/image";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

import DirectOfferForm from "@/components/DirectOfferForm";
import DirectOfferPartnerLabel from "@/components/DirectOfferPartnerLabel";
import TradeCardSummary from "@/components/TradeCardSummary";
import TradeGuideLink from "@/components/TradeGuideLink";
import { logger } from "@/lib/logger";
import { getSession } from "@/lib/session";
import { DIRECT_OFFERS_HUB_PATH, directOfferPath, tradeLoginHref } from "@/lib/trade-client";
import { loadDirectOfferFlow, type DirectOfferFlow } from "@/lib/trade-direct-offers";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

const TILE_CLASS =
  "block h-full min-w-0 rounded-xl border border-gray-700 bg-gray-800 p-3 transition-colors hover:border-purple-400 hover:bg-gray-700";
const LINK_CLASS = "text-sm text-purple-300 transition-colors hover:text-purple-200";
const NOTICE_CLASS = "rounded-xl bg-gray-800 p-6 text-center text-gray-300";
/** ページ番号の上限。相手の検索は1枚につき最大200人なので、これより先は常に空。 */
const MAX_PAGE = 10;

const single = (value: string | string[] | undefined) =>
  typeof value === "string" && value.length > 0 ? value : null;

/**
 * オファーを送る画面（20261224010000）。ログイン必須。
 *
 *   1. 欲しいカード  ?card=<cardId>
 *   2. 相手          &to=<暗号化した参照>（&page= で一覧を送る）
 *   3. 候補を選んで送信（<DirectOfferForm>）
 *
 * /trade/new と同じく、各段階をリンクで進める。URL の値は信用せず、card は選択肢に
 * あるものだけ、to は復号できて今も持っている相手だけを受け付け、違えばその段階に戻す。
 * 見せてよい範囲へのマスクは loadDirectOfferFlow が済ませている。
 */
export default async function DirectOfferPage({
  params,
  searchParams,
}: {
  params: Promise<{ streamerId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [{ streamerId: rawStreamerId }, query, session] = await Promise.all([
    params,
    searchParams,
    getSession(),
  ]);
  const streamerId = normalizeCanonicalUuid(rawStreamerId);
  if (!streamerId) notFound();
  const rawCard = single(query.card);
  const wantedCardId = rawCard ? normalizeCanonicalUuid(rawCard) : null;
  // 相手の参照は本人にしか復号できず短命なので、ログインの戻り先には含めない。
  if (!session) redirect(tradeLoginHref(directOfferPath(streamerId, { card: wantedCardId })));

  const holderRef = single(query.to);
  const rawPage = Number(single(query.page) ?? "1");
  const page = Number.isInteger(rawPage) ? Math.min(Math.max(rawPage, 1), MAX_PAGE) : 1;

  const [t, tTrade, tGuide, flow] = await Promise.all([
    getTranslations("directOffers"),
    getTranslations("trade"),
    getTranslations("tradeGuidePage"),
    loadDirectOfferFlow({
      twitchUserId: session.twitchUserId,
      streamerId,
      wantedCardId,
      holderRef,
      page,
    }).catch((error: unknown): "error" => {
      logger.warn("Direct offer page data failed; showing the retry state", {
        error: error instanceof Error ? error.message : String(error),
      });
      return "error";
    }),
  ]);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Link href={DIRECT_OFFERS_HUB_PATH} className={LINK_CLASS}>
          ← {t("backToHub")}
        </Link>
        <TradeGuideLink label={tGuide("entryLink")} />
      </div>
      <h1 className="mt-3 mb-4 text-2xl font-bold text-white">{t("createTitle")}</h1>
      {flow === "error" ? (
        <p role="alert" className="rounded-xl bg-red-900/40 p-4 text-sm text-red-200">
          {t("loadError")}
        </p>
      ) : flow === null ? (
        <p className={NOTICE_CLASS}>{t("collectionUnavailable")}</p>
      ) : (
        renderSteps(flow)
      )}
    </>
  );

  // 描画中に毎回作られるコンポーネントにしないため、ただの関数として呼ぶ。
  function renderSteps(flow: DirectOfferFlow) {
    const { streamer, wanted, holders, target } = flow;
    return (
      <>
        <div className="mb-6 flex flex-col gap-3">
          <SummaryRow
            label={t("stepCollection")}
            changeHref={DIRECT_OFFERS_HUB_PATH}
            changeLabel={tTrade("createFlowChange")}
          >
            {streamer.profileImageUrl && (
              // unoptimized: Twitch CDN のアイコン（ボードの見出しと同じ）。
              <Image
                src={streamer.profileImageUrl}
                alt=""
                width={24}
                height={24}
                className="h-6 w-6 shrink-0 rounded-full"
                unoptimized
              />
            )}
            <span className="min-w-0 break-words font-semibold text-white">{streamer.displayName}</span>
          </SummaryRow>
          {wanted && (
            <SummaryRow
              label={t("stepWanted")}
              changeHref={directOfferPath(streamer.id)}
              changeLabel={tTrade("createFlowChange")}
            >
              <TradeCardSummary card={wanted} />
            </SummaryRow>
          )}
          {wanted && target && (
            <SummaryRow
              label={t("stepPartner")}
              changeHref={directOfferPath(streamer.id, { card: wanted.cardId })}
              changeLabel={tTrade("createFlowChange")}
            >
              <DirectOfferPartnerLabel partner={target.partner} />
            </SummaryRow>
          )}
        </div>

        {!wanted ? (
          <section aria-labelledby="direct-offer-wanted">
            <h2 id="direct-offer-wanted" className="mb-1 text-lg font-semibold text-white">
              {t("wantedTitle")}
            </h2>
            <p className="mb-3 text-sm text-gray-400">{t("wantedHelp")}</p>
            {flow.wantedCards.length === 0 ? (
              <p className={NOTICE_CLASS}>{t("wantedEmpty")}</p>
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {flow.wantedCards.map(({ card, owned }) => (
                  <li key={card.cardId}>
                    <Link
                      href={directOfferPath(streamer.id, { card: card.cardId })}
                      // カードの数だけ先読みすると、そのたびに相手の検索が走るため止める。
                      prefetch={false}
                      className={TILE_CLASS}
                    >
                      <TradeCardSummary card={card} />
                      {owned && (
                        <span className="mt-2 inline-block text-xs text-gray-400">
                          {t("ownedBadge")}
                        </span>
                      )}
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : target ? (
          <>
            <section aria-labelledby="direct-offer-held" className="mb-8">
              <h2 id="direct-offer-held" className="mb-1 text-lg font-semibold text-white">
                {t("heldTitle")}
              </h2>
              {!target.partner && (
                <p className="mb-3 text-sm text-gray-400">{t("heldPartial")}</p>
              )}
              <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {target.heldCards.map((card) => (
                  <li key={card.cardId} className="rounded-xl bg-gray-800 p-3">
                    <TradeCardSummary card={card} />
                  </li>
                ))}
              </ul>
            </section>
            <DirectOfferForm
              // 相手・カードが変わったら選択を引き継がない。
              key={`${wanted.cardId}:${target.ref}`}
              holderRef={target.ref}
              wantedCardId={wanted.cardId!}
              candidates={target.candidates}
            />
          </>
        ) : (
          <section aria-labelledby="direct-offer-holders">
            <h2 id="direct-offer-holders" className="mb-1 text-lg font-semibold text-white">
              {t("holdersTitle")}
            </h2>
            {holderRef && (
              // to があるのに相手が決まらなかった = 参照の失効か、相手が手放した。
              <p role="status" className="mb-3 text-sm text-amber-200">
                {t("holderGone")}
              </p>
            )}
            <p className="mb-3 text-sm text-gray-400">{t("holdersHelp")}</p>
            {!holders || holders.items.length === 0 ? (
              <p className={NOTICE_CLASS}>{t("holdersEmpty")}</p>
            ) : (
              <ul className="grid gap-3 lg:grid-cols-2">
                {holders.items.map((holder) => (
                  <li key={holder.ref}>
                    <Link
                      href={directOfferPath(streamer.id, { card: wanted.cardId, to: holder.ref })}
                      prefetch={false}
                      className={TILE_CLASS}
                    >
                      <DirectOfferPartnerLabel partner={holder.partner} />
                      <span className="mt-3 mb-2 block text-xs text-gray-400">
                        {t("holderCardsLabel")}
                      </span>
                      <span className="grid gap-2 sm:grid-cols-2">
                        {holder.cards.map((card) => (
                          <TradeCardSummary key={card.cardId} card={card} />
                        ))}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
            {holders && (holders.page > 1 || holders.hasMore) && (
              <nav aria-label={t("holdersPager")} className="mt-4 flex justify-between gap-3">
                {holders.page > 1 ? (
                  <Link
                    href={directOfferPath(streamer.id, {
                      card: wanted.cardId,
                      page: holders.page - 1,
                    })}
                    className={LINK_CLASS}
                  >
                    ← {t("previousPage")}
                  </Link>
                ) : (
                  <span />
                )}
                {holders.hasMore && holders.page < MAX_PAGE && (
                  <Link
                    href={directOfferPath(streamer.id, {
                      card: wanted.cardId,
                      page: holders.page + 1,
                    })}
                    className={LINK_CLASS}
                  >
                    {t("nextPage")} →
                  </Link>
                )}
              </nav>
            )}
          </section>
        )}
      </>
    );
  }
}

/** 選び終えた段階の1行（/trade/new の SummaryRow と同じ役割で、中身にカードも置ける）。 */
function SummaryRow({
  label,
  changeHref,
  changeLabel,
  children,
}: {
  label: string;
  changeHref: string;
  changeLabel: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
      <span className="shrink-0 whitespace-nowrap text-gray-400">{label}</span>
      {children}
      <Link href={changeHref} className="shrink-0 whitespace-nowrap text-sm text-purple-300 hover:text-purple-200">
        {changeLabel}
      </Link>
    </div>
  );
}
