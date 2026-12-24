import { type NextRequest, NextResponse } from 'next/server'

import { API_ROUTES, COOKIE_NAMES, ERROR_MESSAGES, STATE_COOKIE_OPTIONS } from '@/lib/constants'
import { randomBytesHex } from '@/lib/crypto-utils'
import { handleApiError } from '@/lib/error-handler'
import { checkRateLimit, getClientIp, rateLimits } from '@/lib/rate-limit'
import { getTwitchAuthUrl } from '@/lib/twitch/auth'
import { findBotLinkStreamer } from '@/lib/twitch/bot-link'
import { ADDITIONAL_SCOPES } from '@/lib/twitch/scopes'
import { getBaseUrl, isTrustedOrigin } from '@/lib/url-utils'

/**
 * 別ブラウザ側で Twitch の許可を始める。
 *
 * このブラウザは TwiCa に未ログインの想定なので、セッションに紐づく validateCSRFToken は
 * 使えない。代わりに Origin ヘッダー必須で自サイトの画面からの操作だけを受け付ける。
 */
export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get('origin')
    if (!origin || !isTrustedOrigin(origin)) {
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 })
    }
    const limited = await checkRateLimit(rateLimits.authBotLink, `ip:${getClientIp(request)}`)
    if (!limited.success) {
      return NextResponse.json({ error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED }, { status: 429 })
    }

    const body = (await request.json().catch(() => null)) as { token?: unknown } | null
    const token = typeof body?.token === 'string' ? body.token : ''
    if (!(await findBotLinkStreamer(token))) {
      return NextResponse.json({ error: 'expired' }, { status: 410 })
    }

    const state = randomBytesHex(32)
    const loginUrl = getTwitchAuthUrl(
      `${getBaseUrl(request)}${API_ROUTES.AUTH_TWITCH_CALLBACK}`,
      state,
      [ADDITIONAL_SCOPES.CHAT_WRITE],
    )
    const response = NextResponse.json({ loginUrl, state })
    // state とリンクを結び付け、コールバックで「このブラウザが始めた許可」だけを受け付ける
    response.cookies.set(COOKIE_NAMES.BOT_LINK_STATE, `${state}.${token}`, STATE_COOKIE_OPTIONS)
    return response
  } catch (error) {
    return handleApiError(error, 'Bot Link Start API: POST')
  }
}
