import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  getTradeRequestDetail: vi.fn(),
  loadTradeRequestProposalCatalog: vi.fn(),
  notFound: vi.fn(() => {
    throw new Error("NOT_FOUND");
  }),
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/trade-requests", () => ({
  getTradeRequestDetail: mocks.getTradeRequestDetail,
}));
vi.mock("@/lib/trade-request-page-data", () => ({
  loadTradeRequestProposalCatalog: mocks.loadTradeRequestProposalCatalog,
}));
vi.mock("next/navigation", () => ({ notFound: mocks.notFound }));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/components/TradeGuideLink", () => ({
  default: ({ label }: { label: string }) => <span data-testid="guide-link">{label}</span>,
}));
vi.mock("@/components/TradeRequestDetailView", () => ({
  default: (props: Record<string, unknown>) => (
    <div data-testid="trade-request-detail-view" data-props={JSON.stringify(props)} />
  ),
}));

import TradeRequestDetailPage from "@/app/trade/requests/[id]/page";

const REQUEST_ID = "22222222-2222-4222-8222-222222222222";

function request(overrides: Record<string, unknown> = {}) {
  return {
    id: REQUEST_ID,
    mode: "open",
    status: "open",
    isOwnRequest: false,
    canAccept: "yes",
    wantedOwnedCount: 1,
    wantedStreamer: { id: "streamer-1", twitchDisplayName: "Chan" },
    ...overrides,
  };
}

function viewProps() {
  return JSON.parse(
    screen.getByTestId("trade-request-detail-view").getAttribute("data-props")!,
  ) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
  mocks.getTradeRequestDetail.mockResolvedValue({
    request: request(),
    proposals: [],
  });
  mocks.loadTradeRequestProposalCatalog.mockResolvedValue([
    { streamer: { id: "streamer-1" }, cards: [{ cardId: "card-d" }] },
  ]);
});

describe("/trade/requests/[id] page", () => {
  it("404s for a malformed or hidden/missing request", async () => {
    await expect(
      TradeRequestDetailPage({ params: Promise.resolve({ id: "bad" }) }),
    ).rejects.toThrow("NOT_FOUND");
    expect(mocks.getTradeRequestDetail).not.toHaveBeenCalled();

    mocks.getTradeRequestDetail.mockResolvedValue(null);
    await expect(
      TradeRequestDetailPage({ params: Promise.resolve({ id: REQUEST_ID }) }),
    ).rejects.toThrow("NOT_FOUND");
  });

  it("loads the proposal catalogue for a logged-in viewer who can propose and passes it down", async () => {
    render(
      await TradeRequestDetailPage({
        params: Promise.resolve({ id: REQUEST_ID.toUpperCase() }),
      }),
    );
    expect(mocks.getTradeRequestDetail).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      twitchUserId: "viewer-1",
    });
    expect(mocks.loadTradeRequestProposalCatalog).toHaveBeenCalledWith({
      twitchUserId: "viewer-1",
      request: request(),
    });
    expect(viewProps()).toMatchObject({
      isLoggedIn: true,
      loginHref: `/api/auth/twitch/login?redirect=true&returnTo=${encodeURIComponent(`/trade/requests/${REQUEST_ID}`)}`,
      proposalCatalog: [{ streamer: { id: "streamer-1" }, cards: [{ cardId: "card-d" }] }],
    });
  });

  it.each([
    ["own request", { isOwnRequest: true }],
    ["no free wanted copy", { canAccept: "all_listed" }],
    ["not owned", { canAccept: "not_owned" }],
    ["choice request", { mode: "choice" }],
    ["completed request", { status: "completed" }],
  ])("does not load the proposal catalogue for %s", async (_label, overrides) => {
    mocks.getTradeRequestDetail.mockResolvedValue({
      request: request(overrides),
      proposals: [],
    });
    render(
      await TradeRequestDetailPage({ params: Promise.resolve({ id: REQUEST_ID }) }),
    );
    expect(mocks.loadTradeRequestProposalCatalog).not.toHaveBeenCalled();
    expect(viewProps().proposalCatalog).toBeNull();
  });

  it("anonymous viewers get no catalogue and a login link returning to the request", async () => {
    mocks.getSession.mockResolvedValue(null);
    render(
      await TradeRequestDetailPage({ params: Promise.resolve({ id: REQUEST_ID }) }),
    );
    expect(mocks.getTradeRequestDetail).toHaveBeenCalledWith({
      requestId: REQUEST_ID,
      twitchUserId: undefined,
    });
    expect(mocks.loadTradeRequestProposalCatalog).not.toHaveBeenCalled();
    expect(viewProps()).toMatchObject({
      isLoggedIn: false,
      proposalCatalog: null,
    });
  });
});
