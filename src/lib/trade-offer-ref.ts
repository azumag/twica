/**
 * オファーの相手を指す、暗号化した一時参照（20261224000000 / tasks/plans/trade-direct-offers.md §4）。
 *
 * 匿名の相手を画面と API の間で受け渡すために使う。`users.id` をそのまま渡すと、同じ人を
 * 別の画面・別のカードの間で突き合わせられ、匿名が破れるため、AES-GCM で暗号化する。
 *
 * - 閲覧者と欲しいカードを追加認証データ（AAD）に入れるので、他人の参照や別のカードの
 *   参照を使い回すと復号に失敗する。
 * - IV は毎回乱数なので、同じ相手でも参照の文字列は表示のたびに変わる。
 * - 1時間で失効する。URL に残った参照を後から使えないようにするため。
 */
const REF_TTL_MS = 60 * 60 * 1000;
const IV_BYTES = 12;
const UUID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** 開発環境で鍵が未設定のときだけ使う、プロセス内だけの鍵。 */
let developmentSecret: string | null = null;

function refSecret(): string {
  const secret = process.env.SESSION_COOKIE_SECRET;
  if (secret) return secret;
  // 本番では fail-closed（session-cookie.ts の signSession と同じ方針）。
  if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_COOKIE_SECRET is required in production");
  }
  developmentSecret ??= crypto.randomUUID();
  return developmentSecret;
}

async function refKey(): Promise<CryptoKey> {
  // セッション署名と同じ秘密から、用途の文字列を混ぜた別の鍵を導く（鍵の使い回しを避ける）。
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`twica-trade-offer-ref:v1:${refSecret()}`),
  );
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

function additionalData(viewerTwitchUserId: string, wantedCardId: string) {
  return new TextEncoder().encode(`${viewerTwitchUserId}|${wantedCardId}`);
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function sealHolderRef(input: {
  holderUserId: string;
  viewerTwitchUserId: string;
  wantedCardId: string;
  now?: number;
}): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const expiresAt = (input.now ?? Date.now()) + REF_TTL_MS;
  const sealed = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: additionalData(input.viewerTwitchUserId, input.wantedCardId),
    },
    await refKey(),
    new TextEncoder().encode(`${input.holderUserId}|${expiresAt}`),
  );
  const token = new Uint8Array(IV_BYTES + sealed.byteLength);
  token.set(iv);
  token.set(new Uint8Array(sealed), IV_BYTES);
  return toBase64Url(token);
}

/** 参照から相手の users.id を取り出す。改ざん・他人の参照・失効はすべて null。 */
export async function openHolderRef(input: {
  ref: unknown;
  viewerTwitchUserId: string;
  wantedCardId: string;
  now?: number;
}): Promise<string | null> {
  // 正規の参照は約120文字。長い入力を復号に回さない。
  if (typeof input.ref !== "string" || !/^[A-Za-z0-9_-]{40,200}$/.test(input.ref)) return null;
  const key = await refKey();
  try {
    const bytes = Uint8Array.from(
      atob(input.ref.replace(/-/g, "+").replace(/_/g, "/")),
      (char) => char.charCodeAt(0),
    );
    const opened = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: bytes.slice(0, IV_BYTES),
        additionalData: additionalData(input.viewerTwitchUserId, input.wantedCardId),
      },
      key,
      bytes.slice(IV_BYTES),
    );
    const [holderUserId, expiresAt] = new TextDecoder().decode(opened).split("|");
    if (!UUID_PATTERN.test(holderUserId ?? "")) return null;
    if (!(Number(expiresAt) > (input.now ?? Date.now()))) return null;
    return holderUserId!;
  } catch {
    // 認証タグの不一致・base64 の不正。理由は区別せず「使えない参照」とする。
    return null;
  }
}
