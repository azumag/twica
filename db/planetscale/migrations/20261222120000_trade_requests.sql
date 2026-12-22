-- migration-transaction: required
-- migration-providers: planetscale

-- トレード募集（複数候補 choice / 提案募集 open）の設計。
-- 設計書: tasks/plans/trade-requests.md v4。
--
-- 追加のみ（新テーブル、関数の追加・置換）。既存の trade_offers / trade_auctions /
-- 既存 RPC のシグネチャ・挙動は変更しない。募集候補と有効な提案は既存の
-- trade_copy_locked 系に組み込み、既存の出品・入札・応諾・カード交換所と
-- 同じ拘束判定を共有する。
--
-- 成立した choice / open は、既存の /trade/mine 履歴に載るよう
-- 完了済み trade_offers 行を1行 INSERT する（公開ボード・open 一覧には出ない）。

SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. テーブル
-- ============================================================
CREATE TABLE public.trade_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  wanted_card_id uuid REFERENCES cards(id) ON DELETE SET NULL,
  wanted_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
  wanted_card_snapshot jsonb NOT NULL,
  mode text NOT NULL CHECK (mode IN ('choice', 'open')),
  offered_streamer_id uuid REFERENCES streamers(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'completed', 'cancelled')),
  request_id uuid NOT NULL,
  accepted_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  accepted_request_id uuid,
  accepted_choice_position smallint,
  accepted_proposal_id uuid,
  accepted_user_card_id uuid,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trade_requests_mode_streamer CHECK (
    (mode = 'choice' AND offered_streamer_id IS NOT NULL)
    OR (mode = 'open' AND offered_streamer_id IS NULL)
  ),
  CONSTRAINT trade_requests_choice_position CHECK (
    accepted_choice_position IS NULL OR accepted_choice_position BETWEEN 1 AND 5
  ),
  CONSTRAINT trade_requests_completion CHECK (
    (
      status = 'completed'
      AND accepted_request_id IS NOT NULL
      AND accepted_user_card_id IS NOT NULL
      AND completed_at IS NOT NULL
      AND (
        (mode = 'choice' AND accepted_choice_position BETWEEN 1 AND 5 AND accepted_proposal_id IS NULL)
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
  )
);

CREATE UNIQUE INDEX idx_trade_requests_requester_request
  ON public.trade_requests (requester_user_id, request_id);
CREATE INDEX idx_trade_requests_requester_user_id ON public.trade_requests (requester_user_id);
CREATE INDEX idx_trade_requests_wanted_card_id ON public.trade_requests (wanted_card_id);
CREATE INDEX idx_trade_requests_wanted_streamer_id ON public.trade_requests (wanted_streamer_id);
CREATE INDEX idx_trade_requests_offered_streamer_id ON public.trade_requests (offered_streamer_id);
CREATE INDEX idx_trade_requests_accepted_by_user_id ON public.trade_requests (accepted_by_user_id);
CREATE INDEX idx_trade_requests_accepted_proposal_id ON public.trade_requests (accepted_proposal_id);
CREATE INDEX idx_trade_requests_accepted_user_card_id ON public.trade_requests (accepted_user_card_id);
CREATE INDEX idx_trade_requests_open_wanted_streamer
  ON public.trade_requests (status, wanted_streamer_id, created_at DESC, id DESC);
CREATE INDEX idx_trade_requests_open_offered_streamer
  ON public.trade_requests (status, offered_streamer_id);
CREATE INDEX idx_trade_requests_requester_status
  ON public.trade_requests (requester_user_id, status);

CREATE TRIGGER update_trade_requests_updated_at BEFORE UPDATE ON public.trade_requests
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

CREATE TABLE public.trade_request_choices (
  request_id uuid NOT NULL REFERENCES trade_requests(id) ON DELETE CASCADE,
  position smallint NOT NULL CHECK (position BETWEEN 1 AND 5),
  user_card_id uuid NOT NULL,
  card_id uuid REFERENCES cards(id) ON DELETE SET NULL,
  streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
  card_snapshot jsonb NOT NULL,
  -- この候補を選んだときに渡す枚数（1〜200。既存の出品枚数上限と同じ）
  quantity smallint NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 200),
  PRIMARY KEY (request_id, position),
  CONSTRAINT trade_request_choices_card_unique UNIQUE (request_id, card_id),
  CONSTRAINT trade_request_choices_user_card_unique UNIQUE (request_id, user_card_id)
);

CREATE INDEX idx_trade_request_choices_user_card_id ON public.trade_request_choices (user_card_id);
CREATE INDEX idx_trade_request_choices_card_id ON public.trade_request_choices (card_id);
CREATE INDEX idx_trade_request_choices_streamer_id ON public.trade_request_choices (streamer_id);

-- choice 候補の代表コピー（trade_request_choices.user_card_id）以外のコピー。
-- 書き込みは create_trade_request だけが行い、応諾時は選ばれた候補の全コピーを移転する。
CREATE TABLE public.trade_request_choice_extra_copies (
  request_id uuid NOT NULL,
  position smallint NOT NULL,
  user_card_id uuid NOT NULL,
  PRIMARY KEY (request_id, position, user_card_id),
  CONSTRAINT trade_request_choice_extra_copies_choice_fk
    FOREIGN KEY (request_id, position)
    REFERENCES public.trade_request_choices (request_id, position) ON DELETE CASCADE
);

CREATE INDEX idx_trade_request_choice_extra_copies_user_card_id
  ON public.trade_request_choice_extra_copies (user_card_id);

CREATE TABLE public.trade_request_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL REFERENCES trade_requests(id) ON DELETE CASCADE,
  proposer_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  offered_user_card_id uuid NOT NULL,
  offered_card_id uuid REFERENCES cards(id) ON DELETE SET NULL,
  offered_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
  offered_card_snapshot jsonb NOT NULL,
  wanted_card_id uuid REFERENCES cards(id) ON DELETE SET NULL,
  wanted_streamer_id uuid NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
  wanted_card_snapshot jsonb NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'won', 'lost', 'withdrawn', 'cancelled')),
  request_idempotency uuid NOT NULL,
  accepted_user_card_id uuid,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT trade_request_proposals_different_cards CHECK (
    offered_card_id IS NULL OR wanted_card_id IS NULL OR offered_card_id <> wanted_card_id
  ),
  CONSTRAINT trade_request_proposals_completion CHECK (
    (status = 'won' AND accepted_user_card_id IS NOT NULL AND completed_at IS NOT NULL)
    OR (status <> 'won' AND accepted_user_card_id IS NULL AND completed_at IS NULL)
  )
);

