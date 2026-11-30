-- migration-transaction: required
-- migration-providers: planetscale
-- 複数連ガチャ（追加の引き換え）に「指定レアリティの確定排出枠」を設定できるようにする。
--
-- 例: 「10連ガチャでエピック以上が1枚確定」= draw_count=10 / guaranteed_count=1 /
--     guaranteed_rarities=["epic","legendary"]。
--
-- 追加する列（public.streamer_additional_gacha_rewards）:
--   - guaranteed_rarities JSONB   : 確定枠の対象レアリティ群（既定4種 + 配信者定義の custom_rarities）
--   - guaranteed_count    INTEGER : 確定枠の枚数（0 = 確定なし。N連の末尾 guaranteed_count 枠に適用）
--
-- 適用順序: 加法的な列追加なので DB 先行で構わない（app-first ではない）。既定値 '[]' / 0 は
-- 「確定なし」で、旧アプリの挙動と一致する。既存データのバックフィルも不要。
-- ただし旧アプリは確定列を更新しないため、保証を設定済みの行に旧アプリが
-- guaranteed_count を下回る draw_count への更新（連数を 1 に下げる場合だけでなく、
-- 確定枚数より小さい連数へ下げる場合も）を送ると下の guarantee_consistent に
-- 違反して失敗する（保証を無言で壊すより失敗させる方が安全。新アプリは同じ
-- UPDATE 内で保証を解除/切り詰めるので発生しない）。
--
-- 上限の根拠:
--   - guaranteed_rarities の要素数 54 = 既定レアリティ4種（common/rare/epic/legendary）
--     + MAX_CUSTOM_RARITIES(50)（src/lib/constants.ts の custom_rarities 上限）。
--   - guaranteed_count の上限 15 = draw_count の上限（#641）。
-- アプリ側定数 MAX_GUARANTEED_RARITIES / MAX_GUARANTEED_COUNT
-- （src/lib/validation/gacha-guarantee.ts）と必ず一致させること
-- （tests/unit/additional-reward-guarantee-migration.test.ts で検査）。
--
-- レアリティ名の存在検証（既定4種 or custom_rarities）は配信者ごとに変わる別テーブルの値に
-- 依存するため CHECK では行わず、保存時のアプリ層（POST/PUT）で行う。削除済みの
-- カスタムレアリティが残っても読み取りは壊さず、抽選側は通常プールへフォールバックする。

ALTER TABLE public.streamer_additional_gacha_rewards
  ADD COLUMN IF NOT EXISTS guaranteed_rarities JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.streamer_additional_gacha_rewards
  ADD COLUMN IF NOT EXISTS guaranteed_count INTEGER NOT NULL DEFAULT 0;

ALTER TABLE public.streamer_additional_gacha_rewards
  DROP CONSTRAINT IF EXISTS streamer_additional_gacha_rewards_guaranteed_rarities_valid;

ALTER TABLE public.streamer_additional_gacha_rewards
  ADD CONSTRAINT streamer_additional_gacha_rewards_guaranteed_rarities_valid CHECK (
    jsonb_typeof(guaranteed_rarities) = 'array'
    AND jsonb_array_length(guaranteed_rarities) <= 54
  );

ALTER TABLE public.streamer_additional_gacha_rewards
  DROP CONSTRAINT IF EXISTS streamer_additional_gacha_rewards_guaranteed_count_valid;

ALTER TABLE public.streamer_additional_gacha_rewards
  ADD CONSTRAINT streamer_additional_gacha_rewards_guaranteed_count_valid CHECK (
    guaranteed_count >= 0
    AND guaranteed_count <= 15
  );

-- 確定枠が有効（guaranteed_count > 0）なら、N連（draw_count >= 2）で、枚数が連数以下で、
-- 対象レアリティが1件以上あること。単発（draw_count = 1）に確定枠は意味を持たないため禁止する。
ALTER TABLE public.streamer_additional_gacha_rewards
  DROP CONSTRAINT IF EXISTS streamer_additional_gacha_rewards_guarantee_consistent;

ALTER TABLE public.streamer_additional_gacha_rewards
  ADD CONSTRAINT streamer_additional_gacha_rewards_guarantee_consistent CHECK (
    guaranteed_count = 0
    OR (
      draw_count >= 2
      AND guaranteed_count <= draw_count
      AND jsonb_array_length(guaranteed_rarities) > 0
    )
  );
