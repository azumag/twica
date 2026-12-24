import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import TradeAcceptModal from "@/components/TradeAcceptModal";
import type { TradeOfferDto } from "@/lib/trade";
import jaMessages from "../../../messages/ja.json";

const ja = jaMessages.trade;
/** ICU-aware rendering of a ja message (the warning is an ICU plural, #1792). */
const trJa = createTranslator({ locale: "ja", messages: jaMessages, namespace: "trade" });

function makeOffer(overrides: Partial<TradeOfferDto> = {}): TradeOfferDto {
  return {
    id: "offer-1",
    offeredCardId: "card-offered",
    offeredStreamerId: "s-1",
    wantedCardId: "card-wanted",
    wantedStreamerId: "s-1",
    offeredQuantity: 1,
    wantedQuantity: 1,
    offeredCard: { name: "Offered Dragon", rarity: "epic", imageUrl: null, collectionNumber: null },
    wantedCard: { name: "Wanted Slime", rarity: "common", imageUrl: null, collectionNumber: null },
    isCrossChannel: false,
    status: "open",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    completedAt: null,
    offerer: { twitchUsername: "alice", twitchDisplayName: "Alice", twitchProfileImageUrl: null },
    acceptedBy: null,
    offeredStreamer: null,
    wantedStreamer: null,
    isOwnOffer: false,
    canAccept: "yes",
    ...overrides,
  };
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderModal(props: Partial<React.ComponentProps<typeof TradeAcceptModal>> = {}) {
  const onClose = vi.fn();
  const onCompleted = vi.fn();
  const utils = render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <TradeAcceptModal
        offer={makeOffer()}
        requestId="11111111-1111-4111-8111-111111111111"
        writeBlocked={false}
        onCompleted={onCompleted}
        onClose={onClose}
        {...props}
      />
    </NextIntlClientProvider>,
  );
  return { ...utils, onClose, onCompleted };
}

