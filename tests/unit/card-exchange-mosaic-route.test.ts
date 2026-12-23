import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// GET /api/card-exchange/[streamerId]/mosaic/[cardId]:
// 認証・専用レート制限・対象カードの認可・元画像 fetch の制限・Images binding 変換・
// fail-closed(元画像を本文にもフォールバックにも含めない)を検証する。

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
  getRateLimitIdentifier: vi.fn(),
  getDb: vi.fn(),
  getCloudflareContext: vi.fn(),
  recordApiError: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
  loggerInfo: vi.fn(),
  fetch: vi.fn(),
  readDerivedImage: vi.fn(),
  writeDerivedImage: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getSession: mocks.getSession }));
vi.mock("@/lib/csrf", () => ({ validateCSRFToken: vi.fn() }));
vi.mock("@/lib/request-validation", () => ({ validateContentType: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: mocks.getRateLimitIdentifier,
  rateLimits: {
    cardExchangeRead: "read-bucket",
    cardExchangeWrite: "write-bucket",
    cardExchangeMosaicRead: "mosaic-bucket",
  },
}));
vi.mock("@/lib/error-handler", () => ({ recordApiError: mocks.recordApiError }));
vi.mock("@/lib/db/client", () => ({ getDb: mocks.getDb }));
vi.mock("@/lib/db/retry", () => ({ withDbRetry: async (fn: () => Promise<unknown>) => fn() }));
vi.mock("@/lib/logger.server", () => ({
  logger: { error: mocks.loggerError, warn: mocks.loggerWarn, info: mocks.loggerInfo },
}));
vi.mock("@/lib/r2-client", () => ({
  readDerivedImage: mocks.readDerivedImage,
  writeDerivedImage: mocks.writeDerivedImage,
}));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: mocks.getCloudflareContext }));

import { GET } from "@/app/api/card-exchange/[streamerId]/mosaic/[cardId]/route";

const STREAMER = "11111111-1111-4111-8111-111111111111";
const CARD = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const RULE = "22222222-2222-4222-8222-222222222222";
const SOURCE_URL = "https://example.com/original-card.png";
const SOURCE_BODY = "ORIGINAL-IMAGE-BODY-MUST-NOT-LEAK";
// PNG 署名 + IHDR の長さと型 + 幅 16 / 高さ 16。
const OUTPUT_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
  0, 0, 0, 16, 0, 0, 0, 16,
]);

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

function successfulBinding() {
  const output = vi.fn(async () => ({
    image: () => new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(OUTPUT_BYTES);
        controller.close();
      },
    }),
  }));
  const transform = vi.fn(() => ({ output }));
  const input = vi.fn(() => ({ transform }));
  mocks.getCloudflareContext.mockResolvedValue({ env: { IMAGES: { input } } });
  return { input, transform, output };
}

