-- migration-transaction: required
-- migration-providers: planetscale

-- お問い合わせの返信に、互いの未読を知らせるための印を付ける。
--
-- これまで運営が返信しても利用者には何も表示されず、利用者の追加返信も運営に
-- 届かなかった（GitHub Issue は最初の問い合わせだけに作られる）。
--
-- - read_by_user: 運営の返信を利用者が開いたか。未読はベルとメニューに件数で出す。
-- - operator_notified: 利用者の追加返信を運営に知らせたか（twica-error-reporter が更新）。
--
-- 問い合わせ単位の「最終既読日時」ではなくメッセージ単位にするのは、画面に出した返信
-- だけを既読にでき、開いている最中に届いた返信を取りこぼさないため。また
-- support_inquiries を更新すると updated_at トリガーが発火するが、それも避けられる。
--
-- 既定値を true で追加してから false に変えるのは、既存行を「対応済み」とみなし、
-- 過去の返信が一斉に未読・未通知として出るのを防ぐため（supabase/migrations/00072 の
-- github_issue_created と同じ手順）。
--
-- 加法的変更（列追加のみ）なので DB 先行で安全。旧アプリの INSERT は列を指定せず、
-- 既定値の false になる。

-- 待ちが後続の通常クエリを並ばせるのを避け、5秒で諦めて再実行に任せる。
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.support_inquiry_messages
  ADD COLUMN read_by_user boolean NOT NULL DEFAULT true,
  ADD COLUMN operator_notified boolean NOT NULL DEFAULT true;

ALTER TABLE public.support_inquiry_messages
  ALTER COLUMN read_by_user SET DEFAULT false,
  ALTER COLUMN operator_notified SET DEFAULT false;

COMMENT ON COLUMN public.support_inquiry_messages.read_by_user IS
  '運営の返信（sender_type = admin）を利用者が開いたか。利用者自身の行では意味を持たない。';
COMMENT ON COLUMN public.support_inquiry_messages.operator_notified IS
  '利用者の追加返信（sender_type = user）を運営に知らせたか。Cron Worker が更新する。';
