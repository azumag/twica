import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider, createTranslator } from "next-intl";

import type { DirectOfferDto, DirectOfferFlow, OfferCandidate } from "@/lib/trade-direct-offers";
import jaMessages from "../../../messages/ja.json";
import enMessages from "../../../messages/en.json";

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  refresh: vi.fn(),
  postTradeJson: vi.fn(),
  loadDirectOfferFlow: vi.fn(),
  getSession: vi.fn(),
  mode: { current: "off" },
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  redirect: (url: string) => {
    throw new Error(`REDIRECT:${url}`);
  },
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("next-intl/server", async () => {
  const { createTranslator: create } = await import("next-intl");
  const messages = (await import("../../../messages/ja.json")).default;
  return {
    getTranslations: async (namespace: string) =>
      create({ locale: "ja", messages, namespace: namespace as never }),
  };
});
vi.mock("@/components/MaintenanceStatusProvider", () => ({
  useMaintenanceStatus: () => ({ mode: mocks.mode.current }),
}));
vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/trade-direct-offers", () => ({ loadDirectOfferFlow: mocks.loadDirectOfferFlow }));
vi.mock("@/lib/trade-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trade-client")>()),
  postTradeJson: mocks.postTradeJson,
}));

import DirectOfferPage from "@/app/trade/offers/[streamerId]/page";
import DirectOfferForm from "@/components/DirectOfferForm";
import DirectOfferHub from "@/components/DirectOfferHub";
import DirectOfferList from "@/components/DirectOfferList";
import {
  DirectOfferNameSetting,
  DirectOfferStreamerSettingsPanel,
} from "@/components/DirectOfferSettings";

const t = createTranslator({ locale: "ja", messages: jaMessages, namespace: "directOffers" });
const tTrade = createTranslator({ locale: "ja", messages: jaMessages, namespace: "trade" });

function wrap(element: React.ReactNode, locale: "ja" | "en" = "ja") {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={locale === "ja" ? jaMessages : enMessages}
      // 文言の欠落をキー名の表示で済ませず、テストを失敗させる。
      onError={(error) => {
        throw error;
      }}
    >
      {element}
    </NextIntlClientProvider>,
  );
}

const card = (n: number, name = `Card ${n}`) => ({
  cardId: `card-${n}`,
  name,
  rarity: name ? "common" : "",
  imageUrl: null,
  collectionNumber: n,
});
const candidate = (n: number, over: Partial<OfferCandidate> = {}): OfferCandidate => ({
  cardId: `card-${n}`,
  card: card(n),
  freeCount: 2,
  recommended: false,
  preselected: false,
  ...over,
});
const STREAMER = { id: "11111111-1111-4111-8111-111111111111", displayName: "Chan", profileImageUrl: null };
const offer = (over: Partial<DirectOfferDto> = {}): DirectOfferDto => ({
  id: "offer-1",
  role: "received",
  status: "open",
  partner: null,
  streamer: STREAMER,
  wantedCard: card(1),
  choices: [
    { position: 1, card: card(2), chosen: false, usable: true },
    { position: 2, card: card(3), chosen: false, usable: false },
  ],
  acceptState: "ok",
  createdAt: "2026-12-24T00:00:00.000Z",
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mode.current = "off";
  mocks.postTradeJson.mockResolvedValue({ ok: true, data: { success: true } });
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
});

