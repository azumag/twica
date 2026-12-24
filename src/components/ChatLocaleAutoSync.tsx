'use client'

import { useEffect } from 'react'
import type { Locale } from '@/i18n/config'
import { persistLocalePreference } from '@/lib/persist-locale-preference'

/**
 * 表示言語がチャット通知用に未保存の配信者について、画面を開いた時点で保存する。
 * 描画要否（未保存かどうか）はサーバー側の DeferredChatLocaleAutoSync が判定する。
 *
 * サーバー描画中に直接 UPDATE しないのは、GET の描画で書き込むとメンテナンス中の
 * 書き込み停止（HTTP メソッド単位の遮断）を迂回してしまうため。既存の PUT を通す。
 * 失敗しても画面には影響させず、次にダッシュボードを読み込んだときに再試行される。
 */
export default function ChatLocaleAutoSync({ locale }: { locale: Locale }) {
  useEffect(() => {
    void persistLocalePreference(locale, { onlyIfUnset: true })
  }, [locale])
  return null
}
