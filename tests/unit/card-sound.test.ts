import { describe, expect, it } from 'vitest'
import {
  isMissingCardSoundColumnError,
  normalizeCardSoundUrl,
  normalizeCardSoundVolume,
  MAX_CARD_SOUND_URL_LENGTH,
} from '@/lib/card-sound'

describe('card-sound helpers', () => {
  describe('normalizeCardSoundVolume', () => {
    it('accepts integers in 0-100', () => {
      expect(normalizeCardSoundVolume(0)).toBe(0)
      expect(normalizeCardSoundVolume(50)).toBe(50)
      expect(normalizeCardSoundVolume(100)).toBe(100)
    })

    it('rejects out-of-range and non-integer values', () => {
      expect(normalizeCardSoundVolume(-1)).toBeNull()
      expect(normalizeCardSoundVolume(101)).toBeNull()
      expect(normalizeCardSoundVolume(50.5)).toBeNull()
      expect(normalizeCardSoundVolume('50')).toBeNull()
      expect(normalizeCardSoundVolume(null)).toBeNull()
      expect(normalizeCardSoundVolume(undefined)).toBeNull()
      expect(normalizeCardSoundVolume(NaN)).toBeNull()
    })
  })

  describe('normalizeCardSoundUrl', () => {
    it('trims and accepts bounded non-empty strings', () => {
      expect(normalizeCardSoundUrl('  https://example.com/a.mp3  ')).toBe(
        'https://example.com/a.mp3'
      )
    })

    it('rejects empty, whitespace-only, and overlong values', () => {
      expect(normalizeCardSoundUrl('')).toBeNull()
      expect(normalizeCardSoundUrl('   ')).toBeNull()
      expect(normalizeCardSoundUrl('x'.repeat(MAX_CARD_SOUND_URL_LENGTH + 1))).toBeNull()
    })

    it('rejects non-strings', () => {
      expect(normalizeCardSoundUrl(null)).toBeNull()
      expect(normalizeCardSoundUrl(undefined)).toBeNull()
      expect(normalizeCardSoundUrl(42)).toBeNull()
    })
  })

  describe('isMissingCardSoundColumnError', () => {
    it('detects the deploy-window undefined-column error for either column', () => {
      expect(
        isMissingCardSoundColumnError({
          code: '42703',
          message: 'column "sound_url" does not exist',
        })
      ).toBe(true)
      expect(
        isMissingCardSoundColumnError({
          code: '42703',
          message: 'column "sound_volume" does not exist',
        })
      ).toBe(true)
    })

    it('does not match unrelated columns or errors', () => {
      expect(
        isMissingCardSoundColumnError({
          code: '42703',
          message: 'column "other" does not exist',
        })
      ).toBe(false)
      expect(isMissingCardSoundColumnError({ code: '42P01' })).toBe(false)
      expect(isMissingCardSoundColumnError(null)).toBe(false)
      expect(isMissingCardSoundColumnError('boom')).toBe(false)
    })
  })
})
