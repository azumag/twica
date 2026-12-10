-- migration-transaction: required
-- migration-providers: planetscale

-- 公式交換所(レアリティ別・カード個別の固定交換ルール)の DB 層。
-- 設計の正本: tasks/plans/card-exchange-shop.md(以下「設計書」)。本 migration は
-- §4.1 / §4.1.1 / §4.2 / §4.3 に対応する。
--
--   - 配信者がルールを作る: 「レアリティ R のカード N 枚 → カード X M 枚」または
--     「カード A N 枚 → カード X M 枚」。
--   - 視聴者は自分のコピーを消して、受け取りカードの新しいコピーを得る
--     (user_cards の DELETE + INSERT。トレードのような user_id の付け替えではない)。
--
-- 加法的変更だけ(テーブル2つ・関数3つ・トリガー2本の追加)。既存テーブルへの
-- ALTER は無く、旧アプリは新しいオブジェクトを参照しないので、docs/QA.md
-- 「migrationとアプリの適用順序」の app-first ヘッダーは付けない。
--
-- 守る不変条件と、どこで守るか(設計書 §3.5):
--   (I1) レアリティ別ルールの入力から、その配信者のいずれかのルールの受け取りカードを
--        除外する → 実行時(execute_card_exchange の手順 7)。
--   (I2) カード個別ルールの辺だけからなるグラフが非循環 → 保存時
--        (card_exchange_rules_assert_graph)。
--   この2つが成り立てば、交換グラフはどの時点でも非循環で、無限増殖はできない
--   (証明は設計書 §3.5.3)。

-- 新しいテーブルの FK は、参照先(streamers / cards / users)に SHARE ROW EXCLUSIVE
-- ロックを取る。参照先はガチャが書き込む表なので、長いトランザクションの後ろで DDL が
-- 待つと、後続の書き込みがすべて DDL の後ろに並ぶ。5秒で諦めて migration ごと失敗させ
-- (トランザクションなので何も残らない)、再実行に任せる。20261018030000 と同じ方針。
SET LOCAL lock_timeout = '5s';

-- ============================================================
-- 1. card_exchange_rules(交換ルール。設計書 §4.1)
-- ============================================================
-- 2種類のルールを1テーブルに持つ(rule_type + 排他 CHECK + partial UNIQUE)。
-- 交換履歴の FK 先が1つで済み、総数の数え上げと (I1) の除外集合が1クエリで済むため。
CREATE TABLE public.card_exchange_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  rule_type text NOT NULL CHECK (rule_type IN ('rarity', 'card')),
  -- rule_type='rarity' のときだけ使う。cards.rarity と照合する文字列。
  -- 長さはカスタムレアリティの上限(MAX_RARITY_KEY_LENGTH = 40)に合わせる。
  input_rarity text CHECK (char_length(input_rarity) BETWEEN 1 AND 40),
  -- rule_type='card' のときだけ使う。
  input_card_id uuid REFERENCES public.cards(id) ON DELETE CASCADE,
  input_quantity smallint NOT NULL CHECK (input_quantity BETWEEN 1 AND 100),
  output_card_id uuid NOT NULL REFERENCES public.cards(id) ON DELETE CASCADE,
  output_quantity smallint NOT NULL CHECK (output_quantity BETWEEN 1 AND 100),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- 種類と入力列の排他
  CONSTRAINT card_exchange_rules_input_shape CHECK (
    (rule_type = 'rarity' AND input_rarity IS NOT NULL AND input_card_id IS NULL)
    OR (rule_type = 'card' AND input_card_id IS NOT NULL AND input_rarity IS NULL)
  ),
  -- 自己ループ(A → A)は長さ 1 の循環。レアリティ別は input_card_id が NULL なので
  -- IS DISTINCT FROM が常に true になり、この制約にかからない。
  CONSTRAINT card_exchange_rules_no_self_loop CHECK (input_card_id IS DISTINCT FROM output_card_id)
);

-- 同じ (入力, 受け取り) の組は1本だけ(設計書 E2)。同じ入力に、受け取りカードの違う
-- ルールは何本でも置ける(D5)。
CREATE UNIQUE INDEX uq_card_exchange_rules_rarity
  ON public.card_exchange_rules (streamer_id, input_rarity, output_card_id) WHERE rule_type = 'rarity';
CREATE UNIQUE INDEX uq_card_exchange_rules_card
  ON public.card_exchange_rules (streamer_id, input_card_id, output_card_id) WHERE rule_type = 'card';
