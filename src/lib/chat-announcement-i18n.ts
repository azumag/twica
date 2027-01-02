/**
 * Twitch チャット通知の表示言語（日本語 / 英語）を一元管理する。
 *
 * 背景:
 *   チャット通知は EventSub webhook や Queue Worker からサーバー側で生成されるため、
 *   ダッシュボードの NEXT_LOCALE Cookie を直接参照できない。そのため配信者ごとの
 *   ロケールを streamers.locale に永続化し、通知スナップショットへ引き回す。
 *   テンプレート・レアリティ名・初出接尾辞・区切り文字・売り切れ文言などの生成文言は
 *   すべてこのモジュール経由にし、既定テンプレートやテンプレート変数の値だけが
 *   ロケールに追従するようにする（配信者が入力したカスタムテンプレート本文は翻訳しない）。
 *
 * 文言の正本は messages/features/chat-announcement/{ja,en}.json に置く。src 配下の
 * 新規ファイルへ日本語リテラルを書かない規約（lint:i18n）と、ja/en の差分を
 * 目視しやすくするためである。
 */
import jaCatalog from '../../messages/features/chat-announcement/ja.json'
import enCatalog from '../../messages/features/chat-announcement/en.json'
import { countCharacters } from '@/lib/text-utils'

export const CHAT_ANNOUNCEMENT_LOCALES = ['ja', 'en'] as const
export type ChatAnnouncementLocale = (typeof CHAT_ANNOUNCEMENT_LOCALES)[number]

export interface ChatAnnouncementDemoMessages {
  card: string
  cards: string
  multiCards: string
  rarityCounts: string
  rarity: string
  detail: string
  newCards: string
  packName: string
}

export interface ChatAnnouncementCatalog {
  defaultTemplate: string
  defaultMultiTemplate: string
  rarity: Record<string, string>
  rarityCountFormat: string
  newCardsOrNone: string
  firstNewCardsSuffix: string
  cardListSeparator: string
  cardListMoreSuffix: string
  cardListMoreOnly: string
  cardListAll: string
  defaultPackName: string
  soldOut: string
  soldOutRefundedSuffix: string
  noSelectableCards: string
  demo: ChatAnnouncementDemoMessages
}

const CATALOGS: Record<ChatAnnouncementLocale, ChatAnnouncementCatalog> = {
  ja: jaCatalog.chatAnnouncementMessages,
  en: enCatalog.chatAnnouncementMessages,
}

/**
 * DB / payload / props 由来の任意値をサポート対象ロケールへ正規化する。
 * 未知値・欠落・型違いは従来挙動を維持するため日本語へ倒す（fail-safe）。
 */
export function normalizeChatAnnouncementLocale(value: unknown): ChatAnnouncementLocale {
  return value === 'en' ? 'en' : 'ja'
}

/**
 * 保存・Cookie 取り込み用の厳密パーサ。未設定・未知値は null を返し、
 * 呼び出し側が「未同期のままにする」判断をできるようにする。
 */
export function parseChatAnnouncementLocale(value: unknown): ChatAnnouncementLocale | null {
  return value === 'ja' || value === 'en' ? value : null
}

export function getChatAnnouncementCatalog(
  locale: unknown,
): ChatAnnouncementCatalog {
  return CATALOGS[normalizeChatAnnouncementLocale(locale)]
}

export function getDefaultChatTemplate(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).defaultTemplate
}

export function getDefaultMultiDrawChatTemplate(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).defaultMultiTemplate
}

export function getChatRarityLabel(rarity: string, locale: unknown): string {
  return getChatAnnouncementCatalog(locale).rarity[rarity] ?? rarity
}

export function formatChatRarityCount(
  rarity: string,
  count: number,
  locale: unknown,
): string {
  const catalog = getChatAnnouncementCatalog(locale)
  return formatTemplate(catalog.rarityCountFormat, {
    label: catalog.rarity[rarity] ?? rarity,
    count,
  })
}

export function getChatNewCardsOrNoneLabel(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).newCardsOrNone
}

export function getChatFirstNewCardsSuffix(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).firstNewCardsSuffix
}

export function getChatCardListSeparator(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).cardListSeparator
}

export function getChatDefaultPackFallbackLabel(locale: unknown): string {
  return getChatAnnouncementCatalog(locale).defaultPackName
}

export function getChatSoldOutMessage(locale: unknown, refunded: boolean): string {
  const catalog = getChatAnnouncementCatalog(locale)
  return refunded ? `${catalog.soldOut}${catalog.soldOutRefundedSuffix}` : catalog.soldOut
}

export function getChatNoSelectableCardsMessage(locale: unknown, refunded: boolean): string {
  const catalog = getChatAnnouncementCatalog(locale)
  return refunded
    ? `${catalog.noSelectableCards}${catalog.soldOutRefundedSuffix}`
    : catalog.noSelectableCards
}

export function getChatAnnouncementDemoMessages(
  locale: unknown,
): ChatAnnouncementDemoMessages {
  return getChatAnnouncementCatalog(locale).demo
}

function formatTemplate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => {
    const value = values[key]
    return value === undefined ? match : String(value)
  })
}

/**
 * 文字数上限へ収まるようカード名一覧を切り詰める。
 * 日本語は従来の「ほかN枚（x/y枚表示）」、英語は "+N more (x/y shown)" を使う。
 * 区切り・省略文言もロケールごとに揃えるため、CARD_LIST_SEPARATOR の固定文字列へ
 * 依存しない。
 */
export function formatChatCardNames(
  cardNames: string[],
  maxCharacters: number,
  locale: unknown,
): string {
  if (cardNames.length === 0) return ''
  const catalog = getChatAnnouncementCatalog(locale)
  const separator = catalog.cardListSeparator
  const fullList = cardNames.join(separator)
  if (countCharacters(fullList) <= maxCharacters) {
    return fullList
  }

  const total = cardNames.length
  const displayed: string[] = []

  for (const cardName of cardNames) {
    const nextDisplayed = [...displayed, cardName]
    const remaining = total - nextDisplayed.length
    const suffix = remaining > 0
      ? formatTemplate(catalog.cardListMoreSuffix, {
          remaining,
          shown: nextDisplayed.length,
          total,
        })
      : ''
    const candidate = `${nextDisplayed.join(separator)}${suffix}`

    if (countCharacters(candidate) > maxCharacters) {
      break
    }

    displayed.push(cardName)
  }

  if (displayed.length === 0) {
    const fallback = formatTemplate(catalog.cardListMoreOnly, { total })
    return countCharacters(fallback) <= maxCharacters
      ? fallback
      : formatTemplate(catalog.cardListAll, { total })
  }

  const remaining = total - displayed.length
  if (remaining <= 0) return displayed.join(separator)
  return `${displayed.join(separator)}${formatTemplate(catalog.cardListMoreSuffix, {
    remaining,
    shown: displayed.length,
    total,
  })}`
}

