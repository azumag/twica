// rate-limit は src/middleware.ts から到達し、Cloudflare Workers の Edge runtime でも
// 実行される。そのため DB 永続化を伴う logger.server を import してはならない。
// rate-limit の warn/error は Cloudflare Observability の Workers console logs だけを
// 記録先とする: middleware は全リクエスト前段で動くため、DB I/O を足すと Edge
// compatibility・遅延・障害時の fail-open 契約を同時に損なう。詳細な永続化が必要な
// server-only Route Handler は、その境界で logger.server を別途使用する。
import { logger } from "./logger";
import { getKvBinding, KV_MIN_EXPIRATION_TTL_SECONDS } from "./cloudflare-kv";
import { getStrictRateLimitNamespace } from "./cloudflare-strict-rate-limit";

/**
 * Rate limit store data structure
 * レート制限のストアデータ構造
 */
interface RateLimitStore {
  count: number;
  resetTime: number;
}

/**
 * Rate limit check result
 * レート制限チェック結果
 */
interface RateLimitResult {
  success: boolean;
  limit: number;
  remaining: number;
  reset: number;
  unavailable?: boolean;
}

/**
 * Rate limiter interface
 * レートリミッターインターフェース
 */
interface RateLimiter {
  limit: (identifier: string, softFallbackIdentifier?: string) => Promise<RateLimitResult>;
  strict: boolean;
}

interface StrictRateLimitNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}

/**
 * Rate limit storage interface for pluggable backends
 * プラガブルなバックエンド用のレート制限ストレージインターフェース
 *
 * This abstraction allows switching between:
 * - MemoryRateLimitStorage: For development and Vercel (single instance)
 * - KVRateLimitStorage: For Cloudflare Workers (distributed)
 *
 * この抽象化により以下を切り替え可能:
 * - MemoryRateLimitStorage: 開発環境とVercel用（単一インスタンス）
 * - KVRateLimitStorage: Cloudflare Workers用（分散環境）
 */
