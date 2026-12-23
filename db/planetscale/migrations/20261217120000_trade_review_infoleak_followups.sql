-- migration-transaction: required
-- migration-providers: planetscale

-- トレードのレビュー後続修正(情報漏えい対策)。20261211000000 で新設された
-- place_trade_auction_bid(6引数)と create_trade_offer を置き換える。
-- シグネチャ・ロック順・書き込み内容は変えず、検証の「順序」だけを直す:
--
--   1. place_trade_auction_bid: QUANTITY_MISMATCH の判定を、AUCTION_NOT_FOUND
--      (行なし・出品カード無効)と AUCTION_NOT_OPEN の確認より後へ移す。
--      従来は冪等リプレイの直後にあったため、expected_offered_quantity を振り分けた
--      応答(QUANTITY_MISMATCH か否か)の違いから、ボードに出ないオークション
--      (無効カード・終了済み)の存在と正確な出品枚数を外部から探れた。
--   2. create_trade_offer: 所有確認(NOT EXISTS user_cards)をカード定義の有無・
--      有効性で返し分けるより前に置く。従来は1枚も持たない利用者が
--      OFFERED_CARD_INACTIVE と NOT_ENOUGH_CARDS の違いから未公開カードの存在・
--      引退を探れた。create_trade_auction が既に取る順序と同じにする(defense in depth。
--      アプリのTS事前確認を通らず直接RPCを呼ばれた場合の保護)。
--
-- 適用順序はどちらが先でも壊れない(新旧とも失敗時は何も書かず、成功条件は不変。
-- 変わるのは拒否時のエラーコードの選ばれ方だけ)ので、app-first ヘッダーは付けない。

