import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import ChatAnnouncementSettings from '@/components/ChatAnnouncementSettings'
import { ChatReauthorizationProvider } from '@/lib/twitch/use-chat-reauthorization'
import enMessages from '../../../messages/en.json'
import multiDrawEnMessages from '../../../messages/features/multi-draw-chat/en.json'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}))

function renderEnglishSettings() {
  return render(
    <NextIntlClientProvider
      locale="en"
      messages={{ ...enMessages, ...multiDrawEnMessages }}
    >
      <ChatReauthorizationProvider>
        <ChatAnnouncementSettings
          streamerId="streamer-1"
          currentEnabled={false}
          currentTemplate={null}
          currentMultiTemplate={null}
          botAccount={null}
        />
      </ChatReauthorizationProvider>
    </NextIntlClientProvider>,
  )
}

describe('ChatAnnouncementSettings English preview', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ hasScope: true }), { status: 200 }),
      ),
    )
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('英語ロケールでは既定テンプレートとデモ値が英語で表示される', async () => {
    renderEnglishSettings()

    fireEvent.click(await screen.findByRole('button', { name: 'Chat Demo' }))

    expect(
      await screen.findByText('@SampleUser got a [Legendary] Legendary Card!'),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        '@SampleUser got Legendary x1, Rare x1, Common x1 from a 3-draw gacha! (Legendary Card, Rare Card, Common Card)',
      ),
    ).toBeInTheDocument()
    expect(screen.queryByText(/コモン|レア|レジェンダリー/)).not.toBeInTheDocument()
  })
})
