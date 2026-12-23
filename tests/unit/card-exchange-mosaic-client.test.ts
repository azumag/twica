import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ensureCardExchangeMosaic } from "@/lib/card-exchange/mosaic-client";

// 配信者のブラウザでモザイク PNG を作るクライアント処理:
// GET 204=完了 / GET 200→canvas 縮小→PNG→CSRF 付き PUT / 寸法計算 / 失敗時の false /
// 同時実行4 / 同じカードの重複統合 / 完了結果を保持しないことを検証する。

const VERSION = "0123456789abcdef";
const SOURCE_BLOB = new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

type CanvasRecord = { width: number; height: number; drawImage: ReturnType<typeof vi.fn> };

let fetchMock: ReturnType<typeof vi.fn>;
let createImageBitmapMock: ReturnType<typeof vi.fn>;
let canvasRecords: CanvasRecord[];
let toBlobTypes: Array<string | undefined>;

/** キャンバスの 2D コンテキストと toBlob を差し替える(happy-dom は実描画しない)。 */
function mockCanvas(options: { context?: "ok" | "null"; blob?: "ok" | "null" } = {}) {
  canvasRecords = [];
  toBlobTypes = [];
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
    this: HTMLCanvasElement,
  ) {
    if (options.context === "null") return null;
    const drawImage = vi.fn();
    canvasRecords.push({ width: this.width, height: this.height, drawImage });
    return { imageSmoothingEnabled: true, drawImage } as unknown as CanvasRenderingContext2D;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (
    callback: BlobCallback,
    type?: string,
  ) {
    toBlobTypes.push(type);
    callback(
      options.blob === "null"
        ? null
        : new Blob([new Uint8Array([0x89, 0x50])], { type: type ?? "image/png" }),
    );
  });
}

function bitmap(width: number, height: number) {
  return { width, height, close: vi.fn() };
}

const get200 = () =>
  new Response(SOURCE_BLOB, { status: 200, headers: { "X-Mosaic-Version": VERSION } });
