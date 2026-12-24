import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider, createTranslator } from "next-intl";

import TradeRequestCreateForm from "@/components/TradeRequestCreateForm";
import TradeRequestsView from "@/components/TradeRequestsView";
import TradeRequestDetailView from "@/components/TradeRequestDetailView";
import type { TradeRequestDto, TradeRequestProposalDto } from "@/lib/trade-requests";
import type { WantableCard } from "@/lib/trade";
import jaMessages from "../../../messages/ja.json";
import enMessages from "../../../messages/en.json";

const ja = jaMessages.trade;
const trJa = createTranslator({ locale: "ja", messages: jaMessages, namespace: "trade" });
const trEn = createTranslator({ locale: "en", messages: enMessages, namespace: "trade" });

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));
vi.mock("@/components/MaintenanceStatusProvider", () => ({
  useMaintenanceStatus: () => ({ mode: "off" }),
}));

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function wrap(element: React.ReactNode, locale: "ja" | "en" = "ja") {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === "ja" ? jaMessages : enMessages}>
      {element}
    </NextIntlClientProvider>,
  );
}

const CARD_A = { name: "Wanted Dragon", rarity: "epic", imageUrl: null, collectionNumber: 1 };
const CARD_B = { name: "Slime B", rarity: "common", imageUrl: null, collectionNumber: 2 };
const CARD_C = { name: "Goblin C", rarity: "rare", imageUrl: null, collectionNumber: 3 };
const CARD_E = { name: "Second Wanted", rarity: "rare", imageUrl: null, collectionNumber: 5 };
const STREAMER = { twitchDisplayName: "Chan", twitchProfileImageUrl: null };

function request(overrides: Partial<TradeRequestDto> = {}): TradeRequestDto {
  return {
    id: "req-1",
    requester: { twitchUsername: "alice", twitchDisplayName: "Alice", twitchProfileImageUrl: null },
    wantedCardId: "card-a",
    wantedStreamerId: "streamer-1",
    wantedStreamer: { id: "streamer-1", twitchUsername: "chan", ...STREAMER },
    wantedCard: CARD_A,
    mode: "choice",
    offeredStreamerId: "streamer-1",
    offeredStreamer: { id: "streamer-1", twitchUsername: "chan", ...STREAMER },
    choices: [
      { position: 1, cardId: "card-b", card: CARD_B, quantity: 1 },
      { position: 2, cardId: "card-c", card: CARD_C, quantity: 2 },
    ],
    status: "open",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    completedAt: null,
    acceptedBy: null,
    isOwnRequest: false,
    canAccept: "yes",
    wantedOwnedCount: 2,
    ...overrides,
  };
}

function proposal(overrides: Partial<TradeRequestProposalDto> = {}): TradeRequestProposalDto {
  return {
    id: "prop-1",
    requestId: "req-1",
    proposer: { twitchUsername: "bob", twitchDisplayName: "Bob", twitchProfileImageUrl: null },
    offeredCardId: "card-a",
    offeredStreamerId: "streamer-1",
    offeredCard: CARD_A,
    wantedCardId: "card-d",
    wantedStreamerId: "streamer-2",
    wantedCard: { name: "Card D", rarity: "rare", imageUrl: null, collectionNumber: 4 },
    status: "active",
    createdAt: "2026-12-01T01:00:00.000Z",
    updatedAt: "2026-12-01T01:00:00.000Z",
    completedAt: null,
    isOwnProposal: false,
    canAccept: "yes",
    wantedOwnedCount: 1,
    ...overrides,
  };
}

const WANTABLE: WantableCard[] = [
  { cardId: "card-a", name: "Wanted Dragon", rarity: "epic", imageUrl: null, collectionNumber: 1, isOwned: false },
];

