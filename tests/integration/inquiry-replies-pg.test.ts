// 使い捨ての PostgreSQL 専用。全 migration を適用した DB で実行する。
// INQUIRY_TEST_DATABASE_URL に共有 DB を指定しないこと。
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getUnreadInquiryReplies, markInquiryRepliesRead } from '@/lib/inquiry-replies'

const app = vi.hoisted(() => ({ db: null as unknown, warn: vi.fn(), plan: 'support' }))
vi.mock('@/lib/db/client', () => ({ getDb: async () => ({ db: app.db }) }))
vi.mock('@/lib/announcements', () => ({ getUnreadAnnouncements: async () => [] }))
vi.mock('@/lib/plan', () => ({ getUserPlanSnapshot: async () => app.plan }))
vi.mock('@/lib/logger.server', () => ({ logger: { warn: app.warn, error: vi.fn(), info: vi.fn() } }))

const url = process.env.INQUIRY_TEST_DATABASE_URL
// 本番と同じ fetch_types: false にし、配列の束縛エラーを見逃さない（src/lib/db/client.ts）。
const sql = url ? postgres(url, { max: 2, fetch_types: false }) : null
app.db = sql ? drizzle(sql) : null

const USER = 'inquiry-test-owner'
const OTHER = 'inquiry-test-other'

async function createInquiry(owner: string): Promise<string> {
  const [row] = await sql!`
    INSERT INTO support_inquiries (twitch_user_id, twitch_display_name, category, subject, body)
    VALUES (${owner}, 'n', 'bug', 's', 'b') RETURNING id`
  return row.id
}
async function addMessage(inquiryId: string, sender: 'admin' | 'user'): Promise<string> {
  const [row] = await sql!`
    INSERT INTO support_inquiry_messages (inquiry_id, sender_type, sender_id, body)
    VALUES (${inquiryId}::uuid, ${sender}, 'x', 'b') RETURNING id`
  return row.id
}
const unreadIds = async (user: string) => (await getUnreadInquiryReplies(user)).map((r) => r.id).sort()

describe.skipIf(!sql)('inquiry reply unread flags on PostgreSQL', () => {
  beforeEach(async () => {
    app.plan = 'support'
    app.warn.mockClear()
    await sql!`DELETE FROM support_inquiries WHERE twitch_user_id IN (${USER}, ${OTHER})`
  })
  afterAll(async () => {
    if (!sql) return
    await sql`DELETE FROM support_inquiries WHERE twitch_user_id IN (${USER}, ${OTHER})`
    await sql.end()
  })

  it('lists only admin replies on the own inquiries, and only for supporters', async () => {
    const own = await createInquiry(USER)
    const others = await createInquiry(OTHER)
    const reply = await addMessage(own, 'admin')
    await addMessage(own, 'user')
    await addMessage(others, 'admin')

    expect(await unreadIds(USER)).toEqual([reply])
    app.plan = 'basic'
    expect(await unreadIds(USER)).toEqual([])
    expect(app.warn).not.toHaveBeenCalled()
  })

  it('marks only the given replies, so a reply that arrived later stays unread', async () => {
    const own = await createInquiry(USER)
    const first = await addMessage(own, 'admin')
    const second = await addMessage(own, 'admin')
    const later = await addMessage(own, 'admin')

    await markInquiryRepliesRead(own, USER, [first, second])
    expect(await unreadIds(USER)).toEqual([later])
  })

  it("does not mark another user's replies, whichever inquiry id is sent", async () => {
    const own = await createInquiry(USER)
    const others = await createInquiry(OTHER)
    const reply = await addMessage(others, 'admin')

    await markInquiryRepliesRead(others, USER, [reply])
    await markInquiryRepliesRead(own, USER, [reply])
    expect(await unreadIds(OTHER)).toEqual([reply])
  })
})
