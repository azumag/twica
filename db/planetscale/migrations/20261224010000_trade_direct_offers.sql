-- migration-transaction: required
-- migration-providers: planetscale

-- トレードの「オファー」(特定の所有者への交換の申し込み)。
-- 設計: tasks/plans/trade-direct-offers.md。コード上の名前は direct offer
-- (trade_offers = 通常出品と区別するため)。
--
--   - 送り手は「欲しいカード1枚」に対し、同じ配信者の自分のカードを1〜5種(各1枚)提示する。
--   - 受け手が候補を1つ選ぶと成立する。辞退(受け手)・取消(送り手)もできる。
--   - 本体は trade_requests の mode='offer' の行、候補は trade_request_choices に置く。
--     コピーの拘束は trade_copy_locked 系が「open な trade_requests の候補」を見ているので、
--     判定関数を変えずに、出品・入札・募集・交換所のすべてと排他になる。
--
-- 互換(DB 先行・アプリのロールバック):
--   - 追加のみ。旧アプリは mode が 'choice' / 'open' の行だけを公開一覧に出すため、
--     オファーの行は一覧に出ない。旧 RPC(accept_trade_request_choice /
--     create_trade_request_proposal)も mode を検査して REQUEST_INVALID を返す。
--   - 旧アプリに戻した場合も、送り手は自分の募集一覧から cancel_trade_request で取り消せる。
--   - app-first ヘッダーは付けない(DB 先行で安全)。

