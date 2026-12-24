"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import type {
  TradeCardSnapshot,
  TradeStreamerSummary,
  TradeCanAccept,
  TradeWantedOption,
} from "@/lib/trade";
import type { WantableCard } from "@/lib/trade";
import { postTradeJson, tradeErrorMessageKey } from "@/lib/trade-client";
import type {
  TradeRequestDetailLike,
  TradeRequestProposalDto,
} from "@/lib/trade-requests";
import TradeAcceptModal from "./TradeAcceptModal";
import TradeCardSummary from "./TradeCardSummary";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";
import { useTradeCardLabel } from "@/lib/trade-card-label";
import { clearTradeListCache } from "@/lib/use-trade-list";

export type TradeRequestProposalCatalogEntry = {
  streamer: TradeStreamerSummary;
  cards: WantableCard[];
};

const PRIMARY_BUTTON =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50";
const SECONDARY_BUTTON =
  "inline-flex items-center justify-center gap-2 rounded-lg bg-gray-700 px-4 py-2 text-sm text-white hover:bg-gray-600 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50";
const SELECT_CLASS =
  "w-full rounded-lg border border-gray-600 bg-gray-700 px-3 py-2 text-sm text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400";
const CHOICE_BUTTON =
  "flex w-full min-w-0 items-center gap-3 rounded-xl border p-3 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-400 disabled:cursor-not-allowed disabled:opacity-50";

function acceptStateMessageKey(state: TradeCanAccept | undefined): string | null {
  switch (state) {
    case "not_owned":
      return "acceptButtonNotOwned";
    case "all_listed":
      return "acceptButtonAllListed";
    case "not_enough":
      return "acceptButtonNotEnough";
    default:
      return null;
  }
}

