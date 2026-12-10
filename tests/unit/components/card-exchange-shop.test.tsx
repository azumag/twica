import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";

import CardExchangeShop from "@/components/card-exchange/CardExchangeShop";
import { MaintenanceStatusContext } from "@/components/MaintenanceStatusProvider";
import type {
  CardExchangeCardView,
  CardExchangeShopView,
} from "@/lib/card-exchange/viewer-types";
import type { MaintenanceStatusResponse } from "@/lib/maintenance/client";
import jaMessages from "../../../messages/ja.json";

// 公式交換所の視聴者画面。設計: tasks/plans/card-exchange-shop.md §6.2。
// fetch を差し替えて、選択の補助ボタン → 確認ダイアログの警告 → 送信 → 結果までを見る。

const ja = jaMessages.cardExchange;

const card = (id: string, name: string, rarity = "common"): CardExchangeCardView => ({
  id, name, rarity, imageUrl: null, imagePaddingColor: null,
});
const APPLE = card("card-apple", "Apple");
const BANANA = card("card-banana", "Banana");
const CHERRY = card("card-cherry", "Cherry");
const COIN = card("card-coin", "Coin", "rare");
const PRIZE = card("card-prize", "Prize", "legendary");

/** コモン2枚 → Coin 1枚、Coin 3枚 → Prize 1枚(残り2枚)の2段階交換。 */
const SHOP: CardExchangeShopView = {
  rules: [
    {
      id: "rule-rarity", ruleType: "rarity", inputRarity: "common", inputCard: null,
      inputQuantity: 2, outputQuantity: 1, available: true,
      outputCard: { ...COIN, remainingStock: null },
    },
    {
      id: "rule-card", ruleType: "card", inputRarity: null, inputCard: COIN,
      inputQuantity: 3, outputQuantity: 1, available: true,
      outputCard: { ...PRIZE, remainingStock: 2 },
    },
  ],
  eligibleByRarity: {
    common: [
      { ...APPLE, cardId: APPLE.id, ownedCount: 4, availableCount: 4 },
      // 1枚は出品中。
      { ...BANANA, cardId: BANANA.id, ownedCount: 3, availableCount: 2 },
      { ...CHERRY, cardId: CHERRY.id, ownedCount: 1, availableCount: 1 },
    ],
  },
  eligibleByCard: { [COIN.id]: { cardId: COIN.id, ownedCount: 12, availableCount: 12 } },
  outputUsage: { [COIN.id]: ["rule-card"] },
};

const SUCCESS = {
  success: true,
  transactionId: "tx-1",
  sets: 3,
  grantedCount: 3,
  outputCard: COIN,
  consumedItems: [],
  idempotentReplay: false,
};

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function renderShop(maintenance: "off" | "read-only" = "off") {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <MaintenanceStatusContext.Provider
        value={{ mode: maintenance } as unknown as MaintenanceStatusResponse}
      >
        <CardExchangeShop streamerId="streamer-1" />
      </MaintenanceStatusContext.Provider>
    </NextIntlClientProvider>,
  );
}

