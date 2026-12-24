import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTranslator, NextIntlClientProvider } from "next-intl";
import TradeBoard from "@/components/TradeBoard";
import TradeOfferRow from "@/components/TradeOfferRow";
import type { TradeOfferDto } from "@/lib/trade";
import { tradeBoardPath, tradeLoginHref } from "@/lib/trade-client";
import { clearTradeListCache, TRADE_LIST_FRESH_MS } from "@/lib/use-trade-list";
import jaMessages from "../../../messages/ja.json";
import enMessages from "../../../messages/en.json";

const ja = jaMessages.trade;
/**
 * Renders a ja message the way next-intl does (ICU plural included), so tests
 * assert the text a viewer reads instead of re-implementing placeholder
 * substitution for messages that are ICU plurals (#1792 item 4).
 */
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
    offeredStreamer: { id: "s-1", twitchUsername: "chan", twitchDisplayName: "ChanOne", twitchProfileImageUrl: null },
    wantedStreamer: { id: "s-2", twitchUsername: "other", twitchDisplayName: "ChanTwo", twitchProfileImageUrl: null },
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

function listResponse(offers: TradeOfferDto[], hasMore = false) {
  return jsonResponse(200, { offers, page: 1, pageSize: 20, hasMore });
}

const LOGIN_HREF = tradeLoginHref(tradeBoardPath("s-1", "cross_channel"));

function renderRow(
  offer: TradeOfferDto,
  props: Partial<React.ComponentProps<typeof TradeOfferRow>> = {},
  locale: "ja" | "en" = "ja",
) {
  const onAccept = vi.fn();
  render(
    <NextIntlClientProvider locale={locale} messages={locale === "ja" ? jaMessages : enMessages}>
      <ul>
        <TradeOfferRow
          offer={offer}
          showStreamers={false}
          isLoggedIn
          loginHref={LOGIN_HREF}
          writeBlocked={false}
          onAccept={onAccept}
          {...props}
        />
      </ul>
    </NextIntlClientProvider>,
  );
  return { onAccept };
}

