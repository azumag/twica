// -----------------------------------------------------------------------------
// 公式交換所のモザイク画像を配信者のブラウザで作るクライアント処理。
// 設計の正本: tasks/plans/card-exchange-shop.md D6(変更履歴)。
//
// Cloudflare Images の変換を使わず、配信者本人のブラウザで元画像を縮小して
// モザイク PNG を作る。処理の流れ:
//   1. GET /api/streamer/card-exchange-mosaic/[cardId]
//      204 なら保存済み(完了)。200 なら未保存なので、同一オリジンで元画像が返る。
//   2. 元画像 Blob を createImageBitmap で読み、canvas に幅16px・
//      高さ max(1, min(64, round(16 * h / w))) で描いて PNG Blob にする。
//      GIF は createImageBitmap が1コマ目をデコードする(アニメーションは不要)。
//   3. PUT /api/streamer/card-exchange-mosaic/[cardId]?v=<X-Mosaic-Version> に
//      PNG Blob を送る。CSRF は card-exchange-rules の PUT と同じく
//      HttpOnly Cookie + Origin/Referer 方式で、credentials: "include" で
//      Cookie を自動送信する(トークンをヘッダーへ手書きする方式ではない)。
//
// 同時実行は最大4(サーバーとブラウザの負荷を抑える)。同じカードの処理中は
// 1つの Promise にまとめるが、完了結果は保持しない。カード画像が差し替わると
// 保存済みが古くなるため、呼び出しのたびにサーバーへ GET して確認する。
// このファイルはブラウザ専用 API(canvas / createImageBitmap)を使うが、
// サーバー専用モジュールを import しないので Client Component から安全に import できる。
// -----------------------------------------------------------------------------

/** モザイク画像の幅(px)。サーバー側の PNG 検証(CARD_EXCHANGE_MOSAIC_IMAGE_WIDTH)と同じ値。 */
const MOSAIC_WIDTH = 16;
/** モザイク画像の高さの上限(px)。サーバー側の PNG 検証(CARD_EXCHANGE_MOSAIC_IMAGE_MAX_HEIGHT)と同じ値。 */
const MOSAIC_MAX_HEIGHT = 64;
/** 同時に実行するカード処理の上限。 */
const MAX_CONCURRENT = 4;

/** 処理中のカードごとの Promise。完了したら削除し、結果をキャッシュしない。 */
const inFlight = new Map<string, Promise<boolean>>();
let activeCount = 0;
const waiters: Array<() => void> = [];

/**
 * 実行枠を予約する。空きがあれば同期的に確保して null を返し、呼び出し直後から
 * 処理を始められるようにする(クリック直後にリクエストが始まる)。満杯なら空きを
 * 待つ Promise を返す。
 */
function reserveSlot(): Promise<void> | null {
  if (activeCount < MAX_CONCURRENT) {
    activeCount += 1;
    return null;
  }
  return new Promise<void>((resolve) => {
    waiters.push(resolve);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  if (next) {
    // 待機中の処理へ枠をそのまま渡す(activeCount は MAX_CONCURRENT のまま)。
    next();
    return;
  }
  activeCount -= 1;
}

/**
 * 元画像 Blob を幅16pxの PNG に縮小する。canvas は同一オリジンの GET で取得した
 * Blob を描くので汚染されず、toBlob("image/png") できる。
 */
async function downscaleToMosaicPng(source: Blob): Promise<Blob | null> {
  const bitmap = await createImageBitmap(source);
  try {
    if (bitmap.width <= 0 || bitmap.height <= 0) return null;
    const width = MOSAIC_WIDTH;
    const height = Math.max(
      1,
      Math.min(MOSAIC_MAX_HEIGHT, Math.round((MOSAIC_WIDTH * bitmap.height) / bitmap.width)),
    );
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    // 縮小で平均化して細部を落とす(モザイク表示の元になる極小画像のため)。
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    return await new Promise<Blob | null>((resolve) => {
      canvas.toBlob((blob) => resolve(blob), "image/png");
    });
  } finally {
    // ImageBitmap は明示的に解放する(ブラウザによっては GC 任せだと大きい画像で
    // メモリを長く保持する)。テストのモックにも配慮して関数があるときだけ呼ぶ。
    if (typeof bitmap.close === "function") bitmap.close();
  }
}

/** 1枚のカードについて、保存済み確認 → 必要なら生成して保存、を行う。 */
async function createOrConfirmCardMosaic(cardId: string): Promise<boolean> {
  const endpoint = `/api/streamer/card-exchange-mosaic/${encodeURIComponent(cardId)}`;
  const check = await fetch(endpoint, {
    method: "GET",
    credentials: "include",
    cache: "no-store",
  });
  if (check.status === 204) return true;
  if (check.status !== 200) return false;

  // PUT の v に使う現在の元画像ハッシュ(先頭16桁)。これが無い応答は保存先を
  // 決められないので失敗として扱う。
  const version = check.headers.get("X-Mosaic-Version");
  if (!version) return false;
  const sourceBlob = await check.blob();
  const png = await downscaleToMosaicPng(sourceBlob);
  if (!png) return false;

  const saved = await fetch(`${endpoint}?v=${encodeURIComponent(version)}`, {
    method: "PUT",
    credentials: "include",
    headers: { "Content-Type": "image/png" },
    body: png,
  });
  return saved.ok;
}

/**
 * カードのモザイク画像が保存済みになるよう確認し、必要なら作って保存する。
 * 成功(保存済みまたは保存成功)なら true、作成・通信・検証の失敗は false。
 * 同じカードの処理中は同じ Promise を返し、完了後は保持しない(次回も GET する)。
 */
export function ensureCardExchangeMosaic(cardId: string): Promise<boolean> {
  if (!cardId) return Promise.resolve(false);
  const existing = inFlight.get(cardId);
  if (existing) return existing;

  const waitForSlot = reserveSlot();
  const promise = (async () => {
    if (waitForSlot) await waitForSlot;
    try {
      return await createOrConfirmCardMosaic(cardId);
    } catch {
      // ネットワーク断・画像デコード失敗・canvas 非対応などはすべて失敗として扱う。
      // 例外を投げずに false を返し、呼び出し側(設定画面)はルール保存を続行できる。
      return false;
    } finally {
      // 完了結果は保持しない(カード画像の差し替え後も毎回サーバーに確認するため)。
      inFlight.delete(cardId);
      releaseSlot();
    }
  })();
  inFlight.set(cardId, promise);
  return promise;
}