function sourceResponse(
  body: BodyInit | null = SOURCE_BODY,
  headers: Record<string, string> = { "content-type": "image/png" },
) {
  return new Response(body, { status: 200, headers });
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
  return text;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readDerivedImage.mockResolvedValue(null);
  mocks.writeDerivedImage.mockResolvedValue(undefined);
  mocks.getSession.mockResolvedValue({ twitchUserId: "viewer-1" });
  mocks.getRateLimitIdentifier.mockResolvedValue("user:viewer-1");
  mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 600, remaining: 599, reset: 0 });
  mocks.getCloudflareContext.mockRejectedValue(new Error("not in Workers"));
  mocks.fetch.mockResolvedValue(sourceResponse());
  vi.stubGlobal("fetch", mocks.fetch);
  primeDb([{ id: RULE }], [{ imageUrl: SOURCE_URL }]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 認可", () => {
  it("ログインしていなければ 401 で、DB も fetch も呼ばない", async () => {
    mocks.getSession.mockResolvedValue(null);
    await expectFailureWithoutLeak(await call(), 401);
    expect(mocks.getDb).not.toHaveBeenCalled();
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

  it("有効かつ mosaic_output=true の受け取りカードでなければ 404(fetch しない)", async () => {
    primeDb([], []);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.getCloudflareContext).not.toHaveBeenCalled();
  });

  it("カード定義が無い・別配信者のカードなら 404", async () => {
    primeDb([{ id: RULE }], []);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("元画像が無いカードなら 404", async () => {
    primeDb([{ id: RULE }], [{ imageUrl: null }]);
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 元画像 fetch", () => {
  it("https 以外の元画像 URL は fetch しない", async () => {
    primeDb([{ id: RULE }], [{ imageUrl: "http://example.com/card.png" }]);
    successfulBinding();
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("binding が無い環境では 503 で元画像を fetch しない(fail-closed)", async () => {
    mocks.getCloudflareContext.mockResolvedValue({ env: {} });
    await expectFailureWithoutLeak(await call(), 503);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("getCloudflareContext が使えない環境でも 503", async () => {
    mocks.getCloudflareContext.mockRejectedValue(new Error("no binding"));
    await expectFailureWithoutLeak(await call(), 503);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("fetch が失敗したら 503 で本文に元画像を含めない", async () => {
    successfulBinding();
    mocks.fetch.mockRejectedValue(new Error("network down"));
    await expectFailureWithoutLeak(await call(), 503);
    expect(mocks.checkRateLimit).toHaveBeenCalledTimes(1);
  });

  it("元画像の fetch が 2xx でなければ 404", async () => {
    successfulBinding();
    mocks.fetch.mockResolvedValue(new Response("not found", { status: 404 }));
    await expectFailureWithoutLeak(await call(), 404);
  });

  it("content-type が image/* でなければ 404", async () => {
    successfulBinding();
    mocks.fetch.mockResolvedValue(
      sourceResponse(SOURCE_BODY, { "content-type": "text/html; charset=utf-8" }),
    );
    await expectFailureWithoutLeak(await call(), 404);
  });

  it("Content-Length が 10MB を超えたら fetch 後に拒否する", async () => {
    successfulBinding();
    mocks.fetch.mockResolvedValue(
      sourceResponse(SOURCE_BODY, {
        "content-type": "image/png",
        "content-length": String(10 * 1024 * 1024 + 1),
      }),
    );
    await expectFailureWithoutLeak(await call(), 404);
  });

  it("Content-Length が無くても実バイト数が 10MB を超えたら変換を失敗させる", async () => {
    // Images binding がストリームを読み切る実装を模して、上限超過のエラーを伝播させる。
    const chunk = new Uint8Array(1024 * 1024);
    const oversized = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 11; i += 1) controller.enqueue(chunk);
        controller.close();
      },
    });
    mocks.fetch.mockResolvedValue(
      sourceResponse(oversized, { "content-type": "image/png" }),
    );
    mocks.getCloudflareContext.mockResolvedValue({
      env: {
        IMAGES: {
          input(stream: ReadableStream<Uint8Array>) {
            return {
              transform() {
                return {
                  async output() {
                    // 実 binding と同様にストリームを読み切る。上限超過で reject する。
                    const reader = stream.getReader();
                    for (;;) {
                      const { done } = await reader.read();
                      if (done) break;
                    }
                    return { image: () => new ReadableStream() };
                  },
                };
              },
            };
          },
        },
      },
    });
    await expectFailureWithoutLeak(await call(), 503);
  });
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 変換と応答", () => {
  it("16px の PNG に変換して返す(元画像は含めない)", async () => {
    const binding = successfulBinding();
    const response = await call();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toBe("private, max-age=86400");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");

    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(mocks.fetch.mock.calls[0][0]).toBe(SOURCE_URL);
    expect(binding.input).toHaveBeenCalledTimes(1);
    expect(binding.transform).toHaveBeenCalledWith({ width: 16 });
    expect(binding.output).toHaveBeenCalledWith({ format: "image/png", anim: false });

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(bytes).toEqual(OUTPUT_BYTES);
    expect(new TextDecoder().decode(bytes)).not.toContain(SOURCE_BODY);
  });

  it.each([
    ["PNG でない(変換されずに素通し)", new TextEncoder().encode(SOURCE_BODY)],
    ["縮小されていない PNG", new Uint8Array([...OUTPUT_BYTES.slice(0, 16), 0, 0, 2, 0, 0, 0, 2, 0])],
    ["大きすぎる出力", new Uint8Array([...OUTPUT_BYTES, ...new Uint8Array(64 * 1024)])],
  ])("変換結果が %s なら 503", async (_label, bytes) => {
    mocks.getCloudflareContext.mockResolvedValue({
      env: {
        IMAGES: {
          input: () => ({
            transform: () => ({
              output: async () => ({ image: () => new Response(bytes).body }),
            }),
          }),
        },
      },
    });
    await expectFailureWithoutLeak(await call(), 503);
  });

  it("SVG は変換に回さず 404", async () => {
    const binding = successfulBinding();
    mocks.fetch.mockResolvedValue(sourceResponse(SOURCE_BODY, { "content-type": "image/svg+xml" }));
    await expectFailureWithoutLeak(await call(), 404);
    expect(binding.input).not.toHaveBeenCalled();
  });

  it("変換が失敗したら 503 で本文に元画像を含めない", async () => {
    mocks.getCloudflareContext.mockResolvedValue({
      env: {
        IMAGES: {
          input: () => ({
            transform: () => ({
              output: async () => {
                throw new Error("unsupported image");
              },
            }),
          }),
        },
      },
    });
    await expectFailureWithoutLeak(await call(), 503);
  });
});

describe("GET /api/card-exchange/[streamerId]/mosaic/[cardId]: 生成済み画像の再利用", () => {
  const stored = (bytes: Uint8Array<ArrayBuffer>) => new Response(bytes).body;
  const KEY = expect.stringMatching(/^mosaic\/w16\/[0-9a-f]{64}\.png$/);

  it("保存済みなら元画像の取得も変換もしない", async () => {
    const binding = successfulBinding();
    mocks.readDerivedImage.mockResolvedValue(stored(OUTPUT_BYTES));
    const response = await call();
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(OUTPUT_BYTES);
    expect(mocks.readDerivedImage).toHaveBeenCalledWith(KEY);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(binding.input).not.toHaveBeenCalled();
  });

  it("未保存なら生成して保存する", async () => {
    successfulBinding();
    expect((await call()).status).toBe(200);
    expect(mocks.writeDerivedImage).toHaveBeenCalledWith(KEY, OUTPUT_BYTES, "image/png");
  });

  it("保存内容が縮小画像でなければ配らずに作り直す", async () => {
    const binding = successfulBinding();
    mocks.readDerivedImage.mockResolvedValue(stored(new TextEncoder().encode(SOURCE_BODY)));
    const response = await call();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(OUTPUT_BYTES);
    expect(binding.input).toHaveBeenCalledTimes(1);
  });

  it("保存先の読み書きが失敗しても生成した画像を返す", async () => {
    successfulBinding();
    mocks.readDerivedImage.mockRejectedValue(new Error("r2 down"));
    mocks.writeDerivedImage.mockRejectedValue(new Error("r2 down"));
    expect((await call()).status).toBe(200);
  });

  it("対象外のカードは保存済みがあっても読まずに 404", async () => {
    primeDb([], []);
    mocks.readDerivedImage.mockResolvedValue(stored(OUTPUT_BYTES));
    await expectFailureWithoutLeak(await call(), 404);
    expect(mocks.readDerivedImage).not.toHaveBeenCalled();
  });
});