-- 受け取りカード・入力カードの削除(CASCADE)で引くため
CREATE INDEX idx_card_exchange_rules_output_card ON public.card_exchange_rules (output_card_id);
CREATE INDEX idx_card_exchange_rules_input_card
  ON public.card_exchange_rules (input_card_id) WHERE input_card_id IS NOT NULL;
-- 一覧・総数・除外集合・循環判定は streamer_id で引く
CREATE INDEX idx_card_exchange_rules_streamer ON public.card_exchange_rules (streamer_id);

COMMENT ON TABLE public.card_exchange_rules IS
  '公式交換所の交換ルール。id ごとに streamer_id・rule_type・入力・output_card_id は不変(card_exchange_rules_guard)。カード個別ルールの辺は非循環(card_exchange_rules_assert_graph)。設計は tasks/plans/card-exchange-shop.md §4.1。';

-- ============================================================
-- 2. 保存時の不変条件(トリガー2本。設計書 §4.1.1)
-- ============================================================
-- アプリの保存 API も同じ検証をする。トリガーは、API の漏れや直接の SQL でも
-- 不変条件を破らせないための最後の砦。
--
-- 配信者単位のルールロック:
--   キー = hashtext('twica.card_exchange_rules:' || streamer_id)::bigint
--   保存(INSERT / UPDATE)は排他、交換 RPC は共有で取る。streamers 行の FOR UPDATE は
--   使わない(コンプ報酬の付与・設定が同じ行を FOR UPDATE するため、ガチャと互いに
--   待つことになる)。
--   DELETE ではこのロックを取らない。辺を消しても循環は生まれない。また、カード削除の
--   CASCADE は「cards 行 → ルール行」の順にロックを取るので、ここでロックを取ると、
--   cards 行を握った削除が交換の共有ロックを待ち、交換が cards 行を待つ
--   デッドロックになる。

-- (1) BEFORE INSERT OR UPDATE: 排他ロック・不変列・他配信者のカードの拒否。
CREATE FUNCTION public.card_exchange_rules_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  -- INSERT の時点で排他ロックを取り、コミットまで持つ。これにより、循環の両辺を
  -- 別々のトランザクションが同時に入れても、2本目は1本目のコミットを待ってから進み、
  -- コミット時の循環判定で1本目の辺が見える(総数の上限も同じ理由で破れない)。
  -- 保存 API がトランザクションの先頭で取っていれば再取得になるだけで害は無い。
  PERFORM pg_advisory_xact_lock(
    hashtext('twica.card_exchange_rules:' || NEW.streamer_id::text)::bigint
  );

  IF TG_OP = 'UPDATE' THEN
    -- 変えられるのは枚数と有効/無効だけ。グラフの辺は id ごとに不変になり、
    -- 循環の判定は INSERT のときだけで足りる。
    IF NEW.streamer_id IS DISTINCT FROM OLD.streamer_id
       OR NEW.rule_type IS DISTINCT FROM OLD.rule_type
       OR NEW.input_rarity IS DISTINCT FROM OLD.input_rarity
       OR NEW.input_card_id IS DISTINCT FROM OLD.input_card_id
       OR NEW.output_card_id IS DISTINCT FROM OLD.output_card_id THEN
      RAISE EXCEPTION USING ERRCODE = 'P0750', MESSAGE = 'EXCHANGE_RULE_IMMUTABLE';
    END IF;
  ELSE
    -- 他配信者のカードが混ざると、streamer_id で絞る循環判定と (I1) の除外集合を
    -- すり抜けるので DB でも拒否する。cards に複合 UNIQUE を足して複合 FK にする方法は
    -- 既存テーブルへの DDL になるので採らない。
    -- 存在しないカードも同じコードになる(API も両者を区別せず 404 を返す)。
    IF NOT EXISTS (
         SELECT 1 FROM public.cards
         WHERE id = NEW.output_card_id AND streamer_id = NEW.streamer_id
       )
       OR (
         NEW.input_card_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM public.cards
           WHERE id = NEW.input_card_id AND streamer_id = NEW.streamer_id
         )
       ) THEN
      RAISE EXCEPTION USING ERRCODE = 'P0751', MESSAGE = 'EXCHANGE_RULE_FOREIGN_CARD';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER card_exchange_rules_guard
  BEFORE INSERT OR UPDATE ON public.card_exchange_rules
  FOR EACH ROW EXECUTE FUNCTION public.card_exchange_rules_guard();

