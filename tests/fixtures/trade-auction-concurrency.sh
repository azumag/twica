#!/usr/bin/env bash
set -euo pipefail

# Issue #1791 (トレードのオークション形式): 2接続の並行実行でしか再現できない
# 不変条件を、実際の PostgreSQL 17 で検証する(設計 tasks/plans/issue-1791-trade-auction.md §8)。
# 単一トランザクションの fixture や vitest の統合テストでは、接続間の行ロック待ちと
# 「ロック待ちの間に進む時刻」を再現できないため。
#
# 各シナリオは「接続1がトランザクションを開いたまま行ロックを持って待つ → 接続2が
# 同じ行を必要とする操作を始めてブロックされる → 接続1が COMMIT → 接続2が続行」と
# いう順序で組む。順序は固定の sleep ではなく pg_stat_activity のポーリングで作る
# (接続1が pg_sleep に入った = ロックを取った、接続2が Lock 待ちに入った、DB 時刻が
# 期限を越えた、を確かめてから次へ進む)。固定の sleep だと、接続1の起動が遅れた
# 環境で接続2が先にロックを取り、検証したい順序にならない(実際に起きた)。
#
#   S1 入札 × 通常出品(トリガー): 入札が拘束したコピーを、ロック待ち後のトリガーが
#      TRADE_CARD_LOCKED で拒否する(入札が先に commit)。
#   S2 通常出品 × 入札: 出品が先に commit したコピーを、ロック待ち後の入札が
#      使わない(NOT_ENOUGH_CARDS)。
#   S3 入札 × 応諾の支払い: 入札が先に拘束したコピーを、ロック待ち後の
#      accept_trade_offer が支払いに使わない(CARD_NOT_OWNED、移転なし)。
#   S4 入札変更 × 成立(期限境界): 成立はオークション行のロック取得「後」の
#      clock_timestamp() で判定するので、ロック待ちの間に期限を越えたら選択期間として
#      扱い、入札変更で置き換えられた旧入札を BID_NOT_ACTIVE で拒否する
#      (now() で判定していれば、トランザクション開始時刻が期限前なので
#      AUCTION_STILL_BIDDING になる)。
#   S5 入札 × 入札期限: ロック待ちの間に ends_at を越えた入札は AUCTION_NOT_OPEN。
#   S6 成立 × 選択期限: ロック待ちの間に selection_deadline を越えた成立は
#      AUCTION_EXPIRED で、何も移転しない。
#   S7 入札 × 出品コピーの通常出品(入札期限をまたぐ): 入札が出品コピーもロックするので、
#      締切後に commit した入札と通常出品が同じコピーを二重に拘束しない。
#   S8 成立 × 選択期限 × 別オークションへの入札: 成立はコピーのロック取得後に選択期限を
#      再判定するので、期限後に別の入札が取ったコピーを出品者へ移さない。
#   (S7/S8 は PR #1850 の独立レビュー必須指摘 M1 の回帰テスト。修正前の migration で
#    失敗することを確認済み。)
#
#   出品側の複数枚指定(20261211000000、設計 tasks/plans/trade-multi-copy-listing.md §5.3):
#   S-M1 同じ利用者・同じカードの2枚出品を2本並行して作る。空きが3枚なら片方だけが成功する。
#   S-M2 応諾の支払い × 同じコピーでの入札。応諾が先なら入札は NOT_ENOUGH_CARDS。
#        さらに同期なしで10回競走させ、どの回も同じコピーを二重に使わないことを確かめる。
#   S-M3 オークションの成立 × そのオークションの追加コピーでの通常出品(旧アプリの直接
#        INSERT)。成立前は TRADE_CARD_LOCKED、成立を待った後は TRADE_CARD_NOT_OWNED。
#   S-M4 同じ「200枚 対 10枚」の出品への応諾2本。1本だけが成立する。所要時間を出力する。
#   各シナリオの後に、同じコピーが2つ以上の有効な拘束に属していないことを確かめる。
#   S-M2〜S-M4 で起きた 40P01(deadlock detected)の回数は出力して記録する
#   (accept_trade_offer のロック順の見立てを実測で確かめるため。§1.7)。
#
# すべての psql に statement_timeout / lock_timeout を付け、想定外のロック待ちで
# CI が止まらないようにする。一時ファイルは trap で削除する。

