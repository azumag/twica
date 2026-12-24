/**
 * チャット送信アカウントを「別のブラウザ」から連携する処理。
 *
 * 流れ:
 *   1. 配信者が元のブラウザでリンクを発行する（issueBotLink）
 *   2. 別ブラウザでリンクを開き、送信用アカウントで Twitch の許可をする。結果は
 *      bot_link_requests へ仮置きする（handleBotLinkCallback）
 *   3. 配信者が元のブラウザでアカウント名を確認して確定する（confirmBotLink）
 *
 * 別ブラウザ側には配信者のセッションが無いため、リンクのトークンが唯一の根拠になる。
 * リンクが漏れて他人が許可しても、3 の確定を経ない限り送信アカウントは変わらない。
 */
import { and, eq, gt, isNull, lt } from 'drizzle-orm'
import { NextResponse } from 'next/server'

import { COOKIE_NAMES } from '@/lib/constants'
import { randomBytesHex, sha256 } from '@/lib/crypto-utils'
import { getDb } from '@/lib/db/client'
import { withDbRetry } from '@/lib/db/retry'
import { botLinkRequests, streamers } from '@/lib/db/schema'
import { logger } from '@/lib/logger.server'
import { exchangeCodeForTokens, getTwitchUser } from '@/lib/twitch/auth'
import { persistLinkedAccountPg } from '@/lib/twitch/linked-account-auth'
import { ADDITIONAL_SCOPES } from '@/lib/twitch/scopes'

/** リンクの有効期間。許可後は、確認のために同じ長さだけ取り直す。 */
const BOT_LINK_TTL_MS = 10 * 60 * 1000
const TOKEN_PATTERN = /^[0-9a-f]{64}$/

export type BotLinkStatus =
  | { status: 'none' }
  | { status: 'waiting' }
  | { status: 'ready'; account: { id: string; name: string } }

const expiryFromNow = () => new Date(Date.now() + BOT_LINK_TTL_MS).toISOString()
const nowIso = () => new Date().toISOString()

/** 新しいリンク用トークンを発行する。配信者でなければ null。以前のリンクは無効になる。 */
export async function issueBotLink(streamerTwitchUserId: string): Promise<string | null> {
  const token = randomBytesHex(32)
  const fields = {
    token_hash: await sha256(token),
    expires_at: expiryFromNow(),
    // 未確定のまま残った以前のアカウント情報（トークン含む）も必ず消す
    twitch_user_id: null,
    twitch_username: null,
    twitch_display_name: null,
    twitch_access_token: null,
    twitch_refresh_token: null,
    twitch_token_expires_at: null,
    scopes: null,
  }
  return withDbRetry(
    async () => {
      const { db } = await getDb()
      const [streamer] = await db
        .select({ id: streamers.id })
        .from(streamers)
        .where(eq(streamers.twitch_user_id, streamerTwitchUserId))
        .limit(1)
      if (!streamer) return null
      await db
        .insert(botLinkRequests)
        .values({ streamer_id: streamer.id, ...fields })
        .onConflictDoUpdate({ target: botLinkRequests.streamer_id, set: fields })
      // 確定も取消もされず期限が切れた依頼は、Twitch のトークンごと消す。発行は低頻度なので
      // 専用の定期処理は設けず、ここで全配信者分をまとめて掃除する。
      await db.delete(botLinkRequests).where(lt(botLinkRequests.expires_at, nowIso()))
      return token
    },
    'botLink(issue)',
    // 同じトークンを書き直すだけなので冪等
    { idempotent: true },
  )
}

/** 未使用・期限内のリンクなら、発行した配信者を返す。 */
export async function findBotLinkStreamer(
  token: string,
): Promise<{ streamerId: string; twitchUserId: string; name: string } | null> {
  if (!TOKEN_PATTERN.test(token)) return null
  const tokenHash = await sha256(token)
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb()
      return db
        .select({
          streamerId: streamers.id,
          twitchUserId: streamers.twitch_user_id,
          name: streamers.twitch_display_name,
        })
        .from(botLinkRequests)
        .innerJoin(streamers, eq(streamers.id, botLinkRequests.streamer_id))
        .where(
          and(
            eq(botLinkRequests.token_hash, tokenHash),
            isNull(botLinkRequests.twitch_user_id),
            gt(botLinkRequests.expires_at, nowIso()),
          ),
        )
        .limit(1)
    },
    'botLink(find)',
    { idempotent: true },
  )
  return rows[0] ?? null
}

/** 元のブラウザに見せる状態。Twitch のトークンは select しない。 */
export async function getBotLinkStatus(streamerTwitchUserId: string): Promise<BotLinkStatus> {
  const rows = await withDbRetry(
    async () => {
      const { db } = await getDb()
      return db
        .select({
          id: botLinkRequests.twitch_user_id,
          username: botLinkRequests.twitch_username,
          displayName: botLinkRequests.twitch_display_name,
        })
        .from(botLinkRequests)
        .innerJoin(streamers, eq(streamers.id, botLinkRequests.streamer_id))
        .where(
          and(
            eq(streamers.twitch_user_id, streamerTwitchUserId),
            gt(botLinkRequests.expires_at, nowIso()),
          ),
        )
        .limit(1)
    },
    'botLink(status)',
    { idempotent: true },
  )
  const row = rows[0]
  if (!row) return { status: 'none' }
  if (!row.id) return { status: 'waiting' }
  return { status: 'ready', account: { id: row.id, name: accountName(row) } }
}