-- 既存の trade_requests に ALTER TABLE を行うため、ロック待ちの DDL が後続の読み書きを
-- 並ばせないよう 5 秒で諦める(20261018030000 と同じ理由)。
SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. 設定
-- ============================================================
-- streamers / users へ列を足さず専用テーブルにする。Drizzle の共有定義に列を足すと、
-- migration 未適用の窓で初回ログインの INSERT が存在しない列を列挙して失敗するため
-- (src/lib/db/schema.ts の streamerChatLocale の注記)。行が無い = 既定値。
CREATE TABLE public.trade_offer_streamer_settings (
  streamer_id uuid PRIMARY KEY REFERENCES public.streamers(id) ON DELETE CASCADE,
  -- 配信者のオプトイン。streamers.trade_enabled も true のときだけ有効。
  enabled boolean NOT NULL DEFAULT false,
  -- 閲覧者が持っていないカードの見せ方。image = 画像・名前・レアリティ、
  -- text = 名前・レアリティ、number = 番号だけ。既定は最も狭い番号のみ。
  card_display text NOT NULL DEFAULT 'number'
    CONSTRAINT trade_offer_streamer_settings_card_display
    CHECK (card_display IN ('image', 'text', 'number')),
  -- false なら全員匿名。true でも、名前が出るのは本人が show_name を選んだ場合だけ。
  names_allowed boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.trade_offer_user_settings (
  user_id uuid PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  -- 既定は匿名。名前とアイコンの表示は本人のオプトイン。
  show_name boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER update_trade_offer_streamer_settings_updated_at
  BEFORE UPDATE ON public.trade_offer_streamer_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
CREATE TRIGGER update_trade_offer_user_settings_updated_at
  BEFORE UPDATE ON public.trade_offer_user_settings
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

COMMENT ON TABLE public.trade_offer_streamer_settings IS
  '配信者ごとのオファー設定。行が無い = 既定値(オフ・番号のみ・名前は本人の選択に従う)。';
COMMENT ON TABLE public.trade_offer_user_settings IS
  '利用者ごとのオファー設定。行が無い = 匿名。';

-- ============================================================
-- 2. trade_requests の拡張(mode='offer')
-- ============================================================
ALTER TABLE public.trade_requests
  -- 受け手。送り手と受け手だけがこの行を読める(公開一覧には出さない)。
  ADD COLUMN recipient_user_id uuid REFERENCES public.users(id) ON DELETE CASCADE,
  -- 受け手の辞退。status は送り手の取消と同じ 'cancelled' にし(拘束の解放条件を
  -- 増やさないため)、この時刻の有無で区別する。
  ADD COLUMN declined_at timestamptz;

ALTER TABLE public.trade_requests
  DROP CONSTRAINT trade_requests_mode_check,
  DROP CONSTRAINT trade_requests_mode_streamer,
  DROP CONSTRAINT trade_requests_completion,
  ADD CONSTRAINT trade_requests_mode_check CHECK (mode IN ('choice', 'open', 'offer')),
  ADD CONSTRAINT trade_requests_mode_streamer CHECK (
    (mode = 'choice' AND offered_streamer_id IS NOT NULL)
    OR (mode = 'open' AND offered_streamer_id IS NULL)
    -- オファーは1つのコレクションの中だけ
    OR (mode = 'offer' AND offered_streamer_id IS NOT NULL
        AND offered_streamer_id = wanted_streamer_id)
  ),
  ADD CONSTRAINT trade_requests_recipient CHECK (
    (mode = 'offer' AND recipient_user_id IS NOT NULL
      AND recipient_user_id <> requester_user_id)
    OR (mode <> 'offer' AND recipient_user_id IS NULL AND declined_at IS NULL)
  ),
  -- 成立しても accepted_by_user_id は書かない(受け手は recipient_user_id だけに持つ)。
  -- 旧アプリの募集詳細は「成立相手」に送り手の実名を見せるため、書いてしまうと
  -- アプリをロールバックしたときに匿名が破れる。
  ADD CONSTRAINT trade_requests_offer_anonymous CHECK (
    mode <> 'offer' OR accepted_by_user_id IS NULL
  ),
  ADD CONSTRAINT trade_requests_declined CHECK (
    declined_at IS NULL OR status = 'cancelled'
  ),
  -- 20261222120000 と同じ内容で、候補を選んで成立する mode に 'offer' を加えたもの。
  ADD CONSTRAINT trade_requests_completion CHECK (
    (
      status = 'completed'
      AND accepted_request_id IS NOT NULL
      AND accepted_user_card_id IS NOT NULL
      AND completed_at IS NOT NULL
      AND (
        (mode IN ('choice', 'offer') AND accepted_choice_position BETWEEN 1 AND 5 AND accepted_proposal_id IS NULL)
        OR (mode = 'open' AND accepted_proposal_id IS NOT NULL AND accepted_choice_position IS NULL)
      )
    )
    OR (
      status <> 'completed'
      AND accepted_by_user_id IS NULL
      AND accepted_request_id IS NULL
      AND accepted_choice_position IS NULL
      AND accepted_proposal_id IS NULL
      AND accepted_user_card_id IS NULL
      AND completed_at IS NULL
    )
  );

-- 受け取った一覧・件数バッジ・FK のカスケード走査
CREATE INDEX idx_trade_requests_recipient_user_id
  ON public.trade_requests (recipient_user_id, status);
-- 同じ相手・同じカードへの進行中のオファーは1件(RPC の事前検査の最後の防御)
CREATE UNIQUE INDEX idx_trade_requests_open_direct_offer
  ON public.trade_requests (requester_user_id, recipient_user_id, wanted_card_id)
  WHERE mode = 'offer' AND status = 'open';

-- ============================================================
-- 3. 設定ゲート(作成・応諾で共有)
-- ============================================================
-- このカードを、この配信者のオファーの「欲しいカード」に指定できるか。
-- NULL = 可。それ以外は業務エラーコード。通常出品・募集と同じ制限
-- (trade_enabled / trade_wantable / 交換対象の制限)に、オファーのオプトインを加える。
CREATE FUNCTION public.trade_direct_offer_gate(p_wanted_card_id uuid) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_card public.cards%ROWTYPE;
BEGIN
  SELECT * INTO v_card FROM public.cards WHERE id = p_wanted_card_id;
  IF NOT FOUND OR v_card.is_active IS NOT TRUE THEN
    RETURN 'WANTED_CARD_UNAVAILABLE';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.streamers s
    JOIN public.trade_offer_streamer_settings o ON o.streamer_id = s.id
    WHERE s.id = v_card.streamer_id
      AND s.trade_enabled = TRUE
      AND o.enabled = TRUE
  ) THEN
    RETURN 'TRADE_DISABLED';
  END IF;
  IF v_card.trade_wantable IS NOT TRUE THEN
    RETURN 'WANTED_CARD_NOT_WANTABLE';
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_rules r
       WHERE r.streamer_id = v_card.streamer_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_items i
       WHERE i.streamer_id = v_card.streamer_id
         AND i.wanted_card_id = p_wanted_card_id
     ) THEN
    RETURN 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED';
  END IF;
  RETURN NULL;
END;
$$;