readonly DB_HOST="${PGHOST:-127.0.0.1}"
readonly DB_PORT="${PGPORT:-5432}"
readonly DB_USER="${PGUSER:-postgres}"
readonly DB_NAME="${PGDATABASE:-postgres}"
export PGOPTIONS="-c statement_timeout=20000 -c lock_timeout=15000"
readonly PSQL=(psql -X -qAt -v ON_ERROR_STOP=1 \
  -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME")

readonly P='32000000-0000-4100-8100-'
readonly STREAMER_ID="${P}000000000001"
readonly SELLER_ID="${P}0000000000a1"
readonly BIDDER1_ID="${P}0000000000a2"
readonly BIDDER2_ID="${P}0000000000a3"
readonly BIDDER3_ID="${P}0000000000a4"
readonly OFFERER_ID="${P}0000000000a5"
readonly BIDDER4_ID="${P}0000000000a6"
readonly BIDDER5_ID="${P}0000000000a7"
readonly MAIN_CARD_ID="${P}0000000000c1"
readonly COIN_CARD_ID="${P}0000000000c2"
readonly GEM_CARD_ID="${P}0000000000c3"
# seller の出品コピー(オークション1件につき1枚)
readonly M1="${P}0000000000d1"
readonly M2="${P}0000000000d2"
readonly M3="${P}0000000000d3"
readonly M4="${P}0000000000d4"
readonly M5="${P}0000000000d5"
# S7/S8 用。S8 は「出品コピー(d6)の id < 入札コピー(e8)の id」であることが前提
# (settle が id 昇順で出品コピーのロックを待っている間に、入札コピーが別の入札に取られる)。
readonly M6="${P}0000000000d6"
readonly M7="${P}0000000000d7"
readonly M8="${P}0000000000d8"
# bidder1 の coin 2枚(S1/S2)、bidder2 の coin 1枚(S3)、bidder3 の coin 2枚(S4)、
# bidder1 の gem 1枚(S6 の入札)、offerer の gem 1枚(S3 の通常出品)
readonly K1="${P}0000000000e1"
readonly K2="${P}0000000000e2"
readonly K3="${P}0000000000e3"
readonly K4="${P}0000000000e4"
readonly K5="${P}0000000000e5"
readonly G1="${P}0000000000e6"
readonly G2="${P}0000000000e7"
# bidder5 の coin(S8)、bidder4 の coin(S7)
readonly K8="${P}0000000000e8"
readonly K9="${P}0000000000e9"
readonly OFFER_ID="${P}0000000000f1"

TMP_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

rid() {
  # 冪等キー用の UUID(各 RPC 呼び出しで新しいもの)
  "${PSQL[@]}" -c "SELECT gen_random_uuid()"
}

fail() {
  echo "trade-auction concurrency: $*" >&2
  exit 1
}

# 条件($1: SQL の boolean 式)が真になるまで最大10秒ポーリングする。
wait_until() {
  local _
  for _ in $(seq 1 100); do
    if [[ "$("${PSQL[@]}" -c "SELECT ($1)")" == "t" ]]; then
      return 0
    fi
    sleep 0.1
  done
  fail "timed out waiting for: $1"
}

# application_name = $1 の接続が pg_sleep 中(= それより前の文のロックを保持中)か。
sleeping() {
  echo "EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$1' AND state = 'active' AND query LIKE '%pg_sleep%' AND wait_event = 'PgSleep')"
}

# application_name = $1 の接続が行ロック待ちでブロックされているか。
blocked() {
  echo "EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$1' AND wait_event_type = 'Lock')"
}

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------
"${PSQL[@]}" -1 <<SQL
INSERT INTO public.streamers (
  id, twitch_user_id, twitch_username, twitch_display_name,
  trade_enabled, cross_channel_trade_enabled, show_unowned_cards, show_unowned_card_details,
  show_unowned_card_name, show_unowned_card_image, show_unowned_card_description
) VALUES ('$STREAMER_ID', 'ta-conc-streamer', 'ta-conc-streamer', 'TA Conc', true, true, true, true,
  true, true, true);

INSERT INTO public.users (id, twitch_user_id, twitch_username, twitch_display_name) VALUES
  ('$SELLER_ID', 'ta-conc-seller', 'ta-conc-seller', 'Seller'),
  ('$BIDDER1_ID', 'ta-conc-bidder1', 'ta-conc-bidder1', 'Bidder1'),
  ('$BIDDER2_ID', 'ta-conc-bidder2', 'ta-conc-bidder2', 'Bidder2'),
  ('$BIDDER3_ID', 'ta-conc-bidder3', 'ta-conc-bidder3', 'Bidder3'),
  ('$OFFERER_ID', 'ta-conc-offerer', 'ta-conc-offerer', 'Offerer'),
  ('$BIDDER4_ID', 'ta-conc-bidder4', 'ta-conc-bidder4', 'Bidder4'),
  ('$BIDDER5_ID', 'ta-conc-bidder5', 'ta-conc-bidder5', 'Bidder5');

INSERT INTO public.cards (id, streamer_id, name, rarity, drop_rate, is_active) VALUES
  ('$MAIN_CARD_ID', '$STREAMER_ID', 'Conc Main', 'rare', 0.34, true),
  ('$COIN_CARD_ID', '$STREAMER_ID', 'Conc Coin', 'common', 0.33, true),
  ('$GEM_CARD_ID', '$STREAMER_ID', 'Conc Gem', 'epic', 0.33, true);

INSERT INTO public.user_cards (id, user_id, card_id, obtained_at) VALUES
  ('$M1', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '10 minutes'),
  ('$M2', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '9 minutes'),
  ('$M3', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '8 minutes'),
  ('$M4', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '7 minutes'),
  ('$M5', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '6 minutes'),
  ('$K1', '$BIDDER1_ID', '$COIN_CARD_ID', now() - interval '10 minutes'),
  ('$K2', '$BIDDER1_ID', '$COIN_CARD_ID', now() - interval '9 minutes'),
  ('$K3', '$BIDDER2_ID', '$COIN_CARD_ID', now() - interval '8 minutes'),
  ('$K4', '$BIDDER3_ID', '$COIN_CARD_ID', now() - interval '7 minutes'),
  ('$K5', '$BIDDER3_ID', '$COIN_CARD_ID', now() - interval '6 minutes'),
  ('$G1', '$BIDDER1_ID', '$GEM_CARD_ID', now() - interval '5 minutes'),
  ('$G2', '$OFFERER_ID', '$GEM_CARD_ID', now() - interval '4 minutes'),
  ('$M6', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '5 minutes'),
  ('$M7', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '4 minutes'),
  ('$M8', '$SELLER_ID', '$MAIN_CARD_ID', now() - interval '3 minutes'),
  ('$K8', '$BIDDER5_ID', '$COIN_CARD_ID', now() - interval '3 minutes'),
  ('$K9', '$BIDDER4_ID', '$COIN_CARD_ID', now() - interval '2 minutes');

-- S3: offerer の gem を coin ×1 と交換する通常出品
INSERT INTO public.trade_offers (
  id, offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
  wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
) VALUES (
  '$OFFER_ID', '$OFFERER_ID', '$G2', '$GEM_CARD_ID', '$STREAMER_ID',
  '$COIN_CARD_ID', '$STREAMER_ID',
  '{"name": "Conc Gem", "rarity": "epic", "imageUrl": null}'::jsonb,
  '{"name": "Conc Coin", "rarity": "common", "imageUrl": null}'::jsonb
);
SQL

auction_id_of() {
  "${PSQL[@]}" -c "SELECT id FROM public.trade_auctions WHERE offered_user_card_id = '$1' AND status = 'open'"
}

for copy in "$M1" "$M2" "$M3" "$M4" "$M5" "$M6" "$M7" "$M8"; do
  result="$("${PSQL[@]}" -c "SELECT public.create_trade_auction('ta-conc-seller', '$copy'::uuid, 24, '$(rid)'::uuid)->>'success'")"
  [[ "$result" == "true" ]] || fail "auction setup failed for $copy: $result"
done
readonly A1="$(auction_id_of "$M1")"
readonly A2="$(auction_id_of "$M2")"
readonly A3="$(auction_id_of "$M3")"
readonly A4="$(auction_id_of "$M4")"
readonly A5="$(auction_id_of "$M5")"
readonly A6="$(auction_id_of "$M6")"
readonly A7="$(auction_id_of "$M7")"
readonly A8="$(auction_id_of "$M8")"


# ---------------------------------------------------------------------------
# S1 入札 × 通常出品(トリガー)
# ---------------------------------------------------------------------------
R1="$(rid)"
PGAPPNAME=s1-first "${PSQL[@]}" >"$TMP_DIR/s1-first" <<SQL &
BEGIN;
SELECT public.place_trade_auction_bid('ta-conc-bidder1', '$A1'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$R1'::uuid)->>'success';
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s1-first)"
"${PSQL[@]}" >"$TMP_DIR/s1-second" <<SQL
DO \$\$
BEGIN
  INSERT INTO public.trade_offers (
    offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
  ) VALUES (
    '$BIDDER1_ID', '$K1', '$COIN_CARD_ID', '$STREAMER_ID', '$GEM_CARD_ID', '$STREAMER_ID',
    '{"name": "Conc Coin", "rarity": "common", "imageUrl": null}'::jsonb,
    '{"name": "Conc Gem", "rarity": "epic", "imageUrl": null}'::jsonb
  );
  RAISE EXCEPTION 'S1_UNEXPECTED_SUCCESS';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM <> 'TRADE_CARD_LOCKED' THEN
    RAISE;
  END IF;
END
\$\$;
SQL
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/s1-first")" == "true" ]] || fail "S1 bid failed: $(cat "$TMP_DIR/s1-first")"
S1_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT count(*) FROM public.trade_offers WHERE offered_user_card_id = '$K1' AND status = 'open')
    || '|' || (SELECT string_agg(i.user_card_id::text, ',') FROM public.trade_auction_bid_items i
               JOIN public.trade_auction_bids b ON b.id = i.bid_id
               WHERE b.auction_id = '$A1' AND b.status = 'active')")"
