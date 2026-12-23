import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { sql as drizzleSql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { getDb } from "@/lib/db/client";

// 公式交換所のモザイク表示(設計 tasks/plans/card-exchange-shop.md D6 の変更履歴)。
// 未所持の視聴者への応答 JSON に元画像 URL が一切含まれないこと、所持・OFF の場合は
// 従来どおり元 URL が残ること、所有判定が拘束を見ないことを固定する。

vi.mock("@/lib/db/client", () => ({ getDb: vi.fn() }));
vi.mock("@/lib/db/retry", () => ({
  withDbRetry: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));
vi.mock("@/lib/logger.server", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

import { listCardExchangeHistory } from "@/lib/card-exchange/history";
import {
  buildCardExchangeMosaicStorageKey,
  buildCardExchangeMosaicImageUrl,
  collectEnabledMosaicCardIds,
  listEnabledMosaicCardIds,
  maskMosaicSuccessOutputCard,
} from "@/lib/card-exchange/mosaic";
import { getCardExchangeShop } from "@/lib/card-exchange/viewer";
import type { CardExchangeSuccess } from "@/lib/card-exchange/viewer-types";

const STREAMER = "11111111-1111-4111-8111-111111111111";
const RULE_MOSAIC = "22222222-2222-4222-8222-222222222222";
const RULE_OFF = "33333333-3333-4333-8333-333333333333";
const TRANSACTION = "44444444-4444-4444-8444-444444444444";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const X = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const Y = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

const SECRET_A = "https://example.com/a.png";
const SECRET_X = "https://example.com/secret-x.png";
const SECRET_Y = "https://example.com/y.png";
const MOSAIC_X = `/api/card-exchange/${STREAMER}/mosaic/${X}?v=adf5173ff4b8bb91`;

const CARD_A = {
  id: A, name: "A", rarity: "common", imageUrl: SECRET_A,
  imagePaddingColor: null, maxIssuanceCount: null,
};
const CARD_X = {
  id: X, name: "X", rarity: "rare", imageUrl: SECRET_X,
  imagePaddingColor: null, maxIssuanceCount: null,
};
const CARD_Y = {
  id: Y, name: "Y", rarity: "common", imageUrl: SECRET_Y,
  imagePaddingColor: null, maxIssuanceCount: null,
};

function ruleRows(mosaicOutput: boolean, mosaicInput = false) {
  return [
    {
      id: RULE_MOSAIC,
      ruleType: "rarity",
      inputRarity: "common",
      inputCardId: null,
      inputQuantity: 1,
      outputCardId: X,
      outputQuantity: 1,
      enabled: true,
      mosaicOutput,
      mosaicInput: false,
    },
    {
      id: RULE_OFF,
      ruleType: "card",
      inputRarity: null,
      inputCardId: X,
      inputQuantity: 1,
      outputCardId: Y,
      outputQuantity: 1,
      enabled: true,
      mosaicOutput: false,
      mosaicInput,
    },
  ];
}

function ownedRow(card: typeof CARD_A, ownedCount = 1) {
  // cardColumns に加えて、viewer の集計列を持つ行。
  return { ...card, ownedCount, availableCount: ownedCount };
}

type SelectCall = { fields: Record<string, unknown>; where?: unknown };

/** select() の呼び出し順に結果を返す Drizzle の最小モック。 */
function primeDb(selectResults: unknown[][]) {
  let index = 0;
  const calls: SelectCall[] = [];
  const select = vi.fn((fields: Record<string, unknown>) => {
    const rows = selectResults[index++] ?? [];
    const call: SelectCall = { fields };
    calls.push(call);
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "innerJoin", "orderBy", "groupBy", "limit"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.where = vi.fn((where: unknown) => {
      call.where = where;
      return builder;
    });
    builder.then = (onFulfilled: never, onRejected: never) =>
      Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  });
  vi.mocked(getDb).mockResolvedValue({ db: { select } } as never);
  return { calls, select };
}

function sqlOf(fragment: unknown) {
  return new PgDialect().sqlToQuery(drizzleSql`${fragment as SQL}`);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("buildCardExchangeMosaicImageUrl", () => {
  it("元 URL の SHA-256 先頭16桁を v に付け、元 URL は含めない", async () => {
    const url = await buildCardExchangeMosaicImageUrl(STREAMER, X, SECRET_X);
    expect(url).toBe(MOSAIC_X);
    expect(url).not.toContain(SECRET_X);
  });
});

describe("buildCardExchangeMosaicStorageKey", () => {
  it("配信者ごとに分けたキーに元 URL の SHA-256 全体を使う", async () => {
    const hash = createHash("sha256").update(SECRET_X).digest("hex");
    await expect(buildCardExchangeMosaicStorageKey(STREAMER, SECRET_X)).resolves.toBe(
      `mosaic/w16/${STREAMER}/${hash}.png`,
    );
    // 同じ元 URL でも別配信者ならキーが分かれる(上書きしない)。
    const other = "55555555-5555-4555-8555-555555555555";
    await expect(buildCardExchangeMosaicStorageKey(other, SECRET_X)).resolves.toBe(
      `mosaic/w16/${other}/${hash}.png`,
    );
    await expect(buildCardExchangeMosaicStorageKey(STREAMER, SECRET_X)).resolves.not.toBe(
      await buildCardExchangeMosaicStorageKey(other, SECRET_X),
    );
  });
});

describe("collectEnabledMosaicCardIds", () => {
  it("有効ルールの受け取り(mosaic_output)と入力(mosaic_input)の和集合を作る", () => {
    const ids = collectEnabledMosaicCardIds([
      {
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      },
      {
        ruleType: "card", inputCardId: A, outputCardId: Y,
        enabled: true, mosaicOutput: false, mosaicInput: true,
      },
    ]);
    expect([...ids].sort()).toEqual([A, X].sort());
  });

  it("無効ルールとレアリティ別ルールの mosaicInput=true は対象にしない", () => {
    const ids = collectEnabledMosaicCardIds([
      {
        ruleType: "card", inputCardId: A, outputCardId: X,
        enabled: false, mosaicOutput: true, mosaicInput: true,
      },
      // 保存検証と DB CHECK で拒否される壊れた行。入力カードが無いので対象にしない。
      {
        ruleType: "rarity", inputCardId: null, outputCardId: Y,
        enabled: true, mosaicOutput: false, mosaicInput: true,
      },
      {
        ruleType: "card", inputCardId: A, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      },
    ]);
    expect([...ids]).toEqual([X]);
  });
});

describe("getCardExchangeShop のモザイク表示", () => {
  it("未所持: 受け取りカードとカード個別ルールの入力カードの両方で元 URL を応答のどこにも含めない", async () => {
    const { calls } = primeDb([
      ruleRows(true),
      [CARD_A, CARD_X, CARD_Y],
      [], // mask: 閲覧者は A だけを持ち、X は未所持
      [], // rewards
      [ownedRow(CARD_A)], // ownedRows(レアリティ別の入力候補)
    ]);

    const shop = await getCardExchangeShop(STREAMER, "viewer-1");
    const json = JSON.stringify(shop);

    expect(json).not.toContain(SECRET_X);
    // OFF のルール(Y)と、所持している A の画像は従来どおり。
    expect(json).toContain(SECRET_Y);
    expect(json).toContain(SECRET_A);

    const mosaicRule = shop.rules.find((rule) => rule.id === RULE_MOSAIC);
    expect(mosaicRule?.outputCard).toMatchObject({
      id: X,
      imageUrl: MOSAIC_X,
      mosaic: true,
    });

    const offRule = shop.rules.find((rule) => rule.id === RULE_OFF);
    expect(offRule?.ruleType).toBe("card");
    if (offRule?.ruleType === "card") {
      // モザイク対象カード X は、カード個別ルールの入力カードとして現れてもマスクされる。
      expect(offRule.inputCard).toMatchObject({ id: X, imageUrl: MOSAIC_X, mosaic: true });
      expect(offRule.outputCard).toMatchObject({ id: Y, imageUrl: SECRET_Y });
      expect(offRule.outputCard.mosaic).toBeUndefined();
    }

    const eligible = shop.eligibleByRarity.common.find((card) => card.cardId === A);
    expect(eligible).toMatchObject({ imageUrl: SECRET_A });
    expect(eligible?.mosaic).toBeUndefined();

    // 所有判定のクエリ: user_cards を閲覧者と対象カードで絞るだけ(拘束中も所持に数える)。
    // 配列バインドではなく inArray で個別の値として渡す。
    const maskCall = calls[2];
    const maskQuery = sqlOf(maskCall.where);
    expect(maskQuery.sql).toContain("user_cards");
    expect(maskQuery.sql).not.toContain("trade_copy_locked");
    expect(maskQuery.params).toContain("viewer-1");
    expect(maskQuery.params).toContain(X);
    expect(maskQuery.params.some((param) => Array.isArray(param))).toBe(false);
  });

  it("所持: 拘束中でも所持として扱い、元 URL をそのまま返す", async () => {
    primeDb([
      ruleRows(true),
      [CARD_A, CARD_X, CARD_Y],
      [{ cardId: X }], // mask: X を所持(出品中などのコピーでも user_cards に行がある)
      [], // rewards
      [ownedRow(CARD_A), ownedRow(CARD_X)],
    ]);

    const shop = await getCardExchangeShop(STREAMER, "viewer-1");
    const json = JSON.stringify(shop);
    expect(json).toContain(SECRET_X);
    expect(json).not.toContain(MOSAIC_X);

    const mosaicRule = shop.rules.find((rule) => rule.id === RULE_MOSAIC);
    expect(mosaicRule?.outputCard).toMatchObject({ id: X, imageUrl: SECRET_X });
    expect(mosaicRule?.outputCard.mosaic).toBeUndefined();
    const offRule = shop.rules.find((rule) => rule.id === RULE_OFF);
    if (offRule?.ruleType === "card") {
      expect(offRule.inputCard).toMatchObject({ id: X, imageUrl: SECRET_X });
      expect(offRule.inputCard.mosaic).toBeUndefined();
    }
  });

  it("OFF: モザイク対象のルールが無ければ従来どおり(所有判定のクエリも発行しない)", async () => {
    const { select } = primeDb([
      ruleRows(false),
      [CARD_A, CARD_X, CARD_Y],
      [], // rewards(mask のクエリは無い)
      [ownedRow(CARD_A)],
    ]);

    const shop = await getCardExchangeShop(STREAMER, "viewer-1");
    const json = JSON.stringify(shop);
    expect(json).toContain(SECRET_X);
    expect(json).not.toContain(MOSAIC_X);
    expect(json).not.toContain('"mosaic":true');
    expect(select).toHaveBeenCalledTimes(4);
  });

  it("入力側だけ ON: 入力カードが受け取りカードとして現れても未所持なら隠す", async () => {
    primeDb([
      ruleRows(false, true), // レアリティ別の受け取り X は mosaicOutput=false、カード別の入力 X が mosaicInput=true
      [CARD_A, CARD_X, CARD_Y],
      [], // mask: X は未所持
      [], // rewards
      [ownedRow(CARD_A)],
    ]);

    const shop = await getCardExchangeShop(STREAMER, "viewer-1");
    const json = JSON.stringify(shop);
    expect(json).not.toContain(SECRET_X);
    expect(json).toContain(SECRET_Y);

    const rarityRule = shop.rules.find((rule) => rule.id === RULE_MOSAIC);
    expect(rarityRule?.outputCard).toMatchObject({ id: X, imageUrl: MOSAIC_X, mosaic: true });
    const cardRule = shop.rules.find((rule) => rule.id === RULE_OFF);
    expect(cardRule?.ruleType).toBe("card");
    if (cardRule?.ruleType === "card") {
      expect(cardRule.inputCard).toMatchObject({ id: X, imageUrl: MOSAIC_X, mosaic: true });
      expect(cardRule.outputCard).toMatchObject({ id: Y, imageUrl: SECRET_Y });
      expect(cardRule.outputCard.mosaic).toBeUndefined();
    }
  });
});

describe("listCardExchangeHistory のモザイク表示", () => {
  const snapshot = {
    ruleType: "rarity",
    inputRarity: "common",
    inputQuantity: 1,
    outputQuantity: 1,
    outputCard: {
      id: X, name: "X", rarity: "rare", image_url: SECRET_X, image_padding_color: null,
    },
  };
  const transactionRow = {
    id: TRANSACTION,
    createdAt: "2026-12-10T01:02:03.000001Z",
    sets: 1,
    ruleSnapshot: snapshot,
    consumedItems: [{ cardId: A, name: "A", rarity: "common", quantity: 1 }],
  };

  it("未所持なら履歴のスナップショットの元 URL も返さない", async () => {
    primeDb([
      [transactionRow],
      [{
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      }],
      [], // 未所持
    ]);
    const page = await listCardExchangeHistory({
      twitchUserId: "viewer-1",
      streamerId: STREAMER,
      cursor: null,
    });
    expect(JSON.stringify(page)).not.toContain(SECRET_X);
    expect(page.entries[0].outputCard).toMatchObject({
      id: X,
      imageUrl: MOSAIC_X,
      mosaic: true,
    });
  });

  it("所持していれば履歴の元 URL をそのまま返す", async () => {
    primeDb([
      [transactionRow],
      [{
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      }],
      [{ cardId: X }],
    ]);
    const page = await listCardExchangeHistory({
      twitchUserId: "viewer-1",
      streamerId: STREAMER,
      cursor: null,
    });
    expect(page.entries[0].outputCard).toMatchObject({ id: X, imageUrl: SECRET_X });
    expect(page.entries[0].outputCard.mosaic).toBeUndefined();
  });

  it("入力側の mosaic_input で対象になったカードも、履歴の受け取りカードとして未所持なら隠す", async () => {
    primeDb([
      [transactionRow],
      [{
        ruleType: "card", inputCardId: X, outputCardId: A,
        enabled: true, mosaicOutput: false, mosaicInput: true,
      }],
      [], // 未所持
    ]);
    const page = await listCardExchangeHistory({
      twitchUserId: "viewer-1",
      streamerId: STREAMER,
      cursor: null,
    });
    expect(JSON.stringify(page)).not.toContain(SECRET_X);
    expect(page.entries[0].outputCard).toMatchObject({
      id: X,
      imageUrl: MOSAIC_X,
      mosaic: true,
    });
  });
});

describe("listEnabledMosaicCardIds / maskMosaicSuccessOutputCard", () => {
  it("有効ルールの受け取り(mosaic_output)と入力(mosaic_input)を対象にし、無効ルールは含めない", async () => {
    let db = primeMockDb([[{
      ruleType: "rarity", inputCardId: null, outputCardId: X,
      enabled: true, mosaicOutput: true, mosaicInput: false,
    }]]);
    const ids = await listEnabledMosaicCardIds(db, STREAMER, X);
    expect([...ids]).toEqual([X]);

    db = primeMockDb([[{
      ruleType: "card", inputCardId: A, outputCardId: Y,
      enabled: true, mosaicOutput: false, mosaicInput: true,
    }]]);
    expect([...(await listEnabledMosaicCardIds(db, STREAMER, A))]).toEqual([A]);

    // SQL の where を通さないモックでも、collectEnabledMosaicCardIds が無効ルールを除く。
    db = primeMockDb([[{
      ruleType: "card", inputCardId: A, outputCardId: X,
      enabled: false, mosaicOutput: true, mosaicInput: true,
    }]]);
    expect((await listEnabledMosaicCardIds(db, STREAMER)).size).toBe(0);
  });

  it("交換成功応答の outputCard も未所持なら差し替え、所持していれば元 URL のまま", async () => {
    const result: CardExchangeSuccess = {
      success: true,
      transactionId: TRANSACTION,
      sets: 1,
      grantedCount: 1,
      outputCard: {
        id: X, name: "X", rarity: "rare", imageUrl: SECRET_X, imagePaddingColor: null,
      },
      consumedItems: [{ cardId: A, name: "A", rarity: "common", quantity: 1 }],
      idempotentReplay: false,
    };

    // 未所持: rules の照会 → 所有判定(空)。
    let db = primeMockDb([[
      {
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      },
    ], []]);
    const unowned = await maskMosaicSuccessOutputCard({
      db,
      streamerId: STREAMER,
      twitchUserId: "viewer-1",
      result,
    });
    expect(unowned.outputCard).toMatchObject({ imageUrl: MOSAIC_X, mosaic: true });
    expect(JSON.stringify(unowned)).not.toContain(SECRET_X);

    // 所持: rules の照会 → 所有判定(X あり)。
    db = primeMockDb([[
      {
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      },
    ], [{ cardId: X }]]);
    const owned = await maskMosaicSuccessOutputCard({
      db,
      streamerId: STREAMER,
      twitchUserId: "viewer-1",
      result,
    });
    expect(owned.outputCard).toMatchObject({ imageUrl: SECRET_X });
    expect(owned.outputCard.mosaic).toBeUndefined();

    // 元画像が無いカードは imageUrl を null のまま mosaic: true にする(shop/history と同じ)。
    db = primeMockDb([[
      {
        ruleType: "rarity", inputCardId: null, outputCardId: X,
        enabled: true, mosaicOutput: true, mosaicInput: false,
      },
    ], []]);
    const noImage = await maskMosaicSuccessOutputCard({
      db,
      streamerId: STREAMER,
      twitchUserId: "viewer-1",
      result: {
        ...result,
        outputCard: { ...result.outputCard, imageUrl: null },
      },
    });
    expect(noImage.outputCard).toMatchObject({ imageUrl: null, mosaic: true });

    // 受け取りカード X が別ルールの入力カードとして mosaic_input の対象でも、同じ集合で隠す。
    db = primeMockDb([[
      {
        ruleType: "card", inputCardId: X, outputCardId: A,
        enabled: true, mosaicOutput: false, mosaicInput: true,
      },
    ], []]);
    const inputTarget = await maskMosaicSuccessOutputCard({
      db,
      streamerId: STREAMER,
      twitchUserId: "viewer-1",
      result,
    });
    expect(inputTarget.outputCard).toMatchObject({ imageUrl: MOSAIC_X, mosaic: true });
    expect(JSON.stringify(inputTarget)).not.toContain(SECRET_X);
  });
});

/** 直接呼び出し用の db モック(select の結果を順に返す)。 */
function primeMockDb(selectResults: unknown[][]) {
  let index = 0;
  const select = vi.fn(() => {
    const rows = selectResults[index++] ?? [];
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "where", "limit", "orderBy", "groupBy", "innerJoin"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.then = (onFulfilled: never, onRejected: never) =>
      Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  });
  return { select } as unknown as Awaited<ReturnType<typeof getDb>>["db"];
}

describe("wrangler.toml の Images binding", () => {
  const config = readFileSync(join(process.cwd(), "wrangler.toml"), "utf8");

  it("Cloudflare Images binding を持たない(モザイクは配信者のブラウザで作る)", () => {
    expect(config).not.toMatch(/^\[images\]/m);
    expect(config).not.toMatch(/^\[env\.preview\.images\]/m);
    expect(config).not.toContain('binding = "IMAGES"');
  });
});
