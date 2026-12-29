-- migration-transaction: required
-- migration-providers: planetscale

-- idx_user_cards_user_id を削除する (twica#2218)。
--
-- public.user_cards には3つの btree がある:
--   idx_user_cards_user_id   (user_id)
--   idx_user_cards_user_card (user_id, card_id, obtained_at DESC)
--   idx_user_cards_card_id   (card_id)
-- 単列 (user_id) は複合 (user_id, card_id, ...) の最左列に完全に含まれるため、
-- user_id だけの絞り込みは複合側で同じように引ける。Planner も大きい方を選ぶ理由が
-- ないため実質的に使われず、最も熱いテーブルの書き込み増分とメモリだけを食っている。
--
-- ロック時間はインデックス削除そのものが短い (ページ解放のみ) ため問題にならないが、
-- 最も書き込みの多いテーブルなので lock_timeout を短くして失敗時は再実行に任せる。
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS public.idx_user_cards_user_id;