[[ "$S1_STATE" == "0|$K1" ]] || fail "S1 unexpected state: $S1_STATE"

# ---------------------------------------------------------------------------
# S2 通常出品 × 入札(出品が先に commit。bidder1 の残りの coin は K2 だけ)
# ---------------------------------------------------------------------------
PGAPPNAME=s2-first "${PSQL[@]}" >"$TMP_DIR/s2-first" <<SQL &
BEGIN;
INSERT INTO public.trade_offers (
  offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
  wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
) VALUES (
  '$BIDDER1_ID', '$K2', '$COIN_CARD_ID', '$STREAMER_ID', '$GEM_CARD_ID', '$STREAMER_ID',
  '{"name": "Conc Coin", "rarity": "common", "imageUrl": null}'::jsonb,
  '{"name": "Conc Gem", "rarity": "epic", "imageUrl": null}'::jsonb
);
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s2-first)"
S2_RESULT="$("${PSQL[@]}" -c "SELECT public.place_trade_auction_bid('ta-conc-bidder1', '$A2'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid)->>'error'")"
wait "$FIRST_PID"
[[ "$S2_RESULT" == "NOT_ENOUGH_CARDS" ]] || fail "S2 expected NOT_ENOUGH_CARDS, got $S2_RESULT"

# ---------------------------------------------------------------------------
# S3 入札 × 応諾の支払い(bidder2 の coin は K3 の1枚だけ)
# ---------------------------------------------------------------------------
R3="$(rid)"
PGAPPNAME=s3-first "${PSQL[@]}" >"$TMP_DIR/s3-first" <<SQL &
BEGIN;
SELECT public.place_trade_auction_bid('ta-conc-bidder2', '$A2'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$R3'::uuid)->>'success';
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s3-first)"
S3_RESULT="$("${PSQL[@]}" -c "SELECT public.accept_trade_offer('ta-conc-bidder2', '$OFFER_ID'::uuid, '$(rid)'::uuid, 1::smallint)->>'error'")"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/s3-first")" == "true" ]] || fail "S3 bid failed: $(cat "$TMP_DIR/s3-first")"
[[ "$S3_RESULT" == "CARD_NOT_OWNED" ]] || fail "S3 expected CARD_NOT_OWNED, got $S3_RESULT"
S3_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT user_id::text FROM public.user_cards WHERE id = '$K3')
    || '|' || (SELECT user_id::text FROM public.user_cards WHERE id = '$G2')
    || '|' || (SELECT status FROM public.trade_offers WHERE id = '$OFFER_ID')")"
[[ "$S3_STATE" == "$BIDDER2_ID|$OFFERER_ID|open" ]] || fail "S3 unexpected state: $S3_STATE"

