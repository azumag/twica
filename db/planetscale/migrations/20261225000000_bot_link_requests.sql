-- migration-transaction: required
-- migration-providers: planetscale

-- チャット送信アカウントを「別のブラウザ」から連携するための一時テーブル。
--
-- 従来の連携は、配信者の TwiCa セッションと OAuth state cookie が同じブラウザに
-- 揃っている必要があり、送信用アカウントを使うには配信者の Twitch をログアウトする
-- しかなかった。配信者が発行した1回限りのリンクを別ブラウザで開き、そこで許可した
-- 結果をここへ仮置きして、配信者が元の画面でアカウント名を確認してから
-- twitch_bot_accounts へ確定する。
--
-- - streamer_id を主キーにし、配信者あたり常に1件にする。再発行すると古いリンクは無効。
-- - リンクのトークンは平文で持たず SHA-256 だけを保存する(DB の読み取りだけでは使えない)。
-- - Twitch の列は許可が終わるまで NULL。確定・取消で行ごと削除する。
--
-- 加法的変更(新規テーブルのみ)なので DB 先行で安全。旧アプリはこのテーブルを参照しない。

-- FK 追加で streamers に SHARE ROW EXCLUSIVE ロックを取る。待ちが後続の通常クエリを
-- 並ばせるのを避けるため、5秒で諦めて再実行に任せる(20261028120000 と同じ方針)。
SET LOCAL lock_timeout = '5s';

CREATE TABLE public.bot_link_requests (
  streamer_id uuid PRIMARY KEY REFERENCES public.streamers(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  twitch_user_id text,
  twitch_username text,
  twitch_display_name text,
  twitch_access_token text,
  twitch_refresh_token text,
  twitch_token_expires_at timestamptz,
  scopes text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 仮置きのアカウントは「全部ある」か「全部ない」かのどちらかだけを許す
  CONSTRAINT bot_link_requests_account_shape CHECK (
    num_nonnulls(twitch_user_id, twitch_access_token, twitch_refresh_token, twitch_token_expires_at) IN (0, 4)
  )
);

COMMENT ON TABLE public.bot_link_requests IS
  'チャット送信アカウントを別ブラウザから連携するための、配信者あたり1件の一時的な依頼。確定・取消で削除する。';
COMMENT ON COLUMN public.bot_link_requests.token_hash IS
  '連携リンクに入れたトークンの SHA-256。平文は保存しない。';

-- 権限: RLS は使わず、明示的に REVOKE / GRANT する(20261028120000 と同じ判断)。
REVOKE ALL ON TABLE public.bot_link_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.bot_link_requests TO service_role;