function requestStatusKey(status: TradeRequestDetailLike["request"]["status"]): string {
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

export default function TradeRequestDetailView({
  detail,
  isLoggedIn,
  loginHref,
  proposalCatalog,
}: {
  detail: TradeRequestDetailLike;
  isLoggedIn: boolean;
  loginHref: string;
  /** open 募集で提案できる場合だけ渡されるカードカタログ。 */
  proposalCatalog: TradeRequestProposalCatalogEntry[] | null;
}) {
  const t = useTranslations("trade");
  const router = useRouter();
  const cardLabel = useTradeCardLabel();
  const { mode: maintenanceMode } = useMaintenanceStatus();
  const writeBlocked = maintenanceMode !== "off";
  const { request, proposals } = detail;
  const isOwnRequest = request.isOwnRequest === true;
  const isOpen = request.status === "open";
  const isChoice = request.mode === "choice";
  const isOpenMode = request.mode === "open";
  // 欲しいカードを複数挙げた候補つき出品だけ、サーバーが2種類以上を返す。
  // 1種類しかない出品は従来どおり wantedCard だけを使う。
  const wantedOptions =
    request.wantedOptions && request.wantedOptions.length > 1 ? request.wantedOptions : null;
  const acceptableWantedOptions =
    wantedOptions?.filter((option) => option.canAccept === "yes") ?? [];

  const [selectedPosition, setSelectedPosition] = useState<number | null>(
    isChoice && !isOwnRequest && request.canAccept === "yes" ? request.choices[0]?.position ?? null : null,
  );
  // 複数挙げた欲しいカードのうち、応じる人が渡す1種類。渡せるものが1種類だけなら
  // 自動で選び、複数あるときは取り違えないよう明示的に選んでもらう。
  const [selectedWantedCardId, setSelectedWantedCardId] = useState<string | null>(() =>
    acceptableWantedOptions.length === 1 ? acceptableWantedOptions[0]!.cardId : null,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const [accepting, setAccepting] = useState<
    | {
        kind: "choice";
        position: number;
        giveCardId: string | null;
        giveCard: TradeCardSnapshot;
        giveOwnedCount: number | undefined;
        requestId: string;
        actionKey: string;
      }
    | { kind: "proposal"; proposal: TradeRequestProposalDto; requestId: string; actionKey: string }
    | null
  >(null);
  // モーダルを閉じて開き直しても、同じ操作の冪等キーを再利用する
  // （応答が失われた後の再試行をサーバーが成功として返せるように）。
  const actionRequestIdsRef = useRef(new Map<string, string>());
  const requestIdForAction = (actionKey: string) => {
    let id = actionRequestIdsRef.current.get(actionKey);
    if (!id) {
      id = crypto.randomUUID();
      actionRequestIdsRef.current.set(actionKey, id);
    }
    return id;
  };

  // 提案フォーム
  const catalog = proposalCatalog ?? [];
  const [catalogStreamerId, setCatalogStreamerId] = useState<string>(catalog[0]?.streamer.id ?? "");
  const activeCatalogEntry =
    catalog.find((entry) => entry.streamer.id === catalogStreamerId) ?? catalog[0] ?? null;
  const [proposalWantedCardId, setProposalWantedCardId] = useState("");
  const proposalRequestRef = useRef<{ key: string; id: string } | null>(null);
  const proposalStreamer = activeCatalogEntry?.streamer ?? null;
  const proposalCards = activeCatalogEntry?.cards ?? [];
  const proposalWantedSelected = proposalCards.some((card) => card.cardId === proposalWantedCardId);
  const myProposals = proposals.filter((proposal) => proposal.isOwnProposal === true);
  const activeOwnProposal = myProposals.find((proposal) => proposal.status === "active") ?? null;
  const showsActiveOwnProposal = isOpen && activeOwnProposal !== null;
  const secondaryProposals = myProposals.filter(
    (proposal) =>
      !(showsActiveOwnProposal && activeOwnProposal && proposal.id === activeOwnProposal.id),
  );

  const runAction = async (key: string, url: string, confirmMessage: string) => {
    if (busy !== null) return;
    if (!window.confirm(confirmMessage)) return;
    setBusy(key);
    setErrorText(null);
    setNoticeText(null);
    const result = await postTradeJson<{ success: true }>(url, {});
    if (result.ok) {
      // 候補つき出品は出品一覧・マイトレードにも出るので、取り消し後に古い行を残さない。
      clearTradeListCache();
      router.refresh();
      setBusy(null);
      return;
    }
    setErrorText(
      result.maintenanceMessage
        ?? t(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
    );
    setBusy(null);
  };

  const submitProposal = async () => {
    if (busy !== null || !proposalWantedSelected) return;
    const key = `${request.id}:${proposalWantedCardId}`;
    if (proposalRequestRef.current?.key !== key) {
      proposalRequestRef.current = { key, id: crypto.randomUUID() };
    }
    setBusy("proposal");
    setErrorText(null);
    setNoticeText(null);
    const result = await postTradeJson<{ success: true; proposalId: string }>(
      `/api/trades/requests/${request.id}/proposals`,
      { wantedCardId: proposalWantedCardId, requestId: proposalRequestRef.current.id },
    );
    if (result.ok) {
      // 成功後は同じカードを再提案するときに新しい冪等キーを使う
      // （取り下げ後に同じキーを送ると withdrawn 行のリプレイが返る）。
      proposalRequestRef.current = null;
      setNoticeText(t("requestProposalCreated"));
      setProposalWantedCardId("");
      router.refresh();
      setBusy(null);
      return;
    }
    setErrorText(
      result.maintenanceMessage
        ?? t(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
    );
    setBusy(null);
  };

  const closeAccept = ({ refetch }: { refetch: boolean }) => {
    setAccepting(null);
    if (refetch) {
      router.refresh();
    }
  };

  const syntheticOffer = (
    receive: TradeCardSnapshot,
    receiveCardId: string | null,
    receiveQuantity: number,
    give: TradeCardSnapshot,
    giveCardId: string | null,
    giveOwnedCount: number | undefined,
  ) => ({
    id: request.id,
    offeredCardId: receiveCardId,
    offeredStreamerId: request.offeredStreamerId ?? request.wantedStreamerId,
    wantedCardId: giveCardId,
    wantedStreamerId: request.wantedStreamerId,
    offeredQuantity: receiveQuantity,
    wantedQuantity: 1,
    offeredCard: receive,
    wantedCard: give,
    isCrossChannel: request.offeredStreamerId !== null && request.offeredStreamerId !== request.wantedStreamerId,
    status: "open",
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
    completedAt: null,
    offerer: request.requester,
    acceptedBy: null,
    offeredStreamer: request.offeredStreamer ?? request.wantedStreamer,
    wantedStreamer: request.wantedStreamer,
    isOwnOffer: false,
    canAccept: "yes" as const,
    wantedOwnedCount: giveOwnedCount,
  });

  const selectedChoice =
    selectedPosition !== null
      ? request.choices.find((choice) => choice.position === selectedPosition) ?? null
      : null;
  const selectedWantedOption =
    wantedOptions
      ? wantedOptions.find(
          (option) => option.cardId === selectedWantedCardId && option.canAccept === "yes",
        ) ?? null
      : null;
  const singleGiveOption: TradeWantedOption = {
    cardId: request.wantedCardId,
    card: request.wantedCard,
    canAccept: request.canAccept,
    ownedCount: request.wantedOwnedCount,
  };
  const giveOption = wantedOptions ? selectedWantedOption : singleGiveOption;
  const canChooseWantedOption =
    isChoice && isOpen && isLoggedIn && !isOwnRequest && acceptableWantedOptions.length > 0;
  const canSubmitChoice =
    isChoice
    && isOpen
    && isLoggedIn
    && !isOwnRequest
    && request.canAccept === "yes"
    && selectedChoice !== null
    && giveOption !== null
    && giveOption.cardId !== null;

  const modal = (() => {
    if (!accepting) return null;
    if (accepting.kind === "choice" && selectedChoice) {
      return (
        <TradeAcceptModal
          offer={syntheticOffer(
            selectedChoice.card,
            selectedChoice.cardId,
            selectedChoice.quantity,
            accepting.giveCard,
            accepting.giveCardId,
            accepting.giveOwnedCount,
          )}
          requestId={accepting.requestId}
          writeBlocked={writeBlocked}
          submitUrl={`/api/trades/requests/${request.id}/accept`}
          submitBody={(requestId) => ({
            requestId,
            chosenPosition: accepting.position,
            ...(accepting.giveCardId ? { givenCardId: accepting.giveCardId } : {}),
          })}
          onCompleted={() => {
            clearTradeListCache();
            actionRequestIdsRef.current.delete(accepting.actionKey);
          }}
          onClose={closeAccept}
          successTitle={t("confirmModalSuccess")}
        />
      );
    }
    if (accepting.kind === "proposal") {
      const proposal = accepting.proposal;
      return (
        <TradeAcceptModal
          offer={syntheticOffer(
            proposal.offeredCard,
            proposal.offeredCardId,
            1,
            proposal.wantedCard,
            proposal.wantedCardId,
            proposal.wantedOwnedCount,
          )}
          requestId={accepting.requestId}
          writeBlocked={writeBlocked}
          submitUrl={`/api/trades/requests/${request.id}/proposals/${proposal.id}/accept`}
          submitBody={(requestId) => ({ requestId })}
          onCompleted={() => {
            clearTradeListCache();
            actionRequestIdsRef.current.delete(accepting.actionKey);
          }}
          onClose={closeAccept}
          successTitle={t("confirmModalSuccess")}
        />
      );
    }
    return null;
  })();

  const proposalFormVisible =
    isOpen
    && isOpenMode
    && isLoggedIn
    && !isOwnRequest
    && request.canAccept === "yes"
    && proposalCatalog !== null
    && activeOwnProposal === null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <Link
          // 候補つき（choice）は出品の一種として「トレード」タブに並ぶ。
          href={isChoice ? "/trade" : "/trade?tab=requests"}
          className="text-sm text-purple-300 transition-colors hover:text-purple-200"
        >
          ← {t(isChoice ? "createFlowBackToHub" : "requestBackToHub")}
        </Link>
      </div>

      <div>
        <h1 className="text-2xl font-bold text-white">
          {t(isChoice ? "candidatesDetailTitle" : "requestDetailTitle")}
        </h1>
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded bg-gray-700 px-2 py-0.5 text-gray-200">
            {t(isChoice ? "candidatesBadge" : "requestModeOpenBadge")}
          </span>
          <span className="rounded border border-gray-600 px-2 py-0.5 text-gray-300">
            {t(isChoice && isOpen ? "myTradesTabOpen" : requestStatusKey(request.status))}
          </span>
        </div>
      </div>

      {noticeText && (
        <p role="status" className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-100">
          {noticeText}
        </p>
      )}
      {errorText && (
        <p role="alert" className="rounded-lg bg-red-900/40 p-3 text-sm text-red-200">
          {errorText}
        </p>
      )}

      <section className="rounded-xl bg-gray-800 p-4">
        <p className="mb-2 text-xs font-semibold text-gray-400">
          {t(wantedOptions ? "requestWantedOptionsTitle" : "requestWantedLabel")} ·{" "}
          {request.requester?.twitchDisplayName ?? t("unknownUser")}
        </p>
        {wantedOptions ? (
          <>
            <p className="mb-3 text-xs text-gray-400">{t("requestWantedOptionsHelp")}</p>
            <ul className="flex flex-col gap-2">
              {wantedOptions.map((option, index) => {
                const unavailableLabel = t(
                  acceptStateMessageKey(option.canAccept) ?? "requestWantedUnavailable",
                );
                if (canChooseWantedOption) {
                  const selected = selectedWantedCardId === option.cardId;
                  const selectable = option.canAccept === "yes" && option.cardId !== null;
                  return (
                    <li key={option.cardId ?? `deleted-${index}`}>
                      <button
                        type="button"
                        aria-pressed={selected}
                        disabled={!selectable || busy !== null}
                        title={selectable ? undefined : unavailableLabel}
                        onClick={() => {
                          setSelectedWantedCardId(option.cardId);
                          setErrorText(null);
                        }}
                        className={`${CHOICE_BUTTON} ${
                          selected
                            ? "border-purple-400 bg-purple-900/30"
                            : "border-gray-700 bg-gray-900/30 hover:border-gray-500"
                        }`}
                      >
                        <span
                          aria-hidden="true"
                          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs ${
                            selected
                              ? "border-purple-300 bg-purple-500 text-white"
                              : "border-gray-500 text-transparent"
                          }`}
                        >
                          ✓
                        </span>
                        <span className="min-w-0 flex-1">
                          <TradeCardSummary
                            card={option.card}
                            deleted={option.cardId === null}
                            streamer={request.wantedStreamer}
                            ownedCount={option.ownedCount}
                          />
                        </span>
                        {!selectable && (
                          <span className="shrink-0 text-xs text-gray-400">
                            {unavailableLabel}
                          </span>
                        )}
                      </button>
                    </li>
                  );
                }
                return (
                  <li key={option.cardId ?? `deleted-${index}`}>
                    <TradeCardSummary
                      card={option.card}
                      deleted={option.cardId === null}
                      streamer={request.wantedStreamer}
                      ownedCount={!isOwnRequest ? option.ownedCount : undefined}
                    />
                  </li>
                );
              })}
            </ul>
            {canChooseWantedOption && selectedWantedOption === null && (
              <p className="mt-3 text-xs text-gray-400">
                {t("requestWantedOptionSelectPrompt")}
              </p>
            )}
          </>
        ) : (
          <TradeCardSummary
            card={request.wantedCard}
            label={t("requestWantedLabel")}
            streamer={request.wantedStreamer}
            ownedCount={!isOwnRequest ? request.wantedOwnedCount : undefined}
          />
        )}
      </section>

      {isChoice && (
        <section aria-labelledby="request-choice-heading" className="rounded-xl bg-gray-800 p-4">
          <h2 id="request-choice-heading" className="mb-1 text-lg font-semibold text-white">
            {t("requestChoicesTitle")}
          </h2>
          <p className="mb-3 text-xs text-gray-400">{t("requestChoicesHelp")}</p>
          <ul className="flex flex-col gap-2">
            {request.choices.map((choice) => {
              const selected = selectedPosition === choice.position;
              const canSelect = isOpen && isLoggedIn && !isOwnRequest && request.canAccept === "yes";
              return (
                <li key={choice.position}>
                  <button
                    type="button"
                    aria-pressed={selected}
                    disabled={!canSelect || busy !== null}
                    onClick={() => {
                      setSelectedPosition(choice.position);
                      setErrorText(null);
                    }}
                    className={`${CHOICE_BUTTON} ${
                      selected ? "border-purple-400 bg-purple-900/30" : "border-gray-700 bg-gray-900/30 hover:border-gray-500"
                    }`}
                  >
                    <span
                      aria-hidden="true"
                      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-xs ${
                        selected ? "border-purple-300 bg-purple-500 text-white" : "border-gray-500 text-transparent"
                      }`}
                    >
                      ✓
                    </span>
                    <span className="min-w-0 flex-1">
                      <TradeCardSummary card={choice.card} quantity={choice.quantity} />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>

          {isOpen && !isOwnRequest && (
            <div className="mt-4 flex flex-col gap-2">
              {!isLoggedIn ? (
                <a href={loginHref} className={PRIMARY_BUTTON}>
                  {t("acceptButtonLoginRequired")}
                </a>
              ) : request.canAccept === "yes" ? (
                <button
                  type="button"
                  disabled={!canSubmitChoice || busy !== null}
                  onClick={() => {
                    if (selectedChoice && giveOption) {
                      const giveCardId = giveOption.cardId;
                      const actionKey = `choice:${selectedChoice.position}:${giveCardId ?? ""}`;
                      setAccepting({
                        kind: "choice",
                        position: selectedChoice.position,
                        giveCardId,
                        giveCard: giveOption.card,
                        giveOwnedCount: giveOption.ownedCount,
                        requestId: requestIdForAction(actionKey),
                        actionKey,
                      });
                    }
                  }}
                  className={PRIMARY_BUTTON}
                >
                  {t("requestAcceptChoiceButton")}
                </button>
              ) : (
                <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-300">
                  {t(acceptStateMessageKey(request.canAccept) ?? "requestWantedUnavailable")}
                </p>
              )}
            </div>
          )}
        </section>
      )}

      {isOpenMode && (
        <section aria-labelledby="request-open-heading" className="rounded-xl bg-gray-800 p-4">
          <h2 id="request-open-heading" className="mb-1 text-lg font-semibold text-white">
            {t("requestOpenProposalsTitle")}
          </h2>
          <p className="mb-3 text-xs text-gray-400">{t("requestOpenProposalsHelp")}</p>

          {isOpen && !isOwnRequest && !isLoggedIn && (
            <a href={loginHref} className={PRIMARY_BUTTON}>
              {t("acceptButtonLoginRequired")}
            </a>
          )}
          {isOpen && !isOwnRequest && isLoggedIn && request.canAccept !== "yes" && (
            <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-300">
              {t(
                request.canAccept === "all_listed"
                  ? "requestProposalAllListed"
                  : "requestProposalNeedCard",
              )}
            </p>
          )}
          {showsActiveOwnProposal && activeOwnProposal && (
            <div className="rounded-lg border border-gray-700 bg-gray-900/30 p-3">
              <p className="mb-2 text-sm font-semibold text-gray-200">
                {t("requestMyProposalTitle")}
              </p>
              <TradeCardSummary card={activeOwnProposal.offeredCard} label={t("requestProposalOfferedLabel")} />
              <div className="mt-2">
                <TradeCardSummary card={activeOwnProposal.wantedCard} label={t("requestProposalWantedLabel")} />
              </div>
              <div className="mt-3 flex justify-end">
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() =>
                    void runAction(
                      "withdraw",
                      `/api/trades/requests/${request.id}/proposals/${activeOwnProposal.id}/withdraw`,
                      t("requestProposalWithdrawConfirm"),
                    )
                  }
                  className={SECONDARY_BUTTON}
                >
                  {busy === "withdraw"
                    ? t("requestProposalWithdrawing")
                    : t("requestProposalWithdrawButton")}
                </button>
              </div>
            </div>
          )}
          {proposalFormVisible && (
            <div className="flex flex-col gap-3">
              {catalog.length === 0 ? (
                <p className="rounded-lg bg-gray-900/40 p-3 text-sm text-gray-400">
                  {t("requestProposalNoCards")}
                </p>
              ) : (
                <>
                  <p className="text-sm text-gray-300">
                    {t("requestProposalHelp", {
                      wanted: cardLabel(request.wantedCard),
                    })}
                  </p>
                  {catalog.length > 1 && (
                    <label className="text-sm text-gray-200">
                      {t("requestProposalCollectionLabel")}
                      <select
                        value={activeCatalogEntry?.streamer.id ?? ""}
                        onChange={(event) => {
                          setCatalogStreamerId(event.target.value);
                          setProposalWantedCardId("");
                        }}
                        disabled={busy !== null}
                        className={`mt-1 ${SELECT_CLASS}`}
                      >
                        {catalog.map((entry) => (
                          <option key={entry.streamer.id} value={entry.streamer.id}>
                            {entry.streamer.twitchDisplayName}
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                  <label className="text-sm text-gray-200">
                    {t("requestProposalWantedCardLabel", {
                      streamer: proposalStreamer?.twitchDisplayName ?? "",
                    })}
                    <select
                      value={proposalWantedSelected ? proposalWantedCardId : ""}
                      onChange={(event) => {
                        setProposalWantedCardId(event.target.value);
                        setErrorText(null);
                      }}
                      disabled={busy !== null}
                      className={`mt-1 ${SELECT_CLASS}`}
                    >
                      <option value="">{t("requestProposalSelectCard")}</option>
                      {proposalCards.map((card) => (
                        <option key={card.cardId} value={card.cardId}>
                          {cardLabel(card)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={!proposalWantedSelected || busy !== null}
                      aria-busy={busy === "proposal"}
                      onClick={() => void submitProposal()}
                      className={PRIMARY_BUTTON}
                    >
                      {busy === "proposal"
                        ? t("requestProposalSubmitting")
                        : t("requestProposalSubmit")}
                    </button>
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      )}

      {isOwnRequest && isOpen && (
        <div className="flex justify-end">
          <button
            type="button"
            disabled={busy !== null}
            onClick={() =>
              void runAction(
                "cancel-request",
                `/api/trades/requests/${request.id}/cancel`,
                t(isChoice ? "cancelOfferConfirm" : "requestCancelConfirm"),
              )
            }
            className={SECONDARY_BUTTON}
          >
            {busy === "cancel-request"
              ? t("requestCancelling")
              : t(isChoice ? "cancelOfferModalConfirmButton" : "requestCancelButton")}
          </button>
        </div>
      )}

      {isOwnRequest && isOpenMode && (
        <section aria-labelledby="request-proposals-heading" className="rounded-xl bg-gray-800 p-4">
          <h2 id="request-proposals-heading" className="mb-1 text-lg font-semibold text-white">
            {t("requestProposalsTitle")}
          </h2>
          <p className="mb-3 text-xs text-gray-400">{t("requestProposalsHelp")}</p>
          {proposals.length === 0 ? (
            <p className="rounded-lg bg-gray-900/40 p-4 text-center text-sm text-gray-400">
              {t("requestProposalsEmpty")}
            </p>
          ) : (
            <ul className="flex flex-col gap-3">
              {proposals.map((proposal) => (
                <li key={proposal.id} className="rounded-lg border border-gray-700 bg-gray-900/30 p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-gray-300">
                    <span>{proposalStatusKey(proposal.status) ? t(proposalStatusKey(proposal.status)) : ""}</span>
                    <span>
                      {t("offeredByLabel", {
                        name: proposal.proposer?.twitchDisplayName ?? t("unknownUser"),
                      })}
                    </span>
                  </div>
                  <TradeCardSummary
                    card={proposal.offeredCard}
                    label={t("requestProposalOfferedLabel")}
                  />
                  <div className="mt-2">
                    <TradeCardSummary
                      card={proposal.wantedCard}
                      label={t("requestProposalWantedLabel")}
                      ownedCount={proposal.wantedOwnedCount}
                    />
                  </div>
                  {proposal.status === "active" && (
                    <div className="mt-3 flex flex-col items-end gap-2">
                      {proposal.canAccept === "yes" ? (
                        <button
                          type="button"
                          disabled={busy !== null}
                          onClick={() =>
                            setAccepting({
                              kind: "proposal",
                              proposal,
                              requestId: requestIdForAction(`proposal:${proposal.id}`),
                              actionKey: `proposal:${proposal.id}`,
                            })
                          }
                          className={PRIMARY_BUTTON}
                        >
                          {t("requestProposalAcceptButton")}
                        </button>
                      ) : (
                        <p className="text-sm text-gray-300">
                          {t(
                            acceptStateMessageKey(proposal.canAccept)
                              ?? "requestProposalInvalid",
                          )}
                        </p>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {secondaryProposals.length > 0 && !isOwnRequest && (
        <section aria-labelledby="request-my-proposals-heading" className="rounded-xl bg-gray-800 p-4">
          <h2 id="request-my-proposals-heading" className="mb-3 text-lg font-semibold text-white">
            {t("requestMyProposalTitle")}
          </h2>
          <ul className="flex flex-col gap-3">
            {secondaryProposals.map((proposal) => (
              <li key={proposal.id} className="rounded-lg border border-gray-700 bg-gray-900/30 p-3">
                <span className="mb-2 inline-block rounded border border-gray-600 px-2 py-0.5 text-xs text-gray-300">
                  {t(proposalStatusKey(proposal.status))}
                </span>
                <TradeCardSummary card={proposal.offeredCard} label={t("requestProposalOfferedLabel")} />
                <div className="mt-2">
                  <TradeCardSummary card={proposal.wantedCard} label={t("requestProposalWantedLabel")} />
                </div>
                {proposal.status === "active" && (
                  <div className="mt-3 flex justify-end">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction(
                          `withdraw:${proposal.id}`,
                          `/api/trades/requests/${request.id}/proposals/${proposal.id}/withdraw`,
                          t("requestProposalWithdrawConfirm"),
                        )
                      }
                      className={SECONDARY_BUTTON}
                    >
                      {busy === `withdraw:${proposal.id}`
                        ? t("requestProposalWithdrawing")
                        : t("requestProposalWithdrawButton")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}

      {modal}
    </div>
  );
}