# ---------------------------------------------------------------------------
# S4 入札変更 × 成立(期限境界)
#   接続1(入札変更)は締切前にオークション行のロックを取り、締切後まで持つ。
#   成立はそのロックを待ち、取得後の clock_timestamp() で判定する。
# ---------------------------------------------------------------------------
OLD_BID="$("${PSQL[@]}" -c "SELECT (public.place_trade_auction_bid('ta-conc-bidder3', '$A3'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid)->'bid'->>'id')")"
[[ -n "$OLD_BID" ]] || fail "S4 setup bid failed"
R4="$(rid)"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() + interval '1 second', selection_deadline = clock_timestamp() + interval '1 hour' WHERE id = '$A3'" >/dev/null
PGAPPNAME=s4-first "${PSQL[@]}" >"$TMP_DIR/s4-first" <<SQL &
BEGIN;
SELECT public.place_trade_auction_bid('ta-conc-bidder3', '$A3'::uuid, '$COIN_CARD_ID'::uuid, 2::smallint, '$R4'::uuid)->>'success';
SELECT pg_sleep(2.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s4-first)"
S4_RESULT="$("${PSQL[@]}" -c "SELECT public.settle_trade_auction('ta-conc-seller', '$A3'::uuid, '$OLD_BID'::uuid, '$(rid)'::uuid)->>'error'")"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/s4-first")" == "true" ]] || fail "S4 bid change failed: $(cat "$TMP_DIR/s4-first")"
[[ "$S4_RESULT" == "BID_NOT_ACTIVE" ]] || fail "S4 expected BID_NOT_ACTIVE (time judged after the lock), got $S4_RESULT"
S4_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT status FROM public.trade_auctions WHERE id = '$A3')
    || '|' || (SELECT quantity::text FROM public.trade_auction_bids WHERE auction_id = '$A3' AND status = 'active')")"
[[ "$S4_STATE" == "open|2" ]] || fail "S4 unexpected state: $S4_STATE"

# ---------------------------------------------------------------------------
# S5 入札 × 入札期限
# ---------------------------------------------------------------------------
R5="$(rid)"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() + interval '1 second' WHERE id = '$A4'" >/dev/null
PGAPPNAME=s5-holder "${PSQL[@]}" >"$TMP_DIR/s5-first" <<SQL &
BEGIN;
SELECT 1 FROM public.trade_auctions WHERE id = '$A4' FOR UPDATE;
SELECT pg_sleep(2.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s5-holder)"
S5_RESULT="$("${PSQL[@]}" -c "SELECT public.place_trade_auction_bid('ta-conc-bidder1', '$A4'::uuid, '$GEM_CARD_ID'::uuid, 1::smallint, '$R5'::uuid)->>'error'")"
wait "$FIRST_PID"
[[ "$S5_RESULT" == "AUCTION_NOT_OPEN" ]] || fail "S5 expected AUCTION_NOT_OPEN, got $S5_RESULT"

# ---------------------------------------------------------------------------
# S6 成立 × 選択期限
# ---------------------------------------------------------------------------
S6_BID="$("${PSQL[@]}" -c "SELECT (public.place_trade_auction_bid('ta-conc-bidder1', '$A5'::uuid, '$GEM_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid)->'bid'->>'id')")"
[[ -n "$S6_BID" ]] || fail "S6 setup bid failed"
R6="$(rid)"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() - interval '1 hour', selection_deadline = clock_timestamp() + interval '1 second' WHERE id = '$A5'" >/dev/null
PGAPPNAME=s6-holder "${PSQL[@]}" >"$TMP_DIR/s6-first" <<SQL &
BEGIN;
SELECT 1 FROM public.trade_auctions WHERE id = '$A5' FOR UPDATE;
SELECT pg_sleep(2.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s6-holder)"
S6_RESULT="$("${PSQL[@]}" -c "SELECT public.settle_trade_auction('ta-conc-seller', '$A5'::uuid, '$S6_BID'::uuid, '$R6'::uuid)->>'error'")"
wait "$FIRST_PID"
[[ "$S6_RESULT" == "AUCTION_EXPIRED" ]] || fail "S6 expected AUCTION_EXPIRED, got $S6_RESULT"
S6_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT user_id::text FROM public.user_cards WHERE id = '$M5')
    || '|' || (SELECT user_id::text FROM public.user_cards WHERE id = '$G1')")"
[[ "$S6_STATE" == "$SELLER_ID|$BIDDER1_ID" ]] || fail "S6 unexpected state: $S6_STATE"

# ---------------------------------------------------------------------------
# S7 入札 × 出品コピーの通常出品(入札期限をまたぐ。PR #1850 レビュー必須 M1(a))
#   入札0件のオークション A8 に、締切前に始めた入札(接続1)が締切後に commit する。
#   その間(締切後)に出品者が同じ出品コピー M8 を通常出品する。入札が出品コピーの行を
#   ロックしないと、トリガーは待たずに「入札0件で締切済み = 拘束なし」と判定して
#   INSERT を通し、open な通常出品と選択待ちのオークションが同じコピーを二重に拘束する。
#   修正後は入札が M8 をロックしているので、トリガーは commit を待ってから判定し、
#   選択待ち(有効入札あり)の拘束を見て TRADE_CARD_LOCKED で拒否する。
# ---------------------------------------------------------------------------
R7="$(rid)"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() + interval '1 second' WHERE id = '$A8'" >/dev/null
PGAPPNAME=s7-first "${PSQL[@]}" >"$TMP_DIR/s7-first" <<SQL &
BEGIN;
SELECT public.place_trade_auction_bid('ta-conc-bidder4', '$A8'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$R7'::uuid)->>'success';
SELECT pg_sleep(3);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping s7-first)"
wait_until "clock_timestamp() > (SELECT ends_at FROM public.trade_auctions WHERE id = '$A8')"
S7_OUT="$("${PSQL[@]}" 2>&1 <<SQL || true
INSERT INTO public.trade_offers (
  offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
  wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
) VALUES (
  '$SELLER_ID', '$M8', '$MAIN_CARD_ID', '$STREAMER_ID', '$GEM_CARD_ID', '$STREAMER_ID',
  '{"name": "Conc Main", "rarity": "rare", "imageUrl": null}'::jsonb,
  '{"name": "Conc Gem", "rarity": "epic", "imageUrl": null}'::jsonb
);
SQL
)"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/s7-first")" == "true" ]] || fail "S7 bid failed: $(cat "$TMP_DIR/s7-first")"
S7_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT count(*) FROM public.trade_offers WHERE offered_user_card_id = '$M8' AND status = 'open')
    || '|' || public.trade_copy_auction_locked('$M8'::uuid)::text")"
