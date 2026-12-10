#!/usr/bin/env bash
set -euo pipefail

# 公式交換所(20261210000000_add_card_exchange_shop.sql): 2接続の並行実行でしか
# 再現できない不変条件を、実際の PostgreSQL 17 で検証する
# (設計 tasks/plans/card-exchange-shop.md §8)。
#
# 各シナリオは「接続1がトランザクションを開いたままロックを持って待つ → 接続2が
# 同じロックを必要とする操作を始めてブロックされる → 接続1が COMMIT → 接続2が続行」と
# いう順序で組む。順序は固定の sleep ではなく pg_stat_activity のポーリングで作る
# (trade-auction-concurrency.sh と同じ方式)。接続2がブロックされなければ
# wait_until がタイムアウトして失敗するので、「直列化されること」自体も検証になる。
#
#   S1  同じ requestId の同時2本 → 成功1 + リプレイ1
#   S2  2本の保存が循環の両辺を同時に INSERT → 後の方が EXCHANGE_RULE_CYCLE
#   S3  2本の保存が 100 本目と 101 本目を同時に INSERT → 後の方が EXCHANGE_RULE_LIMIT
#   S4  交換 → 保存: 保存は交換の確定を待ち、交換は保存前のルールで成立する
#   S5  保存 → 交換: 交換は保存の確定を待ち、RULE_CHANGED
#   S6  出品 → 交換(コピー1枚): NOT_ENOUGH_COPIES
#   S7  出品 → 交換(コピー2枚): 出品されていない方で成立
#   S8  交換 → 出品: 交換が成立し、残った出品は応諾時に OFFER_INVALID で cancelled
#   S9  交換 → ガチャ(発行上限1の受け取りカード): ガチャは limit_reached
#   S10 ガチャ → 交換(同上): OUTPUT_SOLD_OUT
#   S11 交換 → 受け取りカード X の削除 / S12 逆順(交換は RULE_NOT_FOUND)
#   S13 交換 → 入力カード A の削除     / S14 逆順(交換は RULE_NOT_FOUND)
#   S15 交換 → レアリティ別の入力 c の削除 / S16 逆順(交換は NOT_ENOUGH_COPIES)
#   S17 レアリティ別の入力の削除と交換を、順序を固定せずに同時実行する。c の cards 行は
#       ロックしないので 40P01 がありうる(設計 §4.3)。どの結果でもコピー数・
#       card_owner_stats・履歴が矛盾しないことを確かめる。
#
# すべての psql に statement_timeout / lock_timeout を付け、想定外のロック待ちで
# CI が止まらないようにする。一時ファイルと投入データは trap で削除する
# (後続の fixture / integration suite と同じ DB を共有するため)。

