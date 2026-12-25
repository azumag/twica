import { type NextRequest, NextResponse } from 'next/server'
import { validateCSRFToken } from '@/lib/csrf'
import { ERROR_MESSAGES } from '@/lib/constants'
import { handleApiError } from '@/lib/error-handler'
import { markInquiryRepliesRead } from '@/lib/inquiry-replies'
import { checkRateLimit, getRateLimitIdentifier, rateLimits } from '@/lib/rate-limit'
import { getSession } from '@/lib/session'
import type { ApiRateLimitResponse } from '@/types/api'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// 1件の問い合わせで一度に既読にする上限。SQL のパラメータ数を抑える。
const MAX_MESSAGE_IDS = 200

/**
 * POST /api/support-inquiries/[id]/read
 * 画面に表示した運営の返信を既読にする。
 *
 * 本人の問い合わせかどうかは UPDATE の条件で確認する。他人の id を指定しても
 * 0件更新になるだけで、存在の有無は応答から分からない。
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params

    const csrfValidation = await validateCSRFToken(request)
    if (!csrfValidation.valid) {
      return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 })
    }

    const session = await getSession()
    if (!session) {
      return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 })
    }

    const identifier = await getRateLimitIdentifier(request, session.twitchUserId)
    const rateLimit = await checkRateLimit(rateLimits.supportInquiryRead, identifier)
    if (!rateLimit.success) {
      return NextResponse.json(
        { error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED } as ApiRateLimitResponse,
        { status: 429, headers: { 'Retry-After': String(Math.ceil(((rateLimit.reset ?? Date.now() + 60000) - Date.now()) / 1000)) } },
      )
    }

    const body = await request.json().catch(() => null)
    const messageIds: unknown = body?.messageIds
    if (
      !UUID_REGEX.test(id)
      || !Array.isArray(messageIds)
      || messageIds.length === 0
      || messageIds.length > MAX_MESSAGE_IDS
      || !messageIds.every((value) => typeof value === 'string' && UUID_REGEX.test(value))
    ) {
      return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 })
    }

    await markInquiryRepliesRead(id, session.twitchUserId, messageIds as string[])
    return NextResponse.json({ success: true })
  } catch (error) {
    return handleApiError(error, 'POST /api/support-inquiries/[id]/read')
  }
}