[[ "$S7_OUT" == *TRADE_CARD_LOCKED* && "$S7_STATE" == "0|true" ]] \
  || fail "S7 the listed copy was double-locked across the deadline (insert: ${S7_OUT:-accepted}, open offers|auction lock: $S7_STATE)"

# ---------------------------------------------------------------------------
# S8 成立 × 選択期限 × 別オークションへの入札(PR #1850 レビュー必須 M1(b))
#   A6 の選択期限前に成立を始める。成立は時刻判定を通過した後、出品コピー M6 の
#   行ロックを待つ(接続0 が M6 を持っている)。待っている間に選択期限が過ぎて A6 は
#   流札になり、同じ入札コピー K8 で別オークション A7 への入札が成功する。成立が
#   ロック取得後に時刻を再判定しないと、K8 を出品者へ移し、A7 の有効入札が他人の
#   コピーを拘束したまま残る。修正後は、全コピーのロック取得後に selection_deadline を
#   再判定して AUCTION_EXPIRED を返し、何も移さない。
# ---------------------------------------------------------------------------
S8_BID="$("${PSQL[@]}" -c "SELECT (public.place_trade_auction_bid('ta-conc-bidder5', '$A6'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid)->'bid'->>'id')")"
[[ -n "$S8_BID" ]] || fail "S8 setup bid failed"
R8_SETTLE="$(rid)"
R8_BID="$(rid)"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() - interval '1 hour', selection_deadline = clock_timestamp() + interval '1.5 seconds' WHERE id = '$A6'" >/dev/null
PGAPPNAME=s8-holder "${PSQL[@]}" >"$TMP_DIR/s8-holder" <<SQL &
BEGIN;
SELECT 1 FROM public.user_cards WHERE id = '$M6' FOR UPDATE;
SELECT pg_sleep(4);
COMMIT;
SQL
HOLDER_PID=$!
wait_until "$(sleeping s8-holder)"
PGAPPNAME=s8-settle "${PSQL[@]}" >"$TMP_DIR/s8-settle" <<SQL &
SELECT coalesce(public.settle_trade_auction('ta-conc-seller', '$A6'::uuid, '$S8_BID'::uuid, '$R8_SETTLE'::uuid)->>'error', 'SUCCESS');
SQL
SETTLE_PID=$!
# 成立が時刻判定を通過してコピーの行ロックを待っていること(期限前に始まったこと)を確かめる。
wait_until "$(blocked s8-settle)"
wait_until "clock_timestamp() > (SELECT selection_deadline FROM public.trade_auctions WHERE id = '$A6')"
S8_BID_RESULT="$("${PSQL[@]}" -c "SELECT public.place_trade_auction_bid('ta-conc-bidder5', '$A7'::uuid, '$COIN_CARD_ID'::uuid, 1::smallint, '$R8_BID'::uuid)->>'success'")"
wait "$HOLDER_PID"
wait "$SETTLE_PID"
S8_SETTLE="$(cat "$TMP_DIR/s8-settle")"
[[ "$S8_BID_RESULT" == "true" ]] || fail "S8 bid on the other auction after the deadline failed: $S8_BID_RESULT"
S8_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT user_id::text FROM public.user_cards WHERE id = '$K8')
    || '|' || (SELECT user_id::text FROM public.user_cards WHERE id = '$M6')")"
[[ "$S8_SETTLE" == "AUCTION_EXPIRED" && "$S8_STATE" == "$BIDDER5_ID|$SELLER_ID" ]] \
  || fail "S8 settle moved a copy taken by another bid after the deadline (settle: $S8_SETTLE, owners K8|M6: $S8_STATE)"

# ---------------------------------------------------------------------------
# 複数枚出品(S-M1〜S-M4)の準備
#   上のシナリオと干渉しないよう、専用のカード2種と利用者を使う。
# ---------------------------------------------------------------------------
readonly MULTI_CARD_ID="${P}0000000000c4"
readonly PAY_CARD_ID="${P}0000000000c5"
readonly M_CREATOR_ID="${P}0000000000b1"
readonly M_OFFERER_ID="${P}0000000000b2"
readonly M_AUCTIONEER_ID="${P}0000000000b3"
readonly M_PAYER_ID="${P}0000000000b4"
readonly M_SELLER_ID="${P}0000000000b5"
readonly M_BIDDER_ID="${P}0000000000b6"
readonly M_BIG_OFFERER_ID="${P}0000000000b7"
readonly M_ACCEPTOR1_ID="${P}0000000000b8"
readonly M_ACCEPTOR2_ID="${P}0000000000b9"
readonly M_RACER_ID="${P}0000000000ba"

"${PSQL[@]}" -1 <<SQL
INSERT INTO public.users (id, twitch_user_id, twitch_username, twitch_display_name) VALUES
  ('$M_CREATOR_ID', 'ta-conc-m-creator', 'ta-conc-m-creator', 'Creator'),
  ('$M_OFFERER_ID', 'ta-conc-m-offerer', 'ta-conc-m-offerer', 'MultiOfferer'),
  ('$M_AUCTIONEER_ID', 'ta-conc-m-auctioneer', 'ta-conc-m-auctioneer', 'Auctioneer'),
  ('$M_PAYER_ID', 'ta-conc-m-payer', 'ta-conc-m-payer', 'Payer'),
  ('$M_SELLER_ID', 'ta-conc-m-seller', 'ta-conc-m-seller', 'MultiSeller'),
  ('$M_BIDDER_ID', 'ta-conc-m-bidder', 'ta-conc-m-bidder', 'MultiBidder'),
  ('$M_BIG_OFFERER_ID', 'ta-conc-m-big', 'ta-conc-m-big', 'BigOfferer'),
  ('$M_ACCEPTOR1_ID', 'ta-conc-m-acceptor1', 'ta-conc-m-acceptor1', 'Acceptor1'),
  ('$M_ACCEPTOR2_ID', 'ta-conc-m-acceptor2', 'ta-conc-m-acceptor2', 'Acceptor2'),
  ('$M_RACER_ID', 'ta-conc-m-racer', 'ta-conc-m-racer', 'Racer');