readonly DB_HOST="${PGHOST:-127.0.0.1}"
readonly DB_PORT="${PGPORT:-5432}"
readonly DB_USER="${PGUSER:-postgres}"
readonly DB_NAME="${PGDATABASE:-postgres}"
export PGOPTIONS="-c statement_timeout=20000 -c lock_timeout=15000"
readonly PSQL=(psql -X -qAt -v ON_ERROR_STOP=1 \
  -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME")

# 接続1がロックを持ち続ける秒数。接続2の psql 起動とポーリングより十分長くする。
readonly HOLD_SECONDS=3

TMP_DIR="$(mktemp -d)"
cleanup() {
  # 失敗で抜けた場合に残るバックグラウンドの psql は statement_timeout で終わる。
  wait 2>/dev/null || true
  "${PSQL[@]}" >/dev/null 2>&1 <<SQL || true
DELETE FROM public.trade_offers WHERE offerer_user_id IN (SELECT id FROM public.users WHERE twitch_user_id LIKE 'cx-conc-%');
DELETE FROM public.user_cards WHERE user_id IN (SELECT id FROM public.users WHERE twitch_user_id LIKE 'cx-conc-%');
DELETE FROM public.streamers WHERE twitch_user_id LIKE 'cx-conc-%';
DELETE FROM public.users WHERE twitch_user_id LIKE 'cx-conc-%';
SQL
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

fail() {
  echo "card-exchange concurrency: $*" >&2
  exit 1
}

q() {
  "${PSQL[@]}" -c "$1"
}

expect_eq() {
  # $1 ラベル、$2 実際の値、$3 期待値
  [[ "$2" == "$3" ]] || fail "$1: expected '$3', got '$2'"
}

# 条件($1: SQL の boolean 式)が真になるまで最大10秒ポーリングする。
wait_until() {
  local _
  for _ in $(seq 1 100); do
    if [[ "$(q "SELECT ($1)")" == "t" ]]; then
      return 0
    fi
    sleep 0.1
  done
  fail "timed out waiting for: $1"
}

# application_name = $1 の接続が pg_sleep 中(= それより前の文のロックを保持中)か。
sleeping() {
  echo "EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$1' AND state = 'active' AND wait_event = 'PgSleep')"
}

# application_name = $1 の接続がロック(行ロック・advisory lock)待ちか。
blocked() {
  echo "EXISTS (SELECT 1 FROM pg_stat_activity WHERE application_name = '$1' AND wait_event_type = 'Lock')"
}

# 接続1: $2 の SQL を実行し、トランザクションを開いたまま待つ。ロック取得まで戻らない。
hold() {
  local name="$1" statements="$2"
  PGAPPNAME="$name-first" "${PSQL[@]}" >"$TMP_DIR/$name-first" <<SQL &
BEGIN;
$statements
SELECT pg_sleep($HOLD_SECONDS);
COMMIT;
SQL
  FIRST_PID=$!
  wait_until "$(sleeping "$name-first")"
}

# 接続2: $2 の SQL を実行し、ロック待ちに入ったことを確認してから両方の完了を待つ。
# 接続2の失敗(期待するエラー)は呼び出し側が出力($TMP_DIR/<name>-second)で判定する。
contend() {
  local name="$1" statement="$2" second_pid
  PGAPPNAME="$name-second" "${PSQL[@]}" -c "$statement" >"$TMP_DIR/$name-second" 2>&1 &
  second_pid=$!
  wait_until "$(blocked "$name-second")"
  wait "$FIRST_PID" || fail "$name first connection failed: $(cat "$TMP_DIR/$name-first")"
  wait "$second_pid" || true
}

first_output() {
  head -1 "$TMP_DIR/$1-first"
}

second_output() {
  cat "$TMP_DIR/$1-second"
}

new_id() {
  q "SELECT gen_random_uuid()"
}

new_streamer() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.streamers (id, twitch_user_id, twitch_username, twitch_display_name, trade_enabled)
     VALUES ('$id', 'cx-conc-ch-$id', 'cx-conc-ch-$id', 'CX Conc', true)" >/dev/null
  echo "$id"
}

# $1 配信者、$2 レアリティ、$3 発行上限(省略時 NULL)
new_card() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.cards (id, streamer_id, name, rarity, drop_rate, is_active, max_issuance_count)
     VALUES ('$id', '$1', 'CX Conc', '${2:-common}', 0.1, true, ${3:-NULL})" >/dev/null
  echo "$id"
}

# 利用者を作って id を返す。twitch id は "cx-conc-<id>"。
new_viewer() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.users (id, twitch_user_id, twitch_username, twitch_display_name)
     VALUES ('$id', 'cx-conc-$id', 'cx-conc-$id', 'CX Conc')" >/dev/null
  echo "$id"
}

# $1 利用者、$2 カード、$3 何秒前に入手したか
give_copy() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.user_cards (id, user_id, card_id, obtained_at)
     VALUES ('$id', '$1', '$2', now() - make_interval(secs => ${3:-60}))" >/dev/null
  echo "$id"
}

copies() {
  q "SELECT count(*) FROM public.user_cards WHERE user_id = '$1' AND card_id = '$2'"
}

