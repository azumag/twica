import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import CardExchangeSettings from "@/components/CardExchangeSettings";
import { MaintenanceStatusContext } from "@/components/MaintenanceStatusProvider";
import type { CardExchangeRuleSettings } from "@/lib/card-exchange/streamer-rules";
import type { MaintenanceStatusResponse } from "@/lib/maintenance/client";
import jaMessages from "../../../messages/ja.json";

const ja = jaMessages.cardExchange.settings;

const card = (
  id: string,
  name: string,
  overrides: Partial<CardExchangeRuleSettings["cards"][number]> = {},
): CardExchangeRuleSettings["cards"][number] => ({
  id,
  name,
  rarity: "rare",
  isActive: true,
  maxIssuanceCount: null,
  remainingStock: null,
  isCompletionReward: false,
  ...overrides,
});

const CARDS = [
  card("card-coin", "Coin", { isActive: false }),
  card("card-prize", "Prize", { maxIssuanceCount: 5, remainingStock: 2 }),
  card("card-reward", "Reward", { isCompletionReward: true }),
  card("card-plain", "Plain", { rarity: "common" }),
];

const SAVED_RULE = {
  id: "rule-1",
  ruleType: "rarity" as const,
  inputRarity: "common",
  inputCardId: null,
  inputQuantity: 1,
  outputCardId: "card-coin",
  outputQuantity: 1,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: false,
};

const SAVED_CARD_RULE = {
  id: "rule-card-1",
  ruleType: "card" as const,
  inputRarity: null,
  inputCardId: "card-plain",
  inputQuantity: 1,
  outputCardId: "card-coin",
  outputQuantity: 1,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: false,
};

function renderSettings(
  settings: CardExchangeRuleSettings | null = {
    cards: CARDS,
    rules: [SAVED_RULE],
    rarities: ["common", "rare"],
  },
  maintenance: "off" | "read-only" = "off",
) {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <MaintenanceStatusContext.Provider
        value={{ mode: maintenance } as unknown as MaintenanceStatusResponse}
      >
        <CardExchangeSettings settings={settings} />
      </MaintenanceStatusContext.Provider>
    </NextIntlClientProvider>,
  );
}

const rows = () => screen.queryAllByTestId("card-exchange-rule-row");
const select = (row: HTMLElement, label: string) => within(row).getByLabelText(label);
const optionValues = (element: HTMLElement) =>
  within(element).getAllByRole("option").map((option) => (option as HTMLOptionElement).value);
const saveButton = () => screen.getByRole("button", { name: ja.save });

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const MOSAIC_PREFIX = "/api/streamer/card-exchange-mosaic/";
const isMosaicRequest = (input: unknown) =>
  typeof input === "string" && input.startsWith(MOSAIC_PREFIX);
const isRulesPut = (input: unknown, init?: RequestInit) =>
  input === "/api/streamer/card-exchange-rules" && init?.method === "PUT";

