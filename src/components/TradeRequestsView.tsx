"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import type { TradeRequestDto, TradeRequestProposalDto } from "@/lib/trade-requests";
import {
  formatTradeDateTime,
  postTradeJson,
  tradeErrorMessageKey,
  tradeRequestDetailPath,
} from "@/lib/trade-client";
import TradeCardSummary from "./TradeCardSummary";
import { useLocale } from "next-intl";

const LINK_BUTTON =
  "inline-flex items-center justify-center rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-purple-700";
const SECONDARY_BUTTON =
  "inline-flex items-center justify-center rounded-lg bg-gray-700 px-3 py-1.5 text-xs text-white hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50";

function requestStatusKey(status: TradeRequestDto["status"]): string {
  switch (status) {
    case "completed":
      return "requestStatusCompleted";
    case "cancelled":
      return "requestStatusCancelled";
    default:
      return "requestStatusOpen";
  }
}

function proposalStatusKey(status: TradeRequestProposalDto["status"]): string {
  switch (status) {
    case "won":
      return "requestProposalStatusWon";
    case "lost":
      return "requestProposalStatusLost";
    case "withdrawn":
      return "requestProposalStatusWithdrawn";
    case "cancelled":
      return "requestProposalStatusCancelled";
    default:
      return "requestProposalStatusActive";
  }
}

/**
 * トレードハブの「募集」タブ。公開中の募集一覧と、自分の募集・提案を表示する。
 * キャンセル・取り下げはここから実行でき、成功後は router.refresh() で
 * サーバー描画の一覧を取り直す。
 */
