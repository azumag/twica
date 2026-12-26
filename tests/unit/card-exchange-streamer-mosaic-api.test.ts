import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET/PUT /api/streamer/card-exchange-mosaic/[cardId]:
// 配信者本人の認証・所有カードの認可・保存済み 204 / 未保存の元画像返却(取得制限つき)・
// PUT の CSRF / v 不一致 409 / 不正 PNG 400 / 正常保存を検証する。

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  canUseStreamerFeatures: vi.fn(),
  validateCSRFToken: vi.fn(),
  checkRateLimit: vi.fn(),
  getRateLimitIdentifier: vi.fn(),
  getDb: vi.fn(),
  readDerivedImage: vi.fn(),
  writeDerivedImage: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@/lib/session", () => ({
  getSession: mocks.getSession,
  canUseStreamerFeatures: mocks.canUseStreamerFeatures,
}));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: mocks.validateCSRFToken }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: mocks.getRateLimitIdentifier,
  rateLimits: { cardExchangeMosaicWrite: "mosaic-write-bucket" },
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

import { GET, PUT } from "@/app/api/streamer/card-exchange-mosaic/[cardId]/route";

const STREAMER_ID = "11111111-1111-4111-8111-111111111111";
const CARD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SESSION = { twitchUserId: "streamer-1", broadcasterType: "partner" };
const SOURCE_URL = "https://example.com/original-card.png";
const SOURCE_BYTES = new Uint8Array([1, 2, 3, 4]);
const SOURCE_HASH = createHash("sha256").update(SOURCE_URL).digest("hex");
const VERSION = SOURCE_HASH.slice(0, 16);
const STORAGE_KEY = `mosaic/w16/${STREAMER_ID}/${SOURCE_HASH}.png`;
const SOURCE_MAX_BYTES = 10 * 1024 * 1024;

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

function primeDb(streamerRows: unknown[], cardRows: unknown[]) {
  const results = [streamerRows, cardRows];
  let index = 0;
  const select = vi.fn(() => {
    const rows = results[index++] ?? [];
    const builder: Record<string, unknown> = {};
    for (const method of ["from", "where", "limit"]) {
      builder[method] = vi.fn(() => builder);
    }
    builder.then = (onFulfilled: never, onRejected: never) =>
      Promise.resolve(rows).then(onFulfilled, onRejected);
    return builder;
  });
  mocks.getDb.mockResolvedValue({ db: { select } } as never);
}

function getRequest(cardId = CARD) {
  return new NextRequest(`http://localhost/api/streamer/card-exchange-mosaic/${cardId}`);
}

function putRequest(
  body: Uint8Array | string | null,
  version: string | null = VERSION,
  cardId = CARD,
) {
  const query = version === null ? "" : `?v=${encodeURIComponent(version)}`;
  return new NextRequest(`http://localhost/api/streamer/card-exchange-mosaic/${cardId}${query}`, {
    method: "PUT",
    headers: { "content-type": "image/png" },
    body: body as BodyInit | null,
  });
}

const context = (cardId = CARD) => ({ params: Promise.resolve({ cardId }) });
const callGet = (cardId = CARD) => GET(getRequest(cardId), context(cardId));
const callPut = (body: Uint8Array | string | null, version: string | null = VERSION, cardId = CARD) =>
  PUT(putRequest(body, version, cardId), context(cardId));

function sourceResponse(
  body: BodyInit | null,
  headers: Record<string, string> = { "content-type": "image/png" },
  status = 200,
) {
  return new Response(body, { status, headers });
}

