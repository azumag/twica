-- migration-transaction: required
-- migration-providers: planetscale

-- 未所持カードの見せ方を、コレクションとトレードで別々に決められるようにする。
--
-- これまでトレード(通常の出品・募集・オークション)は、コレクション公開設定
-- (show_unowned_cards / show_unowned_card_name / _image)をそのまま使っていた。
--
-- 値:
--   hidden     未所持カードを出さない(欲しいカードにも選べない)
--   number     番号(#N)とレアリティだけ
--   text       名前まで
--   image_only 画像だけ(名前は番号のまま)
--   image      名前と画像
--   NULL       まだ分けていない。従来どおりコレクション公開設定に従う
--
-- NULL を「従う」にしてバックフィルしないのは、適用からアプリの切り替えまでの間に
-- 旧アプリでコレクション設定が変えられても、トレード側に古い値が残らないようにするため。
-- 新アプリは、コレクション設定を変える直前に NULL の行へその時点の見せ方を書いて固定する。
-- そのため切り替え時点では、どの配信者の見え方も変わらない。
--
-- 列追加と、NULL の間は従来と同じ結果になる関数の置き換えだけなので DB 先行で安全。

-- streamers はほぼ全リクエストが読むため、ロック待ちの DDL が後続を並ばせないよう
-- 5 秒で諦めて再実行に任せる。
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.streamers
  ADD COLUMN trade_unowned_display text
    CONSTRAINT streamers_trade_unowned_display_check
    CHECK (trade_unowned_display IN ('hidden', 'number', 'text', 'image_only', 'image'));

COMMENT ON COLUMN public.streamers.trade_unowned_display IS
  'トレード(出品・募集・オークション)で未所持カードをどこまで見せるか。hidden / number / text / image_only / image。NULL はコレクション公開設定(show_unowned_*)に従う。オファーは trade_offer_streamer_settings.card_display、交換所は交換ルールごとの設定を使う。';

-- 募集の作成・応諾で使う行の可視性。アプリの tradeUnownedRowVisibleSql() と同じ規則。
CREATE OR REPLACE FUNCTION public.trade_request_card_visible(p_user_id uuid, p_card_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.cards c
    JOIN public.streamers s ON s.id = c.streamer_id
    WHERE c.id = p_card_id
      AND c.is_active = TRUE
      AND (
        COALESCE(s.trade_unowned_display <> 'hidden', s.show_unowned_cards)
        OR EXISTS (
          SELECT 1 FROM public.user_cards uc
          WHERE uc.user_id = p_user_id AND uc.card_id = c.id
        )
      )
  )
$$;