export default function TradeRequestsView({
  openRequests,
  page,
  hasMore,
  myRequests,
  myProposals,
}: {
  openRequests: TradeRequestDto[];
  /** 公開中の募集一覧の現在ページ（1始まり）。自分の募集・提案はページ送りしない。 */
  page: number;
  hasMore: boolean;
  myRequests: TradeRequestDto[];
  myProposals: TradeRequestProposalDto[];
}) {
  const t = useTranslations("trade");
  const locale = useLocale();
  const router = useRouter();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const runAction = async (key: string, url: string, confirmMessage: string) => {
    if (busyKey !== null) return;
    if (!window.confirm(confirmMessage)) return;
    setBusyKey(key);
    setErrorText(null);
    const result = await postTradeJson<{ success: true }>(url, {});
    if (result.ok) {
      router.refresh();
      setBusyKey(null);
      return;
    }
    setErrorText(
      result.maintenanceMessage
        ?? t(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
    );
    setBusyKey(null);
  };

  const renderRequestCard = (request: TradeRequestDto, mine: boolean) => (
    <li key={request.id} className="rounded-xl bg-gray-800 p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1">
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <span className="rounded bg-gray-700 px-2 py-0.5 text-gray-200">
              {t(request.mode === "choice" ? "requestModeChoiceBadge" : "requestModeOpenBadge")}
            </span>
            <span className="rounded border border-gray-600 px-2 py-0.5 text-gray-300">
              {t(requestStatusKey(request.status))}
            </span>
            {request.isOwnRequest && (
              <span className="rounded border border-purple-500 px-2 py-0.5 text-purple-200">
                {t("requestOwnBadge")}
              </span>
            )}
          </div>
          <TradeCardSummary
            card={request.wantedCard}
            label={t("requestWantedLabel")}
            streamer={request.wantedStreamer}
            ownedCount={!mine && !request.isOwnRequest ? request.wantedOwnedCount : undefined}
          />
          {request.mode === "choice" && request.choices.length > 0 && (
            <div className="mt-3">
              <p className="mb-1 text-xs font-semibold text-gray-400">{t("requestChoicesLabel")}</p>
              <ul className="flex flex-col gap-2">
                {request.choices.map((choice) => (
                  <li key={choice.position}>
                    <TradeCardSummary card={choice.card} quantity={choice.quantity} />
                  </li>
                ))}
              </ul>
            </div>
          )}
          <p className="mt-3 text-xs text-gray-400">
            {t("offeredByLabel", { name: request.requester?.twitchDisplayName ?? t("unknownUser") })}
            {" · "}
            <time dateTime={request.createdAt}>
              {formatTradeDateTime(request.createdAt, locale)}
            </time>
          </p>
        </div>
        <div className="flex shrink-0 flex-col items-stretch gap-2 sm:items-end">
          <Link href={tradeRequestDetailPath(request.id)} className={LINK_BUTTON}>
            {t("requestDetailLink")}
          </Link>
          {mine && request.isOwnRequest && request.status === "open" && (
            <button
              type="button"
              disabled={busyKey !== null}
              aria-busy={busyKey === `request:${request.id}`}
              onClick={() =>
                void runAction(
                  `request:${request.id}`,
                  `/api/trades/requests/${request.id}/cancel`,
                  t("requestCancelConfirm"),
                )
              }
              className={SECONDARY_BUTTON}
            >
              {busyKey === `request:${request.id}`
                ? t("requestCancelling")
                : t("requestCancelButton")}
            </button>
          )}
        </div>
      </div>
    </li>
  );

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-gray-300">{t("requestsHelp")}</p>
        <Link href="/trade/new?kind=request" className={LINK_BUTTON}>
          {t("requestCreateButton")}
        </Link>
      </div>

      {errorText && (
        <p role="alert" className="rounded-lg bg-red-900/40 p-3 text-sm text-red-200">
          {errorText}
        </p>
      )}

      <section aria-labelledby="trade-requests-open-heading">
        <h2 id="trade-requests-open-heading" className="mb-3 text-xl font-semibold text-white">
          {t("requestsTitle")}
        </h2>
        {openRequests.length === 0 ? (
          <p className="rounded-xl bg-gray-800 p-6 text-center text-sm text-gray-400">
            {t("requestsEmpty")}
          </p>
        ) : (
          <ul className="flex flex-col gap-3">
            {openRequests.map((request) => renderRequestCard(request, false))}
          </ul>
        )}
        {/* 一覧が空でも page > 1 なら戻るリンクを出す（表示中に募集が減った場合の行き止まり防止）。 */}
        {(page > 1 || hasMore) && (
          <nav aria-label={t("requestsPager")} className="mt-4 flex justify-between gap-3">
            {page > 1 ? (
              <Link href={`/trade?tab=requests&page=${page - 1}`} className={LINK_BUTTON}>
                ← {t("requestsPreviousPage")}
              </Link>
            ) : (
              <span />
            )}
            {hasMore && (
              <Link href={`/trade?tab=requests&page=${page + 1}`} className={LINK_BUTTON}>
                {t("requestsNextPage")} →
              </Link>
            )}
          </nav>
        )}
      </section>

      <section aria-labelledby="trade-requests-mine-heading">
        <h2 id="trade-requests-mine-heading" className="mb-3 text-xl font-semibold text-white">
          {t("myRequestsTitle")}
        </h2>
        {myRequests.length === 0 && myProposals.length === 0 ? (
          <p className="rounded-xl bg-gray-800 p-6 text-center text-sm text-gray-400">
            {t("myRequestsEmpty")}
          </p>
        ) : (
          <div className="flex flex-col gap-5">
            {myRequests.length > 0 && (
              <ul className="flex flex-col gap-3">
                {myRequests.map((request) => renderRequestCard(request, true))}
              </ul>
            )}
            {myProposals.length > 0 && (
              <div>
                <h3 className="mb-2 text-base font-semibold text-white">
                  {t("myProposalsTitle")}
                </h3>
                <ul className="flex flex-col gap-3">
                  {myProposals.map((proposal) => (
                    <li key={proposal.id} className="rounded-xl bg-gray-800 p-4">
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="min-w-0 flex-1">
                          <span className="mb-2 inline-block rounded border border-gray-600 px-2 py-0.5 text-xs text-gray-300">
                            {t(proposalStatusKey(proposal.status))}
                          </span>
                          <TradeCardSummary
                            card={proposal.offeredCard}
                            label={t("requestProposalOfferedLabel")}
                          />
                          <div className="mt-2">
                            <TradeCardSummary
                              card={proposal.wantedCard}
                              label={t("requestProposalWantedLabel")}
                            />
                          </div>
                          <p className="mt-3 text-xs text-gray-400">
                            <time dateTime={proposal.createdAt}>
                              {formatTradeDateTime(proposal.createdAt, locale)}
                            </time>
                          </p>
                        </div>
                        <div className="flex shrink-0 flex-col items-stretch gap-2 sm:items-end">
                          <Link
                            href={tradeRequestDetailPath(proposal.requestId)}
                            className={LINK_BUTTON}
                          >
                            {t("requestDetailLink")}
                          </Link>
                          {proposal.status === "active" && (
                            <button
                              type="button"
                              disabled={busyKey !== null}
                              aria-busy={busyKey === `proposal:${proposal.id}`}
                              onClick={() =>
                                void runAction(
                                  `proposal:${proposal.id}`,
                                  `/api/trades/requests/${proposal.requestId}/proposals/${proposal.id}/withdraw`,
                                  t("requestProposalWithdrawConfirm"),
                                )
                              }
                              className={SECONDARY_BUTTON}
                            >
                              {busyKey === `proposal:${proposal.id}`
                                ? t("requestProposalWithdrawing")
                                : t("requestProposalWithdrawButton")}
                            </button>
                          )}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
