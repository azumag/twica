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
--   - 追加のみ。既存の RPC は変更しない。旧アプリには1種類目だけを欲しい出品に見え、
--     そのまま旧 RPC で応諾できる（出品者が欲しいと言ったカードなので不利にならない）。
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

  -- 2種類目以降の検証。書き込みより前に済ませ、失敗時に何も残さない。可視性を最初に見て、
  -- 閲覧できないカードの配信者や設定を推測できないようにする。
  SELECT streamer_id INTO v_wanted_streamer_id FROM public.cards WHERE id = p_wanted_card_ids[1];
  SELECT streamer_id INTO v_choice_streamer_id FROM public.cards WHERE id = p_choice_card_ids[1];
  FOR v_pos IN 2..v_wanted_count LOOP
    IF NOT public.trade_request_card_visible(v_user_id, p_wanted_card_ids[v_pos]) THEN
      RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
    END IF;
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
  v_request public.trade_requests%ROWTYPE;
  v_option public.trade_request_wanted_options%ROWTYPE;
  v_result jsonb;
BEGIN
  IF p_given_card_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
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
     AND EXISTS (
       SELECT 1 FROM public.users u
       WHERE u.id = v_request.accepted_by_user_id AND u.twitch_user_id = p_twitch_user_id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
  END IF;

  -- 進行中でない出品のエラーと冪等リプレイ、1種類目を渡す場合は、既存の応諾のまま。
  IF v_request.status <> 'open' OR v_request.wanted_card_id = p_given_card_id THEN
    RETURN public.accept_trade_request_choice(
      p_twitch_user_id, p_trade_request_id, p_request_id, p_chosen_position
    );
  END IF;

  SELECT * INTO v_option FROM public.trade_request_wanted_options
  WHERE request_id = v_request.id AND card_id = p_given_card_id;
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