CREATE OR REPLACE FUNCTION public.create_trade_offer(
  p_twitch_user_id text,
  p_offered_card_id uuid,
  p_offered_quantity smallint,
  p_wanted_card_id uuid,
  p_wanted_quantity smallint,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_offer public.trade_offers%ROWTYPE;
  v_offered_card public.cards%ROWTYPE;
  v_wanted_card public.cards%ROWTYPE;
  v_open_count integer;
  -- 選定順(obtained_at, id)。先頭が代表コピー。
  v_copy_ids uuid[];
  v_locked_count integer;
  v_extra_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_offered_card_id IS NULL OR p_offered_quantity IS NULL
     OR p_wanted_card_id IS NULL OR p_wanted_quantity IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  -- 冪等リプレイ(すべての検証より前)。
  SELECT * INTO v_offer FROM public.trade_offers
  WHERE offerer_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true, 'offer', to_jsonb(v_offer),
      'offeredUserCardIds', to_jsonb(public.trade_offer_copy_ids(v_offer.id)),
      'idempotentReplay', true
    );
  END IF;

  IF p_offered_quantity < 1 OR p_offered_quantity > 200
     OR p_wanted_quantity < 1 OR p_wanted_quantity > 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_QUANTITY');
  END IF;

  IF p_offered_card_id = p_wanted_card_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
  END IF;

  -- 所有の確認は、カード定義の有無や有効性で返し分けるより前に置く。1枚も持たない
  -- 利用者が CARD_NOT_OWNED / OFFERED_CARD_INACTIVE / NOT_ENOUGH_CARDS の違いから、
  -- 未公開カードの id の存在・引退を探れないようにするため(create_trade_auction と
  -- 同じ順序。この関数は TS の事前確認を通らず直接呼ばれうる)。拘束中のコピーしか
  -- 無い利用者は所有者なので、後段の NOT_ENOUGH_CARDS になる。
  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards
    WHERE user_id = v_user_id AND card_id = p_offered_card_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  SELECT * INTO v_offered_card FROM public.cards WHERE id = p_offered_card_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;
  IF v_offered_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'OFFERED_CARD_INACTIVE');
  END IF;
  SELECT * INTO v_wanted_card FROM public.cards WHERE id = p_wanted_card_id;
  IF NOT FOUND OR v_wanted_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
  END IF;

  -- コピーの選定は accept_trade_offer の支払いと同じ3段構成:
  --   (1) 空きコピーを LIMIT なしで id 昇順に全ロック(並行する出品・入札を直列化する)
  --   (2) ロック後の新しい文で、空きの中から最古の N 件を選ぶ
  --   (3) 選定行を改めてロックし、所有と拘束を数え直す
  PERFORM 1
  FROM public.user_cards
  WHERE user_id = v_user_id
    AND card_id = p_offered_card_id
    AND NOT public.trade_copy_locked(id)
  ORDER BY id
  FOR UPDATE;

  -- 同じ requestId の並行再送は上のロックで直列化される。先行が commit した行は
  -- この新しい文から見えるので、もう一度リプレイを確認する(create_trade_auction と同じ)。
  SELECT * INTO v_offer FROM public.trade_offers
  WHERE offerer_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true, 'offer', to_jsonb(v_offer),
      'offeredUserCardIds', to_jsonb(public.trade_offer_copy_ids(v_offer.id)),
      'idempotentReplay', true
    );
  END IF;

  -- 出品上限: open な通常出品と拘束中のオークションの合計で 10 件
  -- (TRADE_MAX_OPEN_OFFERS)。数えるのは出品の件数で、枚数ではない。
  SELECT
    (SELECT count(*) FROM public.trade_offers
      WHERE offerer_user_id = v_user_id AND status = 'open')
    + (SELECT count(*) FROM public.trade_auctions a
      WHERE a.seller_user_id = v_user_id AND a.status = 'open'
        AND public.trade_auction_holds_cards(a.id))
  INTO v_open_count;
  IF v_open_count >= 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'OFFER_LIMIT');
  END IF;

  -- (2) は意図的に FOR UPDATE を付けない(LIMIT + FOR UPDATE はロック待ち中に
  -- 対象行が条件を外れても次点へ繰り上がらないため。20261011120000 の注記参照)。
  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
    INTO v_copy_ids
  FROM (
    SELECT uc.id, uc.obtained_at
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = p_offered_card_id
      AND NOT public.trade_copy_locked(uc.id)
    ORDER BY uc.obtained_at ASC, uc.id ASC
    LIMIT p_offered_quantity
  ) AS candidate;

  IF coalesce(cardinality(v_copy_ids), 0) < p_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  -- (3) ここまで何も書いていないので、失敗は JSONB を返すだけでよい。
  PERFORM 1 FROM public.user_cards WHERE id = ANY (v_copy_ids) ORDER BY id FOR UPDATE;

  SELECT count(*) INTO v_locked_count
  FROM public.user_cards uc
  WHERE uc.id = ANY (v_copy_ids)
    AND uc.user_id = v_user_id
    AND NOT public.trade_copy_locked(uc.id);
  IF v_locked_count <> p_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  -- 親行(代表 = 最古の1枚)。is_cross_channel は生成列。スナップショットの形は
  -- src/lib/trade.ts cardSnapshot と同じ。BEFORE INSERT トリガーは同じ行のロックを
  -- このトランザクションが持っているので待たずに通る。
  INSERT INTO public.trade_offers (
    offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot,
    request_id, wanted_quantity, offered_quantity
  ) VALUES (
    v_user_id, v_copy_ids[1], v_offered_card.id, v_offered_card.streamer_id,
    v_wanted_card.id, v_wanted_card.streamer_id,
    jsonb_build_object('name', v_offered_card.name, 'rarity', v_offered_card.rarity, 'imageUrl', v_offered_card.image_url),
    jsonb_build_object('name', v_wanted_card.name, 'rarity', v_wanted_card.rarity, 'imageUrl', v_wanted_card.image_url),
    p_request_id, p_wanted_quantity, p_offered_quantity
  )
  RETURNING * INTO v_offer;

  INSERT INTO public.trade_offer_extra_copies (offer_id, user_card_id)
  SELECT v_offer.id, extra.user_card_id
  FROM unnest(v_copy_ids[2:]) AS extra(user_card_id);
  GET DIAGNOSTICS v_extra_count = ROW_COUNT;

  -- 到達しない防御。offered_quantity と子行の件数がずれた出品をコミットしない。
  IF v_extra_count <> p_offered_quantity - 1 THEN
    RAISE EXCEPTION 'TRADE_OFFER_COPY_INSERT_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'offer', to_jsonb(v_offer),
    'offeredUserCardIds', to_jsonb(public.trade_offer_copy_ids(v_offer.id)),
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid) IS
  '通常出品の作成。呼び出し元の offered_card_id の空きコピーから最古の p_offered_quantity 枚(1〜200)を選んで1件の出品にする(代表 = 最古、残りは trade_offer_extra_copies)。所有確認はカード定義の判定より前。可視性・交換対象の制限・チャネル設定はアプリの事前チェックが判定する。詳細は tasks/plans/trade-multi-copy-listing.md §1.6。';

