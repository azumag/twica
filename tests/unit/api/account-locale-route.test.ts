import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  validateCSRFToken: vi.fn(),
  validateContentType: vi.fn(),
  checkRateLimit: vi.fn(),
  getRateLimitIdentifier: vi.fn(),
  getDb: vi.fn(),
}))

vi.mock('@/lib/session', () => ({ getSession: mocks.getSession }))
vi.mock('@/lib/csrf', () => ({ validateCSRFToken: mocks.validateCSRFToken }))
vi.mock('@/lib/request-validation', () => ({ validateContentType: mocks.validateContentType }))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimits: { streamerSettings: {} },
  getRateLimitIdentifier: mocks.getRateLimitIdentifier,
}))
vi.mock('@/lib/db/client', () => ({ getDb: mocks.getDb }))

import { PUT } from '@/app/api/account/locale/route'

function makeRequest(body: unknown) {
  return new Request('https://example.com/api/account/locale', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as never
}

function installDb(error?: unknown) {
  const set = vi.fn(() => ({
    where: vi.fn(async () => {
      if (error) throw error
      return undefined
    }),
  }))
  const update = vi.fn(() => ({ set }))
  mocks.getDb.mockResolvedValue({ db: { update } } as never)
  return { update, set }
}

describe('PUT /api/account/locale', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.validateContentType.mockReturnValue(null)
    mocks.validateCSRFToken.mockResolvedValue({ valid: true })
    mocks.getRateLimitIdentifier.mockResolvedValue('user-1')
    mocks.checkRateLimit.mockResolvedValue({ success: true, limit: 10, remaining: 9, reset: 0 })
    mocks.getSession.mockResolvedValue({ twitchUserId: 'twitch-user-1' })
  })

  it('session 本人の streamers.locale を更新する', async () => {
    const { update, set } = installDb()

    const response = await PUT(makeRequest({ locale: 'en' }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, locale: 'en' })
    expect(update).toHaveBeenCalledTimes(1)
    expect(set).toHaveBeenCalledWith({ locale: 'en' })
  })

  it('未対応ロケールは 400 で DB を更新しない', async () => {
    const { update } = installDb()

    const response = await PUT(makeRequest({ locale: 'fr' }))

    expect(response.status).toBe(400)
    expect(update).not.toHaveBeenCalled()
  })

  it('locale 列未デプロイ (42703) でも言語切り替えを失敗させない', async () => {
    installDb(Object.assign(new Error('column "locale" does not exist'), { code: '42703' }))

    const response = await PUT(makeRequest({ locale: 'en' }))

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({ success: true, locale: 'en' })
  })
})
