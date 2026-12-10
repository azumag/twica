-- migration-transaction: required
-- migration-providers: planetscale

-- 公式交換所: 発行上限(max_issuance_count)のあるカードも、交換に出せるようにする。
-- 設計の正本: tasks/plans/card-exchange-shop.md §0.1 の D1(変更履歴)。
--
-- 20261210000000_add_card_exchange_shop.sql の execute_card_exchange を置き換える。
-- 変えるのは入力カードの発行上限による拒否の2箇所だけ:
--   - 手順 6: カード個別ルールの入力に上限があれば INPUT_UNAVAILABLE を返す判定を削除。
--   - 手順 7: レアリティ別ルールの入力から上限付きカードを外す条件を削除。
-- 受け取りカードの発行上限(在庫。D2、OUTPUT_SOLD_OUT)はそのまま。ロック順も変えない。
--
-- シグネチャは同じで、アプリとの適用順序はどちらが先でも壊れない(新 RPC + 旧アプリは
-- 旧アプリの画面と保存 API が上限付きの入力を出さないだけ。旧 RPC + 新アプリは
-- INPUT_UNAVAILABLE / INVALID_SELECTION で交換が拒否されるだけで何も書かない)ので、
-- app-first ヘッダーは付けない。

-- 引数・戻り値・ロック順の説明は 20261210000000 の同名関数の直前のコメントを参照。
CREATE OR REPLACE FUNCTION public.execute_card_exchange(
  p_twitch_user_id text,
  p_rule_id uuid,
  p_expected_rule_type text,
  p_expected_input_rarity text,      -- rule_type='card' のときは NULL
  p_expected_input_card_id uuid,     -- rule_type='rarity' のときは NULL
  p_expected_input_quantity smallint,
  p_expected_output_card_id uuid,
  p_expected_output_quantity smallint,
  p_card_ids uuid[],        -- 出すカード(重複なし)。カード個別では [A] の1要素
  p_quantities smallint[],  -- p_card_ids と同じ長さ。各 1 以上
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_replay public.card_exchange_transactions%ROWTYPE;
  v_rule public.card_exchange_rules%ROWTYPE;
  v_lock_card_id uuid;
  v_output_card public.cards%ROWTYPE;
  v_input_card public.cards%ROWTYPE;
  v_total bigint;
  v_sets bigint;
  v_grant_count bigint;
  v_issued_count bigint;
  v_valid_card_count integer;
  v_locked_ids uuid[];
  v_selected_ids uuid[];
  v_granted_ids uuid[];
  v_deleted_count bigint;
  v_output_snapshot jsonb;
  v_rule_snapshot jsonb;
  v_consumed_items jsonb;
  v_transaction_id uuid;
BEGIN
  -- ----------------------------------------------------------
  -- 手順 1: 引数の検証(アプリ層で先に弾くので、通常は届かない)
  -- ----------------------------------------------------------
  IF p_twitch_user_id IS NULL OR p_rule_id IS NULL OR p_expected_rule_type IS NULL
     OR p_expected_input_quantity IS NULL OR p_expected_output_card_id IS NULL
     OR p_expected_output_quantity IS NULL OR p_card_ids IS NULL OR p_quantities IS NULL
     OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  -- expected の入力列は種類と一致していなければならない。
  IF NOT (
    (p_expected_rule_type = 'rarity'
      AND p_expected_input_rarity IS NOT NULL AND p_expected_input_card_id IS NULL)
    OR (p_expected_rule_type = 'card'
      AND p_expected_input_card_id IS NOT NULL AND p_expected_input_rarity IS NULL)
  ) THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  -- 空配列は array_ndims が NULL になるので COALESCE で拒否側に倒す。
  IF COALESCE(array_ndims(p_card_ids), 0) <> 1
     OR COALESCE(array_ndims(p_quantities), 0) <> 1
     OR cardinality(p_card_ids) <> cardinality(p_quantities) THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  -- NULL 要素・0 以下の枚数・カード id の重複を拒否する。count(DISTINCT) は NULL を
  -- 数えないので、NULL の id もここで件数の不一致になる。
  IF EXISTS (SELECT 1 FROM unnest(p_quantities) AS q(quantity) WHERE q.quantity IS NULL OR q.quantity < 1)
     OR (SELECT count(DISTINCT c.card_id) FROM unnest(p_card_ids) AS c(card_id)) <> cardinality(p_card_ids) THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  -- ----------------------------------------------------------
  -- 手順 2: 利用者単位の排他ロックと冪等リプレイ
  -- ----------------------------------------------------------
  -- 同じ利用者の交換を直列にする。二重送信の2本目は1本目の確定を待ってから下の
  -- SELECT を実行する(READ COMMITTED では文ごとに新しいスナップショット)ので、
  -- 「コピーがもう無い」ではなく確実にリプレイになる。
  PERFORM pg_advisory_xact_lock(hashtext('twica.card_exchange:' || v_user_id::text)::bigint);

  SELECT * INTO v_replay
  FROM public.card_exchange_transactions
  WHERE user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    -- 保存した列から初回と同じ形の結果を組み立てる。ルールやカードがその後変わって
    -- いても、初回の交換内容を返す。
    RETURN jsonb_build_object(
      'success', true,
      'transactionId', v_replay.id,
      'sets', v_replay.sets,
      'grantedCount', cardinality(v_replay.granted_user_card_ids),
      'outputCard', v_replay.rule_snapshot -> 'outputCard',
      'consumedItems', v_replay.consumed_items,
      'idempotentReplay', true
    );
  END IF;

  -- ----------------------------------------------------------
  -- 手順 3: ルール行の素読み(行ロックなし)
  -- ----------------------------------------------------------
  -- ここで得る配信者・受け取りカード・入力カードは id ごとに不変なので、素読みの値を
  -- ロックの対象に使ってよい。
  SELECT * INTO v_rule FROM public.card_exchange_rules WHERE id = p_rule_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'RULE_NOT_FOUND');
  END IF;

  -- ----------------------------------------------------------
  -- 手順 4: 配信者単位のルールロック(共有)
  -- ----------------------------------------------------------
  -- 共有同士はぶつからないので他の視聴者の交換は待たない。ルールの保存(排他)だけを
  -- 止める。交換の確定までルールの INSERT / UPDATE は起きず、レートと (I1) の除外集合が
  -- 途中で増えたり変わったりしない(カード削除の CASCADE で縮むことはあるが、縮んでも
  -- 循環は生まれない)。
  PERFORM pg_advisory_xact_lock_shared(
    hashtext('twica.card_exchange_rules:' || v_rule.streamer_id::text)::bigint
  );

  -- ----------------------------------------------------------
  -- 手順 5: cards 行のロック(id の昇順で1行ずつ)
  -- ----------------------------------------------------------
  -- 受け取り X は FOR UPDATE: 発行上限の判定をガチャ RPC と同じロックで直列化する。
  -- カード個別の入力 A は FOR KEY SHARE: A の削除と直列にする。
  FOR v_lock_card_id IN
    SELECT target.card_id
    FROM unnest(ARRAY[v_rule.output_card_id, v_rule.input_card_id]) AS target(card_id)
    WHERE target.card_id IS NOT NULL
    ORDER BY target.card_id
  LOOP
    IF v_lock_card_id = v_rule.output_card_id THEN
      PERFORM 1 FROM public.cards WHERE id = v_lock_card_id FOR UPDATE;
    ELSE
      PERFORM 1 FROM public.cards WHERE id = v_lock_card_id FOR KEY SHARE;
    END IF;
    -- 行が無い = 削除済み。ルールも CASCADE で消えている。
    IF NOT FOUND THEN
      RETURN jsonb_build_object('success', false, 'error', 'RULE_NOT_FOUND');
    END IF;
  END LOOP;

  -- ----------------------------------------------------------
  -- 手順 6: ルール行の読み直しと compare-and-set
  -- ----------------------------------------------------------
  -- ここで読んだ値が交換に使う確定値。保存は手順 4 で止まっており、CASCADE による
  -- 削除は手順 5 の cards ロックで起きないので、この後ルール行は変わらない。
  SELECT * INTO v_rule FROM public.card_exchange_rules WHERE id = p_rule_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'RULE_NOT_FOUND');
  END IF;
  IF NOT v_rule.enabled THEN
    RETURN jsonb_build_object('success', false, 'error', 'RULE_DISABLED');
  END IF;
  -- 画面に表示していた内容と違えば、知らないレートで交換させない(設計書 §3.6)。
  -- 入力列は片方が NULL なので IS DISTINCT FROM で比べる。
  IF v_rule.rule_type IS DISTINCT FROM p_expected_rule_type
     OR v_rule.input_rarity IS DISTINCT FROM p_expected_input_rarity
     OR v_rule.input_card_id IS DISTINCT FROM p_expected_input_card_id
     OR v_rule.input_quantity IS DISTINCT FROM p_expected_input_quantity
     OR v_rule.output_card_id IS DISTINCT FROM p_expected_output_card_id
     OR v_rule.output_quantity IS DISTINCT FROM p_expected_output_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'RULE_CHANGED');
  END IF;

  -- 受け取りカード: 配信者自身のカードで、コンプ報酬に指定されていないこと。
  -- set_pack_completion_reward は報酬カードの cards 行を FOR UPDATE するので、
  -- 手順 5 のロックと直列になり、この文には確定済みの指定が見える。
  SELECT * INTO v_output_card FROM public.cards WHERE id = v_rule.output_card_id;
  IF v_output_card.streamer_id IS DISTINCT FROM v_rule.streamer_id
     OR EXISTS (
       SELECT 1 FROM public.pack_completion_rewards WHERE reward_card_id = v_rule.output_card_id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'OUTPUT_UNAVAILABLE');
  END IF;

  -- カード個別の入力カードの定義(手順 9 の後の履歴スナップショットで使う)。
  -- 入力カードの発行上限は問わない(D1 は撤廃)。発行上限は現在の所有数で数える(#592)
  -- ので、上限付きカードを消すと枠が空き、再び排出されうる。これはオーナー判断で許容する。
  IF v_rule.rule_type = 'card' THEN
    SELECT * INTO v_input_card FROM public.cards WHERE id = v_rule.input_card_id;
  END IF;

  SELECT sum(q.quantity) INTO v_total FROM unnest(p_quantities) AS q(quantity);
  IF v_total % v_rule.input_quantity <> 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_QUANTITY');
  END IF;
  v_sets := v_total / v_rule.input_quantity;
  v_grant_count := v_sets * v_rule.output_quantity;
  -- 1回の上限(出す 200 / 受け取る 200)。user_cards の行単位トリガーと、受け取り
  -- カードのロックを持つ時間を抑えるため。
  IF v_total > 200 OR v_grant_count > 200 THEN
    RETURN jsonb_build_object('success', false, 'error', 'LIMIT_EXCEEDED');
  END IF;

  -- 受け取りカードの発行上限は在庫として働く(D2)。数え方はガチャと同じ
  -- 「現在の所有数」。一部だけ受け取らせることはしない。
  IF v_output_card.max_issuance_count IS NOT NULL THEN
    SELECT count(*) INTO v_issued_count
    FROM public.user_cards WHERE card_id = v_rule.output_card_id;
    IF v_issued_count + v_grant_count > v_output_card.max_issuance_count THEN
      RETURN jsonb_build_object(
        'success', false,
        'error', 'OUTPUT_SOLD_OUT',
        'remaining', greatest(v_output_card.max_issuance_count - v_issued_count, 0)
      );
    END IF;
  END IF;

  -- ----------------------------------------------------------
  -- 手順 7: 出すカードの定義の検証
  -- ----------------------------------------------------------
  IF v_rule.rule_type = 'rarity' THEN
    -- 全カードが「同じ配信者・指定レアリティ・どのルールの受け取りカードでもない
    -- ((I1)。ルールの種類も有効/無効も問わない)」こと。発行上限の有無は問わない。
    -- (I1) を実行時に評価するのは、レアリティ別の辺がカードの属性変更で後から
    -- 増えるため(保存時の禁止だけでは崩れる)。入力カードは素読み。
    SELECT count(*) INTO v_valid_card_count
    FROM public.cards c
    WHERE c.id = ANY (p_card_ids)
      AND c.streamer_id = v_rule.streamer_id
      AND c.rarity = v_rule.input_rarity
      AND NOT EXISTS (
        SELECT 1 FROM public.card_exchange_rules r
        WHERE r.streamer_id = v_rule.streamer_id AND r.output_card_id = c.id
      );
    IF v_valid_card_count <> cardinality(p_card_ids) THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_SELECTION');
    END IF;
  ELSE
    -- カード個別は指定の1種類だけ。受け取りカードでもある通貨カードを使える
    -- (カード個別の辺の循環は保存時に防いでいる)。
    -- 添字に頼らず ANY で比べる(配列の下限が 1 でない入力でも同じ判定になる)。
    IF cardinality(p_card_ids) <> 1 OR NOT (v_rule.input_card_id = ANY (p_card_ids)) THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_SELECTION');
    END IF;
  END IF;

  -- ----------------------------------------------------------
  -- 手順 8: 利用者のコピーをロック(id 昇順)
  -- ----------------------------------------------------------
  SELECT COALESCE(array_agg(locked.id), '{}'::uuid[]) INTO v_locked_ids
  FROM (
    SELECT id FROM public.user_cards
    WHERE user_id = v_user_id AND card_id = ANY (p_card_ids)
    ORDER BY id
    FOR UPDATE
  ) AS locked;

  -- ----------------------------------------------------------
  -- 手順 9: 拘束されていないコピーから、新しい順に指定枚数を選ぶ
  -- ----------------------------------------------------------
  -- 手順 8 のロック後の「別の文」なので、ロック待ちの間に確定した出品・入札が見える。
  -- 出品トリガーと入札 RPC はコピーを FOR UPDATE してから拘束を作るため、ここから
  -- 確定までの間に新しい拘束は付かない。対象は手順 8 でロックした行だけ(その後に
  -- ガチャで増えたコピーは選ばない)。
  -- 最後の1枚も選べる(D4)。新しい順に消すのは、最初に入手したコピーを残すため。
  -- obtained_at は NULL 可の列で、DESC の既定は NULL が先頭になる。日時の無い古い
  -- データを「最新」として先に消さないよう NULLS LAST にする。
  SELECT COALESCE(array_agg(free.id), '{}'::uuid[]) INTO v_selected_ids
  FROM (
    SELECT uc.id, uc.card_id,
           row_number() OVER (
             PARTITION BY uc.card_id
             ORDER BY uc.obtained_at DESC NULLS LAST, uc.id DESC
           ) AS position
    FROM public.user_cards uc
    WHERE uc.id = ANY (v_locked_ids)
      AND uc.user_id = v_user_id
      AND NOT public.trade_copy_locked(uc.id)
  ) AS free
  JOIN unnest(p_card_ids, p_quantities) AS requested(card_id, quantity)
    ON requested.card_id = free.card_id
  WHERE free.position <= requested.quantity;

  -- どのカードも「指定枚数と空き枚数の小さい方」しか選ばれないので、合計が T に
  -- 届くのは全カードが足りている場合だけ。
  IF cardinality(v_selected_ids) <> v_total THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_COPIES');
  END IF;

  -- 履歴用のスナップショット(書き込み前に作る)。入力カードは1枚以上所持して
  -- ロックしているので、この時点で定義の削除は確定できない。
  SELECT jsonb_agg(
           jsonb_build_object(
             'cardId', c.id, 'name', c.name, 'rarity', c.rarity, 'quantity', requested.quantity
           )
           ORDER BY requested.position
         )
    INTO v_consumed_items
  FROM unnest(p_card_ids, p_quantities) WITH ORDINALITY AS requested(card_id, quantity, position)
  JOIN public.cards c ON c.id = requested.card_id;

  v_output_snapshot := jsonb_build_object(
    'id', v_output_card.id,
    'name', v_output_card.name,
    'rarity', v_output_card.rarity,
    'image_url', v_output_card.image_url,
    'image_padding_color', v_output_card.image_padding_color
  );
  v_rule_snapshot := jsonb_build_object(
    'ruleType', v_rule.rule_type,
    'inputQuantity', v_rule.input_quantity,
    'outputQuantity', v_rule.output_quantity,
    'outputCard', v_output_snapshot
  ) || CASE
    WHEN v_rule.rule_type = 'rarity' THEN
      jsonb_build_object('inputRarity', v_rule.input_rarity)
    ELSE
      jsonb_build_object('inputCard', jsonb_build_object(
        'id', v_input_card.id,
        'name', v_input_card.name,
        'rarity', v_input_card.rarity,
        'image_url', v_input_card.image_url,
        'image_padding_color', v_input_card.image_padding_color
      ))
  END;

  -- ----------------------------------------------------------
  -- 手順 10: 出したコピーを削除
  -- ----------------------------------------------------------
  DELETE FROM public.user_cards WHERE id = ANY (v_selected_ids) AND user_id = v_user_id;
  GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
  -- 手順 8 のロック下では起こらない防御。JSONB を返すと部分的な削除がコミット
  -- されるので、例外で全体を巻き戻す。
  IF v_deleted_count <> v_total THEN
    RAISE EXCEPTION 'CARD_EXCHANGE_CONSUME_MISMATCH';
  END IF;

  -- ----------------------------------------------------------
  -- 手順 11: 受け取りカードを付与(gacha_history には書かない)
  -- ----------------------------------------------------------
  WITH granted AS (
    INSERT INTO public.user_cards (user_id, card_id)
    SELECT v_user_id, v_rule.output_card_id FROM generate_series(1, v_grant_count)
    RETURNING id
  )
  SELECT array_agg(granted.id) INTO v_granted_ids FROM granted;

  -- ----------------------------------------------------------
  -- 手順 12: 履歴を記録して成功を返す
  -- ----------------------------------------------------------
  INSERT INTO public.card_exchange_transactions (
    user_id, streamer_id, rule_id, output_card_id, rule_snapshot, consumed_items,
    sets, consumed_user_card_ids, granted_user_card_ids, request_id
  ) VALUES (
    v_user_id, v_rule.streamer_id, v_rule.id, v_rule.output_card_id, v_rule_snapshot, v_consumed_items,
    v_sets, v_selected_ids, v_granted_ids, p_request_id
  )
  RETURNING id INTO v_transaction_id;

  RETURN jsonb_build_object(
    'success', true,
    'transactionId', v_transaction_id,
    'sets', v_sets,
    'grantedCount', v_grant_count,
    'outputCard', v_output_snapshot,
    'consumedItems', v_consumed_items,
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.execute_card_exchange(
  text, uuid, text, text, uuid, smallint, uuid, smallint, uuid[], smallint[], uuid
) IS
  '公式交換所の交換(レアリティ別・カード個別共通)。利用者のコピーを削除して受け取りカードを付与し、card_exchange_transactions に記録する。(user_id, request_id) で冪等。ロック順・エラーコードは tasks/plans/card-exchange-shop.md §4.3 / §7。';

-- CREATE OR REPLACE は既存の権限を引き継ぐが、権限がこのファイルだけでも読めるように
-- 同じ内容を明示しておく(service_role のみ)。
REVOKE ALL ON FUNCTION public.execute_card_exchange(
  text, uuid, text, text, uuid, smallint, uuid, smallint, uuid[], smallint[], uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_card_exchange(
  text, uuid, text, text, uuid, smallint, uuid, smallint, uuid[], smallint[], uuid
) TO service_role;
