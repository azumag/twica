-- migration-transaction: required
-- migration-providers: planetscale

-- 候補つき出品（trade_requests の mode='choice'）で、欲しいカードも複数挙げられるようにする。
-- 応じる人は、欲しいカードのうち1種類を1枚渡す（OR。全部を渡すのではない）。
--
-- 保存の形:
--   - 1種類目は従来どおり trade_requests.wanted_card_id、2種類目以降（最大4種類）だけを
--     trade_request_wanted_options に置く。欲しいカードが1種類の行は1バイトも変わらない。
--   - 欲しいカードは全部同じ配信者（渡す候補と同じ制限）。配信者単位のゲートと索引が
--     trade_requests.wanted_streamer_id の1列だけで判定できる状態を保つため。
--
-- 互換（DB 先行・アプリのロールバック）:
--   - 追加のみ。旧アプリには1種類目だけを欲しい出品に見え、そのまま旧4引数 RPC で
--     応諾できる（出品者が欲しいと言ったカードなので不利にならない）。旧4引数版は
--     シグネチャを変えず、位置1のカード削除時に残りの選択肢があればキャンセルしない
--     分岐だけを追加する（新しい表の行は旧アプリでは作られない）。
--   - app-first ヘッダーは付けない（DB 先行で安全）。

SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. テーブル
-- ============================================================
CREATE TABLE public.trade_request_wanted_options (
  request_id uuid NOT NULL REFERENCES public.trade_requests(id) ON DELETE CASCADE,
  -- 1 は trade_requests.wanted_card_id が表すので、ここは 2 から始まる。
  position smallint NOT NULL CHECK (position BETWEEN 2 AND 5),
  -- カード定義が削除されたら NULL。残りの欲しいカードで出品は続けられる。
  card_id uuid REFERENCES public.cards(id) ON DELETE SET NULL,
  card_snapshot jsonb NOT NULL,
  PRIMARY KEY (request_id, position),
  CONSTRAINT trade_request_wanted_options_card_unique UNIQUE (request_id, card_id)
);

CREATE INDEX idx_trade_request_wanted_options_card_id
  ON public.trade_request_wanted_options (card_id);