INSERT INTO public.cards (id, streamer_id, name, rarity, drop_rate, is_active) VALUES
  ('$MULTI_CARD_ID', '$STREAMER_ID', 'Conc Multi', 'rare', 0.1, true),
  ('$PAY_CARD_ID', '$STREAMER_ID', 'Conc Pay', 'common', 0.1, true);
SQL

# give_copies <users.id> <cards.id> <枚数>
give_copies() {
  "${PSQL[@]}" -c "
    INSERT INTO public.user_cards (user_id, card_id, obtained_at)
    SELECT '$1'::uuid, '$2'::uuid, now() - make_interval(secs => 1000 - g)
    FROM generate_series(1, $3) AS g" >/dev/null
}

# create_offer <twitch_user_id> <渡す枚数> <欲しい枚数>: 出品して offer の id を出力する。
create_offer() {
  "${PSQL[@]}" -c "SELECT public.create_trade_offer('$1', '$MULTI_CARD_ID'::uuid, $2::smallint, '$PAY_CARD_ID'::uuid, $3::smallint, '$(rid)'::uuid)->'offer'->>'id'"
}

# create_auction <twitch_user_id> <渡す枚数>: 出品して auction の id を出力する。
create_auction() {
  "${PSQL[@]}" -c "SELECT public.create_trade_auction('$1', '$MULTI_CARD_ID'::uuid, $2::smallint, 24, '$(rid)'::uuid)->'auction'->>'id'"
}

# 同じコピーが2つ以上の有効な拘束(通常出品の代表・追加、オークションの代表・追加、
# 有効な入札)に属していないこと。trade_copy_locked は真偽値しか返さないので、
# 拘束の経路を数え上げて確かめる。
assert_no_double_hold() {
  local duplicated
  duplicated="$("${PSQL[@]}" -c "
    WITH holds AS (
      SELECT o.offered_user_card_id AS user_card_id
      FROM public.trade_offers o WHERE o.status = 'open'
      UNION ALL
      SELECT e.user_card_id
      FROM public.trade_offer_extra_copies e
      JOIN public.trade_offers o ON o.id = e.offer_id WHERE o.status = 'open'
      UNION ALL
      SELECT a.offered_user_card_id
      FROM public.trade_auctions a
      WHERE a.status = 'open' AND public.trade_auction_holds_cards(a.id)
      UNION ALL
      SELECT e.user_card_id
      FROM public.trade_auction_extra_copies e
      JOIN public.trade_auctions a ON a.id = e.auction_id
      WHERE a.status = 'open' AND public.trade_auction_holds_cards(a.id)
      UNION ALL
      SELECT i.user_card_id
      FROM public.trade_auction_bid_items i
      JOIN public.trade_auction_bids b ON b.id = i.bid_id
      WHERE b.status = 'active' AND public.trade_auction_holds_cards(b.auction_id)
    )
    SELECT count(*) FROM (
      SELECT h.user_card_id
      FROM holds h
      JOIN public.user_cards uc ON uc.id = h.user_card_id
      JOIN public.users u ON u.id = uc.user_id
      WHERE u.twitch_user_id LIKE 'ta-conc-%'
      GROUP BY h.user_card_id
      HAVING count(*) > 1
    ) AS duplicated")"
  [[ "$duplicated" == "0" ]] || fail "$1: $duplicated copies are held by two or more listings/bids"
}

# ---------------------------------------------------------------------------
# S-M1 2枚出品 × 2枚出品(空きは3枚)
# ---------------------------------------------------------------------------
give_copies "$M_CREATOR_ID" "$MULTI_CARD_ID" 3
RM1="$(rid)"
PGAPPNAME=sm1-first "${PSQL[@]}" >"$TMP_DIR/sm1-first" <<SQL &
BEGIN;
SELECT public.create_trade_offer('ta-conc-m-creator', '$MULTI_CARD_ID'::uuid, 2::smallint, '$PAY_CARD_ID'::uuid, 1::smallint, '$RM1'::uuid)->>'success';
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping sm1-first)"
SM1_RESULT="$("${PSQL[@]}" -c "SELECT public.create_trade_offer('ta-conc-m-creator', '$MULTI_CARD_ID'::uuid, 2::smallint, '$PAY_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid)->>'error'")"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/sm1-first")" == "true" ]] || fail "S-M1 first create failed: $(cat "$TMP_DIR/sm1-first")"
[[ "$SM1_RESULT" == "NOT_ENOUGH_CARDS" ]] || fail "S-M1 expected NOT_ENOUGH_CARDS, got $SM1_RESULT"
SM1_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT count(*) FROM public.trade_offers WHERE offerer_user_id = '$M_CREATOR_ID' AND status = 'open')
    || '|' || (SELECT count(*) FROM public.trade_offer_extra_copies e
               JOIN public.trade_offers o ON o.id = e.offer_id WHERE o.offerer_user_id = '$M_CREATOR_ID')")"
[[ "$SM1_STATE" == "1|1" ]] || fail "S-M1 unexpected state: $SM1_STATE"
assert_no_double_hold S-M1