describe("TradeRequestCreateForm", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts only wantedCardId and no choices", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { success: true }));
    wrap(
      <TradeRequestCreateForm
        wantedStreamerName="Chan"
        wantableCards={WANTABLE}
      />,
    );
    fireEvent.change(screen.getByLabelText(trJa("createRequestWantedCardLabel", { streamer: "Chan" })), { target: { value: "card-a" } });
    fireEvent.click(screen.getByRole("button", { name: ja.createRequestSubmit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const body = JSON.parse(fetchMock.mock.calls[0]![1].body);
    expect(body).toMatchObject({ wantedCardId: "card-a" });
    expect(body).not.toHaveProperty("choices");
  });

  it("explains when the collection has no card to ask for", () => {
    wrap(<TradeRequestCreateForm wantedStreamerName="Chan" wantableCards={[]} />);
    expect(screen.getByText(ja.createRequestNoWantedCards)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: ja.createRequestSubmit })).toBeDisabled();
  });

  it("shows localized API error copy from the error code", async () => {
    fetchMock.mockResolvedValue(jsonResponse(409, { code: "TRADE_REQUEST_LIMIT" }));
    wrap(
      <TradeRequestCreateForm
        wantedStreamerName="Chan"
        wantableCards={WANTABLE}
      />,
    );
    fireEvent.change(screen.getByLabelText(trJa("createRequestWantedCardLabel", { streamer: "Chan" })), { target: { value: "card-a" } });
    fireEvent.click(screen.getByRole("button", { name: ja.createRequestSubmit }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeRequestLimit);
  });

  it("shows English wording in en locale", () => {
    wrap(
      <TradeRequestCreateForm
        wantedStreamerName="Chan"
        wantableCards={WANTABLE}
      />,
      "en",
    );
    expect(screen.getByText(trEn("createRequestWantedCardHelp"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: trEn("createRequestSubmit") })).toBeInTheDocument();
  });
});

