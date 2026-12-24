-- migration-transaction: required
-- migration-providers: planetscale

-- 公式交換所: 交換ルールごとに「受け取りカードをモザイク表示」を選べるようにする。
-- 設計の正本: tasks/plans/card-exchange-shop.md §0.1 の D6(変更履歴)、§4.1。
--
-- card_exchange_rules に mosaic_output boolean NOT NULL DEFAULT false を追加するだけの
-- 加法的変更。既定は false(従来どおり元画像を表示する)なので、旧アプリはこの列を
-- 読まず、INSERT でも列を省略して既定値が入る。旧アプリの UPDATE はこの列を触らない
-- ので、既存ルールの設定も失われない。したがって DB 先行で安全で、app-first ヘッダーは
-- 付けない(docs/QA.md「migrationとアプリの適用順序」)。
--
-- 既存テーブルへの ALTER TABLE(ACCESS EXCLUSIVE ロック)を行うため、長いトランザクションの
-- 後ろで DDL が待ち、後続の通常の読み書きが全部並ぶのを避ける。5秒で諦めて migration
-- ごと失敗させ、再実行に任せる(20261211000000_trade_multi_copy_listing.sql と同じ方針)。
SET LOCAL lock_timeout = '5s';

-- DEFAULT 付き NOT NULL の ADD COLUMN は PostgreSQL 11 以降テーブルを書き換えない
-- (既存行は既定値 false として読める)。既存の交換 RPC・トリガー・partial UNIQUE は
-- この列を参照しないので、交換の挙動は変わらない。
ALTER TABLE public.card_exchange_rules
  ADD COLUMN mosaic_output boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.card_exchange_rules.mosaic_output IS
  'true のとき、このルールの受け取りカードを、そのカードを1枚も持っていない視聴者にだけモザイク表示する。カード名は表示し、未所持の視聴者へは元画像 URL を送らない。交換所以外の表示(コレクションの未所持カード公開設定など)には影響しない。設計は tasks/plans/card-exchange-shop.md D6。';
