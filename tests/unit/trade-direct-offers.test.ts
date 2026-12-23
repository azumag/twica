import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));

import {
  anonymousHeldLimit,
  maskOfferCard,
  parseOfferCardDisplay,
  rankOfferCandidates,
  RECOMMENDED_CANDIDATES_MAX,
  type DirectOfferCard,
} from "@/lib/trade-direct-offers";
import { directOfferPath } from "@/lib/trade-client";
import { openHolderRef, sealHolderRef } from "@/lib/trade-offer-ref";
import {
  TRADE_REQUEST_MAX_CHOICES,
  TRADE_REQUEST_MAX_OPEN,
} from "@/lib/trade-request-limits";

/** オファー（20261224000000）の純粋な部分。SQL の挙動は tests/integration/trade-direct-offers-pg.test.ts。 */

const card = (n: number, rarity = "common"): DirectOfferCard => ({
  cardId: `card-${n}`,
  name: `Card ${n}`,
  rarity,
  imageUrl: `https://img/${n}.png`,
  collectionNumber: n,
});

describe("maskOfferCard", () => {
  it("持っていないカードは、配信者が選んだ範囲だけを残す", () => {
    expect(maskOfferCard(card(1, "epic"), false, "image")).toEqual(card(1, "epic"));
    expect(maskOfferCard(card(1, "epic"), false, "text")).toEqual({ ...card(1, "epic"), imageUrl: null });
    expect(maskOfferCard(card(1, "epic"), false, "number")).toEqual({
      cardId: "card-1",
      name: "",
      rarity: "",
      imageUrl: null,
      collectionNumber: 1,
    });
  });

  it("持っているカードは、番号のみの設定でも全部見える", () => {
    expect(maskOfferCard(card(1), true, "number")).toEqual(card(1));
  });

  it("未知の設定値は最も狭い「番号のみ」として扱う", () => {
    expect(["image", "text", "number", "all", null].map(parseOfferCardDisplay)).toEqual([
      "image",
      "text",
      "number",
      "number",
      "number",
    ]);
  });
});

describe("rankOfferCandidates", () => {
  const item = (n: number, freeCount: number, rarity?: string) => ({
    cardId: `card-${n}`,
    card: card(n, rarity),
    freeCount,
  });

  it("相手が持っていないカードを、手元に残るもの → レアリティの高いものの順で先頭に出す", () => {
    const ranked = rankOfferCandidates(
      [item(1, 1, "legendary"), item(2, 3), item(3, 2, "epic"), item(4, 5, "legendary"), item(5, 0)],
      new Set(["card-4"]),
      false,
    );
    expect(ranked.map((c) => c.cardId)).toEqual(["card-3", "card-2", "card-1", "card-4"]);
    expect(ranked.map((c) => c.recommended)).toEqual([true, true, true, false]);
    // 最後の1枚（card-1）は、おすすめでも最初から選ばない
    expect(ranked.map((c) => c.preselected)).toEqual([true, true, false, false]);
  });

  it("おすすめの数に上限を付け、残りは相手の所持が並びから分からないようにする", () => {
    const candidates = Array.from({ length: 9 }, (_, i) => item(i + 1, 2));
    const ranked = rankOfferCandidates(candidates, new Set(["card-7"]), true);
    expect(ranked.filter((c) => c.recommended)).toHaveLength(RECOMMENDED_CANDIDATES_MAX);
    // 6, 8, 9 は持っておらず 7 は持っているが、区別が付かない番号順で並ぶ
    expect(ranked.slice(RECOMMENDED_CANDIDATES_MAX).map((c) => c.cardId)).toEqual([
      "card-6",
      "card-7",
      "card-8",
      "card-9",
    ]);
  });
});

describe("匿名の相手の所持数を推測させない", () => {
  it("見せる種類数は総数より少ない段階に切り下げる（総数と一致させない）", () => {
    expect([1, 2, 3, 4, 6, 7, 12, 13, 500].map(anonymousHeldLimit)).toEqual([
      1, 1, 1, 3, 3, 6, 6, 12, 12,
    ]);
  });

  it("おすすめの印は該当の一部だけに付け、印が無いことから所持を断定できないようにする", () => {
    const candidates = [1, 2, 3, 4].map((n) => ({ cardId: `card-${n}`, card: card(n), freeCount: 2 }));
    const marked = (anonymous: boolean) =>
      rankOfferCandidates(candidates, new Set(["card-4"]), anonymous).filter((c) => c.recommended).length;
    expect(marked(false)).toBe(3);
    expect(marked(true)).toBe(1);
  });
});

