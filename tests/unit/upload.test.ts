import { describe, it, expect, beforeEach, vi } from 'vitest'
import { NextRequest } from 'next/server'
import { cookies } from 'next/headers'
import { POST } from '@/app/api/upload/route'
import { getSession, canUseStreamerFeatures } from '@/lib/session'
import { checkRateLimit } from '@/lib/rate-limit'
import { getFileTypeFromBuffer } from '@/lib/file-utils'
import { validateCSRFToken } from '@/lib/csrf'
import { uploadToR2WithRetry, deleteFromR2 } from '@/lib/r2-client'
import { recordBlobFile, releaseStorageReservation } from '@/lib/storage-db'
import { getStorageUsage, reserveStorageCapacity } from '@/lib/storage-usage'

// Mock dependencies
vi.mock('next/headers')
vi.mock('@/lib/session')
vi.mock('@/lib/rate-limit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/rate-limit')>()
  return {
    ...actual,
    checkRateLimit: vi.fn(),
  }
})
vi.mock('@/lib/csrf')
// Mock R2 client for upload functionality
// R2クライアントをモックしてアップロード機能をテスト
vi.mock('@/lib/r2-client', () => ({
  uploadToR2WithRetry: vi.fn(),
  deleteFromR2: vi.fn(),
}))
// Mock storage-db to avoid unmocked supabase/admin dependency
// ストレージDBをモックしてsupabase/adminの未モック依存を回避
vi.mock('@/lib/storage-db', () => ({
  recordBlobFile: vi.fn().mockResolvedValue('committed'),
  releaseStorageReservation: vi.fn().mockResolvedValue(true),
}))
// Mock storage-usage to provide the early usage check and atomic reservation (#1907)
vi.mock('@/lib/storage-usage', () => ({
  getStorageUsage: vi.fn().mockResolvedValue({
    userUsage: 0,
    globalUsage: 0,
    userLimitReached: false,
    globalLimitReached: false,
    userLimitBytes: 100 * 1024 * 1024,
    globalLimitBytes: 1000 * 1024 * 1024,
    planOverLimit: false,
  }),
  reserveStorageCapacity: vi.fn().mockResolvedValue({
    ok: true,
    reservationId: 'reservation-1',
    degraded: false,
  }),
}))

const mockCookies = vi.mocked(cookies)
const mockGetSession = vi.mocked(getSession)
const mockCanUseStreamerFeatures = vi.mocked(canUseStreamerFeatures)
const mockCheckRateLimit = vi.mocked(checkRateLimit)
const mockUploadToR2WithRetry = vi.mocked(uploadToR2WithRetry)
const mockDeleteFromR2 = vi.mocked(deleteFromR2)
const mockRecordBlobFile = vi.mocked(recordBlobFile)
const mockReleaseStorageReservation = vi.mocked(releaseStorageReservation)
const mockReserveStorageCapacity = vi.mocked(reserveStorageCapacity)
const mockGetStorageUsage = vi.mocked(getStorageUsage)
const mockValidateCSRFToken = vi.mocked(validateCSRFToken)

