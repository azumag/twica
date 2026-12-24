// @vitest-environment node
// happy-dom の Request は Origin を禁止ヘッダーとして消すため、Origin 検証を node 環境で確かめる
import { readFileSync } from 'node:fs'
import { NextRequest } from 'next/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@/lib/db/client'
import { botLinkRequests } from '@/lib/db/schema'
import { exchangeCodeForTokens, getTwitchUser } from '@/lib/twitch/auth'
import { persistLinkedAccountPg } from '@/lib/twitch/linked-account-auth'
import { sha256 } from '@/lib/crypto-utils'
import { confirmBotLink, getBotLinkStatus, handleBotLinkCallback, issueBotLink } from '@/lib/twitch/bot-link'
import { GET as twitchCallback } from '@/app/api/auth/twitch/callback/route'
import { POST as start } from '@/app/api/auth/bot/link/start/route'

// 別ブラウザ用の連携リンク。リンクだけで送信アカウントが変わらないこと、使い捨てで
// あること、配信者本人のアカウントを弾くことを固定する。
vi.mock('@/lib/db/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db/client')>()),
  getDb: vi.fn(),
}))
vi.mock('@/lib/twitch/auth', () => ({
  exchangeCodeForTokens: vi.fn(),
  getTwitchUser: vi.fn(),
  isInvalidAuthorizationCodeError: vi.fn(() => false),
  getTwitchAuthUrl: vi.fn(() => 'https://id.twitch.tv/oauth2/authorize'),
}))
vi.mock('@/lib/twitch/linked-account-auth', () => ({
  persistLinkedAccountPg: vi.fn(),
  handleLinkedAccountCallback: vi.fn(),
}))
const cookieValues = vi.hoisted(() => new Map<string, string>())
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => cookieValues.has(name) ? { value: cookieValues.get(name) } : undefined,
    set: vi.fn(),
    delete: vi.fn(),
  }),
}))
vi.mock('@/lib/auth-error-handler', () => ({
  handleAuthError: vi.fn(async (_error: unknown, code: string) => new Response(code, { status: 400 })),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(async () => ({ success: true })),
  getClientIp: vi.fn(() => '127.0.0.1'),
  rateLimits: { authBotLink: 'authBotLink', authCallback: 'authCallback' },
}))
vi.mock('@/lib/url-utils', () => ({
  getBaseUrl: vi.fn(() => 'https://app.example'),
  isTrustedOrigin: (origin: string) => origin === 'https://app.example',
}))

const TOKEN = 'a'.repeat(64)
const STREAMER = { id: 'streamer-1', streamerId: 'streamer-1', twitchUserId: 'owner', name: 'Owner' }
const STORED = {
  twitch_user_id: 'bot',
  twitch_username: 'bot_login',
  twitch_display_name: 'Bot',
  twitch_access_token: 'access',
  twitch_refresh_token: 'refresh',
  twitch_token_expires_at: '2030-01-01T00:00:00.000Z',
  scopes: ['user:write:chat'],
}

function mockDb(selected: unknown[], written: unknown[] = []) {
  const calls: { op: string; table: unknown; values?: Record<string, unknown> }[] = []
  const chain = (rows: unknown[], call?: (typeof calls)[number]) => {
    const builder: Record<string, unknown> = {}
    for (const name of ['from', 'innerJoin', 'where', 'limit', 'returning', 'onConflictDoUpdate']) {
      builder[name] = () => builder
    }
    for (const name of ['set', 'values']) {
      builder[name] = (values: Record<string, unknown>) => {
        if (call) call.values = values
        return builder
      }
    }
    builder.then = (ok: never, ng: never) => Promise.resolve(rows).then(ok, ng)
    return builder
  }
  const write = (op: string) => (table: unknown) => {
    const call = { op, table }
    calls.push(call)
    return chain(written, call)
  }
  vi.mocked(getDb).mockResolvedValue({
    db: {
      select: () => chain(selected),
      insert: write('insert'),
      update: write('update'),
      delete: write('delete'),
    },
  } as never)
  return calls
}

const callback = (code: string | null = 'code') =>
  handleBotLinkCallback({ baseUrl: 'https://app.example', token: TOKEN, code, redirectUri: 'https://app.example/cb' })
const resultOf = (response: Response) =>
  new URL(response.headers.get('location')!).searchParams.get('result')

beforeEach(() => {
  vi.clearAllMocks()
  cookieValues.clear()
  vi.mocked(exchangeCodeForTokens).mockResolvedValue({
    access_token: 'access', refresh_token: 'refresh', expires_in: 3600, scope: ['user:write:chat'],
  } as never)
  vi.mocked(getTwitchUser).mockResolvedValue({ id: 'bot', login: 'bot_login', display_name: 'Bot' } as never)
  vi.mocked(persistLinkedAccountPg).mockResolvedValue(null)
})