describe("TradeOfferRow accept states (§11.3)", () => {
  it("shows every candidate and links to the page where one is chosen instead of accepting in place", () => {
    const candidate = (position: number, name: string) => ({
      position,
      cardId: `c-${position}`,
      quantity: position,
      card: { name, rarity: "rare", imageUrl: null, collectionNumber: position },
    });
    const offer = makeOffer({
      id: "req-1",
      candidates: [candidate(1, "Candidate One"), candidate(2, "Candidate Two")],
    });
    const { unmount } = render(
      <NextIntlClientProvider locale="ja" messages={jaMessages}>
        <ul>
          <TradeOfferRow
            offer={offer}
            showStreamers={false}
            isLoggedIn
            loginHref={LOGIN_HREF}
            writeBlocked={false}
            onAccept={vi.fn()}
          />
        </ul>
      </NextIntlClientProvider>,
    );
    expect(screen.getByText("Candidate One")).toBeInTheDocument();
    expect(screen.getByText("Candidate Two")).toBeInTheDocument();
    expect(screen.queryByText("Offered Dragon")).toBeNull();
    expect(screen.getByText(ja.candidatesBadge)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ja.acceptCandidatesButton })).toHaveAttribute(
      "href",
      "/trade/requests/req-1",
    );
    expect(screen.queryByRole("button")).toBeNull();
    unmount();

    // 応じられない理由の表示は通常出品と同じ。
    renderRow({ ...offer, canAccept: "not_owned" });
    expect(screen.getByRole("button", { name: ja.acceptButtonNotOwned })).toBeDisabled();
    expect(screen.queryByRole("link", { name: ja.acceptCandidatesButton })).toBeNull();
  });

  it("shows every wanted card of a multi-wanted listing with owned counts", () => {
    renderRow(
      makeOffer({
        id: "req-1",
        candidates: [{
          position: 1,
          cardId: "card-offered",
          quantity: 1,
          card: { name: "Offered Dragon", rarity: "epic", imageUrl: null, collectionNumber: null },
        }],
        wantedOptions: [
          {
            cardId: "card-wanted",
            card: { name: "Wanted Slime", rarity: "common", imageUrl: null, collectionNumber: null },
            canAccept: "yes",
            ownedCount: 2,
          },
          {
            cardId: "card-wanted-2",
            card: { name: "Wanted Bat", rarity: "rare", imageUrl: null, collectionNumber: null },
            canAccept: "not_owned",
            ownedCount: 0,
          },
        ],
      }),
    );
    expect(screen.getByText("Wanted Slime")).toBeInTheDocument();
    expect(screen.getByText("Wanted Bat")).toBeInTheDocument();
    expect(screen.getByText(trJa("ownedCountBadge", { count: 2 }))).toBeInTheDocument();
    expect(screen.getByText(trJa("ownedCountBadge", { count: 0 }))).toBeInTheDocument();
    expect(screen.getAllByText(ja.candidatesBadge)).toHaveLength(2);
    expect(screen.getByRole("link", { name: ja.acceptCandidatesButton })).toHaveAttribute(
      "href",
      "/trade/requests/req-1",
    );
  });

  it("yes → enabled purple accept button that opens the dialog", () => {
    const { onAccept } = renderRow(makeOffer({ canAccept: "yes" }));
    const button = screen.getByRole("button", { name: ja.acceptButton });
    expect(button).toBeEnabled();
    expect(button.className).toContain("bg-purple-600");
    fireEvent.click(button);
    expect(onAccept).toHaveBeenCalledWith(expect.objectContaining({ id: "offer-1" }), button);
  });

  it("not_owned → disabled gray 'not owned'", () => {
    renderRow(makeOffer({ canAccept: "not_owned" }));
    const button = screen.getByRole("button", { name: ja.acceptButtonNotOwned });
    expect(button).toBeDisabled();
    expect(button.className).toContain("bg-gray-700");
  });

  it("all_listed → disabled gray with a label distinct from not_owned", () => {
    renderRow(makeOffer({ canAccept: "all_listed" }));
    expect(screen.getByRole("button", { name: ja.acceptButtonAllListed })).toBeDisabled();
    expect(screen.queryByText(ja.acceptButtonNotOwned)).toBeNull();
  });

  it("anonymous → 'log in to accept' link carrying the encoded returnTo with scope", () => {
    renderRow(makeOffer({ canAccept: undefined, isOwnOffer: undefined }), { isLoggedIn: false });
    const link = screen.getByRole("link", { name: ja.acceptButtonLoginRequired });
    expect(link).toHaveAttribute(
      "href",
      "/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Fs-1%3Fscope%3Dcross",
    );
    expect(screen.queryByRole("button", { name: ja.acceptButton })).toBeNull();
    expect(screen.getByText(ja.receiveLabel).parentElement).toHaveTextContent("Offered Dragon");
    expect(screen.getByText(ja.giveLabel).parentElement).toHaveTextContent("Wanted Slime");
    expect(screen.queryByText(ja.myTradesWant)).toBeNull();
  });

  it("own offer → badge and /trade/mine link instead of an accept button", () => {
    renderRow(makeOffer({ isOwnOffer: true, canAccept: undefined }));
    expect(screen.getByText(ja.ownOfferBadge)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ja.ownOfferManageLink })).toHaveAttribute("href", "/trade/mine");
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(trJa("autoSelectNotice", { count: 1 }))).toBeNull();
  });

  it("always shows the auto-select notice next to the accept action", () => {
    renderRow(makeOffer({ canAccept: "not_owned" }));
    expect(screen.getByText(trJa("autoSelectNotice", { count: 1 }))).toBeInTheDocument();
  });

  it("shows the viewer's owned count on the give card so they know how many copies they have", () => {
    renderRow(makeOffer({ canAccept: "not_enough", wantedQuantity: 3, wantedOwnedCount: 2 }));
    const give = screen.getByText(ja.giveLabel).parentElement!;
    expect(give).toHaveTextContent(trJa("ownedCountBadge", { count: 2 }));
    const receive = screen.getByText(ja.receiveLabel).parentElement!;
    expect(receive).not.toHaveTextContent(trJa("ownedCountBadge", { count: 2 }));
  });

  it("shows 0 owned copies", () => {
    renderRow(makeOffer({ canAccept: "not_owned", wantedOwnedCount: 0 }));
    expect(screen.getByText(trJa("ownedCountBadge", { count: 0 }))).toBeInTheDocument();
  });

  it("hides the owned count when unavailable", () => {
    renderRow(makeOffer({ canAccept: "not_owned" }));
    expect(screen.queryByText(trJa("ownedCountBadge", { count: 0 }))).toBeNull();
  });

  it("hides the owned count on own offers", () => {
    renderRow(makeOffer({ isOwnOffer: true, canAccept: undefined, wantedOwnedCount: 3 }));
    expect(screen.queryByText(trJa("ownedCountBadge", { count: 3 }))).toBeNull();
  });

  it("shows the viewer's direction: receive (offered card) first, then give", () => {
    renderRow(makeOffer());
    const receive = screen.getByText(ja.receiveLabel);
    const give = screen.getByText(ja.giveLabel);
    expect(receive.parentElement).toHaveTextContent("Offered Dragon");
    expect(give.parentElement).toHaveTextContent("Wanted Slime");
    // DOCUMENT_POSITION_FOLLOWING: give comes after receive.
    expect(receive.compareDocumentPosition(give) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("img", { name: ja.directionIconLabel })).toHaveTextContent("⇄");
  });

  it.each([
    { locale: "ja" as const, isCrossChannel: false },
    { locale: "ja" as const, isCrossChannel: true },
    { locale: "en" as const, isCrossChannel: false },
    { locale: "en" as const, isCrossChannel: true },
  ])("labels my own offer from the offerer's direction ($locale, cross-channel: $isCrossChannel)", ({ locale, isCrossChannel }) => {
    const trade = (locale === "ja" ? jaMessages : enMessages).trade;
    renderRow(makeOffer({ isOwnOffer: true, canAccept: undefined, isCrossChannel }), {
      showStreamers: isCrossChannel,
    }, locale);
    const give = screen.getByText(trade.myTradesGive);
    const want = screen.getByText(trade.myTradesWant);
    expect(give.parentElement).toHaveTextContent("Offered Dragon");
    expect(want.parentElement).toHaveTextContent("Wanted Slime");
    expect(give.compareDocumentPosition(want) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText(trade.receiveLabel)).toBeNull();
    expect(screen.getByRole("link", { name: trade.ownOfferManageLink })).toHaveAttribute("href", "/trade/mine");
    expect(screen.queryByRole("button")).toBeNull();
    if (isCrossChannel) {
      expect(give.parentElement).toHaveTextContent("ChanOne");
      expect(want.parentElement).toHaveTextContent("ChanTwo");
    }
  });

  it("stacks vertically on mobile and side by side from sm", () => {
    renderRow(makeOffer());
    const cardsRow = screen.getByRole("img", { name: ja.directionIconLabel }).parentElement!;
    expect(cardsRow.className).toContain("flex-col");
    expect(cardsRow.className).toContain("sm:flex-row");
  });

  it("shows each card's channel only on the cross-channel tab", () => {
    renderRow(makeOffer({ isCrossChannel: true }), { showStreamers: true });
    expect(screen.getByText("ChanOne のカード")).toBeInTheDocument();
    expect(screen.getByText("ChanTwo のカード")).toBeInTheDocument();
    expect(screen.getByText(ja.receiveLabel).parentElement).toHaveTextContent("ChanOne");
    expect(screen.getByText(ja.giveLabel).parentElement).toHaveTextContent("ChanTwo");
  });

  it("labels hidden-name cards by #N or the deleted fallback, never a blank name (#2070 follow-up)", () => {
    renderRow(
      makeOffer({
        // 名前が非公開のスナップショット（C3a: name="" + 表示番号）。
        offeredCard: { name: "", rarity: "epic", imageUrl: null, collectionNumber: 12 },
        // カード定義が削除済み（番号も null）。
        wantedCard: { name: "", rarity: "common", imageUrl: null, collectionNumber: null },
      }),
    );
    expect(screen.getByText("#12")).toBeInTheDocument();
    expect(screen.getByText(ja.deletedCardName)).toBeInTheDocument();
    // 「削除されたカード」を表示名にしたときは、同じ意味の削除バッジを重ねない。
    expect(screen.queryByText(ja.deletedCardLabel)).toBeNull();
  });
});

