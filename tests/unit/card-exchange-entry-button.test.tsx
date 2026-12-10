import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

import CollectionPage from "@/app/collection/[streamerId]/page";
import StreamerCollection from "@/components/StreamerCollection";
import type { Streamer } from "@/types/database";

// 公式交換所の入口ボタン(tasks/plans/card-exchange-shop.md §6.2 / §6.3):
// CARD_EXCHANGE_UI_VISIBLE が true で、かつ有効なルールがあるときだけ出す。
// 定数の現在値に関係なく両方の状態を確かめられるよう、このファイルでは差し替える。
const state = vi.hoisted(() => ({
  visible: true,
  hasRules: vi.fn(),
}));

vi.mock("@/lib/constants", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/constants")>()),
  get CARD_EXCHANGE_UI_VISIBLE() {
    return state.visible;
  },
}));
vi.mock("@/lib/card-exchange/entry", () => ({ hasEnabledCardExchangeRules: state.hasRules }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("@/components/Stats", () => ({ default: () => null }));
vi.mock("@/components/CollectionProgress", () => ({ default: () => null }));
vi.mock("@/components/SortedCardGrid", () => ({ default: () => null }));
vi.mock("@/components/CollectionPackFilter", () => ({ default: () => null }));
vi.mock("@/lib/session", () => ({ getSession: async () => ({ twitchUserId: "viewer" }) }));
vi.mock("@/lib/dashboard-data", () => ({
  getStreamerById: async () => ({ id: "streamer-1", card_pack_names: [] }),
  getUserCardsForStreamer: async () => [],
  getActiveCardsForStreamer: async () => [],
  getAllCardsForStreamer: async () => [],
  getCollectionCompletions: async () => [],
  recordCollectionCompletion: vi.fn(),
  recordPackCompletion: vi.fn(),
}));
vi.mock("@/lib/services/pack-completion-reward", () => ({
  applyPackCompletionRewards: async () => ({ views: [], cards: [], rewardCardIds: [] }),
}));

const streamer = {
  id: "streamer-1",
  twitch_display_name: "TestStreamer",
  twitch_profile_image_url: null,
} as unknown as Streamer;

const entryLink = async (exchangeAvailable: boolean) => {
  const { container } = render(
    await StreamerCollection({
      streamer,
      cards: [],
      stats: { total: 0, unique: 0, legendary: 0, epic: 0, rare: 0, common: 0 },
      progress: { owned: 0, total: 0 },
      visibleCardTypes: 0,
      exchangeAvailable,
    }),
  );
  return container.querySelector(`a[href="/collection/${streamer.id}/exchange"]`);
};

/** ページが StreamerCollection に渡す props。 */
const pageProps = async () =>
  (await CollectionPage({ params: Promise.resolve({ streamerId: "streamer-1" }) })).props as {
    exchangeAvailable?: boolean;
  };

beforeEach(() => {
  state.visible = true;
  state.hasRules.mockReset().mockResolvedValue(true);
});

describe("交換所の入口ボタン", () => {
  it("表示フラグが有効で、有効なルールがあれば出す", async () => {
    expect(await entryLink(true)).not.toBeNull();
  });

  it("有効なルールが無ければ出さない", async () => {
    expect(await entryLink(false)).toBeNull();
  });

  it("表示フラグが無効なら、ルールがあっても出さない", async () => {
    state.visible = false;
    expect(await entryLink(true)).toBeNull();
  });

  it("ページはルールの有無を渡す", async () => {
    expect((await pageProps()).exchangeAvailable).toBe(true);
    expect(state.hasRules).toHaveBeenCalledWith("streamer-1");
  });

  it("表示フラグが無効な間は、ページがルールを問い合わせない", async () => {
    state.visible = false;
    expect((await pageProps()).exchangeAvailable).toBe(false);
    expect(state.hasRules).not.toHaveBeenCalled();
  });
});
