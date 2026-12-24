import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render, waitFor } from '@testing-library/react'
import { DeferredChatLocaleAutoSync } from '@/app/dashboard/_components/deferred-chrome'

const mocks = vi.hoisted(() => ({
  getLocale: vi.fn(),
  getDb: vi.fn(),
  limit: vi.fn(),
  fetch: vi.fn(),
}))

vi.mock('next-intl/server', () => ({ getLocale: mocks.getLocale }))
vi.mock('@/lib/db/client', () => ({ getDb: mocks.getDb }))
vi.mock('@/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))
// 同じモジュールにある他の補助UIの依存は、この検証には不要なので読み込まない。
vi.mock('@/lib/announcements', () => ({ getUnreadAnnouncements: vi.fn() }))
vi.mock('@/lib/plan', () => ({ getUserPlanSnapshot: vi.fn() }))
vi.mock('@/lib/twitch/chat-delivery-capability', () => ({ getChatDeliveryCapability: vi.fn() }))
vi.mock('@/components/Header', () => ({ UnreadAnnouncementCountBadge: () => null }))
vi.mock('@/components/DashboardNav', () => ({ DashboardInquiriesNavItem: () => null }))
vi.mock('@/components/ChatDeliveryWarning', () => ({ default: () => null }))

const resolveSync = () => DeferredChatLocaleAutoSync({ twitchUserId: 'streamer-1' })

describe('DeferredChatLocaleAutoSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getLocale.mockResolvedValue('en')
    mocks.getDb.mockResolvedValue({
      db: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }) }) }) },
    })
    mocks.fetch.mockResolvedValue(new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', mocks.fetch)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('英語表示で未保存なら、操作なしで「未保存のときだけ」の条件付き保存を1回送る', async () => {
    mocks.limit.mockResolvedValue([{ locale: null }])

    render((await resolveSync())!)

    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(1))
    const [url, init] = mocks.fetch.mock.calls[0]
    expect(url).toBe('/api/account/locale')
    expect(init.method).toBe('PUT')
    expect(JSON.parse(init.body)).toEqual({ locale: 'en', onlyIfUnset: true })
  })

  it.each(['ja', 'en'])('保存済み (%s) なら何も送らない', async (locale) => {
    mocks.limit.mockResolvedValue([{ locale }])
    await expect(resolveSync()).resolves.toBeNull()
  })

  it('配信者行が無ければ何も送らない', async () => {
    mocks.limit.mockResolvedValue([])
    await expect(resolveSync()).resolves.toBeNull()
  })

  it('日本語表示では DB も読まない', async () => {
    mocks.getLocale.mockResolvedValue('ja')
    await expect(resolveSync()).resolves.toBeNull()
    expect(mocks.getDb).not.toHaveBeenCalled()
  })

  it('読み取りに失敗してもダッシュボードを壊さない', async () => {
    mocks.limit.mockRejectedValue(new Error('unexpected failure'))
    await expect(resolveSync()).resolves.toBeNull()
  })
})
