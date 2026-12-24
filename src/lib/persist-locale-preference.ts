import type { Locale } from '@/i18n/config'

/** 言語の保存を待つ上限。応答が無くても、この時間で諦めて表示言語を切り替える。 */
const PERSIST_LOCALE_TIMEOUT_MS = 3000

/**
 * Persist the locale preference on the server for streamers (browser only).
 * チャット通知は EventSub / Queue Worker がブラウザーCookieを読めず生成するため、
 * 配信者の表示言語を streamers.locale にも保存する。未ログイン・非配信者・
 * デプロイ窓では何も起きない best-effort で、失敗しても呼び出し側の処理は継続する。
 *
 * onlyIfUnset は、本人の操作ではない自動保存（ChatLocaleAutoSync）用。既に保存済みの
 * 言語を別ブラウザーの表示言語で上書きしないよう、サーバー側の UPDATE 条件で守る。
 */
export async function persistLocalePreference(
  newLocale: Locale,
  { onlyIfUnset = false }: { onlyIfUnset?: boolean } = {},
): Promise<void> {
  const body = JSON.stringify(onlyIfUnset ? { locale: newLocale, onlyIfUnset } : { locale: newLocale })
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
    // 永続化は best-effort。Cookie の更新など、呼び出し側の処理は止めない。
  } finally {
    clearTimeout(timer)
  }
}