history_count() {
  q "SELECT count(*) FROM public.card_exchange_transactions WHERE user_id = '$1'"
}

# カード個別ルール A×1 → X×1 を作る。$1 配信者、$2 入力 A、$3 受け取り X
new_card_rule() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.card_exchange_rules (id, streamer_id, rule_type, input_card_id, input_quantity, output_card_id, output_quantity)
     VALUES ('$id', '$1', 'card', '$2', 1, '$3', 1)" >/dev/null
  echo "$id"
}

# 交換を1回呼び、結果を OK / REPLAY / エラーコードの1語にする SQL。
outcome_of() {
  echo "WITH s AS MATERIALIZED (SELECT $1 AS r)
    SELECT coalesce(r->>'error', CASE WHEN (r->>'idempotentReplay')::boolean THEN 'REPLAY' ELSE 'OK' END) FROM s;"
}

# $1 利用者、$2 ルール、$3 入力 A、$4 受け取り X、$5 requestId、$6 expected の入力枚数
card_exchange() {
  local n="${6:-1}"
  outcome_of "public.execute_card_exchange('cx-conc-$1', '$2'::uuid, 'card', NULL, '$3'::uuid,
    $n::smallint, '$4'::uuid, 1::smallint, ARRAY['$3'::uuid], ARRAY[$n]::smallint[], '$5'::uuid)"
}

# レアリティ別ルール R×1 → X×1 で c を1枚出す。$1 利用者、$2 ルール、$3 R、$4 c、$5 X
rarity_exchange() {
  outcome_of "public.execute_card_exchange('cx-conc-$1', '$2'::uuid, 'rarity', '$3', NULL,
    1::smallint, '$5'::uuid, 1::smallint, ARRAY['$4'::uuid], ARRAY[1]::smallint[], gen_random_uuid())"
}

# $1 配信者、$2 レアリティ R、$3 受け取り X
new_rarity_rule() {
  local id
  id="$(new_id)"
  q "INSERT INTO public.card_exchange_rules (id, streamer_id, rule_type, input_rarity, input_quantity, output_card_id, output_quantity)
     VALUES ('$id', '$1', 'rarity', '$2', 1, '$3', 1)" >/dev/null
  echo "$id"
}

# $1 出品者、$2 コピー、$3 出品カード、$4 求めるカード、$5 配信者、$6 offer id
offer_sql() {
  echo "INSERT INTO public.trade_offers (
    id, offerer_user_id, offered_user_card_id, offered_card_id, offered_streamer_id,
    wanted_card_id, wanted_streamer_id, offered_card_snapshot, wanted_card_snapshot
  ) VALUES (
    '$6', '$1', '$2', '$3', '$5', '$4', '$5',
    '{\"name\": \"a\", \"rarity\": \"common\", \"imageUrl\": null}'::jsonb,
    '{\"name\": \"b\", \"rarity\": \"common\", \"imageUrl\": null}'::jsonb
  );"
}

# $1 event id、$2 視聴者の twitch id、$3 カード、$4 配信者
gacha_sql() {
  echo "SELECT public.execute_gacha_transaction_with_chat_outbox(
    '$1', '$2', '$2', '$3'::uuid, '$4'::uuid, 100, NULL, NULL, 1, 1, NULL)->>'limit_reached';"
}

# card_owner_stats が user_cards の実数と食い違う (利用者, カード) の数。
stats_mismatches() {
  q "WITH actual AS (
       SELECT card_id, count(*)::int AS n FROM public.user_cards WHERE user_id = '$1' GROUP BY card_id
     ), cached AS (
       SELECT card_id, owned_count AS n FROM public.card_owner_stats WHERE user_twitch_id = 'cx-conc-$1'
     )
     SELECT count(*) FROM actual FULL JOIN cached USING (card_id) WHERE actual.n IS DISTINCT FROM cached.n"
}