-- (2) コミット時: 総数の上限と (I2) カード個別ルールの非循環。
-- 遅延させる理由: 保存 API は1つのトランザクションで複数行を INSERT するので、途中の
-- 状態ではなく、すべての行を書いた後の状態で判定する。
CREATE FUNCTION public.card_exchange_rules_assert_graph() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE
  v_rule_count integer;
  v_closes_cycle boolean;
BEGIN
  -- 遅延トリガーは、同じトランザクションでその行を後から DELETE しても、INSERT 時点の
  -- NEW のまま発火する。行がもう無ければ何もしない。この判定が無いと、消えた辺
  -- A → X が閉じていたはずの「X から A への経路」を今の表で見つけて、偽の循環になる。
  IF NOT EXISTS (SELECT 1 FROM public.card_exchange_rules WHERE id = NEW.id) THEN
    RETURN NULL;
  END IF;

  -- 配信者あたりのルール総数(レアリティ別 + カード個別)は 100 まで(設計書 E3)。
  SELECT count(*) INTO v_rule_count
  FROM public.card_exchange_rules
  WHERE streamer_id = NEW.streamer_id;
  IF v_rule_count > 100 THEN
    RAISE EXCEPTION USING ERRCODE = 'P0752', MESSAGE = 'EXCHANGE_RULE_LIMIT';
  END IF;

  IF NEW.rule_type = 'card' THEN
    -- 新しい辺 A → X を閉じる経路(X から A へ)があるかを調べる。保存前のグラフは
    -- 非循環なので、保存後に循環があればそれは新しい辺を少なくとも1本含み、
    -- 新しい辺ごとのこの判定で必ず見つかる。無効のルールも辺として数える
    -- (有効/無効の切り替えで循環を作れないようにするため)。
    -- UNION(ALL ではない)なので、既存の循環があっても再帰は停止する。
    WITH RECURSIVE reach(card_id) AS (
      SELECT NEW.output_card_id
      UNION
      SELECT r.output_card_id
        FROM public.card_exchange_rules r
        JOIN reach ON r.input_card_id = reach.card_id
       WHERE r.streamer_id = NEW.streamer_id AND r.rule_type = 'card'
    )
    SELECT EXISTS (SELECT 1 FROM reach WHERE card_id = NEW.input_card_id)
      INTO v_closes_cycle;
    IF v_closes_cycle THEN
      RAISE EXCEPTION USING ERRCODE = 'P0753', MESSAGE = 'EXCHANGE_RULE_CYCLE';
    END IF;
  END IF;

  RETURN NULL;
END;
$$;

-- UPDATE では辺が変わらない((1) が拒否する)ので、INSERT だけで発火させる。
CREATE CONSTRAINT TRIGGER card_exchange_rules_assert_graph
  AFTER INSERT ON public.card_exchange_rules
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION public.card_exchange_rules_assert_graph();

-- ============================================================
-- 3. card_exchange_transactions(交換履歴。設計書 §4.2)
-- ============================================================
CREATE TABLE public.card_exchange_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  rule_id uuid REFERENCES public.card_exchange_rules(id) ON DELETE SET NULL,
  output_card_id uuid REFERENCES public.cards(id) ON DELETE SET NULL,
  -- 交換時点のルールと入力・受け取りカード:
  --   {ruleType, inputRarity | inputCard: {id, name, rarity, image_url, image_padding_color},
  --    inputQuantity, outputQuantity,
  --    outputCard: {id, name, rarity, image_url, image_padding_color}}
  -- 入力カードは FK にしない。FK にすると、この表への INSERT が入力カードの cards 行に
  -- KEY SHARE を取り、交換 RPC のロック順に新しい待ちが加わる。入力カードは消えうる。
  rule_snapshot jsonb NOT NULL,
  -- 出したカード: [{cardId, name, rarity, quantity}]
  consumed_items jsonb NOT NULL,
  sets smallint NOT NULL CHECK (sets >= 1),
  -- 消した / 作った user_cards.id。FK なし(行は消えている、または今後のトレードで移る)。
  -- 将来の不正検知で「誰がいつ何を何枚消して何を得たか」を追えるように残す。
  consumed_user_card_ids uuid[] NOT NULL,
  granted_user_card_ids uuid[] NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- 冪等性キー。交換 RPC のリプレイ判定もこの索引で引く。
  UNIQUE (user_id, request_id)
);

CREATE INDEX idx_card_exchange_transactions_user_streamer
  ON public.card_exchange_transactions (user_id, streamer_id, created_at DESC);