describe("DirectOfferForm", () => {
  it("おすすめを選んだ状態で始まり、選んだ候補を送って一覧へ進む", async () => {
    wrap(
      <DirectOfferForm
        holderRef="ref"
        wantedCardId="card-1"
        candidates={[candidate(2, { recommended: true, preselected: true }), candidate(3)]}
      />,
    );
    expect(screen.getByRole("button", { name: /Card 2/ })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: /Card 3/ }));
    fireEvent.click(screen.getByRole("button", { name: t("sendButton") }));
    await waitFor(() =>
      expect(mocks.push).toHaveBeenCalledWith("/trade?tab=offers&listed=direct-offer"),
    );
    expect(mocks.postTradeJson).toHaveBeenCalledWith("/api/trades/direct-offers", {
      holderRef: "ref",
      wantedCardId: "card-1",
      choiceCardIds: ["card-2", "card-3"],
      requestId: expect.any(String),
    });
  });

  it("候補は5種まで。失敗したら理由を出し、同じ選択の再送は同じ冪等キーを使う", async () => {
    mocks.postTradeJson.mockResolvedValue({ ok: false, code: "DIRECT_OFFER_LIMIT" });
    wrap(
      <DirectOfferForm
        holderRef="ref"
        wantedCardId="card-1"
        candidates={[2, 3, 4, 5, 6].map((n) => candidate(n, { preselected: true })).concat(candidate(7))}
      />,
    );
    expect(screen.getByRole("button", { name: /Card 7/ })).toBeDisabled();
    const send = screen.getByRole("button", { name: t("sendButton") });
    fireEvent.click(send);
    expect(await screen.findByRole("alert")).toHaveTextContent(tTrade("errorDirectOfferLimit"));
    fireEvent.click(send);
    await waitFor(() => expect(mocks.postTradeJson).toHaveBeenCalledTimes(2));
    const ids = mocks.postTradeJson.mock.calls.map(([, body]) => body.requestId);
    expect(ids[0]).toBe(ids[1]);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it("メンテナンス中は送れない", () => {
    mocks.mode.current = "read_only";
    wrap(
      <DirectOfferForm
        holderRef="ref"
        wantedCardId="card-1"
        candidates={[candidate(2, { preselected: true })]}
      />,
    );
    expect(screen.getByRole("button", { name: t("sendButton") })).toBeDisabled();
  });
});

describe("DirectOfferList", () => {
  it("受け手は候補を1つ選び、確認してから成立させる", async () => {
    wrap(<DirectOfferList offers={[offer()]} emptyText="" />);
    expect(screen.getByText(t("anonymous"))).toBeInTheDocument();
    const acceptButton = screen.getByRole("button", { name: t("acceptButton") });
    expect(acceptButton).toBeDisabled();
    const radios = screen.getAllByRole("radio");
    expect(radios[1]).toBeDisabled(); // 無効になったカードは選べない
    fireEvent.click(radios[0]);
    fireEvent.click(acceptButton);
    const dialog = screen.getByRole("dialog");
    expect(mocks.postTradeJson).not.toHaveBeenCalled();
    expect(within(dialog).getByText("Card 1")).toBeInTheDocument();
    expect(within(dialog).getByText("Card 2")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: t("acceptButton") }));
    expect(await screen.findByRole("status")).toHaveTextContent(t("done.accept"));
    expect(mocks.postTradeJson).toHaveBeenCalledWith("/api/trades/direct-offers/offer-1/accept", {
      position: 1,
      requestId: expect.any(String),
    });
    expect(mocks.refresh).toHaveBeenCalled();
    // ダイアログが閉じてボタンが DOM から消えても、フォーカスは完了文へ移る。
    await waitFor(() => expect(screen.getByRole("status")).toHaveFocus());
  });

  it("応答だけ失われたとき開き直しの再試行は同じ冪等キーを使い、成立確認で破棄する", async () => {
    // 1回目はネットワークエラー(成立したか分からない)、開き直した2回目は成功する。
    // サーバー側の冪等処理が効くのは同じキーで届いたときだけなので、開き直しても
    // キーが変わらないことが二重成立を防ぐ契約になる。
    mocks.postTradeJson
      .mockResolvedValueOnce({ ok: false, networkError: true })
      .mockResolvedValue({ ok: true, data: { success: true } });
    wrap(<DirectOfferList offers={[offer()]} emptyText="" />);
    fireEvent.click(screen.getAllByRole("radio")[0]);
    fireEvent.click(screen.getByRole("button", { name: t("acceptButton") }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("acceptButton") }));
    await waitFor(() => expect(mocks.postTradeJson).toHaveBeenCalledTimes(1));

    // エラー表示のままダイアログを閉じて開き直し、再送する。
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("backButton") }));
    fireEvent.click(screen.getByRole("button", { name: t("acceptButton") }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("acceptButton") }));
    expect(await screen.findByRole("status")).toHaveTextContent(t("done.accept"));

    const ids = mocks.postTradeJson.mock.calls.map(([, body]) => body.requestId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);

    // 成立をサーバーが確認したあと開き直すと新しいキーになる(使い回しは成立まで)。
    fireEvent.click(screen.getByRole("button", { name: t("acceptButton") }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("acceptButton") }));
    await waitFor(() => expect(mocks.postTradeJson).toHaveBeenCalledTimes(3));
    const thirdId = mocks.postTradeJson.mock.calls[2][1].requestId;
    expect(thirdId).not.toBe(ids[0]);
  });

  it("送り手には取消だけを出す", async () => {
    wrap(<DirectOfferList offers={[offer({ role: "sent" })]} emptyText="" />);
    expect(screen.queryByRole("button", { name: t("acceptButton") })).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("cancelButton") }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: t("cancelButton") }));
    await waitFor(() =>
      expect(mocks.postTradeJson).toHaveBeenCalledWith("/api/trades/direct-offers/offer-1/cancel", {}),
    );
  });

  it("成立できない理由を出し、断ることはできる", () => {
    wrap(<DirectOfferList offers={[offer({ acceptState: "no_free_copy" })]} emptyText="" />);
    expect(screen.getByText(t("noFreeCopyNotice"))).toBeInTheDocument();
    expect(screen.getByRole("button", { name: t("acceptButton") })).toBeDisabled();
    expect(screen.getByRole("button", { name: t("declineButton") })).toBeEnabled();
  });

  it("成立後は選ばれたカードだけを見せ、操作を出さない。空なら案内を出す", () => {
    const choices = offer().choices.map((c) => ({ ...c, chosen: c.position === 2 }));
    const { unmount } = wrap(
      <DirectOfferList offers={[offer({ status: "completed", choices })]} emptyText="" />,
    );
    expect(screen.getByText("Card 3")).toBeInTheDocument();
    expect(screen.queryByText("Card 2")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    unmount();
    wrap(<DirectOfferList offers={[]} emptyText="nothing" />);
    expect(screen.getByText("nothing")).toBeInTheDocument();
  });
});