describe("CardExchangeShop", () => {
  let shop: CardExchangeShopView;
  /** POST の応答。先頭から1つずつ使う。 */
  let postResponses: Array<() => Response>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    shop = SHOP;
    postResponses = [];
    fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const next = postResponses.shift();
        return next ? next() : jsonResponse(200, SUCCESS);
      }
      if (url.includes("/history")) return jsonResponse(200, { entries: [], nextCursor: null });
      return jsonResponse(200, shop);
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
  const sentBody = (call: number) => JSON.parse(posts()[call][1].body as string);
  const shopLoads = () =>
    fetchMock.mock.calls.filter(([url, init]) => url === "/api/card-exchange/streamer-1" && init?.method !== "POST");

  const rules = () => screen.findAllByTestId("card-exchange-rule");
  /** ルールを開いて、その行を返す。 */
  async function openRule(index: number) {
    const row = (await rules())[index];
    fireEvent.click(within(row).getByRole("button", { name: ja.shop.choose }));
    return row;
  }
  const click = (scope: HTMLElement, name: string) =>
    fireEvent.click(within(scope).getByRole("button", { name }));
  const picked = (row: HTMLElement, name: string) =>
    within(row).getByLabelText(`${name} の選択枚数`).textContent;
  const exchangeButton = (scope: HTMLElement) =>
    within(scope).getByRole("button", { name: ja.shop.exchange });
  const dialog = () => screen.getByRole("dialog");
  const submit = () => fireEvent.click(within(dialog()).getByRole("button", { name: ja.confirm.submit }));

  it("fills the selection with the helper buttons (the last copy can be selected)", async () => {
    renderShop();
    const row = await openRule(0);
    expect(exchangeButton(row)).toBeDisabled();

    // 各カードを1枚残す。
    click(row, ja.shop.selectDuplicates);
    expect([picked(row, "Apple"), picked(row, "Banana"), picked(row, "Cherry")]).toEqual(["3", "1", "0"]);

    // 出せる分すべて。端数の1枚は、少ないカード(Cherry)から外れる。
    click(row, ja.shop.selectAll);
    expect([picked(row, "Apple"), picked(row, "Banana"), picked(row, "Cherry")]).toEqual(["4", "2", "0"]);
    expect(within(row).getByText("選択 6 枚 = 3 セット → 受け取り: Coin ×3")).toBeInTheDocument();

    click(row, ja.shop.clear);
    click(row, "Cherry を1枚増やす");
    expect(within(row).getByText("あと 1 枚で次のセット")).toBeInTheDocument();
    expect(exchangeButton(row)).toBeDisabled();
    expect(within(row).getByRole("button", { name: "Cherry を1枚増やす" })).toBeDisabled();
  });

  it("warns about cards that vanish or are left only as locked copies", async () => {
    renderShop();
    const row = await openRule(0);
    click(row, ja.shop.selectAll);
    fireEvent.click(exchangeButton(row));

    const vanishing = within(dialog()).getByTestId("card-exchange-vanishing");
    expect(within(vanishing).getByText("Apple")).toBeInTheDocument();
    expect(within(vanishing).queryByText("Banana")).toBeNull();
    const locked = within(dialog()).getByTestId("card-exchange-locked-only");
    expect(within(locked).getByText("Banana")).toBeInTheDocument();
    expect(within(dialog()).getByTestId("card-exchange-give-list").textContent)
      .toContain("Apple ×4");
    expect(within(dialog()).getByText(ja.confirm.irreversible)).toBeInTheDocument();
    expect(posts()).toHaveLength(0);

    click(dialog(), ja.confirm.cancel);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("sends what is on screen, reloads, and links to the rule that uses the received card", async () => {
    renderShop();
    const row = await openRule(0);
    click(row, ja.shop.selectAll);
    fireEvent.click(exchangeButton(row));
    submit();

    expect(await screen.findByText("Coin を 3 枚受け取りました")).toBeInTheDocument();
    expect(posts()[0][0]).toBe("/api/card-exchange/streamer-1/exchanges");
    expect(sentBody(0)).toEqual({
      ruleId: "rule-rarity",
      expected: {
        ruleType: "rarity", inputRarity: "common", inputCardId: null,
        inputQuantity: 2, outputCardId: COIN.id, outputQuantity: 1,
      },
      items: [{ cardId: APPLE.id, quantity: 4 }, { cardId: BANANA.id, quantity: 2 }],
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(shopLoads()).toHaveLength(2));

    fireEvent.click(screen.getByRole("button", { name: "Coin を使う交換を見る" }));
    const cardRow = (await rules())[1];
    expect(within(cardRow).getByRole("button", { name: ja.shop.close })).toHaveAttribute("aria-expanded", "true");
  });

  it("resends with the same requestId while the result is unknown, and a new one for new content", async () => {
    postResponses = [
      () => { throw new TypeError("network down"); },
      () => jsonResponse(503, { code: "EXCHANGE_BUSY" }),
      () => jsonResponse(429, { code: "RATE_LIMIT_EXCEEDED" }),
    ];
    renderShop();
    const row = await openRule(0);
    click(row, ja.shop.selectAll);
    fireEvent.click(exchangeButton(row));

    submit();
    expect(await within(dialog()).findByText(ja.errors.unknown)).toBeInTheDocument();
    submit();
    expect(await within(dialog()).findByText(ja.errors.busy)).toBeInTheDocument();
    expect(sentBody(1).requestId).toBe(sentBody(0).requestId);

    // 閉じて別の内容にすると、別の交換として新しい requestId になる。
    click(dialog(), ja.confirm.cancel);
    click(row, ja.shop.selectDuplicates);
    fireEvent.click(exchangeButton(row));
    submit();
    expect(await within(dialog()).findByText(ja.errors.rateLimited)).toBeInTheDocument();
    expect(sentBody(2).requestId).not.toBe(sentBody(0).requestId);
  });

  it("on RULE_CHANGED closes the dialog, says so and reloads the new rate without resending", async () => {
    postResponses = [() => jsonResponse(409, { code: "RULE_CHANGED" })];
    renderShop();
    const row = await openRule(0);
    click(row, ja.shop.selectAll);
    fireEvent.click(exchangeButton(row));
    shop = { ...SHOP, rules: [{ ...SHOP.rules[0], inputQuantity: 5 }, SHOP.rules[1]] };
    submit();

    expect(await screen.findByText(ja.errors.ruleChanged)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(async () => expect(within((await rules())[0]).getByText("×5")).toBeInTheDocument());
    expect(posts()).toHaveLength(1);
  });

  it("card rule: 「最大」 stops at the remaining stock", async () => {
    renderShop();
    const row = await openRule(1);
    click(row, ja.shop.max);

    // 手持ちは4セット分あるが、受け取りカードの残りは2枚。
    expect(within(row).getByText("Coin ×6 → Prize ×2")).toBeInTheDocument();
    expect(within(row).getByRole("button", { name: ja.shop.increaseSets })).toBeDisabled();
    fireEvent.click(exchangeButton(row));
    submit();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(sentBody(0).items).toEqual([{ cardId: COIN.id, quantity: 6 }]);
  });

  it("offers no exchange for a sold-out or suspended rule", async () => {
    shop = {
      ...SHOP,
      rules: [
        { ...SHOP.rules[0], available: false },
        { ...SHOP.rules[1], outputCard: { ...PRIZE, remainingStock: 0 } },
      ],
    };
    renderShop();
    const [suspended, soldOut] = await rules();

    expect(within(suspended).getByText(ja.shop.notAccepting)).toBeInTheDocument();
    expect(within(suspended).queryByRole("button")).toBeNull();
    expect(within(soldOut).getByText(ja.shop.soldOut)).toBeInTheDocument();
    expect(within(soldOut).queryByRole("button")).toBeNull();
  });

  it("cannot start an exchange during maintenance", async () => {
    renderShop("read-only");
    const row = await openRule(0);
    click(row, ja.shop.selectAll);
    expect(exchangeButton(row)).toBeDisabled();
  });

  it("shows the preparing message while the tables do not exist", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { code: "EXCHANGE_UNAVAILABLE" }));
    renderShop();
    expect(await screen.findByText(ja.shop.preparing)).toBeInTheDocument();
  });

  it("history tab: lists exchanges from the snapshot and loads the next page", async () => {
    const entry = (id: string, name: string) => ({
      id,
      createdAt: "2026-12-10T01:02:03.456789Z",
      sets: 1,
      receivedCount: 1,
      outputCard: card(`output-${id}`, name),
      consumedItems: [{ cardId: APPLE.id, name: "Apple", rarity: "common", quantity: 2 }],
    });
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith("/history")) {
        return jsonResponse(200, { entries: [entry("1", "First")], nextCursor: "next page" });
      }
      if (url.includes("/history?")) {
        return jsonResponse(200, { entries: [entry("2", "Second")], nextCursor: null });
      }
      return jsonResponse(200, SHOP);
    });
    renderShop();
    fireEvent.click(screen.getByRole("tab", { name: ja.shop.tabs.history }));

    expect(await screen.findByText("First")).toBeInTheDocument();
    expect(screen.getByText("Apple ×2")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: ja.history.more }));
    expect(await screen.findByText("Second")).toBeInTheDocument();
    expect(screen.getAllByTestId("card-exchange-history-entry")).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/card-exchange/streamer-1/history?cursor=next%20page",
      expect.anything(),
    );
    expect(screen.queryByRole("button", { name: ja.history.more })).toBeNull();
  });
});