describe("CardExchangeSettings", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => jsonResponse(200, { success: true, rules: [SAVED_RULE] }));
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  // モザイク ON の行があると、ルール保存の前にモザイク確認の通信が入るので、保存の PUT だけを数える。
  const sentBody = (call: number) =>
    JSON.parse(
      fetchMock.mock.calls.filter(([input, init]) => isRulesPut(input, init))[call][1].body as string,
    );
  const sentRules = (call = 0) => sentBody(call).rules;
  const sentDeleteIds = (call = 0) => sentBody(call).deleteRuleIds;

  it("shows a preparing message when the settings could not be loaded", () => {
    renderSettings(null);
    expect(screen.getByText(ja.unavailable)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: ja.save })).toBeNull();
  });

  it("keeps the id of an unchanged rule, and treats a changed input or output as a new rule", async () => {
    renderSettings();
    const [row] = rows();
    expect(within(row).queryByText(ja.replacedNotice)).toBeNull();

    fireEvent.change(select(row, ja.outputCard), { target: { value: "card-prize" } });
    expect(within(row).getByText(ja.replacedNotice)).toBeInTheDocument();
    // 元の値に戻せば、同じルール(同じ id)に戻る。
    fireEvent.change(select(row, ja.outputCard), { target: { value: "card-coin" } });
    expect(within(row).queryByText(ja.replacedNotice)).toBeNull();
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByText(ja.messages.saved)).toBeInTheDocument());
    expect(sentRules()[0].id).toBe("rule-1");

    fireEvent.change(select(rows()[0], ja.inputRarity), { target: { value: "rare" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(sentRules(1)[0]).not.toHaveProperty("id");
  });

  it("sends explicit deleteRuleIds for removed rows and rows replaced by editing immutable fields", async () => {
    renderSettings();
    // 保存済みの行の入力を変えると id を外して送る(削除して追加)ので、
    // 元の id は deleteRuleIds に入る。
    fireEvent.change(select(rows()[0], ja.inputRarity), { target: { value: "rare" } });
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentRules()[0]).not.toHaveProperty("id");
    expect(sentDeleteIds()).toEqual(["rule-1"]);

    // 保存成功後に行を削除すると、その id だけが deleteRuleIds に入る。
    fetchMock.mockClear();
    fireEvent.click(within(rows()[0]).getByRole("button", { name: ja.remove }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentRules()).toEqual([]);
    expect(sentDeleteIds()).toEqual(["rule-1"]);
  });

  it("does not carry deletion state past a successful save", async () => {
    renderSettings();
    fireEvent.click(within(rows()[0]).getByRole("button", { name: ja.remove }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentDeleteIds()).toEqual(["rule-1"]);

    // 成功後は削除済み。次の保存では deleteRuleIds は空に戻る
    // (新しい行はサーバーの応答に無いので、再び消そうとしない)。
    fetchMock.mockClear();
    fireEvent.click(saveButton());
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(sentDeleteIds()).toEqual([]);
  });

  it("offers capped cards as input and excludes same-as-output and completion reward cards", () => {
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: ja.addCardRule }));
    const row = rows()[1];
    fireEvent.change(select(row, ja.outputCard), { target: { value: "card-coin" } });

    // card-prize has an issuance limit and is still offered as an input.
    expect(optionValues(select(row, ja.inputCard))).toEqual(["", "card-prize", "card-reward", "card-plain"]);
    expect(optionValues(select(row, ja.outputCard))).toEqual(["", "card-coin", "card-prize", "card-plain"]);
  });

  it("shows the notes for an inactive, limited or two-step output card", () => {
    renderSettings();
    expect(screen.getByText(ja.warnings.inactiveOutput)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: ja.addCardRule }));
    const row = rows()[1];
    fireEvent.change(select(row, ja.inputCard), { target: { value: "card-coin" } });
    fireEvent.change(select(row, ja.outputCard), { target: { value: "card-prize" } });
    fireEvent.change(select(row, ja.inputQuantity), { target: { value: "10" } });

    expect(screen.getByText(/残り 2 枚/)).toBeInTheDocument();
    expect(screen.getByText("このカードは「Coin ×10 → Prize」で使えます")).toBeInTheDocument();
  });

  it("warns about saved values that are no longer valid and keeps them selected", () => {
    renderSettings({
      cards: CARDS,
      rarities: ["common"],
      rules: [
        { ...SAVED_RULE, inputRarity: "gone" },
        {
          ...SAVED_RULE,
          id: "rule-2",
          ruleType: "card",
          inputRarity: null,
          inputCardId: "card-prize",
          outputCardId: "card-reward",
        },
      ],
    });
    const [rarityRow, cardRow] = rows();

    expect(within(rarityRow).getByText(ja.warnings.unknownRarity)).toBeInTheDocument();
    expect(select(rarityRow, ja.inputRarity)).toHaveValue("gone");
    expect(within(cardRow).getByText(ja.warnings.rewardOutput)).toBeInTheDocument();
    expect(select(cardRow, ja.inputCard)).toHaveValue("card-prize");
    expect(select(cardRow, ja.outputCard)).toHaveValue("card-reward");
  });

  it("marks the rows of a cycle and keeps the input after a failed save", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(400, { code: "EXCHANGE_RULE_CYCLE", cycle: [{ ruleIndex: 1, id: null }] }),
    );
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: ja.addCardRule }));
    fireEvent.change(select(rows()[1], ja.inputCard), { target: { value: "card-plain" } });
    fireEvent.change(select(rows()[1], ja.outputCard), { target: { value: "card-coin" } });

    fireEvent.click(saveButton());

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(ja.errors.cycle));
    expect(rows()[0]).not.toHaveAttribute("data-invalid");
    expect(rows()[1]).toHaveAttribute("data-invalid", "true");
    expect(select(rows()[1], ja.inputCard)).toHaveValue("card-plain");
  });

  it("does not send twice while a save is in flight", async () => {
    let resolve!: (response: Response) => void;
    fetchMock.mockReturnValue(new Promise<Response>((done) => { resolve = done; }));
    renderSettings();

    fireEvent.click(saveButton());
    fireEvent.click(screen.getByRole("button", { name: ja.saving }));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    resolve(jsonResponse(200, { success: true, rules: [SAVED_RULE] }));
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it("cannot save while a row is incomplete", () => {
    renderSettings();
    fireEvent.click(screen.getByRole("button", { name: ja.addRarityRule }));
    expect(saveButton()).toBeDisabled();
  });

  it("rule ごとに受け取りカードのモザイク表示を切り替えて保存できる", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) return new Response(null, { status: 204 });
      return jsonResponse(200, {
        success: true,
        rules: [{ ...SAVED_RULE, mosaicOutput: true }],
      });
    });
    renderSettings();
    const [row] = rows();
    const checkbox = within(row).getByRole("checkbox", { name: ja.mosaicOutput });
    expect(checkbox).not.toBeChecked();
    expect(screen.getByText(ja.mosaicOutputHelp)).toBeInTheDocument();

    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    // ON にした時点でその受け取りカードの作成が始まる。
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `${MOSAIC_PREFIX}card-coin`,
        expect.objectContaining({ method: "GET", credentials: "include" }),
      ),
    );
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByText(ja.messages.saved)).toBeInTheDocument());
    const rulesCall = fetchMock.mock.calls.find(([input, init]) => isRulesPut(input, init));
    expect(rulesCall).toBeDefined();
    expect(JSON.parse(rulesCall![1].body as string).rules[0]).toMatchObject({
      id: "rule-1",
      mosaicOutput: true,
    });
  });

  it("モザイク ON の行の受け取りカードを選び直すと新しいカードの作成を始める", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) return new Response(null, { status: 204 });
      return jsonResponse(200, { success: true, rules: [] });
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [{ ...SAVED_RULE, mosaicOutput: true }],
    });
    // 画面を開いただけでは作り始めない。
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.change(select(rows()[0], ja.outputCard), { target: { value: "card-plain" } });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `${MOSAIC_PREFIX}card-plain`,
        expect.objectContaining({ method: "GET", credentials: "include" }),
      ),
    );
    expect(fetchMock).not.toHaveBeenCalledWith(
      `${MOSAIC_PREFIX}card-coin`,
      expect.anything(),
    );
  });

  it("保存時はモザイク作成を待ってからルールを保存し、進み具合を表示する", async () => {
    let resolveMosaic!: (response: Response) => void;
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) {
        return new Promise<Response>((resolve) => {
          resolveMosaic = resolve;
        });
      }
      return Promise.resolve(
        jsonResponse(200, { success: true, rules: [{ ...SAVED_RULE, mosaicOutput: true }] }),
      );
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [{ ...SAVED_RULE, mosaicOutput: true }],
    });

    fireEvent.click(saveButton());
    expect(await screen.findByText("モザイク画像を作成中 0/1")).toBeInTheDocument();
    // モザイクの確認が終わるまでルールの保存は送らない。
    expect(fetchMock.mock.calls.some(([input, init]) => isRulesPut(input, init))).toBe(false);

    resolveMosaic(new Response(null, { status: 204 }));
    await waitFor(() => expect(screen.getByText(ja.messages.saved)).toBeInTheDocument());
    expect(screen.queryByText(/モザイク画像を作成中/)).toBeNull();
    const mosaicIndex = fetchMock.mock.calls.findIndex(([input]) => isMosaicRequest(input));
    const rulesIndex = fetchMock.mock.calls.findIndex(([input, init]) => isRulesPut(input, init));
    expect(mosaicIndex).toBeGreaterThanOrEqual(0);
    expect(rulesIndex).toBeGreaterThan(mosaicIndex);
  });

  it("モザイク画像を作れなくてもルールは保存し、保存成功後に作り直しを案内する", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) {
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      }
      return jsonResponse(200, { success: true, rules: [{ ...SAVED_RULE, mosaicOutput: true }] });
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [{ ...SAVED_RULE, mosaicOutput: true }],
    });

    fireEvent.click(saveButton());
    await waitFor(() =>
      // 失敗したカードの名前が並ぶ。
      expect(screen.getByText(/モザイク画像を作れなかったカードがあります（.+）/)).toBeInTheDocument(),
    );
    const mosaicIndex = fetchMock.mock.calls.findIndex(([input]) => isMosaicRequest(input));
    const rulesCallIndex = fetchMock.mock.calls.findIndex(([input, init]) => isRulesPut(input, init));
    expect(mosaicIndex).toBeGreaterThanOrEqual(0);
    expect(rulesCallIndex).toBeGreaterThan(mosaicIndex);
    expect(JSON.parse(fetchMock.mock.calls[rulesCallIndex][1].body as string).rules[0]).toMatchObject({
      id: "rule-1",
      mosaicOutput: true,
    });
  });

  it("保存済みのモザイク設定をチェックボックスに反映する", () => {
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [{ ...SAVED_RULE, mosaicOutput: true }],
    });
    expect(within(rows()[0]).getByRole("checkbox", { name: ja.mosaicOutput })).toBeChecked();
  });

  it("入力カードのモザイク表示はカード個別ルールにだけ出し、既定は OFF", () => {
    renderSettings();
    // レアリティ別ルールの行には入力カードが無いのでチェックボックスを出さない。
    expect(within(rows()[0]).queryByRole("checkbox", { name: ja.mosaicInput })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: ja.addCardRule }));
    const cardRow = rows()[1];
    const checkbox = within(cardRow).getByRole("checkbox", { name: ja.mosaicInput });
    expect(checkbox).not.toBeChecked();
    expect(within(cardRow).getByText(ja.mosaicInputHelp)).toBeInTheDocument();
  });

  it("入力カードのモザイクを ON にした時点と入力カードを選び直した時点で作成を始める", async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) return new Response(null, { status: 204 });
      return jsonResponse(200, { success: true, rules: [SAVED_CARD_RULE] });
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [SAVED_CARD_RULE],
    });
    // 画面を開いただけでは作り始めない。
    expect(fetchMock).not.toHaveBeenCalled();

    const cardRow = rows()[0];
    fireEvent.click(within(cardRow).getByRole("checkbox", { name: ja.mosaicInput }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `${MOSAIC_PREFIX}card-plain`,
        expect.objectContaining({ method: "GET", credentials: "include" }),
      ),
    );
    // 受け取り側は OFF のままなので、受け取りカードの作成は始まらない。
    expect(fetchMock).not.toHaveBeenCalledWith(
      `${MOSAIC_PREFIX}card-coin`,
      expect.anything(),
    );

    fetchMock.mockClear();
    fireEvent.change(select(cardRow, ja.inputCard), { target: { value: "card-reward" } });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `${MOSAIC_PREFIX}card-reward`,
        expect.objectContaining({ method: "GET", credentials: "include" }),
      ),
    );
  });

  it("保存時は受け取りカードと入力カードのモザイクをカード id で重複排除し、両方の設定を送る", async () => {
    const secondRule = {
      ...SAVED_CARD_RULE,
      id: "rule-card-2",
      outputCardId: "card-prize",
    };
    const resolvers: Array<(response: Response) => void> = [];
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) {
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      }
      return Promise.resolve(
        jsonResponse(200, {
          success: true,
          rules: [
            { ...SAVED_CARD_RULE, mosaicOutput: true, mosaicInput: true },
            { ...secondRule, mosaicOutput: true, mosaicInput: true },
          ],
        }),
      );
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: [
        { ...SAVED_CARD_RULE, mosaicOutput: true, mosaicInput: true },
        { ...secondRule, mosaicOutput: true, mosaicInput: true },
      ],
    });

    fireEvent.click(saveButton());
    // 受け取り・入力の重複を除いたカード id の数: coin / plain / prize の3枚。
    expect(await screen.findByText("モザイク画像を作成中 0/3")).toBeInTheDocument();
    for (const resolve of resolvers) resolve(new Response(null, { status: 204 }));
    await waitFor(() => expect(screen.getByText(ja.messages.saved)).toBeInTheDocument());

    const mosaicUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter(isMosaicRequest)
      .map((url) => url.slice(MOSAIC_PREFIX.length))
      .sort();
    expect(mosaicUrls).toEqual(["card-coin", "card-plain", "card-prize"]);
    const rulesCall = fetchMock.mock.calls.find(([input, init]) => isRulesPut(input, init));
    expect(rulesCall).toBeDefined();
    expect(JSON.parse(rulesCall![1].body as string).rules).toMatchObject([
      { id: "rule-card-1", mosaicOutput: true, mosaicInput: true },
      { id: "rule-card-2", mosaicOutput: true, mosaicInput: true },
    ]);
  });

  it("保存済みの入力カードのモザイク設定をチェックボックスに反映し、レアリティ別ルールでは送らない", async () => {
    const savedRules = [SAVED_RULE, { ...SAVED_CARD_RULE, mosaicInput: true }];
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      if (isMosaicRequest(input)) return new Response(null, { status: 204 });
      return jsonResponse(200, { success: true, rules: savedRules });
    });
    renderSettings({
      cards: CARDS,
      rarities: ["common", "rare"],
      rules: savedRules,
    });
    expect(within(rows()[1]).getByRole("checkbox", { name: ja.mosaicInput })).toBeChecked();
    fireEvent.click(saveButton());
    await waitFor(() => expect(screen.getByText(ja.messages.saved)).toBeInTheDocument());
    expect(sentRules()[0]).toMatchObject({ mosaicInput: false });
    expect(sentRules()[1]).toMatchObject({ id: "rule-card-1", mosaicInput: true });
  });

  it("stops adding rules at 100", () => {
    renderSettings({
      cards: CARDS,
      rarities: ["common"],
      rules: Array.from({ length: 100 }, (_, index) => ({ ...SAVED_RULE, id: `rule-${index}` })),
    });
    expect(screen.getByRole("button", { name: ja.addRarityRule })).toBeDisabled();
    expect(screen.getByRole("button", { name: ja.addCardRule })).toBeDisabled();
    expect(screen.getByText("ルールは合わせて 100 本までです")).toBeInTheDocument();
  });

  it("disables editing during maintenance", () => {
    renderSettings(undefined, "read-only");
    expect(saveButton()).toBeDisabled();
    expect(select(rows()[0], ja.outputCard)).toBeDisabled();
  });
});