describe("settings", () => {
  it("保存に失敗したら、画面の値を保存済みの値に戻す", async () => {
    wrap(<DirectOfferNameSetting initialShowName={false} />);
    const toggle = screen.getByRole("checkbox", { name: t("nameSetting.label") });
    mocks.postTradeJson.mockResolvedValue({ ok: false, code: "INTERNAL_ERROR" });
    fireEvent.click(toggle);
    expect(await screen.findByRole("alert")).toHaveTextContent(t("settings.saveError"));
    expect(toggle).not.toBeChecked();
    mocks.postTradeJson.mockResolvedValue({ ok: true, data: { success: true } });
    fireEvent.click(toggle);
    expect(await screen.findByRole("status")).toHaveTextContent(t("settings.saved"));
    expect(toggle).toBeChecked();
    expect(mocks.postTradeJson).toHaveBeenLastCalledWith("/api/trades/direct-offers/settings", {
      showName: true,
    });
  });

  it("配信者設定はトグルを即時保存し、見せ方は保存ボタンで確定する", async () => {
    wrap(
      <DirectOfferStreamerSettingsPanel
        initialSettings={{ enabled: false, cardDisplay: "number", namesAllowed: true }}
      />,
    );
    fireEvent.click(screen.getByRole("checkbox", { name: t("settings.enabled") }));
    await screen.findByRole("status");
    // ラジオを選んだだけでは保存されない（矢印キーでまたぐ途中の値が送られない）。
    mocks.postTradeJson.mockClear();
    fireEvent.click(screen.getByRole("radio", { name: t("settings.displays.text") }));
    expect(mocks.postTradeJson).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("settings.saveDisplay") }));
    await waitFor(() =>
      expect(mocks.postTradeJson).toHaveBeenLastCalledWith(
        "/api/trades/direct-offers/streamer-settings",
        { enabled: true, cardDisplay: "text", namesAllowed: true },
      ),
    );
    // 保存済みの値に追いついたのでボタンは消える。
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: t("settings.saveDisplay") })).not.toBeInTheDocument(),
    );
  });

  it("見せ方の保存に失敗すると元の値へ戻り、ボタンは残る", async () => {
    mocks.postTradeJson.mockResolvedValue({ ok: false, code: "INTERNAL_ERROR" });
    wrap(
      <DirectOfferStreamerSettingsPanel
        initialSettings={{ enabled: true, cardDisplay: "number", namesAllowed: true }}
      />,
    );
    fireEvent.click(screen.getByRole("radio", { name: t("settings.displays.image") }));
    fireEvent.click(screen.getByRole("button", { name: t("settings.saveDisplay") }));
    expect(await screen.findByRole("alert")).toHaveTextContent(t("settings.saveError"));
    // ロールバックで保存済みの number との差が残るので、確定ボタンは出たまま。
    expect(screen.getByRole("button", { name: t("settings.saveDisplay") })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: t("settings.displays.image") })).toBeChecked();
  });
});

