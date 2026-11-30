import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, waitFor, fireEvent, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import ChannelPointSettings from "@/components/ChannelPointSettings";
import GachaGuaranteeFields from "@/components/GachaGuaranteeFields";
import { MaintenanceStatusContext } from "@/components/MaintenanceStatusProvider";
import type { MaintenanceStatusResponse } from "@/lib/maintenance/client";
import jaMessages from "../../../messages/ja.json";

vi.mock("@/lib/logger");

// 追加報酬（複数連ガチャ）のレアリティ確定枠 UI の回帰ガード。
// - 連数 2 以上のときだけ入力が出る / 1 に下げると確定がリセットされる
// - 件数・対象のプリセット・チェックボックス、削除済みカスタムレアリティの警告
// - 追加(POST)・更新(PUT) の送信内容（確定なしなら guaranteed* を送らない）
// - 一覧バッジ

type FetchMock = ReturnType<typeof vi.fn>;

const GUARANTEED_REWARD = {
  id: "ar-1",
  reward_id: "extra-reward",
  reward_name: "Extra",
  draw_count: 10,
  is_raid_limited: false,
  collection_name: null,
  guaranteed_rarities: ["epic", "legendary"],
  guaranteed_count: 1,
  created_at: "2026-01-01T00:00:00.000Z",
};

const PLAIN_REWARD = {
  id: "ar-2",
  reward_id: "plain-reward",
  reward_name: "Plain",
  draw_count: 1,
  is_raid_limited: false,
  collection_name: null,
  guaranteed_rarities: [],
  guaranteed_count: 0,
  created_at: "2026-01-02T00:00:00.000Z",
};

function mockFetch(additionalRewards: unknown[]): FetchMock {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

    if (url.includes("/api/cards/collections")) return json({ collections: [] });
    if (url.includes("/api/twitch/channel-point-bootstrap")) {
      return json({
        hasRequiredScope: true,
        requiresReauth: false,
        rewards: [
          { id: "main-reward", title: "Main", cost: 100, is_enabled: true },
          { id: "extra-reward", title: "Extra", cost: 200, is_enabled: true },
          { id: "plain-reward", title: "Plain", cost: 300, is_enabled: true },
          { id: "new-reward", title: "New", cost: 400, is_enabled: true },
        ],
        subscriptions: [],
        additionalRewards,
        eventSubStatus: "active",
      });
    }
    // 追加は「EventSub 購読 → DB 保存」の2段階。購読が成功しないと DB の POST に進まない。
    if (url.includes("/api/twitch/eventsub/subscribe")) return json({ success: true });
    if (url.includes("/api/streamer/additional-rewards") && method === "GET") return json(additionalRewards);
    if (url.includes("/api/streamer/additional-rewards") && (method === "POST" || method === "PUT")) {
      return json({ success: true });
    }
    return json({});
  });
}

function renderComponent(props: Partial<React.ComponentProps<typeof ChannelPointSettings>> = {}) {
  return render(
    <NextIntlClientProvider locale="ja" messages={jaMessages}>
      <MaintenanceStatusContext.Provider value={{ mode: "off" } as unknown as MaintenanceStatusResponse}>
        <ChannelPointSettings
          streamerId="streamer-1"
          currentRewardId="main-reward"
          currentRewardName="Main"
          currentCollectionName={null}
          {...props}
        />
      </MaintenanceStatusContext.Provider>
    </NextIntlClientProvider>,
  );
}

const sentBody = (fetchMock: FetchMock, method: "POST" | "PUT") => {
  const call = fetchMock.mock.calls.find(
    ([input, init]) => String(input).includes("/api/streamer/additional-rewards") && (init as RequestInit)?.method === method,
  );
  return call ? JSON.parse((call[1] as RequestInit).body as string) : undefined;
};

const GUARANTEE_CONTEXT = {
  customRarities: ["mythic"],
  cards: [] as never[],
  rarityWeights: null,
  rarityWeightsScope: "global",
  packRarityWeights: null,
};