describe("TradeAcceptModal (#726 §6.4)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is an aria-modal dialog showing both cards and the irreversibility warning", () => {
    renderModal();
    const dialog = screen.getByRole("dialog", { name: ja.confirmModalTitle });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("Wanted Slime")).toBeInTheDocument();
    expect(screen.getByText("Offered Dragon")).toBeInTheDocument();
    expect(screen.getByText(trJa("confirmModalWarning", { count: 1, receiveCount: 1 }))).toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(trJa("confirmModalWarning", { count: 1, receiveCount: 1 }));
    expect(screen.getByText(ja.confirmModalGiveLabel)).toBeInTheDocument();
    expect(screen.getByText(ja.confirmModalReceiveLabel)).toBeInTheDocument();
  });

  it("shows hidden-name cards by #N or the deleted fallback (#2070 follow-up)", () => {
    renderModal({
      offer: makeOffer({
        // 応諾者が受け取るカードは名前非公開（name="" + 表示番号）。
        offeredCard: { name: "", rarity: "epic", imageUrl: null, collectionNumber: 12 },
        // 応諾者が渡すカードは定義が削除済み（番号も null）。
        wantedCard: { name: "", rarity: "common", imageUrl: null, collectionNumber: null },
      }),
    });
    expect(screen.getByText("#12")).toBeInTheDocument();
    expect(screen.getByText(ja.deletedCardName)).toBeInTheDocument();
    expect(screen.queryByText(ja.deletedCardLabel)).toBeNull();
  });

  it("shows the viewer's owned count on the give card when available", () => {
    renderModal({ offer: makeOffer({ wantedQuantity: 3, wantedOwnedCount: 2 }) });
    const give = screen.getByText(ja.confirmModalGiveLabel).parentElement!;
    expect(give).toHaveTextContent(trJa("ownedCountBadge", { count: 2 }));
    const receive = screen.getByText(ja.confirmModalReceiveLabel).parentElement!;
    expect(receive).not.toHaveTextContent(trJa("ownedCountBadge", { count: 2 }));
  });

  it("hides the owned count when the offer does not carry it", () => {
    renderModal({ offer: makeOffer({ wantedOwnedCount: undefined }) });
    expect(screen.queryByText(trJa("ownedCountBadge", { count: 0 }))).toBeNull();
    expect(screen.queryByText(/所持:/)).toBeNull();
  });

  it("locks background scrolling while open and restores it on unmount", () => {
    document.body.style.overflow = "auto";
    const { unmount } = renderModal();
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).toBe("auto");
  });

  it("puts initial focus on Cancel (not the irreversible submit)", () => {
    renderModal();
    expect(screen.getByRole("button", { name: ja.confirmModalCancelButton })).toHaveFocus();
  });

  it("traps Tab / Shift+Tab inside the dialog", () => {
    renderModal();
    const cancel = screen.getByRole("button", { name: ja.confirmModalCancelButton });
    const submit = screen.getByRole("button", { name: ja.confirmModalSubmitButton });

    submit.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(cancel).toHaveFocus();

    cancel.focus();
    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
    expect(submit).toHaveFocus();

    // Focus that escaped to the page is pulled back into the dialog.
    document.body.focus();
    fireEvent.keyDown(document, { key: "Tab" });
    expect(cancel).toHaveFocus();
  });

  it("closes on Escape without refetching", () => {
    const { onClose } = renderModal();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledWith({ refetch: false });
  });

  it("disables both buttons with a loading label while submitting and ignores Escape", async () => {
    let resolveFetch: (value: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => { resolveFetch = resolve; })),
    );
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));

    const submitting = await screen.findByRole("button", { name: ja.confirmModalSubmitting });
    expect(submitting).toBeDisabled();
    expect(submitting).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", { name: ja.confirmModalCancelButton })).toBeDisabled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      resolveFetch(jsonResponse(200, { success: true }));
    });
    expect(await screen.findByText(ja.confirmModalSuccess)).toBeInTheDocument();
  });

  it("posts the given requestId and shows the received card on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    const { onCompleted, onClose } = renderModal();

    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));

    expect(await screen.findByRole("heading", { name: ja.confirmModalSuccess })).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/trades/offer-1/accept",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          requestId: "11111111-1111-4111-8111-111111111111",
          wantedQuantity: 1,
          offeredQuantity: 1,
        }),
      }),
    );
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(screen.getByText(ja.confirmModalReceivedLabel)).toBeInTheDocument();
    expect(screen.getByText("Offered Dragon")).toBeInTheDocument();
    expect(screen.getByText(ja.collectionDelayNotice)).toBeInTheDocument();
    const close = screen.getByRole("button", { name: ja.confirmModalCloseButton });
    await waitFor(() => expect(close).toHaveFocus());

    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledWith({ refetch: true });
  });

  it.each([
    // code, status, copy, offer gone (no re-submit), list stale (refetch on close)
    ["TRADE_OFFER_NOT_OPEN", 409, ja.errorTradeAlreadyCompletedOrInvalid, true, true],
    ["TRADE_OFFER_INVALID", 409, ja.errorTradeAlreadyCompletedOrInvalid, true, true],
    ["TRADE_OFFER_UNAVAILABLE", 409, ja.errorTradeOfferUnavailable, true, true],
    ["TRADE_OFFER_NOT_FOUND", 404, ja.errorTradeOfferNotFound, true, true],
    ["TRADE_BUSY", 503, ja.errorTradeBusy, false, false],
    ["TRADE_CARD_NOT_OWNED", 409, ja.errorTradeCardNotOwned, false, true],
    ["TRADE_DISABLED", 403, ja.errorTradeDisabled, false, true],
    ["TRADE_SELF_ACCEPT", 400, ja.errorTradeSelfAccept, false, false],
    ["RATE_LIMIT_EXCEEDED", 429, ja.errorRateLimited, false, false],
    ["SOMETHING_UNKNOWN", 500, ja.errorGeneric, false, false],
  ])("shows the copy for %s inline, blocks re-submit when gone and refetches when stale", async (code, status, text, gone, stale) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(status, { error: "x", code })));
    const { onClose, onCompleted } = renderModal();

    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));

    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(onCompleted).not.toHaveBeenCalled();
    // A gone offer cannot be accepted any more: re-submitting is disabled.
    expect(screen.getByRole("button", { name: ja.confirmModalSubmitButton })).toHaveProperty("disabled", gone);

    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    expect(onClose).toHaveBeenCalledWith({ refetch: stale });
  });

  it("shows the network error copy when the request fails", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    renderModal();
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorNetwork);
  });

  it("does not send while maintenance blocks writes", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    renderModal({ writeBlocked: true });
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(jaMessages.maintenance.writeDisabled);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("TradeAcceptModal wanted quantity (#1789)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("announces the number of copies in the warning, the description and a badge on the give side", () => {
    renderModal({ offer: makeOffer({ wantedQuantity: 3 }) });
    const warning = trJa("confirmModalWarning", { count: 3, receiveCount: 1 });
    const dialog = screen.getByRole("dialog", { name: ja.confirmModalTitle });
    expect(screen.getByText(warning)).toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(warning);
    expect(screen.queryByText(trJa("confirmModalWarning", { count: 1, receiveCount: 1 }))).toBeNull();
    const give = screen.getByText(ja.confirmModalGiveLabel).parentElement!;
    expect(give).toHaveTextContent("Wanted Slime");
    expect(give).toHaveTextContent(ja.quantityBadge.replace("{count}", "3"));
    // A single offered copy gets no badge on the receive side.
    expect(screen.getByText(ja.confirmModalReceiveLabel).parentElement).not.toHaveTextContent("×");
  });

  it("keeps the single-copy warning and no badge for a 1:1 offer", () => {
    renderModal({ offer: makeOffer({ wantedQuantity: 1 }) });
    expect(screen.getByText(trJa("confirmModalWarning", { count: 1, receiveCount: 1 }))).toBeInTheDocument();
    expect(screen.getByText(ja.confirmModalGiveLabel).parentElement).not.toHaveTextContent("×");
  });

  it("posts the quantity the dialog showed so the server can compare-and-set it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    renderModal({ offer: makeOffer({ wantedQuantity: 3 }) });

    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    await screen.findByRole("heading", { name: ja.confirmModalSuccess });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({
      requestId: "11111111-1111-4111-8111-111111111111",
      wantedQuantity: 3,
      offeredQuantity: 1,
    });
  });
});

describe("TradeAcceptModal offered quantity (multi-copy listing)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows how many copies are received, posts that number and repeats it on success", async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    renderModal({ offer: makeOffer({ offeredQuantity: 4 }) });

    const badge = ja.quantityBadge.replace("{count}", "4");
    expect(screen.getByText(ja.confirmModalReceiveLabel).parentElement).toHaveTextContent(badge);
    expect(screen.getByText(ja.confirmModalGiveLabel).parentElement).not.toHaveTextContent("×");
    expect(screen.getByText(trJa("confirmModalWarning", { count: 1, receiveCount: 4 }))).toHaveTextContent(
      "受け取るカードは4枚です。",
    );

    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    await screen.findByRole("heading", { name: ja.confirmModalSuccess });

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ offeredQuantity: 4 });
    expect(screen.getByText(badge)).toBeInTheDocument();
  });
});
