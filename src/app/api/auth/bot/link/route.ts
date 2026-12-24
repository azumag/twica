import { type NextRequest, NextResponse } from 'next/server'

import { ERROR_MESSAGES } from '@/lib/constants'
import { validateCSRFToken } from '@/lib/csrf'
import { handleApiError } from '@/lib/error-handler'
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from '@/lib/rate-limit'
import { canUseStreamerFeatures, getSession } from '@/lib/session'
import { cancelBotLink, confirmBotLink, getBotLinkStatus, issueBotLink } from '@/lib/twitch/bot-link'
import { getBaseUrl } from '@/lib/url-utils'

/**
 * 別ブラウザ用の連携リンク（配信者の元のブラウザから使う API）。
 * POST=発行 / GET=状態 / PUT=確定 / DELETE=取消。いずれも配信者セッションが必要。
 */
async function authorize(
  request: NextRequest,
  limit: (typeof rateLimits)[keyof typeof rateLimits],
): Promise<{ twitchUserId: string } | NextResponse> {
  if (request.method !== 'GET' && !(await validateCSRFToken(request)).valid) {
    return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 })
  }
  const session = await getSession()
  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId)
  if (!(await checkRateLimit(limit, identifier)).success) {
    return NextResponse.json({ error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED }, { status: 429 })
  }
  if (!session || !canUseStreamerFeatures(session)) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 })
  }
  return { twitchUserId: session.twitchUserId }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await authorize(request, rateLimits.authReauth)
    if (auth instanceof NextResponse) return auth
    const token = await issueBotLink(auth.twitchUserId)
    if (!token) return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 })
    return NextResponse.json({ url: `${getBaseUrl(request)}/bot-link?token=${token}` })
  } catch (error) {
    return handleApiError(error, 'Bot Link API: POST')
  }
}

export async function GET(request: NextRequest) {
  try {
    const auth = await authorize(request, rateLimits.authBotLink)
    if (auth instanceof NextResponse) return auth
    return NextResponse.json(await getBotLinkStatus(auth.twitchUserId))
  } catch (error) {
    return handleApiError(error, 'Bot Link API: GET')
  }
}

export async function PUT(request: NextRequest) {
  try {
    const auth = await authorize(request, rateLimits.authBotLink)
    if (auth instanceof NextResponse) return auth
    const body = (await request.json().catch(() => null)) as { accountId?: unknown } | null
    if (typeof body?.accountId !== 'string') {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 })
    }
    const result = await confirmBotLink(auth.twitchUserId, body.accountId)
    if (result === 'ok') return NextResponse.json({ success: true })
    return NextResponse.json({ error: result }, { status: result === 'not_found' ? 409 : 500 })
  } catch (error) {
    return handleApiError(error, 'Bot Link API: PUT')
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const auth = await authorize(request, rateLimits.authBotLink)
    if (auth instanceof NextResponse) return auth
    await cancelBotLink(auth.twitchUserId)
    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'Bot Link API: DELETE')
  }
}
