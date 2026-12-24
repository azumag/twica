-- migration-transaction: required
-- migration-providers: planetscale

-- 公式交換所: 交換ルールごとに「交換に出すカードをモザイク表示」を選べるようにする。
-- 設計の正本: tasks/plans/card-exchange-shop.md §0.1 の D6(変更履歴)、§4.1。
--
-- card_exchange_rules に mosaic_input boolean NOT NULL DEFAULT false を追加し、
-- レアリティ別ルール(rule_type='rarity')では true を許さない CHECK を付ける。
-- mosaic_output(受け取りカード、20261224000000_card_exchange_mosaic.sql)とは独立した
-- 設定で、どちらか一方だけを ON にできる。
--
-- 加法的変更。既定は false なので、旧アプリはこの列を読まず、INSERT でも列を省略して
-- 既定値が入る。旧アプリの UPDATE はこの列を触らないため、既存ルールの設定も失われない
-- (旧アプリが作るレアリティ別ルールも既定値 false で CHECK を満たす)。したがって DB 先行で
-- 安全で、app-first ヘッダーは付けない(docs/QA.md「migrationとアプリの適用順序」)。
--
-- 既存テーブルへの ALTER TABLE(ACCESS EXCLUSIVE ロック)を行うため、長いトランザクションの
-- 後ろで DDL が待ち、後続の通常の読み書きが全部並ぶのを避ける。5秒で諦めて migration
-- ごと失敗させ、再実行に任せる(20261211000000_trade_multi_copy_listing.sql と同じ方針)。
SET LOCAL lock_timeout = '5s';

-- DEFAULT 付き NOT NULL の ADD COLUMN は PostgreSQL 11 以降テーブルを書き換えない
-- (既存行は既定値 false として読める)。追加する CHECK は既存行も検証するが、既存行は
-- すべて mosaic_input=false なので必ず通る。ルールは配信者あたり最大100件なので走査は軽い。
-- CHECK は「カード個別ルール(rule_type='card')でだけ true を許す」という仕様
-- (レアリティ別ルールには入力カードが無い)を DB 側でも保証する最後の砦。
ALTER TABLE public.card_exchange_rules
  ADD COLUMN mosaic_input boolean NOT NULL DEFAULT false;

ALTER TABLE public.card_exchange_rules
  ADD CONSTRAINT card_exchange_rules_mosaic_input_card_only
    CHECK (rule_type = 'card' OR NOT mosaic_input);

COMMENT ON COLUMN public.card_exchange_rules.mosaic_input IS
  'true のとき、このルールで交換に出すカード(ルールが rule_type=''card'' のときの input_card_id)を、そのカードを1枚も持っていない視聴者にだけモザイク表示する。card ルール限定(レアリティ別ルールでは CHECK で false を強制)。受け取り側の mosaic_output とは独立。設計は tasks/plans/card-exchange-shop.md D6。';
