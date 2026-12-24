import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider, createTranslator } from "next-intl";
import TradeCreateForm from "@/components/TradeCreateForm";
import type { TradeableOwnedCopy, WantableCard } from "@/lib/trade";
import { TRADE_REQUEST_MAX_WANTED } from "@/lib/trade-request-limits";
import jaMessages from "../../../messages/ja.json";
import enMessages from "../../../messages/en.json";

const ja = jaMessages.trade;
const trEn = createTranslator({ locale: "en", messages: enMessages, namespace: "trade" });
const push = vi.fn();
const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh }),
}));
const clearTradeListCache = vi.hoisted(() => vi.fn());
vi.mock("@/lib/use-trade-list", () => ({ clearTradeListCache }));

function copy(overrides: Partial<TradeableOwnedCopy>): TradeableOwnedCopy {
  return {
    userCardId: "uc-x",
    cardId: "card-x",
    name: "Card X",
    rarity: "common",
    imageUrl: null,
    obtainedAt: "2026-01-01T00:00:00.000Z",
    isListed: false,
    ownedCount: 1,
    ...overrides,
  };
}

// Server order: rarity/name, then obtained_at ASC within a card.
const OWNED: TradeableOwnedCopy[] = [
  copy({ userCardId: "uc-single", cardId: "card-single", name: "Single Card", ownedCount: 1 }),
  copy({ userCardId: "uc-listed", cardId: "card-listed", name: "Listed Card", ownedCount: 1, isListed: true }),
  copy({ userCardId: "uc-dup-old", cardId: "card-dup", name: "Dup Card", ownedCount: 3, isListed: true }),
  copy({ userCardId: "uc-dup-mid", cardId: "card-dup", name: "Dup Card", ownedCount: 3 }),
  copy({ userCardId: "uc-dup-new", cardId: "card-dup", name: "Dup Card", ownedCount: 3 }),
];

const WANTABLE: WantableCard[] = [
  { cardId: "card-dup", name: "Dup Card", rarity: "common", imageUrl: null, collectionNumber: 1, isOwned: true },
  { cardId: "card-want", name: "Want Card", rarity: "epic", imageUrl: null, collectionNumber: 2, isOwned: false },
  { cardId: "card-want-2", name: "Want Card Two", rarity: "rare", imageUrl: null, collectionNumber: 3, isOwned: true },
];

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function renderForm(
  props: Partial<React.ComponentProps<typeof TradeCreateForm>> = {},
  locale: "ja" | "en" = "ja",
) {
  return render(
    <NextIntlClientProvider locale={locale} messages={locale === "ja" ? jaMessages : enMessages}>
      <TradeCreateForm
        kind="offer"
        ownedCopies={OWNED}
        wantableCards={WANTABLE}
        wantableRevealsUnownedCards
        wantableRevealsUnownedNames
        maxWantedQuantity={10}
        maxOfferedQuantity={200}
        {...props}
      />
    </NextIntlClientProvider>,
  );
}

function step(name: string) {
  return screen.getByRole("region", { name });
}

function tile(region: HTMLElement, cardName: string) {
  // 選択中のカードには枚数の増減ボタンが付き、その aria-label にもカード名が入る。
  // カード本体のタイルは aria-pressed を持つので、それで絞り込む。
  return within(region)
    .getAllByRole("button", { name: new RegExp(cardName) })
    .find((element) => element.hasAttribute("aria-pressed"))!;
}