# カード個別の交換に使う一式を作る。結果は STREAMER / A / X / RULE / VIEWER に入る。
# $1 は A の所持枚数。
setup_card_scenario() {
  local i
  STREAMER="$(new_streamer)"
  A="$(new_card "$STREAMER")"
  X="$(new_card "$STREAMER" rare)"
  RULE="$(new_card_rule "$STREAMER" "$A" "$X")"
  VIEWER="$(new_viewer)"
  # seq は使わない: 0 枚のとき BSD seq(macOS)は "1 0" を出力する。
  for ((i = 1; i <= $1; i++)); do
    give_copy "$VIEWER" "$A" "$((100 - i))" >/dev/null
  done
}

# ---------------------------------------------------------------------------
# S1 同じ requestId の同時2本
# ---------------------------------------------------------------------------
setup_card_scenario 2
REQUEST="$(new_id)"
hold s1 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$REQUEST")"
contend s1 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$REQUEST")"
expect_eq "S1 first" "$(first_output s1)" OK
expect_eq "S1 second" "$(second_output s1)" REPLAY
expect_eq "S1 state" "$(copies "$VIEWER" "$A")|$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "1|1|1"

# ---------------------------------------------------------------------------
# S2 循環の両辺(A → B と B → A)を同時に保存
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
A="$(new_card "$STREAMER")"
B="$(new_card "$STREAMER")"
hold s2 "INSERT INTO public.card_exchange_rules (streamer_id, rule_type, input_card_id, input_quantity, output_card_id, output_quantity)
  VALUES ('$STREAMER', 'card', '$A', 1, '$B', 1);"
contend s2 "INSERT INTO public.card_exchange_rules (streamer_id, rule_type, input_card_id, input_quantity, output_card_id, output_quantity)
  VALUES ('$STREAMER', 'card', '$B', 1, '$A', 1)"
[[ "$(second_output s2)" == *EXCHANGE_RULE_CYCLE* ]] || fail "S2 expected EXCHANGE_RULE_CYCLE, got: $(second_output s2)"
expect_eq "S2 rules" "$(q "SELECT string_agg(input_card_id::text, ',') FROM public.card_exchange_rules WHERE streamer_id = '$STREAMER'")" "$A"

# ---------------------------------------------------------------------------
# S3 100 本目と 101 本目を同時に保存
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
X="$(new_card "$STREAMER" rare)"
q "INSERT INTO public.card_exchange_rules (streamer_id, rule_type, input_rarity, input_quantity, output_card_id, output_quantity)
   SELECT '$STREAMER', 'rarity', 'r' || i, 1, '$X', 1 FROM generate_series(1, 99) AS i" >/dev/null
hold s3 "INSERT INTO public.card_exchange_rules (streamer_id, rule_type, input_rarity, input_quantity, output_card_id, output_quantity)
  VALUES ('$STREAMER', 'rarity', 'r100', 1, '$X', 1);"
contend s3 "INSERT INTO public.card_exchange_rules (streamer_id, rule_type, input_rarity, input_quantity, output_card_id, output_quantity)
  VALUES ('$STREAMER', 'rarity', 'r101', 1, '$X', 1)"
[[ "$(second_output s3)" == *EXCHANGE_RULE_LIMIT* ]] || fail "S3 expected EXCHANGE_RULE_LIMIT, got: $(second_output s3)"
expect_eq "S3 count" "$(q "SELECT count(*) FROM public.card_exchange_rules WHERE streamer_id = '$STREAMER'")" 100

# ---------------------------------------------------------------------------
# S4 交換が先: 保存は交換の確定を待つ
# ---------------------------------------------------------------------------
setup_card_scenario 1
hold s4 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
contend s4 "UPDATE public.card_exchange_rules SET input_quantity = 2 WHERE id = '$RULE'"
expect_eq "S4 exchange (old rate)" "$(first_output s4)" OK
expect_eq "S4 save" "$(second_output s4)" ""
expect_eq "S4 state" "$(copies "$VIEWER" "$X")|$(q "SELECT input_quantity FROM public.card_exchange_rules WHERE id = '$RULE'")" "1|2"