-- ============================================================
-- 4. オファーの作成
-- ============================================================
-- create_trade_request を流用しないのは、あちらが「配信者が未所持カードを公開しているか」
-- (trade_request_card_visible)で弾くため。オファーは card_display という独自の見せ方で
-- 未所持カードを番号だけでも示すので、その条件は課さない。
CREATE FUNCTION public.create_trade_direct_offer(
  p_twitch_user_id text,
  p_recipient_user_id uuid,
  p_wanted_card_id uuid,
  p_choice_card_ids uuid[],
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_existing public.trade_requests%ROWTYPE;
  v_wanted_card public.cards%ROWTYPE;
  v_offer_id uuid;
  v_gate text;
  v_count integer;
  v_choice_count integer;
  v_copy_id uuid;
  v_copy_ids uuid[] := ARRAY[]::uuid[];
  v_pos integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_recipient_user_id IS NULL OR p_wanted_card_id IS NULL
     OR p_choice_card_ids IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  -- 送り手の users 行で作成を直列化する(create_trade_request と同じ鍵)。以降の
  -- リプレイ・上限・重複の判定は、募集の作成とも競合しない。
  PERFORM 1 FROM public.users WHERE id = v_user_id FOR NO KEY UPDATE;

  v_choice_count := cardinality(p_choice_card_ids);
  IF v_choice_count < 1 OR v_choice_count > 5
     OR (SELECT count(DISTINCT x.card_id) FROM unnest(p_choice_card_ids) AS x(card_id))
        <> v_choice_count THEN
    -- count(DISTINCT) は NULL を数えないので、NULL を含む配列もここで弾かれる。
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;

  -- 冪等リプレイ(検証より前)。内容が違う再送は拒否する。カード定義の削除で NULL に
  -- なった候補は比較できないので、件数と残っている候補だけを照合する。
  SELECT * INTO v_existing FROM public.trade_requests
  WHERE requester_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF v_existing.mode <> 'offer'
       OR v_existing.recipient_user_id <> p_recipient_user_id
       OR (v_existing.wanted_card_id IS NOT NULL AND v_existing.wanted_card_id <> p_wanted_card_id)
       OR (SELECT count(*) FROM public.trade_request_choices c WHERE c.request_id = v_existing.id)
          <> v_choice_count
       OR EXISTS (
         SELECT 1 FROM public.trade_request_choices c
         WHERE c.request_id = v_existing.id
           AND c.card_id IS NOT NULL
           AND c.card_id <> ALL (p_choice_card_ids)
       ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object('success', true, 'offerId', v_existing.id, 'idempotentReplay', true);
  END IF;

  IF p_recipient_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SELF_ACCEPT_FORBIDDEN');
  END IF;
  IF p_wanted_card_id = ANY (p_choice_card_ids) THEN
    RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
  END IF;

  -- 所有確認を有効性・設定より前に置く(未所持カードの存在を探れないようにする)。
  SELECT count(*) INTO v_count
  FROM unnest(p_choice_card_ids) AS x(card_id)
  WHERE EXISTS (
    SELECT 1 FROM public.user_cards uc
    WHERE uc.user_id = v_user_id AND uc.card_id = x.card_id
  );
  IF v_count <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  v_gate := public.trade_direct_offer_gate(p_wanted_card_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', v_gate);
  END IF;
  SELECT * INTO v_wanted_card FROM public.cards WHERE id = p_wanted_card_id;

  -- 候補はすべて、欲しいカードと同じ配信者の有効なカード。
  SELECT count(*) INTO v_count FROM public.cards c
  WHERE c.id = ANY (p_choice_card_ids) AND c.streamer_id = v_wanted_card.streamer_id;
  IF v_count <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;
  SELECT count(*) INTO v_count FROM public.cards c
  WHERE c.id = ANY (p_choice_card_ids) AND c.is_active = TRUE;
  IF v_count <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'OFFERED_CARD_INACTIVE');
  END IF;

  -- 受け手が欲しいカードの空きコピーを持っていること。受け手のコピーは拘束しないので、
  -- ここは送る時点の確認で、最終判定は応諾時に行う。
  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards uc
    WHERE uc.user_id = p_recipient_user_id
      AND uc.card_id = p_wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'RECIPIENT_NOT_HOLDING');
  END IF;

  -- 進行中の募集とオファーの合計で10件(create_trade_request の上限と同じ数え方)。
  SELECT count(*) INTO v_count FROM public.trade_requests
  WHERE requester_user_id = v_user_id AND status = 'open';
  IF v_count >= 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_LIMIT');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.trade_requests r
    WHERE r.requester_user_id = v_user_id
      AND r.recipient_user_id = p_recipient_user_id
      AND r.wanted_card_id = p_wanted_card_id
      AND r.mode = 'offer' AND r.status = 'open'
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'ALREADY_OFFERED');
  END IF;

  -- コピーの拘束: 空きコピーを id 昇順にロック → 新しい文で最古の1枚を選ぶ → 選んだ
  -- コピーを再ロックして数え直す(create_trade_request と同じ手順。ロック待ちの間に
  -- commit された出品・入札・移動を取りこぼさない)。
  PERFORM 1 FROM public.user_cards uc
  WHERE uc.user_id = v_user_id
    AND uc.card_id = ANY (p_choice_card_ids)
    AND NOT public.trade_copy_locked(uc.id)
  ORDER BY uc.id
  FOR UPDATE;

  FOR v_pos IN 1..v_choice_count LOOP
    SELECT uc.id INTO v_copy_id
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = p_choice_card_ids[v_pos]
      AND NOT public.trade_copy_locked(uc.id)
    ORDER BY uc.obtained_at ASC, uc.id ASC
    LIMIT 1;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
    END IF;
    v_copy_ids := v_copy_ids || v_copy_id;
  END LOOP;

  PERFORM 1 FROM public.user_cards uc
  WHERE uc.id = ANY (v_copy_ids)
  ORDER BY uc.id
  FOR UPDATE;
  SELECT count(*) INTO v_count FROM public.user_cards uc
  WHERE uc.id = ANY (v_copy_ids)
    AND uc.user_id = v_user_id
    AND NOT public.trade_copy_locked(uc.id);
  IF v_count <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  INSERT INTO public.trade_requests (
    requester_user_id, recipient_user_id, wanted_card_id, wanted_streamer_id,
    wanted_card_snapshot, mode, offered_streamer_id, request_id
  ) VALUES (
    v_user_id, p_recipient_user_id, v_wanted_card.id, v_wanted_card.streamer_id,
    jsonb_build_object('name', v_wanted_card.name, 'rarity', v_wanted_card.rarity, 'imageUrl', v_wanted_card.image_url),
    'offer', v_wanted_card.streamer_id, p_request_id
  ) RETURNING id INTO v_offer_id;

  INSERT INTO public.trade_request_choices (
    request_id, position, user_card_id, card_id, streamer_id, card_snapshot, quantity
  )
  SELECT
    v_offer_id, x.pos::smallint, v_copy_ids[x.pos], c.id, c.streamer_id,
    jsonb_build_object('name', c.name, 'rarity', c.rarity, 'imageUrl', c.image_url), 1
  FROM unnest(p_choice_card_ids) WITH ORDINALITY AS x(card_id, pos)
  JOIN public.cards c ON c.id = x.card_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> v_choice_count THEN
    RAISE EXCEPTION 'TRADE_DIRECT_OFFER_CHOICE_INSERT_MISMATCH';
  END IF;

  RETURN jsonb_build_object('success', true, 'offerId', v_offer_id, 'idempotentReplay', false);