describe("TradeCreateForm (#727 §6.5)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    clearTradeListCache.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("Step 1 groups copies per card, greys out fully listed cards and badges duplicates first", () => {
    renderForm();
    const step1 = step(ja.createStep1Title);
    const buttons = within(step1).getAllByRole("button");
    // Duplicate with a listable copy is recommended first; then server order.
    expect(buttons[0]).toHaveTextContent("Dup Card");
    expect(buttons[0]).toHaveTextContent("×3");
    expect(buttons[0]).toHaveTextContent("出品中 1枚");
    expect(buttons[0]).toBeEnabled();

    const listed = tile(step1, "Listed Card");
    expect(listed).toBeDisabled();
    expect(listed).toHaveTextContent(ja.createStep1ListedBadge);
    expect(tile(step1, "Single Card")).toBeEnabled();
    expect(tile(step1, "Single Card")).not.toHaveTextContent("×");
  });

  it("Step 2 lists only the server-provided candidates, marks unowned ones and blocks the same card", () => {
    renderForm();
    const step2 = step(ja.createStep2Title);
    expect(within(step2).getAllByRole("button")).toHaveLength(WANTABLE.length);
    expect(within(step2).getByRole("button", { name: /Want Card(?! Two)/ })).toHaveTextContent(ja.createStep2UnownedBadge);
    expect(within(step2).getByRole("button", { name: /Want Card Two/ })).not.toHaveTextContent(ja.createStep2UnownedBadge);

    fireEvent.click(tile(step(ja.createStep1Title), "Dup Card"));
    expect(within(step2).getByRole("button", { name: /Dup Card/ })).toBeDisabled();
  });

  describe("exchange-target restriction (streamer list applied to the offered card)", () => {
    const names = (region: HTMLElement) =>
      within(region).getAllByRole("button").map((button) => button.textContent ?? "");

    it("keeps every candidate until a restricted card is chosen, then narrows to the allowed cards in server order", () => {
      // card-single is restricted to card-want-2 only; card-dup has no rule.
      renderForm({ allowedWantedByOfferedCardId: { "card-single": ["card-want-2"] } });
      const step1 = step(ja.createStep1Title);
      const step2 = step(ja.createStep2Title);
      expect(names(step2).filter((text) => /Card/.test(text))).toHaveLength(3);

      fireEvent.click(tile(step1, "Single Card"));
      expect(screen.getByText(ja.createStep2RestrictedNotice)).toBeInTheDocument();
      const narrowed = names(step(ja.createStep2Title));
      expect(narrowed.some((text) => /Want Card Two/.test(text))).toBe(true);
      expect(narrowed.some((text) => /Want Card(?! Two)/.test(text))).toBe(false);
      expect(narrowed.some((text) => /Dup Card/.test(text))).toBe(false);

      // A card without a rule restores the full list and drops the notice.
      fireEvent.click(tile(step1, "Dup Card"));
      expect(screen.queryByText(ja.createStep2RestrictedNotice)).toBeNull();
      expect(names(step(ja.createStep2Title)).filter((text) => /Card/.test(text))).toHaveLength(3);
    });

    it("drops a wanted selection that the newly chosen offered card does not allow, so it cannot be submitted", () => {
      renderForm({ allowedWantedByOfferedCardId: { "card-single": ["card-want-2"] } });
      const step1 = step(ja.createStep1Title);
      fireEvent.click(tile(step1, "Dup Card"));
      fireEvent.click(within(step(ja.createStep2Title)).getByRole("button", { name: /Want Card(?! Two)/ }));
      expect(screen.getByRole("button", { name: ja.createSubmitButton })).toBeEnabled();

      fireEvent.click(tile(step1, "Single Card"));
      // "Want Card" is outside the streamer's list: no selection survives, submit is disabled.
      expect(screen.getByRole("button", { name: ja.createSubmitButton })).toBeDisabled();
    });

    it("explains when a restricted card currently has no requestable card (empty list)", () => {
      renderForm({ allowedWantedByOfferedCardId: { "card-single": [] } });
      fireEvent.click(tile(step(ja.createStep1Title), "Single Card"));
      expect(screen.getByText(ja.createStep2RestrictedEmpty)).toBeInTheDocument();
      expect(screen.queryByText(ja.createStep2Empty)).toBeNull();
      expect(screen.getByRole("button", { name: ja.createSubmitButton })).toBeDisabled();
    });
  });

  it("shows the owned-only notice when the wanted channel hides unowned cards", () => {
    renderForm({ wantableRevealsUnownedCards: false });
    expect(screen.getByText(ja.createStep2UnrevealedNotice)).toBeInTheDocument();
    // 未所持カードが候補に無いので、#N の案内は出さない。
    expect(screen.queryByText(ja.createStep2NumberOnlyNotice)).toBeNull();
  });

  it("explains that unowned cards are chosen by display number when names are hidden (#2070 follow-up)", () => {
    renderForm({
      wantableRevealsUnownedCards: true,
      wantableRevealsUnownedNames: false,
      // 名前が非公開の未所持カードが候補に含まれる状態。
      wantableCards: [WANTABLE[0], { ...WANTABLE[1], name: "" }],
    });
    expect(screen.getByText(ja.createStep2NumberOnlyNotice)).toBeInTheDocument();
    expect(screen.queryByText(ja.createStep2UnrevealedNotice)).toBeNull();
    // 旧「名前だけ公開」前提の案内は撤去済み（キー自体が存在しない）。
    expect(ja).not.toHaveProperty("createStep2NameOnlyNotice");
  });

  it("does not show the number-only notice when every candidate is owned", () => {
    renderForm({
      wantableRevealsUnownedCards: true,
      wantableRevealsUnownedNames: false,
      // 未所持カードが 1 枚も無ければ #N 表記も発生しない。
      wantableCards: [WANTABLE[0]],
    });
    expect(screen.queryByText(ja.createStep2NumberOnlyNotice)).toBeNull();
    expect(screen.queryByText(ja.createStep2UnrevealedNotice)).toBeNull();
  });

  it("does not show either notice when the wanted channel reveals names", () => {
    renderForm({ wantableRevealsUnownedCards: true, wantableRevealsUnownedNames: true });
    expect(screen.queryByText(ja.createStep2NumberOnlyNotice)).toBeNull();
    expect(screen.queryByText(ja.createStep2UnrevealedNotice)).toBeNull();
  });

  it("labels hidden-name choices by #N / deleted and keeps the server order (#2070 follow-up)", () => {
    // サーバー順（rarity_order → 表示番号 → cardId）をそのまま渡す。
    const wantable: WantableCard[] = [
      { cardId: "c-named", name: "Named Card", rarity: "common", imageUrl: null, collectionNumber: 1, isOwned: true },
      { cardId: "c-number", name: "", rarity: "rare", imageUrl: null, collectionNumber: 9, isOwned: false },
      { cardId: "c-deleted", name: "", rarity: "epic", imageUrl: null, collectionNumber: null, isOwned: false },
    ];
    renderForm({
      wantableCards: wantable,
      wantableRevealsUnownedCards: true,
      wantableRevealsUnownedNames: false,
    });
    const step2 = step(ja.createStep2Title);
    const buttons = within(step2).getAllByRole("button");
    // DOM 順 = サーバー順。名前でソートし直していないことを、並びごと固定する。
    expect(buttons).toHaveLength(3);
    expect(buttons[0]).toHaveTextContent("Named Card");
    expect(buttons[1]).toHaveTextContent("#9");
    expect(buttons[2]).toHaveTextContent(ja.deletedCardName);
    // 名前が空でも空白のタイルにしない。
    expect(buttons[1].textContent).not.toBe("");
  });

  it("embeds the #N label in the confirmation summary when the wanted name is hidden", () => {
    renderForm({
      wantableRevealsUnownedNames: false,
      wantableCards: [
        { cardId: "c-number", name: "", rarity: "rare", imageUrl: null, collectionNumber: 9, isOwned: false },
      ],
    });
    fireEvent.click(tile(step(ja.createStep1Title), "Single Card"));
    fireEvent.click(tile(step(ja.createStep2Title), "#9"));
    // 確認文の wantedCard は name を直接埋め込まず共通ヘルパーを通す。
    expect(step(ja.createConfirmTitle)).toHaveTextContent("#9");
  });

  it("confirms and POSTs the card with a quantity and the selection-bound requestId", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1" } }));
    renderForm();
    const submit = screen.getByRole("button", { name: ja.createSubmitButton });
    expect(submit).toBeDisabled();
    expect(screen.getByText(ja.createConfirmPending)).toBeInTheDocument();

    fireEvent.click(tile(step(ja.createStep1Title), "Dup Card"));
    fireEvent.click(within(step(ja.createStep2Title)).getByRole("button", { name: /Want Card Two/ }));
    expect(screen.getByText("渡す Dup Card ⇄ 欲しい Want Card Two で出品します")).toBeInTheDocument();
    fireEvent.click(submit);

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=offer"));
    // The board's cached pages predate the new offer: dropped before navigating.
    expect(clearTradeListCache).toHaveBeenCalledTimes(1);
    expect(clearTradeListCache.mock.invocationCallOrder[0]).toBeLessThan(push.mock.invocationCallOrder[0]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/trades");
    const body = JSON.parse(init.body as string);
    // The server picks the copies: the card form carries no copy id.
    expect(body.offeredCardId).toBe("card-dup");
    expect(body.offeredQuantity).toBe(1);
    expect(body).not.toHaveProperty("offeredUserCardId");
    expect(body.wantedCardId).toBe("card-want-2");
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    // #1789: an untouched quantity selector posts the classic 1:1 offer.
    expect(body.wantedQuantity).toBe(1);
  });

  it("reuses the requestId when retrying the same selection and regenerates it when the selection changes", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { code: "TRADE_BUSY" }));
    renderForm();
    const step1 = step(ja.createStep1Title);
    const step2 = step(ja.createStep2Title);
    const submit = () => fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
    const lastRequestId = () => JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string).requestId;

    fireEvent.click(tile(step1, "Single Card"));
    fireEvent.click(within(step2).getByRole("button", { name: /Want Card Two/ }));
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeBusy);
    const first = lastRequestId();

    submit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await screen.findByRole("button", { name: ja.createSubmitButton });
    expect(lastRequestId()).toBe(first);

    // Change the wanted card → new key.
    fireEvent.click(within(step2).getByRole("button", { name: /Want Card(?! Two)/ }));
    submit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    await screen.findByRole("button", { name: ja.createSubmitButton });
    const second = lastRequestId();
    expect(second).not.toBe(first);

    // Change the offered card → new key again.
    fireEvent.click(tile(step1, "Dup Card"));
    submit();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
    await screen.findByRole("button", { name: ja.createSubmitButton });
    expect(lastRequestId()).not.toBe(second);
  });

  it.each([
    ["TRADE_OFFER_LIMIT", 409, ja.errorTradeOfferLimit],
    ["TRADE_DISABLED", 403, ja.errorTradeDisabled],
    ["TRADE_CARD_ALREADY_LISTED", 409, ja.errorTradeCardAlreadyListed],
    ["TRADE_WANTED_CARD_UNAVAILABLE", 400, ja.errorTradeWantedCardUnavailable],
    // #1790: the form was opened before the streamer made the card non-wantable.
    ["TRADE_WANTED_CARD_NOT_WANTABLE", 409, ja.errorTradeWantedCardNotWantable],
  ])("shows the inline copy for %s", async (code, status, text) => {
    fetchMock.mockResolvedValue(jsonResponse(status, { error: "x", code }));
    renderForm();
    fireEvent.click(tile(step(ja.createStep1Title), "Single Card"));
    fireEvent.click(within(step(ja.createStep2Title)).getByRole("button", { name: /Want Card Two/ }));
    fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
    expect(await screen.findByRole("alert")).toHaveTextContent(text);
    expect(push).not.toHaveBeenCalled();
    expect(clearTradeListCache).not.toHaveBeenCalled();
  });

  it("preselects initialOfferedCardId only when it is a listable card", () => {
    renderForm({ initialOfferedCardId: "card-single" });
    expect(tile(step(ja.createStep1Title), "Single Card")).toHaveAttribute("aria-pressed", "true");
  });

  it("ignores an initialOfferedCardId whose copies are all listed", () => {
    renderForm({ initialOfferedCardId: "card-listed" });
    expect(tile(step(ja.createStep1Title), "Listed Card")).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByText(ja.createConfirmPending)).toBeInTheDocument();
  });

  it("explains when the viewer has nothing to give", () => {
    renderForm({ ownedCopies: [] });
    expect(screen.getByText(ja.createStep1Empty)).toBeInTheDocument();
  });

  describe("wanted quantity (#1789)", () => {
    const quantitySelect = () => within(step(ja.createStep2Title)).getByRole("combobox");
    const select = (cardTile: string, wantedTile: RegExp) => {
      fireEvent.click(tile(step(ja.createStep1Title), cardTile));
      fireEvent.click(within(step(ja.createStep2Title)).getByRole("button", { name: wantedTile }));
    };
    const bodyOf = (call: number) => JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);

    it("offers 1..maxWantedQuantity (default 1) with the localized label", () => {
      renderForm({ maxWantedQuantity: 4 });
      const el = quantitySelect();
      expect(within(step(ja.createStep2Title)).getByText(ja.createStep2QuantityLabel)).toBeInTheDocument();
      expect(el).toHaveValue("1");
      expect(within(el).getAllByRole("option").map((option) => option.textContent)).toEqual(
        ["1枚", "2枚", "3枚", "4枚"],
      );
    });

    it.each(["ja", "en"] as const)("exposes the unit in every %s option's text and accessible name", (locale) => {
      renderForm({}, locale);
      const messages = locale === "ja" ? jaMessages : enMessages;
      const el = screen.getByRole("combobox", { name: messages.trade.createStep2QuantityLabel });
      const options = within(el).getAllByRole("option");
      expect(options).toHaveLength(10);
      expect(el).toHaveValue("1");

      options.forEach((option, index) => {
        const count = index + 1;
        const name = locale === "ja" ? `${count}枚` : `${count} ${count === 1 ? "copy" : "copies"}`;
        expect(option).toHaveTextContent(name);
        expect(option).toHaveAccessibleName(name);
        // The readable unit is presentation only; selected/posted values stay numeric.
        expect(option).toHaveAttribute("value", String(count));
      });
    });

    it("is hidden while there is nothing to pick", () => {
      renderForm({ wantableCards: [] });
      expect(screen.getByText(ja.createStep2Empty)).toBeInTheDocument();
      expect(screen.queryByRole("combobox")).toBeNull();
    });

    it("posts the selected quantity and confirms it in the multiple summary", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1", wantedQuantity: 3 } }));
      renderForm();
      select("Dup Card", /Want Card Two/);
      // 1:1 keeps the classic summary.
      expect(screen.getByText("渡す Dup Card ⇄ 欲しい Want Card Two で出品します")).toBeInTheDocument();

      fireEvent.change(quantitySelect(), { target: { value: "3" } });
      expect(screen.getByText("渡す Dup Card ⇄ 欲しい Want Card Two ×3 で出品します")).toBeInTheDocument();
      expect(screen.queryByText("渡す Dup Card ⇄ 欲しい Want Card Two で出品します")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=offer"));
      expect(bodyOf(0)).toMatchObject({
        offeredCardId: "card-dup",
        offeredQuantity: 1,
        wantedCardId: "card-want-2",
        wantedQuantity: 3,
      });
    });

    describe("rollback to a server that ignores wantedQuantity (#1792 item 1)", () => {
      const submit = () => fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));

      it.each([
        ["omits wantedQuantity (pre-#1789 response shape)", { id: "o-1" }],
        ["stores a different quantity", { id: "o-1", wantedQuantity: 1 }],
      ])("does not report success when the server %s: shows the cancel guidance and stays on the form", async (_label, tradeOffer) => {
        fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer }));
        renderForm();
        select("Single Card", /Want Card Two/);
        fireEvent.change(quantitySelect(), { target: { value: "3" } });

        submit();

        const alert = await screen.findByRole("alert");
        expect(alert).toHaveTextContent(ja.errorTradeQuantityMismatch.replace("{requested}", "3").replace("{stored}", "1"));
        expect(alert).toHaveTextContent("マイトレード");
        expect(push).not.toHaveBeenCalled();
        // An offer exists now, so the cached board / my-trades pages are stale.
        expect(clearTradeListCache).toHaveBeenCalled();
        // The form is usable again (not stuck in "submitting").
        expect(screen.getByRole("button", { name: ja.createSubmitButton })).toBeEnabled();
      });

      it("uses the English guidance in the en locale", async () => {
        fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1" } }));
        renderForm({}, "en");
        const en = enMessages.trade;
        fireEvent.click(within(screen.getByRole("region", { name: en.createStep1Title })).getByRole("button", { name: /Single Card/ }));
        fireEvent.click(within(screen.getByRole("region", { name: en.createStep2Title })).getByRole("button", { name: /Want Card Two/ }));
        fireEvent.change(screen.getByRole("combobox", { name: en.createStep2QuantityLabel }), { target: { value: "2" } });

        fireEvent.click(screen.getByRole("button", { name: en.createSubmitButton }));

        // The English wording renders the stored/requested counts through ICU
        // plurals, so a count of 1 must come out as "1 copy" (never "1 copies").
        expect(await screen.findByRole("alert")).toHaveTextContent(
          trEn("errorTradeQuantityMismatch", { requested: 2, stored: 1 }),
        );
        expect(push).not.toHaveBeenCalled();
      });

      it("keeps the normal success path for a 1:1 offer on an old server (absent means one copy)", async () => {
        fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1" } }));
        renderForm();
        select("Single Card", /Want Card Two/);

        submit();

        await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=offer"));
        expect(screen.queryByRole("alert")).toBeNull();
      });
    });

    it("sends a number (not the select's string value)", async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1", wantedQuantity: 10 } }));
      renderForm();
      select("Single Card", /Want Card Two/);
      fireEvent.change(quantitySelect(), { target: { value: "10" } });
      fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(bodyOf(0).wantedQuantity).toBe(10);
    });

    it("reuses the requestId for the same quantity and issues a new one when the quantity changes", async () => {
      fetchMock.mockImplementation(async () => jsonResponse(503, { code: "TRADE_BUSY" }));
      renderForm();
      const submit = () => fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
      const idOf = (call: number) => bodyOf(call).requestId;
      const settle = () => screen.findByRole("button", { name: ja.createSubmitButton });

      select("Single Card", /Want Card Two/);
      fireEvent.change(quantitySelect(), { target: { value: "3" } });
      submit();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await settle();

      // Retrying the identical selection (same quantity) replays the same key.
      submit();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
      await settle();
      expect(idOf(1)).toBe(idOf(0));

      // Only the quantity changes → a different offer → a new key, otherwise
      // the server would replay the old ×3 offer instead of creating ×2.
      fireEvent.change(quantitySelect(), { target: { value: "2" } });
      submit();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      await settle();
      expect(bodyOf(2).wantedQuantity).toBe(2);
      expect(idOf(2)).not.toBe(idOf(0));

      // Going back to the first quantity is still a fresh key (the ref holds
      // only the latest selection), never the stale one.
      fireEvent.change(quantitySelect(), { target: { value: "3" } });
      submit();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
      expect(bodyOf(3).wantedQuantity).toBe(3);
      expect(idOf(3)).not.toBe(idOf(2));
    });

    it("clears a previous error when the quantity changes and is disabled while submitting", async () => {
      let resolveFetch: (value: Response) => void = () => {};
      fetchMock
        .mockImplementationOnce(async () => jsonResponse(503, { code: "TRADE_BUSY" }))
        .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolveFetch = resolve; }));
      renderForm();
      select("Single Card", /Want Card Two/);
      fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
      expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeBusy);

      fireEvent.change(quantitySelect(), { target: { value: "2" } });
      expect(screen.queryByRole("alert")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: ja.createSubmitButton }));
      await vi.waitFor(() => expect(quantitySelect()).toBeDisabled());
      resolveFetch(jsonResponse(503, { code: "TRADE_BUSY" }));
      await vi.waitFor(() => expect(quantitySelect()).toBeEnabled());
    });
  });
});