export interface RateLimitStorage {
  get(key: string): Promise<RateLimitStore | null>;
  set(key: string, value: RateLimitStore, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * Rate limit storage backend kind (issue #728 observability).
 * レート制限ストレージの種別（issue #728 の計測点用）。
 *
 * Memory は isolate ローカルなカウンタ、KV は Workers 全体で共有される KV の
 * read-modify-write カウンタを意味する。両者は分散環境での挙動が異なるため、
 * Observability で区別できるようにする。
 */
export type RateLimitStorageKind = 'memory' | 'kv';

/**
 * storage 操作の種別（issue #728 の計測点用）。
 *
 * `write` 側の失敗は KV の same-key 1 write/秒制限（429）を、`read` 側の失敗は
 * 取得経路の失敗を意味する。両者は対処が異なるため分けて記録する。
 */
type RateLimitStorageOp = 'read' | 'write';

/**
 * #728 計測点: storage の read/write がこの時間(ms)を超えたときだけ Workers
 * Observability へ記録する。
 *
 * `rateLimits.global` は middleware で全APIリクエストに適用される（分あたり1000回/IP）
 * ため、毎リクエストログを出すとログ量・Observabilityコストが無視できない。
 * 通常帯は出力せず、遅延の尾だけを拾う計測点とする。
 */
const RATE_LIMIT_SLOW_STORAGE_MS = 250;

/**
 * #2039: slow storage op は本番 warn の大半を占める定常現象（KV の read/write が
 * p50 数百ms になることは KV の特性であり、個別の異常ではない）だったため、
 * イベントごとの warn をやめ (name, storage, op) 単位の isolate 集計に変えた。
 * warn チャネルは fail-open・write 失敗など対処を要する異常のために空ける。
 * 初回1件目と SLOW_OP_SUMMARY_EVERY 件ごとに集計値を info として吐き出すので、
 * 頻度・合計・最大値は Observability から引き続き追跡できる。
 */
const SLOW_OP_SUMMARY_EVERY = 50;

interface SlowOpBucket {
  count: number;
  totalMs: number;
  maxMs: number;
}

const slowOpStats = new Map<string, SlowOpBucket>();

/**
 * storage 操作が遅かった場合だけ記録する（#728 のレイテンシ計測点、#2039 の集計化）。
 *
 * identifier（生IP / Twitch user id）はstorageキーにしか使わず、ログには出さない。
 * 遅延の原因が read か write かを見分けられるよう op を付与する。
 */
function recordStorageDuration(
  name: string,
  op: RateLimitStorageOp,
  durationMs: number,
): void {
  if (durationMs < RATE_LIMIT_SLOW_STORAGE_MS) {
    return;
  }
  const bucketKey = `${currentStorageKind}:${name}:${op}`;
  const bucket = slowOpStats.get(bucketKey) ?? { count: 0, totalMs: 0, maxMs: 0 };
  bucket.count += 1;
  bucket.totalMs += durationMs;
  bucket.maxMs = Math.max(bucket.maxMs, durationMs);
  slowOpStats.set(bucketKey, bucket);
  // 発生1件目は即座に1行出して「このバケットで遅延が起きている」シグナルを残し、
  // 以後は件数の節目だけ集計値を出す（イベント毎のwarnを避ける）。
  if (bucket.count === 1 || bucket.count % SLOW_OP_SUMMARY_EVERY === 0) {
    logger.info('[rate-limit] slow storage op (aggregate)', {
      name,
      storage: currentStorageKind,
      op,
      slowOps: bucket.count,
      totalMs: bucket.totalMs,
      maxMs: bucket.maxMs,
      latestMs: durationMs,
    });
  }
}

/**
 * soft 経路の storage write を応答パスから外す（#2039）。
 *
 * 変更前は `get` → `count++` → `put` をすべて await していたため、KV write の
 * p50（実測数百ms）が overlay ポーリングを含む全許可応答へ直列に乗っていた。
 * soft リミッターは fail-open 契約で RMW 自体が非原子の近似カウンタであり、
 * write を応答後に遅らせても厳密性は変わらない（Cloudflare KV の same-key
 * 1 write/秒制限と eventual consistency で既に counting 精度は緩い）。
 * そのため Workers 標準の `ctx.waitUntil` でリクエスト寿命へ紐付け、
 * 応答は write 完了を待たない。
 *
 * `ctx.waitUntil` を取れない環境（ローカル dev / 単体テストの Node runtime）
 * ではタスクを await する同期フォールバックにする（background-task.ts と同じ
 * 方針。未処理タスクを途中切断で残さないため）。write の失敗はリクエスト結果を
 * 変えないが fail-open と同じく観測対象なので、従来と同じ sanitized 形式で
 * warn として記録する。
 */
async function runStorageWriteInBackground(
  name: string,
  key: string,
  value: RateLimitStore,
  ttlMs: number,
): Promise<void> {
  const opStartedAt = Date.now();
  const task = (async () => {
    try {
      await currentStorage.set(key, value, ttlMs);
      recordStorageDuration(name, 'write', Date.now() - opStartedAt);
    } catch (error) {
      logger.warn('[rate-limit] background write failed', {
        name,
        storage: currentStorageKind,
        op: 'write',
        durationMs: Date.now() - opStartedAt,
        error: formatStorageErrorForLog(error, key),
      });
    }
  })();
  try {
    const { getCloudflareContext } = await import('@opennextjs/cloudflare');
    const { ctx } = await getCloudflareContext({ async: true });
    ctx.waitUntil(task);
  } catch {
    // Workers コンテキストが取れない環境では write を同期実行して
    // カウンタ更新の喪失（=リミット精度の悪化）を避ける。
    await task;
  }
}

/**
 * storageキーをログ出力前に除去する。
 *
 * storageキーは `ratelimit:<name>:<identifier>` で、identifier には生IP
 * （`ip:203.0.113.7`）や Twitch user id が入る。KV の実エラーメッセージが
 * 対象キーを埋め込む構成だった場合に、fail-openログから identifier が漏れるため、
 * メッセージ文字列に対してのみ決定論的に置換する（Errorオブジェクトを組み替えると
 * 本来のstackを失い、原因追跡に不利になる）。
 */
function redactStorageKey(text: string, key: string): string {
  return text.includes(key)
    ? text.split(key).join('[ratelimit key redacted]')
    : text;
}

/**
 * Diagnostic formatting must not change the storage-error fail-open result.
 * 型判定・message getter・文字列化自体がthrowする値も、固定文言へfallbackする。
 * 元の拒否値をfallbackとしてログへ渡さず、識別子や任意のcontextを追加しない。
 */
function formatStorageErrorForLog(error: unknown, key: string): string {
  const fallback = "[storage error message unavailable]";
  try {
    const message = error instanceof Error ? error.message : String(error);
    return typeof message === "string" ? redactStorageKey(message, key) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Memory-based rate limit storage (for development and single-instance deployments)
 * メモリベースのレート制限ストレージ（開発環境と単一インスタンスデプロイ用）
 *
 * Note: This storage is not suitable for distributed environments like
 * Cloudflare Workers where multiple instances run simultaneously.
 *
 * 注意: このストレージは複数インスタンスが同時に動作する
 * Cloudflare Workersのような分散環境には適していません。
 */
class MemoryRateLimitStorage implements RateLimitStorage {
  private store = new Map<string, RateLimitStore>();
  private cleanupInterval: NodeJS.Timeout | null = null;

  constructor() {
    // Periodic cleanup to prevent memory leaks
    // メモリリークを防ぐための定期クリーンアップ
    if (typeof setInterval !== 'undefined') {
      this.cleanupInterval = setInterval(() => {
        const now = Date.now();
        for (const [key, record] of this.store.entries()) {
          if (now > record.resetTime) {
            this.store.delete(key);
          }
        }
      }, 60 * 1000);
    }
  }

  async get(key: string): Promise<RateLimitStore | null> {
    return this.store.get(key) || null;
  }

  async set(key: string, value: RateLimitStore, _ttlMs: number): Promise<void> {
    this.store.set(key, value);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  // For testing purposes
  clear(): void {
    this.store.clear();
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
    }
  }
}

/**
 * Cloudflare KV-based rate limit storage
 * Cloudflare KVベースのレート制限ストレージ
 *
 * This storage is designed for distributed environments where
 * multiple worker instances need to share rate limit state.
 *
 * このストレージは複数のワーカーインスタンスが
 * レート制限状態を共有する必要がある分散環境向けです。
 *
 * Usage in Cloudflare Workers:
 * ```typescript
 * // In your worker, get the KV namespace from the environment
 * const kvStorage = new KVRateLimitStorage(env.RATE_LIMIT_KV);
 * setRateLimitStorage(kvStorage);
 * ```
 */
export class KVRateLimitStorage implements RateLimitStorage {
  private kv: KVNamespace;

  constructor(kv: KVNamespace) {
    this.kv = kv;
  }

  async get(key: string): Promise<RateLimitStore | null> {
    const value = await this.kv.get(key, 'json');
    return value as RateLimitStore | null;
  }

  async set(key: string, value: RateLimitStore, ttlMs: number): Promise<void> {
    // KV uses seconds for TTL, so convert from milliseconds
    // KVはTTLに秒を使用するため、ミリ秒から変換
    //
    // rate-limit windowの終端付近ではceil後の値がKV_MIN_EXPIRATION_TTL_SECONDS
    // (60秒)未満になり得る(残り0msならMath.ceil(0/1000)=0)。クランプしないと
    // 下のcatchでfail-open(レート制限を素通り)する側に落ちる
    // (issue #1062: preview Worker tailで `Invalid expiration_ttl` warningを実際に再現)。
    //
    // クランプでKVエントリの生存期間は本来の残りwindowより最大60秒延びるが、
    // window判定はTTLではなく`checkRateLimitInternal`の`resetTime`比較で行う
    // ため過剰ブロックにはならない（Math.maxはTTLに「下限」を課すだけで、
    // window判定そのものには影響しない）。
    const ttlSeconds = Math.max(KV_MIN_EXPIRATION_TTL_SECONDS, Math.ceil(ttlMs / 1000));
    await this.kv.put(key, JSON.stringify(value), {
      expirationTtl: ttlSeconds,
    });
  }

  async delete(key: string): Promise<void> {
    await this.kv.delete(key);
  }
}

/**
 * Cloudflare KV namespace type definition
 * Cloudflare KV名前空間の型定義
 *
 * This is a minimal type definition for Cloudflare KV.
 * In a real Cloudflare Workers project, you would use @cloudflare/workers-types.
 *
 * これはCloudflare KVの最小限の型定義です。
 * 実際のCloudflare Workersプロジェクトでは@cloudflare/workers-typesを使用します。
 */
interface KVNamespace {
  get(key: string, type: 'json'): Promise<unknown>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

// Default to memory storage, can be swapped at runtime
// デフォルトはメモリストレージ、実行時に切り替え可能
let currentStorage: RateLimitStorage = new MemoryRateLimitStorage();

/**
 * 現在選ばれているstorage種別（issue #728 の計測点）。
 *
 * `MemoryRateLimitStorage` は isolate ローカルなため、分散環境では別 isolate に
 * 当たるたびカウンタが 1 にリセットされる。Observability から「preview で実際に
 * KV が選ばれているか」を1行で判別できるようにするため、選択結果を記憶しておく。
 */
let currentStorageKind: RateLimitStorageKind = 'memory';

/**
 * KV ストレージへの初期化（一度だけ実行し、以後は結果を再利用する）。
 *
 * Cloudflare Workers（本番）では RATE_LIMIT_KV バインディングを解決して
 * 分散環境で共有される KV ストレージへ切り替える。バインディングが無い環境
 * （ローカル dev / 単体テスト）では解決に失敗して null が返るため、メモリ
 * 実装をそのまま使う。初期化は冪等で、初回 checkRateLimitInternal 呼び出し時
 * に一度だけ走る。
 */
let storageInitPromise: Promise<void> | null = null;

async function ensureKvRateLimitStorage(): Promise<void> {
  if (storageInitPromise) {
    return storageInitPromise;
  }
  storageInitPromise = (async () => {
    try {
      // getKvBinding自体はファイル先頭で静的importしているためここでの動的
      // importは不要(cloudflare-kv.tsは@opennextjs/cloudflareを関数内でのみ
      // 動的importしており、静的importしても余分な依存は引き込まない)。
      const kv = await getKvBinding();
      if (kv) {
        // KVNamespaceLike は get/put/delete の最小契約のみ持つため、
        // 実装上必要になる 'json' 型指定付き get を持つ形へ型を寄せる。
        currentStorage = new KVRateLimitStorage(kv as unknown as KVNamespace);
        currentStorageKind = 'kv';
      }
    } catch {
      // バインディング解決失敗時はメモリ実装のまま継続（fail-open 契約を維持）
    }

    // #728 計測点: どのstorageが選ばれたかを isolate ごとに1行だけ記録する。
    // `storage: memory` が継続して出る場合は RATE_LIMIT_KV が実経路で使えて
    // おらず、分散環境でカウンタが isolate ローカルになっている兆候になる。
    logger.info('[rate-limit] storage selected', { storage: currentStorageKind });
  })();
  return storageInitPromise;
}

/**
 * Set the rate limit storage backend
 * レート制限ストレージバックエンドを設定
 *
 * Call this at application startup to switch to a different storage backend.
 * アプリケーション起動時に呼び出して、別のストレージバックエンドに切り替える。
 *
 * Example for Cloudflare Workers:
 * ```typescript
 * import { setRateLimitStorage, KVRateLimitStorage } from '@/lib/rate-limit';
 *
 * export default {
 *   async fetch(request, env) {
 *     setRateLimitStorage(new KVRateLimitStorage(env.RATE_LIMIT_KV));
 *     // ... rest of your handler
 *   }
 * }
 * ```
 */
export function setRateLimitStorage(storage: RateLimitStorage): void {
  currentStorage = storage;
  // #728 計測点: テストや将来の明示的配線で差し替えられたstorageも、選択ログと
  // fail-openログの `storage` フィールドに正しく反映されるようにする。
  currentStorageKind = storage instanceof KVRateLimitStorage ? 'kv' : 'memory';
}

/**
 * Get the current rate limit storage
 * 現在のレート制限ストレージを取得
 */
export function getRateLimitStorage(): RateLimitStorage {
  return currentStorage;
}

/**
 * Internal rate limit check implementation
 * 内部レート制限チェック実装
 *
 * @param name - エンドポイント識別名（キーの一部として使用し、エンドポイントごとに独立したカウンタを保持する）
 *               Endpoint name used as part of the storage key to maintain independent counters per endpoint
 */
async function checkRateLimitInternal(
  name: string,
  limit: number,
  windowMs: number,
  identifier: string,
  strict = false,
  softFallbackIdentifier?: string,
): Promise<RateLimitResult> {
  let storageIdentifier = identifier;
  if (strict) {
    try {
      const namespace = await getStrictRateLimitNamespace() as StrictRateLimitNamespace | null;
      if (namespace) {
        // A single Durable Object per limiter/identifier serializes all requests
        // for that account or IP. Never fall back to KV after an enabled DO fails:
        // doing so would silently restore the non-atomic, fail-open behavior this
        // stricter path exists to prevent.
        if (identifier.endsWith(":unknown")) {
          return { success: false, limit, remaining: 0, reset: Date.now() + windowMs, unavailable: true };
        }
        const id = namespace.idFromName(`${name}:${identifier}`);
        const response = await namespace.get(id).fetch(new Request("https://rate-limit/check", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ limit, windowMs }),
        }));
        if (!response.ok) throw new Error(`Durable Object returned ${response.status}`);
        const result = await response.json() as RateLimitResult;
        if (typeof result.success !== "boolean" || typeof result.remaining !== "number" || typeof result.reset !== "number") {
          throw new Error("Durable Object returned an invalid rate-limit result");
        }
        return { ...result, limit };
      }
      // Preserve existing local/non-Cloudflare behavior while the optional
      // Durable Object binding is absent. Once present, only the trusted primary
      // identifier above reaches the strict backend.
      storageIdentifier = softFallbackIdentifier ?? identifier;
    } catch {
      // Strict routes fail closed if a configured backend cannot be reached.
      // Return a distinct state so handlers can respond 503 instead of treating
      // an infrastructure outage as either an allow or a known rate-limit hit.
      logger.warn("Strict rate limit backend unavailable", { name });
      return { success: false, limit, remaining: 0, reset: Date.now() + windowMs, unavailable: true };
    }
  }

  // 初回呼び出し時に KV バインディングを確認し、利用可能なら KV ストレージへ
  // 切り替える（分散環境でのレート制限共有。無ければメモリ実装のまま）。
  await ensureKvRateLimitStorage();

  const now = Date.now();
  // エンドポイント名をキーに含めることで、異なるエンドポイント間でカウンタが共有されないようにする
  // Include endpoint name in key so counters are not shared across different endpoints
  const key = `ratelimit:${name}:${storageIdentifier}`;

  // #728 計測点: storage操作の所要時間と、fail-open時にどの操作で落ちたかを
  // Observability から判別できるようにする。identifier（生IP / Twitch user id）は
  // storageキーにしか使わず、ログには含めない。同期パスで await するのは read
  // だけ（write は runStorageWriteInBackground へ委譲、#2039）。
  const opStartedAt = Date.now();

  try {
    const existing = await currentStorage.get(key);
    recordStorageDuration(name, 'read', Date.now() - opStartedAt);
    const resetTime = now + windowMs;

    if (!existing || now > existing.resetTime) {
      // write は応答をブロックしない（#2039。失敗は background write failed warn）
      await runStorageWriteInBackground(name, key, { count: 1, resetTime }, windowMs);
      return {
        success: true,
        limit,
        remaining: limit - 1,
        reset: resetTime,
      };
    }

    if (existing.count >= limit) {
      return {
        success: false,
        limit,
        remaining: 0,
        reset: existing.resetTime,
      };
    }

    existing.count++;
    // バックグラウンド実行される write へは、後続の呼び出しによる in-place 変異が
    // 混入しないよう値を複製して渡す（existing はこの関数内でしか参照されないが、
    // defer された task が共有参照を読む可能性を構造的に排除する）。
    await runStorageWriteInBackground(
      name,
      key,
      { count: existing.count, resetTime: existing.resetTime },
      existing.resetTime - now,
    );
    return {
      success: true,
      limit,
      remaining: limit - existing.count,
      reset: existing.resetTime,
    };
  } catch (error) {
    // On storage errors, fail open (allow the request)
    // ストレージエラー時はフェイルオープン（リクエストを許可）
    //
    // #728: KV は同一keyへの書き込みを最大1 write/秒に制限し、超過分は 429 になり得る。
    // このfail-open契約のままでは、その429がそのままレート制限の素通りに繋がるため、
    // 「どのstorageのどの操作で何ms落ちたか」をsanitizedに記録して実測できるようにする。
    // #2039: write は runStorageWriteInBackground 内で個別に処理されるため、
    // この catch に到達する storage エラーは read 経路のものだけになる（op=read）。
    logger.warn('[rate-limit] fail-open (storage error, request allowed)', {
      name,
      storage: currentStorageKind,
      op: 'read',
      durationMs: Date.now() - opStartedAt,
      error: formatStorageErrorForLog(error, key),
    });
    return {
      success: true,
      limit,
      remaining: limit - 1,
      reset: now + windowMs,
    };
  }
}

/**
 * Create a rate limiter with specified limits
 * 指定された制限でレートリミッターを作成
 *
 * @param name - エンドポイント識別名（ストレージキーのプレフィックスとして使用）
 *               Endpoint name used as prefix in storage key to isolate counters per endpoint
 * @param limit - ウィンドウ内の最大リクエスト数 / Max requests within window
 * @param windowMs - レート制限ウィンドウ（ミリ秒） / Rate limit window in milliseconds
 */
function createRatelimit(name: string, limit: number, windowMs: number, strict = false): RateLimiter {
  return {
    strict,
    limit: async (identifier: string, softFallbackIdentifier?: string): Promise<RateLimitResult> => {
      return checkRateLimitInternal(name, limit, windowMs, identifier, strict, softFallbackIdentifier);
    },
  };
}

/**
 * Predefined rate limiters for different endpoints
 * 各エンドポイント用の事前定義されたレートリミッター
 */
export const rateLimits = {
  // グローバルAPIレート制限（ミドルウェアで全APIリクエストに適用）
  // 個別エンドポイントのレート制限よりも緩い設定で、DDoS防御として機能する
  // Global API rate limit applied to all API requests in middleware.
  // More generous than individual endpoint limits, serves as DDoS protection.
  global: createRatelimit("global", 1000, 60 * 1000),
  upload: createRatelimit("upload", 10, 60 * 1000),
  cardsPost: createRatelimit("cardsPost", 20, 60 * 1000),
  cardsGet: createRatelimit("cardsGet", 100, 60 * 1000),
  cardsId: createRatelimit("cardsId", 100, 60 * 1000),
  // Issue #554: pack rename (PATCH /api/cards/collections). A write endpoint
  // that cascades across several tables, so keep it as tight as the other
  // settings-mutation endpoint (streamerSettings) rather than the generous
  // read limits above.
  cardsPatch: createRatelimit("cardsPatch", 10, 60 * 1000),
  streamerSettings: createRatelimit("streamerSettings", 10, 60 * 1000),
  // Issue #723: card trading. Writes are intentionally tighter than reads.
  tradeWrite: createRatelimit("tradeWrite", 10, 60 * 1000),
  tradeRead: createRatelimit("tradeRead", 100, 60 * 1000),
  // 公式交換所(視聴者側。tasks/plans/card-exchange-shop.md §5.2 / §5.3)。値はトレードと
  // 同じだが、バケット名を分けて枠を共有しない(交換所で使った分でトレードが止まらない
  // ように、その逆も同じ)。
  cardExchangeRead: createRatelimit("cardExchangeRead", 100, 60 * 1000),
  cardExchangeWrite: createRatelimit("cardExchangeWrite", 10, 60 * 1000),
  // 交換所のモザイク画像(GET /api/card-exchange/[streamerId]/mosaic/[cardId])。1画面に
  // 最大 100 ルール × (受け取りカード + カード個別ルールの入力カード) = 最大 200 枚の
  // カードが並ぶため、読み取り(100/分)と共有すると1回の表示で使い切ってしまう。
  // 成功応答は private, max-age=86400 でブラウザにキャッシュされることを前提に、
  // 初回表示と数回の再読み込みを許す 600/分 を専用バケットとして持つ。
  cardExchangeMosaicRead: createRatelimit("cardExchangeMosaicRead", 600, 60 * 1000),
  // 交換所のモザイク画像を配信者のブラウザから作成・確認するルート
  // (GET/PUT /api/streamer/card-exchange-mosaic/[cardId])。設定画面1回で対象になる
  // カードは、最大100ルール × (受け取りカード + カード個別ルールの入力カード)= 最大200枚。
  // 初回作成の GET+PUT(200×2) と保存時の確認 GET(200)を合わせて最大600回/分になるため、
  // 操作のやり直し分も含めて余裕をみた 800/分 を専用バケットにする。
  cardExchangeMosaicWrite: createRatelimit("cardExchangeMosaicWrite", 800, 60 * 1000),
  gacha: createRatelimit("gacha", 30, 60 * 1000),
  // Issue #783 fable review: /api/gacha/demo の broadcast&&streamerId 経路
  // （#783で認可チェックのみ追加済み）は、認証済みユーザーであればグローバル
  // 制限（1000回/分/IP）までデモイベント配信を叩けてしまう。
  // /api/gacha (rateLimits.gacha) と同じ水準の専用制限を課す。
  gachaDemoBroadcast: createRatelimit("gachaDemoBroadcast", 30, 60 * 1000),
  // Issue #735: /api/gacha/demo は意図的に無認証(OBSオーバーレイのデモ表示から
  // 直接呼ばれる)公開エンドポイントだが、従来レートリミットが一切無く、任意の
  // cardIdに対するカード情報取得（enumeration）に使えた。IPベースで課す
  // 全リクエスト共通の制限（gachaDemoBroadcastとは別枠。broadcast分岐は
  // 認証済みユーザー操作でIDベース、こちらは匿名IPベースのため識別子が異なる）。
  gachaDemoCard: createRatelimit("gachaDemoCard", 30, 60 * 1000),
  authLogin: createRatelimit("authLogin", 5, 60 * 1000, true),
  authCallback: createRatelimit("authCallback", 10, 60 * 1000),
  authLogout: createRatelimit("authLogout", 10, 60 * 1000),
  // Issue #836: 利用規約同意（一度きりの操作）。誤発火・連打対策に authLogout と同水準。
  tosAccept: createRatelimit("tosAccept", 10, 60 * 1000),
  authReauth: createRatelimit("authReauth", 3, 60 * 1000),
  // 別ブラウザ用の連携リンク。元の画面が許可待ちの間5秒ごと（12回/分）に状態を読むため余裕を持たせる
  authBotLink: createRatelimit("authBotLink", 30, 60 * 1000),
  // スコープ確認は読み取り専用の低リスク操作なので、authReauthより緩い制限を設定
  // check-scope is a read-only low-risk operation, so use a more generous limit than authReauth
  authCheckScope: createRatelimit("authCheckScope", 20, 60 * 1000),
  eventsub: createRatelimit("eventsub", 1000, 60 * 1000),
  twitchRewardsGet: createRatelimit("twitchRewardsGet", 50, 60 * 1000),
  twitchRewardsPost: createRatelimit("twitchRewardsPost", 20, 60 * 1000),
  eventsubSubscribePost: createRatelimit("eventsubSubscribePost", 10, 60 * 1000),
  eventsubSubscribeGet: createRatelimit("eventsubSubscribeGet", 50, 60 * 1000),
  gachaHistoryDelete: createRatelimit("gachaHistoryDelete", 30, 60 * 1000),
  // ガチャ履歴閲覧は読み取り専用のため比較的緩い制限
  // Gacha history viewing is read-only, so use a generous limit
  gachaHistoryGet: createRatelimit("gachaHistoryGet", 60, 60 * 1000),
  // ガチャ統計は集計処理があるため少し厳しめ
  // Gacha stats involves aggregation, so use a slightly stricter limit
  gachaStatsGet: createRatelimit("gachaStatsGet", 30, 60 * 1000),
  // Issue #742: 匿名ランキング取得。snapshot への数行 lookup のみで毎リクエスト
  // DB 到達しても軽いが、/api/gacha-stats と同水準（30req/60s）に揃える。
  streamerRankingGet: createRatelimit("streamerRankingGet", 30, 60 * 1000),
  // OBS overlay polling fallback. One browser source polling every few seconds
  // should fit comfortably while still limiting accidental tight loops.
  overlayEventsGet: createRatelimit("overlayEventsGet", 120, 60 * 1000),
  // Issue #934: docich 同志カードコーナーの公開ランキング取得。コーナー開始時に
  // 1回・ページ送りで最大4回（設計 docs/features/doushi-card-corner.md §7-1）が
  // 通常運用の上限。監視再取得とオーバーレイの手動確認を含めて 60/分で十分な余裕。
  overlayCardRankingGet: createRatelimit("overlayCardRankingGet", 60, 60 * 1000),
  debugSession: createRatelimit("debugSession", 10, 60 * 1000),
  // 投票キャンペーンは1ユーザー1回だが、DoS対策として制限（分あたり5回）
  voteCampaign: createRatelimit("voteCampaign", 5, 60 * 1000),
  // お知らせ既読はupsertで冪等だが、DoS対策として制限（分あたり20回）
  announcementRead: createRatelimit("announcementRead", 20, 60 * 1000),
  // マイコレクションの配信者非表示/再表示は INSERT/DELETE で冪等だが、連打による
  // DB書き込みを抑えるため制限（分あたり30回。複数配信者をまとめて整理する操作を許容）
  collectionHiddenStreamers: createRatelimit("collectionHiddenStreamers", 30, 60 * 1000),
  // 支援コードアクティベーション（1時間5回、Issue仕様に基づく総当り攻撃対策）
  activateCode: createRatelimit("activateCode", 5, 3600 * 1000, true),
  // プランダウングレード（1時間10回、activateとは独立したレート制限）
  deactivatePlan: createRatelimit("deactivatePlan", 10, 3600 * 1000),
  // 問い合わせ一覧取得（読み取り専用のため比較的緩い制限）
  supportInquiriesGet: createRatelimit("supportInquiriesGet", 60, 60 * 1000),
  // 問い合わせ投稿（スパム防止のため厳しめ: 1時間5件）
  supportInquiriesPost: createRatelimit("supportInquiriesPost", 5, 3600 * 1000),
  // 問い合わせ返信（スパム防止: 分あたり10回）
  supportInquiryReply: createRatelimit("supportInquiryReply", 10, 60 * 1000),
  // 運営の返信を既読にする（詳細画面を開くたびに最大1回）
  supportInquiryRead: createRatelimit("supportInquiryRead", 30, 60 * 1000),
  // Twitch サブスク確認（分あたり5回、Twitch API負荷軽減）
  twitchCheckSubscription: createRatelimit("twitchCheckSubscription", 5, 60 * 1000),
  // Twitch サブスク手動無効化（分あたり5回）
  twitchDisableSubscription: createRatelimit("twitchDisableSubscription", 5, 60 * 1000),
  // Issue #787: メンテナンス中に退避されたEventSub通知のリプレイ。共有シークレット
  // 認証の運用エンドポイントであり、通常利用者は叩かないため他のadmin系操作と
  // 同水準（分あたり10回）に絞る。
  eventsubReplay: createRatelimit("eventsubReplay", 10, 60 * 1000),
  // Issue #788: アカウント設定のChannel Points状態確認・再判定・有効化。
  // 再判定/有効化はTwitch APIへの実疎通(probeChannelPointsCapability)を伴うため、
  // 過剰な呼び出しを防ぐ専用の低めの制限をPOST/PUT共通で使う。
  accountChannelPointsProbe: createRatelimit("accountChannelPointsProbe", 10, 60 * 1000),
  // Issue #693/#803: PlanetScale health/diagnosticsエンドポイント。
  // 共有シークレット認証の運用エンドポイントだが、eventsubReplay（書き込みを伴う
  // リプレイ実行）より低リスクな読み取り専用のため、監視ツールからの定期ポーリング
  // （数分おき等）にも耐えられるようやや緩めの水準（分あたり20回）にする。
  dbHealth: createRatelimit("dbHealth", 20, 60 * 1000),
  // Issue #540: EventSub サブスクリプション健全性監視エンドポイント。
  // dbHealth と同じ「共有シークレット認証・読み取り専用」の運用エンドポイントで、
  // 5分毎のCron Workerからの定期ポーリングに耐えられるよう同水準（分あたり20回）にする。
  eventsubHealth: createRatelimit("eventsubHealth", 20, 60 * 1000),
  // Issue #1665: 専用Queue Workerから呼ばれるbounded chat配送の内部境界
  // (deliver / dispatch-due)。共有シークレット認証の運用エンドポイントだが、
  // getRateLimitIdentifierはIPベースであり、Service Binding経由の呼び出しは
  // 送信元IPを区別できず全ストリーマー分のトラフィックが1つのバケツに
  // 集約される。N連の複数バッチが同時に複数ストリーマーで発生する
  // バースト（本Issueが対処しようとしている状況そのもの）でも正当な
  // deliver呼び出しが誤って429にならないよう、他のadmin系運用エンドポイント
  // （分あたり10〜20回、低頻度ポーリング用）よりずっと高い水準にする。
  // 異常なloop等の暴走を止めるための上限であり、通常運用のスループットを
  // 制限する意図ではない。
  chatOutboxDelivery: createRatelimit("chatOutboxDelivery", 600, 60 * 1000),
} as const;

/**
 * Check rate limit for a given identifier
 * 指定された識別子のレート制限をチェック
 */
export async function checkRateLimit(
  ratelimit: RateLimiter,
  identifier: string,
  limit?: number,
  windowMs?: number,
  softFallbackIdentifier?: string,
): Promise<{ success: boolean; limit?: number; remaining?: number; reset?: number; unavailable?: boolean }> {
  try {
    const result = await ratelimit.limit(identifier, softFallbackIdentifier);
    return {
      success: result.success,
      limit: result.limit,
      remaining: result.remaining,
      reset: result.reset,
      unavailable: result.unavailable,
    };
  } catch (error) {
    logger.error("Rate limit check failed:", error);

    // Preserve fail-closed behavior even if an unexpected exception escapes a
    // strict limiter's own backend boundary. The legacy fallback below remains
    // intentionally fail-open for ordinary endpoint limits.
    if (ratelimit.strict) {
      return {
        success: false,
        unavailable: true,
        limit: limit || 0,
        remaining: 0,
        reset: Date.now() + (windowMs || 60000),
      };
    }

    if (limit && windowMs) {
      // フォールバック時はidentifierをそのままname代わりに使用（エラー時の安全策）
      // Use identifier as name fallback during error recovery
      return checkRateLimitInternal("fallback", limit, windowMs, identifier, false, softFallbackIdentifier);
    }

    return {
      success: false,
      limit: limit || 0,
      remaining: 0,
      reset: Date.now() + (windowMs || 60000),
    };
  }
}

/**
 * Get client IP address from request headers
 * リクエストヘッダーからクライアントIPアドレスを取得
 */
export function getClientIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    return forwarded.split(",")[0].trim();
  }

  const realIp = request.headers.get("x-real-ip");
  if (realIp) {
    return realIp;
  }

  return "unknown";
}

/**
 * Get rate limit identifier from request or user ID
 * リクエストまたはユーザーIDからレート制限識別子を取得
 */
export async function getRateLimitIdentifier(
  request: Request,
  twitchUserId?: string
): Promise<string> {
  if (twitchUserId) {
    return `user:${twitchUserId}`;
  }

  const ip = getClientIp(request);
  return `ip:${ip}`;
}

/**
 * Cloudflare's edge supplies this single-address header to the Worker. Do not
 * use X-Forwarded-For/X-Real-IP for strict login limits: clients can supply
 * those headers and rotate the apparent address to evade a per-IP counter.
 */
export function getTrustedClientIp(request: Request): string | null {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  if (!ip || ip.includes(",") || /[\r\n\s]/.test(ip)) return null;
  return ip;
}

/**
 * Convert a rate-limit reset time (epoch ms) into a client-facing retry-after value in seconds.
 * レート制限のリセット時刻（epochミリ秒）を、クライアント向けの「待機すべき秒数」へ変換する。
 *
 * RateLimitResult.reset は `Date.now() + windowMs` の epoch ミリ秒であるため、
 * 秒単位に変換するには現在時刻（ミリ秒）との差を取ってから 1000 で割る必要がある。
 * 過去に `Math.floor(Date.now() / 1000)` を直接引く誤った実装があり、
 * 約 1.7e12 秒（≒5万年）という無意味な値を返していた（issue #786）。
 *
 * @param reset - リセット予定時刻（epoch ミリ秒）。省略時のみ fallbackMs 後の時刻とみなす
 *               （`??` のため明示的な 0 はフォールバックせず 0 秒＝即時再試行許可を意味する）
 * @param fallbackMs - reset 未指定時のフォールバック待機時間（ミリ秒）
 * @returns 待機すべき秒数（0 以上にクランプした整数）
 */
export function retryAfterSeconds(reset?: number, fallbackMs = 60000): number {
  const resetTime = reset ?? Date.now() + fallbackMs;
  // 429 返却時点で reset が過去になっているケース（KV に残った古いカウンタ等）でも負値を返さないようクランプする
  return Math.max(0, Math.ceil((resetTime - Date.now()) / 1000));
}