describe('POST /api/upload', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Mock CSRF validation to pass by default
    mockValidateCSRFToken.mockResolvedValue({ valid: true })
    // 既存テストは配信者セッションを前提としているため、デフォルトはtrueにする
    // （配信者権限なしのケースは専用テストで個別にfalseへ上書きする）
    mockCanUseStreamerFeatures.mockReturnValue(true)
    // Mock cookies to return empty store
    mockCookies.mockResolvedValue({
      get: vi.fn().mockReturnValue(undefined),
    } as unknown as Awaited<ReturnType<typeof cookies>>)
    // Mock rate limit to pass by default
    mockCheckRateLimit.mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
    })
  })

  describe('レート制限', () => {
    it('レート制限超過で 429 エラーを返す', async () => {
      mockGetSession.mockResolvedValue(null)
      mockCheckRateLimit.mockResolvedValue({
        success: false,
        limit: 10,
        remaining: 0,
        reset: Date.now() + 60000,
      })

      const formData = new FormData()
      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(429)
      const body = await response.json()
      expect(body.error).toBe('Too many requests. Please try again later.')
      // retryAfter は秒単位の小さな正の整数であること（epochミリ秒のまま返す過去のバグ #786 の回帰防止）
      expect(body.retryAfter).toBeDefined()
      expect(Number.isInteger(body.retryAfter)).toBe(true)
      expect(body.retryAfter).toBeGreaterThan(0)
      expect(body.retryAfter).toBeLessThanOrEqual(60)
    })
  })

  describe('認証なしのリクエスト', () => {
    it('401 エラーを返す', async () => {
      mockGetSession.mockResolvedValue(null)

      const formData = new FormData()
      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(401)
      const body = await response.json()
      expect(body.error).toBe('Not authenticated')
    })
  })

  describe('配信者権限のないセッション', () => {
    it('403 エラーを返す(#832: 誰でも公開R2へアップロードできる問題の修正)', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })
      mockCanUseStreamerFeatures.mockReturnValue(false)

      const imageFile = new File([createMinimalJpegBuffer()], 'test.jpg', {
        type: 'image/jpeg',
      })
      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(403)
      const body = await response.json()
      expect(body.error).toBe('Forbidden')
      expect(mockUploadToR2WithRetry).not.toHaveBeenCalled()
    })
  })

  describe('ファイルなしのリクエスト', () => {
    it('400 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      const formData = new FormData()
      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('No file selected')
    })
  })

  describe('ファイルサイズ制限', () => {
    it('1MB を超えるファイルは 400 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      const largeFile = new File([new ArrayBuffer(1 * 1024 * 1024 + 1)], 'large.jpg', {
        type: 'image/jpeg',
      })

      const formData = new FormData()
      formData.append('file', largeFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('File size exceeds the maximum allowed size')
    })
  })

  describe('ファイルタイプ検証', () => {
    it('不正なファイルタイプは 400 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      const textFile = new File(['This is text'], 'test.txt', {
        type: 'text/plain',
      })

      const formData = new FormData()
      formData.append('file', textFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('Invalid file type. Only JPEG, PNG, GIF, and WebP are allowed')
    })
  })

  describe('マジックバイト検証', () => {
    it('拡張子がJPEGだが内容がJPEGでない場合 400 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      const invalidFile = new File([Buffer.from([0x00, 0x00, 0x00])], 'fake.jpg', {
        type: 'image/jpeg',
      })

      const formData = new FormData()
      formData.append('file', invalidFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('File content does not match extension')
    })

    it('拡張子がPNGだが内容がJPEGの場合 400 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      const jpegFile = new File([createMinimalJpegBuffer()], 'fake.png', {
        type: 'image/png',
      })

      const formData = new FormData()
      formData.append('file', jpegFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.error).toBe('File content does not match extension')
    })
  })

  describe('正常な画像アップロード', () => {
    it('JPEG画像のアップロードに成功する', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      mockUploadToR2WithRetry.mockResolvedValue({
        url: 'https://blob.vercel-storage.com/test-image.jpg',
      })

      const imageFile = new File([createMinimalJpegBuffer()], 'test.jpg', {
        type: 'image/jpeg',
      })

      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.url).toBe('https://blob.vercel-storage.com/test-image.jpg')
      expect(mockUploadToR2WithRetry).toHaveBeenCalled()
      // First argument should be the filename pattern
      // Filename format: {userPrefix(8chars)}_{uniqueSuffix(UUID)}.{ext}
      // uniqueSuffixはcrypto.randomUUID()で生成する推測不能な値 (#832)
      // 第1引数はファイル名パターン
      expect(mockUploadToR2WithRetry.mock.calls[0][0]).toMatch(
        /^[a-f0-9]{8}_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/
      )
      // Second argument should be Buffer or Uint8Array-like (file contents)
      // 第2引数はファイル内容のBuffer
      const fileArg = mockUploadToR2WithRetry.mock.calls[0][1]
      expect(fileArg).toBeDefined()
      expect(fileArg.length).toBeGreaterThan(0)
      // Third argument should be the contentType (R2 upload uses contentType, not options)
      // 第3引数はcontentType（R2アップロードはoptionsではなくcontentTypeを使用）
      expect(mockUploadToR2WithRetry.mock.calls[0][2]).toBe('image/jpeg')
    })

    it('PNG画像のアップロードに成功する', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      mockUploadToR2WithRetry.mockResolvedValue({
        url: 'https://blob.vercel-storage.com/test-image.png',
      })

      const imageFile = new File([createMinimalPngBuffer()], 'test.png', {
        type: 'image/png',
      })

      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.url).toBe('https://blob.vercel-storage.com/test-image.png')
    })

    it('GIF画像のアップロードに成功する', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      mockUploadToR2WithRetry.mockResolvedValue({
        url: 'https://blob.vercel-storage.com/test-image.gif',
      })

      const imageFile = new File([createMinimalGifBuffer()], 'test.gif', {
        type: 'image/gif',
      })

      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.url).toBe('https://blob.vercel-storage.com/test-image.gif')
    })

    it('GIF89a画像（アニメーションGIF）のアップロードに成功する', async () => {
      // 回帰テスト: アニメーション GIF の主流バージョンである GIF89a が
      // マジックナンバー判定で拒否されないことを保証する。
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      mockUploadToR2WithRetry.mockResolvedValue({
        url: 'https://blob.vercel-storage.com/test-image-89a.gif',
      })

      const imageFile = new File([createMinimalGif89aBuffer()], 'test.gif', {
        type: 'image/gif',
      })

      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.url).toBe('https://blob.vercel-storage.com/test-image-89a.gif')
      expect(mockUploadToR2WithRetry).toHaveBeenCalled()
      expect(mockUploadToR2WithRetry.mock.calls[0][2]).toBe('image/gif')
    })
  })

  describe('Vercel Blob エラー時', () => {
    it('500 エラーを返す', async () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })

      mockUploadToR2WithRetry.mockRejectedValue(new Error('Vercel Blob error'))

      const imageFile = new File([createMinimalJpegBuffer()], 'test.jpg', {
        type: 'image/jpeg',
      })

      const formData = new FormData()
      formData.append('file', imageFile)

      const request = new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })

      const response = await POST(request)

      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.error).toBe('Internal server error')
    })
  })

  describe('容量制限・台帳整合 (#1896 / #1907)', () => {
    // clearAllMocks 後に予約成功・commit 成功・解放成功の正常値を確実に張り直す
    // （clearAllMocks は実装を消さないため、前テストの mockRejectedValue 漏洩も防ぐ）
    beforeEach(() => {
      mockGetStorageUsage.mockResolvedValue({
        userUsage: 0,
        globalUsage: 0,
        userLimitReached: false,
        globalLimitReached: false,
        userLimitBytes: 100 * 1024 * 1024,
        globalLimitBytes: 1000 * 1024 * 1024,
        planOverLimit: false,
      })
      mockReserveStorageCapacity.mockResolvedValue({
        ok: true,
        reservationId: 'reservation-1',
    degraded: false,
      })
      mockRecordBlobFile.mockResolvedValue('committed')
      mockReleaseStorageReservation.mockResolvedValue(true)
      mockDeleteFromR2.mockResolvedValue(undefined)
    })

    const mockStreamerSession = () => {
      mockGetSession.mockResolvedValue({
        twitchUserId: 'test-user-id',
        twitchUsername: 'test-user',
        twitchDisplayName: 'Test User',
        twitchProfileImageUrl: 'https://example.com/avatar.jpg',
        broadcasterType: '',
        expiresAt: Date.now() + 3600000,
        version: 1,
      })
    }

    const makeUploadRequest = () => {
      const formData = new FormData()
      formData.append(
        'file',
        new File([createMinimalJpegBuffer()], 'test.jpg', { type: 'image/jpeg' })
      )
      return new NextRequest('http://localhost:3000/api/upload', {
        method: 'POST',
        body: formData,
      })
    }

    it('全体上限: 予約が global_limit を返したら507で拒否しR2に保存しない', async () => {
      mockStreamerSession()
      mockReserveStorageCapacity.mockResolvedValue({ ok: false, reason: 'global_limit' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(507)
      const body = await response.json()
      expect(body.code).toBe('GLOBAL_LIMIT_REACHED')
      expect(mockUploadToR2WithRetry).not.toHaveBeenCalled()
      expect(mockRecordBlobFile).not.toHaveBeenCalled()
    })

    it('ユーザー上限: 予約が user_limit を返したら507で拒否する（追加バイト数込みの原子的判定）', async () => {
      mockStreamerSession()
      mockReserveStorageCapacity.mockResolvedValue({ ok: false, reason: 'user_limit' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(507)
      const body = await response.json()
      expect(body.code).toBe('USER_LIMIT_REACHED')
      expect(mockUploadToR2WithRetry).not.toHaveBeenCalled()
    })

    it('容量が取得不能な場合（fail-closed）も予約失敗として507で拒否する', async () => {
      mockStreamerSession()
      // reserveStorageCapacity は getStorageUsage の flags=true を
      // { ok: false, reason: 'global_limit' } に変換する。
      mockReserveStorageCapacity.mockResolvedValue({ ok: false, reason: 'global_limit' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(507)
      expect(mockUploadToR2WithRetry).not.toHaveBeenCalled()
    })

    it('早期チェックの usage を再利用して予約し、getStorageUsage は1回だけ呼ぶ', async () => {
      mockStreamerSession()
      mockUploadToR2WithRetry.mockResolvedValue({ url: 'https://r2.example.com/test.jpg' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(200)
      expect(mockGetStorageUsage).toHaveBeenCalledTimes(1)
      expect(mockReserveStorageCapacity).toHaveBeenCalledWith(
        expect.stringMatching(/^[a-f0-9]{8}$/),
        'test-user-id',
        expect.any(Number),
        expect.objectContaining({ userLimitReached: false, globalLimitReached: false }),
      )
    })

    it('早期チェックで上限到達（flags=true）なら body を読まずに507で拒否する', async () => {
      mockStreamerSession()
      mockGetStorageUsage.mockResolvedValue({
        userUsage: 0,
        globalUsage: 0,
        userLimitReached: true,
        globalLimitReached: true,
        userLimitBytes: 100 * 1024 * 1024,
        globalLimitBytes: 1000 * 1024 * 1024,
        planOverLimit: false,
      })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(507)
      expect(mockReserveStorageCapacity).not.toHaveBeenCalled()
      expect(mockUploadToR2WithRetry).not.toHaveBeenCalled()
    })

    it('台帳確定失敗時は500を返し、R2オブジェクトと予約を補償する', async () => {
      mockStreamerSession()
      mockUploadToR2WithRetry.mockResolvedValue({ url: 'https://r2.example.com/test.jpg' })
      mockRecordBlobFile.mockRejectedValue(new Error('db down'))

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(500)
      const body = await response.json()
      expect(body.code).toBe('STORAGE_LEDGER_FAILED')
      // 補償: 台帳未記録のオブジェクトがR2に残らないよう、保存直後のファイル名で削除
      expect(mockDeleteFromR2).toHaveBeenCalledTimes(1)
      expect(mockDeleteFromR2).toHaveBeenCalledWith(mockUploadToR2WithRetry.mock.calls[0][0])
      // 補償: 予約も解放する（TTL まで容量を占有しない）
      expect(mockReleaseStorageReservation).toHaveBeenCalledWith('reservation-1')
    })

    it('予約RPC未適用（degraded）でも旧経路でアップロードを継続する', async () => {
      mockStreamerSession()
      mockReserveStorageCapacity.mockResolvedValue({
        ok: true,
        reservationId: null,
        degraded: true,
      })
      mockUploadToR2WithRetry.mockResolvedValue({ url: 'https://r2.example.com/test.jpg' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(200)
      expect(mockRecordBlobFile).toHaveBeenCalledWith(
        null,
        'https://r2.example.com/test.jpg',
        expect.any(String),
        expect.any(Number),
        'r2',
      )
      expect(mockReleaseStorageReservation).not.toHaveBeenCalled()
    })

    it('予約が確定済みなら台帳失敗扱いにせずR2も予約も解放しない', async () => {
      mockStreamerSession()
      mockUploadToR2WithRetry.mockResolvedValue({ url: 'https://r2.example.com/test.jpg' })
      mockRecordBlobFile.mockResolvedValue('already_committed')

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(200)
      expect(mockDeleteFromR2).not.toHaveBeenCalled()
      expect(mockReleaseStorageReservation).not.toHaveBeenCalled()
    })

    it('R2アップロード失敗時は予約を解放する', async () => {
      mockStreamerSession()
      mockUploadToR2WithRetry.mockResolvedValue({ error: 'R2 quota exceeded' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(507)
      expect(mockRecordBlobFile).not.toHaveBeenCalled()
      expect(mockReleaseStorageReservation).toHaveBeenCalledWith('reservation-1')
    })

    it('台帳記録成功時は予約ID・URL・ユーザー・サイズ・ストレージ種別を記録する', async () => {
      mockStreamerSession()
      mockUploadToR2WithRetry.mockResolvedValue({ url: 'https://r2.example.com/test.jpg' })

      const response = await POST(makeUploadRequest())

      expect(response.status).toBe(200)
      expect(mockRecordBlobFile).toHaveBeenCalledWith(
        'reservation-1',
        'https://r2.example.com/test.jpg',
        expect.any(String),
        expect.any(Number),
        'r2'
      )
      expect(mockReleaseStorageReservation).not.toHaveBeenCalled()
    })
  })
})

function createMinimalJpegBuffer(): ArrayBuffer {
  const header = new Uint8Array([
    0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46,
    0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xFF, 0xD9
  ])
  return header.buffer
}

function createMinimalPngBuffer(): ArrayBuffer {
  const header = new Uint8Array([
    0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
    0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52
  ])
  return header.buffer
}

function createMinimalGifBuffer(): ArrayBuffer {
  // GIF87a シグネチャ
  const header = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x37, 0x61
  ])
  return header.buffer
}

function createMinimalGif89aBuffer(): ArrayBuffer {
  // GIF89a シグネチャ（アニメーション GIF などで一般的に使われるバージョン）
  const header = new Uint8Array([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61
  ])
  return header.buffer
}

function createAnimatedGifBuffer(frameDelaysCs: number[]): ArrayBuffer {
  // 最小構成の構造的に正しい GIF89a: Header + LSD + [GCE + Image] * n + Trailer。
  // 画像データはデコードされないため、パーサがブロック構造を辿れる最低限だけを置く。
  const parts: number[] = []
  parts.push(...[0x47, 0x49, 0x46, 0x38, 0x39, 0x61]) // GIF89a
  parts.push(1, 0, 1, 0, 0, 0, 0) // LSD 1x1, GCT なし
  for (const delayCs of frameDelaysCs) {
    parts.push(0x21, 0xf9, 4, 0, delayCs & 0xff, (delayCs >> 8) & 0xff, 0, 0) // GCE
    parts.push(0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0) // Image Descriptor
    parts.push(2, 2, 0x44, 0x01, 0) // LZW min code size + sub-block + terminator
  }
  parts.push(0x3b) // Trailer
  return new Uint8Array(parts).buffer
}

describe('getFileTypeFromBuffer', () => {
  it('JPEGファイルを正しく識別する', () => {
    const jpegBuffer = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46])
    expect(getFileTypeFromBuffer(jpegBuffer)).toBe('image/jpeg')
  })

  it('PNGファイルを正しく識別する', () => {
    const pngBuffer = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    expect(getFileTypeFromBuffer(pngBuffer)).toBe('image/png')
  })

  it('GIF87aファイルを正しく識別する', () => {
    const gifBuffer = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x37, 0x61])
    expect(getFileTypeFromBuffer(gifBuffer)).toBe('image/gif')
  })

  it('GIF89aファイルを正しく識別する（アニメーションGIFで一般的）', () => {
    // Regression test: 元実装は GIF87a (バイト4=0x37) のみを許容していたため、
    // 一般的に流通する GIF89a (バイト4=0x39) が application/octet-stream に
    // 落ちて拒否される致命的バグがあった。両バージョンを許容することを確認する。
    const gif89aBuffer = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
    expect(getFileTypeFromBuffer(gif89aBuffer)).toBe('image/gif')
  })

  it('GIFバージョンバイトが不正な場合は拒否する', () => {
    // 0x37/0x39 以外のバージョン文字は GIF として認めない
    const invalidGifBuffer = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x30, 0x61])
    expect(getFileTypeFromBuffer(invalidGifBuffer)).toBe('application/octet-stream')
  })

  it('WebPファイルを正しく識別する', () => {
    const webpBuffer = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50])
    expect(getFileTypeFromBuffer(webpBuffer)).toBe('image/webp')
  })

  it('不明なファイルタイプを返す', () => {
    const unknownBuffer = Buffer.from([0x00, 0x00, 0x00, 0x00])
    expect(getFileTypeFromBuffer(unknownBuffer)).toBe('application/octet-stream')
  })

  it('短いバッファを処理する', () => {
    const shortBuffer = Buffer.from([0xFF])
    expect(getFileTypeFromBuffer(shortBuffer)).toBe('application/octet-stream')
  })
})