CREATE UNIQUE INDEX idx_trade_request_proposals_proposer_idempotency
  ON public.trade_request_proposals (proposer_user_id, request_idempotency);
CREATE UNIQUE INDEX idx_trade_request_proposals_active_request_proposer
  ON public.trade_request_proposals (request_id, proposer_user_id) WHERE status = 'active';
CREATE INDEX idx_trade_request_proposals_request_id ON public.trade_request_proposals (request_id);
CREATE INDEX idx_trade_request_proposals_proposer_user_id ON public.trade_request_proposals (proposer_user_id);
CREATE INDEX idx_trade_request_proposals_offered_user_card_id
  ON public.trade_request_proposals (offered_user_card_id);
CREATE INDEX idx_trade_request_proposals_offered_card_id ON public.trade_request_proposals (offered_card_id);
CREATE INDEX idx_trade_request_proposals_wanted_card_id ON public.trade_request_proposals (wanted_card_id);
CREATE INDEX idx_trade_request_proposals_offered_streamer_id
  ON public.trade_request_proposals (offered_streamer_id);
CREATE INDEX idx_trade_request_proposals_wanted_streamer_id
  ON public.trade_request_proposals (wanted_streamer_id);
CREATE INDEX idx_trade_request_proposals_accepted_user_card_id
  ON public.trade_request_proposals (accepted_user_card_id);
CREATE INDEX idx_trade_request_proposals_request_status
  ON public.trade_request_proposals (request_id, status, created_at DESC, id DESC);
CREATE INDEX idx_trade_request_proposals_proposer_status
  ON public.trade_request_proposals (proposer_user_id, status);

CREATE TRIGGER update_trade_request_proposals_updated_at BEFORE UPDATE ON public.trade_request_proposals
  FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- ============================================================
