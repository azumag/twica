-- migration-transaction: required
-- migration-providers: planetscale

-- トレードの出品側の複数枚指定(通常出品・オークション、1〜200枚)の DB 部分。
-- 設計は tasks/plans/trade-multi-copy-listing.md(§1 が本 migration に対応する)。
--
--   - 通常出品とオークション出品で、同じカードを 1〜200 枚まとめて出品できる。
--     欲しい側(通常出品の wanted_quantity / 入札の quantity、どちらも 1〜10)は変えない。
--   - データモデルは「代表コピー + 追加コピー」。offered_user_card_id は今までどおり
--     NOT NULL の代表コピー(選んだ N 枚のうち obtained_at, id の順で最も古い1枚)を指し、
--     子テーブル(trade_offer_extra_copies / trade_auction_extra_copies)には代表以外の
--     N−1 枚だけを入れる。常に offered_quantity = 1 + 子行の件数(作成 RPC が保証し、
--     応諾・入札・成立・成立可否の判定が件数を検証する)。
--     全 N 枚を子テーブルに入れる方式にしないのは、既存行・旧アプリが直接 INSERT する行・
--     旧 create_trade_auction が作る行が、backfill も関数の変更もなしに「1枚の出品」として
--     そのまま正しくなるため(子行0件 + 既定値1)。代表コピーの重複を防ぐ既存の部分UNIQUE
--     idx_trade_offers_open_user_card の挙動(23505 → ALREADY_LISTED)も変わらない。
--
-- 方針(expand のみ・加法的変更):
--   - 列2つ・子テーブル2つ・関数の追加と、既存関数の CREATE OR REPLACE だけ。
--     DROP も既存データの更新も無い。
--   - 「拘束」は引き続き trade_copy_locked() を正本とする(拘束専用テーブルは作らない。
--     #1791 計画レビュー M9)。追加コピーの拘束は親の状態から導出するので、取消・流札・
--     成立で追加の書き込みなしに解放される。すべての拘束取得・移転経路は
--     「対象 user_cards 行を FOR UPDATE → ロック後に所有を確認 → 拘束判定を別の文で評価」
--     の同じ手順を踏む(#1791 計画レビュー M2)。
--
-- migration 未適用の窓と、旧アプリ(ロールバック後)との互換:
--   - DB が先に新しくなる(docs/QA.md「migrationとアプリの適用順序」)。旧アプリが呼ぶ
--     旧シグネチャは、出品枚数1を期待する互換ラッパーになる。1枚の出品・オークションは
--     従来どおり成立し、×N のものは旧アプリが既に知っているエラーコードで拒否して
--     何も移転しない(fail-closed)。
--   - 旧アプリの直接 INSERT(trade_offers)は、トリガーが追加コピーの拘束も確認する。
--   - app-first ヘッダーは付けない(DB 先行で安全)。

-- 既存の trade_offers / trade_auctions に ALTER TABLE(ACCESS EXCLUSIVE ロック)を行い、
-- 既存関数を置き換えるため。長いトランザクションの後ろで DDL がロック待ちすると、
-- 後続の通常の読み書きが全部並ぶので、5秒で諦めて migration ごと失敗させる
-- (20261018030000_trade_auctions.sql と同じ理由)。SET LOCAL はこのトランザクション内だけに効く。
SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. 出品枚数の列
-- ============================================================
-- 定数 DEFAULT 付きの ADD COLUMN NOT NULL はテーブルを書き換えない(PostgreSQL 11 以降)。
-- CHECK の検証は全行を走査するが、既存行はすべて1なので必ず通る。
-- 上限 200 は src/lib/trade.ts の TRADE_MAX_OFFERED_QUANTITY と一致させる。CHECK を DB にも
-- 置くのは、API 層の入力検証を経ない書き込み経路でも、応諾・成立時に無制限の行をロックする
-- 出品を作れなくするため(20261011120000 の wanted_quantity と同じ防御的多重化)。
ALTER TABLE public.trade_offers
  ADD COLUMN offered_quantity smallint NOT NULL DEFAULT 1,
  ADD CONSTRAINT trade_offers_offered_quantity_range
    CHECK (offered_quantity BETWEEN 1 AND 200);

ALTER TABLE public.trade_auctions
  ADD COLUMN offered_quantity smallint NOT NULL DEFAULT 1,
  ADD CONSTRAINT trade_auctions_offered_quantity_range
    CHECK (offered_quantity BETWEEN 1 AND 200);

COMMENT ON COLUMN public.trade_offers.offered_quantity IS
  '出品者が渡す offered_card_id のコピー枚数(1〜200)。offered_user_card_id(代表コピー)1枚と trade_offer_extra_copies の offered_quantity - 1 枚で構成する。成立時は accept_trade_offer が全枚数をまとめて移転する。';
COMMENT ON COLUMN public.trade_auctions.offered_quantity IS
  '出品者が渡す offered_card_id のコピー枚数(1〜200)。offered_user_card_id(代表コピー)1枚と trade_auction_extra_copies の offered_quantity - 1 枚で構成する。成立時は settle_trade_auction が全枚数をまとめて移転する。';

-- ============================================================
-- 2. 追加コピー(代表以外の N−1 枚)
-- ============================================================
-- 形は trade_auction_bid_items と同じ。行は出品の作成時に1回だけ書き、以後変わらない。
-- 拘束中かどうかは親の状態から導出する。
CREATE TABLE public.trade_offer_extra_copies (
  offer_id uuid NOT NULL REFERENCES public.trade_offers(id) ON DELETE CASCADE,
  -- offered_user_card_id と同じ理由で FK を張らない(user_cards 行は削除されうるため、
  -- FK CASCADE だと成立済みの履歴の構成が消える)。削除・移動は応諾時の件数検査で検出する。
  user_card_id uuid NOT NULL,
  PRIMARY KEY (offer_id, user_card_id)
);

-- 拘束判定(コピー → 出品の逆引き)用。UNIQUE にはしない: completed / cancelled の履歴では
-- 同じコピーが別の出品に何度も現れる。open な追加コピーの重複は、子テーブルに status が
-- 無いので部分UNIQUE でも表せず、「user_cards の行ロック + trade_copy_locked」で防ぐ
-- (入札コピー trade_auction_bid_items と同じ守り方)。status を子テーブルへ非正規化すると、
-- 親との同期ずれが新しい不整合の原因になるので持たせない。
CREATE INDEX idx_trade_offer_extra_copies_user_card_id
  ON public.trade_offer_extra_copies (user_card_id);

CREATE TABLE public.trade_auction_extra_copies (
  auction_id uuid NOT NULL REFERENCES public.trade_auctions(id) ON DELETE CASCADE,
  -- 同上の理由で FK は張らない。
  user_card_id uuid NOT NULL,
  PRIMARY KEY (auction_id, user_card_id)
);

CREATE INDEX idx_trade_auction_extra_copies_user_card_id
  ON public.trade_auction_extra_copies (user_card_id);

COMMENT ON TABLE public.trade_offer_extra_copies IS
  '複数枚の通常出品の、代表コピー(trade_offers.offered_user_card_id)以外のコピー。行は出品と同時に create_trade_offer が作り、以後変わらない。拘束中かどうかは親の status から導出する(trade_copy_locked)。';
COMMENT ON TABLE public.trade_auction_extra_copies IS
  '複数枚のオークション出品の、代表コピー(trade_auctions.offered_user_card_id)以外のコピー。行は出品と同時に create_trade_auction が作り、以後変わらない。拘束中かどうかは親の状態から導出する(trade_copy_locked)。';

-- ============================================================
-- 3. 出品が持つコピーの列挙
-- ============================================================
-- 出品が持つコピーの全集合(代表 + 追加)を id 昇順の配列で返す(行ロックの順序に使える)。
-- 各 RPC は「代表 + 追加」を直接書かず、必ずこの関数を使う。出品が存在しなければ NULL
-- なので、呼び出し側の件数比較は coalesce(cardinality(...), 0) で行う
-- (NULL との比較は UNKNOWN になり、IF が素通りして fail-open になるため)。
CREATE FUNCTION public.trade_offer_copy_ids(p_offer_id uuid) RETURNS uuid[]
LANGUAGE sql STABLE AS $$
  SELECT array_agg(c.user_card_id ORDER BY c.user_card_id)
  FROM (
    SELECT o.offered_user_card_id AS user_card_id
    FROM public.trade_offers o
    WHERE o.id = p_offer_id
    UNION ALL
    SELECT e.user_card_id
    FROM public.trade_offer_extra_copies e
    WHERE e.offer_id = p_offer_id
  ) AS c
$$;

CREATE FUNCTION public.trade_auction_copy_ids(p_auction_id uuid) RETURNS uuid[]
LANGUAGE sql STABLE AS $$
  SELECT array_agg(c.user_card_id ORDER BY c.user_card_id)
  FROM (
    SELECT a.offered_user_card_id AS user_card_id
    FROM public.trade_auctions a
    WHERE a.id = p_auction_id
    UNION ALL
    SELECT e.user_card_id
    FROM public.trade_auction_extra_copies e
    WHERE e.auction_id = p_auction_id
  ) AS c
$$;

-- ============================================================
-- 4. 拘束の判定
-- ============================================================
-- すべて VOLATILE: clock_timestamp() を使う trade_auction_holds_cards を呼ぶため
-- (20261018030000 の注記と同じ)。

-- open な通常出品の追加コピーか。
CREATE FUNCTION public.trade_copy_offer_extra_locked(p_user_card_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.trade_offer_extra_copies e
    JOIN public.trade_offers o ON o.id = e.offer_id
    WHERE e.user_card_id = p_user_card_id
      AND o.status = 'open'
  )
$$;

-- 拘束の全経路(通常出品の代表・追加、オークション出品の代表・追加、有効な入札)を列挙し、
-- 指定した出品・オークション・入札の拘束だけは数えない(NULL なら除外なし)。応諾・入札・成立で
-- 「今の処理の対象以外に拘束されていないか」を確かめるために使う。
-- 除外条件を IS DISTINCT FROM で書くのは、`id <> NULL` が UNKNOWN になって
-- 「除外なし」のつもりが全件除外(= 常に拘束なし)になるのを避けるため。
-- p_auction_id が除外するのはそのオークションの「出品」だけで、同じオークションへの入札は
-- p_bid_id で指定したものしか除外しない。
CREATE FUNCTION public.trade_copy_locked_excluding(
  p_user_card_id uuid,
  p_offer_id uuid,
  p_auction_id uuid,
  p_bid_id uuid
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
$$;

-- 20261018030000 の定義に「オークションの追加コピー」の条件だけを加えたもの。
-- trade_offers の BEFORE INSERT トリガーが使う。
CREATE OR REPLACE FUNCTION public.trade_copy_auction_locked(p_user_card_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT
    EXISTS (
      SELECT 1 FROM public.trade_auctions a
      WHERE a.offered_user_card_id = p_user_card_id
        AND a.status = 'open'
        AND public.trade_auction_holds_cards(a.id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_auction_extra_copies ae
      JOIN public.trade_auctions a ON a.id = ae.auction_id
      WHERE ae.user_card_id = p_user_card_id
        AND a.status = 'open'
        AND public.trade_auction_holds_cards(a.id)
    )
    OR EXISTS (
      SELECT 1
      FROM public.trade_auction_bid_items i
      JOIN public.trade_auction_bids b ON b.id = i.bid_id
      WHERE i.user_card_id = p_user_card_id
        AND b.status = 'active'
        AND public.trade_auction_holds_cards(b.auction_id)
    )
$$;

-- コピーが拘束中か。拘束中のコピーは他の出品・入札・応諾の支払いに使えない。
-- 呼び出し側は事前に当該 user_cards 行を FOR UPDATE し、所有を再確認していること。
-- アプリ(src/lib/trade.ts copyLockedExpr)はこの関数を呼ぶだけなので、旧アプリも
-- 追加コピーを拘束中として扱う。
CREATE OR REPLACE FUNCTION public.trade_copy_locked(p_user_card_id uuid) RETURNS boolean
LANGUAGE sql VOLATILE AS $$
  SELECT public.trade_copy_locked_excluding(p_user_card_id, NULL::uuid, NULL::uuid, NULL::uuid)
$$;

COMMENT ON FUNCTION public.trade_copy_locked(uuid) IS
  'コピーが拘束中か(open な通常出品の代表・追加コピー、拘束中オークションの代表・追加コピー、有効な入札のいずれか)。user_cards のコピーを移動・削除する経路を追加する場合(休眠中の exchange_duplicate_card_for_stones を公開する場合を含む)は、行を FOR UPDATE した後にこの関数で確認すること。';

-- ============================================================
-- 5. trade_offers の BEFORE INSERT トリガー
-- ============================================================
-- 旧アプリ(ロールバック後)と、古いバンドル向けの経路は trade_offers へ直接 INSERT する。
-- 出品しようとするコピーが「別の open な通常出品の追加コピー」の場合、部分UNIQUE
-- (代表コピーだけが対象)では検出できないので、トリガーの拘束判定に加える。
-- エラーは既存の TRADE_CARD_LOCKED のまま(アプリは TRADE_CARD_ALREADY_LISTED に読み替える)。
-- 代表コピーどうしの重複は今までどおり部分UNIQUE の 23505 に任せる。
-- それ以外は 20261018030000 の定義と同じ(各判断の理由はそちらの注記を参照)。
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
     OR public.trade_copy_offer_extra_locked(NEW.offered_user_card_id) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'TRADE_CARD_LOCKED';
  END IF;

  RETURN NEW;
END;
$$;

-- ============================================================
-- 6. create_trade_offer(通常出品の作成)
-- ============================================================
-- N 枚の選定・ロック・親子の INSERT を1トランザクションで行う。
-- 役割分担: 可視性・trade_wantable・交換対象の制限・チャネル設定のゲートとエラーの
-- 優先順位は、アプリ(src/lib/trade.ts createTradeOffer)の事前チェックが正本
-- (隠れたカードの存在を漏らさない順序の判定は TypeScript 側にある)。この RPC は
-- 書き込みの正しさに必要な「所有・拘束・枚数・上限・スナップショット」だけを判定する。
-- 設定ゲートは応諾 RPC が再確認する。
-- 業務上あり得る失敗はエラーコード入り JSONB で返し、整合性の破れだけ例外にする。
-- 部分UNIQUE の 23505 はここで捕まえない(アプリが従来どおり処理する)。
CREATE FUNCTION public.create_trade_offer(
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
  '通常出品の作成。呼び出し元の offered_card_id の空きコピーから最古の p_offered_quantity 枚(1〜200)を選んで1件の出品にする(代表 = 最古、残りは trade_offer_extra_copies)。可視性・交換対象の制限・チャネル設定はアプリの事前チェックが判定する。詳細は tasks/plans/trade-multi-copy-listing.md §1.6。';

-- ============================================================
-- 7. accept_trade_offer(5引数版を新設、4引数版はラッパー)
-- ============================================================
-- 20261124000000 の4引数版を、出品側 N 枚に対応させたもの。変更点:
--   - 受け取る枚数(offered_quantity)も compare-and-set で照合する。
--   - 出品コピーの実在チェックと移転を N 枚に広げ、他の拘束に使われていないことも確かめる。
--   - 出品コピーと支払い候補を、1つの文で id 昇順にロックする。
--   - 返却に receivedUserCardIds / offeredQuantity / givenUserCardIds を追加する
--     (既存キーの意味は変えない)。
-- それ以外のゲート・エラーコード・冪等リプレイは不変
-- (差分は tests/unit/trade-multi-copy-listing-migration.test.ts で固定する)。
CREATE FUNCTION public.accept_trade_offer(
  p_twitch_user_id text,
  p_trade_offer_id uuid,
  p_request_id uuid,
  p_expected_wanted_quantity smallint,
  p_expected_offered_quantity smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_offer public.trade_offers%ROWTYPE;
  v_offered_streamer_trade_enabled boolean;
  v_offered_streamer_cross_enabled boolean;
  v_wanted_streamer_trade_enabled boolean;
  v_wanted_streamer_cross_enabled boolean;
  v_wanted_card_wantable boolean;
  v_offered_ids uuid[];
  v_offered_owned_count integer;
  v_offered_update_count integer;
  v_lock_ids uuid[];
  v_payer_user_card_ids uuid[];
  v_payer_locked_count integer;
  v_payer_update_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_trade_offer_id IS NULL OR p_request_id IS NULL
     OR p_expected_wanted_quantity IS NULL OR p_expected_offered_quantity IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id
  FROM users
  WHERE twitch_user_id = p_twitch_user_id;

  IF v_user_id IS NULL THEN
    RAISE EXCEPTION 'USER_NOT_FOUND';
  END IF;

  -- 1. オファー行をロック(ロック順の起点)
  SELECT * INTO v_offer
  FROM public.trade_offers
  WHERE id = p_trade_offer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_OFFER_NOT_FOUND');
  END IF;

  -- 2. 冪等リプレイ判定(すべての検証より前)。receivedUserCardIds は子テーブルから
  --    初回と同じ値を返す。支払いコピーは最古の1枚しか保存していないので
  --    givenUserCardIds は返さない(アプリが監査用に再構成する)。
  IF v_offer.status = 'completed'
     AND v_offer.accepted_by_user_id = v_user_id
     AND v_offer.accepted_request_id = p_request_id THEN
    RETURN jsonb_build_object(
      'success', true,
      'tradeOfferId', v_offer.id,
      'receivedUserCardId', v_offer.offered_user_card_id,
      'receivedUserCardIds', to_jsonb(public.trade_offer_copy_ids(v_offer.id)),
      'offeredQuantity', v_offer.offered_quantity,
      'givenUserCardId', v_offer.accepted_user_card_id,
      'offeredCardSnapshot', v_offer.offered_card_snapshot,
      'wantedCardSnapshot', v_offer.wanted_card_snapshot,
      'completedAt', v_offer.completed_at,
      'idempotentReplay', true
    );
  END IF;

  -- 3. 検証(業務上あり得る失敗はエラーコード入り JSONB で返す)
  IF v_offer.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'OFFER_NOT_OPEN');
  END IF;

  -- 同意した枚数の照合(compare-and-set)。渡す側・受け取る側の両方を照合し、
  -- 利用者が画面で見て同意した内容以外では成立させない。冪等リプレイ判定の後に置くのは、
  -- 成立済みの再送を枚数に関係なく成功扱いにするため。どの書き込みよりも前。
  IF v_offer.wanted_quantity <> p_expected_wanted_quantity
     OR v_offer.offered_quantity <> p_expected_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');
  END IF;

  IF v_offer.offerer_user_id = v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'SELF_ACCEPT_FORBIDDEN');
  END IF;

  IF v_offer.offered_card_id IS NULL OR v_offer.wanted_card_id IS NULL THEN
    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;
    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');
  END IF;

  SELECT trade_enabled, cross_channel_trade_enabled
    INTO v_offered_streamer_trade_enabled, v_offered_streamer_cross_enabled
    FROM public.streamers WHERE id = v_offer.offered_streamer_id;
  SELECT trade_enabled, cross_channel_trade_enabled
    INTO v_wanted_streamer_trade_enabled, v_wanted_streamer_cross_enabled
    FROM public.streamers WHERE id = v_offer.wanted_streamer_id;

  IF NOT COALESCE(v_offered_streamer_trade_enabled, false)
     OR NOT COALESCE(v_wanted_streamer_trade_enabled, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;

  IF v_offer.is_cross_channel
     AND (NOT COALESCE(v_offered_streamer_cross_enabled, false)
          OR NOT COALESCE(v_wanted_streamer_cross_enabled, false)) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;

  -- #1790: 求めるカードが「求に指定できる」ままかを確認する(理由と性質は
  -- 20261124000000 の同ブロックの注記を参照。cancelled にはしない)。
  SELECT trade_wantable INTO v_wanted_card_wantable
  FROM public.cards
  WHERE id = v_offer.wanted_card_id;

  IF v_wanted_card_wantable IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_WANTABLE');
  END IF;

  -- 出品カードの配信者が設定した「交換対象の制限」(配信者ごとの許可リスト)の確認。
  -- 20261124000000 と同じ判定(1つの IF 式 = 1つのスナップショット。cancelled にはしない)。
  IF EXISTS (
       SELECT 1
       FROM public.cards AS restriction_offered_card
       JOIN public.trade_wanted_allowlist_rules AS restriction_rule
         ON restriction_rule.streamer_id = restriction_offered_card.streamer_id
       WHERE restriction_offered_card.id = v_offer.offered_card_id
     )
     AND NOT EXISTS (
       SELECT 1
       FROM public.cards AS restriction_offered_card
       JOIN public.trade_wanted_allowlist_items AS restriction_item
         ON restriction_item.streamer_id = restriction_offered_card.streamer_id
       WHERE restriction_offered_card.id = v_offer.offered_card_id
         AND restriction_item.wanted_card_id = v_offer.wanted_card_id
     ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'WANTED_CARD_NOT_ALLOWED_FOR_OFFERED');
  END IF;

  -- 出品コピーと支払い候補の一括ロック(ロック順2番目)。以前は「出品コピー → 応諾者の
  -- 候補」の順に別々の文でロックしていたが、出品側が最大200枚になると、入札・成立
  -- (id 昇順の1文でロックする)との間で順序が食い違いやすくなる。対象の id を先に集めて、
  -- 1つの文で id 昇順にロックする。
  --   * id の収集とロックを2文に分けるのは、`id = ANY(...) OR (user_id = ... AND
  --     NOT trade_copy_locked(id))` と1文で書くと、OR の中の VOLATILE 関数のために
  --     user_cards(最大のテーブル)の全件走査になりうるため。UNION した配列に対する
  --     `id = ANY` は主キーで引ける。
  --   * 2つの集合はカードの種類が違うので重ならない(trade_offers_different_cards)。
  --   * 収集からロックまでの間に状態が変わっても、下の所有・拘束の確認はロック取得後の
  --     新しい文で行うので影響しない。収集後に増えたコピーは支払いの (3) がロックする。
  v_offered_ids := public.trade_offer_copy_ids(v_offer.id);

  SELECT array_agg(lock_target.id) INTO v_lock_ids
  FROM (
    SELECT unnest(v_offered_ids) AS id
    UNION
    SELECT uc.id
    FROM public.user_cards uc
    WHERE uc.user_id = v_user_id
      AND uc.card_id = v_offer.wanted_card_id
      AND NOT public.trade_copy_locked(uc.id)
  ) AS lock_target;

  PERFORM 1
  FROM public.user_cards
  WHERE id = ANY (v_lock_ids)
  ORDER BY id
  FOR UPDATE;

  -- 出品コピーが全枚数そろって出品者のもとにあること。子行が欠けていても
  -- (cardinality が offered_quantity に満たない)成立させない。
  SELECT count(*) INTO v_offered_owned_count
  FROM public.user_cards
  WHERE id = ANY (v_offered_ids)
    AND user_id = v_offer.offerer_user_id;

  IF coalesce(cardinality(v_offered_ids), 0) <> v_offer.offered_quantity
     OR v_offered_owned_count <> v_offer.offered_quantity THEN
    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;
    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');
  END IF;

  -- 防御: 出品コピーがこの出品以外の拘束に使われていないこと。作成側が排他を保証するので
  -- 正常な経路では到達しないが、過去の不整合が残っていた場合に、他の拘束に使われている
  -- コピーを移さない(settle_trade_auction の同種の防御と同じ考え方)。
  IF EXISTS (
    SELECT 1
    FROM unnest(v_offered_ids) AS offered(user_card_id)
    WHERE public.trade_copy_locked_excluding(offered.user_card_id, v_offer.id, NULL::uuid, NULL::uuid)
  ) THEN
    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = p_trade_offer_id;
    RETURN jsonb_build_object('success', false, 'error', 'OFFER_INVALID');
  END IF;

  -- 応諾者の支払いカード選択。3段構成の (1)(候補の全ロック)は上の一括ロックが担う。
  --   (2) ロック確定後に obtained_at, id の昇順で最古の wanted_quantity 枚を選定
  --   (3) 選定した行を改めて FOR UPDATE し、ロック後の所有者と拘束で枚数を数え直す
  -- (1) の対象外だった行(その後に増えたコピー、出品が取り下げられたコピー等)も (2) で
  -- 選ばれうるので、(3) でロックしてから数え直し、N 枚そろわなければ何も書かずに返す。
  -- 理論上残る 40P01 はアプリ側の1回再試行に任せる。
  -- (2) は意図的に FOR UPDATE を付けない(LIMIT + FOR UPDATE はロック待ち中に
  -- 対象行が条件を外れても次点へ繰り上がらないため。元 migration の注記参照)。
  SELECT array_agg(candidate.id ORDER BY candidate.obtained_at ASC, candidate.id ASC)
    INTO v_payer_user_card_ids
  FROM (
    SELECT id, obtained_at
    FROM user_cards
    WHERE user_id = v_user_id
      AND card_id = v_offer.wanted_card_id
      AND NOT public.trade_copy_locked(id)
    ORDER BY obtained_at ASC, id ASC
    LIMIT v_offer.wanted_quantity
  ) AS candidate;

  IF coalesce(cardinality(v_payer_user_card_ids), 0) < v_offer.wanted_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  -- (3) 選定行のロックと数え直し。ロック後の行は commit まで他トランザクションに
  -- 所有者を変えられないため、この count が直後の UPDATE の対象行数と一致する。
  PERFORM 1
  FROM user_cards
  WHERE id = ANY (v_payer_user_card_ids)
    AND user_id = v_user_id
  ORDER BY id
  FOR UPDATE;

  -- #1791: 数え直しにも拘束判定を加える((2) から (3) の間に並行する入札などが
  -- 同じコピーを拘束して commit しうるため)。
  SELECT count(*) INTO v_payer_locked_count
  FROM user_cards
  WHERE id = ANY (v_payer_user_card_ids)
    AND user_id = v_user_id
    AND NOT public.trade_copy_locked(id);

  IF v_payer_locked_count <> v_offer.wanted_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  -- 4. 所有権移転(支払い側を先に更新。row-per-copy なので user_id の付け替え)
  UPDATE user_cards SET user_id = v_offer.offerer_user_id, obtained_at = now()
    WHERE id = ANY (v_payer_user_card_ids) AND user_id = v_user_id;
  GET DIAGNOSTICS v_payer_update_count = ROW_COUNT;

  -- (3) のロック下では到達しない防御。ここで JSONB を返すと部分移転が
  -- コミットされうるため、例外でトランザクション全体を巻き戻す。
  IF v_payer_update_count <> v_offer.wanted_quantity THEN
    RAISE EXCEPTION 'TRADE_PAYER_TRANSFER_MISMATCH';
  END IF;

  UPDATE user_cards SET user_id = v_user_id, obtained_at = now()
    WHERE id = ANY (v_offered_ids) AND user_id = v_offer.offerer_user_id;
  GET DIAGNOSTICS v_offered_update_count = ROW_COUNT;

  -- 出品側も同じく、全枚数が移らなければ全体を巻き戻す。
  IF v_offered_update_count <> v_offer.offered_quantity THEN
    RAISE EXCEPTION 'TRADE_OFFER_TRANSFER_MISMATCH';
  END IF;

  -- 5. オファーを completed に更新
  UPDATE public.trade_offers SET
    status = 'completed',
    accepted_by_user_id = v_user_id,
    accepted_user_card_id = v_payer_user_card_ids[1],
    accepted_request_id = p_request_id,
    completed_at = now()
  WHERE id = p_trade_offer_id;

  RETURN jsonb_build_object(
    'success', true,
    'tradeOfferId', v_offer.id,
    'receivedUserCardId', v_offer.offered_user_card_id,
    'receivedUserCardIds', to_jsonb(v_offered_ids),
    'offeredQuantity', v_offer.offered_quantity,
    'givenUserCardId', v_payer_user_card_ids[1],
    'givenUserCardIds', to_jsonb(v_payer_user_card_ids),
    'offeredCardSnapshot', v_offer.offered_card_snapshot,
    'wantedCardSnapshot', v_offer.wanted_card_snapshot,
    'completedAt', now(),
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint, smallint) IS
  'トレードオファーの応諾。p_expected_wanted_quantity / p_expected_offered_quantity がオファーの枚数と一致し(不一致は QUANTITY_MISMATCH)、求めるカードが指定可能で交換対象の制限を満たす場合だけ、出品コピー offered_quantity 枚と応諾者の空きコピー wanted_quantity 枚を入れ替える。出品コピーがそろわなければ cancelled にして OFFER_INVALID。詳細は tasks/plans/trade-multi-copy-listing.md §1.7。';

-- 現行アプリ(ロールバック先)向けの4引数版。「受け取る枚数は1」として5引数版を呼ぶ。
-- ×N の出品には QUANTITY_MISMATCH が返り、現行アプリは 409 に対応付け済みで何も移転しない。
-- 成立済みの冪等リプレイは5引数版が枚数照合より前に返すので、再送は従来どおり成功する。
-- 3引数版は4引数版を呼んで QUANTITY_MISMATCH を OFFER_NOT_OPEN に読み替えるので変更しない。
CREATE OR REPLACE FUNCTION public.accept_trade_offer(
  p_twitch_user_id text,
  p_trade_offer_id uuid,
  p_request_id uuid,
  p_expected_quantity smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
BEGIN
  RETURN public.accept_trade_offer(
    p_twitch_user_id, p_trade_offer_id, p_request_id, p_expected_quantity, 1::smallint
  );
END;
$$;

COMMENT ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint) IS
  '現行アプリ互換の応諾(受け取る枚数1)。出品枚数が2以上のオファーは QUANTITY_MISMATCH で拒否し、移転しない。';

-- ============================================================
-- 8. create_trade_auction(5引数版のオーバーロード)
-- ============================================================
-- 4引数版(出品コピーを1枚指定)は1枚のオークションとしてそのまま正しいので変更しない。
-- 引数の数が違うのでオーバーロードは一意に解決される(曖昧になるので DEFAULT は使わない)。
-- 手順: 冪等リプレイ → 期限 → 枚数 → 候補のロック → リプレイの再確認 → 所有 →
-- カード有効性 → 設定ゲート → 出品上限 → 選定 → 再ロックと数え直し → 親子の INSERT。
CREATE FUNCTION public.create_trade_auction(
  p_twitch_user_id text,
  p_offered_card_id uuid,
  p_offered_quantity smallint,
  p_duration_hours integer,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_auction public.trade_auctions%ROWTYPE;
  v_card public.cards%ROWTYPE;
  v_trade_enabled boolean;
  v_open_count integer;
  v_ends_at timestamptz;
  -- 選定順(obtained_at, id)。先頭が代表コピー。
  v_copy_ids uuid[];
  v_locked_count integer;
  v_extra_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_offered_card_id IS NULL OR p_offered_quantity IS NULL
     OR p_duration_hours IS NULL OR p_request_id IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  SELECT * INTO v_auction FROM public.trade_auctions
  WHERE seller_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true, 'auction', to_jsonb(v_auction),
      'offeredUserCardIds', to_jsonb(public.trade_auction_copy_ids(v_auction.id)),
      'idempotentReplay', true
    );
  END IF;

  IF p_duration_hours NOT IN (24, 72, 168) THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_DURATION');
  END IF;

  IF p_offered_quantity < 1 OR p_offered_quantity > 200 THEN
    RETURN jsonb_build_object('success', false, 'error', 'INVALID_QUANTITY');
  END IF;

  -- (1) 空きコピーを id 昇順に全ロック(create_trade_offer と同じ3段構成)。
  PERFORM 1
  FROM public.user_cards
  WHERE user_id = v_user_id
    AND card_id = p_offered_card_id
    AND NOT public.trade_copy_locked(id)
  ORDER BY id
  FOR UPDATE;

  SELECT * INTO v_auction FROM public.trade_auctions
  WHERE seller_user_id = v_user_id AND request_id = p_request_id;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'success', true, 'auction', to_jsonb(v_auction),
      'offeredUserCardIds', to_jsonb(public.trade_auction_copy_ids(v_auction.id)),
      'idempotentReplay', true
    );
  END IF;

  -- 所有の確認は、カード定義や配信者の設定に応じて返し分けるより前に置く。1枚も
  -- 持たない利用者が OFFERED_CARD_INACTIVE / TRADE_DISABLED などの違いから、未公開
  -- カードの id の存在・引退・配信者のトレード設定を探れないようにするため(4引数版と
  -- createTradeOffer の事前確認と同じ順序。この関数は TS の事前確認を通らず直接呼ばれる)。
  -- 拘束中のコピーしか無い利用者は所有者なので、後段の NOT_ENOUGH_CARDS になる。
  IF NOT EXISTS (
    SELECT 1 FROM public.user_cards
    WHERE user_id = v_user_id AND card_id = p_offered_card_id
  ) THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;

  SELECT * INTO v_card FROM public.cards WHERE id = p_offered_card_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'CARD_NOT_OWNED');
  END IF;
  -- 無効なカード定義(引退カード・パック完走報酬カード)はトレード市場に出せない。
  IF v_card.is_active IS NOT TRUE THEN
    RETURN jsonb_build_object('success', false, 'error', 'OFFERED_CARD_INACTIVE');
  END IF;

  SELECT trade_enabled INTO v_trade_enabled FROM public.streamers WHERE id = v_card.streamer_id;
  IF NOT COALESCE(v_trade_enabled, false) THEN
    RETURN jsonb_build_object('success', false, 'error', 'TRADE_DISABLED');
  END IF;

  -- 出品上限は通常出品と共用で、件数で数える(4引数版と同じ)。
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

  -- (2) 最古の N 枚を選定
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

  -- (3) 再ロックと数え直し
  PERFORM 1 FROM public.user_cards WHERE id = ANY (v_copy_ids) ORDER BY id FOR UPDATE;

  SELECT count(*) INTO v_locked_count
  FROM public.user_cards uc
  WHERE uc.id = ANY (v_copy_ids)
    AND uc.user_id = v_user_id
    AND NOT public.trade_copy_locked(uc.id);
  IF v_locked_count <> p_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'NOT_ENOUGH_CARDS');
  END IF;

  v_ends_at := clock_timestamp() + make_interval(hours => p_duration_hours);
  INSERT INTO public.trade_auctions (
    seller_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    offered_card_snapshot, ends_at, selection_deadline, request_id, offered_quantity
  ) VALUES (
    v_user_id, v_copy_ids[1], v_card.id, v_card.streamer_id,
    jsonb_build_object('name', v_card.name, 'rarity', v_card.rarity, 'imageUrl', v_card.image_url),
    v_ends_at, v_ends_at + interval '72 hours', p_request_id, p_offered_quantity
  )
  RETURNING * INTO v_auction;

  INSERT INTO public.trade_auction_extra_copies (auction_id, user_card_id)
  SELECT v_auction.id, extra.user_card_id
  FROM unnest(v_copy_ids[2:]) AS extra(user_card_id);
  GET DIAGNOSTICS v_extra_count = ROW_COUNT;

  IF v_extra_count <> p_offered_quantity - 1 THEN
    RAISE EXCEPTION 'TRADE_AUCTION_COPY_INSERT_MISMATCH';
  END IF;

  RETURN jsonb_build_object(
    'success', true, 'auction', to_jsonb(v_auction),
    'offeredUserCardIds', to_jsonb(public.trade_auction_copy_ids(v_auction.id)),
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.create_trade_auction(text, uuid, smallint, integer, uuid) IS
  'オークション出品の作成(複数枚)。呼び出し元の offered_card_id の空きコピーから最古の p_offered_quantity 枚(1〜200)を選んで1件にする(代表 = 最古、残りは trade_auction_extra_copies)。詳細は tasks/plans/trade-multi-copy-listing.md §1.8。';

-- ============================================================
-- 9. 入札が成立できる状態か
-- ============================================================
-- 20261124000000 の定義の「出品コピーが出品者のもとにある」確認を、出品の全コピー
-- (offered_quantity 枚)に広げただけのもの。入札者が取り下げられる入札と、出品者が
-- 選べない入札が常に一致する性質(#1791)は変わらない。
CREATE OR REPLACE FUNCTION public.trade_auction_bid_unsettleable_reason(p_bid_id uuid) RETURNS text
LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_bid public.trade_auction_bids%ROWTYPE;
  v_auction public.trade_auctions%ROWTYPE;
  v_offered_active boolean;
  v_bid_active boolean;
  v_bid_wantable boolean;
  v_offered_trade boolean;
  v_offered_cross boolean;
  v_bid_trade boolean;
  v_bid_cross boolean;
  v_owned_items integer;
  v_item_count integer;
  v_offered_ids uuid[];
  v_offered_owned_count integer;
BEGIN
  SELECT * INTO v_bid FROM public.trade_auction_bids WHERE id = p_bid_id;
  IF NOT FOUND THEN
    RETURN 'BID_NOT_FOUND';
  END IF;
  SELECT * INTO v_auction FROM public.trade_auctions WHERE id = v_bid.auction_id;

  -- カード定義の削除(ON DELETE SET NULL)・無効化
  IF v_auction.offered_card_id IS NULL OR v_bid.bid_card_id IS NULL THEN
    RETURN 'AUCTION_BID_INVALID';
  END IF;
  SELECT is_active INTO v_offered_active FROM public.cards WHERE id = v_auction.offered_card_id;
  SELECT is_active, trade_wantable INTO v_bid_active, v_bid_wantable
    FROM public.cards WHERE id = v_bid.bid_card_id;
  IF v_offered_active IS NOT TRUE OR v_bid_active IS NOT TRUE THEN
    RETURN 'AUCTION_BID_INVALID';
  END IF;

  -- 配信者のトレード設定(accept_trade_offer と同じゲート。行が無ければ false = fail-closed)
  SELECT trade_enabled, cross_channel_trade_enabled INTO v_offered_trade, v_offered_cross
    FROM public.streamers WHERE id = v_auction.offered_streamer_id;
  SELECT trade_enabled, cross_channel_trade_enabled INTO v_bid_trade, v_bid_cross
    FROM public.streamers WHERE id = v_bid.bid_streamer_id;
  IF NOT COALESCE(v_offered_trade, false) OR NOT COALESCE(v_bid_trade, false) THEN
    RETURN 'TRADE_DISABLED';
  END IF;
  IF v_bid.is_cross_channel
     AND (NOT COALESCE(v_offered_cross, false) OR NOT COALESCE(v_bid_cross, false)) THEN
    RETURN 'TRADE_DISABLED';
  END IF;

  -- 入札カードは「求に指定できる」カードに限る(#1790 の制限をオークションにも適用。
  -- オーナー確定 2026-10-14)。指定不可へ変わった入札は成立させない。
  IF v_bid_wantable IS NOT TRUE THEN
    RETURN 'BID_CARD_NOT_WANTABLE';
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
         AND restriction_item.wanted_card_id = v_bid.bid_card_id
     ) THEN
    RETURN 'BID_CARD_NOT_ALLOWED_FOR_OFFERED';
  END IF;

  -- コピーが削除・移動していないか(出品コピーは全件が出品者、入札コピーは全件が入札者)。
  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);
  SELECT count(*) INTO v_offered_owned_count
  FROM public.user_cards
  WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;
  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity
     OR v_offered_owned_count <> v_auction.offered_quantity THEN
    RETURN 'AUCTION_BID_INVALID';
  END IF;
  SELECT count(*), count(uc.id) INTO v_item_count, v_owned_items
  FROM public.trade_auction_bid_items i
  LEFT JOIN public.user_cards uc ON uc.id = i.user_card_id AND uc.user_id = v_bid.bidder_user_id
  WHERE i.bid_id = v_bid.id;
  IF v_item_count <> v_bid.quantity OR v_owned_items <> v_bid.quantity THEN
    RETURN 'AUCTION_BID_INVALID';
  END IF;

  RETURN NULL;
END;
$$;

-- ============================================================
-- 10. place_trade_auction_bid(6引数版を新設、5引数版はラッパー)
-- ============================================================
-- 20261124000000 の5引数版を出品側 N 枚に対応させたもの。変更点:
--   - 入札者が画面で見た出品枚数を compare-and-set で照合する(QUANTITY_MISMATCH)。
--   - 出品コピーのロックと「出品者がまだ持っていて、他の拘束に使われていない」の確認を
--     N 枚に広げる。
-- 入札コピーの選定・数え直し・書き込みは不変。ロック順や時刻再判定の理由は
-- 20261018030000 / 20261124000000 の注記を参照。
CREATE FUNCTION public.place_trade_auction_bid(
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

  -- 入札者は「×N をもらう」と画面で見て入札する。違っていれば何も書かない。
  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');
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
  'オークションへの入札・入札変更。p_expected_offered_quantity が出品枚数と一致する場合だけ受け付ける(不一致は QUANTITY_MISMATCH)。詳細は tasks/plans/trade-multi-copy-listing.md §1.8。';

-- 現行アプリ向けの5引数版。「出品は1枚」として6引数版を呼ぶ。現行アプリは
-- QUANTITY_MISMATCH を知らず 500 にするので、既知の AUCTION_NOT_OPEN に読み替える。
CREATE OR REPLACE FUNCTION public.place_trade_auction_bid(
  p_twitch_user_id text,
  p_auction_id uuid,
  p_bid_card_id uuid,
  p_quantity smallint,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.place_trade_auction_bid(
    p_twitch_user_id, p_auction_id, p_bid_card_id, p_quantity, p_request_id, 1::smallint
  );
  IF v_result->>'error' = 'QUANTITY_MISMATCH' THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;
  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid) IS
  '現行アプリ互換の入札(出品枚数1)。出品枚数が2以上のオークションは AUCTION_NOT_OPEN で拒否し、何も書かない。';

-- ============================================================
-- 11. settle_trade_auction(5引数版を新設、4引数版はラッパー)
-- ============================================================
-- 20261018030000 の4引数版を出品側 N 枚に対応させたもの。変更点:
--   - 出品者が成立画面で見た出品枚数を compare-and-set で照合する。作成時に同意した
--     枚数でも、古いバンドルは「1枚を渡す」と表示するため。
--   - ロック・所有の数え直し・移転を出品の全コピーに広げる。
--   - 「他の拘束に使われていない」防御は、拘束の経路を自前で列挙せず
--     trade_copy_locked_excluding を使う(追加コピーの経路が漏れないように)。
--   - 返却に givenUserCardIds / offeredQuantity を追加する。givenUserCardId は代表コピー、
--     receivedUserCardIds と quantity は入札側のまま。
CREATE FUNCTION public.settle_trade_auction(
  p_twitch_user_id text,
  p_auction_id uuid,
  p_bid_id uuid,
  p_request_id uuid,
  p_expected_offered_quantity smallint
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_user_id uuid;
  v_auction public.trade_auctions%ROWTYPE;
  v_bid public.trade_auction_bids%ROWTYPE;
  v_now timestamptz;
  v_reason text;
  v_item_ids uuid[];
  v_offered_ids uuid[];
  v_owned_count integer;
  v_listed_count integer;
  v_update_count integer;
BEGIN
  IF p_twitch_user_id IS NULL OR p_auction_id IS NULL OR p_bid_id IS NULL
     OR p_request_id IS NULL OR p_expected_offered_quantity IS NULL THEN
    RAISE EXCEPTION 'INVALID_ARGUMENTS';
  END IF;

  SELECT id INTO v_user_id FROM public.users WHERE twitch_user_id = p_twitch_user_id;
  IF v_user_id IS NULL THEN
    RETURN jsonb_build_object('success', false, 'error', 'USER_NOT_FOUND');
  END IF;

  -- 1. オークション行をロック
  SELECT * INTO v_auction FROM public.trade_auctions WHERE id = p_auction_id FOR UPDATE;
  IF NOT FOUND OR v_auction.seller_user_id <> v_user_id THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_FOUND');
  END IF;

  -- 2. 冪等リプレイ(すべての検証より前)。同じ requestId で同じ入札を選んだ再送だけ。
  IF v_auction.status = 'completed'
     AND v_auction.settle_request_id = p_request_id
     AND v_auction.winning_bid_id = p_bid_id THEN
    SELECT * INTO v_bid FROM public.trade_auction_bids WHERE id = p_bid_id;
    SELECT array_agg(user_card_id ORDER BY user_card_id) INTO v_item_ids
      FROM public.trade_auction_bid_items WHERE bid_id = p_bid_id;
    RETURN jsonb_build_object(
      'success', true,
      'auctionId', v_auction.id,
      'bidId', p_bid_id,
      'givenUserCardId', v_auction.offered_user_card_id,
      'givenUserCardIds', to_jsonb(public.trade_auction_copy_ids(v_auction.id)),
      'offeredQuantity', v_auction.offered_quantity,
      'receivedUserCardIds', to_jsonb(v_item_ids),
      'quantity', v_bid.quantity,
      'offeredCardSnapshot', v_auction.offered_card_snapshot,
      'bidCardSnapshot', v_bid.bid_card_snapshot,
      'completedAt', v_auction.completed_at,
      'idempotentReplay', true
    );
  END IF;

  IF v_auction.offered_quantity <> p_expected_offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'QUANTITY_MISMATCH');
  END IF;

  -- 3. 状態と時刻(ロック取得後に clock_timestamp() で判定)
  IF v_auction.status <> 'open' THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;
  v_now := clock_timestamp();
  IF v_now < v_auction.ends_at THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_STILL_BIDDING');
  END IF;
  IF v_now >= v_auction.selection_deadline THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_EXPIRED');
  END IF;

  -- 4. 入札行をロック
  SELECT * INTO v_bid FROM public.trade_auction_bids
  WHERE id = p_bid_id AND auction_id = p_auction_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_NOT_FOUND');
  END IF;
  IF v_bid.status <> 'active' THEN
    RETURN jsonb_build_object('success', false, 'error', 'BID_NOT_ACTIVE');
  END IF;

  -- 5. 成立できる状態か(設定ゲート・両カードの有効性・入札カードの trade_wantable・所有)
  v_reason := public.trade_auction_bid_unsettleable_reason(v_bid.id);
  IF v_reason IS NOT NULL THEN
    RETURN jsonb_build_object('success', false, 'error', v_reason);
  END IF;

  -- 6. 出品の全コピーと入札コピーを id 昇順でロックし、ロック後の所有者で数え直す
  SELECT array_agg(user_card_id ORDER BY user_card_id) INTO v_item_ids
    FROM public.trade_auction_bid_items WHERE bid_id = v_bid.id;
  v_offered_ids := public.trade_auction_copy_ids(v_auction.id);

  PERFORM 1 FROM public.user_cards
  WHERE id = ANY (v_item_ids || v_offered_ids)
  ORDER BY id
  FOR UPDATE;

  -- コピーの行ロックを待つ間に選択期限を越えうるので、全コピーのロック取得後に
  -- clock_timestamp() で再判定する(PR #1850 独立レビュー必須 M1(b))。
  IF clock_timestamp() >= v_auction.selection_deadline THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_EXPIRED');
  END IF;

  SELECT
    count(*) FILTER (WHERE id = ANY (v_item_ids) AND user_id = v_bid.bidder_user_id)
    + count(*) FILTER (WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id)
  INTO v_owned_count
  FROM public.user_cards
  WHERE id = ANY (v_item_ids || v_offered_ids);
  IF coalesce(cardinality(v_offered_ids), 0) <> v_auction.offered_quantity
     OR v_owned_count <> v_bid.quantity + v_auction.offered_quantity THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_BID_INVALID');
  END IF;

  -- 防御: 対象コピーが、このオークションの出品とこの入札以外の拘束に使われていないこと。
  -- 到達しないはずだが、使われていれば移転後に他人のコピーを拘束したまま残すので拒否する。
  SELECT count(*) INTO v_listed_count
  FROM unnest(v_item_ids || v_offered_ids) AS target(user_card_id)
  WHERE public.trade_copy_locked_excluding(target.user_card_id, NULL::uuid, v_auction.id, v_bid.id);
  IF v_listed_count <> 0 THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_BID_INVALID');
  END IF;

  -- 7. 所有権移転(入札コピー群 → 出品者、出品コピー群 → 入札者)。件数が合わなければ
  --    部分移転をコミットしないよう例外で全体を巻き戻す。
  UPDATE public.user_cards SET user_id = v_auction.seller_user_id, obtained_at = now()
    WHERE id = ANY (v_item_ids) AND user_id = v_bid.bidder_user_id;
  GET DIAGNOSTICS v_update_count = ROW_COUNT;
  IF v_update_count <> v_bid.quantity THEN
    RAISE EXCEPTION 'TRADE_AUCTION_TRANSFER_MISMATCH';
  END IF;

  UPDATE public.user_cards SET user_id = v_bid.bidder_user_id, obtained_at = now()
    WHERE id = ANY (v_offered_ids) AND user_id = v_auction.seller_user_id;
  GET DIAGNOSTICS v_update_count = ROW_COUNT;
  IF v_update_count <> v_auction.offered_quantity THEN
    RAISE EXCEPTION 'TRADE_AUCTION_TRANSFER_MISMATCH';
  END IF;

  -- 8. 状態の確定(選ばれなかった有効入札は lost = 解放)
  UPDATE public.trade_auction_bids SET status = 'won' WHERE id = v_bid.id;
  UPDATE public.trade_auction_bids SET status = 'lost'
    WHERE auction_id = v_auction.id AND status = 'active' AND id <> v_bid.id;
  UPDATE public.trade_auctions SET
    status = 'completed',
    winning_bid_id = v_bid.id,
    settle_request_id = p_request_id,
    completed_at = now()
  WHERE id = v_auction.id;

  RETURN jsonb_build_object(
    'success', true,
    'auctionId', v_auction.id,
    'bidId', v_bid.id,
    'givenUserCardId', v_auction.offered_user_card_id,
    'givenUserCardIds', to_jsonb(v_offered_ids),
    'offeredQuantity', v_auction.offered_quantity,
    'receivedUserCardIds', to_jsonb(v_item_ids),
    'quantity', v_bid.quantity,
    'offeredCardSnapshot', v_auction.offered_card_snapshot,
    'bidCardSnapshot', v_bid.bid_card_snapshot,
    'completedAt', now(),
    'idempotentReplay', false
  );
END;
$$;

COMMENT ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid, smallint) IS
  '出品者によるオークションの成立。p_expected_offered_quantity が出品枚数と一致する場合だけ(不一致は QUANTITY_MISMATCH)、出品の全コピーと落札した入札のコピーを入れ替える。詳細は tasks/plans/trade-multi-copy-listing.md §1.8。';

-- 現行アプリ向けの4引数版。「出品は1枚」として5引数版を呼び、QUANTITY_MISMATCH は
-- 現行アプリが知っている AUCTION_NOT_OPEN に読み替える。
CREATE OR REPLACE FUNCTION public.settle_trade_auction(
  p_twitch_user_id text,
  p_auction_id uuid,
  p_bid_id uuid,
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_result jsonb;
BEGIN
  v_result := public.settle_trade_auction(
    p_twitch_user_id, p_auction_id, p_bid_id, p_request_id, 1::smallint
  );
  IF v_result->>'error' = 'QUANTITY_MISMATCH' THEN
    RETURN jsonb_build_object('success', false, 'error', 'AUCTION_NOT_OPEN');
  END IF;
  RETURN v_result;
END;
$$;

COMMENT ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid) IS
  '現行アプリ互換の成立(出品枚数1)。出品枚数が2以上のオークションは AUCTION_NOT_OPEN で拒否し、移転しない。';

-- ============================================================
-- 12. 権限(既存のトレード RPC・テーブルと同じ。runtime ロールだけに公開する)
-- ============================================================
REVOKE ALL ON TABLE public.trade_offer_extra_copies FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_offer_extra_copies TO service_role;
REVOKE ALL ON TABLE public.trade_auction_extra_copies FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.trade_auction_extra_copies TO service_role;

REVOKE ALL ON FUNCTION public.trade_offer_copy_ids(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_offer_copy_ids(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_auction_copy_ids(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_auction_copy_ids(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_offer_extra_locked(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_offer_extra_locked(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_locked_excluding(uuid, uuid, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_offer(text, uuid, smallint, uuid, smallint, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint, smallint) TO service_role;
REVOKE ALL ON FUNCTION public.create_trade_auction(text, uuid, smallint, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_trade_auction(text, uuid, smallint, integer, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid, smallint) TO service_role;
REVOKE ALL ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid, smallint) TO service_role;

-- CREATE OR REPLACE は既存の権限を保持するが、既存 migration と同じく明示しておく。
REVOKE ALL ON FUNCTION public.trade_copy_auction_locked(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_auction_locked(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_copy_locked(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_copy_locked(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.trade_offers_enforce_copy_lock() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.trade_auction_bid_unsettleable_reason(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.trade_auction_bid_unsettleable_reason(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_trade_offer(text, uuid, uuid, smallint) TO service_role;
REVOKE ALL ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.place_trade_auction_bid(text, uuid, uuid, smallint, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_trade_auction(text, uuid, uuid, uuid) TO service_role;