describe('Upload API - GIF animation duration (#1025)', () => {
  function authedSession() {
    mockGetSession.mockResolvedValue({
      twitchUserId: 'test-user-id',
      twitchUsername: 'test-user',
      twitchDisplayName: 'Test User',
      twitchProfileImageUrl: 'https://example.com/avatar.jpg',
      broadcasterType: '',
      expiresAt: Date.now() + 3600000,
      version: 1,
    })
    mockUploadToR2WithRetry.mockResolvedValue({
      url: 'https://blob.vercel-storage.com/test-image.gif',
    })
  }

  async function uploadFile(file: File) {
    const formData = new FormData()
    formData.append('file', file)
    const request = new NextRequest('http://localhost:3000/api/upload', {
      method: 'POST',
      body: formData,
    })
    return POST(request)
  }

  it('アニメーションGIFのアップロードでは総再生時間をレスポンスへ返す', async () => {
    authedSession()
    // 50cs(500ms) × 3 フレーム = 1500ms
    const imageFile = new File([createAnimatedGifBuffer([50, 50, 50])], 'animated.gif', {
      type: 'image/gif',
    })
    const response = await uploadFile(imageFile)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.animationDurationMs).toBe(1500)
  })

  it('保存上限（5分）を超えるGIFでは animationDurationMs が null になる', async () => {
    authedSession()
    // 生値を返すとカード保存 API が 400 で拒否し、長い GIF のカードを保存できない。
    const imageFile = new File([createAnimatedGifBuffer([20000, 20000])], 'long.gif', {
      type: 'image/gif',
    })
    const response = await uploadFile(imageFile)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.animationDurationMs).toBeNull()
  })

  it('静止GIF（単一フレーム）では animationDurationMs が null になる', async () => {
    authedSession()
    const imageFile = new File([createAnimatedGifBuffer([50])], 'static.gif', {
      type: 'image/gif',
    })
    const response = await uploadFile(imageFile)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.animationDurationMs).toBeNull()
  })

  it('JPEGでは animationDurationMs が null になる', async () => {
    authedSession()
    const imageFile = new File([createMinimalJpegBuffer()], 'test.jpg', {
      type: 'image/jpeg',
    })
    const response = await uploadFile(imageFile)
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.animationDurationMs).toBeNull()
  })
})