-- ON DELETE SET NULL の FK 用。索引が無いと、カード・ルールを削除するたびに履歴を
-- 全件走査し、その間、削除する側が cards 行を握り続けてロック待ちが長くなる。
CREATE INDEX idx_card_exchange_transactions_rule
  ON public.card_exchange_transactions (rule_id) WHERE rule_id IS NOT NULL;
CREATE INDEX idx_card_exchange_transactions_output_card
  ON public.card_exchange_transactions (output_card_id) WHERE output_card_id IS NOT NULL;

COMMENT ON TABLE public.card_exchange_transactions IS
  '公式交換所の交換履歴。表示はスナップショット(rule_snapshot / consumed_items)から組み立てる。書き込みは execute_card_exchange だけが行う。設計は tasks/plans/card-exchange-shop.md §4.2。';

-- ============================================================
-- 4. execute_card_exchange(交換 RPC。設計書 §4.3)
-- ============================================================
-- 2種類のルールの違いは「入力コピーの候補の決め方」(手順 7)だけなので1本にする。
--
-- 失敗の返し方(accept_trade_offer と同じ):
--   業務上あり得る失敗は、どの書き込みよりも前に {success:false, error:<CODE>} を返す。
--   引数の不正・利用者不在・書き込み開始後の不整合は RAISE で全体を巻き戻す。
--
-- ロック順(番号の順に取る):
--   利用者の advisory(排他) →(ルール行の素読み)→ 配信者のルール advisory(共有)
--   → cards 行(id 昇順。受け取り X は FOR UPDATE、カード個別の入力 A は FOR KEY SHARE)
--   → 利用者の user_cards(id 昇順) →(トリガー経由で)card_owner_stats。
--   ルール行には行ロックを取らない。カード削除は「cards 行 → CASCADE でルール行」の順に
--   ロックするので、ルール行を先にロックするとデッドロックになるため。
--
-- レアリティ別ルールの入力カードの cards 行は明示的にはロックしない。ロックすると1回の
-- 交換で多数の cards 行を握り、その間それらのカードのガチャ排出が止まるため。代わりに、
-- 入力カードの削除との 40P01 が理論上残る(アプリが同じ requestId で1回だけ再試行する)。
CREATE FUNCTION public.execute_card_exchange(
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

  -- カード個別の入力に、ルール保存後に発行上限が付いた場合(D1)。発行上限は現在の
  -- 所有数で数える(#592)ので、上限付きカードを消すと枠が空き、再び排出されてしまう。
  IF v_rule.rule_type = 'card' THEN
    SELECT * INTO v_input_card FROM public.cards WHERE id = v_rule.input_card_id;
    IF v_input_card.max_issuance_count IS NOT NULL THEN
      RETURN jsonb_build_object('success', false, 'error', 'INPUT_UNAVAILABLE');
    END IF;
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
    -- 全カードが「同じ配信者・指定レアリティ・発行上限なし(D1)・どのルールの
    -- 受け取りカードでもない((I1)。ルールの種類も有効/無効も問わない)」こと。
    -- (I1) を実行時に評価するのは、レアリティ別の辺がカードの属性変更で後から
    -- 増えるため(保存時の禁止だけでは崩れる)。入力カードは素読み。
    SELECT count(*) INTO v_valid_card_count
    FROM public.cards c
    WHERE c.id = ANY (p_card_ids)
      AND c.streamer_id = v_rule.streamer_id
      AND c.rarity = v_rule.input_rarity
      AND c.max_issuance_count IS NULL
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

-- ============================================================
-- 5. 権限
-- ============================================================
-- 既存のテーブル・RPC と同じく service_role のみ。
REVOKE ALL ON TABLE public.card_exchange_rules, public.card_exchange_transactions
  FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE public.card_exchange_rules, public.card_exchange_transactions TO service_role;

REVOKE ALL ON FUNCTION public.card_exchange_rules_guard() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_exchange_rules_guard() TO service_role;
REVOKE ALL ON FUNCTION public.card_exchange_rules_assert_graph() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.card_exchange_rules_assert_graph() TO service_role;
REVOKE ALL ON FUNCTION public.execute_card_exchange(
  text, uuid, text, text, uuid, smallint, uuid, smallint, uuid[], smallint[], uuid
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.execute_card_exchange(
  text, uuid, text, text, uuid, smallint, uuid, smallint, uuid[], smallint[], uuid
) TO service_role;