describe("TradeCreateForm kind and auction (#1791, #2080)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    clearTradeListCache.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const durationRadio = (name: string) => screen.getByRole("radio", { name });
  const auctionSubmit = () => screen.getByRole("button", { name: ja.createAuctionSubmitButton });

  it("offer kind: shows the card and wanted-card steps, with no kind switch or partner picker", () => {
    renderForm({ kind: "offer" });
    expect(screen.getByRole("region", { name: ja.createStep1Title })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: ja.createStep2Title })).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: ja.createAuctionStep2Title })).toBeNull();
    // #2080: the kind and the counterpart channel are decided by /trade/new.
    // No kind radios are left, and the only link is the back link to the hub.
    expect(screen.queryByRole("radio")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute("href", "/trade");
    expect(links[0]).toHaveTextContent(ja.createFlowBackToHub);
  });

  it("auction kind: shows the card and deadline steps, with no kind switch or partner picker", () => {
    renderForm({ kind: "auction" });
    expect(screen.getByRole("region", { name: ja.createAuctionStep1Title })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: ja.createStep2Title })).toBeNull();
    const deadline = screen.getByRole("group", { name: ja.createAuctionStep2Title });
    // Only the three duration radios remain: no kind radios, no partner links.
    expect(
      within(deadline)
        .getAllByRole("radio")
        .map((radio) => radio.getAttribute("value")),
    ).toEqual(["24", "72", "168"]);
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.getAllByRole("link")).toHaveLength(1);
    expect(auctionSubmit()).toBeDisabled();
  });

  it("requires both a card and an explicit deadline, then POSTs the auction and returns to the hub", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { auction: { id: "a-1" }, idempotentReplay: false }));
    renderForm({ kind: "auction" });
    expect(screen.getByText(ja.createAuctionConfirmPending)).toBeInTheDocument();
    fireEvent.click(tile(step(ja.createAuctionStep1Title), "Dup Card"));
    expect(auctionSubmit()).toBeDisabled();
    fireEvent.click(durationRadio(ja.createAuctionDuration3d));
    expect(
      screen.getByText(`Dup Card を期限 ${ja.createAuctionDuration3d} のオークションに出品します`),
    ).toBeInTheDocument();
    fireEvent.click(auctionSubmit());

    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=auction"));
    expect(clearTradeListCache).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/trades/auctions");
    const body = JSON.parse(init.body as string);
    expect(body).toMatchObject({ offeredCardId: "card-dup", offeredQuantity: 1, durationHours: 72 });
    expect(body).not.toHaveProperty("offeredUserCardId");
    expect(body.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body).not.toHaveProperty("wantedCardId");
  });

  it("reuses the requestId for the same card + deadline and issues a new one when the deadline changes", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { code: "TRADE_BUSY" }));
    renderForm({ kind: "auction" });
    fireEvent.click(tile(step(ja.createAuctionStep1Title), "Single Card"));
    fireEvent.click(durationRadio(ja.createAuctionDuration24h));
    fireEvent.click(auctionSubmit());
    await screen.findByText(ja.errorTradeBusy);
    fireEvent.click(auctionSubmit());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(auctionSubmit()).toBeEnabled());
    fireEvent.click(durationRadio(ja.createAuctionDuration7d));
    fireEvent.click(auctionSubmit());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const ids = fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string).requestId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
    expect(JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string).durationHours).toBe(168);
  });

  it("shows the API copy on failure, e.g. the shared open limit or the deploy window", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(409, { code: "TRADE_OFFER_LIMIT" }))
      .mockResolvedValueOnce(jsonResponse(503, { code: "TRADE_AUCTION_UNAVAILABLE" }));
    renderForm({ kind: "auction" });
    fireEvent.click(tile(step(ja.createAuctionStep1Title), "Single Card"));
    fireEvent.click(durationRadio(ja.createAuctionDuration24h));
    fireEvent.click(auctionSubmit());
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeOfferLimit);
    fireEvent.click(auctionSubmit());
    await vi.waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(ja.errorTradeAuctionUnavailable));
    expect(push).not.toHaveBeenCalled();
  });

  it("disables the submit button while the auction request is in flight", async () => {
    let resolveFetch!: (response: Response) => void;
    fetchMock.mockImplementation(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    }));
    renderForm({ kind: "auction" });
    fireEvent.click(tile(step(ja.createAuctionStep1Title), "Single Card"));
    fireEvent.click(durationRadio(ja.createAuctionDuration24h));
    fireEvent.click(auctionSubmit());
    const busy = screen.getByRole("button", { name: ja.createSubmitting });
    expect(busy).toBeDisabled();
    fireEvent.click(busy);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolveFetch(jsonResponse(503, { code: "TRADE_BUSY" }));
    await vi.waitFor(() => expect(auctionSubmit()).toBeEnabled());
  });

});