describe('別ブラウザ用の連携リンク', () => {
  it('発行時は平文のトークンを保存せず、以前の仮置きアカウントを消す', async () => {
    const calls = mockDb([STREAMER])
    const token = await issueBotLink('owner')
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(calls[0].table).toBe(botLinkRequests)
    expect(calls[0].values).toMatchObject({
      token_hash: await sha256(token!), twitch_user_id: null, twitch_access_token: null,
    })
    expect(JSON.stringify(calls[0].values)).not.toContain(token)
  })

  it('許可されても仮置きだけで、送信アカウントは確定しない', async () => {
    const calls = mockDb([STREAMER], [{ streamer_id: 'streamer-1' }])
    expect(resultOf(await callback())).toBe('done')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ op: 'update', values: { twitch_user_id: 'bot' } })
    expect(persistLinkedAccountPg).not.toHaveBeenCalled()
  })

  it('配信者本人のアカウントは保存せずに弾く', async () => {
    const calls = mockDb([STREAMER])
    vi.mocked(getTwitchUser).mockResolvedValue({ id: 'owner' } as never)
    expect(resultOf(await callback())).toBe('same_account')
    expect(calls).toHaveLength(0)
  })

  it('期限切れ・使用済みのリンクは code を交換しない', async () => {
    mockDb([])
    expect(resultOf(await callback())).toBe('expired')
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
  })

  it('同時に許可されて後になった側は expired になる', async () => {
    mockDb([STREAMER], [])
    expect(resultOf(await callback())).toBe('expired')
  })

  it('許可画面のキャンセルと権限不足は保存しない', async () => {
    const calls = mockDb([STREAMER])
    expect(resultOf(await callback(null))).toBe('cancelled')
    vi.mocked(exchangeCodeForTokens).mockResolvedValue({ scope: [] } as never)
    expect(resultOf(await callback())).toBe('failed')
    expect(calls).toHaveLength(0)
  })

  it('状態にはログイン名を併記し、Twitch のトークンを含めない', async () => {
    mockDb([{ id: 'bot', username: 'bot_login', displayName: 'Bot' }])
    expect(await getBotLinkStatus('owner')).toEqual({
      status: 'ready', account: { id: 'bot', name: 'Bot (bot_login)' },
    })
  })

  it('確定すると仮置きを取り出して送信アカウントとして保存する', async () => {
    const calls = mockDb([STREAMER], [STORED])
    expect(await confirmBotLink('owner', 'bot')).toBe('ok')
    expect(calls[0].op).toBe('delete')
    expect(persistLinkedAccountPg).toHaveBeenCalledWith(expect.objectContaining({
      streamerTwitchUserId: 'owner',
      botUser: { id: 'bot', login: 'bot_login', display_name: 'Bot' },
    }))
  })

  it('該当する仮置きが無ければ確定しない', async () => {
    mockDb([STREAMER], [])
    expect(await confirmBotLink('owner', 'other')).toBe('not_found')
    expect(persistLinkedAccountPg).not.toHaveBeenCalled()
  })
})

describe('POST /api/auth/bot/link/start', () => {
  const request = (origin?: string) =>
    new NextRequest('https://app.example/api/auth/bot/link/start', {
      method: 'POST', body: JSON.stringify({ token: TOKEN }), headers: origin ? { origin } : {},
    })

  it('外部サイトと Origin 無しの要求を拒否する', async () => {
    mockDb([STREAMER])
    expect((await start(request('https://evil.example'))).status).toBe(403)
    expect((await start(request())).status).toBe(403)
  })

  it('state とリンクを HttpOnly Cookie で結び付ける', async () => {
    mockDb([STREAMER])
    const response = await start(request('https://app.example'))
    const { state } = await response.json()
    expect(response.cookies.get('twica_bot_link_state')).toMatchObject({
      value: `${state}.${TOKEN}`, httpOnly: true,
    })
  })

  it('無効なリンクでは始めない', async () => {
    mockDb([])
    expect((await start(request('https://app.example'))).status).toBe(410)
  })
})

describe('Twitch 共通コールバックの分岐', () => {
  const visit = (query: string) =>
    twitchCallback(new NextRequest(`https://app.example/api/auth/twitch/callback?${query}`))

  it('リンクの state と一致すればログインせずリンクの処理へ進む', async () => {
    cookieValues.set('twica_bot_link_state', `state-1.${TOKEN}`)
    mockDb([STREAMER], [{ streamer_id: 'streamer-1' }])
    const response = await visit('code=code&state=state-1')
    expect(resultOf(response)).toBe('done')
    expect(response.headers.get('set-cookie')).not.toContain('twica_session')
  })

  it('キャンセルもリンクの画面へ戻す', async () => {
    cookieValues.set('twica_bot_link_state', `state-1.${TOKEN}`)
    expect(resultOf(await visit('error=access_denied&state=state-1'))).toBe('cancelled')
  })

  it('state が違えばリンクの処理へ進まない', async () => {
    cookieValues.set('twica_bot_link_state', `state-1.${TOKEN}`)
    const response = await visit('code=code&state=other')
    expect(await response.text()).toBe('invalid_state')
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
  })
})

it('migration は一時テーブルを service_role だけに許可する', () => {
  const sql = readFileSync('db/planetscale/migrations/20261225000000_bot_link_requests.sql', 'utf8')
  expect(sql).toContain('REVOKE ALL ON TABLE public.bot_link_requests FROM PUBLIC, anon, authenticated;')
  expect(sql).toContain('ON DELETE CASCADE')
})
