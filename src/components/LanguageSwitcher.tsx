'use client'

import { useTranslations, useLocale } from 'next-intl'
import { locales, LOCALE_COOKIE_NAME, LOCALE_COOKIE_MAX_AGE, type Locale } from '@/i18n/config'

/** 言語の保存を待つ上限。応答が無くても、この時間で諦めて表示言語を切り替える。 */
const PERSIST_LOCALE_TIMEOUT_MS = 3000

/**
 * Persist the locale preference on the server for streamers.
 * チャット通知は EventSub / Queue Worker がブラウザーCookieを読めず生成するため、
 * 配信者の表示言語を streamers.locale にも保存する。未ログイン・非配信者・
 * デプロイ窓では何も起きない best-effort で、失敗してもCookie切り替えは継続する。
 */
async function persistLocalePreference(newLocale: Locale): Promise<void> {
  const body = JSON.stringify({ locale: newLocale })
  // 再読み込みで送信が中断されないよう完了を待つが、サーバーが応答しないときに
  // 言語切り替えまで止まらないよう、再試行も含めた全体に上限を付ける。
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), PERSIST_LOCALE_TIMEOUT_MS)
  const send = () => fetch('/api/account/locale', {
    signal: controller.signal,
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body,
  })
  try {
    let response = await send()
    if (response.status === 403) {
      // CSRF Cookie が未発行のセッションでは /api/session で遅延発行して1度だけ再試行する。
      await fetch('/api/session', {
        credentials: 'include',
        cache: 'no-store',
        signal: controller.signal,
      })
      response = await send()
    }
  } catch {
    // 永続化は best-effort。Cookie はこの後に必ず更新する。
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Persist a locale preference and reload so the new locale is applied.
 * 言語設定をCookieと配信者設定へ保存し、新しいロケールを反映するため再読み込みする。
 */
async function applyLocaleAndReload(newLocale: Locale) {
  await persistLocalePreference(newLocale)
  document.cookie = `${LOCALE_COOKIE_NAME}=${newLocale};path=/;max-age=${LOCALE_COOKIE_MAX_AGE};samesite=lax`
  window.location.reload()
}

/**
 * Language Switcher Component
 * Allows users to switch between Japanese and English.
 * Saves preference to cookie and reloads the page.
 * 言語切り替えコンポーネント - 日本語と英語を切り替え可能
 * 設定をCookieに保存してページをリロード
 */
export function LanguageSwitcher() {
  const t = useTranslations('languageSwitcher')
  const currentLocale = useLocale()

  /**
   * Switch to a different locale by setting cookie and reloading
   * Cookieを設定してリロードすることで別のロケールに切り替え
   */
  const switchLocale = (newLocale: Locale) => {
    if (newLocale === currentLocale) {
      // 既に同じCookieでも、デプロイ前から英語設定の配信者がDBへ同期できるようにする。
      void persistLocalePreference(newLocale)
      return
    }
    void applyLocaleAndReload(newLocale)
  }

  return (
    <div className="flex items-center gap-2">
      <span className="text-sm text-gray-500">{t('label')}:</span>
      <div className="flex rounded-md border border-gray-300 overflow-hidden">
        {locales.map((locale) => (
          <button
            key={locale}
            onClick={() => switchLocale(locale)}
            className={`px-3 py-1 text-sm transition-colors ${
              currentLocale === locale
                ? 'bg-purple-600 text-white'
                : 'bg-white text-gray-700 hover:bg-gray-100'
            }`}
            aria-label={locale === 'ja' ? t('japanese') : t('english')}
          >
            {locale === 'ja' ? '日本語' : 'English'}
          </button>
        ))}
      </div>
    </div>
  )
}

/**
 * Compact Language Switcher for mobile/small spaces
 * モバイル/狭いスペース用のコンパクトな言語切り替え
 */
export function LanguageSwitcherCompact() {
  const currentLocale = useLocale()

  const switchLocale = (newLocale: Locale) => {
    if (newLocale === currentLocale) {
      // 既に同じCookieでも、デプロイ前から英語設定の配信者がDBへ同期できるようにする。
      void persistLocalePreference(newLocale)
      return
    }
    void applyLocaleAndReload(newLocale)
  }

  // Toggle between locales
  // ロケールを切り替え
  const nextLocale: Locale = currentLocale === 'ja' ? 'en' : 'ja'

  return (
    <button
      onClick={() => switchLocale(nextLocale)}
      className="px-2 py-1 text-sm text-gray-600 hover:text-gray-900 hover:bg-gray-100 rounded transition-colors"
      aria-label={`Switch to ${nextLocale === 'ja' ? 'Japanese' : 'English'}`}
    >
      {currentLocale === 'ja' ? 'English' : '日本語'}
    </button>
  )
}

/**
 * Language Switcher for dark theme (header use)
 * ダークテーマ用の言語切り替え（ヘッダー用）
 */
export function LanguageSwitcherDark() {
  const currentLocale = useLocale()

  const switchLocale = (newLocale: Locale) => {
    if (newLocale === currentLocale) {
      // 既に同じCookieでも、デプロイ前から英語設定の配信者がDBへ同期できるようにする。
      void persistLocalePreference(newLocale)
      return
    }
    void applyLocaleAndReload(newLocale)
  }

  return (
    <div className="flex rounded-md border border-gray-700 overflow-hidden">
      {locales.map((locale) => (
        <button
          key={locale}
          onClick={() => switchLocale(locale)}
          className={`px-3 py-1 text-sm transition-colors ${
            currentLocale === locale
              ? 'bg-purple-600 text-white'
              : 'bg-gray-800 text-gray-300 hover:bg-gray-700'
          }`}
          aria-label={locale === 'ja' ? '日本語' : 'English'}
        >
          {locale === 'ja' ? '日本語' : 'English'}
        </button>
      ))}
    </div>
  )
}

/**
 * Language Switcher for settings page (larger, more visible buttons)
 * 設定ページ用の言語切り替え（大きく見やすいボタン）
 * PC表示時は横並びのカード形式、モバイルでは縦積みで表示
 */
export function LanguageSwitcherSettings() {
  const t = useTranslations('languageSwitcher')
  const currentLocale = useLocale()

  const switchLocale = (newLocale: Locale) => {
    if (newLocale === currentLocale) {
      // 既に同じCookieでも、デプロイ前から英語設定の配信者がDBへ同期できるようにする。
      void persistLocalePreference(newLocale)
      return
    }
    void applyLocaleAndReload(newLocale)
  }

  // Language options with full names and descriptions
  // 言語オプション（フルネームと説明付き）
  const languageOptions = [
    { locale: 'ja' as Locale, name: '日本語', nativeName: 'Japanese' },
    { locale: 'en' as Locale, name: 'English', nativeName: '英語' },
  ]

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4">
      {languageOptions.map((option) => {
        const isSelected = currentLocale === option.locale
        return (
          <button
            key={option.locale}
            onClick={() => switchLocale(option.locale)}
            className={`flex items-center gap-3 rounded-lg border-2 p-4 text-left transition-all sm:p-5 ${
              isSelected
                ? 'border-purple-500 bg-purple-600/20'
                : 'border-gray-600 bg-gray-700/50 hover:border-gray-500 hover:bg-gray-700'
            }`}
            aria-label={option.locale === 'ja' ? t('japanese') : t('english')}
          >
            {/* チェックマークアイコン（選択時のみ表示） */}
            <div
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2 ${
                isSelected
                  ? 'border-purple-500 bg-purple-500'
                  : 'border-gray-500'
              }`}
            >
              {isSelected && (
                <svg
                  className="h-4 w-4 text-white"
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    strokeWidth={3}
                    d="M5 13l4 4L19 7"
                  />
                </svg>
              )}
            </div>
            {/* 言語名 */}
            <div>
              <div className={`text-base font-medium sm:text-lg ${isSelected ? 'text-white' : 'text-gray-200'}`}>
                {option.name}
              </div>
              <div className={`text-sm ${isSelected ? 'text-purple-300' : 'text-gray-400'}`}>
                {option.nativeName}
              </div>
            </div>
          </button>
        )
      })}
    </div>
  )
}