function renderBoard(props: Partial<React.ComponentProps<typeof TradeBoard>> = {}) {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <TradeBoard
        streamerId="s-1"
        scope="in_channel"
        isLoggedIn
        viewerKey="viewer-a"
        revealsUnownedCards
        filterCards={[
          { cardId: "card-a", name: "Card A", collectionNumber: 1 },
          { cardId: "card-b", name: "Card B", collectionNumber: 2 },
        ]}
        loginHref="/login"
        createHref="/trade/s-1/new"
        {...props}
      />
    </NextIntlClientProvider>,
  );
}

describe("TradeBoard", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    // The board's page cache is module-level (shared across remounts).
    clearTradeListCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("loads offers from GET /api/trades (client side, rate limited) with scope", async () => {
    fetchMock.mockImplementation(async () => listResponse([makeOffer()]));
    renderBoard({ scope: "cross_channel", filterCards: [] });
    expect(await screen.findByText("Offered Dragon")).toBeInTheDocument();
    const url = new URL(fetchMock.mock.calls[0][0] as string, "https://x.test");
    expect(url.pathname).toBe("/api/trades");
    expect(url.searchParams.get("streamerId")).toBe("s-1");
    expect(url.searchParams.get("scope")).toBe("cross_channel");
    expect(url.searchParams.get("page")).toBe("1");
  });

  it("offers wanted/offered filters on the in-channel tab and sends them", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard();
    const wanted = await screen.findByLabelText(ja.filterWantedCard);
    fireEvent.change(wanted, { target: { value: "card-b" } });
    await waitFor(() => {
      const last = new URL(fetchMock.mock.calls.at(-1)![0] as string, "https://x.test");
      expect(last.searchParams.get("wantedCardId")).toBe("card-b");
    });
    expect(await screen.findByText(ja.emptyStateFiltered)).toBeInTheDocument();
  });

  it("has no card filter on the cross-channel tab (MVP)", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard({ scope: "cross_channel" });
    await screen.findByText(ja.emptyStateMessage);
    expect(screen.queryByLabelText(ja.filterWantedCard)).toBeNull();
  });

  it("labels filter options by name / #N / deleted and keeps the server order (#2070 follow-up)", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard({
      filterCards: [
        { cardId: "card-named", name: "Named Card", collectionNumber: 3 },
        // 名前が非公開のカード: name は "" で、閲覧者非依存の表示番号だけが来る。
        { cardId: "card-number", name: "", collectionNumber: 7 },
        // カード定義が削除済み: 番号も証明できない。
        { cardId: "card-deleted", name: "", collectionNumber: null },
      ],
    });
    const expectedLabels = [ja.filterAll, "Named Card", "#7", ja.deletedCardName];
    const expectedValues = ["", "card-named", "card-number", "card-deleted"];
    const wanted = await screen.findByLabelText(ja.filterWantedCard);
    expect(within(wanted).getAllByRole("option").map((option) => option.textContent)).toEqual(
      expectedLabels,
    );
    // サーバー（listWantableCards: rarity → 表示番号 → cardId）の順をそのまま使う。
    expect(within(wanted).getAllByRole("option").map((option) => option.getAttribute("value"))).toEqual(
      expectedValues,
    );
    const offered = screen.getByLabelText(ja.filterOfferedCard);
    expect(within(offered).getAllByRole("option").map((option) => option.textContent)).toEqual(
      expectedLabels,
    );
  });

  it("shows the normal empty state with a create CTA", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard();
    expect(await screen.findByText(ja.emptyStateMessage)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ja.emptyStateCta })).toHaveAttribute("href", "/trade/s-1/new");
    expect(screen.queryByText(ja.unrevealedNotice)).toBeNull();
  });

  it("explains the visible-offers-only listing and uses a distinct empty state when unowned cards are hidden", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard({ revealsUnownedCards: false });
    expect(screen.getByText(ja.unrevealedNotice)).toBeInTheDocument();
    expect(await screen.findByText(ja.emptyStateUnrevealed)).toBeInTheDocument();
    expect(screen.queryByText(ja.emptyStateMessage)).toBeNull();
  });

  it("keeps the unrevealed notice above a non-empty list", async () => {
    fetchMock.mockImplementation(async () => listResponse([makeOffer()]));
    renderBoard({ revealsUnownedCards: false });
    expect(await screen.findByText("Offered Dragon")).toBeInTheDocument();
    expect(screen.getByText(ja.unrevealedNotice)).toBeInTheDocument();
  });

  it("shows an inline error banner with retry when loading fails", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(429, { code: "RATE_LIMIT_EXCEEDED" }));
    fetchMock.mockResolvedValueOnce(listResponse([makeOffer()]));
    renderBoard();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(ja.loadError);
    fireEvent.click(within(alert).getByRole("button", { name: ja.retryButton }));
    expect(await screen.findByText("Offered Dragon")).toBeInTheDocument();
  });

  it("pages with hasMore", async () => {
    fetchMock.mockResolvedValueOnce(listResponse([makeOffer()], true));
    fetchMock.mockResolvedValueOnce(listResponse([makeOffer({ id: "offer-2" })], false));
    renderBoard();
    await screen.findByText("Offered Dragon");
    fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.next }));
    await waitFor(() => {
      const last = new URL(fetchMock.mock.calls.at(-1)![0] as string, "https://x.test");
      expect(last.searchParams.get("page")).toBe("2");
    });
  });

  it("keeps the same requestId for an offer across failed attempts and reopening, and refetches after success", async () => {
    const acceptBodies: string[] = [];
    let acceptCalls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/trades?")) return listResponse([makeOffer()]);
      if (url === "/api/trades/offer-1/accept") {
        acceptBodies.push(init!.body as string);
        acceptCalls += 1;
        return acceptCalls === 1
          ? jsonResponse(503, { code: "TRADE_BUSY" })
          : jsonResponse(200, { success: true });
      }
      throw new Error(`unexpected ${url}`);
    });
    renderBoard();

    fireEvent.click(await screen.findByRole("button", { name: ja.acceptButton }));
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeBusy);
    // Close and reopen the same offer, then retry.
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    fireEvent.click(screen.getByRole("button", { name: ja.acceptButton }));
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByText(ja.confirmModalSuccess)).toBeInTheDocument();

    expect(acceptBodies).toHaveLength(2);
    const [first, second] = acceptBodies.map((body) => JSON.parse(body).requestId);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toBe(first);

    const listCallsBefore = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/trades?")).length;
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCloseButton }));
    await waitFor(() => {
      const listCalls = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/trades?")).length;
      expect(listCalls).toBe(listCallsBefore + 1);
    });
  });

  it("uses a different requestId for a different offer", async () => {
    const requestIds = new Map<string, string>();
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.startsWith("/api/trades?")) return listResponse([makeOffer(), makeOffer({ id: "offer-2" })]);
      const match = /\/api\/trades\/(offer-\d)\/accept/.exec(url);
      if (match) {
        requestIds.set(match[1], JSON.parse(init!.body as string).requestId);
        // Transient error: no refetch, so both rows stay on screen.
        return jsonResponse(503, { code: "TRADE_BUSY" });
      }
      throw new Error(`unexpected ${url}`);
    });
    renderBoard();
    const buttons = await screen.findAllByRole("button", { name: ja.acceptButton });
    fireEvent.click(buttons[0]);
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    fireEvent.click(screen.getAllByRole("button", { name: ja.acceptButton })[1]);
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    await screen.findByRole("alert");
    expect(requestIds.get("offer-1")).toBeTruthy();
    expect(requestIds.get("offer-2")).toBeTruthy();
    expect(requestIds.get("offer-1")).not.toBe(requestIds.get("offer-2"));
  });

  it("shows the post-listing notice once and drops ?listed=1 from the URL", async () => {
    window.history.replaceState(null, "", "/trade/s-1?listed=1");
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard({ justListed: true });
    expect(screen.getByText(ja.listedNotice)).toBeInTheDocument();
    expect(window.location.search).toBe("");
    await screen.findByText(ja.emptyStateMessage);
  });

  it("ignores a superseded (slow) response when the filter changes", async () => {
    let resolveFirst: (value: Response) => void = () => {};
    fetchMock.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          resolveFirst = resolve;
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        }),
    );
    fetchMock.mockImplementation(async () => listResponse([makeOffer({ id: "new", offeredCard: { name: "Filtered Card", rarity: "rare", imageUrl: null, collectionNumber: null } })]));
    renderBoard();
    fireEvent.change(screen.getByLabelText(ja.filterOfferedCard), { target: { value: "card-a" } });
    expect(await screen.findByText("Filtered Card")).toBeInTheDocument();
    // The first request was aborted; even if its body arrives late it is not shown.
    resolveFirst(listResponse([makeOffer({ offeredCard: { name: "Stale Card", rarity: "rare", imageUrl: null, collectionNumber: null } })]));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByText("Stale Card")).toBeNull();
    expect(screen.getByText("Filtered Card")).toBeInTheDocument();
  });

  it("returns focus to the row's accept button when the dialog is cancelled", async () => {
    fetchMock.mockImplementation(async () => listResponse([makeOffer()]));
    renderBoard();
    const accept = await screen.findByRole("button", { name: ja.acceptButton });
    fireEvent.click(accept);
    expect(screen.getByRole("button", { name: ja.confirmModalCancelButton })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    await waitFor(() => expect(accept).toHaveFocus());
  });

  it("steps back a page when a later page became empty (e.g. last offer accepted)", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      const page = new URL(url, "https://x.test").searchParams.get("page");
      return page === "1" ? listResponse([makeOffer()], true) : listResponse([]);
    });
    renderBoard();
    await screen.findByText("Offered Dragon");
    fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.next }));
    await waitFor(() => {
      const pages = fetchMock.mock.calls.map(([url]) => new URL(String(url), "https://x.test").searchParams.get("page"));
      expect(pages).toEqual(["1", "2", "1"]);
    });
    expect(await screen.findByText("Offered Dragon")).toBeInTheDocument();
    expect(screen.queryByText(ja.emptyStateMessage)).toBeNull();
  });

  it("uses a plain login link for the anonymous create CTA", async () => {
    fetchMock.mockImplementation(async () => listResponse([]));
    renderBoard({ isLoggedIn: false, createHref: "/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Fs-1%2Fnew" });
    expect(await screen.findByRole("link", { name: ja.emptyStateCta })).toHaveAttribute(
      "href",
      "/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Fs-1%2Fnew",
    );
  });

  it("refetches after TRADE_CARD_NOT_OWNED so the row's state is current", async () => {
    let listCalls = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith("/api/trades?")) {
        listCalls += 1;
        return listResponse([makeOffer({ canAccept: listCalls === 1 ? "yes" : "not_owned" })]);
      }
      return jsonResponse(409, { code: "TRADE_CARD_NOT_OWNED" });
    });
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: ja.acceptButton }));
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    expect(await screen.findByRole("button", { name: ja.acceptButtonNotOwned })).toBeDisabled();
  });

  describe("client cache (no refetch on page / tab switching)", () => {
    function listCallsFor(predicate: (query: URLSearchParams) => boolean) {
      return fetchMock.mock.calls.filter(([url]) => {
        if (!String(url).startsWith("/api/trades?")) return false;
        return predicate(new URL(String(url), "https://x.test").searchParams);
      }).length;
    }

    it("shows a page fetched before immediately when paging back, without a request", async () => {
      fetchMock.mockImplementation(async (url: string) => {
        const page = new URL(url, "https://x.test").searchParams.get("page");
        return page === "1"
          ? listResponse([makeOffer()], true)
          : listResponse([makeOffer({ id: "offer-2", offeredCard: { name: "Page Two Card", rarity: "rare", imageUrl: null, collectionNumber: null } })]);
      });
      renderBoard();
      await screen.findByText("Offered Dragon");
      fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.next }));
      await screen.findByText("Page Two Card");

      fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.previous }));
      expect(screen.getByText("Offered Dragon")).toBeInTheDocument();
      expect(screen.queryByText(ja.loading)).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listCallsFor((query) => query.get("page") === "1")).toBe(1);
    });

    it("reuses pages across remounts (scope tab switch) for the same streamer and scope", async () => {
      fetchMock.mockImplementation(async (url: string) => {
        const scope = new URL(url, "https://x.test").searchParams.get("scope");
        return listResponse([makeOffer({ offeredCard: { name: `${scope} card`, rarity: "rare", imageUrl: null, collectionNumber: null } })]);
      });
      const first = renderBoard();
      await screen.findByText("in_channel card");
      first.unmount();
      const cross = renderBoard({ scope: "cross_channel", filterCards: [] });
      await screen.findByText("cross_channel card");
      cross.unmount();

      renderBoard();
      expect(screen.getByText("in_channel card")).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listCallsFor((query) => query.get("scope") === "in_channel")).toBe(1);
    });

    it("refetches every page after clearTradeListCache() (e.g. a new listing elsewhere)", async () => {
      fetchMock.mockImplementation(async () => listResponse([makeOffer()]));
      const first = renderBoard();
      await screen.findByText("Offered Dragon");
      first.unmount();
      clearTradeListCache();
      renderBoard();
      expect(screen.getByText(ja.loading)).toBeInTheDocument();
      await screen.findByText("Offered Dragon");
      expect(listCallsFor(() => true)).toBe(2);
    });

    it("never reuses another account's cached rows (viewer-specific isOwnOffer / canAccept, #1754)", async () => {
      // Same URL, different viewer: the row is "yes" for A and "not_owned" for B.
      fetchMock.mockImplementation(async () =>
        fetchMock.mock.calls.length === 1
          ? listResponse([makeOffer({ offeredCard: { name: "Row for A", rarity: "rare", imageUrl: null, collectionNumber: null }, canAccept: "yes" })])
          : listResponse([makeOffer({ offeredCard: { name: "Row for B", rarity: "rare", imageUrl: null, collectionNumber: null }, canAccept: "not_owned" })]),
      );
      const a = renderBoard({ viewerKey: "u:aaaa" });
      await screen.findByText("Row for A");
      a.unmount();

      // Another account in the same browser: A's entry must not be shown, not
      // even for the fresh window; the board starts from "loading".
      const b = renderBoard({ viewerKey: "u:bbbb" });
      expect(screen.queryByText("Row for A")).toBeNull();
      expect(screen.getByText(ja.loading)).toBeInTheDocument();
      await screen.findByText("Row for B");
      expect(screen.getByRole("button", { name: ja.acceptButtonNotOwned })).toBeDisabled();
      expect(listCallsFor(() => true)).toBe(2);
      b.unmount();

      // Each account still reuses its own namespace without a request.
      renderBoard({ viewerKey: "u:aaaa" });
      expect(screen.getByText("Row for A")).toBeInTheDocument();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listCallsFor(() => true)).toBe(2);
    });

    it("keeps the stale rows and shows a retryable notice when a background refresh fails (#1754)", async () => {
      const now = vi.spyOn(Date, "now");
      now.mockReturnValue(1_000_000);
      fetchMock.mockImplementationOnce(async () => listResponse([makeOffer()]));
      const first = renderBoard();
      await screen.findByText("Offered Dragon");
      first.unmount();

      // Past the freshness window: cached rows are shown, the refresh fails.
      now.mockReturnValue(1_000_000 + TRADE_LIST_FRESH_MS + 1);
      fetchMock.mockImplementationOnce(async () => jsonResponse(500, { code: "INTERNAL_ERROR" }));
      renderBoard();
      expect(screen.getByText("Offered Dragon")).toBeInTheDocument();
      const notice = await screen.findByRole("status");
      expect(notice).toHaveTextContent(ja.refreshFailedNotice);
      // Data stays; the hard error banner is for pages without data only.
      expect(screen.getByText("Offered Dragon")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).toBeNull();
      // Failures wait for the viewer instead of looping.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(listCallsFor(() => true)).toBe(2);

      fetchMock.mockImplementationOnce(async () => listResponse([
        makeOffer({ id: "offer-2", offeredCard: { name: "Fresh Golem", rarity: "rare", imageUrl: null, collectionNumber: null } }),
      ]));
      fireEvent.click(within(notice).getByRole("button", { name: ja.retryButton }));
      expect(screen.queryByText(ja.loading)).toBeNull();
      expect(await screen.findByText("Fresh Golem")).toBeInTheDocument();
      expect(screen.queryByText(ja.refreshFailedNotice)).toBeNull();
      expect(listCallsFor(() => true)).toBe(3);
      now.mockRestore();
    });

    it("after a completed accept: removes the row at once and drops other cached pages", async () => {
      let releaseRefresh: () => void = () => {};
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve;
      });
      let listCalls = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith("/api/trades?")) {
          listCalls += 1;
          const query = new URL(url, "https://x.test").searchParams;
          if (query.get("page") === "2") {
            return listResponse([makeOffer({ id: "offer-2", offeredCard: { name: "Page Two Card", rarity: "rare", imageUrl: null, collectionNumber: null } })]);
          }
          // Hold the post-accept refresh of page 1.
          if (listCalls > 2) await refreshGate;
          return listResponse(listCalls > 2 ? [] : [makeOffer()], true);
        }
        if (url === "/api/trades/offer-1/accept") return jsonResponse(200, { success: true });
        throw new Error(`unexpected ${url}`);
      });
      renderBoard();
      await screen.findByText("Offered Dragon");
      fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.next }));
      await screen.findByText("Page Two Card");
      fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.previous }));
      expect(screen.getByText("Offered Dragon")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: ja.acceptButton }));
      fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
      await screen.findByText(ja.confirmModalSuccess);
      fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCloseButton }));
      expect(screen.queryByText("Offered Dragon")).toBeNull();
      releaseRefresh();
      await waitFor(() => expect(listCallsFor((query) => query.get("page") === "1")).toBe(2));

      // Page 2 was cached before the accept; it must be fetched again.
      fireEvent.click(screen.getByRole("button", { name: jaMessages.pagination.next }));
      await waitFor(() => expect(listCallsFor((query) => query.get("page") === "2")).toBe(2));
    });
  });
});

