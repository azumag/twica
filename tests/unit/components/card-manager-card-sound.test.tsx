import { describe, it, expect, beforeEach, vi } from 'vitest'
import { screen, fireEvent, waitFor } from '@testing-library/react'
import { baseCard, renderCardManager } from '../../utils/card-manager-test-helpers'
import jaMessages from '../../../messages/ja.json'

vi.mock('@/lib/logger')

// Issue #809: カード編集フォームのカード単位音声。
//
// カード行は本体の RETURNING で丸ごと置き換わり、音声の列を含まない。
// そのため、設定済みのカードを開いたとき・保存したあと・配布を切り替えたあとの
// いずれでも音声が見え、解除できることを固定する。

const form = jaMessages.cardManager.form
const SOUND_URL = 'https://sounds.example.com/card.mp3'
const card = baseCard({ id: 'card-1', name: 'Coin', image_url: 'https://example.com/a.png' })

describe('CardManager card sound (Issue #809)', () => {
  let putBodies: Array<Record<string, unknown>>

  beforeEach(() => {
    vi.clearAllMocks()
    putBodies = []
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url === '/api/cards/card-1' && init?.method === 'PUT') {
          putBodies.push(JSON.parse(init.body as string))
          // 実際の応答と同じく、カード行に sound_url / sound_volume を含めない
          return Promise.resolve(
            new Response(JSON.stringify({ ...card, recalculatedCards: [card] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          )
        }
        return new Promise(() => {})
      })
    )
  })

  const openEdit = () => fireEvent.click(screen.getByRole('button', { name: '編集' }))
  const clearButton = () => screen.queryByRole('button', { name: form.cardSoundClear })
  const submit = async () => {
    const before = putBodies.length
    fireEvent.submit(document.querySelector('form') as HTMLFormElement)
    await waitFor(() => expect(putBodies.length).toBe(before + 1))
    // 保存が終わるとフォームが閉じる
    await waitFor(() => expect(document.querySelector('input[name="name"]')).toBeNull())
  }
  const render = () =>
    renderCardManager([card], {
      initialCardSounds: { 'card-1': { sound_url: SOUND_URL, sound_volume: 40 } },
    })

  it('shows the saved sound and volume on first edit, and can clear it', async () => {
    render()
    openEdit()
    expect(document.querySelector('audio')).toHaveAttribute('src', SOUND_URL)
    expect(screen.getByText('40%')).toBeInTheDocument()

    fireEvent.click(clearButton() as HTMLElement)
    await submit()
    expect(putBodies[0]).toHaveProperty('soundUrl', null)

    // 解除後に開き直しても音声なしのまま
    openEdit()
    expect(clearButton()).not.toBeInTheDocument()
  })

  it('does not send the sound when unchanged, and keeps it for the next edit', async () => {
    render()
    openEdit()
    fireEvent.change(document.querySelector('input[name="name"]') as HTMLInputElement, {
      target: { value: 'Renamed' },
    })
    await submit()
    expect(putBodies[0]).not.toHaveProperty('soundUrl')

    openEdit()
    expect(document.querySelector('audio')).toHaveAttribute('src', SOUND_URL)
  })
})
