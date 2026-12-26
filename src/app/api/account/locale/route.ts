import { type NextRequest, NextResponse } from 'next/server'
import { and, eq, isNull } from 'drizzle-orm'
import { getSession } from '@/lib/session'
import { validateCSRFToken } from '@/lib/csrf'
import { validateContentType } from '@/lib/request-validation'
import { checkRateLimit, rateLimits, getRateLimitIdentifier } from '@/lib/rate-limit'
import { ERROR_MESSAGES } from '@/lib/constants'
import { getDb } from '@/lib/db/client'
import { withDbRetry } from '@/lib/db/retry'
import { isPgMissingNamedColumnError } from '@/lib/db/errors'
import { logger } from '@/lib/logger.server'
import { streamerChatLocale as streamerChatLocaleTable } from '@/lib/db/schema'
import {
  CHAT_ANNOUNCEMENT_LOCALES,
  normalizeChatAnnouncementLocale,
} from '@/lib/chat-announcement-i18n'

/**
 * PUT /api/account/locale
 *
 * ダッシュボードの言語切り替え（NEXT_LOCALE Cookie）に加えて、配信者ごとの
 * チャット通知ロケールを streamers.locale へ永続化する。EventSub webhook や
 * Queue Worker は Cookie を読めないため、チャット通知の生成文言を英語設定へ
 * 追従させるにはサーバー側の永続化が必要になる。
 *
 * body の onlyIfUnset: true は、ダッシュボード表示時の自動保存用。未保存（NULL）の行だけを
 * 更新し、本人が選んだ言語を別ブラウザーの表示言語で上書きしない。判定を UPDATE の
 * 条件に置くのは、同時に言語ボタンが押されても明示的な選択を必ず残すため。
 *
 * 対象は常に session 本人の twitch_user_id に限定する（body のユーザーIDは
 * 受け付けない）。配信者行が無い視聴者や、migration 未適用のデプロイ窓でも
 * 言語切り替え自体を妨げないよう、永続化できなかった場合も 200 を返す
 * （Cookie の切り替えはクライアント側で継続する）。
 */
export async function PUT(request: NextRequest) {
  const contentTypeValidation = validateContentType(request, 'application/json')
  if (contentTypeValidation) return contentTypeValidation

  const csrfValidation = await validateCSRFToken(request)
  if (!csrfValidation.valid) {
    return NextResponse.json({ error: ERROR_MESSAGES.FORBIDDEN }, { status: 403 })
  }

  const session = await getSession()
  const identifier = await getRateLimitIdentifier(request, session?.twitchUserId)
  const limit = await checkRateLimit(rateLimits.streamerSettings, identifier)
  if (!limit.success) {
    return NextResponse.json(
      { error: ERROR_MESSAGES.RATE_LIMIT_EXCEEDED },
      {
        status: 429,
        headers: {
          'X-RateLimit-Limit': String(limit.limit),
          'X-RateLimit-Remaining': String(limit.remaining),
          'X-RateLimit-Reset': String(limit.reset),
        },
      },
    )
  }

  if (!session) {
    return NextResponse.json({ error: ERROR_MESSAGES.UNAUTHORIZED }, { status: 401 })
  }

  const body: unknown = await request.json().catch(() => null)
  const rawLocale = body && typeof body === 'object'
    ? (body as { locale?: unknown }).locale
    : undefined
  if (
    typeof rawLocale !== 'string'
    || !(CHAT_ANNOUNCEMENT_LOCALES as readonly string[]).includes(rawLocale)
  ) {
    return NextResponse.json({ error: ERROR_MESSAGES.INVALID_REQUEST }, { status: 400 })
  }
  const locale = normalizeChatAnnouncementLocale(rawLocale)
  const onlyIfUnset = (body as { onlyIfUnset?: unknown }).onlyIfUnset === true

  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb()
        await db
          .update(streamerChatLocaleTable)
          .set({ locale })
          .where(and(
            eq(streamerChatLocaleTable.twitch_user_id, session.twitchUserId),
            onlyIfUnset ? isNull(streamerChatLocaleTable.locale) : undefined,
          ))
      },
      'account locale update',
      { idempotent: true },
    )
    return NextResponse.json({ success: true, locale })
  } catch (error) {
    // デプロイ窓（locale 列未作成）は言語切り替えを失敗させない。
    // 接続障害などそれ以外のエラーは既存 API と同じく 500 で返す。
    if (isPgMissingNamedColumnError(error, ['locale'])) {
      return NextResponse.json({ success: true, locale })
    }
    logger.error('Account locale API: Failed to persist locale', error)
    return NextResponse.json({ error: ERROR_MESSAGES.INTERNAL_ERROR }, { status: 500 })
  }
}
