import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET /api/card-exchange/[streamerId]/mosaic/[cardId]:
// 認証・専用レート制限・対象カードの認可・保存済みモザイクの検証と返却だけを行い、
// 未保存・不正な保存内容では 404(元画像の取得も生成もしない)ことを検証する。

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
  getRateLimitIdentifier: vi.fn(),
  getDb: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  readDerivedImage: vi.fn(),
  writeDerivedImage: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: mocks.getRateLimitIdentifier,
  rateLimits: {
    cardExchangeRead: "read-bucket",
    cardExchangeWrite: "write-bucket",
    cardExchangeMosaicRead: "mosaic-bucket",
  },
}));
vi.mock("@/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/db/retry", () => ({ withDbRetry: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/logger.server", () => ({
  logger: { error: mocks.loggerError, warn: mocks.loggerWarn, info: mocks.loggerInfo },
}));
vi.mock("@/lib/r2-client", () => ({
  readDerivedImage: mocks.readDerivedImage,
  writeDerivedImage: mocks.writeDerivedImage,
}));

import { GET } from "@/app/api/card-exchange/[streamerId]/mosaic/[cardId]/route";

const STREAMER = "11111111-1111-4111-8111-111111111111";
const CARD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OTHER_CARD = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SOURCE_URL = "https://example.com/original-card.png";
const SOURCE_HASH = createHash("sha256").update(SOURCE_URL).digest("hex");
const STORAGE_KEY = `mosaic/w16/${STREAMER}/${SOURCE_HASH}.png`;
const SOURCE_BODY = "ORIGINAL-IMAGE-BODY-MUST-NOT-LEAK";

/** 受け取りカード CARD を mosaic_output=true で対象にする有効なルール行。 */
const MOSAIC_OUTPUT_RULE = {
  ruleType: "rarity",
  inputCardId: null,
  outputCardId: CARD,
  enabled: true,
  mosaicOutput: true,
  mosaicInput: false,
};

/** 入力カード CARD を mosaic_input=true で対象にする有効なカード個別ルール行。 */
const MOSAIC_INPUT_RULE = {
  ruleType: "card",
  inputCardId: CARD,
  outputCardId: OTHER_CARD,
  enabled: true,
  mosaicOutput: false,
  mosaicInput: true,
};