END;
$$;

-- ============================================================
-- 5. 成立(受け手が候補を1つ選ぶ)
-- ============================================================
-- ロック順は accept_trade_request_choice と同じ(trade_requests 行 → user_cards を id 昇順)。
-- trade_offers に完了履歴を作らない点だけが意図的に違う: 既存の履歴画面は相手の名前を
-- 表示するため、行を作ると匿名が破れる。オファーの履歴は trade_requests から出す。
CREATE FUNCTION public.accept_trade_direct_offer(
  p_twitch_user_id text,
  p_offer_id uuid,
  p_request_id uuid,
  p_chosen_position smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_offer public.trade_requests%ROWTYPE;
  v_choice public.trade_request_choices%ROWTYPE;
  v_gate text;
  v_lock_ids uuid[];
  v_payer_id uuid;
  v_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_offer_id IS NULL OR p_request_id IS NULL
     OR p_chosen_position IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT * INTO v_offer FROM public.trade_requests WHERE id = p_offer_id FOR UPDATE;
  -- 受け手以外には存在自体を知らせない(オファーは当事者2人だけのもの)。
  IF NOT FOUND OR v_offer.mode <> 'offer' OR v_offer.recipient_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;

  -- 冪等リプレイ(検証より前)。
  IF v_offer.status = 'completed' AND v_offer.accepted_request_id = p_request_id THEN
    IF v_offer.accepted_choice_position <> p_chosen_position THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object('success', true, 'offerId', v_offer.id, 'idempotentReplay', true);
  END IF;
  IF v_offer.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;

  IF v_offer.wanted_card_id IS NULL THEN
    -- カード定義が削除された。二度と成立しないので閉じて、候補の拘束を解く。
    UPDATE public.trade_requests SET status = 'cancelled' WHERE id = v_offer.id;
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  v_gate := public.trade_direct_offer_gate(v_offer.wanted_card_id);
  IF v_gate IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', v_gate);
  END IF;

  SELECT * INTO v_choice FROM public.trade_request_choices
  WHERE request_id = v_offer.id AND position = p_chosen_position;
  IF NOT FOUND OR v_choice.card_id IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM public.cards c WHERE c.id = v_choice.card_id AND c.is_active = TRUE
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 選ばれた候補と、受け手の欲しいカードの空きコピーを、1つの文で id 昇順にロックする。
  SELECT array_agg(t.id) INTO v_lock_ids
  FROM (
    SELECT v_choice.user_card_id AS id
    UNION
    SELECT uc.id FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_offer.wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
  ) AS t;
  PERFORM 1 FROM public.user_cards WHERE id = ANY (v_lock_ids) ORDER BY id FOR UPDATE;

  -- ロック後の新しい文で、候補が送り手の所有のままで、このオファー以外に使われて
  -- いないことを確かめる。
  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards uc
    WHERE uc.id = v_choice.user_card_id
      AND uc.user_id = v_offer.requester_user_id
      AND uc.card_id = v_choice.card_id
      AND NOT public.trade_copy_locked_excluding(
        uc.id, NULL::uuid, NULL::uuid, NULL::uuid, v_offer.id, NULL::uuid
      )
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 渡すコピーは、ロック済みの中から最古の1枚(ロック外のコピーは選ばない)。
  SELECT uc.id INTO v_payer_id
  FROM public.user_cards uc
  WHERE uc.id = ANY (v_lock_ids)
    AND uc.user_id = v_user_id
    AND uc.card_id = v_offer.wanted_card_id
    AND NOT public.trade_copy_locked(uc.id)
  ORDER BY uc.obtained_at ASC, uc.id ASC
  LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  UPDATE public.user_cards SET user_id = v_offer.requester_user_id, obtained_at = now()
  WHERE id = v_payer_id AND user_id = v_user_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'TRADE_DIRECT_OFFER_PAYER_TRANSFER_MISMATCH';
  END IF;
  UPDATE public.user_cards SET user_id = v_user_id, obtained_at = now()
  WHERE id = v_choice.user_card_id AND user_id = v_offer.requester_user_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'TRADE_DIRECT_OFFER_CHOICE_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.trade_requests SET
    status = 'completed',
    accepted_request_id = p_request_id,
    accepted_choice_position = p_chosen_position,
    accepted_user_card_id = v_payer_id,
    completed_at = now()
  WHERE id = v_offer.id;

  RETURN jsonb_build_object('success', true, 'offerId', v_offer.id, 'idempotentReplay', false);
END;
$$;

-- ============================================================
-- 6. 辞退(受け手)
-- ============================================================
-- 送り手の取消は既存の cancel_trade_request を使う(所有者検査と open 検査が同じ)。
-- 辞退は配信者設定がオフでもできる(送り手の候補を解放するだけのため)。
CREATE FUNCTION public.decline_trade_direct_offer(
  p_twitch_user_id text,
  p_offer_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_offer public.trade_requests%ROWTYPE;
BEGIN
  IF p_twitch_user_id IS NULL OR p_offer_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;
  SELECT * INTO v_offer FROM public.trade_requests WHERE id = p_offer_id FOR UPDATE;
  IF NOT FOUND OR v_offer.mode <> 'offer' OR v_offer.recipient_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;
  -- 再送は成功扱い(二度押し・通信断のあとの再試行)。
  IF v_offer.declined_at IS NOT NULL THEN
    RETURN jsonb_build_object('success', true, 'offerId', v_offer.id, 'idempotentReplay', true);
  END IF;
  IF v_offer.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;
  UPDATE public.trade_requests SET status = 'cancelled', declined_at = now()
  WHERE id = v_offer.id;
  RETURN jsonb_build_object('success', true, 'offerId', v_offer.id, 'idempotentReplay', false);
END;
$$;

-- ============================================================
-- 7. 権限(既存トレード RPC と同じ)
-- ============================================================
REVOKE ALL ON TABLE public.trade_offer_streamer_settings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.trade_offer_user_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_offer_streamer_settings TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_offer_user_settings TO service_role;

REVOKE ALL ON FUNCTION public.trade_direct_offer_gate(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_direct_offer_gate(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_direct_offer(text, uuid, uuid, uuid[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_direct_offer(text, uuid, uuid, uuid[], uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_direct_offer(text, uuid, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_direct_offer(text, uuid, uuid, smallint) TO service_role;
REVOKE ALL ON FUNCTION public.decline_trade_direct_offer(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.decline_trade_direct_offer(text, uuid) TO service_role;