# ---------------------------------------------------------------------------
# S5 保存が先: 交換は保存の確定を待って RULE_CHANGED
# ---------------------------------------------------------------------------
setup_card_scenario 2
hold s5 "UPDATE public.card_exchange_rules SET input_quantity = 2 WHERE id = '$RULE';"
contend s5 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S5 exchange" "$(second_output s5)" RULE_CHANGED
expect_eq "S5 state" "$(copies "$VIEWER" "$A")|$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "2|0|0"

# ---------------------------------------------------------------------------
# S6 出品が先(コピー1枚): 交換はそのコピーを数えない
# ---------------------------------------------------------------------------
setup_card_scenario 0
COPY="$(give_copy "$VIEWER" "$A")"
hold s6 "$(offer_sql "$VIEWER" "$COPY" "$A" "$X" "$STREAMER" "$(new_id)")"
contend s6 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S6 exchange" "$(second_output s6)" NOT_ENOUGH_COPIES
expect_eq "S6 state" "$(copies "$VIEWER" "$A")|$(copies "$VIEWER" "$X")" "1|0"

# ---------------------------------------------------------------------------
# S7 出品が先(コピー2枚): 出品されていない方で成立する
#   交換は新しいコピーから消すので、新しい方を出品して「飛ばされる」ことを確かめる。
# ---------------------------------------------------------------------------
setup_card_scenario 0
OLD_COPY="$(give_copy "$VIEWER" "$A" 600)"
NEW_COPY="$(give_copy "$VIEWER" "$A" 60)"
hold s7 "$(offer_sql "$VIEWER" "$NEW_COPY" "$A" "$X" "$STREAMER" "$(new_id)")"
contend s7 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S7 exchange" "$(second_output s7)" OK
expect_eq "S7 remaining copy" "$(q "SELECT id FROM public.user_cards WHERE user_id = '$VIEWER' AND card_id = '$A'")" "$NEW_COPY"
expect_eq "S7 consumed copy" "$(q "SELECT consumed_user_card_ids[1] FROM public.card_exchange_transactions WHERE user_id = '$VIEWER'")" "$OLD_COPY"

# ---------------------------------------------------------------------------
# S8 交換が先: 交換は成立し、消えたコピーの出品が残る(設計 §4.3 の残るリスク)。
#   応諾しようとした時点で OFFER_INVALID になり cancelled される。
# ---------------------------------------------------------------------------
setup_card_scenario 0
COPY="$(give_copy "$VIEWER" "$A")"
ACCEPTOR="$(new_viewer)"
give_copy "$ACCEPTOR" "$X" >/dev/null
OFFER="$(new_id)"
hold s8 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
contend s8 "$(offer_sql "$VIEWER" "$COPY" "$A" "$X" "$STREAMER" "$OFFER")"
expect_eq "S8 exchange" "$(first_output s8)" OK
expect_eq "S8 listing insert" "$(second_output s8)" ""
expect_eq "S8 accept" "$(q "SELECT public.accept_trade_offer('cx-conc-$ACCEPTOR', '$OFFER'::uuid, gen_random_uuid(), 1::smallint)->>'error'")" OFFER_INVALID
expect_eq "S8 offer" "$(q "SELECT status FROM public.trade_offers WHERE id = '$OFFER'")" cancelled
expect_eq "S8 acceptor keeps the payment" "$(copies "$ACCEPTOR" "$X")" 1

