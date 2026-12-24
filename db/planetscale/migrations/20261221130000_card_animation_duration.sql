-- migration-transaction: required
-- migration-providers: planetscale

-- Issue #1025: GIF カードの表示時間をアニメーション 1 ループ分まで自動延長するための
-- メタデータ列。GIF アップロード時にサーバー側でバイナリを一度だけ解析し、
-- 各フレーム delay（ブラウザ実再生に揃えた正規化済み）の合計をミリ秒で保持する。
--
-- 方針（expand のみ・加法的変更）:
--   - NULL = 延長情報なし（静止画・非 GIF・解析不能・migration 前の既存カード）。
--     表示側は NULL なら従来どおり固定秒数を使うため、既存カードの挙動は不変。
--   - NOT NULL にしないのは、値が「不明」を表すからで、既定値 0 だと
--     「アニメーションだが総時間 0」と区別がつかないため。
--   - アプリの Drizzle 定義では cards 本体ではなく専用の狭い定義
--     （src/lib/db/schema.ts の cardAnimationDuration）に置く。cards 本体は
--     無指定 select / insert されており、列を足すと migration 未適用の
--     デプロイ窓で 42703 になるため（trade_wantable と同じ理由）。
--   - 読み書きは src/lib/card-animation-duration.ts が担い、デプロイ窓では
--     読み取りは「延長情報なし」、書き込みは他フィールドを妨げずスキップへ縮退する。

ALTER TABLE public.cards
  ADD COLUMN animation_duration_ms integer;

COMMENT ON COLUMN public.cards.animation_duration_ms IS
  'GIF アニメーション 1 ループ分の総再生時間（ミリ秒、フレーム delay 正規化済み）。NULL = 延長情報なし（静止画・非 GIF・解析不能）。Issue #1025';