const noContent = () => new Response(null, { status: 204 });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.restoreAllMocks();
  fetchMock = vi.fn();
  createImageBitmapMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("createImageBitmap", createImageBitmapMock);
  mockCanvas();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ensureCardExchangeMosaic", () => {
  it("GET が 204 なら完了(true)で、画像取得や canvas は使わない", async () => {
    fetchMock.mockResolvedValueOnce(noContent());
    await expect(ensureCardExchangeMosaic("card-saved")).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe(
      "/api/streamer/card-exchange-mosaic/card-saved",
    );
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "GET",
      credentials: "include",
      cache: "no-store",
    });
    expect(createImageBitmapMock).not.toHaveBeenCalled();
    expect(canvasRecords).toHaveLength(0);
  });

  it("GET 200 → canvas で幅16・高さ8に縮小 → PNG を CSRF 付きで PUT する", async () => {
    const image = bitmap(320, 160);
    createImageBitmapMock.mockResolvedValueOnce(image);
    fetchMock.mockResolvedValueOnce(get200()).mockResolvedValueOnce(noContent());

    await expect(ensureCardExchangeMosaic("card-new")).resolves.toBe(true);

    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);
    expect(canvasRecords).toHaveLength(1);
    expect(canvasRecords[0]).toMatchObject({ width: 16, height: 8 });
    expect(canvasRecords[0].drawImage).toHaveBeenCalledWith(image, 0, 0, 16, 8);
    expect(image.close).toHaveBeenCalledTimes(1);
    expect(toBlobTypes).toEqual(["image/png"]);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      `/api/streamer/card-exchange-mosaic/card-new?v=${VERSION}`,
    );
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "image/png" },
    });
    const putBody = fetchMock.mock.calls[1][1].body as Blob;
    expect(putBody).toBeInstanceOf(Blob);
    expect(putBody.type).toBe("image/png");
  });

  it.each([
    ["縦長は高さ64に丸める", 10, 1000, 64],
    ["横長は高さ1を下回らない", 1000, 1, 1],
    ["丸めで0になる場合も高さ1", 100, 1, 1],
  ])("%s", async (_label, sourceWidth, sourceHeight, expectedHeight) => {
    createImageBitmapMock.mockResolvedValueOnce(bitmap(sourceWidth, sourceHeight));
    fetchMock
      .mockResolvedValueOnce(get200())
      .mockResolvedValueOnce(noContent());

    await expect(ensureCardExchangeMosaic(`card-${sourceWidth}x${sourceHeight}`)).resolves.toBe(true);
    expect(canvasRecords[0]).toMatchObject({ width: 16, height: expectedHeight });
  });

  it.each([
    ["GET が 404", () => fetchMock.mockResolvedValueOnce(new Response("no", { status: 404 }))],
    ["GET が 200 でもバージョンが無い", () => fetchMock.mockResolvedValueOnce(new Response(SOURCE_BLOB, { status: 200 }))],
    ["通信エラー", () => fetchMock.mockRejectedValueOnce(new TypeError("network"))],
  ])("%s なら false で PUT しない", async (_label, arrange) => {
    arrange();
    await expect(ensureCardExchangeMosaic("card-fail")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createImageBitmapMock).not.toHaveBeenCalled();
  });

  it("画像をデコードできなければ false で PUT しない", async () => {
    createImageBitmapMock.mockRejectedValueOnce(new Error("broken image"));
    fetchMock.mockResolvedValueOnce(get200());
    await expect(ensureCardExchangeMosaic("card-broken")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("2D コンテキストを取れなければ false で PUT しない", async () => {
    vi.restoreAllMocks();
    mockCanvas({ context: "null" });
    createImageBitmapMock.mockResolvedValueOnce(bitmap(100, 100));
    fetchMock.mockResolvedValueOnce(get200());
    await expect(ensureCardExchangeMosaic("card-no-context")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("toBlob が null なら false で PUT しない", async () => {
    vi.restoreAllMocks();
    mockCanvas({ blob: "null" });
    createImageBitmapMock.mockResolvedValueOnce(bitmap(100, 100));
    fetchMock.mockResolvedValueOnce(get200());
    await expect(ensureCardExchangeMosaic("card-no-blob")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("PUT が 409 などで失敗したら false", async () => {
    createImageBitmapMock.mockResolvedValueOnce(bitmap(100, 100));
    fetchMock
      .mockResolvedValueOnce(get200())
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: "Conflict" }), { status: 409 }));
    await expect(ensureCardExchangeMosaic("card-conflict")).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("同じカードの処理中の重複は1つの Promise にまとめ、完了結果は保持しない", async () => {
    let resolveGet!: (response: Response) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const first = ensureCardExchangeMosaic("card-dedupe");
    const second = ensureCardExchangeMosaic("card-dedupe");
    expect(second).toBe(first);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveGet(noContent());
    await expect(first).resolves.toBe(true);

    // 完了結果は覚えない: 次回は改めて GET してサーバーに確認する。
    fetchMock.mockResolvedValueOnce(noContent());
    await expect(ensureCardExchangeMosaic("card-dedupe")).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("同時実行は最大4で、空きが出たら5枚目を始める", async () => {
    const pending = new Map<string, (response: Response) => void>();
    fetchMock.mockImplementation(
      (url: string) =>
        new Promise<Response>((resolve) => {
          pending.set(url, resolve);
        }),
    );
    const ids = ["card-1", "card-2", "card-3", "card-4", "card-5"];
    const promises = ids.map((id) => ensureCardExchangeMosaic(id));
    try {
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(pending.size).toBe(4);

      // 1枚目の GET を 204 で完了させると、空いた枠で5枚目が始まる。
      const [firstUrl, resolveFirst] = [...pending.entries()][0];
      pending.delete(firstUrl);
      resolveFirst(noContent());
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(pending.size).toBe(4);

      for (const [url, resolve] of [...pending.entries()]) {
        pending.delete(url);
        resolve(noContent());
      }
      await expect(Promise.all(promises)).resolves.toEqual([true, true, true, true, true]);
    } finally {
      for (const resolve of pending.values()) resolve(noContent());
      await Promise.allSettled(promises);
    }
  });
});