/** Fill the `{count}` placeholder of a ja message the way next-intl does. */
function withCount(message: string, count: number) {
  return message.replace("{count}", String(count));
}

describe("TradeOfferRow wanted quantity (#1789)", () => {
  it("shows a ×N badge on the card the acceptor gives and the multiple auto-select notice", () => {
    renderRow(makeOffer({ wantedQuantity: 3, canAccept: "yes" }));
    const give = screen.getByText(ja.giveLabel).parentElement!;
    expect(give).toHaveTextContent("Wanted Slime");
    expect(give).toHaveTextContent(withCount(ja.quantityBadge, 3));
    // The card the viewer receives is always a single copy: no badge there.
    expect(screen.getByText(ja.receiveLabel).parentElement).not.toHaveTextContent("×");
    expect(screen.getByText(trJa("autoSelectNotice", { count: 3 }))).toBeInTheDocument();
    expect(screen.queryByText(trJa("autoSelectNotice", { count: 1 }))).toBeNull();
    expect(screen.getByRole("button", { name: ja.acceptButton })).toBeEnabled();
  });

  it("shows no badge and the single-copy notice for a 1:1 offer", () => {
    renderRow(makeOffer({ wantedQuantity: 1 }));
    expect(screen.queryByText(withCount(ja.quantityBadge, 1))).toBeNull();
    expect(screen.getByText(ja.giveLabel).parentElement).not.toHaveTextContent("×");
    expect(screen.getByText(trJa("autoSelectNotice", { count: 1 }))).toBeInTheDocument();
    expect(screen.queryByText(trJa("autoSelectNotice", { count: 3 }))).toBeNull();
  });

  it("not_enough → disabled gray 'not enough copies', distinct from not_owned and all_listed", () => {
    renderRow(makeOffer({ wantedQuantity: 3, canAccept: "not_enough" }));
    const button = screen.getByRole("button", { name: ja.acceptButtonNotEnough });
    expect(button).toBeDisabled();
    expect(button.className).toContain("bg-gray-700");
    expect(screen.queryByText(ja.acceptButtonNotOwned)).toBeNull();
    expect(screen.queryByText(ja.acceptButtonAllListed)).toBeNull();
    // The multi-copy notice is still shown next to the (disabled) action.
    expect(screen.getByText(trJa("autoSelectNotice", { count: 3 }))).toBeInTheDocument();
  });

  it("labels my own multi-copy offer from the offerer's direction with the badge on the wanted side", () => {
    renderRow(makeOffer({ isOwnOffer: true, canAccept: undefined, wantedQuantity: 4 }));
    expect(screen.getByText(ja.myTradesWant).parentElement).toHaveTextContent(withCount(ja.quantityBadge, 4));
    expect(screen.getByText(ja.myTradesGive).parentElement).not.toHaveTextContent("×");
    // Own offers have no accept action, hence no auto-select notice.
    expect(screen.queryByText(trJa("autoSelectNotice", { count: 4 }))).toBeNull();
  });
});