CREATE OR REPLACE FUNCTION public.place_trade_auction_bid(
  p_twitch_user_id text,
  p_auction_id uuid,
  p_bid_card_id uuid,
  p_quantity smallint,
  p_request_id uuid,
  p_expected_offered_quantity smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_auction public.trade_auctions%ROWTYPE;
  v_bid public.trade_auction_bids%ROWTYPE;
  v_previous_bid_id uuid;
  v_card public.cards%ROWTYPE;
  v_offered_active boolean;
  v_offered_trade boolean;
  v_offered_cross boolean;
  v_bid_trade boolean;
  v_bid_cross boolean;
  v_is_cross boolean;
  v_active_bids integer;
  v_copy_ids uuid[];
  v_locked_count integer;
  v_offered_ids uuid[];
  v_offered_owned_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_auction_id IS NULL OR p_bid_card_id IS NULL
     OR p_quantity IS NULL OR p_request_id IS NULL OR p_expected_offered_quantity IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  -- 1. オークション行をロック(ロック順の起点。同じオークションへの入札・取り下げ・
  --    取消・成立はすべてここで直列化される)
  SELECT * INTO v_auction FROM public.trade_auctions WHERE id = p_auction_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_FOUND');
  END IF;

  -- 2. 冪等リプレイ(すべての検証より前)。同じ requestId が別のオークションに使われて
  --    いたら要求の誤りとして拒否する(他人の入札を返さない。requestId は入札者単位で一意)。
  SELECT * INTO v_bid FROM public.trade_auction_bids
  WHERE bidder_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF v_bid.auction_id <> p_auction_id THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true, 'bid', to_jsonb(v_bid), 'replacedBidId', NULL, 'idempotentReplay', true
    );
  END IF;

  IF p_quantity < 1 OR p_quantity > 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_QUANTITY');
  END IF;

  -- 3. 受付中か。時刻はロック取得後に clock_timestamp() で判定する(計画レビュー M3)。
  IF v_auction.status <> 'open' OR clock_timestamp() >= v_auction.ends_at THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;

  IF v_auction.seller_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SELF_BID_FORBIDDEN');
  END IF;

  -- 出品カードが削除・無効化されたオークションには入札させない(ボードにも出ない)。
  SELECT is_active INTO v_offered_active FROM public.cards WHERE id = v_auction.offered_card_id;
  IF v_auction.offered_card_id IS NULL OR v_offered_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_FOUND');
  END IF;

  -- 入札者は「×N をもらう」と画面で見て入札する。違っていれば何も書かない。
  -- 存在を隠すべきオークション(行なし・無効カード)や受付外のオークションより前に
  -- この判定を置くと、expected を振り分けた応答の違いから非公開オークションの
  -- 存在と出品枚数を探れる。公開が確認できるオークションより後で判定する。
  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');
  END IF;

  -- 出品カードと同じ種別では入札できない(trade_offers_different_cards と揃える)。
  IF p_bid_card_id = v_auction.offered_card_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
  END IF;

  SELECT * INTO v_card FROM public.cards WHERE id = p_bid_card_id;
  IF NOT FOUND OR v_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_CARD_UNAVAILABLE');
  END IF;

  -- 4. 設定ゲート。入札カードの配信者がオークションの配信者と異なればクロスチャンネル
  --    扱いで、両配信者の trade_enabled と cross_channel_trade_enabled を要求する。
  v_is_cross := v_card.streamer_id <> v_auction.offered_streamer_id;
  SELECT trade_enabled, cross_channel_trade_enabled INTO v_offered_trade, v_offered_cross
    FROM public.streamers WHERE id = v_auction.offered_streamer_id;
  SELECT trade_enabled, cross_channel_trade_enabled INTO v_bid_trade, v_bid_cross
    FROM public.streamers WHERE id = v_card.streamer_id;
  IF NOT COALESCE(v_offered_trade, false) OR NOT COALESCE(v_bid_trade, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF v_is_cross AND (NOT COALESCE(v_offered_cross, false) OR NOT COALESCE(v_bid_cross, false)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;

  -- 入札カードは「求に指定できる」カードに限る(#1790 の制限を適用。オーナー確定)。
  IF v_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_CARD_NOT_WANTABLE');
  END IF;

  -- 出品カードの配信者が設定した「交換対象の制限」(配信者ごとの許可リスト)。
  -- 20261124000000 と同じ判定。
  IF EXISTS (
       SELECT 1
       FROM public.cards AS restriction_offered_card
       JOIN public.trade_wanted_allowlist_rules AS restriction_rule
         ON restriction_rule.streamer_id = restriction_offered_card.streamer_id
       WHERE restriction_offered_card.id = v_auction.offered_card_id
     )
     AND NOT EXISTS (
       SELECT 1
       FROM public.cards AS restriction_offered_card
       JOIN public.trade_wanted_allowlist_items AS restriction_item
         ON restriction_item.streamer_id = restriction_offered_card.streamer_id
       WHERE restriction_offered_card.id = v_auction.offered_card_id
         AND restriction_item.wanted_card_id = v_card.id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  -- 5. 既存の自分の有効入札(このオークション)。変更の場合は置き換える。
  SELECT id INTO v_previous_bid_id FROM public.trade_auction_bids
  WHERE auction_id = p_auction_id AND bidder_user_id = v_user_id AND status = 'active'
  FOR UPDATE;

  -- 有効入札の上限(1人10件。拘束中のオークションへの active だけを数える)。
  -- 変更はこのオークションの入札を置き換えるだけなので数えない。
  SELECT count(*) INTO v_active_bids
  FROM public.trade_auction_bids b
  WHERE b.bidder_user_id = v_user_id AND b.status = 'active'
    AND b.auction_id <> p_auction_id
    AND public.trade_auction_holds_cards(b.auction_id);
  IF v_active_bids >= 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_LIMIT');
  END IF;

  -- 6. 入札コピーの選定(accept_trade_offer と同じ3段構成)。(1) は入札者の候補と
  --    出品の全コピーを、まとめて id 昇順でロックする。出品コピーもロックする理由は
  --    20261018030000 の注記(PR #1850 レビュー必須 M1(a))と同じで、追加コピーにも当てはまる。
  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);

  PERFORM 1
  FROM public.user_cards
  WHERE (user_id = v_user_id AND card_id = p_bid_card_id)
     OR id = ANY (v_offered_ids)
  ORDER BY id
  FOR UPDATE;

  -- ロック待ちの間に締切を越えうるので、ロック取得後の clock_timestamp() で受付中かを
  -- 再判定する。
  IF clock_timestamp() >= v_auction.ends_at THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;

  -- 出品者がまだ出品コピーを全枚数所有し、どれもこのオークション以外の拘束に
  -- 使われていないこと(ロック後の行で確認する)。満たさなければ成立できないので
  -- 入札を受け付けない。
  SELECT count(*) INTO v_offered_owned_count
  FROM public.user_cards
  WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;

  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity
     OR v_offered_owned_count <> v_auction.offered_quantity
     OR EXISTS (
       SELECT 1
       FROM unnest(v_offered_ids) AS offered(user_card_id)
       WHERE public.trade_copy_locked_excluding(offered.user_card_id, NULL::uuid, v_auction.id, NULL::uuid)
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;

  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
    INTO v_copy_ids
  FROM (
    SELECT uc.id, uc.obtained_at
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = p_bid_card_id
      AND (
        NOT public.trade_copy_locked(uc.id)
        OR EXISTS (
          SELECT 1 FROM public.trade_auction_bid_items own_item
          WHERE own_item.bid_id = v_previous_bid_id AND own_item.user_card_id = uc.id
        )
      )
    ORDER BY uc.obtained_at ASC, uc.id ASC
    LIMIT p_quantity
  ) AS candidate;

  IF coalesce(cardinality(v_copy_ids), 0) < p_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  PERFORM 1 FROM public.user_cards WHERE id = ANY (v_copy_ids) ORDER BY id FOR UPDATE;

  SELECT count(*) INTO v_locked_count
  FROM public.user_cards uc
  WHERE uc.id = ANY (v_copy_ids)
    AND uc.user_id = v_user_id
    AND (
      NOT public.trade_copy_locked(uc.id)
      OR EXISTS (
        SELECT 1 FROM public.trade_auction_bid_items own_item
        WHERE own_item.bid_id = v_previous_bid_id AND own_item.user_card_id = uc.id
      )
    );
  IF v_locked_count <> p_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  -- 7. 書き込み(ここから先は失敗しない)。旧入札を withdrawn にしてから新入札を作る
  --    (部分UNIQUE idx_trade_auction_bids_active_bidder のため、この順序が必要)。
  IF v_previous_bid_id IS NOT NULL THEN
    UPDATE public.trade_auction_bids SET status = 'withdrawn' WHERE id = v_previous_bid_id;
  END IF;

  INSERT INTO public.trade_auction_bids (
    auction_id, bidder_user_id, bid_card_id, bid_streamer_id, quantity,
    bid_card_snapshot, is_cross_channel, request_id
  ) VALUES (
    p_auction_id, v_user_id, v_card.id, v_card.streamer_id, p_quantity,
    jsonb_build_object('name', v_card.name, 'rarity', v_card.rarity, 'imageUrl', v_card.image_url),
    v_is_cross, p_request_id
  )
  RETURNING * INTO v_bid;

  INSERT INTO public.trade_auction_bid_items (bid_id, user_card_id)
  SELECT v_bid.id, unnest(v_copy_ids);

  RETURN jsonb_build_object(
    'success', true, 'bid', to_jsonb(v_bid), 'replacedBidId', v_previous_bid_id,
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint) IS
  'オークションへの入札・入札変更。p_expected_offered_quantity が出品枚数と一致する場合だけ受け付ける(不一致は QUANTITY_MISMATCH。非公開・受付外のオークションの存在確認より後で判定する)。詳細は tasks/plans/trade-multi-copy-listing.md §1.8。';

-- CREATE OR REPLACE は既存の権限を引き継ぐが、権限がこのファイルだけでも読めるように
-- 同じ内容を明示しておく(service_role のみ)。
REVOKE ALL ON FUNCTION public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint) TO service_role;
