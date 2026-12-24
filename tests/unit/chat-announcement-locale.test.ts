import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  formatCardNamesForChat,
  formatRarityCountsForChat,
  sendChatAnnouncement,
  type ChatAnnouncementSnapshot,
} from '@/lib/services/eventsub-redemption'
import { TwitchChatService } from '@/lib/twitch/chat-service'
import {
  getChatAnnouncementCatalog,
  getChatRarityLabel,
  getDefaultChatTemplate,
  getDefaultMultiDrawChatTemplate,
  normalizeChatAnnouncementLocale,
} from '@/lib/chat-announcement-i18n'

const card = (overrides: Record<string, unknown> = {}) => ({
  id: 'card-1',
  name: 'Alpha',
  description: null,
  image_url: null,
  rarity: 'common',
  drop_rate: 1,
  ...overrides,
})

const snapshot: ChatAnnouncementSnapshot = {
  cardCount: 1,
  uniqueCount: 1,
  allCount: 10,
  newCardNames: [],
  newCardNamesResolved: true,
}

const streamer = (overrides: Record<string, unknown> = {}) => ({
  id: 'streamer-1',
  chat_announcement_enabled: true,
  chat_announcement_template: null,
  chat_announcement_multi_template: null,
  chat_announcement_multi_show_cards: true,
  ...overrides,
})

async function sentMessage(
  targetStreamer: ReturnType<typeof streamer>,
  drawnCards: ReturnType<typeof card>[],
  targetSnapshot: ChatAnnouncementSnapshot = snapshot,
): Promise<string> {
  const sendSpy = vi
    .spyOn(TwitchChatService.prototype, 'sendChatMessageDetailed')
    .mockResolvedValue({ outcome: 'sent' })
  await sendChatAnnouncement(
    '130871908',
    targetStreamer as never,
    drawnCards[0],
    'Viewer',
    'viewer-1',
    drawnCards.length > 1 ? drawnCards : undefined,
    undefined,
    targetSnapshot,
  )
  return sendSpy.mock.calls[0]?.[1] ?? ''
}

describe('chat announcement locale helpers', () => {
  it('未知のロケールは日本語へ正規化する', () => {
    expect(normalizeChatAnnouncementLocale('en')).toBe('en')
    expect(normalizeChatAnnouncementLocale('fr')).toBe('ja')
    expect(normalizeChatAnnouncementLocale(undefined)).toBe('ja')
  })

  it('ja/en のカタログは同じキー集合を持つ', () => {
    const collectKeys = (value: unknown, prefix = ''): string[] =>
      typeof value === 'object' && value !== null
        ? Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => [
            prefix + key,
            ...collectKeys(child, `${prefix}${key}.`),
          ])
        : []
    expect(collectKeys(getChatAnnouncementCatalog('en')).sort()).toEqual(
      collectKeys(getChatAnnouncementCatalog('ja')).sort(),
    )
  })

  it('英語のレアリティ名・既定テンプレートを返す', () => {
    expect(getChatRarityLabel('common', 'en')).toBe('Common')
    expect(getChatRarityLabel('rare', 'en')).toBe('Rare')
    expect(getChatRarityLabel('epic', 'en')).toBe('Epic')
    expect(getChatRarityLabel('legendary', 'en')).toBe('Legendary')
    expect(getDefaultChatTemplate('en')).toBe('@{user} got a [{rarity}] {card}!')
    expect(getDefaultMultiDrawChatTemplate('en')).toBe(
      '@{user} got {rarityCounts} from a {draws}-draw gacha! {cards}',
    )
  })

  it('英語のレアリティ別枚数は英語ラベルとカンマ区切りで出力する', () => {
    expect(formatRarityCountsForChat(['common', 'rare', 'common'], 'en')).toBe(
      'Rare x1, Common x2',
    )
  })

  it('英語のカード名省略文言に日本語を含めない', () => {
    const names = ['A very long card name one', 'A very long card name two']
    const formatted = formatCardNamesForChat(names, 30, 'en')
    expect(formatted).toContain('more')
    expect(formatted).not.toMatch(/[ぁ-んァ-ヶ一-龠]/)
  })
})

describe('sendChatAnnouncement locale', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('英語ロケールでは既定の単発テンプレートと英語レアリティで送信する', async () => {
    const message = await sentMessage(streamer({ locale: 'en' }), [card()])
    expect(message).toBe('@Viewer got a [Common] Alpha!')
  })

  it('英語ロケールではN連の既定テンプレート・区切り・初出接尾辞も英語になる', async () => {
    const message = await sentMessage(
      streamer({ locale: 'en' }),
      [card(), card({ id: 'card-2', name: 'Beta' })],
      { ...snapshot, cardCount: 1, uniqueCount: 2, newCardNames: ['Alpha'] },
    )
    expect(message).toBe(
      '@Viewer got Common x2 from a 2-draw gacha! Alpha, Beta First: Alpha',
    )
  })

  it('英語ロケールでは {newCardsOrNone} の0件表示が None になる', async () => {
    const message = await sentMessage(
      streamer({ locale: 'en', chat_announcement_multi_template: 'new={newCardsOrNone}' }),
      [card(), card({ id: 'card-2', name: 'Beta' })],
    )
    expect(message).toBe('new=None')
  })

  it('英語ロケールでは未設定のデフォルトパック名を英語にする', async () => {
    const message = await sentMessage(
      streamer({ locale: 'en', chat_announcement_template: 'pack={packName}' }),
      [card({ collection_name: null })],
    )
    expect(message).toBe('pack=Default Pack')
  })

  it('ロケール未指定は従来どおり日本語で送信する', async () => {
    const message = await sentMessage(streamer(), [card()])
    expect(message).toBe('@Viewer が【コモン】Alpha を獲得しました！')
  })
})
