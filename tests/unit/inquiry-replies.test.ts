import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { POST } from '@/app/api/support-inquiries/[id]/read/route'
import { getUnreadCounts, getUnreadInquiryReplies } from '@/lib/inquiry-replies'

const mocks = vi.hoisted(() => ({
  getDb: vi.fn(),
  warn: vi.fn(),
  getSession: vi.fn(),
  validateCSRFToken: vi.fn(),
  checkRateLimit: vi.fn(),
}))
vi.mock('@/lib/db/client', () => ({ getDb: mocks.getDb }))
vi.mock('@/lib/announcements', () => ({ getUnreadAnnouncements: async () => [{ id: 'a1' }] }))
vi.mock('@/lib/plan', () => ({ getUserPlanSnapshot: async () => 'support' }))
vi.mock('@/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: mocks.warn, error: vi.fn(), debug: vi.fn() },
}))
vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }))
vi.mock('@/lib/csrf', () => ({ validateCSRFToken: mocks.validateCSRFToken }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  getRateLimitIdentifier: async () => 'user:1',
  rateLimits: {},
}))

const ID = '550e8400-e29b-41d4-a716-446655440000'

// withDbRetry も同じ logger へ警告を出すため、この関数自身の警告だけを文言で見分ける。
const LOOKUP_FAILED = 'Unread inquiry reply lookup failed (ignored, best-effort)'

function selectReturning(result: () => Promise<unknown>) {
  mocks.getDb.mockResolvedValue({
    db: { select: () => ({ from: () => ({ innerJoin: () => ({ where: result }) }) }) },
  })
}

describe('unread inquiry replies', () => {
  beforeEach(() => vi.clearAllMocks())

  it('adds inquiry replies to the unread announcements for the bell', async () => {
    selectReturning(async () => [{ id: 'm1', inquiry_id: 'i1' }, { id: 'm2', inquiry_id: 'i1' }])
    await expect(getUnreadCounts('u1')).resolves.toEqual({ total: 3, inquiryReplies: 2 })
  })

  it('is empty without its own warning before the migration is applied', async () => {
    selectReturning(async () => {
      throw Object.assign(new Error('column "read_by_user" does not exist'), { code: '42703' })
    })
    await expect(getUnreadInquiryReplies('u2')).resolves.toEqual([])
    expect(mocks.warn).not.toHaveBeenCalledWith(LOOKUP_FAILED, expect.anything())
  })

  it('is empty but logged when the lookup fails for another reason', async () => {
    selectReturning(async () => {
      throw new Error('boom')
    })
    await expect(getUnreadInquiryReplies('u3')).resolves.toEqual([])
    expect(mocks.warn).toHaveBeenCalledWith(LOOKUP_FAILED, expect.anything())
  })
})

describe('POST /api/support-inquiries/[id]/read', () => {
  const where = vi.fn(async () => undefined)
  const update = vi.fn(() => ({ set: () => ({ where }) }))
  const post = (body: unknown, id = ID) =>
    POST(
      new NextRequest(`http://localhost/api/support-inquiries/${id}/read`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id }) },
    )

  beforeEach(() => {
    vi.clearAllMocks()
    mocks.validateCSRFToken.mockResolvedValue({ valid: true })
    mocks.getSession.mockResolvedValue({ twitchUserId: 'u1' })
    mocks.checkRateLimit.mockResolvedValue({ success: true })
    mocks.getDb.mockResolvedValue({
      db: { update, select: () => ({ from: () => ({ where: () => ({ getSQL: () => undefined }) }) }) },
    })
  })

  it('rejects requests without a valid CSRF token or session', async () => {
    mocks.validateCSRFToken.mockResolvedValueOnce({ valid: false })
    expect((await post({ messageIds: [ID] })).status).toBe(403)
    mocks.getSession.mockResolvedValueOnce(null)
    expect((await post({ messageIds: [ID] })).status).toBe(401)
    expect(update).not.toHaveBeenCalled()
  })

  it.each([
    [{}],
    [null],
    [{ messageIds: [] }],
    [{ messageIds: ['x'] }],
    [{ messageIds: Array(201).fill(ID) }],
  ])('rejects invalid input %#', async (body) => {
    expect((await post(body)).status).toBe(400)
    expect(update).not.toHaveBeenCalled()
  })

  it('marks the displayed replies as read', async () => {
    expect((await post({ messageIds: [ID] })).status).toBe(200)
    expect(update).toHaveBeenCalledTimes(1)
  })
})
