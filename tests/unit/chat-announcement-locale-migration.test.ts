import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const migration = readFileSync(
  resolve(process.cwd(), 'db/planetscale/migrations/20261221120000_add_streamer_chat_locale.sql'),
  'utf8',
)

describe('streamer chat locale migration (20261221120000)', () => {
  it('PlanetScale の加法的 migration として宣言し、未同期 NULL を許す locale 列と CHECK を追加する', () => {
    expect(migration).toMatch(/^-- migration-transaction: required\n-- migration-providers: planetscale/)
    expect(migration).toContain('ADD COLUMN IF NOT EXISTS locale text;')
    expect(migration).not.toContain('locale text NOT NULL DEFAULT')
    expect(migration).toContain("CHECK (locale IS NULL OR locale IN ('ja', 'en'))")
  })

  it('outbox payload の streamer スナップショットへ locale を追記する trigger を追加する', () => {
    expect(migration).toContain('CREATE OR REPLACE FUNCTION public.snapshot_chat_outbox_streamer_locale()')
    expect(migration).toContain('CREATE TRIGGER zz_snapshot_chat_outbox_streamer_locale')
    expect(migration).toContain("'{streamer,locale}'")
    expect(migration).toContain('FROM public.streamers s')
    expect(migration).toContain('EXCEPTION WHEN OTHERS')
  })
})
