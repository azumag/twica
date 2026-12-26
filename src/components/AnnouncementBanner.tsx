'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import AutoLinkText from '@/components/AutoLinkText'
import { parseMaintenanceError } from '@/lib/maintenance/client'
import { useMaintenanceStatus } from './MaintenanceStatusProvider'

interface AnnouncementItem {
  id: string
  title: string
  body: string
  severity: 'info' | 'warning' | 'critical'
}

interface AnnouncementBannerProps {
  announcements: AnnouncementItem[]
}

// severity別グラデーション（VoteCampaignButtonのスタイルに準拠）
const severityStyles = {
  info: 'bg-gradient-to-r from-blue-900/50 to-indigo-900/50 border-blue-600/50',
  warning: 'bg-gradient-to-r from-yellow-900/50 to-amber-900/50 border-yellow-600/50',
  critical: 'bg-gradient-to-r from-pink-900/50 to-red-900/50 border-pink-600/50',
} as const

const severityTextColors = {
  info: 'text-blue-300',
  warning: 'text-yellow-300',
  critical: 'text-pink-300',
} as const

const severityButtonStyles = {
  info: 'bg-blue-600 hover:bg-blue-700',
  warning: 'bg-yellow-600 hover:bg-yellow-700',
  critical: 'bg-pink-600 hover:bg-pink-700',
} as const

/**
 * お知らせバナーコンポーネント
 * 未読のお知らせをバナー形式で表示し、既読ボタンで非表示にする
 * VoteCampaignButtonと同じバナー型UIを採用
 */
export default function AnnouncementBanner({ announcements }: AnnouncementBannerProps) {
  const router = useRouter()
  const t = useTranslations('announcementBanner')
  const tMaintenance = useTranslations('maintenance')
  // #694 Stage 6c: ダッシュボード共有Context経由のmaintenance状態。
  // 既読ボタンのたびに個別fetchしない設計（MaintenanceStatusProvider参照）。
  const { mode: maintenanceMode } = useMaintenanceStatus()
  const isMaintenanceBlocked = maintenanceMode !== 'off'
  // 既読処理中のお知らせID（ローディング表示用）
  const [loadingIds, setLoadingIds] = useState<Set<string>>(new Set())
  // 既読済みとしてUI上非表示にするお知らせID
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set())
  // エラーが発生したお知らせID → 表示するエラー文言（maintenance時はサーバーの
  // 案内文言、それ以外は汎用エラー文言）
  const [errorMessages, setErrorMessages] = useState<Map<string, string>>(new Map())

  const handleMarkAsRead = async (announcementId: string) => {
    setLoadingIds(prev => new Set(prev).add(announcementId))
    // 前回のエラー状態をクリア
    setErrorMessages(prev => {
      const next = new Map(prev)
      next.delete(announcementId)
      return next
    })

    try {
      const response = await fetch('/api/announcements/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ announcementId }),
      })

      if (response.ok) {
        setDismissedIds(prev => new Set(prev).add(announcementId))
        router.refresh()
      } else {
        // #694 Stage 6c: 事前disableをすり抜けて(ポーリング間隔中の切替等)
        // maintenance mode による503拒否を受けた場合は、サーバーの案内文言を
        // そのまま出す（UnownedDisplaySettings等と同じパターン）。
        const errorData = await response.json().catch(() => ({}))
        const maintenanceError = parseMaintenanceError(response, errorData)
        setErrorMessages(prev => new Map(prev).set(announcementId, maintenanceError?.message || t('error')))
      }
    } catch {
      setErrorMessages(prev => new Map(prev).set(announcementId, t('error')))
    } finally {
      setLoadingIds(prev => {
        const next = new Set(prev)
        next.delete(announcementId)
        return next
      })
    }
  }

  // 表示対象のお知らせ（既読済みを除外）
  const visibleAnnouncements = announcements.filter(a => !dismissedIds.has(a.id))

  if (visibleAnnouncements.length === 0) return null

  return (
    <>
      {/* スマホ幅ではページ側の余白（16px）と重なって本文が狭くなるため、
          カード内の余白は sm 未満だけ詰める（既読一覧の p-4 とも揃う）。 */}
      {visibleAnnouncements.map(announcement => (
        <div
          key={announcement.id}
          role={announcement.severity === 'critical' ? 'alert' : 'status'}
          aria-live={announcement.severity === 'critical' ? 'assertive' : 'polite'}
          className={`mb-4 rounded-xl border p-4 sm:p-6 ${severityStyles[announcement.severity]}`}
        >
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            {/* 「=====」のような区切り線や長い英数字は途中に改行できる位置が無く、
                そのままだとカードを突き抜けてページ全体を横に広げてしまう。
                wrap-anywhere は break-words と違い min-content 幅も縮めるため、
                sm 以上の横並び（flex 子要素）でも本文がボタンを押し出さない。
                overflow-wrap は継承されるので、タイトルと本文の両方に効く。 */}
            <div className="flex-1 wrap-anywhere">
              <h3 className="mb-2 text-lg font-semibold text-white">
                {announcement.title}
              </h3>
              <AutoLinkText
                text={announcement.body}
                className={`text-sm whitespace-pre-wrap ${severityTextColors[announcement.severity]}`}
              />
            </div>
            <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
              <button
                onClick={() => handleMarkAsRead(announcement.id)}
                disabled={loadingIds.has(announcement.id) || isMaintenanceBlocked}
                aria-label={`${announcement.title} - ${t('markAsRead')}`}
                title={isMaintenanceBlocked ? tMaintenance('writeDisabled') : undefined}
                className={`rounded-lg px-4 py-2 text-sm font-medium text-white transition disabled:opacity-50 disabled:cursor-not-allowed ${severityButtonStyles[announcement.severity]}`}
              >
                {loadingIds.has(announcement.id) ? t('marking') : t('markAsRead')}
              </button>
              {errorMessages.has(announcement.id) && (
                <span className="text-xs text-red-400">{errorMessages.get(announcement.id)}</span>
              )}
            </div>
          </div>
        </div>
      ))}
    </>
  )
}