-- 2. コピー拘束（trade_copy_locked 系）への組み込み
-- ============================================================
-- 募集候補（open な募集）と有効な提案（active かつ親募集が open）が拘束するコピー。
-- trade_offers_enforce_copy_lock トリガーからも呼ぶ。
CREATE FUNCTION public.trade_copy_request_locked(p_user_card_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT
    EXISTS (
      SELECT 1
      FROM public.trade_request_choices c
      JOIN public.trade_requests r ON r.id = c.request_id
      WHERE c.user_card_id = p_user_card_id
        AND r.status = 'open'
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_request_choice_extra_copies ce
      JOIN public.trade_request_choices c
        ON c.request_id = ce.request_id AND c.position = ce.position
      JOIN public.trade_requests r ON r.id = c.request_id
      WHERE ce.user_card_id = p_user_card_id
        AND r.status = 'open'
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_request_proposals p
      JOIN public.trade_requests r ON r.id = p.request_id
      WHERE p.offered_user_card_id = p_user_card_id
        AND p.status = 'active'
        AND r.status = 'open'
    )
$$;

CREATE FUNCTION public.trade_copy_locked_excluding(
  p_user_card_id uuid,
  p_offer_id uuid,
  p_auction_id uuid,
  p_bid_id uuid,
  p_request_id uuid,
  p_proposal_id uuid
) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT
    EXISTS (
      SELECT 1 FROM public.trade_offers o
      WHERE o.offered_user_card_id = p_user_card_id
        AND o.status = 'open'
        AND o.id IS DISTINCT FROM p_offer_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_offer_extra_copies oe
      JOIN public.trade_offers o ON o.id = oe.offer_id
      WHERE oe.user_card_id = p_user_card_id
        AND o.status = 'open'
        AND o.id IS DISTINCT FROM p_offer_id
    )
    OR EXISTS (
      SELECT 1 FROM public.trade_auctions a
      WHERE a.offered_user_card_id = p_user_card_id
        AND a.status = 'open'
        AND a.id IS DISTINCT FROM p_auction_id
        AND public.trade_auction_holds_cards(a.id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_auction_extra_copies ae
      JOIN public.trade_auctions a ON a.id = ae.auction_id
      WHERE ae.user_card_id = p_user_card_id
        AND a.status = 'open'
        AND a.id IS DISTINCT FROM p_auction_id
        AND public.trade_auction_holds_cards(a.id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_auction_bid_items i
      JOIN public.trade_auction_bids b ON b.id = i.bid_id
      WHERE i.user_card_id = p_user_card_id
        AND b.status = 'active'
        AND b.id IS DISTINCT FROM p_bid_id
        AND public.trade_auction_holds_cards(b.auction_id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_request_choices c
      JOIN public.trade_requests r ON r.id = c.request_id
      WHERE c.user_card_id = p_user_card_id
        AND r.status = 'open'
        AND r.id IS DISTINCT FROM p_request_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_request_choice_extra_copies ce
      JOIN public.trade_request_choices c
        ON c.request_id = ce.request_id AND c.position = ce.position
      JOIN public.trade_requests r ON r.id = c.request_id
      WHERE ce.user_card_id = p_user_card_id
        AND r.status = 'open'
        AND r.id IS DISTINCT FROM p_request_id
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_request_proposals p
      JOIN public.trade_requests r ON r.id = p.request_id
      WHERE p.offered_user_card_id = p_user_card_id
        AND p.status = 'active'
        AND r.status = 'open'
        AND p.id IS DISTINCT FROM p_proposal_id
    )
$$;

-- 既存4引数版は互換ラッパーとして残す（既存の accept_trade_offer / 入札 / 成立が呼ぶ）。
CREATE OR REPLACE FUNCTION public.trade_copy_locked_excluding(
  p_user_card_id uuid,
  p_offer_id uuid,
  p_auction_id uuid,
  p_bid_id uuid
) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT public.trade_copy_locked_excluding(
    p_user_card_id, p_offer_id, p_auction_id, p_bid_id, NULL::uuid, NULL::uuid
  )
$$;

CREATE OR REPLACE FUNCTION public.trade_copy_locked(p_user_card_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT public.trade_copy_locked_excluding(
    p_user_card_id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid
  )
$$;

-- 直接 INSERT 経路（旧アプリ・ロールバック）でも募集候補・提案コピーとの二重拘束を防ぐ。
-- 代表コピーどうしの重複は従来どおり部分UNIQUEの23505に任せる。
CREATE OR REPLACE FUNCTION public.trade_offers_enforce_copy_lock() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_owner uuid;
BEGIN
  IF NEW.status IS DISTINCT FROM 'open' THEN
    RETURN NEW;
  END IF;

  SELECT user_id INTO v_owner
  FROM public.user_cards
  WHERE id = NEW.offered_user_card_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  IF v_owner IS DISTINCT FROM NEW.offerer_user_id THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'TRADE_CARD_NOT_OWNED';
  END IF;

  -- 別の文として評価するので、ロック待ちの間に commit された拘束も見える。
  IF public.trade_copy_auction_locked(NEW.offered_user_card_id)
     OR public.trade_copy_offer_extra_locked(NEW.offered_user_card_id)
     OR public.trade_copy_request_locked(NEW.offered_user_card_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'TRADE_CARD_LOCKED';
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================
-- 3. 共通ヘルパー
-- ============================================================
-- カードが指定ユーザーから可視か（active かつ、所持または配信者が未所持を公開）。
-- 既存の cardVisibleTo() と同じ規則。
CREATE FUNCTION public.trade_request_card_visible(p_user_id uuid, p_card_id uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.cards c
    JOIN public.streamers s ON s.id = c.streamer_id
    WHERE c.id = p_card_id
      AND c.is_active = TRUE
      AND (
        s.show_unowned_cards = TRUE
        OR EXISTS (
          SELECT 1 FROM public.user_cards uc
          WHERE uc.user_id = p_user_id AND uc.card_id = c.id
        )
      )
  )
$$;

CREATE FUNCTION public.trade_request_choices_json(p_request_id uuid) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    jsonb_agg(to_jsonb(c) ORDER BY c.position),
    '[]'::jsonb
  )
  FROM public.trade_request_choices c
  WHERE c.request_id = p_request_id
$$;

-- 同じ request_id の募集が要求内容と一致するか（カード定義削除で card_id が NULL の
-- 場合はその比較を省略する）。
CREATE FUNCTION public.trade_request_create_matches(
  p_trade_request_id uuid,
  p_wanted_card_id uuid,
  p_mode text,
  p_choice_ids uuid[],
  p_choice_quantities smallint[]
) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT
    r.mode = p_mode
    AND (r.wanted_card_id IS NULL OR r.wanted_card_id = p_wanted_card_id)
    AND (
      p_mode = 'open'
      OR (
        coalesce(cardinality(p_choice_ids), 0)
          = coalesce(cardinality(p_choice_quantities), 0)
        AND (SELECT count(*) FROM public.trade_request_choices c WHERE c.request_id = r.id)
          = coalesce(cardinality(p_choice_ids), 0)
        AND NOT EXISTS (
          SELECT 1
          FROM unnest(
            coalesce(p_choice_ids, ARRAY[]::uuid[]),
            coalesce(p_choice_quantities, ARRAY[]::smallint[])
          ) AS x(card_id, quantity)
          WHERE NOT EXISTS (
            SELECT 1
            FROM public.trade_request_choices c
            WHERE c.request_id = r.id
              AND c.quantity = x.quantity
              AND (c.card_id IS NULL OR c.card_id = x.card_id)
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.trade_request_choices c
          WHERE c.request_id = r.id
            AND NOT EXISTS (
              SELECT 1
              FROM unnest(
                coalesce(p_choice_ids, ARRAY[]::uuid[]),
                coalesce(p_choice_quantities, ARRAY[]::smallint[])
              ) AS x(card_id, quantity)
              WHERE x.quantity = c.quantity
                AND (c.card_id IS NULL OR c.card_id = x.card_id)
            )
        )
      )
    )
  FROM public.trade_requests r
  WHERE r.id = p_trade_request_id
$$;

CREATE FUNCTION public.trade_request_proposal_matches(
  p_proposal_id uuid,
  p_trade_request_id uuid,
  p_wanted_card_id uuid
) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT
    p.request_id = p_trade_request_id
    AND (p.offered_card_id IS NULL OR p.offered_card_id = r.wanted_card_id)
    AND (p.wanted_card_id IS NULL OR p.wanted_card_id = p_wanted_card_id)
  FROM public.trade_request_proposals p
  JOIN public.trade_requests r ON r.id = p.request_id
  WHERE p.id = p_proposal_id
$$;

-- ============================================================
-- 4. 募集作成
-- ============================================================
CREATE FUNCTION public.create_trade_request(
  p_twitch_user_id text,
  p_wanted_card_id uuid,
  p_choice_card_ids uuid[],
  p_choice_quantities smallint[],
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_existing public.trade_requests%ROWTYPE;
  v_choice_ids uuid[];
  v_choice_quantities smallint[];
  v_choice_count integer;
  v_owned_count integer;
  v_active_count integer;
  v_streamer_count integer;
  v_choice_streamer_id uuid;
  v_wanted_card public.cards%ROWTYPE;
  v_wanted_streamer public.streamers%ROWTYPE;
  v_choice_streamer public.streamers%ROWTYPE;
  v_mode text;
  v_open_count integer;
  v_locked_count integer;
  v_pos integer;
  v_selected_ids uuid[];
  v_all_ids uuid[];
  v_offset integer;
  v_pinned_ids uuid[];
  v_choice_insert_count integer;
  v_extra_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_wanted_card_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  -- open はコピーロックがないため、募集主の users 行で作成を直列化する。
  PERFORM 1 FROM public.users WHERE id = v_user_id FOR NO KEY UPDATE;

  v_choice_ids := coalesce(p_choice_card_ids, ARRAY[]::uuid[]);
  v_choice_quantities := coalesce(p_choice_quantities, ARRAY[]::smallint[]);
  v_all_ids := ARRAY[]::uuid[];
  v_choice_count := cardinality(v_choice_ids);
  IF v_choice_count > 5
     OR cardinality(v_choice_quantities) <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;
  -- 候補ごとの枚数は 1〜200（既存の出品枚数上限と同じ）。
  IF EXISTS (
    SELECT 1
    FROM unnest(v_choice_quantities) AS q(quantity)
    WHERE q.quantity IS NULL OR q.quantity < 1 OR q.quantity > 200
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;
  IF v_choice_count > 0
     AND (
       SELECT count(DISTINCT x.card_id)
       FROM unnest(v_choice_ids) AS x(card_id)
     ) <> v_choice_count THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
  END IF;
  v_mode := CASE WHEN v_choice_count = 0 THEN 'open' ELSE 'choice' END;

  -- 冪等リプレイ（すべての検証より前）。同じ request_id でも枚数・候補が
  -- 一致しない場合は conflict として拒否する。
  SELECT * INTO v_request FROM public.trade_requests
  WHERE requester_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    IF NOT public.trade_request_create_matches(
      v_request.id, p_wanted_card_id, v_mode, v_choice_ids, v_choice_quantities
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'request', to_jsonb(v_request),
      'choices', public.trade_request_choices_json(v_request.id),
      'idempotentReplay', true
    );
  END IF;

  IF v_choice_count > 0 THEN
    -- (1) 所有確認を有効性・配信者・allowlist より前に置く（未所持カードの存在を探れない）。
    SELECT count(*) INTO v_owned_count
    FROM (
      SELECT DISTINCT x.card_id FROM unnest(v_choice_ids) AS x(card_id)
    ) AS ids
    WHERE EXISTS (
      SELECT 1 FROM public.user_cards uc
      WHERE uc.user_id = v_user_id AND uc.card_id = ids.card_id
    );
    IF v_owned_count <> v_choice_count THEN
      RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
    END IF;

    -- (2) 候補カードの有効性。
    SELECT count(*) INTO v_active_count
    FROM public.cards c
    WHERE c.id = ANY(v_choice_ids) AND c.is_active = TRUE;
    IF v_active_count <> v_choice_count THEN
      RETURN jsonb_build_object('success', false, 'error', 'OFFERED_CARD_INACTIVE');
    END IF;

    -- (3) 同じカード同士を拒否。
    IF EXISTS (
      SELECT 1 FROM unnest(v_choice_ids) AS x(card_id) WHERE x.card_id = p_wanted_card_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
    END IF;

    -- (4) 候補は全員同じ配信者（コレクション）に限る。
    SELECT count(DISTINCT c.streamer_id) INTO v_streamer_count
    FROM public.cards c WHERE c.id = ANY(v_choice_ids);
    IF v_streamer_count <> 1 THEN
      RETURN jsonb_build_object('success', false, 'error', 'INVALID_REQUEST');
    END IF;
    SELECT c.streamer_id INTO v_choice_streamer_id
    FROM public.cards c WHERE c.id = v_choice_ids[1];
  END IF;

  -- A の可視性（不存在・非公開・無効を区別しない）。
  IF NOT public.trade_request_card_visible(v_user_id, p_wanted_card_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
  END IF;
  SELECT * INTO v_wanted_card FROM public.cards WHERE id = p_wanted_card_id;
  SELECT * INTO v_wanted_streamer FROM public.streamers WHERE id = v_wanted_card.streamer_id;

  -- ゲート。
  IF coalesce(v_wanted_streamer.trade_enabled, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF v_choice_count > 0 THEN
    SELECT * INTO v_choice_streamer FROM public.streamers WHERE id = v_choice_streamer_id;
    IF NOT FOUND OR coalesce(v_choice_streamer.trade_enabled, false) IS NOT TRUE THEN
      RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
    END IF;
    IF v_choice_streamer_id <> v_wanted_card.streamer_id
       AND (
         coalesce(v_choice_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
         OR coalesce(v_wanted_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
       ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
    END IF;
  END IF;

  -- wantable。
  IF v_wanted_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;

  -- 交換対象の制限（候補配信者の allowlist に A が含まれること）。
  IF v_choice_count > 0
     AND EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_rules r
       WHERE r.streamer_id = v_choice_streamer_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_items i
       WHERE i.streamer_id = v_choice_streamer_id
         AND i.wanted_card_id = p_wanted_card_id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  IF v_choice_count > 0 THEN
    -- (1) 候補カードの空きコピーを id 昇順に全ロック（候補分の合計枚数に関係なく
    -- 同じカードの空きコピーを全部ロックし、後続の出品・入札・応諾を直列化する）。
    PERFORM 1
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = ANY(v_choice_ids)
      AND NOT public.trade_copy_locked(uc.id)
    ORDER BY uc.id
    FOR UPDATE;

    -- ロック取得後に並行再送の先行 commit を再確認（上限・枚数判定より前）。
    SELECT * INTO v_existing FROM public.trade_requests
    WHERE requester_user_id = v_user_id AND request_id = p_request_id;
    IF FOUND THEN
      IF NOT public.trade_request_create_matches(
        v_existing.id, p_wanted_card_id, v_mode, v_choice_ids, v_choice_quantities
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

    -- 募集上限（10件）。
    SELECT count(*) INTO v_open_count
    FROM public.trade_requests
    WHERE requester_user_id = v_user_id AND status = 'open';
    IF v_open_count >= 10 THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_LIMIT');
    END IF;

    -- 候補ごとに最古の空きコピーを必要枚数ぶん選び、全候補の ID を集める。
    -- 最初の一括ロック待ちの間に新たに空いたコピーもここで見えることがあるため、
    -- 選定した ID を改めてロックしてから所有・非拘束を数え直す（次の段）。
    FOR v_pos IN 1..v_choice_count LOOP
      SELECT array_agg(picked.id ORDER BY picked.obtained_at ASC, picked.id ASC)
      INTO v_selected_ids
      FROM (
        SELECT uc.id, uc.obtained_at
        FROM public.user_cards uc
        WHERE uc.user_id = v_user_id
          AND uc.card_id = v_choice_ids[v_pos]
          AND NOT public.trade_copy_locked(uc.id)
        ORDER BY uc.obtained_at ASC, uc.id ASC
        LIMIT v_choice_quantities[v_pos]
      ) AS picked;
      IF coalesce(cardinality(v_selected_ids), 0) <> v_choice_quantities[v_pos] THEN
        RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
      END IF;
      v_all_ids := v_all_ids || v_selected_ids;
    END LOOP;

    -- 選定した全コピーを id 昇順で再ロックし、ロック後の新しい文で
    -- 募集主所有かつ非拘束であることを数え直す。待機中に他の出品・入札・
    -- 移動が確定していればここで足りなくなり、二重拘束を防ぐ。
    PERFORM 1
    FROM public.user_cards uc
    WHERE uc.id = ANY(v_all_ids)
    ORDER BY uc.id
    FOR UPDATE;
    SELECT count(*) INTO v_locked_count
    FROM public.user_cards uc
    WHERE uc.id = ANY(v_all_ids)
      AND uc.user_id = v_user_id
      AND NOT public.trade_copy_locked(uc.id);
    IF v_locked_count <> cardinality(v_all_ids) THEN
      RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
    END IF;
  ELSE
    SELECT count(*) INTO v_open_count
    FROM public.trade_requests
    WHERE requester_user_id = v_user_id AND status = 'open';
    IF v_open_count >= 10 THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_LIMIT');
    END IF;
  END IF;

  -- 募集行。並行する同一 request_id は ON CONFLICT で既存行を読み直す。
  INSERT INTO public.trade_requests (
    requester_user_id, wanted_card_id, wanted_streamer_id, wanted_card_snapshot,
    mode, offered_streamer_id, request_id
  ) VALUES (
    v_user_id, v_wanted_card.id, v_wanted_card.streamer_id,
    jsonb_build_object('name', v_wanted_card.name, 'rarity', v_wanted_card.rarity, 'imageUrl', v_wanted_card.image_url),
    v_mode,
    CASE WHEN v_mode = 'choice' THEN v_choice_streamer_id ELSE NULL END,
    p_request_id
  )
  ON CONFLICT (requester_user_id, request_id) DO NOTHING
  RETURNING * INTO v_request;

  IF NOT FOUND THEN
    SELECT * INTO v_request FROM public.trade_requests
    WHERE requester_user_id = v_user_id AND request_id = p_request_id;
    IF NOT FOUND OR NOT public.trade_request_create_matches(
      v_request.id, p_wanted_card_id, v_mode, v_choice_ids, v_choice_quantities
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'request', to_jsonb(v_request),
      'choices', public.trade_request_choices_json(v_request.id),
      'idempotentReplay', true
    );
  END IF;

  IF v_choice_count > 0 THEN
    -- 入力順（position）のまま、確定・再ロック済みの ID を候補ごとに切り出し、
    -- 代表1枚を choices、残りを extra_copies に登録する（ここで選び直さない）。
    v_offset := 0;
    FOR v_pos IN 1..v_choice_count LOOP
      v_pinned_ids := v_all_ids[(v_offset + 1):(v_offset + v_choice_quantities[v_pos])];
      v_offset := v_offset + v_choice_quantities[v_pos];
      IF coalesce(cardinality(v_pinned_ids), 0) <> v_choice_quantities[v_pos] THEN
        RAISE EXCEPTION 'TRADE_REQUEST_CHOICE_SELECT_MISMATCH';
      END IF;

      INSERT INTO public.trade_request_choices (
        request_id, position, user_card_id, card_id, streamer_id, card_snapshot, quantity
      )
      SELECT
        v_request.id, v_pos, v_pinned_ids[1], c.id, c.streamer_id,
        jsonb_build_object('name', c.name, 'rarity', c.rarity, 'imageUrl', c.image_url),
        v_choice_quantities[v_pos]
      FROM public.cards c
      WHERE c.id = v_choice_ids[v_pos];
      GET DIAGNOSTICS v_choice_insert_count = ROW_COUNT;
      IF v_choice_insert_count <> 1 THEN
        RAISE EXCEPTION 'TRADE_REQUEST_CHOICE_INSERT_MISMATCH';
      END IF;

      INSERT INTO public.trade_request_choice_extra_copies (request_id, position, user_card_id)
      SELECT v_request.id, v_pos, extra.user_card_id
      FROM unnest(v_pinned_ids[2:]) AS extra(user_card_id);
      GET DIAGNOSTICS v_extra_count = ROW_COUNT;
      IF v_extra_count <> v_choice_quantities[v_pos] - 1 THEN
        RAISE EXCEPTION 'TRADE_REQUEST_CHOICE_EXTRA_INSERT_MISMATCH';
      END IF;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'request', to_jsonb(v_request),
    'choices', public.trade_request_choices_json(v_request.id),
    'idempotentReplay', false
  );
END;
$$;

-- ============================================================
-- 5. 募集キャンセル
-- ============================================================
CREATE FUNCTION public.cancel_trade_request(
  p_twitch_user_id text,
  p_trade_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT * INTO v_request FROM public.trade_requests WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND OR v_request.requester_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;
  IF v_request.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;

  UPDATE public.trade_requests
  SET status = 'cancelled', updated_at = now()
  WHERE id = p_trade_request_id;

  UPDATE public.trade_request_proposals
  SET status = 'cancelled', updated_at = now()
  WHERE request_id = p_trade_request_id AND status = 'active';

  RETURN jsonb_build_object('success', true, 'tradeRequestId', p_trade_request_id);
END;
$$;

-- ============================================================
-- 6. choice 応諾
-- ============================================================
CREATE FUNCTION public.accept_trade_request_choice(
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

  -- A の定義が削除済みなら募集を閉じる。
  IF v_request.wanted_card_id IS NULL THEN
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
-- 7. 提案作成
-- ============================================================
CREATE FUNCTION public.create_trade_request_proposal(
  p_twitch_user_id text,
  p_trade_request_id uuid,
  p_wanted_card_id uuid,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_proposal public.trade_request_proposals%ROWTYPE;
  v_existing public.trade_request_proposals%ROWTYPE;
  v_offered_card public.cards%ROWTYPE;
  v_wanted_card public.cards%ROWTYPE;
  v_offered_streamer public.streamers%ROWTYPE;
  v_wanted_streamer public.streamers%ROWTYPE;
  v_proposal_count integer;
  v_request_proposal_count integer;
  v_copy_ids uuid[];
  v_locked_count integer;
  v_constraint text;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_request_id IS NULL
     OR p_wanted_card_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT * INTO v_request FROM public.trade_requests
  WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;

  -- 冪等リプレイ（状態・自己提案・モード判定より前）。
  SELECT * INTO v_existing FROM public.trade_request_proposals
  WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id;
  IF FOUND THEN
    IF NOT public.trade_request_proposal_matches(
      v_existing.id, p_trade_request_id, p_wanted_card_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'proposal', to_jsonb(v_existing),
      'idempotentReplay', true
    );
  END IF;

  IF v_request.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;
  IF v_request.mode <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  IF v_request.requester_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SELF_PROPOSAL_FORBIDDEN');
  END IF;
  IF v_request.wanted_card_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 提案者の users 行をロックし、提案上限の判定を直列化する。
  PERFORM 1 FROM public.users WHERE id = v_user_id FOR NO KEY UPDATE;

  -- users 行ロック後に並行再送の先行 commit を再確認する（別募集への同時提案で
  -- 上限判定より先にリプレイを返すため）。
  SELECT * INTO v_existing FROM public.trade_request_proposals
  WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id;
  IF FOUND THEN
    IF NOT public.trade_request_proposal_matches(
      v_existing.id, p_trade_request_id, p_wanted_card_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'proposal', to_jsonb(v_existing),
      'idempotentReplay', true
    );
  END IF;

  -- 提案者が A を所持していること（所有確認を有効性・可視性より前）。
  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards
    WHERE user_id = v_user_id AND card_id = v_request.wanted_card_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  -- B は提案者・募集主の両方から可視であること。
  IF NOT public.trade_request_card_visible(v_user_id, p_wanted_card_id)
     OR NOT public.trade_request_card_visible(v_request.requester_user_id, p_wanted_card_id) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
  END IF;

  SELECT * INTO v_offered_card FROM public.cards WHERE id = v_request.wanted_card_id;
  SELECT * INTO v_wanted_card FROM public.cards WHERE id = p_wanted_card_id;
  IF v_offered_card.id IS NULL OR v_offered_card.is_active IS NOT TRUE
     OR v_wanted_card.id IS NULL OR v_wanted_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_UNAVAILABLE');
  END IF;
  IF v_offered_card.id = v_wanted_card.id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SAME_CARD');
  END IF;

  -- wantable（A は募集の求めるカード、B は提案が求めるカードの両方）。
  IF v_offered_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;
  IF v_wanted_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;

  SELECT * INTO v_offered_streamer FROM public.streamers WHERE id = v_offered_card.streamer_id;
  SELECT * INTO v_wanted_streamer FROM public.streamers WHERE id = v_wanted_card.streamer_id;
  IF NOT FOUND OR coalesce(v_offered_streamer.trade_enabled, false) IS NOT TRUE
     OR coalesce(v_wanted_streamer.trade_enabled, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF v_offered_card.streamer_id <> v_wanted_card.streamer_id
     AND (
       coalesce(v_offered_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
       OR coalesce(v_wanted_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_rules r
       WHERE r.streamer_id = v_offered_card.streamer_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_items i
       WHERE i.streamer_id = v_offered_card.streamer_id
         AND i.wanted_card_id = v_wanted_card.id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  -- 上限（提案者10件、募集20件、同一募集への自分の active は1件）。
  SELECT count(*) INTO v_proposal_count
  FROM public.trade_request_proposals
  WHERE proposer_user_id = v_user_id AND status = 'active';
  IF v_proposal_count >= 10 THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_LIMIT');
  END IF;
  SELECT count(*) INTO v_request_proposal_count
  FROM public.trade_request_proposals
  WHERE request_id = p_trade_request_id AND status = 'active';
  IF v_request_proposal_count >= 20 THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_LIMIT');
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.trade_request_proposals
    WHERE request_id = p_trade_request_id
      AND proposer_user_id = v_user_id
      AND status = 'active'
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_ALREADY_EXISTS');
  END IF;

  -- A の空きコピーを id 昇順に全ロック → 最古の1枚を選定 → 再ロック・再確認。
  PERFORM 1
  FROM public.user_cards uc
  WHERE uc.user_id = v_user_id
    AND uc.card_id = v_offered_card.id
    AND NOT public.trade_copy_locked(uc.id)
  ORDER BY uc.id
  FOR UPDATE;

  -- ロック後に並行再送の先行 commit を再確認。
  SELECT * INTO v_existing FROM public.trade_request_proposals
  WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id;
  IF FOUND THEN
    IF NOT public.trade_request_proposal_matches(
      v_existing.id, p_trade_request_id, p_wanted_card_id
    ) THEN
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    END IF;
    RETURN jsonb_build_object(
      'success', true,
      'proposal', to_jsonb(v_existing),
      'idempotentReplay', true
    );
  END IF;

  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
  INTO v_copy_ids
  FROM (
    SELECT uc.id, uc.obtained_at
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_offered_card.id
      AND NOT public.trade_copy_locked(uc.id)
    ORDER BY uc.obtained_at ASC, uc.id ASC
    LIMIT 1
  ) AS candidate;
  IF coalesce(cardinality(v_copy_ids), 0) < 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;
  PERFORM 1 FROM public.user_cards WHERE id = ANY(v_copy_ids) ORDER BY id FOR UPDATE;
  SELECT count(*) INTO v_locked_count
  FROM public.user_cards uc
  WHERE uc.id = ANY(v_copy_ids)
    AND uc.user_id = v_user_id
    AND NOT public.trade_copy_locked(uc.id);
  IF v_locked_count <> 1 THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  BEGIN
    INSERT INTO public.trade_request_proposals (
      request_id, proposer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
      offered_card_snapshot, wanted_card_id, wanted_streamer_id, wanted_card_snapshot,
      request_idempotency
    ) VALUES (
      p_trade_request_id, v_user_id, v_copy_ids[1], v_offered_card.id, v_offered_card.streamer_id,
      jsonb_build_object('name', v_offered_card.name, 'rarity', v_offered_card.rarity, 'imageUrl', v_offered_card.image_url),
      v_wanted_card.id, v_wanted_card.streamer_id,
      jsonb_build_object('name', v_wanted_card.name, 'rarity', v_wanted_card.rarity, 'imageUrl', v_wanted_card.image_url),
      p_request_id
    )
    RETURNING * INTO v_proposal;
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS v_constraint = CONSTRAINT_NAME;
    IF v_constraint = 'idx_trade_request_proposals_proposer_idempotency' THEN
      SELECT * INTO v_proposal FROM public.trade_request_proposals
      WHERE proposer_user_id = v_user_id AND request_idempotency = p_request_id;
      IF FOUND AND public.trade_request_proposal_matches(
        v_proposal.id, p_trade_request_id, p_wanted_card_id
      ) THEN
        RETURN jsonb_build_object(
          'success', true,
          'proposal', to_jsonb(v_proposal),
          'idempotentReplay', true
        );
      END IF;
      RETURN jsonb_build_object('success', false, 'error', 'REQUEST_ID_CONFLICT');
    ELSIF v_constraint = 'idx_trade_request_proposals_active_request_proposer' THEN
      RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_ALREADY_EXISTS');
    ELSE
      RAISE;
    END IF;
  END;

  RETURN jsonb_build_object(
    'success', true,
    'proposal', to_jsonb(v_proposal),
    'idempotentReplay', false
  );
END;
$$;

-- ============================================================
-- 8. 提案取り下げ
-- ============================================================
CREATE FUNCTION public.withdraw_trade_request_proposal(
  p_twitch_user_id text,
  p_trade_request_id uuid,
  p_proposal_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_proposal public.trade_request_proposals%ROWTYPE;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_request_id IS NULL OR p_proposal_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT * INTO v_request FROM public.trade_requests
  WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_NOT_FOUND');
  END IF;
  SELECT * INTO v_proposal FROM public.trade_request_proposals
  WHERE id = p_proposal_id AND request_id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND OR v_proposal.proposer_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_NOT_FOUND');
  END IF;
  IF v_proposal.status = 'withdrawn' THEN
    RETURN jsonb_build_object('success', true, 'proposalId', p_proposal_id, 'idempotentReplay', true);
  END IF;
  IF v_proposal.status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_NOT_ACTIVE');
  END IF;

  UPDATE public.trade_request_proposals
  SET status = 'withdrawn', updated_at = now()
  WHERE id = p_proposal_id;

  RETURN jsonb_build_object('success', true, 'proposalId', p_proposal_id, 'idempotentReplay', false);
END;
$$;

-- ============================================================
-- 9. 提案採用
-- ============================================================
CREATE FUNCTION public.accept_trade_request_proposal(
  p_twitch_user_id text,
  p_trade_request_id uuid,
  p_proposal_id uuid,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_request public.trade_requests%ROWTYPE;
  v_proposal public.trade_request_proposals%ROWTYPE;
  v_history public.trade_offers%ROWTYPE;
  v_offered_card public.cards%ROWTYPE;
  v_wanted_card public.cards%ROWTYPE;
  v_offered_streamer public.streamers%ROWTYPE;
  v_wanted_streamer public.streamers%ROWTYPE;
  v_lock_ids uuid[];
  v_payer_ids uuid[];
  v_payer_locked_count integer;
  v_payer_update_count integer;
  v_offered_update_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_request_id IS NULL
     OR p_proposal_id IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;
  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  SELECT * INTO v_request FROM public.trade_requests
  WHERE id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND OR v_request.requester_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_FOUND');
  END IF;

  -- 冪等リプレイ（状態・ゲートより前）。提案行が消えていても履歴行で応答できる。
  IF v_request.status = 'completed'
     AND v_request.accepted_proposal_id = p_proposal_id
     AND v_request.accepted_request_id = p_request_id THEN
    SELECT * INTO v_history FROM public.trade_offers
    WHERE accepted_request_id = p_request_id
      AND offerer_user_id = v_request.requester_user_id
      AND status = 'completed'
    ORDER BY completed_at DESC LIMIT 1;
    RETURN jsonb_build_object(
      'success', true,
      'tradeRequestId', v_request.id,
      'receivedCardSnapshot', coalesce(v_history.wanted_card_snapshot, v_request.wanted_card_snapshot),
      'givenCardSnapshot', v_history.offered_card_snapshot,
      'receivedCardId', coalesce(v_history.wanted_card_id, v_request.wanted_card_id),
      'givenCardId', v_history.offered_card_id,
      'receivedQuantity', 1,
      'givenQuantity', 1,
      'receivedUserCardId', v_history.accepted_user_card_id,
      'givenUserCardId', v_history.offered_user_card_id,
      'idempotentReplay', true
    );
  END IF;

  SELECT * INTO v_proposal FROM public.trade_request_proposals
  WHERE id = p_proposal_id AND request_id = p_trade_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_NOT_FOUND');
  END IF;

  IF v_request.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_NOT_OPEN');
  END IF;
  IF v_request.mode <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;
  IF v_proposal.status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_NOT_ACTIVE');
  END IF;

  -- A の定義が削除済みなら募集と全 active 提案を閉じる。
  IF v_request.wanted_card_id IS NULL THEN
    UPDATE public.trade_requests SET status = 'cancelled', updated_at = now()
    WHERE id = v_request.id;
    UPDATE public.trade_request_proposals
    SET status = 'cancelled', updated_at = now()
    WHERE request_id = v_request.id AND status = 'active';
    RETURN jsonb_build_object('success', false, 'error', 'REQUEST_INVALID');
  END IF;

  -- 提案側のカード（A のコピーまたは求める B）だけが削除された場合は、
  -- その提案だけを閉じる。無関係な他の提案や募集全体を巻き込まない。
  IF v_proposal.offered_card_id IS NULL
     OR v_proposal.wanted_card_id IS NULL THEN
    UPDATE public.trade_request_proposals
    SET status = 'cancelled', updated_at = now()
    WHERE id = v_proposal.id;
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_INVALID');
  END IF;

  IF v_proposal.offered_card_id <> v_request.wanted_card_id THEN
    UPDATE public.trade_request_proposals
    SET status = 'cancelled', updated_at = now()
    WHERE id = v_proposal.id;
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_INVALID');
  END IF;

  SELECT * INTO v_offered_card FROM public.cards WHERE id = v_proposal.offered_card_id;
  SELECT * INTO v_wanted_card FROM public.cards WHERE id = v_proposal.wanted_card_id;
  IF NOT FOUND OR v_offered_card.is_active IS NOT TRUE
     OR v_wanted_card.id IS NULL OR v_wanted_card.is_active IS NOT TRUE THEN
    UPDATE public.trade_request_proposals
    SET status = 'cancelled', updated_at = now()
    WHERE id = v_proposal.id;
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_INVALID');
  END IF;

  IF v_offered_card.trade_wantable IS NOT TRUE
     OR v_wanted_card.trade_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;

  SELECT * INTO v_offered_streamer FROM public.streamers WHERE id = v_offered_card.streamer_id;
  SELECT * INTO v_wanted_streamer FROM public.streamers WHERE id = v_wanted_card.streamer_id;
  IF NOT FOUND OR coalesce(v_offered_streamer.trade_enabled, false) IS NOT TRUE
     OR coalesce(v_wanted_streamer.trade_enabled, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF v_offered_card.streamer_id <> v_wanted_card.streamer_id
     AND (
       coalesce(v_offered_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
       OR coalesce(v_wanted_streamer.cross_channel_trade_enabled, false) IS NOT TRUE
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;
  IF EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_rules r
       WHERE r.streamer_id = v_offered_card.streamer_id
     )
     AND NOT EXISTS (
       SELECT 1 FROM public.trade_wanted_allowlist_items i
       WHERE i.streamer_id = v_offered_card.streamer_id
         AND i.wanted_card_id = v_wanted_card.id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  -- 提案の A コピー + 募集主の B 空きコピー候補を id 昇順で1文ロック。
  SELECT array_agg(lock_target.id) INTO v_lock_ids
  FROM (
    SELECT v_proposal.offered_user_card_id AS id
    UNION
    SELECT uc.id
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_proposal.wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
  ) AS lock_target;

  PERFORM 1
  FROM public.user_cards
  WHERE id = ANY(v_lock_ids)
  ORDER BY id
  FOR UPDATE;

  -- 提案の A コピーが提案者所有で、この提案以外に拘束されていないこと。
  IF NOT EXISTS (
    SELECT 1
    FROM public.user_cards uc
    WHERE uc.id = v_proposal.offered_user_card_id
      AND uc.user_id = v_proposal.proposer_user_id
      AND NOT public.trade_copy_locked_excluding(
        uc.id, NULL::uuid, NULL::uuid, NULL::uuid, NULL::uuid, v_proposal.id
      )
  ) THEN
    UPDATE public.trade_request_proposals
    SET status = 'lost', updated_at = now()
    WHERE id = v_proposal.id;
    RETURN jsonb_build_object('success', false, 'error', 'PROPOSAL_INVALID');
  END IF;

  -- 募集主の B コピーを最古の1枚選定し、再ロック・再確認。
  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
  INTO v_payer_ids
  FROM (
    SELECT uc.id, uc.obtained_at
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_proposal.wanted_card_id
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

  -- 所有権移転: A（提案者→募集主）、B（募集主→提案者）。
  UPDATE public.user_cards
  SET user_id = v_request.requester_user_id, obtained_at = now()
  WHERE id = v_proposal.offered_user_card_id AND user_id = v_proposal.proposer_user_id;
  GET DIAGNOSTICS v_offered_update_count = ROW_COUNT;
  IF v_offered_update_count <> 1 THEN
    RAISE EXCEPTION 'TRADE_REQUEST_OFFERED_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.user_cards
  SET user_id = v_proposal.proposer_user_id, obtained_at = now()
  WHERE id = v_payer_ids[1] AND user_id = v_user_id;
  GET DIAGNOSTICS v_payer_update_count = ROW_COUNT;
  IF v_payer_update_count <> 1 THEN
    RAISE EXCEPTION 'TRADE_REQUEST_PAYER_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.trade_request_proposals SET
    status = 'won',
    accepted_user_card_id = v_payer_ids[1],
    completed_at = now(),
    updated_at = now()
  WHERE id = v_proposal.id;

  UPDATE public.trade_requests SET
    status = 'completed',
    accepted_by_user_id = v_proposal.proposer_user_id,
    accepted_request_id = p_request_id,
    accepted_proposal_id = v_proposal.id,
    accepted_user_card_id = v_proposal.offered_user_card_id,
    completed_at = now(),
    updated_at = now()
  WHERE id = v_request.id;

  UPDATE public.trade_request_proposals
  SET status = 'lost', updated_at = now()
  WHERE request_id = v_request.id AND id <> v_proposal.id AND status = 'active';

  -- 履歴行（募集主視点: offered = B、wanted = A）。
  INSERT INTO public.trade_offers (
    offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot,
    status, accepted_by_user_id, accepted_user_card_id, accepted_request_id,
    request_id, wanted_quantity, offered_quantity, completed_at
  ) VALUES (
    v_request.requester_user_id, v_payer_ids[1], v_proposal.wanted_card_id, v_proposal.wanted_streamer_id,
    v_request.wanted_card_id, v_request.wanted_streamer_id,
    v_proposal.wanted_card_snapshot, v_proposal.offered_card_snapshot,
    'completed', v_proposal.proposer_user_id, v_proposal.offered_user_card_id, p_request_id,
    gen_random_uuid(), 1, 1, now()
  );

  RETURN jsonb_build_object(
    'success', true,
    'tradeRequestId', v_request.id,
    'receivedCardSnapshot', v_proposal.offered_card_snapshot,
    'givenCardSnapshot', v_proposal.wanted_card_snapshot,
    'receivedCardId', v_proposal.offered_card_id,
    'givenCardId', v_proposal.wanted_card_id,
    'receivedQuantity', 1,
    'givenQuantity', 1,
    'receivedUserCardId', v_proposal.offered_user_card_id,
    'givenUserCardId', v_payer_ids[1],
    'idempotentReplay', false
  );
END;
$$;

-- ============================================================
-- 10. コメント・権限
-- ============================================================
COMMENT ON TABLE public.trade_requests IS
  'トレード募集。choice は候補カードから1種類選び指定枚数を受け取る、open は相手の提案を採用する。詳細は tasks/plans/trade-requests.md v4。';
COMMENT ON TABLE public.trade_request_choices IS
  'choice 募集の候補カード（quantity 1〜200枚）。open な募集の間、代表 user_card_id をコピー拘束する。';
COMMENT ON TABLE public.trade_request_choice_extra_copies IS
  'choice 募集の候補ごとの追加コピー（代表以外）。open な募集の間、user_card_id をコピー拘束する。';
COMMENT ON TABLE public.trade_request_proposals IS
  'open 募集への提案（A を出して B を求める）。active な間 offered_user_card_id を拘束する。';
COMMENT ON FUNCTION public.trade_copy_request_locked(uuid) IS
  'コピーが open な募集の候補、または open な募集への active な提案として拘束中か。';
COMMENT ON FUNCTION public.create_trade_request(text, uuid, uuid[], smallint[], uuid) IS
  'トレード募集の作成。choice は候補ごとに指定枚数（各1〜200）の空きコピーを最古から選んで拘束し、open は拘束しない。';
COMMENT ON FUNCTION public.cancel_trade_request(text, uuid) IS
  '募集のキャンセル。active な提案も cancelled にしてコピーを解放する。';
COMMENT ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint) IS
  'choice 募集の応諾。選ばれた候補の全コピー（quantity 枚）と応諾者の A 1枚を交換し、履歴行を1行作る。';
COMMENT ON FUNCTION public.create_trade_request_proposal(text, uuid, uuid, uuid) IS
  'open 募集への提案作成。提案者が A の空きコピーを拘束し、B を求める。';
COMMENT ON FUNCTION public.withdraw_trade_request_proposal(text, uuid, uuid) IS
  '提案の取り下げ。active な提案だけ withdrawn にし、A コピーを解放する。';
COMMENT ON FUNCTION public.accept_trade_request_proposal(text, uuid, uuid, uuid) IS
  '提案の採用。A と B を交換して募集を completed、他の active 提案を lost にし、履歴行を1行作る。';

REVOKE ALL ON TABLE public.trade_requests FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.trade_request_choices FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.trade_request_choice_extra_copies FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.trade_request_proposals FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_requests TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_request_choices TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_request_choice_extra_copies TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_request_proposals TO service_role;

REVOKE ALL ON FUNCTION public.trade_copy_request_locked(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_request_locked(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_locked(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_locked(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_offers_enforce_copy_lock() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_offers_enforce_copy_lock() TO service_role;
REVOKE ALL ON FUNCTION public.trade_request_card_visible(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_request_card_visible(uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_request_choices_json(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_request_choices_json(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_request_create_matches(uuid, uuid, text, uuid[], smallint[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_request_create_matches(uuid, uuid, text, uuid[], smallint[]) TO service_role;
REVOKE ALL ON FUNCTION public.trade_request_proposal_matches(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_request_proposal_matches(uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_request(text, uuid, uuid[], smallint[], uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_request(text, uuid, uuid[], smallint[], uuid) TO service_role;
REVOKE ALL ON FUNCTION public.cancel_trade_request(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_trade_request(text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_request_choice(text, uuid, uuid, smallint) TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_request_proposal(text, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_request_proposal(text, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.withdraw_trade_request_proposal(text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.withdraw_trade_request_proposal(text, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_request_proposal(text, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_request_proposal(text, uuid, uuid, uuid) TO service_role;
