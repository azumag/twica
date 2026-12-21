-- migration-transaction: required
-- migration-providers: planetscale

-- Issue #809: カードごとに音声を設定し、カード表示時にオーバーレイで再生するための
-- メタデータ列。音声ファイル本体は既存の /api/upload/sound と同じ R2 パイプラインに
-- 置き、ここでは公開 URL とカード単位の音量だけを保持する。
--
-- 方針（expand のみ・加法的変更）:
--   - NULL = 音声なし。表示側は NULL なら従来どおり無音で、既存カードの挙動は不変。
--   - sound_volume は 0-100 の整数パーセント。NULL = 既定音量（100% 相当）で、
--     「明示的に音量 0（ミュート）」と「未設定」を区別するため NOT NULL 既定値は置かない。
--   - アプリの Drizzle 定義では cards 本体ではなく専用の狭い定義
--     （src/lib/db/schema.ts の cardSound）に置く。cards 本体は無指定 select / insert
--     されており、列を足すと migration 未適用のデプロイ窓で 42703 になるため
--     （trade_wantable / animation_duration_ms と同じ理由）。
--   - 読み書きは src/lib/card-sound.ts が担い、デプロイ窓では読み取りは「音声なし」、
--     書き込みは他フィールドを妨げずスキップへ縮退する。

ALTER TABLE public.cards
  ADD COLUMN sound_url text,
  ADD COLUMN sound_volume integer;

COMMENT ON COLUMN public.cards.sound_url IS
  'カード表示時に再生する音声の公開 URL（R2）。NULL = 音声なし。Issue #809';
COMMENT ON COLUMN public.cards.sound_volume IS
  'カード音声の音量（0-100 の整数パーセント）。NULL = 既定音量。Issue #809';
