import { beforeEach, describe, expect, it, vi } from 'vitest'
import DashboardPage from '@/app/dashboard/page'
import { DeferredStorageWarningSection } from '@/app/dashboard/_components/overview-sections'
import {
  DeferredAnnouncementBannerSection,
  DeferredVoteCampaignSection,
} from '@/app/dashboard/_components/overview-sections'
import { collectElements, hasSuspenseWrappedElement } from './helpers/rsc-elements'

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  canUseStreamerFeatures: vi.fn(),
  getUserCards: vi.fn(),
  shouldShowVoteCampaign: vi.fn(),
  getUnreadAnnouncements: vi.fn(),
  getStorageUsage: vi.fn(),
  getStorageUsageForDisplay: vi.fn(),
  formatBytes: vi.fn((bytes: number) => `${bytes} B`),
}))

vi.mock('next-intl/server', () => ({
  getTranslations: vi.fn(async () => (key: string) => key),
}))

vi.mock('@/lib/session', () => ({
  getSession: mocks.getSession,
  canUseStreamerFeatures: mocks.canUseStreamerFeatures,
}))

vi.mock('@/lib/dashboard-data', () => ({
  getUserCards: mocks.getUserCards,
}))

vi.mock('@/lib/rarity', () => ({
  getRarityDisplayInfo: vi.fn(() => ({ label: 'common', color: 'bg-gray-500' })),
  aggregateCustomRarities: vi.fn(() => []),
  compareByRarity: vi.fn(() => 0),
}))

vi.mock('@/lib/image-utils', () => ({
  getOptimizedImageUrl: vi.fn((url: string) => url),
}))

vi.mock('@/lib/card-image-style', () => ({
  cardImageFitClass: vi.fn(() => ''),
  cardImageFitStyle: vi.fn(() => undefined),
}))

vi.mock('@/lib/perf', () => ({
  perfStart: () => 0,
  logPerf: () => undefined,
}))

vi.mock('@/lib/storage-db', () => ({
  shouldShowVoteCampaign: mocks.shouldShowVoteCampaign,
}))

vi.mock('@/lib/announcements', () => ({
  getUnreadAnnouncements: mocks.getUnreadAnnouncements,
}))

vi.mock('@/lib/storage-usage', () => ({
  getStorageUsage: mocks.getStorageUsage,
  getStorageUsageForDisplay: mocks.getStorageUsageForDisplay,
  formatBytes: mocks.formatBytes,
}))

vi.mock('@/lib/logger.server', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('@/components/Stats', () => ({ default: () => null }))
vi.mock('@/components/VoteCampaignButton', () => ({ default: () => null }))
vi.mock('@/components/AnnouncementBanner', () => ({ default: () => null }))

describe('dashboard overview streaming composition', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.getSession.mockResolvedValue({ twitchUserId: 'viewer-1' })
    mocks.canUseStreamerFeatures.mockReturnValue(true)
    mocks.getUserCards.mockResolvedValue([])
  })

  it('waits only for the primary card collection and defers every auxiliary banner into Suspense', async () => {
    const tree = await DashboardPage()

    expect(mocks.getUserCards).toHaveBeenCalledWith('viewer-1')
    // 補助UIのDB helperはasync Server Componentが実際に描画されるまで開始されない。
    // 旧実装のようにpage本体のPromise.allで待つと、どれか1つの遅延が統計と
    // 最近のカード全体をブロックするため、この呼び出し順を固定する。
    expect(mocks.getUnreadAnnouncements).not.toHaveBeenCalled()
    expect(mocks.shouldShowVoteCampaign).not.toHaveBeenCalled()
    expect(mocks.getStorageUsageForDisplay).not.toHaveBeenCalled()
    expect(hasSuspenseWrappedElement(tree, DeferredAnnouncementBannerSection)).toBe(true)
    expect(hasSuspenseWrappedElement(tree, DeferredVoteCampaignSection)).toBe(true)
    expect(hasSuspenseWrappedElement(tree, DeferredStorageWarningSection)).toBe(true)
  })

  it('omits the streamer-only storage warning boundary for non-streamers', async () => {
    mocks.canUseStreamerFeatures.mockReturnValue(false)

    const tree = await DashboardPage()

    expect(collectElements(tree).some((element) => element.type === DeferredStorageWarningSection)).toBe(false)
    expect(hasSuspenseWrappedElement(tree, DeferredAnnouncementBannerSection)).toBe(true)
    expect(hasSuspenseWrappedElement(tree, DeferredVoteCampaignSection)).toBe(true)
  })

  it('uses getStorageUsageForDisplay rather than the upload-enforcing getStorageUsage path', async () => {
    mocks.getStorageUsageForDisplay.mockResolvedValue({
      userUsage: 11,
      globalUsage: 20,
      userLimitReached: true,
      globalLimitReached: false,
      userLimitBytes: 10,
      globalLimitBytes: 100,
      planOverLimit: true,
    })

    const element = await DeferredStorageWarningSection({ twitchUserId: 'viewer-1' })

    expect(element).not.toBeNull()
    expect(mocks.getStorageUsageForDisplay).toHaveBeenCalledWith('viewer-1')
    expect(mocks.getStorageUsage).not.toHaveBeenCalled()
  })

  it('returns no storage warning when display usage is unavailable or within the limit', async () => {
    mocks.getStorageUsageForDisplay.mockResolvedValue(null)
    await expect(DeferredStorageWarningSection({ twitchUserId: 'viewer-1' })).resolves.toBeNull()

    mocks.getStorageUsageForDisplay.mockResolvedValue({
      userUsage: 9,
      globalUsage: 20,
      userLimitReached: false,
      globalLimitReached: false,
      userLimitBytes: 10,
      globalLimitBytes: 100,
      planOverLimit: false,
    })
    await expect(DeferredStorageWarningSection({ twitchUserId: 'viewer-1' })).resolves.toBeNull()
  })
})