describe("holder reference", () => {
  const input = {
    holderUserId: "11111111-1111-4111-8111-111111111111",
    viewerTwitchUserId: "viewer-1",
    wantedCardId: "22222222-2222-4222-8222-222222222222",
  };
  afterEach(() => vi.unstubAllEnvs());

  it("本人が同じカードに使ったときだけ復号できる", async () => {
    vi.stubEnv("SESSION_COOKIE_SECRET", "test-secret");
    const ref = await sealHolderRef(input);
    expect(ref).not.toContain(input.holderUserId);
    expect(await openHolderRef({ ...input, ref })).toBe(input.holderUserId);
    expect(await openHolderRef({ ...input, ref, viewerTwitchUserId: "viewer-2" })).toBeNull();
    expect(await openHolderRef({ ...input, ref, wantedCardId: input.holderUserId })).toBeNull();
    const tampered = (ref[20] === "A" ? "B" : "A");
    expect(await openHolderRef({ ...input, ref: ref.slice(0, 20) + tampered + ref.slice(21) })).toBeNull();
    for (const bad of [null, 1, "", "abc", "x".repeat(500)]) {
      expect(await openHolderRef({ ...input, ref: bad })).toBeNull();
    }
  });

  it("同じ相手でも毎回違う文字列になり、1時間で失効する", async () => {
    vi.stubEnv("SESSION_COOKIE_SECRET", "test-secret");
    const now = 1_800_000_000_000;
    const ref = await sealHolderRef({ ...input, now });
    expect(await sealHolderRef({ ...input, now })).not.toBe(ref);
    expect(await openHolderRef({ ...input, ref, now: now + 59 * 60_000 })).toBe(input.holderUserId);
    expect(await openHolderRef({ ...input, ref, now: now + 60 * 60_000 })).toBeNull();
  });

  it("本番で鍵が無ければ失敗させる（推測できる鍵で暗号化しない）", async () => {
    vi.stubEnv("SESSION_COOKIE_SECRET", "");
    vi.stubEnv("NODE_ENV", "production");
    await expect(sealHolderRef(input)).rejects.toThrow("SESSION_COOKIE_SECRET");
  });
});

describe("directOfferPath", () => {
  it("段階に応じたクエリだけを付ける", () => {
    expect(directOfferPath("s")).toBe("/trade/offers/s");
    expect(directOfferPath("s", { card: "c", page: 2 })).toBe("/trade/offers/s?card=c&page=2");
    expect(directOfferPath("s", { card: "c", to: "r", page: 2 })).toBe("/trade/offers/s?card=c&to=r");
    expect(directOfferPath("s", { to: "r" })).toBe("/trade/offers/s");
  });
});

describe("migration contract", () => {
  const sql = readFileSync(
    join(process.cwd(), "db/planetscale/migrations/20261224000000_trade_direct_offers.sql"),
    "utf8",
  );

  it("既定は、配信者オフ・番号のみ・利用者は匿名", () => {
    expect(sql).toContain("enabled boolean NOT NULL DEFAULT false");
    expect(sql).toContain("card_display text NOT NULL DEFAULT 'number'");
    expect(sql).toContain("show_name boolean NOT NULL DEFAULT false");
  });

  it("RPC の上限がアプリの定数と一致する（画面とガイドはこの定数を表示する）", () => {
    expect(sql).toContain(`v_choice_count > ${TRADE_REQUEST_MAX_CHOICES}`);
    expect(sql).toContain(`v_count >= ${TRADE_REQUEST_MAX_OPEN}`);
  });

  it("新しい表と関数を runtime ロールだけに公開する", () => {
    for (const table of ["trade_offer_streamer_settings", "trade_offer_user_settings"]) {
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC, anon, authenticated;`);
    }
    const created = [...sql.matchAll(/^CREATE FUNCTION public\.(\w+)/gm)].map((match) => match[1]);
    expect(created).toHaveLength(4);
    for (const name of created) {
      expect(sql).toMatch(
        new RegExp(`REVOKE ALL ON FUNCTION public\\.${name}\\([^)]*\\) FROM PUBLIC, anon, authenticated;`),
      );
    }
  });
});