# ---------------------------------------------------------------------------
# S9 交換 → ガチャ(発行上限1の受け取りカード)
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
A="$(new_card "$STREAMER")"
X="$(new_card "$STREAMER" rare 1)"
RULE="$(new_card_rule "$STREAMER" "$A" "$X")"
VIEWER="$(new_viewer)"
give_copy "$VIEWER" "$A" >/dev/null
DRAWER="$(new_viewer)"
hold s9 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
contend s9 "$(gacha_sql "cx-conc-ev-s9-$X" "cx-conc-$DRAWER" "$X" "$STREAMER")"
expect_eq "S9 exchange" "$(first_output s9)" OK
expect_eq "S9 gacha limit_reached" "$(second_output s9)" true
expect_eq "S9 issued" "$(q "SELECT count(*) FROM public.user_cards WHERE card_id = '$X'")" 1

# ---------------------------------------------------------------------------
# S10 ガチャ → 交換(発行上限1の受け取りカード)
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
A="$(new_card "$STREAMER")"
X="$(new_card "$STREAMER" rare 1)"
RULE="$(new_card_rule "$STREAMER" "$A" "$X")"
VIEWER="$(new_viewer)"
give_copy "$VIEWER" "$A" >/dev/null
DRAWER="$(new_viewer)"
hold s10 "$(gacha_sql "cx-conc-ev-s10-$X" "cx-conc-$DRAWER" "$X" "$STREAMER")"
contend s10 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S10 gacha limit_reached" "$(first_output s10)" false
expect_eq "S10 exchange" "$(second_output s10)" OUTPUT_SOLD_OUT
expect_eq "S10 state" "$(q "SELECT count(*) FROM public.user_cards WHERE card_id = '$X'")|$(copies "$VIEWER" "$A")" "1|1"

# ---------------------------------------------------------------------------
# S11 交換 → 受け取りカード X の削除(デッドロックせず、削除が後で確定する)
# ---------------------------------------------------------------------------
setup_card_scenario 2
hold s11 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
contend s11 "DELETE FROM public.cards WHERE id = '$X'"
expect_eq "S11 exchange" "$(first_output s11)" OK
expect_eq "S11 delete" "$(second_output s11)" ""
expect_eq "S11 state" "$(copies "$VIEWER" "$A")|$(copies "$VIEWER" "$X")|$(q "SELECT count(*) FROM public.card_exchange_transactions WHERE user_id = '$VIEWER' AND output_card_id IS NULL AND rule_id IS NULL")" "1|0|1"
expect_eq "S11 stats" "$(stats_mismatches "$VIEWER")" 0

# ---------------------------------------------------------------------------
# S12 受け取りカード X の削除 → 交換
# ---------------------------------------------------------------------------
setup_card_scenario 2
hold s12 "DELETE FROM public.cards WHERE id = '$X';"
contend s12 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S12 exchange" "$(second_output s12)" RULE_NOT_FOUND
expect_eq "S12 state" "$(copies "$VIEWER" "$A")|$(history_count "$VIEWER")" "2|0"

# ---------------------------------------------------------------------------
# S13 交換 → 入力カード A の削除
# ---------------------------------------------------------------------------
setup_card_scenario 2
hold s13 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
contend s13 "DELETE FROM public.cards WHERE id = '$A'"
expect_eq "S13 exchange" "$(first_output s13)" OK
expect_eq "S13 delete" "$(second_output s13)" ""
expect_eq "S13 state" "$(copies "$VIEWER" "$A")|$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "0|1|1"
expect_eq "S13 stats" "$(stats_mismatches "$VIEWER")" 0

# ---------------------------------------------------------------------------
# S14 入力カード A の削除 → 交換
# ---------------------------------------------------------------------------
setup_card_scenario 2
hold s14 "DELETE FROM public.cards WHERE id = '$A';"
contend s14 "$(card_exchange "$VIEWER" "$RULE" "$A" "$X" "$(new_id)")"
expect_eq "S14 exchange" "$(second_output s14)" RULE_NOT_FOUND
expect_eq "S14 state" "$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "0|0"
expect_eq "S14 stats" "$(stats_mismatches "$VIEWER")" 0

