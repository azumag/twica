-- migration-transaction: required
-- migration-providers: planetscale

-- チャット通知の生成文言（既定テンプレート・レアリティ名・初出接尾辞・区切り文字・
-- 売り切れ文言など）を配信者のサイト言語設定（日本語 / 英語）へ追従させる。
--
-- 背景:
--   ダッシュボードの言語設定は NEXT_LOCALE Cookie に保存されるが、Twitch の
--   EventSub webhook や Queue Worker はブラウザーリクエストではないため Cookie を
--   参照できない。配信者ごとのロケールを streamers.locale に永続化し、チャット通知の
--   outbox payload へスナップショットして配送時に使う。
--
-- 適用順序:
--   加法的な列追加と additive な payload field 追記なので DB-first で安全。
--   旧アプリは locale 列を SELECT / UPDATE せず、outbox payload の未知 field
--   (streamer.locale) も無視する。新アプリは列欠落のデプロイ窓で 42703 を検知し、
--   既定 'ja' として従来どおり日本語通知を送る。
--   locale は NULL = 未同期（読み取りは 'ja' 扱い）とし、既存行は NULL のまま
--   従来挙動（日本語通知）を維持する。ログイン時の NEXT_LOCALE Cookie 取り込みや
--   明示的な言語切り替えで 'ja' / 'en' が保存された行だけを同期済みとみなす。

SET LOCAL lock_timeout = '5s';

ALTER TABLE public.streamers
  ADD COLUMN IF NOT EXISTS locale text;

ALTER TABLE public.streamers
  DROP CONSTRAINT IF EXISTS streamers_locale_valid;

ALTER TABLE public.streamers
  ADD CONSTRAINT streamers_locale_valid CHECK (locale IS NULL OR locale IN ('ja', 'en'));

COMMENT ON COLUMN public.streamers.locale IS
  'チャット通知の生成文言に使う配信者の表示言語（ja / en / NULL=未同期）。20261221120000 で追加。';

-- outbox payload の streamer スナップショットへ locale を追記する BEFORE INSERT trigger。
-- 既存の execute_gacha_transaction_with_chat_outbox を丸ごと置換せずに済ませるため、
-- snapshot_chat_outbox_pack_counts 等と同じ trigger 方式にしている。
-- 例外は外へ出さず無加工で返す（通知の付加情報よりカード付与の成功を優先する）。
CREATE OR REPLACE FUNCTION public.snapshot_chat_outbox_streamer_locale()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_streamer_id uuid;
  v_locale text;
BEGIN
  IF jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object'
     OR jsonb_typeof(NEW.payload #> '{streamer}') IS DISTINCT FROM 'object'
     OR NEW.payload #>> '{streamer,locale}' IS NOT NULL THEN
    RETURN NEW;
  END IF;

  -- payload は JSON 由来のため、uuid cast の例外を起こさないよう形を確認してから cast する。
  IF coalesce(
    (NEW.payload #>> '{streamer,id}')
      ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
    false
  ) = false THEN
    RETURN NEW;
  END IF;
  v_streamer_id := (NEW.payload #>> '{streamer,id}')::uuid;

  SELECT s.locale
    INTO v_locale
    FROM public.streamers s
   WHERE s.id = v_streamer_id;

  IF v_locale IS NOT NULL THEN
    NEW.payload := jsonb_set(
      NEW.payload,
      '{streamer,locale}',
      to_jsonb(v_locale),
      true
    );
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'snapshot_chat_outbox_streamer_locale skipped: % (SQLSTATE %)', SQLERRM, SQLSTATE;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS zz_snapshot_chat_outbox_streamer_locale
  ON public.chat_notification_outbox;
CREATE TRIGGER zz_snapshot_chat_outbox_streamer_locale
  BEFORE INSERT ON public.chat_notification_outbox
  FOR EACH ROW
  EXECUTE FUNCTION public.snapshot_chat_outbox_streamer_locale();

REVOKE ALL ON FUNCTION public.snapshot_chat_outbox_streamer_locale()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.snapshot_chat_outbox_streamer_locale()
  TO service_role;

COMMENT ON FUNCTION public.snapshot_chat_outbox_streamer_locale() IS
  'chat_notification_outbox の新規 payload に streamer.locale が無ければ streamers.locale を追記する（チャット通知の表示言語）。';