-- ============================================================
-- 2. 作成
-- ============================================================
-- 1種類目と渡す候補の検証・コピー拘束は create_trade_request に任せ、2種類目以降の
-- 欲しいカードの検証と保存だけを足す。
CREATE FUNCTION public.create_trade_request_multi_wanted(
  p_twitch_user_id text,
  p_wanted_card_ids uuid[],
  p_choice_card_ids uuid[],
  p_choice_quantities smallint[],
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_existing public.trade_requests%ROWTYPE;
  v_wanted_count integer;
  v_wanted_streamer_id uuid;
  v_choice_streamer_id uuid;
  v_card public.cards%ROWTYPE;
  v_result jsonb;
  v_pos integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  v_wanted_count := coalesce(cardinality(p_wanted_card_ids), 0);
  -- 提案募集（候補なし）は、提案者が渡すカードを1種類に固定しているので対象外。
  IF v_wanted_count NOT BETWEEN 2 AND 5
     OR coalesce(cardinality(p_choice_card_ids), 0) = 0
     OR (SELECT count(DISTINCT w.card_id) FROM unnest(p_wanted_card_ids) AS w(card_id))
       <> v_wanted_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;
  -- create_trade_request と同じ行で作成を直列化する。並行する同じ request_id の再送は
  -- ここで待ち、先行の commit 後に下の冪等リプレイへ入る。
  PERFORM 1 FROM public.users WHERE id = v_user_id FOR NO KEY UPDATE;

  -- 冪等リプレイ（検証より前）。応諾は1種類目と選ばれたカードを入れ替えるため（下の
  -- 応諾 RPC）、欲しいカードは順序ではなく集合で照合する。削除済み（NULL）は比較しない。
  SELECT * INTO v_existing FROM public.trade_requests
  WHERE requester_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF NOT public.trade_request_create_matches(
         v_existing.id, v_existing.wanted_card_id, 'choice', p_choice_card_ids, p_choice_quantities
       )
       OR (SELECT count(*) + 1 FROM public.trade_request_wanted_options o
           WHERE o.request_id = v_existing.id) <> v_wanted_count
       OR (v_existing.wanted_card_id IS NOT NULL
           AND v_existing.wanted_card_id <> ALL(p_wanted_card_ids))
       OR EXISTS (
         SELECT 1 FROM public.trade_request_wanted_options o
         WHERE o.request_id = v_existing.id
           AND o.card_id IS NOT NULL
           AND o.card_id <> ALL(p_wanted_card_ids)
       ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'request', to_jsonb(v_existing),
      'choices', public.trade_request_choices_json(v_existing.id),
      'idempotentReplay', true
    );
  END IF;

  IF p_wanted_card_ids && p_choice_card_ids THEN
    RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
  END IF;

  -- 候補カードの所有確認を、欲しいカードの有効性・配信者・allowlist より前に置く
  -- （未所持の候補で設定を探れないようにする。create_trade_request と同じ順）。
  IF EXISTS (
    SELECT 1
    FROM unnest(p_choice_card_ids) AS c(card_id)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.user_cards uc
      WHERE uc.user_id = v_user_id AND uc.card_id = c.card_id
    )
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  -- 欲しいカードの検証。書き込みより前に済ませ、失敗時に何も残さない。可視性を最初に
  -- 全種類について見て、閲覧できないカードの配信者や設定を推測できないようにする。
  FOR v_pos IN 1..v_wanted_count LOOP
    IF NOT public.trade_request_card_visible(v_user_id, p_wanted_card_ids[v_pos]) THEN
      RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
    END IF;
  END LOOP;
  SELECT streamer_id INTO v_wanted_streamer_id FROM public.cards WHERE id = p_wanted_card_ids[1];
  SELECT streamer_id INTO v_choice_streamer_id FROM public.cards WHERE id = p_choice_card_ids[1];
  FOR v_pos IN 2..v_wanted_count LOOP
    SELECT * INTO v_card FROM public.cards WHERE id = p_wanted_card_ids[v_pos];
    IF v_card.streamer_id IS DISTINCT FROM v_wanted_streamer_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
    END IF;
    IF v_card.trade_wantable IS NOT TRUE THEN
      RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
    END IF;
    IF EXISTS (
         SELECT 1 FROM public.trade_wanted_allowlist_rules r
         WHERE r.streamer_id = v_choice_streamer_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.trade_wanted_allowlist_items i
         WHERE i.streamer_id = v_choice_streamer_id
           AND i.wanted_card_id = v_card.id
       ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
    END IF;
  END LOOP;

  v_result := public.create_trade_request(
    p_twitch_user_id, p_wanted_card_ids[1], p_choice_card_ids, p_choice_quantities, p_request_id
  );
  IF (v_result->>'success')::boolean IS NOT TRUE THEN
    RETURN v_result;
  END IF;

  INSERT INTO public.trade_request_wanted_options (request_id, position, card_id, card_snapshot)
  SELECT
    (v_result->'request'->>'id')::uuid, w.position, c.id,
    jsonb_build_object('name', c.name, 'rarity', c.rarity, 'imageUrl', c.image_url)
  FROM unnest(p_wanted_card_ids) WITH ORDINALITY AS w(card_id, position)
  JOIN public.cards c ON c.id = w.card_id
  WHERE w.position > 1;
  GET DIAGNOSTICS v_pos = ROW_COUNT;
  IF v_pos <> v_wanted_count - 1 THEN
    -- 検証後にカードが消えた場合。例外で出品ごと取り消す。
    RAISE EXCEPTION 'TRADE_REQUEST_WANTED_INSERT_MISMATCH';
  END IF;

  RETURN v_result;
END;
$$;

-- ============================================================
-- 3. 応諾（渡すカードを指定）
-- ============================================================
-- 選ばれた欲しいカードを1種類目と入れ替えてから、既存の応諾 RPC を呼ぶ。所有・拘束・
-- ゲートの検証、所有権の移転、履歴行の作成を既存の実装1か所に保つため、複製しない。
-- 応諾が業務エラーを返したら、サブトランザクションごと戻して入れ替えを残さない。
CREATE FUNCTION public.accept_trade_request_choice(
  p_twitch_user_id text,
  p_trade_request_id uuid,
  p_request_id uuid,
  p_chosen_position smallint,
  p_given_card_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_option public.trade_request_wanted_options%ROWTYPE;
  v_has_options boolean;
  v_result jsonb;
BEGIN
  IF p_given_card_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  SELECT * INTO v_request FROM public.trade_requests
  WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;

  -- 成立後の wanted_card_id は実際に渡されたカード。同じ冪等キーで別のカードを指定した
  -- 再送は、成功として返さない（渡す候補の位置が違う場合と同じ扱い）。
  IF v_request.status = 'completed'
     AND v_request.accepted_request_id = p_request_id
     AND v_request.wanted_card_id <> p_given_card_id
     AND v_request.accepted_by_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
  END IF;

  -- 進行中でない出品のエラーと冪等リプレイは、既存の応諾へ任せる。
  IF v_request.status <> 'open' THEN
    RETURN public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
  END IF;

  v_has_options := EXISTS (
    SELECT 1 FROM public.trade_request_wanted_options o
    WHERE o.request_id = v_request.id
  );
  -- 単一募集で位置1のカードが削除済みの場合は、従来の4引数版のキャンセル挙動に任せる。
  IF NOT v_has_options AND v_request.wanted_card_id IS NULL THEN
    RETURN public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
  END IF;

  -- 5引数経路では、単一・複数どちらの募集でも、指定カードの選択可否を option の
  -- 所属と独立に検証する。option 外・非表示・未所持・wantable/allowlist/ゲート
  -- 不適合をすべて同じ REQUEST_INVALID にそろえ、応答差から option の有無を
  -- 探れないようにする。
  IF NOT public.trade_request_card_visible(v_user_id, p_given_card_id)
     OR NOT EXISTS (
       SELECT 1
       FROM public.cards c
       JOIN public.streamers ws ON ws.id = c.streamer_id
       JOIN public.streamers os ON os.id = v_request.offered_streamer_id
       WHERE c.id = p_given_card_id
         AND c.is_active = TRUE
         AND c.trade_wantable IS TRUE
         AND ws.trade_enabled = TRUE
         AND os.trade_enabled = TRUE
         AND (
           v_request.offered_streamer_id = ws.id
           OR (
             ws.cross_channel_trade_enabled = TRUE
             AND os.cross_channel_trade_enabled = TRUE
           )
         )
     )
     OR (
       EXISTS (
         SELECT 1 FROM public.trade_wanted_allowlist_rules r
         WHERE r.streamer_id = v_request.offered_streamer_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM public.trade_wanted_allowlist_items i
         WHERE i.streamer_id = v_request.offered_streamer_id
           AND i.wanted_card_id = p_given_card_id
       )
     )
     OR NOT EXISTS (
       SELECT 1 FROM public.user_cards uc
       WHERE uc.user_id = v_user_id
         AND uc.card_id = p_given_card_id
         AND NOT public.trade_copy_locked(uc.id)
     )
  THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 単一募集は、指定カードが位置1と一致しなければならない（4引数版は指定値を見ない）。
  IF NOT v_has_options THEN
    IF v_request.wanted_card_id IS DISTINCT FROM p_given_card_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
    END IF;
    RETURN public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
  END IF;

  -- 1種類目（trade_requests.wanted_card_id）を指定した場合は既存の応諾のまま。
  IF v_request.wanted_card_id = p_given_card_id THEN
    RETURN public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
  END IF;

  -- カード削除との競合で stale な card_id を書かないよう、option 行をロックしてから読む。
  SELECT * INTO v_option FROM public.trade_request_wanted_options
  WHERE request_id = v_request.id AND card_id = p_given_card_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  BEGIN
    UPDATE public.trade_request_wanted_options
    SET card_id = v_request.wanted_card_id, card_snapshot = v_request.wanted_card_snapshot
    WHERE request_id = v_request.id AND position = v_option.position;
    UPDATE public.trade_requests
    SET wanted_card_id = v_option.card_id, wanted_card_snapshot = v_option.card_snapshot
    WHERE id = v_request.id;

    v_result := public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
    IF (v_result->>'success')::boolean IS NOT TRUE THEN
      RAISE EXCEPTION USING ERRCODE = 'TWR01', MESSAGE = 'TRADE_REQUEST_ACCEPT_REJECTED';
    END IF;
  EXCEPTION
    -- 自分で投げた印だけを受ける。デッドロック等はそのまま呼び出し元へ伝える。
    WHEN SQLSTATE 'TWR01' THEN
      NULL;
  END;
  RETURN v_result;
END;
$$;

-- ============================================================
-- 3-2. 既存4引数版の互換修正
-- ============================================================
-- シグネチャと既存の挙動は変えない。欲しいカードを複数挙げた出品（新しい表の行は
-- 旧アプリでは作られない）で、位置1のカード定義だけが削除された場合に、残りの
-- 選択肢があるのに募集をキャンセルしてしまう分岐だけを止める。
CREATE OR REPLACE FUNCTION public.accept_trade_request_choice(
  p_twitch_user_id text,
  p_trade_request_id uuid,
  p_request_id uuid,
  p_chosen_position smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_choice public.trade_request_choices%ROWTYPE;
  v_choice_card public.cards%ROWTYPE;
  v_wanted_card public.cards%ROWTYPE;
  v_wanted_streamer public.streamers%ROWTYPE;
  v_choice_streamer public.streamers%ROWTYPE;
  v_history public.trade_offers%ROWTYPE;
  v_history_offer_id uuid;
  v_lock_ids uuid[];
  v_choice_copy_ids uuid[];
  v_extra_ids uuid[];
  v_payer_ids uuid[];
  v_choice_locked_count integer;
  v_payer_locked_count integer;
  v_payer_update_count integer;
  v_choice_update_count integer;
  v_history_extra_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_request_id IS NULL OR p_request_id IS NULL
     OR p_chosen_position IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  SELECT * INTO v_request FROM public.trade_requests
  WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;

  -- 冪等リプレイ（可視性・ゲートより前）。
  IF v_request.status = 'completed'
     AND v_request.accepted_by_user_id = v_user_id
     AND v_request.accepted_request_id = p_request_id THEN
    IF v_request.mode <> 'choice'
       OR v_request.accepted_choice_position IS DISTINCT FROM p_chosen_position THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    SELECT * INTO v_history FROM public.trade_offers
    WHERE accepted_request_id = p_request_id
      AND offerer_user_id = v_request.requester_user_id
      AND status = 'completed'
    ORDER BY completed_at DESC LIMIT 1;
    RETURN jsonb_build_object(
      'success', true,
      'tradeRequestId', v_request.id,
      -- 応諾者（呼び出し元）視点: 受け取るのは選ばれた候補、渡すのは募集の欲しいカード A。
      'receivedCardSnapshot', v_history.offered_card_snapshot,
      'givenCardSnapshot', coalesce(v_history.wanted_card_snapshot, v_request.wanted_card_snapshot),
      'receivedCardId', v_history.offered_card_id,
      'givenCardId', coalesce(v_history.wanted_card_id, v_request.wanted_card_id),
      'receivedQuantity', coalesce(v_history.offered_quantity, 1),
      'givenQuantity', 1,
      'receivedUserCardId', v_history.offered_user_card_id,
      'givenUserCardId', v_history.accepted_user_card_id,
      'idempotentReplay', true
    );
  END IF;

  IF v_request.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;
  IF v_request.mode <> 'choice' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  IF v_request.requester_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SELF_ACCEPT_FORBIDDEN');
  END IF;

  -- A の定義が削除済みなら募集を閉じる。ただし欲しいカードを複数挙げた出品で、
  -- 位置1以外の選択肢が残っている場合はキャンセルしない（新しい5引数版は残りを選んで応諾できる）。
  IF v_request.wanted_card_id IS NULL THEN
    IF EXISTS (
      SELECT 1 FROM public.trade_request_wanted_options o
      WHERE o.request_id = v_request.id AND o.card_id IS NOT NULL
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
    END IF;
    UPDATE public.trade_requests SET status = 'cancelled', updated_at = now()
    WHERE id = v_request.id;
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  SELECT * INTO v_wanted_card FROM public.cards WHERE id = v_request.wanted_card_id;
  IF NOT FOUND OR v_wanted_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  IF v_wanted_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;
  SELECT * INTO v_wanted_streamer FROM public.streamers WHERE id = v_wanted_card.streamer_id;
  IF NOT FOUND OR coalesce(v_wanted_streamer.trade_enabled, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  SELECT * INTO v_choice_streamer FROM public.streamers WHERE id = v_request.offered_streamer_id;
  IF NOT FOUND OR coalesce(v_choice_streamer.trade_enabled, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF v_request.offered_streamer_id <> v_wanted_card.streamer_id
     AND (
       coalesce(v_choice_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
       OR coalesce(v_wanted_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_rules r
       WHERE r.streamer_id = v_request.offered_streamer_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_items i
       WHERE i.streamer_id = v_request.offered_streamer_id
         AND i.wanted_card_id = v_request.wanted_card_id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  -- 公開条件: 全候補が存在・active で応諾者から可視であること。
  IF EXISTS (
    SELECT 1
    FROM public.trade_request_choices c
    WHERE c.request_id = v_request.id
      AND (
        c.card_id IS NULL
        OR NOT public.trade_request_card_visible(v_user_id, c.card_id)
      )
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  SELECT * INTO v_choice FROM public.trade_request_choices
  WHERE request_id = v_request.id AND position = p_chosen_position;
  IF NOT FOUND OR v_choice.card_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  SELECT * INTO v_choice_card FROM public.cards WHERE id = v_choice.card_id;
  IF NOT FOUND OR v_choice_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 選ばれた候補の全コピー（代表 + 追加）を集める。
  SELECT array_agg(ce.user_card_id ORDER BY ce.user_card_id)
  INTO v_extra_ids
  FROM public.trade_request_choice_extra_copies ce
  WHERE ce.request_id = v_request.id AND ce.position = p_chosen_position;
  v_choice_copy_ids := ARRAY[v_choice.user_card_id] || coalesce(v_extra_ids, ARRAY[]::uuid[]);
  IF cardinality(v_choice_copy_ids) <> v_choice.quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 選ばれた候補の全コピー + 応諾者の A 空きコピー候補を id 昇順で1文ロック。
  SELECT array_agg(lock_target.id) INTO v_lock_ids
  FROM (
    SELECT chosen.id
    FROM unnest(v_choice_copy_ids) AS chosen(id)
    UNION
    SELECT uc.id
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_request.wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
  ) AS lock_target;

  PERFORM 1
  FROM public.user_cards
  WHERE id = ANY(v_lock_ids)
  ORDER BY id
  FOR UPDATE;

  -- 選ばれた候補の全コピーが募集主所有で、この募集以外に拘束されていないこと。
  SELECT count(*) INTO v_choice_locked_count
  FROM public.user_cards uc
  WHERE uc.id = ANY(v_choice_copy_ids)
    AND uc.user_id = v_request.requester_user_id
    AND NOT public.trade_copy_locked_excluding(
      uc.id, NULL::uuid, NULL::uuid, NULL::uuid, v_request.id, NULL::uuid
    );
  IF v_choice_locked_count <> v_choice.quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 応諾者の A コピーを最古の1枚選定し、再ロック・再確認。
  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
  INTO v_payer_ids
  FROM (
    SELECT uc.id, uc.obtained_at
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_request.wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
    ORDER BY uc.obtained_at ASC, uc.id ASC
    LIMIT 1
  ) AS candidate;

  IF coalesce(cardinality(v_payer_ids), 0) < 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  PERFORM 1
  FROM public.user_cards
  WHERE id = ANY(v_payer_ids) AND user_id = v_user_id
  ORDER BY id
  FOR UPDATE;

  SELECT count(*) INTO v_payer_locked_count
  FROM public.user_cards
  WHERE id = ANY(v_payer_ids)
    AND user_id = v_user_id
    AND NOT public.trade_copy_locked(id);
  IF v_payer_locked_count <> 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  -- 所有権移転: A 1枚（応諾者→募集主）、選ばれた候補の全コピー（募集主→応諾者）。
  UPDATE public.user_cards
  SET user_id = v_request.requester_user_id, obtained_at = now()
  WHERE id = v_payer_ids[1] AND user_id = v_user_id;
  GET DIAGNOSTICS v_payer_update_count = ROW_COUNT;
  IF v_payer_update_count <> 1 THEN
    RAISE EXCEPTION 'TRADE_REQUEST_PAYER_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.user_cards
  SET user_id = v_user_id, obtained_at = now()
  WHERE id = ANY(v_choice_copy_ids) AND user_id = v_request.requester_user_id;
  GET DIAGNOSTICS v_choice_update_count = ROW_COUNT;
  IF v_choice_update_count <> v_choice.quantity THEN
    RAISE EXCEPTION 'TRADE_REQUEST_CHOICE_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.trade_requests SET
    status = 'completed',
    accepted_by_user_id = v_user_id,
    accepted_request_id = p_request_id,
    accepted_choice_position = p_chosen_position,
    accepted_user_card_id = v_payer_ids[1],
    completed_at = now(),
    updated_at = now()
  WHERE id = v_request.id;

  -- 履歴行（募集主視点: offered = 選ばれた候補 ×quantity、wanted = A ×1）。
  INSERT INTO public.trade_offers (
    offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot,
    status, accepted_by_user_id, accepted_user_card_id, accepted_request_id,
    request_id, wanted_quantity, offered_quantity, completed_at
  ) VALUES (
    v_request.requester_user_id, v_choice.user_card_id, v_choice.card_id, v_choice.streamer_id,
    v_request.wanted_card_id, v_request.wanted_streamer_id,
    v_choice.card_snapshot, v_request.wanted_card_snapshot,
    'completed', v_user_id, v_payer_ids[1], p_request_id,
    gen_random_uuid(), 1, v_choice.quantity, now()
  ) RETURNING id INTO v_history_offer_id;

  IF v_choice.quantity > 1 THEN
    INSERT INTO public.trade_offer_extra_copies (offer_id, user_card_id)
    SELECT v_history_offer_id, extra.user_card_id
    FROM unnest(v_choice_copy_ids) AS extra(user_card_id)
    WHERE extra.user_card_id <> v_choice.user_card_id;
    GET DIAGNOSTICS v_history_extra_count = ROW_COUNT;
    IF v_history_extra_count <> v_choice.quantity - 1 THEN
      RAISE EXCEPTION 'TRADE_REQUEST_HISTORY_EXTRA_MISMATCH';
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'tradeRequestId', v_request.id,
    -- 応諾者（呼び出し元）視点: 受け取るのは選ばれた候補、渡すのは募集の欲しいカード A。
    'receivedCardSnapshot', v_choice.card_snapshot,
    'givenCardSnapshot', v_request.wanted_card_snapshot,
    'receivedCardId', v_choice.card_id,
    'givenCardId', v_request.wanted_card_id,
    'receivedQuantity', v_choice.quantity,
    'givenQuantity', 1,
    'receivedUserCardId', v_choice.user_card_id,
    'givenUserCardId', v_payer_ids[1],
    'idempotentReplay', false
  );
END;
$$;

-- ============================================================
-- 4. コメント・権限
-- ============================================================
COMMENT ON TABLE public.trade_request_wanted_options IS
  '候補つき出品の欲しいカードの2種類目以降。応じる人は trade_requests.wanted_card_id とこの表のうち1種類を1枚渡す。';
COMMENT ON FUNCTION public.create_trade_request_multi_wanted(text, uuid[], uuid[], smallint[], uuid) IS
  '欲しいカードを2〜5種類挙げた候補つき出品の作成。';
COMMENT ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint, uuid) IS
  '候補つき出品の応諾（渡すカードを指定）。欲しいカードのうち p_given_card_id を1枚渡す。';

REVOKE ALL ON TABLE public.trade_request_wanted_options FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_request_wanted_options TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_request_multi_wanted(text, uuid[], uuid[], smallint[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_request_multi_wanted(text, uuid[], uuid[], smallint[], uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint, uuid) TO service_role;