describe("TradeCreateForm offered quantity (multi-copy listing)", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    clearTradeListCache.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** `free` unlisted copies plus `listed` locked ones of a card named "Stack Card". */
  const stack = (free: number, listed = 0): TradeableOwnedCopy[] =>
    Array.from({ length: free + listed }, (_, index) =>
      copy({
        userCardId: `uc-stack-${index}`,
        cardId: "card-stack",
        name: "Stack Card",
        ownedCount: free + listed,
        isListed: index >= free,
      }),
    );
  const input = () => screen.getByRole("spinbutton", { name: ja.createStep1QuantityLabel });
  const button = (name: string) => screen.getByRole("button", { name });
  const chooseStack = () => fireEvent.click(tile(step(ja.createStep1Title), "Stack Card"));
  const chooseWanted = () =>
    fireEvent.click(within(step(ja.createStep2Title)).getByRole("button", { name: /Want Card Two/ }));
  const bodyOf = (call: number) => JSON.parse((fetchMock.mock.calls[call][1] as RequestInit).body as string);
  const type = (value: string) => {
    fireEvent.change(input(), { target: { value } });
    fireEvent.blur(input());
  };

  it("appears once a card is chosen, capped at the number of free copies", () => {
    renderForm({ ownedCopies: stack(3, 2) });
    expect(screen.queryByRole("spinbutton")).toBeNull();
    chooseStack();
    expect(input()).toHaveValue(1);
    expect(input()).toHaveAttribute("min", "1");
    expect(input()).toHaveAttribute("max", "3");
  });

  it("is capped at maxOfferedQuantity when more copies are free", () => {
    renderForm({ ownedCopies: stack(250), maxOfferedQuantity: 200 });
    chooseStack();
    expect(input()).toHaveAttribute("max", "200");
    fireEvent.click(button(ja.createStep1QuantityMax));
    expect(input()).toHaveValue(200);
  });

  it.each([
    ["99", 3],
    ["0", 1],
    ["-4", 1],
    ["1.6", 2],
    ["", 1],
  ])("rounds and clamps the typed value %j to %i on blur", (typed, expected) => {
    renderForm({ ownedCopies: stack(3) });
    chooseStack();
    type(typed);
    expect(input()).toHaveValue(expected);
  });

  it("steps with the − / ＋ buttons and disables them at the bounds", () => {
    renderForm({ ownedCopies: stack(2) });
    chooseStack();
    expect(button(ja.createStep1QuantityDecrease)).toBeDisabled();
    fireEvent.click(button(ja.createStep1QuantityIncrease));
    expect(input()).toHaveValue(2);
    expect(button(ja.createStep1QuantityIncrease)).toBeDisabled();
    expect(button(ja.createStep1QuantityMax)).toBeDisabled();
    fireEvent.click(button(ja.createStep1QuantityDecrease));
    expect(input()).toHaveValue(1);
  });

  it("goes back to 1 when another card is chosen", () => {
    renderForm({ ownedCopies: [...stack(3), copy({ userCardId: "uc-single", cardId: "card-single", name: "Single Card" })] });
    chooseStack();
    type("3");
    // Clicking the already chosen card keeps the quantity.
    chooseStack();
    expect(input()).toHaveValue(3);
    fireEvent.click(tile(step(ja.createStep1Title), "Single Card"));
    expect(input()).toHaveValue(1);
    chooseStack();
    expect(input()).toHaveValue(1);
  });

  it("shows the count in the summary and POSTs it, with a new requestId when it changes", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(503, { code: "TRADE_BUSY" }));
    renderForm({ ownedCopies: stack(5) });
    chooseStack();
    chooseWanted();
    type("3");
    expect(screen.getByText("渡す Stack Card ×3 ⇄ 欲しい Want Card Two で出品します")).toBeInTheDocument();

    fireEvent.click(button(ja.createSubmitButton));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(0)).toMatchObject({ offeredCardId: "card-stack", offeredQuantity: 3 });

    await vi.waitFor(() => expect(button(ja.createSubmitButton)).toBeEnabled());
    type("4");
    fireEvent.click(button(ja.createSubmitButton));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(bodyOf(1).offeredQuantity).toBe(4);
    expect(bodyOf(1).requestId).not.toBe(bodyOf(0).requestId);
  });

  it("sends the clamped value even if the input was not blurred", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { tradeOffer: { id: "o-1" } }));
    renderForm({ ownedCopies: stack(3) });
    chooseStack();
    chooseWanted();
    fireEvent.change(input(), { target: { value: "50" } });
    fireEvent.click(button(ja.createSubmitButton));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(0).offeredQuantity).toBe(3);
  });

  it("puts the quantity into the auction summary and POST body", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { auction: { id: "a-1" } }));
    renderForm({ kind: "auction", ownedCopies: stack(5) });
    fireEvent.click(tile(step(ja.createAuctionStep1Title), "Stack Card"));
    type("5");
    fireEvent.click(screen.getByRole("radio", { name: ja.createAuctionDuration24h }));
    expect(
      screen.getByText(`Stack Card ×5 を期限 ${ja.createAuctionDuration24h} のオークションに出品します`),
    ).toBeInTheDocument();
    fireEvent.click(button(ja.createAuctionSubmitButton));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodyOf(0)).toMatchObject({ offeredCardId: "card-stack", offeredQuantity: 5, durationHours: 24 });
  });

  it("re-renders the page and restarts the quantity when the server has fewer free copies", async () => {
    fetchMock.mockResolvedValue(jsonResponse(409, { code: "TRADE_NOT_ENOUGH_CARDS" }));
    renderForm({ ownedCopies: stack(3) });
    chooseStack();
    chooseWanted();
    type("3");
    fireEvent.click(button(ja.createSubmitButton));
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeNotEnoughCards);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(input()).toHaveValue(1);
  });
});