// 表示名は自由度が高く、似せた名前で誤認させられるため、一意なログイン名も併記する。
function accountName(row: { username: string | null; displayName: string | null }): string {
  const username = row.username ?? ''
  if (!row.displayName || row.displayName.toLowerCase() === username.toLowerCase()) {
    return row.displayName || username
  }
  return `${row.displayName} (${username})`
}

/**
 * 仮置きされたアカウントを送信アカウントとして確定する。
 * 画面で確認したアカウント ID と一致する場合だけ確定し、確認後の差し替えを防ぐ。
 */
export async function confirmBotLink(
  streamerTwitchUserId: string,
  confirmedTwitchUserId: string,
): Promise<'ok' | 'not_found' | 'database_error'> {
  const { db } = await getDb()
  const [streamer] = await db
    .select({ id: streamers.id })
    .from(streamers)
    .where(eq(streamers.twitch_user_id, streamerTwitchUserId))
    .limit(1)
  if (!streamer) return 'not_found'

  // DELETE ... RETURNING で1回だけ取り出す（二重クリックでも確定は1回）。再実行すると
  // 取り出し済みの行を失うため、withDbRetry の再試行対象にはしない。
  const [row] = await db
    .delete(botLinkRequests)
    .where(
      and(
        eq(botLinkRequests.streamer_id, streamer.id),
        eq(botLinkRequests.twitch_user_id, confirmedTwitchUserId),
        gt(botLinkRequests.expires_at, nowIso()),
      ),
    )
    .returning()
  if (
    !row?.twitch_user_id ||
    !row.twitch_access_token ||
    !row.twitch_refresh_token ||
    !row.twitch_token_expires_at
  ) {
    return 'not_found'
  }

  const error = await persistLinkedAccountPg({
    streamerTwitchUserId,
    botUser: {
      id: row.twitch_user_id,
      login: row.twitch_username ?? '',
      display_name: row.twitch_display_name ?? '',
    },
    tokens: {
      access_token: row.twitch_access_token,
      refresh_token: row.twitch_refresh_token,
      scope: row.scopes ?? [],
    },
    expiresAt: new Date(row.twitch_token_expires_at),
  })
  return error ?? 'ok'
}

/** 依頼を取り消す（リンクも仮置きのアカウントも破棄する）。 */
export async function cancelBotLink(streamerTwitchUserId: string): Promise<void> {
  await withDbRetry(
    async () => {
      const { db } = await getDb()
      const [streamer] = await db
        .select({ id: streamers.id })
        .from(streamers)
        .where(eq(streamers.twitch_user_id, streamerTwitchUserId))
        .limit(1)
      if (!streamer) return
      await db.delete(botLinkRequests).where(eq(botLinkRequests.streamer_id, streamer.id))
    },
    'botLink(cancel)',
    { idempotent: true },
  )
}

/**
 * 別ブラウザ側の OAuth コールバック。
 * ログイン処理とは独立しており、このブラウザの TwiCa セッションは読みも書きもしない。
 */
export async function handleBotLinkCallback(params: {
  baseUrl: string
  token: string
  code: string | null
  redirectUri: string
}): Promise<NextResponse> {
  const { baseUrl, token, code, redirectUri } = params
  const finish = (result: string) => {
    // 失敗時はリンクが未使用のまま残るので、同じ画面からやり直せるようトークンを付け直す
    const query = new URLSearchParams(
      result === 'done' || result === 'expired' ? { result } : { result, token },
    )
    const response = NextResponse.redirect(`${baseUrl}/bot-link?${query}`)
    response.cookies.delete(COOKIE_NAMES.BOT_LINK_STATE)
    return response
  }

  // 許可画面でのキャンセル
  if (!code) return finish('cancelled')

  try {
    const streamer = await findBotLinkStreamer(token)
    if (!streamer) return finish('expired')

    const tokens = await exchangeCodeForTokens(code, redirectUri)
    if (!tokens.scope?.includes(ADDITIONAL_SCOPES.CHAT_WRITE)) return finish('failed')

    const botUser = await getTwitchUser(tokens.access_token)
    if (botUser.id === streamer.twitchUserId) return finish('same_account')

    const { db } = await getDb()
    // 未使用・期限内の条件を UPDATE 側でも確かめ、同時に許可されても先勝ちの1回にする
    const updated = await db
      .update(botLinkRequests)
      .set({
        twitch_user_id: botUser.id,
        twitch_username: botUser.login,
        twitch_display_name: botUser.display_name,
        twitch_access_token: tokens.access_token,
        twitch_refresh_token: tokens.refresh_token,
        twitch_token_expires_at: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
        scopes: tokens.scope,
        expires_at: expiryFromNow(),
      })
      .where(
        and(
          eq(botLinkRequests.token_hash, await sha256(token)),
          isNull(botLinkRequests.twitch_user_id),
          gt(botLinkRequests.expires_at, nowIso()),
        ),
      )
      .returning({ streamer_id: botLinkRequests.streamer_id })
    return finish(updated.length > 0 ? 'done' : 'expired')
  } catch (error) {
    // code・トークンはログに出さない
    logger.error('Bot link callback failed', { error })
    return finish('failed')
  }
}