async function expectError(response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const text = await response.text();
  expect(text).not.toContain(SOURCE_URL);
  return text;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue(SESSION);
  mocks.canUseStreamerFeatures.mockReturnValue(true);
  mocks.validateCSRFToken.mockResolvedValue({ valid: true });
  mocks.getRateLimitIdentifier.mockResolvedValue("ip:test");
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 400, remaining: 399, reset: 0 });
  mocks.readDerivedImage.mockResolvedValue(null);
  mocks.writeDerivedImage.mockResolvedValue(undefined);
  mocks.fetch.mockResolvedValue(sourceResponse(SOURCE_BYTES));
  vi.stubGlobal("fetch", mocks.fetch);
  primeDb([{ id: STREAMER_ID }], [{ imageUrl: SOURCE_URL }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/streamer/card-exchange-mosaic/[cardId]: 認可", () => {
  it("ログインしていなければ 401 で DB も R2 も fetch も呼ばない", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expectError(await callGet(), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("配信者機能を使えないアカウントは 401", async () => {
    mocks.canUseStreamerFeatures.mockReturnValue(false);
    await expectError(await callGet(), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("専用バケットでレート制限する", async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 400, remaining: 0, reset: 0 });
    await expectError(await callGet(), 429);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith("mosaic-write-bucket", "ip:test");
    expect(mocks.getRateLimitIdentifier).toHaveBeenCalledWith(expect.anything(), "streamer-1");
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("UUID でない cardId は 400", async () => {
    await expectError(await callGet("not-a-uuid"), 400);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it.each([
    ["他人のカード・存在しないカード", [{ id: STREAMER_ID }], []],
    ["配信者行が無い", [], []],
    ["http の元画像 URL", [{ id: STREAMER_ID }], [{ imageUrl: "http://example.com/card.png" }]],
    [
      "認証情報入りの元画像 URL",
      [{ id: STREAMER_ID }],
      [{ imageUrl: "https://user:pass@example.com/card.png" }],
    ],
    [
      "非標準ポートの元画像 URL",
      [{ id: STREAMER_ID }],
      [{ imageUrl: "https://example.com:8443/card.png" }],
    ],
    [
      "IPv4 直書きの元画像 URL",
      [{ id: STREAMER_ID }],
      [{ imageUrl: "https://169.254.169.254/card.png" }],
    ],
    [
      "数字ホストへ正規化される元画像 URL",
      [{ id: STREAMER_ID }],
      [{ imageUrl: "https://2130706433/card.png" }],
    ],
    [
      "IPv6 直書きの元画像 URL",
      [{ id: STREAMER_ID }],
      [{ imageUrl: "https://[::1]/card.png" }],
    ],
  ])("%s は 404 で R2 も fetch も呼ばない", async (_label, streamerRows, cardRows) => {
    primeDb(streamerRows, cardRows);
    await expectError(await callGet(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([null, ""])("画像が未登録(%j)のカードは作るものが無いので 204", async (imageUrl) => {
    primeDb([{ id: STREAMER_ID }], [{ imageUrl }]);
    expect((await callGet()).status).toBe(204);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("DB の異常は詳細を返さず 500", async () => {
    mocks.getDb.mockRejectedValue(new Error("secret db detail"));
    const text = await expectError(await callGet(), 500);
    expect(text).not.toContain("secret");
  });
});

describe("GET /api/streamer/card-exchange-mosaic/[cardId]: 保存済みと元画像返却", () => {
  it("保存済みの有効な PNG があれば 204 で完了し、元画像を fetch しない", async () => {
    mocks.readDerivedImage.mockResolvedValue(stored(pngBytes()));
    const response = await callGet();

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-mosaic-version")).toBe(VERSION);
    expect(mocks.readDerivedImage).toHaveBeenCalledWith(STORAGE_KEY);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("未保存なら元画像を同一オリジン応答で返す(取得制限とヘッダー付き)", async () => {
    const response = await callGet();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-mosaic-version")).toBe(VERSION);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SOURCE_BYTES);

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toBe(SOURCE_URL);
    expect(mocks.fetch.mock.calls[0][1]).toMatchObject({ redirect: "manual" });
    expect(mocks.fetch.mock.calls[0][1].signal).toBeDefined();
    expect(mocks.readDerivedImage).toHaveBeenCalledWith(STORAGE_KEY);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("保存内容が壊れていれば未保存として元画像を返す", async () => {
    mocks.readDerivedImage.mockResolvedValue(stored(new TextEncoder().encode("not png")));
    const response = await callGet();
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(SOURCE_BYTES);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("R2 の読み取り失敗も未保存として元画像を返す", async () => {
    mocks.readDerivedImage.mockRejectedValue(new Error("r2 down"));
    const response = await callGet();
    expect(response.status).toBe(200);
    expect(mocks.loggerWarn).toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it("元画像 fetch が失敗したら 503(本文に元画像を含めない)", async () => {
    mocks.fetch.mockRejectedValue(new Error("network down"));
    await expectError(await callGet(), 503);
  });

  it("元画像が 2xx でなければ 404", async () => {
    mocks.fetch.mockResolvedValue(sourceResponse("not found", { "content-type": "image/png" }, 404));
    await expectError(await callGet(), 404);
  });

  it("redirect manual なので 3xx も 404", async () => {
    mocks.fetch.mockResolvedValue(
      sourceResponse(null, { location: "https://evil.example/x.png" }, 302),
    );
    await expectError(await callGet(), 404);
  });

  it.each([
    ["text/html", "text/html; charset=utf-8"],
    ["SVG", "image/svg+xml"],
  ])("content-type が %s なら 404", async (_label, contentType) => {
    mocks.fetch.mockResolvedValue(sourceResponse(SOURCE_BYTES, { "content-type": contentType }));
    await expectError(await callGet(), 404);
  });

  it("Content-Length が 10MB を超えたら 404", async () => {
    mocks.fetch.mockResolvedValue(
      sourceResponse(SOURCE_BYTES, {
        "content-type": "image/png",
        "content-length": String(SOURCE_MAX_BYTES + 1),
      }),
    );
    await expectError(await callGet(), 404);
  });

  it("Content-Length が無くても実バイト数が 10MB を超えたら 404", async () => {
    const chunk = new Uint8Array(1024 * 1024);
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let index = 0; index < 11; index += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    mocks.fetch.mockResolvedValue(sourceResponse(oversized, { "content-type": "image/png" }));
    await expectError(await callGet(), 404);
  });
});

describe("PUT /api/streamer/card-exchange-mosaic/[cardId]", () => {
  it("CSRF が不正なら 403 で DB も保存も行わない", async () => {
    mocks.validateCSRFToken.mockResolvedValue({ valid: false });
    await expectError(await callPut(pngBytes()), 403);
    expect(mocks.getDb).not.toHaveBeenCalled();
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("ログインしていなければ 401", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expectError(await callPut(pngBytes()), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("配信者機能を使えないアカウントは 401", async () => {
    mocks.canUseStreamerFeatures.mockReturnValue(false);
    await expectError(await callPut(pngBytes()), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("レート制限で 429", async () => {
    mocks.checkRateLimit.mockResolvedValue({ success: false, limit: 400, remaining: 0, reset: 0 });
    await expectError(await callPut(pngBytes()), 429);
    expect(mocks.getDb).not.toHaveBeenCalled();
  });

  it("UUID でない cardId は 400", async () => {
    await expectError(await callPut(pngBytes(), VERSION, "not-a-uuid"), 400);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("他人のカード・不明なカードは 404 で保存しない", async () => {
    primeDb([{ id: STREAMER_ID }], []);
    await expectError(await callPut(pngBytes()), 404);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("v が現在の元画像と違えば 409 で保存しない", async () => {
    await expectError(await callPut(pngBytes(), "0000000000000000"), 409);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("v が無ければ 400 で保存しない", async () => {
    await expectError(await callPut(pngBytes(), null), 400);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it.each([
    ["PNG でない", new TextEncoder().encode("not a png")],
    ["短すぎる(23バイト)", pngBytes().slice(0, 23)],
    ["署名が違う", (() => { const b = pngBytes(); b[0] = 0; return b; })()],
    ["IHDR 長が13でない", (() => { const b = pngBytes(); new DataView(b.buffer).setUint32(8, 12); return b; })()],
    ["IHDR 型が違う", (() => { const b = pngBytes(); b[12] = 0; return b; })()],
    ["幅0", pngBytes(0, 16)],
    ["幅17", pngBytes(17, 16)],
    ["高さ0", pngBytes(16, 0)],
    ["高さ65", pngBytes(16, 65)],
    ["64KB 超過", pngBytes(16, 16, 64 * 1024 + 1)],
  ])("不正な PNG(%s)は 400 で保存しない", async (_label, body) => {
    await expectError(await callPut(body), 400);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("body が空なら 400", async () => {
    await expectError(await callPut(null), 400);
    expect(mocks.writeDerivedImage).not.toHaveBeenCalled();
  });

  it("正しい v と有効な PNG なら 204 で保存キーに保存する", async () => {
    const bytes = pngBytes(16, 8);
    const response = await callPut(bytes);

    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mocks.writeDerivedImage).toHaveBeenCalledTimes(1);
    expect(mocks.writeDerivedImage).toHaveBeenCalledWith(STORAGE_KEY, expect.any(Uint8Array), "image/png");
    expect(mocks.writeDerivedImage.mock.calls[0][1]).toEqual(bytes);
  });

  it("保存に失敗したら 503 で内部情報を返さない", async () => {
    mocks.writeDerivedImage.mockRejectedValue(new Error("r2 secret detail"));
    const text = await expectError(await callPut(pngBytes()), 503);
    expect(text).not.toContain("secret");
  });
});