describe("DirectOfferHub", () => {
  const data = {
    received: [],
    sent: [],
    collections: [STREAMER],
    hasDisabled: true,
    ownChannelDisabled: true,
    showName: false,
  };

  it("使えるコレクションへのリンクと、オフのコレクションの注記・自分の設定へのリンクを出す", async () => {
    const { unmount } = wrap(await DirectOfferHub({ data, canUseStreamerFeatures: true }));
    expect(screen.getByRole("link", { name: "Chan" })).toHaveAttribute(
      "href",
      `/trade/offers/${STREAMER.id}`,
    );
    expect(screen.getByText(new RegExp(t("hub.disabledNote")))).toBeInTheDocument();
    expect(screen.getByRole("link", { name: t("hub.ownSettingsLink") })).toHaveAttribute(
      "href",
      "/dashboard/account",
    );
    unmount();
    // 設定欄を開けない人には、設定へのリンクを出さない
    wrap(await DirectOfferHub({ data, canUseStreamerFeatures: false }));
    expect(screen.queryByRole("link", { name: t("hub.ownSettingsLink") })).toBeNull();
  });

  it("取得に失敗したら再読み込みを促す", async () => {
    wrap(await DirectOfferHub({ data: null, canUseStreamerFeatures: false }));
    expect(screen.getByRole("alert")).toHaveTextContent(t("loadError"));
  });
});

describe("/trade/offers/[streamerId]", () => {
  const flow: DirectOfferFlow = {
    streamer: STREAMER,
    wantedCards: [{ card: card(4, ""), owned: false }],
    wanted: null,
    holders: null,
    target: null,
  };
  const page = async (searchParams: Record<string, string> = {}) =>
    wrap(
      await DirectOfferPage({
        params: Promise.resolve({ streamerId: STREAMER.id }),
        searchParams: Promise.resolve(searchParams),
      }),
    );
  const CARD_ID = "22222222-2222-4222-8222-222222222222";

  it("未ログインならログインへ送り、相手の参照は戻り先に含めない", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expect(page({ card: CARD_ID, to: "secret-ref" })).rejects.toThrow(
      `REDIRECT:/api/auth/twitch/login?redirect=true&returnTo=${encodeURIComponent(
        `/trade/offers/${STREAMER.id}?card=${CARD_ID}`,
      )}`,
    );
  });

  it("番号だけのカードは #N で選べる", async () => {
    mocks.loadDirectOfferFlow.mockResolvedValue(flow);
    await page();
    expect(screen.getByRole("link", { name: /#4/ })).toHaveAttribute(
      "href",
      `/trade/offers/${STREAMER.id}?card=card-4`,
    );
  });

  it("相手の一覧では、匿名と、持っているカードの一部を見せる", async () => {
    mocks.loadDirectOfferFlow.mockResolvedValue({
      ...flow,
      wanted: card(4),
      holders: { items: [{ ref: "ref-1", partner: null, cards: [card(5)] }], page: 1, hasMore: true },
    });
    await page({ card: CARD_ID });
    const link = screen.getByRole("link", { name: new RegExp(t("anonymous")) });
    expect(link).toHaveAttribute("href", `/trade/offers/${STREAMER.id}?card=card-4&to=ref-1`);
    expect(within(link).getByText("Card 5")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: new RegExp(t("nextPage")) })).toHaveAttribute(
      "href",
      `/trade/offers/${STREAMER.id}?card=card-4&page=2`,
    );
  });

  it("相手を選ぶと、相手のカードと送信フォームを出す", async () => {
    mocks.loadDirectOfferFlow.mockResolvedValue({
      ...flow,
      wanted: card(4),
      target: { ref: "ref-1", partner: null, heldCards: [card(5)], candidates: [candidate(6)] },
    });
    await page({ card: CARD_ID, to: "ref-1" });
    expect(screen.getByText("Card 5")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Card 6/ })).toBeInTheDocument();
  });

  it("使えないコレクションと取得失敗を区別して案内する", async () => {
    mocks.loadDirectOfferFlow.mockResolvedValue(null);
    const { unmount } = await page();
    expect(screen.getByText(t("collectionUnavailable"))).toBeInTheDocument();
    unmount();
    mocks.loadDirectOfferFlow.mockRejectedValue(new Error("db"));
    await page();
    expect(screen.getByRole("alert")).toHaveTextContent(t("loadError"));
  });
});

describe("English copy", () => {
  it("renders without missing messages", async () => {
    wrap(<DirectOfferList offers={[offer()]} emptyText="" />, "en");
    expect(screen.getByRole("button", { name: enMessages.directOffers.declineButton })).toBeEnabled();
  });
});