/** 署名 + IHDR チャンク(長さ13・型 IHDR・幅/高さ)を持つ検証可能な PNG バイト列。 */
function pngBytes(width = 16, height = 16, totalLength = 33): Uint8Array {
  const bytes = new Uint8Array(totalLength);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(8, 13);
  bytes.set([0x49, 0x48, 0x44, 0x52], 12);
  view.setUint32(16, width);
  view.setUint32(20, height);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

function stored(bytes: Uint8Array) {
  return new Response(bytes as unknown as BodyInit).body;
}

function primeDb(rulesRows: unknown[], cardsRows: unknown[]) {
  const results = [rulesRows, cardsRows];
  let index = 0;
  const select = vi.fn(() => {
    const rows = results[index++] ?? [];
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "where", "limit", "innerJoin", "orderBy", "groupBy"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.then = (onFulfilled: never, onRejected: never) =>
      Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  });
  mocks.getDb.mockResolvedValue({ db: { select } } as never);
  return { select };
}

const context = (streamerId = STREAMER, cardId = CARD) => ({
  params: Promise.resolve({ streamerId, cardId }),
});

function call(streamerId = STREAMER, cardId = CARD) {
  return GET(
    new NextRequest(`http://localhost/api/card-exchange/${streamerId}/mosaic/${cardId}`),
    context(streamerId, cardId),
  );
}

async function expectFailureWithoutLeak(response: Response, status: 400 | 401 | 404 | 429 | 503) {
  expect(response.status).toBe(status);
  const text = await response.text();
  expect(text).not.toContain(SOURCE_URL);
  expect(text).not.toContain(SOURCE_BODY);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  // 認証・リクエスト検証のエラーは既存の card-exchange API の応答をそのまま使い、
  // ルート独自の 404/503(failure)は nosniff を付ける。
  if (status === 404 || status === 503) {
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  }
  return text;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readDerivedImage.mockResolvedValue(null);
  mocks.writeDerivedImage.mockResolvedValue(undefined);
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
  mocks.getRateLimitIdentifier.mockResolvedValue("user:viewer-1");
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 600, remaining: 599, reset: 0 });
  mocks.fetch.mockResolvedValue(new Response(SOURCE_BODY, { status: 200 }));
  vi.stubGlobal("fetch", mocks.fetch);
  primeDb([MOSAIC_OUTPUT_RULE], [{ imageUrl: SOURCE_URL }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 認可", () => {
  it("ログインしていなければ 401 で、DB も R2 も呼ばない", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expectFailureWithoutLeak(await call(), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("専用のモザイク読み取りバケットでレート制限する", async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 600, remaining: 0, reset: 0 });
    await expectFailureWithoutLeak(await call(), 429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith("mosaic-bucket", "user:viewer-1");
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["streamerId", "not-a-uuid", CARD],
    ["cardId", STREAMER, "not-a-uuid"],
  ])("%s が UUID でなければ 400", async (_label, streamerId, cardId) => {
    await expectFailureWithoutLeak(await call(streamerId, cardId), 400);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("モザイク対象のルールが無ければ 404(R2 も fetch も呼ばない)", async () => {
    primeDb([], []);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("カード個別ルールの入力カードが mosaic_input=true なら対象(受け取り側が OFF でも配る)", async () => {
    mocks.readDerivedImage.mockResolvedValue(stored(pngBytes()));
    primeDb([MOSAIC_INPUT_RULE], [{ imageUrl: SOURCE_URL }]);
    const response = await call();
    expect(response.status).toBe(200);
    expect(mocks.readDerivedImage).toHaveBeenCalledWith(STORAGE_KEY);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("レアリティ別ルールの mosaic_input=true は壊れた行として無視し 404(DB CHECK と同じ規則)", async () => {
    primeDb(
      [{
        ruleType: "rarity",
        inputCardId: null,
        outputCardId: CARD,
        enabled: true,
        mosaicOutput: false,
        mosaicInput: true,
      }],
      [{ imageUrl: SOURCE_URL }],
    );
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("無効なルールの mosaic_input は対象にしない", async () => {
    primeDb([{ ...MOSAIC_INPUT_RULE, enabled: false }], [{ imageUrl: SOURCE_URL }]);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("カード定義が無い・別配信者のカードなら 404", async () => {
    primeDb([MOSAIC_OUTPUT_RULE], []);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("元画像が無いカードなら 404", async () => {
    primeDb([MOSAIC_OUTPUT_RULE], [{ imageUrl: null }]);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });

  it("https 以外の元画像 URL は保存キーを作らず 404", async () => {
    primeDb([MOSAIC_OUTPUT_RULE], [{ imageUrl: "http://example.com/card.png" }]);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });

  it("認証情報入り URL も 404", async () => {
    primeDb([MOSAIC_OUTPUT_RULE], [{ imageUrl: "https://user:pass@example.com/card.png" }]);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });

  it("DB が失敗したら元画像を返さず 503", async () => {
    mocks.getDb.mockRejectedValue(new Error("db down"));
    await expectFailureWithoutLeak(await call(), 503);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 保存済みモザイクの返却", () => {
  it("保存済みの有効な PNG を検証して返す(配信者ごとのキーで読み、元画像は取得しない)", async () => {
    const bytes = pngBytes();
    mocks.readDerivedImage.mockResolvedValue(stored(bytes));
    const response = await call();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);

    expect(mocks.readDerivedImage).toHaveBeenCalledTimes(1);
    expect(mocks.readDerivedImage).toHaveBeenCalledWith(STORAGE_KEY);
    // 保存済み画像のキーに配信者 id が入る。
    expect(STORAGE_KEY).toBe(`mosaic/w16/${STREAMER}/${SOURCE_HASH}.png`);
    // 元画像の fetch・生成・保存は一切しない。
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("未保存なら 404(元画像の取得も生成も保存もしない)", async () => {
    mocks.readDerivedImage.mockResolvedValue(null);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("保存先の読み取りが失敗したら 404(元画像へフォールバックしない)", async () => {
    mocks.readDerivedImage.mockRejectedValue(new Error("r2 down"));
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.loggerWarn).toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("対象外のカードは保存済みがあっても R2 を読まずに 404", async () => {
    primeDb([], []);
    mocks.readDerivedImage.mockResolvedValue(stored(pngBytes()));
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });

  it.each([
    ["PNG でない", new TextEncoder().encode(SOURCE_BODY)],
    ["短すぎる(23バイト)", pngBytes().slice(0, 23)],
    ["署名が違う", (() => { const b = pngBytes(); b[0] = 0; return b; })()],
    ["IHDR 長が13でない", (() => { const b = pngBytes(); new DataView(b.buffer).setUint32(8, 12); return b; })()],
    ["IHDR 型が違う", (() => { const b = pngBytes(); b[12] = 0; return b; })()],
    ["幅0", pngBytes(0, 16)],
    ["幅17", pngBytes(17, 16)],
    ["高さ0", pngBytes(16, 0)],
    ["高さ65", pngBytes(16, 65)],
    ["64KB 超過", pngBytes(16, 16, 64 * 1024 + 1)],
  ])("保存内容が %s なら 404", async (_label, bytes) => {
    mocks.readDerivedImage.mockResolvedValue(stored(bytes));
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("幅1・高さ64の境界は返す", async () => {
    const bytes = pngBytes(1, 64);
    mocks.readDerivedImage.mockResolvedValue(stored(bytes));
    const response = await call();
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
  });
});
