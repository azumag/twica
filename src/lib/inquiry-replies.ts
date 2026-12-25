import 'server-only'

import { and, eq, inArray } from 'drizzle-orm'
import { cache } from 'react'
import { getUnreadAnnouncements } from '@/lib/announcements'
import { getDb } from '@/lib/db/client'
import { isPgMissingNamedColumnError } from '@/lib/db/errors'
import { withDbRetry } from '@/lib/db/retry'
import { supportInquiries, supportInquiryReplyFlags } from '@/lib/db/schema'
import { logger } from '@/lib/logger.server'
import { getUserPlanSnapshot } from '@/lib/plan'

export interface UnreadInquiryReply {
  id: string
  inquiry_id: string
}

function isMissingReadColumnError(error: unknown): boolean {
  return isPgMissingNamedColumnError(error, ['read_by_user'])
}

/**
 * 利用者がまだ開いていない、運営からの返信を返す。
 *
 * - 支援プランでなければ空にする。お問い合わせ画面を開けず、件数を消せなくなるため。
 * - 件数表示は補助なので、読み取りに失敗しても画面を壊さず空にする。
 *   列が無いデプロイ窓は想定内なので、ここでは警告を重ねない（withDbRetry の1行だけ残る）。
 * - cache() により、ベル・メニュー・本文が同じリクエスト内で1回の読み取りを共有する。
 */
export const getUnreadInquiryReplies = cache(
  async (twitchUserId: string): Promise<UnreadInquiryReply[]> => {
    try {
      if ((await getUserPlanSnapshot(twitchUserId)) === 'basic') return []
      return await withDbRetry(
        async () => {
          const { db } = await getDb()
          return db
            .select({
              id: supportInquiryReplyFlags.id,
              inquiry_id: supportInquiryReplyFlags.inquiry_id,
            })
            .from(supportInquiryReplyFlags)
            .innerJoin(supportInquiries, eq(supportInquiries.id, supportInquiryReplyFlags.inquiry_id))
            .where(
              and(
                eq(supportInquiries.twitch_user_id, twitchUserId),
                eq(supportInquiryReplyFlags.sender_type, 'admin'),
                eq(supportInquiryReplyFlags.read_by_user, false),
              ),
            )
        },
        'getUnreadInquiryReplies',
        { idempotent: true },
      )
    } catch (error) {
      if (!isMissingReadColumnError(error)) {
        logger.warn('Unread inquiry reply lookup failed (ignored, best-effort)', { error })
      }
      return []
    }
  },
)

/**
 * ヘッダーとメニューに出す件数。
 * - total: ベル。未読のお知らせと、お問い合わせへの未読の返信の合計。
 *   ベルの行き先（お知らせページ）に返信の案内も出すため、合算しても行き止まりにならない。
 * - inquiryReplies: メニューの「お問い合わせ」。
 */
export async function getUnreadCounts(
  twitchUserId: string,
): Promise<{ total: number; inquiryReplies: number }> {
  const [announcements, replies] = await Promise.all([
    getUnreadAnnouncements(twitchUserId),
    getUnreadInquiryReplies(twitchUserId),
  ])
  return { total: announcements.length + replies.length, inquiryReplies: replies.length }
}

/**
 * 画面に表示した返信を既読にする。
 *
 * 表示した id だけを受け取るのは、表示後に届いた返信まで既読にしないため。
 * id はクライアント由来なので、本人の問い合わせに属する運営の返信だけを更新対象にする。
 * 固定値を書くだけなので冪等。
 */
export async function markInquiryRepliesRead(
  inquiryId: string,
  twitchUserId: string,
  messageIds: string[],
): Promise<void> {
  if (messageIds.length === 0) return
  try {
    await withDbRetry(
      async () => {
        const { db } = await getDb()
        return db
          .update(supportInquiryReplyFlags)
          .set({ read_by_user: true })
          .where(
            and(
              inArray(supportInquiryReplyFlags.id, messageIds),
              eq(supportInquiryReplyFlags.sender_type, 'admin'),
              inArray(
                supportInquiryReplyFlags.inquiry_id,
                db
                  .select({ id: supportInquiries.id })
                  .from(supportInquiries)
                  .where(
                    and(
                      eq(supportInquiries.id, inquiryId),
                      eq(supportInquiries.twitch_user_id, twitchUserId),
                    ),
                  ),
              ),
            ),
          )
      },
      'markInquiryRepliesRead',
      { idempotent: true },
    )
  } catch (error) {
    // デプロイ窓では未読そのものが存在しないため、何もしなくてよい。
    if (!isMissingReadColumnError(error)) throw error
  }
}