# ---------------------------------------------------------------------------
# S15 交換 → レアリティ別の入力カード c の削除
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
C="$(new_card "$STREAMER")"
X="$(new_card "$STREAMER" rare)"
RULE="$(new_rarity_rule "$STREAMER" common "$X")"
VIEWER="$(new_viewer)"
give_copy "$VIEWER" "$C" >/dev/null
give_copy "$VIEWER" "$C" >/dev/null
hold s15 "$(rarity_exchange "$VIEWER" "$RULE" common "$C" "$X")"
contend s15 "DELETE FROM public.cards WHERE id = '$C'"
expect_eq "S15 exchange" "$(first_output s15)" OK
expect_eq "S15 delete" "$(second_output s15)" ""
expect_eq "S15 state" "$(copies "$VIEWER" "$C")|$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "0|1|1"
expect_eq "S15 stats" "$(stats_mismatches "$VIEWER")" 0

# ---------------------------------------------------------------------------
# S16 レアリティ別の入力カード c の削除 → 交換
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
C="$(new_card "$STREAMER")"
X="$(new_card "$STREAMER" rare)"
RULE="$(new_rarity_rule "$STREAMER" common "$X")"
VIEWER="$(new_viewer)"
give_copy "$VIEWER" "$C" >/dev/null
hold s16 "DELETE FROM public.cards WHERE id = '$C';"
contend s16 "$(rarity_exchange "$VIEWER" "$RULE" common "$C" "$X")"
expect_eq "S16 exchange" "$(second_output s16)" NOT_ENOUGH_COPIES
expect_eq "S16 state" "$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" "0|0"
expect_eq "S16 stats" "$(stats_mismatches "$VIEWER")" 0

# ---------------------------------------------------------------------------
# S17 レアリティ別の入力の削除と交換を同時に(順序は固定しない)
# ---------------------------------------------------------------------------
STREAMER="$(new_streamer)"
X="$(new_card "$STREAMER" rare)"
RULE="$(new_rarity_rule "$STREAMER" common "$X")"
for round in $(seq 1 10); do
  C="$(new_card "$STREAMER")"
  VIEWER="$(new_viewer)"
  for _ in 1 2 3; do
    give_copy "$VIEWER" "$C" >/dev/null
  done
  "${PSQL[@]}" -c "$(rarity_exchange "$VIEWER" "$RULE" common "$C" "$X")" >"$TMP_DIR/s17-exchange" 2>&1 &
  EXCHANGE_PID=$!
  "${PSQL[@]}" -c "DELETE FROM public.cards WHERE id = '$C'" >"$TMP_DIR/s17-delete" 2>&1 &
  DELETE_PID=$!
  wait "$EXCHANGE_PID" || true
  wait "$DELETE_PID" || true
  EXCHANGE_OUT="$(cat "$TMP_DIR/s17-exchange")"
  DELETE_OUT="$(cat "$TMP_DIR/s17-delete")"
  case "$EXCHANGE_OUT" in
    OK) EXCHANGED=1 ;;
    NOT_ENOUGH_COPIES | INVALID_SELECTION | *"deadlock detected"*) EXCHANGED=0 ;;
    *) fail "S17 round $round unexpected exchange result: $EXCHANGE_OUT" ;;
  esac
  case "$DELETE_OUT" in
    "") EXPECTED_C=0 ;;
    # 削除が中断された場合、c のコピーは交換で減った分を除いて残る。
    *"deadlock detected"*) EXPECTED_C=$((3 - EXCHANGED)) ;;
    *) fail "S17 round $round unexpected delete result: $DELETE_OUT" ;;
  esac
  expect_eq "S17 round $round (exchange: $EXCHANGE_OUT, delete: ${DELETE_OUT:-ok}) copies of c|x|history" \
    "$(copies "$VIEWER" "$C")|$(copies "$VIEWER" "$X")|$(history_count "$VIEWER")" \
    "$EXPECTED_C|$EXCHANGED|$EXCHANGED"
  expect_eq "S17 round $round stats" "$(stats_mismatches "$VIEWER")" 0
done

echo "card-exchange concurrency checks passed"