# ---------------------------------------------------------------------------
# S-M2 応諾の支払い × 同じコピーでの入札(payer の pay カードは1枚だけ)
# ---------------------------------------------------------------------------
give_copies "$M_OFFERER_ID" "$MULTI_CARD_ID" 2
give_copies "$M_AUCTIONEER_ID" "$MULTI_CARD_ID" 1
give_copies "$M_PAYER_ID" "$PAY_CARD_ID" 1
SM2_OFFER="$(create_offer ta-conc-m-offerer 2 1)"
SM2_AUCTION="$(create_auction ta-conc-m-auctioneer 1)"
[[ -n "$SM2_OFFER" && -n "$SM2_AUCTION" ]] || fail "S-M2 setup failed"
RM2="$(rid)"
PGAPPNAME=sm2-first "${PSQL[@]}" >"$TMP_DIR/sm2-first" 2>"$TMP_DIR/sm2-first.err" <<SQL &
BEGIN;
SELECT public.accept_trade_offer('ta-conc-m-payer', '$SM2_OFFER'::uuid, '$RM2'::uuid, 1::smallint, 2::smallint)->>'success';
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping sm2-first)"
SM2_RESULT="$("${PSQL[@]}" -c "SELECT public.place_trade_auction_bid('ta-conc-m-payer', '$SM2_AUCTION'::uuid, '$PAY_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid, 1::smallint)->>'error'")"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/sm2-first")" == "true" ]] || fail "S-M2 accept failed: $(cat "$TMP_DIR/sm2-first" "$TMP_DIR/sm2-first.err")"
[[ "$SM2_RESULT" == "NOT_ENOUGH_CARDS" ]] || fail "S-M2 expected NOT_ENOUGH_CARDS, got $SM2_RESULT"
assert_no_double_hold S-M2

# 同期なしの競走(回数固定)。どちらが勝ってもよいが、成功は必ず1つだけ。
# 40P01 で片方が落ちた場合は失敗にせず、回数を後でまとめて出力する。
for round in $(seq 1 10); do
  give_copies "$M_OFFERER_ID" "$MULTI_CARD_ID" 2
  give_copies "$M_AUCTIONEER_ID" "$MULTI_CARD_ID" 1
  give_copies "$M_RACER_ID" "$PAY_CARD_ID" 1
  RACE_OFFER="$(create_offer ta-conc-m-offerer 2 1)"
  RACE_AUCTION="$(create_auction ta-conc-m-auctioneer 1)"
  [[ -n "$RACE_OFFER" && -n "$RACE_AUCTION" ]] || fail "S-M2 round $round setup failed"
  "${PSQL[@]}" -c "SELECT coalesce(public.accept_trade_offer('ta-conc-m-racer', '$RACE_OFFER'::uuid, '$(rid)'::uuid, 1::smallint, 2::smallint)->>'error', 'SUCCESS')" \
    >"$TMP_DIR/sm2-race-accept" 2>"$TMP_DIR/sm2-race-accept-$round.err" &
  ACCEPT_PID=$!
  "${PSQL[@]}" -c "SELECT coalesce(public.place_trade_auction_bid('ta-conc-m-racer', '$RACE_AUCTION'::uuid, '$PAY_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid, 1::smallint)->>'error', 'SUCCESS')" \
    >"$TMP_DIR/sm2-race-bid" 2>"$TMP_DIR/sm2-race-bid-$round.err" &
  BID_PID=$!
  wait "$ACCEPT_PID" || grep -q "deadlock detected" "$TMP_DIR/sm2-race-accept-$round.err" \
    || fail "S-M2 round $round accept errored: $(cat "$TMP_DIR/sm2-race-accept-$round.err")"
  wait "$BID_PID" || grep -q "deadlock detected" "$TMP_DIR/sm2-race-bid-$round.err" \
    || fail "S-M2 round $round bid errored: $(cat "$TMP_DIR/sm2-race-bid-$round.err")"
  RACE_RESULT="$(cat "$TMP_DIR/sm2-race-accept")|$(cat "$TMP_DIR/sm2-race-bid")"
  case "$RACE_RESULT" in
    "SUCCESS|NOT_ENOUGH_CARDS" | "CARD_NOT_OWNED|SUCCESS" | "SUCCESS|" | "|SUCCESS") ;;
    *) fail "S-M2 round $round unexpected results (accept|bid): $RACE_RESULT" ;;
  esac
  assert_no_double_hold "S-M2 round $round"
  # 次の回に持ち越さないように、残った出品・入札を片付ける(出品上限は10件)。
  "${PSQL[@]}" -c "
    UPDATE public.trade_offers SET status = 'cancelled' WHERE id = '$RACE_OFFER' AND status = 'open';
    UPDATE public.trade_auction_bids SET status = 'withdrawn' WHERE auction_id = '$RACE_AUCTION' AND status = 'active';
    UPDATE public.trade_auctions SET status = 'cancelled' WHERE id = '$RACE_AUCTION';
    DELETE FROM public.user_cards WHERE user_id = '$M_RACER_ID' AND card_id = '$PAY_CARD_ID';" >/dev/null
done