describe("TradeRequestsView", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", vi.fn(() => true));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists open requests, owned counts, and my requests/proposals", () => {
    wrap(
      <TradeRequestsView
        page={1}
        hasMore={false}
        openRequests={[request({ mode: "open", choices: [] })]}
        myRequests={[request({ id: "req-mine", isOwnRequest: true, offeredStreamerId: null, offeredStreamer: null, mode: "open", choices: [] })]}
        myProposals={[proposal({ isOwnProposal: true })]}
      />,
    );
    expect(screen.getByRole("heading", { name: ja.requestsTitle })).toBeInTheDocument();
    expect(screen.getByText(ja.requestsHelp)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: ja.requestCreateButton })).toHaveAttribute(
      "href",
      "/trade/new?kind=request",
    );
    expect(screen.getAllByText("Wanted Dragon").length).toBeGreaterThan(0);
    expect(screen.getByText(trJa("ownedCountBadge", { count: 2 }))).toBeInTheDocument();
    expect(screen.getAllByText(ja.requestModeOpenBadge)).toHaveLength(2);
    expect(screen.getByText(ja.requestOwnBadge)).toBeInTheDocument();
    expect(screen.getByText(ja.myProposalsTitle)).toBeInTheDocument();
    expect(screen.getByText("Card D")).toBeInTheDocument();
  });

  it("ページが複数あるときだけ、前後のページへのリンクを出す", () => {
    const view = (page: number, hasMore: boolean, openRequests = [request()]) => (
      <TradeRequestsView
        page={page}
        hasMore={hasMore}
        openRequests={openRequests}
        myRequests={[]}
        myProposals={[]}
      />
    );
    const { unmount } = wrap(view(1, false));
    expect(screen.queryByRole("navigation", { name: ja.requestsPager })).toBeNull();
    unmount();

    const second = wrap(view(2, true));
    const previous = new RegExp(ja.requestsPreviousPage);
    const next = new RegExp(ja.requestsNextPage);
    expect(screen.getByRole("link", { name: previous })).toHaveAttribute(
      "href",
      "/trade?tab=requests&page=1",
    );
    expect(screen.getByRole("link", { name: next })).toHaveAttribute(
      "href",
      "/trade?tab=requests&page=3",
    );
    second.unmount();

    // 表示中に募集が減って空になったページからも戻れる。
    wrap(view(2, false, []));
    expect(screen.getByRole("link", { name: previous })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: next })).toBeNull();
  });

  it("cancels an own open request after confirm and refreshes", async () => {
    wrap(
      <TradeRequestsView
        page={1}
        hasMore={false}
        openRequests={[]}
        myRequests={[request({ isOwnRequest: true })]}
        myProposals={[]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: ja.requestCancelButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/trades/requests/req-1/cancel");
    expect(init.method).toBe("POST");
    await waitFor(() => expect(refresh).toHaveBeenCalled());
  });

  it("does nothing when cancel confirmation is dismissed", () => {
    vi.stubGlobal("confirm", vi.fn(() => false));
    wrap(
      <TradeRequestsView
        page={1}
        hasMore={false}
        openRequests={[]}
        myRequests={[request({ isOwnRequest: true })]}
        myProposals={[]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: ja.requestCancelButton }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("withdraws an active own proposal and shows API error on failure", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(409, { code: "PROPOSAL_NOT_ACTIVE" }));
    wrap(
      <TradeRequestsView
        page={1}
        hasMore={false}
        openRequests={[]}
        myRequests={[]}
        myProposals={[proposal({ isOwnProposal: true })]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalWithdrawButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/trades/requests/req-1/proposals/prop-1/withdraw");
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorProposalNotActive);
  });

  it("shows empty states", () => {
    wrap(<TradeRequestsView page={1} hasMore={false} openRequests={[]} myRequests={[]} myProposals={[]} />);
    expect(screen.getByText(ja.requestsEmpty)).toBeInTheDocument();
    expect(screen.getByText(ja.myRequestsEmpty)).toBeInTheDocument();
  });
});

describe("TradeRequestDetailView", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("confirm", vi.fn(() => true));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("choice: selects a candidate and submits the accept request with chosenPosition", async () => {
    wrap(
      <TradeRequestDetailView
        detail={{ request: request(), proposals: [] }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    const candidateC = screen.getByRole("button", { name: /Goblin C/ });
    fireEvent.click(candidateC);
    expect(candidateC).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: ja.requestAcceptChoiceButton }));
    const dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    expect(within(dialog).getByText("Goblin C")).toBeInTheDocument();
    expect(within(dialog).getByText("Wanted Dragon")).toBeInTheDocument();
    // 候補 C は2枚セットなので、受け取る枚数（×2）が表示される。
    expect(within(dialog).getAllByText(trJa("quantityBadge", { count: 2 })).length).toBeGreaterThan(0);
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/trades/requests/req-1/accept");
    expect(JSON.parse(init.body)).toMatchObject({
      chosenPosition: 2,
      givenCardId: "card-a",
    });
    expect(await screen.findByText(ja.confirmModalSuccess)).toBeInTheDocument();
  });

  it("choice: makes the acceptor pick which wanted card to give when several are offered", async () => {
    const wantedOptions = [
      { cardId: "card-a", card: CARD_A, canAccept: "yes" as const, ownedCount: 2 },
      { cardId: "card-e", card: CARD_E, canAccept: "yes" as const, ownedCount: 1 },
    ];
    wrap(
      <TradeRequestDetailView
        detail={{
          request: request({ wantedOptions, wantedOwnedCount: 2 }),
          proposals: [],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    // 複数渡せる場合は取り違えないよう、明示的に選ぶまで応じられない。
    const acceptButton = screen.getByRole("button", { name: ja.requestAcceptChoiceButton });
    expect(acceptButton).toBeDisabled();
    expect(screen.getByText(ja.requestWantedOptionSelectPrompt)).toBeInTheDocument();

    const wantedButton = screen.getByRole("button", { name: /Second Wanted/ });
    fireEvent.click(wantedButton);
    expect(wantedButton).toHaveAttribute("aria-pressed", "true");
    expect(acceptButton).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: /Goblin C/ }));
    fireEvent.click(acceptButton);
    const dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    expect(within(dialog).getByText("Second Wanted")).toBeInTheDocument();
    expect(within(dialog).getByText("Goblin C")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      chosenPosition: 2,
      givenCardId: "card-e",
    });
  });

  it("choice: preselects the only wanted card the acceptor can give", async () => {
    const wantedOptions = [
      { cardId: "card-a", card: CARD_A, canAccept: "not_owned" as const, ownedCount: 0 },
      { cardId: "card-e", card: CARD_E, canAccept: "yes" as const, ownedCount: 1 },
    ];
    wrap(
      <TradeRequestDetailView
        detail={{
          request: request({
            wantedOptions,
            wantedCardId: "card-e",
            wantedCard: CARD_E,
            wantedOwnedCount: 1,
          }),
          proposals: [],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByRole("button", { name: /Second Wanted/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: ja.requestAcceptChoiceButton })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: ja.requestAcceptChoiceButton }));
    const dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    expect(within(dialog).getByText("Second Wanted")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      chosenPosition: 1,
      givenCardId: "card-e",
    });
  });

  it("choice: is presented as a listing (title, back link, status and cancel wording)", async () => {
    wrap(
      <TradeRequestDetailView
        detail={{ request: request({ isOwnRequest: true, canAccept: undefined }), proposals: [] }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByRole("heading", { level: 1, name: ja.candidatesDetailTitle })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: new RegExp(ja.createFlowBackToHub) })).toHaveAttribute("href", "/trade");
    expect(screen.getByText(ja.myTradesTabOpen)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: ja.cancelOfferModalConfirmButton }));
    expect(window.confirm).toHaveBeenCalledWith(ja.cancelOfferConfirm);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/trades/requests/req-1/cancel");
  });

  it("choice: disables accept when not owned", () => {
    wrap(
      <TradeRequestDetailView
        detail={{
          request: request({ canAccept: "not_owned", wantedOwnedCount: 0 }),
          proposals: [],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByText(ja.acceptButtonNotOwned)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ja.requestAcceptChoiceButton })).toBeNull();
  });

  it("choice: reuses the idempotency requestId when the accept modal is closed and reopened", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { code: "TRADE_REQUEST_BUSY" }))
      .mockResolvedValueOnce(jsonResponse(200, { success: true }));
    wrap(
      <TradeRequestDetailView
        detail={{ request: request(), proposals: [] }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: ja.requestAcceptChoiceButton }));
    let dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeRequestBusy);
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalCancelButton }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: ja.confirmModalTitle })).toBeNull(),
    );

    fireEvent.click(screen.getByRole("button", { name: ja.requestAcceptChoiceButton }));
    dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    const firstBody = JSON.parse(fetchMock.mock.calls[0]![1].body);
    const secondBody = JSON.parse(fetchMock.mock.calls[1]![1].body);
    expect(secondBody.requestId).toBe(firstBody.requestId);
    expect(secondBody.chosenPosition).toBe(1);
  });

  it("choice: anonymous sees login link", () => {
    wrap(
      <TradeRequestDetailView
        detail={{ request: request({ canAccept: undefined, wantedOwnedCount: undefined }), proposals: [] }}
        isLoggedIn={false}
        loginHref="/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Frequests%2Freq-1"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByRole("link", { name: ja.acceptButtonLoginRequired })).toHaveAttribute(
      "href",
      "/api/auth/twitch/login?redirect=true&returnTo=%2Ftrade%2Frequests%2Freq-1",
    );
  });

  it("open: requester sees proposals and accepts one through the proposal endpoint", async () => {
    const openRequest = request({
      mode: "open",
      choices: [],
      isOwnRequest: true,
      canAccept: undefined,
      wantedOwnedCount: undefined,
    });
    wrap(
      <TradeRequestDetailView
        detail={{ request: openRequest, proposals: [proposal()] }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByText(ja.requestProposalsTitle)).toBeInTheDocument();
    expect(screen.getByText(trJa("offeredByLabel", { name: "Bob" }))).toBeInTheDocument();
    expect(screen.getByText(trJa("ownedCountBadge", { count: 1 }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalAcceptButton }));
    const dialog = await screen.findByRole("dialog", { name: ja.confirmModalTitle });
    fireEvent.click(within(dialog).getByRole("button", { name: ja.confirmModalSubmitButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![0]).toBe(
      "/api/trades/requests/req-1/proposals/prop-1/accept",
    );
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toHaveProperty("requestId");
  });

  it("open: shows proposal form with catalog and submits chosen wantedCardId", async () => {
    const openRequest = request({
      mode: "open",
      choices: [],
      offeredStreamerId: null,
      offeredStreamer: null,
      canAccept: "yes",
      wantedOwnedCount: 1,
    });
    wrap(
      <TradeRequestDetailView
        detail={{ request: openRequest, proposals: [] }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={[
          {
            streamer: { id: "streamer-1", twitchUsername: "chan", ...STREAMER },
            cards: [
              {
                cardId: "card-d",
                name: "Card D",
                rarity: "rare",
                imageUrl: null,
                collectionNumber: 4,
                isOwned: false,
              },
            ],
          },
        ]}
      />,
    );
    expect(screen.getByText(trJa("requestProposalHelp", { wanted: "Wanted Dragon" }))).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(trJa("requestProposalWantedCardLabel", { streamer: "Chan" })), { target: { value: "card-d" } });
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalSubmit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/trades/requests/req-1/proposals");
    expect(JSON.parse(init.body)).toMatchObject({ wantedCardId: "card-d" });
    expect(await screen.findByText(ja.requestProposalCreated)).toBeInTheDocument();
  });

  it("open: renders an active own proposal only once on the detail view", () => {
    const openRequest = request({
      mode: "open",
      choices: [],
      offeredStreamerId: null,
      offeredStreamer: null,
      canAccept: "yes",
      wantedOwnedCount: 1,
    });
    wrap(
      <TradeRequestDetailView
        detail={{
          request: openRequest,
          proposals: [proposal({ isOwnProposal: true })],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={[]}
      />,
    );
    expect(screen.getAllByText(ja.requestProposalWithdrawButton)).toHaveLength(1);
  });

  it("open: re-proposing the same card after withdrawing uses a fresh idempotency key", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { success: true, proposalId: "prop-own" }))
      .mockResolvedValueOnce(jsonResponse(200, { success: true, proposalId: "prop-own" }))
      .mockResolvedValueOnce(jsonResponse(200, { success: true, proposalId: "prop-new" }));
    const openRequest = request({
      mode: "open",
      choices: [],
      offeredStreamerId: null,
      offeredStreamer: null,
      canAccept: "yes",
      wantedOwnedCount: 1,
    });
    const catalog = [
      {
        streamer: { id: "streamer-1", twitchUsername: "chan", ...STREAMER },
        cards: [
          {
            cardId: "card-d",
            name: "Card D",
            rarity: "rare",
            imageUrl: null,
            collectionNumber: 4,
            isOwned: false,
          } as WantableCard,
        ],
      },
    ];
    const view = (proposals: TradeRequestProposalDto[]) => (
      <NextIntlClientProvider locale="ja" messages={jaMessages}>
        <TradeRequestDetailView
          detail={{ request: openRequest, proposals }}
          isLoggedIn
          loginHref="/login"
          proposalCatalog={catalog}
        />
      </NextIntlClientProvider>
    );
    const { rerender } = render(view([]));
    const wantedLabel = trJa("requestProposalWantedCardLabel", { streamer: "Chan" });
    fireEvent.change(screen.getByLabelText(wantedLabel), { target: { value: "card-d" } });
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalSubmit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const firstKey = JSON.parse(fetchMock.mock.calls[0]![1].body).requestId;

    // リフレッシュ後: 自分の active 提案が表示される。
    rerender(view([proposal({ id: "prop-own", isOwnProposal: true, status: "active" })]));
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalWithdrawButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1]![0]).toBe(
      "/api/trades/requests/req-1/proposals/prop-own/withdraw",
    );

    // 取り下げ後: 同じカードをもう一度提案すると新しい requestId になる。
    rerender(view([proposal({ id: "prop-own", isOwnProposal: true, status: "withdrawn" })]));
    fireEvent.change(screen.getByLabelText(wantedLabel), { target: { value: "card-d" } });
    fireEvent.click(screen.getByRole("button", { name: ja.requestProposalSubmit }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const secondKey = JSON.parse(fetchMock.mock.calls[2]![1].body).requestId;
    expect(secondKey).not.toBe(firstKey);
  });

  it("open: explains when the viewer does not own the wanted card", () => {
    wrap(
      <TradeRequestDetailView
        detail={{
          request: request({ mode: "open", choices: [], canAccept: "not_owned", wantedOwnedCount: 0 }),
          proposals: [],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    expect(screen.getByText(ja.requestProposalNeedCard)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ja.requestProposalSubmit })).toBeNull();
  });

  it("requester can cancel their own open request", async () => {
    wrap(
      <TradeRequestDetailView
        detail={{
          request: request({
            mode: "open",
            choices: [],
            isOwnRequest: true,
            canAccept: undefined,
            wantedOwnedCount: undefined,
          }),
          proposals: [],
        }}
        isLoggedIn
        loginHref="/login"
        proposalCatalog={null}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: ja.requestCancelButton }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/trades/requests/req-1/cancel");
  });
});
