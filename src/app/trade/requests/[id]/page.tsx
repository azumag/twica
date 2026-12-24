import { notFound } from "next/navigation";
import { getTranslations } from "next-intl/server";

import TradeRequestDetailView from "@/components/TradeRequestDetailView";
import TradeGuideLink from "@/components/TradeGuideLink";
import { getSession } from "@/lib/session";
import { tradeLoginHref } from "@/lib/trade-client";
import { getTradeRequestDetail } from "@/lib/trade-requests";
import { loadTradeRequestProposalCatalog } from "@/lib/trade-request-page-data";
import { normalizeCanonicalUuid } from "@/lib/uuid-validation";

type Params = Promise<{ id: string }>;

/**
 * トレード募集の詳細 /trade/requests/[id]。
 * 表示可否（公開条件・当事者）はサービス層の getTradeRequestDetail が
 * 判定し、見えない募集は投稿・閲覧者どちらにも 404 にする。
 */
export default async function TradeRequestDetailPage({ params }: { params: Params }) {
  const { id: rawId } = await params;
  const id = normalizeCanonicalUuid(rawId);
  if (!id) notFound();

  const [session, t, tGuide] = await Promise.all([
    getSession(),
    getTranslations("trade"),
    getTranslations("tradeGuidePage"),
  ]);
  const detail = await getTradeRequestDetail({
    requestId: id,
    twitchUserId: session?.twitchUserId,
  });
  if (!detail) notFound();

  const isLoggedIn = Boolean(session);
  const canPropose =
    isLoggedIn
    && detail.request.status === "open"
    && detail.request.mode === "open"
    && detail.request.isOwnRequest !== true
    && detail.request.canAccept === "yes";
  const proposalCatalog = canPropose && session
    ? await loadTradeRequestProposalCatalog({
        twitchUserId: session.twitchUserId,
        request: detail.request,
      })
    : null;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span className="text-sm text-gray-400">
          {t(detail.request.mode === "choice" ? "candidatesDetailTitle" : "requestDetailTitle")}
        </span>
        <TradeGuideLink label={tGuide("entryLink")} />
      </div>
      <TradeRequestDetailView
        detail={detail}
        isLoggedIn={isLoggedIn}
        loginHref={tradeLoginHref(`/trade/requests/${id}`)}
        proposalCatalog={proposalCatalog}
      />
    </>
  );
}