describe("GachaGuaranteeFields", () => {
  const renderFields = (props: Partial<React.ComponentProps<typeof GachaGuaranteeFields>> = {}) => {
    const onChange = vi.fn();
    render(
      <NextIntlClientProvider locale="ja" messages={jaMessages}>
        <GachaGuaranteeFields
          variant="add"
          drawCount={10}
          count={0}
          rarities={[]}
          onChange={onChange}
          customRarities={[]}
          {...props}
        />
      </NextIntlClientProvider>,
    );
    return onChange;
  };

  it("単発（連数1）では何も描画しない", () => {
    renderFields({ drawCount: 1 });
    expect(screen.queryByTestId("add-guarantee")).not.toBeInTheDocument();
  });

  it("連数2以上では件数入力を出す。件数0の間は対象レアリティ・プリセットを出さない", () => {
    renderFields({ drawCount: 2 });
    expect(screen.getByTestId("add-guarantee")).toBeInTheDocument();
    expect(screen.getByLabelText("確定枚数（追加フォーム。0で確定枠なし）")).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "エピック以上" })).not.toBeInTheDocument();
  });

  it("プリセットは対象を置き換え、件数が0なら1へ上げる", () => {
    const onChange = renderFields({ count: 1, rarities: ["common"] });
    fireEvent.click(screen.getByRole("button", { name: "エピック以上" }));
    expect(onChange).toHaveBeenLastCalledWith({ count: 1, rarities: ["epic", "legendary"] });
  });

  it("件数を最大値（連数）へ丸め、0にすると対象も空へ戻す", () => {
    const onChange = renderFields({ drawCount: 3, count: 1, rarities: ["epic"] });
    const input = screen.getByLabelText("確定枚数（追加フォーム。0で確定枠なし）");
    fireEvent.change(input, { target: { value: "9" } });
    expect(onChange).toHaveBeenLastCalledWith({ count: 3, rarities: ["epic"] });
    fireEvent.change(input, { target: { value: "0" } });
    expect(onChange).toHaveBeenLastCalledWith({ count: 0, rarities: [] });
  });

  it("チェックボックスで対象レアリティを切り替える（既定4種 + カスタム）", () => {
    const onChange = renderFields({ count: 1, rarities: ["epic"], customRarities: ["mythic"] });
    const group = screen.getByRole("group", { name: "レアリティ確定枠の対象レアリティ（追加フォーム）" });
    expect(within(group).getAllByRole("checkbox")).toHaveLength(5);
    expect(within(group).getByRole("checkbox", { name: "エピック" })).toBeChecked();
    fireEvent.click(within(group).getByRole("checkbox", { name: "mythic" }));
    expect(onChange).toHaveBeenLastCalledWith({ count: 1, rarities: ["epic", "mythic"] });
    fireEvent.click(within(group).getByRole("checkbox", { name: "エピック" }));
    expect(onChange).toHaveBeenLastCalledWith({ count: 1, rarities: [] });
  });

  it("削除済みのカスタムレアリティが対象に残っていれば、警告つきで選択状態のまま表示する", () => {
    renderFields({ count: 1, rarities: ["ghost"], customRarities: [] });
    expect(screen.getByRole("checkbox", { name: "ghost（削除済み）" })).toBeChecked();
  });

  it("件数>0で対象が空なら選択を促し、保存を止める根拠になる警告を出す", () => {
    renderFields({ count: 2, rarities: [] });
    expect(screen.getByRole("alert")).toHaveTextContent("対象レアリティを1つ以上選んでください");
  });

  it("対象レアリティの有効なカードがパックに無ければ注意書きを出す（保存は止めない）", () => {
    renderFields({
      count: 1,
      rarities: ["legendary"],
      poolContext: {
        packNames: [],
        cards: [{ rarity: "common", collection_name: null, is_active: true }],
        rarityWeights: null,
        rarityWeightsScope: "global",
        packRarityWeights: null,
      },
    });
    expect(screen.getByText(/有効なカードがありません/)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("ChannelPointSettings: レアリティ確定枠", () => {
  let fetchMock: FetchMock;

  beforeEach(() => {
    fetchMock = mockFetch([GUARANTEED_REWARD, PLAIN_REWARD]);
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("一覧に確定枠のバッジを出す（プリセットと同じ集合は短い名前）。確定なしの行には出さない", async () => {
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    expect(await screen.findByText("エピック以上 1枚確定")).toBeInTheDocument();
    expect(screen.getAllByText(/枚確定/)).toHaveLength(1);
  });

  it("削除済みのカスタムレアリティが対象に残る行には警告バッジを出す", async () => {
    vi.unstubAllGlobals();
    vi.stubGlobal(
      "fetch",
      mockFetch([{ ...GUARANTEED_REWARD, guaranteed_rarities: ["ghost"], guaranteed_count: 2 }]),
    );
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    expect(await screen.findByText("ghost 2枚確定")).toBeInTheDocument();
    expect(screen.getByText("確定対象のレアリティが削除済み: ghost")).toBeInTheDocument();
  });

  it("編集: 連数2以上の行だけ確定枠の入力を出し、現在値をプリフィルする", async () => {
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    fireEvent.click(await screen.findByRole("button", { name: "Extraのパック・枚数を編集" }));

    const section = await screen.findByTestId("edit-guarantee");
    expect(within(section).getByLabelText("確定枚数（編集中。0で確定枠なし）")).toHaveValue(1);
    expect(within(section).getByRole("checkbox", { name: "エピック" })).toBeChecked();
    expect(within(section).getByRole("checkbox", { name: "レジェンダリー" })).toBeChecked();
    expect(within(section).getByRole("checkbox", { name: "コモン" })).not.toBeChecked();
  });

  it("編集: 連数を1へ下げると確定枠の入力が消え、解除（0 / []）を連数と一緒に送る", async () => {
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    fireEvent.click(await screen.findByRole("button", { name: "Extraのパック・枚数を編集" }));
    await screen.findByTestId("edit-guarantee");
    fireEvent.change(screen.getByLabelText("一度に排出する枚数（編集）"), { target: { value: "1" } });

    expect(screen.queryByTestId("edit-guarantee")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "変更を保存" }));

    await waitFor(() => expect(sentBody(fetchMock, "PUT")).toBeDefined());
    expect(sentBody(fetchMock, "PUT")).toEqual({
      rewardId: "extra-reward",
      drawCount: 1,
      guaranteedCount: 0,
      guaranteedRarities: [],
    });
  });

  it("編集: 確定枠を変えていなければ guaranteed* を送らない（確定列が未デプロイでも連数の編集が通る）", async () => {
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    fireEvent.click(await screen.findByRole("button", { name: "Extraのパック・枚数を編集" }));
    await screen.findByTestId("edit-guarantee");
    fireEvent.change(screen.getByLabelText("一度に排出する枚数（編集）"), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: "変更を保存" }));

    await waitFor(() => expect(sentBody(fetchMock, "PUT")).toBeDefined());
    expect(sentBody(fetchMock, "PUT")).toEqual({ rewardId: "extra-reward", drawCount: 12 });
  });

  it("編集: 件数を変えると新しい件数と対象を送る", async () => {
    renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });

    fireEvent.click(await screen.findByRole("button", { name: "Extraのパック・枚数を編集" }));
    const section = await screen.findByTestId("edit-guarantee");
    fireEvent.change(within(section).getByLabelText("確定枚数（編集中。0で確定枠なし）"), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "変更を保存" }));

    await waitFor(() => expect(sentBody(fetchMock, "PUT")).toBeDefined());
    expect(sentBody(fetchMock, "PUT")).toEqual(
      expect.objectContaining({ guaranteedCount: 2, guaranteedRarities: ["epic", "legendary"] }),
    );
  });

  describe("追加フォーム", () => {
    const pickNewReward = () => {
      // メイン報酬の select にも同じ報酬が並ぶため、追加フォーム側（プレースホルダが
      // 「追加する引き換えを選択」）の select を特定する。
      const select = Array.from(document.querySelectorAll("select")).find((el) =>
        el.textContent?.includes("-- 追加する引き換えを選択 --"),
      ) as HTMLSelectElement;
      fireEvent.change(select, { target: { value: "new-reward" } });
    };
    const addButton = () => screen.getByRole("button", { name: "追加" });

    it("連数1では確定枠を出さず、2以上にすると出す。1へ戻すと入力がリセットされる", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");

      expect(screen.queryByTestId("add-guarantee")).not.toBeInTheDocument();
      const drawCount = screen.getByLabelText("一度に排出する枚数");
      fireEvent.change(drawCount, { target: { value: "10" } });
      const section = await screen.findByTestId("add-guarantee");
      fireEvent.change(within(section).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）"), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "レジェンダリー" }));

      fireEvent.change(drawCount, { target: { value: "1" } });
      expect(screen.queryByTestId("add-guarantee")).not.toBeInTheDocument();
      // 再度開くと 0 / 未選択に戻っている。
      fireEvent.change(drawCount, { target: { value: "5" } });
      const reopened = await screen.findByTestId("add-guarantee");
      expect(within(reopened).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）")).toHaveValue(0);
    });

    it("連数を下げて確定枚数が丸められても、連数を戻すと枚数が復元される（#2130）", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");

      const drawCount = screen.getByLabelText("一度に排出する枚数");
      fireEvent.change(drawCount, { target: { value: "10" } });
      const section = await screen.findByTestId("add-guarantee");
      const countInput = within(section).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）");
      fireEvent.change(countInput, { target: { value: "5" } });
      fireEvent.click(screen.getByRole("button", { name: "エピック以上" }));

      // 10連→3連で枚数が 3 に丸められる。
      fireEvent.change(drawCount, { target: { value: "3" } });
      expect(countInput).toHaveValue(3);

      // 連数を戻すと丸める前の 5 に復元される。
      fireEvent.change(drawCount, { target: { value: "10" } });
      expect(countInput).toHaveValue(5);
    });

    it("丸め後に確定枚数を手動で変えた場合は、連数を戻しても復元しない（#2130）", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");

      const drawCount = screen.getByLabelText("一度に排出する枚数");
      fireEvent.change(drawCount, { target: { value: "10" } });
      const section = await screen.findByTestId("add-guarantee");
      const countInput = within(section).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）");
      fireEvent.change(countInput, { target: { value: "5" } });

      fireEvent.change(drawCount, { target: { value: "3" } });
      expect(countInput).toHaveValue(3);
      // 丸め後に手動で 2 に変えると、退避した 5 は破棄される。
      fireEvent.change(countInput, { target: { value: "2" } });

      fireEvent.change(drawCount, { target: { value: "10" } });
      expect(countInput).toHaveValue(2);
    });

    it("確定ありで追加すると guaranteedCount / guaranteedRarities を POST する", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");
      pickNewReward();
      fireEvent.change(screen.getByLabelText("一度に排出する枚数"), { target: { value: "10" } });
      const section = await screen.findByTestId("add-guarantee");
      fireEvent.change(within(section).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）"), { target: { value: "1" } });
      fireEvent.click(screen.getByRole("button", { name: "エピック以上" }));

      fireEvent.click(addButton());

      await waitFor(() => expect(sentBody(fetchMock, "POST")).toBeDefined());
      expect(sentBody(fetchMock, "POST")).toEqual(
        expect.objectContaining({
          rewardId: "new-reward",
          drawCount: 10,
          guaranteedCount: 1,
          guaranteedRarities: ["epic", "legendary"],
        }),
      );
    });

    it("確定なしで追加するときは guaranteed* を送らない", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");
      pickNewReward();
      fireEvent.change(screen.getByLabelText("一度に排出する枚数"), { target: { value: "10" } });

      fireEvent.click(addButton());

      await waitFor(() => expect(sentBody(fetchMock, "POST")).toBeDefined());
      const body = sentBody(fetchMock, "POST");
      expect(body).not.toHaveProperty("guaranteedCount");
      expect(body).not.toHaveProperty("guaranteedRarities");
    });

    it("件数>0で対象が未選択のあいだは追加ボタンを無効にする", async () => {
      renderComponent({ guaranteeContext: GUARANTEE_CONTEXT });
      await screen.findByText("エピック以上 1枚確定");
      pickNewReward();
      fireEvent.change(screen.getByLabelText("一度に排出する枚数"), { target: { value: "10" } });
      const section = await screen.findByTestId("add-guarantee");
      fireEvent.change(within(section).getByLabelText("確定枚数（追加フォーム。0で確定枠なし）"), { target: { value: "1" } });

      expect(addButton()).toBeDisabled();

      fireEvent.click(screen.getByRole("button", { name: "レア以上" }));
      expect(addButton()).toBeEnabled();
    });
  });
});