describe("TradeOfferRow offered quantity (multi-copy listing)", () => {
  it("shows the ×N badge on the card the acceptor receives, not on the one they give", () => {
    renderRow(makeOffer({ offeredQuantity: 5, canAccept: "yes" }));
    const receive = screen.getByText(ja.receiveLabel).parentElement!;
    expect(receive).toHaveTextContent("Offered Dragon");
    expect(receive).toHaveTextContent(withCount(ja.quantityBadge, 5));
    expect(screen.getByText(ja.giveLabel).parentElement).not.toHaveTextContent("×");
  });

  it("shows the ×N badge on the give side of my own offer", () => {
    renderRow(makeOffer({ isOwnOffer: true, canAccept: undefined, offeredQuantity: 5 }));
    expect(screen.getByText(ja.myTradesGive).parentElement).toHaveTextContent(withCount(ja.quantityBadge, 5));
    expect(screen.getByText(ja.myTradesWant).parentElement).not.toHaveTextContent("×");
  });
});

describe("TradeBoard wanted quantity (#1789)", () => {
  beforeEach(() => {
    clearTradeListCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("renders the badge for multi-copy offers only, per row", async () => {
    const fetchMock = vi.fn(async () =>
      listResponse([
        makeOffer({ id: "multi", wantedQuantity: 3, wantedCard: { name: "Triple Slime", rarity: "common", imageUrl: null, collectionNumber: null } }),
        makeOffer({ id: "single", wantedQuantity: 1, wantedCard: { name: "Single Slime", rarity: "common", imageUrl: null, collectionNumber: null } }),
      ]),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderBoard();

    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(within(items[0]).getByText(withCount(ja.quantityBadge, 3))).toBeInTheDocument();
    expect(within(items[0]).getByText(trJa("autoSelectNotice", { count: 3 }))).toBeInTheDocument();
    expect(within(items[1]).queryByText(/×/)).toBeNull();
    expect(within(items[1]).getByText(trJa("autoSelectNotice", { count: 1 }))).toBeInTheDocument();
  });

  it("the accept dialog opened from a multi-copy row announces the count", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => listResponse([makeOffer({ wantedQuantity: 3 })])));
    renderBoard();

    fireEvent.click(await screen.findByRole("button", { name: ja.acceptButton }));
    const dialog = screen.getByRole("dialog", { name: ja.confirmModalTitle });
    expect(within(dialog).getByText(trJa("confirmModalWarning", { count: 3, receiveCount: 1 }))).toBeInTheDocument();
    expect(within(dialog).getByText(withCount(ja.quantityBadge, 3))).toBeInTheDocument();
  });

  it("refetches after TRADE_CARD_NOT_OWNED and shows the not_enough state when copies are short", async () => {
    let listCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (url.startsWith("/api/trades?")) {
        listCalls += 1;
        return listResponse([makeOffer({ wantedQuantity: 3, canAccept: listCalls === 1 ? "yes" : "not_enough" })]);
      }
      return jsonResponse(400, { code: "TRADE_CARD_NOT_OWNED" });
    }));
    renderBoard();
    fireEvent.click(await screen.findByRole("button", { name: ja.acceptButton }));
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeCardNotOwned);
    fireEvent.click(screen.getByRole("button", { name: ja.confirmModalCancelButton }));
    expect(await screen.findByRole("button", { name: ja.acceptButtonNotEnough })).toBeDisabled();
  });
});
