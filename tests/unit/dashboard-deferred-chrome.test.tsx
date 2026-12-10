import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import {
  DeferredSupporterNavItem,
  DeferredUnreadAnnouncementsBadge,
} from '@/app/dashboard/_components/deferred-chrome'

const mocks = vi.hoisted(() => ({
  getUnreadAnnouncements: vi.fn(),
  getUserPlanSnapshot: vi.fn(),
}))

vi.mock('@/lib/announcements', () => ({
  getUnreadAnnouncements: mocks.getUnreadAnnouncements,
}))

vi.mock('@/lib/plan', () => ({
  getUserPlanSnapshot: mocks.getUserPlanSnapshot,
}))

// chrome配線だけを検証するため、見た目のclient/server部品はprobeへ置き換える。
vi.mock('@/components/Header', () => ({
  UnreadAnnouncementCountBadge: ({ count }: { count: number }) => (
    <span data-testid="unread-count-probe">{count}</span>
  ),
}))

vi.mock('@/components/DashboardNav', () => ({
  DashboardInquiriesNavItem: () => <li data-testid="inquiries-nav-probe" />,
}))

vi.mock('@/components/ChatDeliveryWarning', () => ({ default: () => null }))

describe('dashboard deferred chrome sections', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('resolves the unread badge count from announcements without blocking the header itself', async () => {
    mocks.getUnreadAnnouncements.mockResolvedValue([{ id: 'a1' }, { id: 'a2' }])

    render(await DeferredUnreadAnnouncementsBadge({ twitchUserId: 'viewer-1' }))

    expect(screen.getByTestId('unread-count-probe')).toHaveTextContent('2')
    expect(mocks.getUnreadAnnouncements).toHaveBeenCalledWith('viewer-1')
  })

  it.each(['support', 'patron', 'twitch_sub'] as const)('renders the inquiries item for %s', async (plan) => {
    mocks.getUserPlanSnapshot.mockResolvedValue(plan)

    render((await DeferredSupporterNavItem({ twitchUserId: 'viewer-1' }))!)

    expect(screen.getByTestId('inquiries-nav-probe')).toBeInTheDocument()
    expect(mocks.getUserPlanSnapshot).toHaveBeenCalledWith('viewer-1')
  })

  it('returns no inquiries item for the basic plan', async () => {
    mocks.getUserPlanSnapshot.mockResolvedValue('basic')

    await expect(DeferredSupporterNavItem({ twitchUserId: 'viewer-1' })).resolves.toBeNull()
  })
})