describe("several cards to pick from", () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  const names = ["One", "Two", "Three", "Four", "Five", "Six"];
  const owned = names.flatMap((name, index) =>
    [1, 2].map((n) =>
      copy({ userCardId: `uc-${index}-${n}`, cardId: `card-${index}`, name: `Give ${name}`, ownedCount: 2 })));
  const wantable: WantableCard[] = [
    { cardId: "card-1", name: "Give Two", rarity: "common", imageUrl: null, collectionNumber: 1, isOwned: true },
    { cardId: "card-want", name: "Want Card", rarity: "epic", imageUrl: null, collectionNumber: 2, isOwned: false },
    ...["Want Two", "Want Three", "Want Four", "Want Five", "Want Six"].map((name, index) => ({
      cardId: `card-want-${index + 2}`,
      name,
      rarity: "rare" as const,
      imageUrl: null,
      collectionNumber: index + 3,
      isOwned: index % 2 === 0,
    })),
  ];
  const giveTile = (name: string) => tile(step(ja.createStep1Title), `Give ${name}`);
  const wantTile = (name: string) => tile(step(ja.createStep2Title), name);
  const submitButton = () => screen.getByRole("button", { name: ja.createSubmitButton });

  beforeEach(() => {
    push.mockReset();
    refresh.mockReset();
    clearTradeListCache.mockReset();
    fetchMock = vi.fn(async () => jsonResponse(200, { success: true }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderMulti(props: Partial<React.ComponentProps<typeof TradeCreateForm>> = {}) {
    renderForm({ ownedCopies: owned, wantableCards: wantable, ...props });
    fireEvent.click(screen.getByRole("checkbox", { name: new RegExp(ja.createCandidatesToggle) }));
  }

  it("is off by default (choosing another card replaces the first) and absent for auctions", () => {
    renderForm({ ownedCopies: owned, wantableCards: wantable });
    fireEvent.click(giveTile("One"));
    fireEvent.click(giveTile("Two"));
    expect(giveTile("One")).toHaveAttribute("aria-pressed", "false");
    expect(giveTile("Two")).toHaveAttribute("aria-pressed", "true");
  });

  it("does not offer the option for auctions", () => {
    renderForm({ kind: "auction", ownedCopies: owned, wantableCards: [] });
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("posts the candidates with their quantities to the request API and lands on the listing notice", async () => {
    renderMulti();
    fireEvent.click(giveTile("One"));
    fireEvent.click(giveTile("Three"));
    fireEvent.change(screen.getByRole("spinbutton", { name: /Give Three/ }), { target: { value: "2" } });
    fireEvent.click(wantTile("Want Card"));

    // 候補が2種類以上なら欲しい枚数は1枚固定で、件数の上限の案内も変わる。
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(
      screen.getByText(
        ja.createCandidatesWantedNotice.replace("{max}", String(TRADE_REQUEST_MAX_WANTED)),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(ja.createLimitNotice)).toBeNull();
    expect(screen.getByText(/Give One \/ Give Three ×2/)).toBeInTheDocument();

    fireEvent.click(submitButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=offer"));
    expect(clearTradeListCache).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/trades/requests");
    expect(JSON.parse(init.body)).toEqual({
      wantedCardId: "card-want",
      choices: [{ cardId: "card-0", quantity: 1 }, { cardId: "card-2", quantity: 2 }],
      requestId: expect.any(String),
    });
  });

  it("stays a regular listing while only one card is chosen", async () => {
    renderMulti();
    fireEvent.click(giveTile("One"));
    fireEvent.click(wantTile("Want Card"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "3" } });
    fireEvent.click(submitButton());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/trades");
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body)).toMatchObject({
      offeredCardId: "card-0",
      offeredQuantity: 1,
      wantedCardId: "card-want",
      wantedQuantity: 3,
    });
  });

  it("lets the other person pick among several wanted cards", async () => {
    renderMulti();
    fireEvent.click(giveTile("One"));
    fireEvent.click(wantTile("Want Card"));
    fireEvent.click(wantTile("Want Two"));

    // 欲しいカードが2種類以上でも候補つき出品になり、枚数は1枚固定。
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText(/Want Card \/ Want Two/)).toBeInTheDocument();
    expect(screen.queryByText(ja.createLimitNotice)).toBeNull();

    fireEvent.click(submitButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith("/trade?listed=offer"));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/trades/requests");
    expect(JSON.parse(init.body)).toEqual({
      wantedCardId: "card-want",
      otherWantedCardIds: ["card-want-2"],
      choices: [{ cardId: "card-0", quantity: 1 }],
      requestId: expect.any(String),
    });
  });

  it("allows at most five wanted cards, toggles one off and keeps only the first when switched off", () => {
    renderMulti();
    fireEvent.click(giveTile("One"));
    const wantedNames = ["Want Card", "Want Two", "Want Three", "Want Four", "Want Five"];
    for (const name of wantedNames) fireEvent.click(wantTile(name));
    expect(wantTile("Want Six")).toBeDisabled();
    fireEvent.click(wantTile("Want Two"));
    expect(wantTile("Want Two")).toHaveAttribute("aria-pressed", "false");
    expect(wantTile("Want Six")).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(
      wantedNames.filter((name) => wantTile(name).getAttribute("aria-pressed") === "true"),
    ).toEqual(["Want Card"]);
  });

  it("allows at most five cards, removes one on a second click and keeps only the first when switched off", () => {
    renderMulti();
    for (const name of names.slice(0, 5)) fireEvent.click(giveTile(name));
    expect(giveTile("Six")).toBeDisabled();
    fireEvent.click(giveTile("Five"));
    expect(giveTile("Five")).toHaveAttribute("aria-pressed", "false");
    expect(giveTile("Six")).toBeEnabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(names.filter((name) => giveTile(name).getAttribute("aria-pressed") === "true")).toEqual(["One"]);
  });

  it("does not let a candidate be the wanted card", () => {
    renderMulti();
    fireEvent.click(giveTile("One"));
    fireEvent.click(wantTile("Give Two"));
    expect(submitButton()).toBeEnabled();
    fireEvent.click(giveTile("Two"));
    expect(wantTile("Give Two")).toBeDisabled();
    expect(submitButton()).toBeDisabled();
  });

  it("offers only wanted cards that every candidate allows", () => {
    renderMulti({ allowedWantedByOfferedCardId: { "card-0": ["card-1", "card-want"], "card-2": ["card-1"] } });
    fireEvent.click(giveTile("One"));
    expect(wantTile("Want Card")).toBeInTheDocument();
    fireEvent.click(giveTile("Three"));
    expect(within(step(ja.createStep2Title)).queryByRole("button", { name: /Want Card/ })).toBeNull();
  });

  it("reuses the requestId on a retry and renews it when a candidate quantity changes", async () => {
    fetchMock.mockImplementation(async () => jsonResponse(409, { code: "TRADE_REQUEST_LIMIT" }));
    renderMulti();
    fireEvent.click(giveTile("One"));
    fireEvent.click(giveTile("Three"));
    fireEvent.click(wantTile("Want Card"));
    fireEvent.click(submitButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(ja.errorTradeRequestLimit);
    fireEvent.click(submitButton());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await screen.findByRole("alert");
    fireEvent.change(screen.getByRole("spinbutton", { name: /Give One/ }), { target: { value: "2" } });
    fireEvent.click(submitButton());
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    const ids = fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).requestId);
    expect(ids[1]).toBe(ids[0]);
    expect(ids[2]).not.toBe(ids[0]);
  });
});
