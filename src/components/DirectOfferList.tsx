"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";

import type { DirectOfferDto } from "@/lib/trade-direct-offers";
import { formatTradeDateTime, postTradeJson, tradeErrorMessageKey } from "@/lib/trade-client";
import DirectOfferPartnerLabel from "./DirectOfferPartnerLabel";
import { useMaintenanceStatus } from "./MaintenanceStatusProvider";
import TradeCardSummary from "./TradeCardSummary";
import TradeDialog from "./TradeDialog";

type Action = "accept" | "decline" | "cancel";
type Pending = { offer: DirectOfferDto; action: Action; position: number | null; requestId: string };

const SECONDARY_BUTTON =
  "rounded-lg bg-gray-700 px-4 py-2 text-sm text-white transition-colors hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY_BUTTON =
  "rounded-lg bg-purple-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-purple-700 disabled:cursor-not-allowed disabled:opacity-50";

/**
 * 受け取った / 送ったオファーの一覧と操作（成立・辞退・取消）。
 *
 * どの操作も取り消せないので、必ず確認ダイアログを挟む。行はサーバーの props をそのまま
 * 描き、操作のあとは router.refresh() で読み直す（クライアント側に一覧の写しを持たない）。
 */
export default function DirectOfferList({
  offers,
  emptyText,
}: {
  offers: DirectOfferDto[];
  emptyText: string;
}) {
  const t = useTranslations("directOffers");
  const tTrade = useTranslations("trade");
  const locale = useLocale();
  const router = useRouter();
  const { mode } = useMaintenanceStatus();
  const writeBlocked = mode !== "off";
  const id = useId();
  const [positions, setPositions] = useState<Record<string, number>>({});
  const [pending, setPending] = useState<Pending | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [doneText, setDoneText] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const doneRef = useRef<HTMLParagraphElement>(null);
  // 成立操作の冪等キーをオファーごとに親で保持する(TradeAcceptModal と同じ契約)。
  // ダイアログを開くたびに新しいキーを採番すると、成立したのに応答だけ失われた
  // 場合に開き直した再試行が別リクエスト扱いされ「受付終了」になる。サーバーが
  // 成立を確認するまで同じキーを使い回し、成功時に破棄する。
  const requestIdsRef = useRef(new Map<string, string>());

  // 操作が成功するとダイアログごと押していたボタンが DOM から消えるため、
  // 何もしなければフォーカスは body へ落ちる。完了文へ移して操作結果と
  // 現在位置を両方伝える（role="status" の読み上げだけでは位置が分からない）。
  useEffect(() => {
    if (doneText) {
      doneRef.current?.focus();
    }
  }, [doneText]);

  const open = (offer: DirectOfferDto, action: Action, trigger: HTMLElement) => {
    triggerRef.current = trigger;
    setErrorText(null);
    setDoneText(null);
    let requestId = requestIdsRef.current.get(offer.id);
    if (!requestId) {
      requestId = crypto.randomUUID();
      requestIdsRef.current.set(offer.id, requestId);
    }
    setPending({
      offer,
      action,
      position: action === "accept" ? (positions[offer.id] ?? null) : null,
      // 中での再試行も開き直しの再試行も同じキーになり、二重に成立しない。
      requestId,
    });
  };
  const close = () => {
    if (submitting) return;
    setPending(null);
    triggerRef.current?.focus();
  };

  const confirm = async () => {
    if (!pending || submitting) return;
    setSubmitting(true);
    setErrorText(null);
    const result = await postTradeJson<{ success: true }>(
      `/api/trades/direct-offers/${pending.offer.id}/${pending.action}`,
      pending.action === "accept"
        ? { position: pending.position, requestId: pending.requestId }
        : {},
    );
    setSubmitting(false);
    if (result.ok) {
      // サーバーが成立を確認したので冪等キーを破棄する(以降の再試行は無い)。
      requestIdsRef.current.delete(pending.offer.id);
      setDoneText(t(`done.${pending.action}`));
      setPending(null);
    } else {
      setErrorText(
        result.maintenanceMessage
          ?? tTrade(result.networkError ? "errorNetwork" : tradeErrorMessageKey(result.code)),
      );
    }
    // 失敗でも読み直す（相手の取消などで、表示が古くなっている可能性があるため）。
    router.refresh();
  };

  const chosenCard = pending?.offer.choices.find((c) => c.position === pending.position)?.card;

  return (
    <>
      {doneText && (
        <p
          ref={doneRef}
          role="status"
          tabIndex={-1}
          className="mb-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3 text-sm text-emerald-100 outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
        >
          {doneText}
        </p>
      )}
      {offers.length === 0 ? (
        <p className="rounded-xl bg-gray-800 p-4 text-center text-sm text-gray-300">{emptyText}</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {offers.map((offer) => {
            const received = offer.role === "received";
            const isOpen = offer.status === "open";
            const canAccept = received && isOpen && offer.acceptState === "ok";
            const choices =
              offer.status === "completed" ? offer.choices.filter((c) => c.chosen) : offer.choices;
            return (
              <li key={offer.id} className="rounded-xl bg-gray-800 p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <DirectOfferPartnerLabel partner={offer.partner} />
                  <span className="text-xs text-gray-400">
                    {t(`status.${offer.status}`)} / {offer.streamer.displayName} /{" "}
                    {/* 閲覧者のタイムゾーンで表示するため、SSR と文字列が変わりうる。 */}
                    <time dateTime={offer.createdAt} suppressHydrationWarning>
                      {formatTradeDateTime(offer.createdAt, locale)}
                    </time>
                  </span>
                </div>
                <div className="grid gap-4 sm:grid-cols-2">
                  <TradeCardSummary
                    card={offer.wantedCard}
                    deleted={offer.wantedCard.cardId === null}
                    label={t(received ? "giveLabel" : "getLabel")}
                  />
                  <fieldset>
                    <legend className="mb-2 text-xs font-semibold text-gray-400">
                      {t(canAccept ? "chooseLabel" : received ? "getLabel" : "candidatesLabel")}
                    </legend>
                    <ul className="flex flex-col gap-2">
                      {choices.map((choice) => (
                        <li key={choice.position}>
                          {canAccept ? (
                            <label className="flex cursor-pointer items-center gap-3 rounded-lg border border-gray-700 p-2 has-[:checked]:border-purple-400 has-[:checked]:bg-purple-900/40 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-50">
                              <input
                                type="radio"
                                name={`${id}-${offer.id}`}
                                value={choice.position}
                                checked={positions[offer.id] === choice.position}
                                disabled={!choice.usable}
                                onChange={() =>
                                  setPositions((current) => ({
                                    ...current,
                                    [offer.id]: choice.position,
                                  }))
                                }
                                className="h-4 w-4 shrink-0 accent-purple-500"
                              />
                              <TradeCardSummary card={choice.card} />
                            </label>
                          ) : (
                            <TradeCardSummary
                              card={choice.card}
                              deleted={choice.card.cardId === null}
                            />
                          )}
                        </li>
                      ))}
                    </ul>
                  </fieldset>
                </div>
                {isOpen && (
                  <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                    {offer.acceptState === "unavailable" ? (
                      <p className="mr-auto text-xs text-amber-200">{t("unavailableNotice")}</p>
                    ) : (
                      received
                      && offer.acceptState === "no_free_copy" && (
                        <p className="mr-auto text-xs text-amber-200">{t("noFreeCopyNotice")}</p>
                      )
                    )}
                    <button
                      type="button"
                      disabled={writeBlocked}
                      onClick={(event) =>
                        open(offer, received ? "decline" : "cancel", event.currentTarget)
                      }
                      className={SECONDARY_BUTTON}
                    >
                      {t(received ? "declineButton" : "cancelButton")}
                    </button>
                    {received && (
                      <button
                        type="button"
                        disabled={writeBlocked || !canAccept || positions[offer.id] === undefined}
                        onClick={(event) => open(offer, "accept", event.currentTarget)}
                        className={PRIMARY_BUTTON}
                      >
                        {t("acceptButton")}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {pending && (
        <TradeDialog
          labelId={`${id}-title`}
          descriptionId={`${id}-description`}
          onClose={close}
          initialFocusRef={cancelRef}
        >
          <h3 id={`${id}-title`} className="text-lg font-semibold">
            {t(`confirm.${pending.action}.title`)}
          </h3>
          <p id={`${id}-description`} className="mt-2 text-sm text-gray-300">
            {t(`confirm.${pending.action}.description`)}
          </p>
          {pending.action === "accept" && chosenCard && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <TradeCardSummary card={pending.offer.wantedCard} label={t("giveLabel")} />
              <TradeCardSummary card={chosenCard} label={t("getLabel")} />
            </div>
          )}
          {errorText && (
            <p role="alert" className="mt-4 rounded-lg bg-red-900/40 p-3 text-sm text-red-200">
              {errorText}
            </p>
          )}
          <div className="mt-5 flex justify-end gap-2">
            <button
              ref={cancelRef}
              type="button"
              disabled={submitting}
              onClick={close}
              className={SECONDARY_BUTTON}
            >
              {t("backButton")}
            </button>
            <button
              type="button"
              disabled={submitting}
              aria-busy={submitting}
              onClick={confirm}
              className={PRIMARY_BUTTON}
            >
              {t(`${pending.action}Button`)}
            </button>
          </div>
        </TradeDialog>
      )}
    </>
  );
}
