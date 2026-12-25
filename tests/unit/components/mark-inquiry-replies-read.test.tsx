import { render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import MarkInquiryRepliesRead from '@/components/MarkInquiryRepliesRead'

const refresh = vi.hoisted(() => vi.fn())
const router = vi.hoisted(() => ({ refresh: null as unknown }))
router.refresh = refresh
vi.mock('next/navigation', () => ({ useRouter: () => router }))

describe('MarkInquiryRepliesRead', () => {
  const fetchMock = vi.fn()
  beforeEach(() => {
    vi.clearAllMocks()
    fetchMock.mockReset().mockResolvedValue({ ok: true, status: 200 })
    vi.stubGlobal('fetch', fetchMock)
  })

  it('sends nothing when there is no unread reply', () => {
    render(<MarkInquiryRepliesRead inquiryId="i1" messageIds={[]} />)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends the displayed ids once and refreshes the badges', async () => {
    const view = render(<MarkInquiryRepliesRead inquiryId="i1" messageIds={['m1', 'm2']} />)
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
    view.rerender(<MarkInquiryRepliesRead inquiryId="i1" messageIds={['m1', 'm2']} />)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/support-inquiries/i1/read')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ messageIds: ['m1', 'm2'] })
  })

  it('does not refresh when marking fails, so the replies stay unread', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 503 })
    render(<MarkInquiryRepliesRead inquiryId="i1" messageIds={['m1']} />)
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    await Promise.resolve()
    expect(refresh).not.toHaveBeenCalled()
  })
})