# ---------------------------------------------------------------------------
# S-M3 成立 × 追加コピーの通常出品(旧アプリの直接 INSERT)
# ---------------------------------------------------------------------------
give_copies "$M_SELLER_ID" "$MULTI_CARD_ID" 3
give_copies "$M_BIDDER_ID" "$PAY_CARD_ID" 1
SM3_AUCTION="$(create_auction ta-conc-m-seller 3)"
[[ -n "$SM3_AUCTION" ]] || fail "S-M3 setup auction failed"
SM3_BID="$("${PSQL[@]}" -c "SELECT public.place_trade_auction_bid('ta-conc-m-bidder', '$SM3_AUCTION'::uuid, '$PAY_CARD_ID'::uuid, 1::smallint, '$(rid)'::uuid, 3::smallint)->'bid'->>'id'")"
[[ -n "$SM3_BID" ]] || fail "S-M3 setup bid failed"
SM3_EXTRA="$("${PSQL[@]}" -c "SELECT user_card_id FROM public.trade_auction_extra_copies WHERE auction_id = '$SM3_AUCTION' ORDER BY user_card_id LIMIT 1")"
SM3_INSERT="INSERT INTO public.trade_offers (
  offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
  wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
) VALUES (
  '$M_SELLER_ID', '$SM3_EXTRA', '$MULTI_CARD_ID', '$STREAMER_ID', '$PAY_CARD_ID', '$STREAMER_ID',
  '{\"name\": \"Conc Multi\", \"rarity\": \"rare\", \"imageUrl\": null}'::jsonb,
  '{\"name\": \"Conc Pay\", \"rarity\": \"common\", \"imageUrl\": null}'::jsonb
)"
SM3_BEFORE="$("${PSQL[@]}" -c "$SM3_INSERT" 2>&1 || true)"
[[ "$SM3_BEFORE" == *TRADE_CARD_LOCKED* ]] || fail "S-M3 listing an extra copy before settlement was not rejected: ${SM3_BEFORE:-accepted}"
"${PSQL[@]}" -c "UPDATE public.trade_auctions SET ends_at = clock_timestamp() - interval '1 minute', selection_deadline = clock_timestamp() + interval '1 hour' WHERE id = '$SM3_AUCTION'" >/dev/null
RM3="$(rid)"
PGAPPNAME=sm3-first "${PSQL[@]}" >"$TMP_DIR/sm3-first" 2>"$TMP_DIR/sm3-first.err" <<SQL &
BEGIN;
SELECT public.settle_trade_auction('ta-conc-m-seller', '$SM3_AUCTION'::uuid, '$SM3_BID'::uuid, '$RM3'::uuid, 3::smallint)->>'success';
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping sm3-first)"
SM3_AFTER="$("${PSQL[@]}" -c "$SM3_INSERT" 2>&1 || true)"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/sm3-first")" == "true" ]] || fail "S-M3 settle failed: $(cat "$TMP_DIR/sm3-first" "$TMP_DIR/sm3-first.err")"
[[ "$SM3_AFTER" == *TRADE_CARD_NOT_OWNED* ]] || fail "S-M3 expected TRADE_CARD_NOT_OWNED after settlement, got: ${SM3_AFTER:-accepted}"
SM3_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT count(*) FROM public.user_cards WHERE user_id = '$M_BIDDER_ID' AND card_id = '$MULTI_CARD_ID')
    || '|' || (SELECT count(*) FROM public.trade_offers WHERE offered_user_card_id = '$SM3_EXTRA' AND status = 'open')")"
[[ "$SM3_STATE" == "3|0" ]] || fail "S-M3 unexpected state: $SM3_STATE"
assert_no_double_hold S-M3

# ---------------------------------------------------------------------------
# S-M4 200枚 対 10枚の応諾 × 同じ出品への別の応諾
# ---------------------------------------------------------------------------
give_copies "$M_BIG_OFFERER_ID" "$MULTI_CARD_ID" 200
give_copies "$M_ACCEPTOR1_ID" "$PAY_CARD_ID" 10
give_copies "$M_ACCEPTOR2_ID" "$PAY_CARD_ID" 10
SM4_OFFER="$(create_offer ta-conc-m-big 200 10)"
[[ -n "$SM4_OFFER" ]] || fail "S-M4 setup offer failed"
RM4="$(rid)"
PGAPPNAME=sm4-first "${PSQL[@]}" >"$TMP_DIR/sm4-first" 2>"$TMP_DIR/sm4-first.err" <<SQL &
BEGIN;
SELECT clock_timestamp() AS started \gset
SELECT public.accept_trade_offer('ta-conc-m-acceptor1', '$SM4_OFFER'::uuid, '$RM4'::uuid, 10::smallint, 200::smallint)->>'success';
SELECT round(extract(epoch FROM clock_timestamp() - :'started'::timestamptz) * 1000);
SELECT pg_sleep(1.5);
COMMIT;
SQL
FIRST_PID=$!
wait_until "$(sleeping sm4-first)"
SM4_RESULT="$("${PSQL[@]}" -c "SELECT public.accept_trade_offer('ta-conc-m-acceptor2', '$SM4_OFFER'::uuid, '$(rid)'::uuid, 10::smallint, 200::smallint)->>'error'")"
wait "$FIRST_PID"
[[ "$(head -1 "$TMP_DIR/sm4-first")" == "true" ]] || fail "S-M4 first accept failed: $(cat "$TMP_DIR/sm4-first" "$TMP_DIR/sm4-first.err")"
[[ "$SM4_RESULT" == "OFFER_NOT_OPEN" ]] || fail "S-M4 expected OFFER_NOT_OPEN, got $SM4_RESULT"
SM4_STATE="$("${PSQL[@]}" -c "
  SELECT (SELECT count(*) FROM public.user_cards WHERE user_id = '$M_ACCEPTOR1_ID' AND card_id = '$MULTI_CARD_ID')
    || '|' || (SELECT count(*) FROM public.user_cards WHERE user_id = '$M_BIG_OFFERER_ID' AND card_id = '$PAY_CARD_ID')
    || '|' || (SELECT count(*) FROM public.user_cards WHERE user_id = '$M_ACCEPTOR2_ID' AND card_id = '$PAY_CARD_ID')")"
[[ "$SM4_STATE" == "200|10|10" ]] || fail "S-M4 unexpected state: $SM4_STATE"
assert_no_double_hold S-M4

echo "multi-copy concurrency: 200:10 accept took $(sed -n 2p "$TMP_DIR/sm4-first") ms"
DEADLOCKS="$(cat "$TMP_DIR"/sm[234]*.err | grep -c "deadlock detected" || true)"
echo "multi-copy concurrency: 40P01 (deadlock detected) count in S-M2..S-M4 = $DEADLOCKS"

echo "trade-auction concurrency checks passed"
