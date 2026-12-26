// =============================================================================
// Drizzle ORM スキーマ定義（PlanetScale PostgreSQLスキーマへの型付け）
// =============================================================================
//
// このファイルは既存DBスキーマへの型付けであり、drizzle-kitによるmigration生成には
// 使用しない。`supabase/migrations` は歴史的なディレクトリ名を維持した共通DDL正本で、
// `scripts/db-migrate.js --provider=planetscale` がPlanetScaleへ適用する。
//
// 設計方針（実行時クエリの正確性 = 列名・PG 型・NULL 制約・デフォルト値 が唯一の品質基準）:
// - 列プロパティ名は DB 列名そのまま（snake_case）。既存コードが PostgREST の
//   snake_case 応答形状に依存しているため、select 結果をそのまま既存 JSON 形状として
//   使えるようにする（camelCase 変換はしない）。
// - timestamptz / timestamp 列は mode: 'string'。PostgREST が文字列を返す挙動と
//   互換にするため（Date 変換はアプリ層で行わない）。
// - numeric 列は mode: 'number'。PostgREST は JSON number を返すため。
// - bigint 列は mode: 'number'。対象列（バイト数・ポイント合計）は
//   Number.MAX_SAFE_INTEGER を実運用上超えないため。
// - jsonb 列は .$type<...>() で src/types/database.ts の対応 TS 型を指定。
// - NOT NULL / DEFAULT は migration の DDL に忠実（database.ts と食い違う場合は
//   DDL を正とする。相違点はファイル末尾のコメントブロックに列挙）。
// - 外部キー参照・インデックス・CHECK 制約は定義しない（実 DB 側が正であり、
//   クエリの型付けには不要。ファイルの肥大を避ける）。
// - GENERATED ALWAYS AS 列は .generatedAlwaysAs() で定義し、insert 対象外である
//   ことが型で分かるようにする。
// =============================================================================

import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core'
import type { Json } from '@/types/database'

// -----------------------------------------------------------------------------
// streamers（配信者）
// 根拠: 00001 初版, 00007 gacha_sound_*, 00009 chat_announcement_*,
//       00025 rarity_weights, 00035 show_unowned_*, 00042 raid_gacha_active_until,
//       00043 raid_gacha_draw_count, 00044 chat_announcement_multi_*,
//       00049 custom_rarities, 00061 channel_point_collection_name,
//       00062 card_pack_names, 00063 default_card_pack_name,
//       00065 rarity_weights_scope / pack_rarity_weights, 00066 gacha_sound_rules,
//       20260817100000 trade_enabled / cross_channel_trade_enabled (#722)
//       20261117120000 trade_unowned_card_names_visible (#2070)
//       20261122120000 show_unowned_card_name / show_unowned_card_image /
//                      show_unowned_card_description (#2070 フォローアップ)
//       20261221120000 locale（チャット通知の表示言語。本体定義には追加しない）
// -----------------------------------------------------------------------------
// 列定義を関数にしているのは、Issue #1994 の channel_point_pack_names 列を持つ
// UPDATE 専用の拡張定義（streamersWithChannelPointPackNames）と列を共有するため。
// Drizzle の列ビルダーはテーブルごとに新しいインスタンスが必要なので、
// additionalGachaRewardBaseColumns / tradeOfferBaseColumns と同じく呼び出しごとに
// 新しいオブジェクトを返す。
const streamerBaseColumns = () => ({
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  twitch_user_id: text('twitch_user_id').notNull(),
  twitch_username: text('twitch_username').notNull(),
  twitch_display_name: text('twitch_display_name').notNull(),
  twitch_profile_image_url: text('twitch_profile_image_url'),
  channel_point_reward_id: text('channel_point_reward_id'),
  channel_point_reward_name: text('channel_point_reward_name'),
  // 00061: メイン報酬に紐付くカードパック名（NULL = 全カード対象）
  channel_point_collection_name: text('channel_point_collection_name'),
  // 00001: DDL に NOT NULL は無い（DEFAULT true のみ）
  is_active: boolean('is_active').default(true),
  // 00007
  gacha_sound_url: text('gacha_sound_url'),
  gacha_sound_enabled: boolean('gacha_sound_enabled').notNull().default(false),
  // 00066: 複数ガチャ効果音ルール（全体・レアリティ別・報酬別）
  gacha_sound_rules: jsonb('gacha_sound_rules').$type<Json>().notNull().default(sql`'[]'::jsonb`),
  // 00009
  chat_announcement_enabled: boolean('chat_announcement_enabled').notNull().default(false),
  chat_announcement_template: text('chat_announcement_template'),
  // 00044
  chat_announcement_multi_template: text('chat_announcement_multi_template'),
  chat_announcement_multi_show_cards: boolean('chat_announcement_multi_show_cards').notNull().default(true),
  // 00025: レアリティ名をキーにした目標確率マップ（0-100）。NULL 許容
  rarity_weights: jsonb('rarity_weights').$type<Record<string, number>>().default(sql`NULL`),
  // 00065: 'global' | 'per_pack'（CHECK 制約は DB 側で担保）
  rarity_weights_scope: text('rarity_weights_scope').notNull().default('global'),
  // 00065: パック名（または __default__）をキーにしたレアリティ別確率マップの上書き
  pack_rarity_weights: jsonb('pack_rarity_weights')
    .$type<Record<string, Record<string, number>>>()
    .default(sql`NULL`),
  // 00049: DB 型は text[] ではなく JSONB の文字列配列（database.ts では string[]）
  custom_rarities: jsonb('custom_rarities').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // Issue #1783: カスタムレアリティごとの表示スタイル（色/グラデーション/グロー/エフェクト）。
  // キーはレアリティ名、値は RarityStyle オブジェクト。未設定時は空オブジェクト。
  rarity_styles: jsonb('rarity_styles').$type<Record<string, import('@/lib/rarity-styles').RarityStyle>>().notNull().default(sql`'{}'::jsonb`),
  // 00062: 同上、JSONB の文字列配列
  card_pack_names: jsonb('card_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // 00063: デフォルト（未分類）パックの表示名オーバーライド
  default_card_pack_name: text('default_card_pack_name'),
  // 00035
  show_unowned_cards: boolean('show_unowned_cards').notNull().default(false),
  show_unowned_card_details: boolean('show_unowned_card_details').notNull().default(false),
  // 20261122120000 (#2070 フォローアップ): 未所持カードの項目別公開設定。
  // show_unowned_cards=true のときだけ有効で、名前・画像・説明を個別に公開する。
  // 旧 show_unowned_card_details は後続リリースまで残す。新アプリは3列の AND を
  // 旧列へミラー書込みし、旧アプリ・旧画面の「詳細公開」表示との互換を保つ
  // （部分公開を旧列 true として過大に公開しないため AND）。
  // HP/攻撃/防御/速度/スキルは設定対象外で未所持カードには常に出さない。
  // レアリティと表示番号は本設定に関係なく常に公開する。既定はすべて false。
  show_unowned_card_name: boolean('show_unowned_card_name').notNull().default(false),
  show_unowned_card_image: boolean('show_unowned_card_image').notNull().default(false),
  show_unowned_card_description: boolean('show_unowned_card_description').notNull().default(false),
  // 20260811000000: 配信掲載とランキング識別情報のオプトイン（両方OFF）
  publish_live_status: boolean('publish_live_status').notNull().default(false),
  publish_stats: boolean('publish_stats').notNull().default(false),
  // 20261015050000 (#934): 同志カードの名前つき視聴者ランキング公開オプトイン
  // （既定OFF・ユーザー向け設定UI無し。operator が明示的に有効化する）
  publish_card_ranking: boolean('publish_card_ranking').notNull().default(false),
  // 00042: デフォルト無し・NULL 許容
  raid_gacha_active_until: timestamp('raid_gacha_active_until', { withTimezone: true, mode: 'string' }),
  // 00043
  raid_gacha_draw_count: integer('raid_gacha_draw_count').notNull().default(0),
  // 20260817100000 (#722): トレード機能の配信者オプトイン（両方デフォルトOFF）
  trade_enabled: boolean('trade_enabled').notNull().default(false),
  cross_channel_trade_enabled: boolean('cross_channel_trade_enabled').notNull().default(false),
  // 20261117120000 (#2070): 未所持カードの名前とレアリティだけをトレードで公開する。
  // 設定としては C4b で廃止した（列は migration 履歴と旧アプリの読み取り互換のため残す）。
  // 現行アプリはこの列を書き込みも参照もしない。未所持カードの項目別公開は
  // show_unowned_card_name / _image / _description に一本化している。
  trade_unowned_card_names_visible: boolean('trade_unowned_card_names_visible')
    .notNull()
    .default(false),
  // 20261014120000 (#1765 フォローアップ): アルバム表示の並び (N×N) を
  // コレクション(パック)ごとに指定する JSONB マップ。
  // キー: __all__（すべてのパック / 個別指定が無いパックの既定）,
  //       __default__（未分類のデフォルトパック）, または実パック名。
  // 値: 1ページの N（ALBUM_GRID_SIZE_MIN..MAX。CHECK 制約は DB 側で担保）
  pack_album_grid_sizes: jsonb('pack_album_grid_sizes')
    .$type<Record<string, number>>()
    .default(sql`NULL`),
  // 20261014120000 (#1765 フォローアップ): コレクションページの初期表示。
  // 'grid'（従来のカード一覧、既定）| 'album'（アルバムで開く）
  collection_default_view: text('collection_default_view').notNull().default('grid'),
  // 20261015120000 (#1782): 被りカードの「所有枚数に応じた表示段階」のしきい値。
  // レアリティ名 → 厳密増加する所有枚数の配列（1..3 要素）。
  //   例: {"legendary": [2, 5]} = 2枚で1段階・5枚で2段階。
  // エントリが無いレアリティ／NULL（既定）は段階表示をしない（＝機能OFF）。
  // CHECK 制約は DB 側、アプリ側の検証は src/lib/duplicate-display-tiers.ts。
  duplicate_display_tiers: jsonb('duplicate_display_tiers')
    .$type<Record<string, number[]>>()
    .default(sql`NULL`),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

export const streamers = pgTable('streamers', streamerBaseColumns())

/**
 * 20261221120000: チャット通知ロケール列（locale）だけを扱う狭い定義。
 *
 * なぜ本体の streamerBaseColumns に locale を足さないか:
 *   Drizzle の `.insert(streamersTable)` は values に渡さなかった列もテーブル定義から
 *   列挙する。共有定義へ locale を追加すると、migration 未適用のデプロイ窓で
 *   Twitch 初回ログイン（src/app/api/auth/twitch/callback）や投票特典の配信者行作成が
 *   存在しない列を INSERT しようとして失敗し、配信者行が作られない。ロケールは
 *   読み書き専用のこの定義に閉じ込め、列欠落時は 42703 を検知して日本語既定へ倒す。
 *
 * locale は NULL = 未同期（読み取りは 'ja' として扱う）。明示的な言語切り替えや
 * ログイン時の Cookie 取り込みで 'ja' / 'en' が保存されたら、別ブラウザーの
 * 自動言語判定で上書きしない。
 */
export const streamerChatLocale = pgTable('streamers', {
  id: uuid('id').primaryKey(),
  twitch_user_id: text('twitch_user_id').notNull(),
  chat_announcement_enabled: boolean('chat_announcement_enabled').notNull().default(false),
  locale: text('locale'),
})

/**
 * 20261226120000: トレードでの未所持カードの見せ方（trade_unowned_display）だけを扱う狭い定義。
 * 本体へ足さない理由は streamerChatLocale と同じ（配信者行の INSERT が全列を列挙するため）。
 * NULL = コレクション公開設定（show_unowned_*）に従う。
 */
export const streamerTradeDisplay = pgTable('streamers', {
  id: uuid('id').primaryKey(),
  twitch_user_id: text('twitch_user_id').notNull(),
  show_unowned_cards: boolean('show_unowned_cards').notNull().default(false),
  show_unowned_card_name: boolean('show_unowned_card_name').notNull().default(false),
  show_unowned_card_image: boolean('show_unowned_card_image').notNull().default(false),
  show_unowned_card_description: boolean('show_unowned_card_description').notNull().default(false),
  trade_unowned_display: text('trade_unowned_display'),
})

/**
 * Issue #1994: streamers の全列 + channel_point_pack_names を持つ、**UPDATE 専用**の定義。
 *
 * なぜ必要か: Drizzle の `.set()` はテーブル定義にある列だけを SET 句へ描画し、定義に
 * 無いキーは黙って捨てる。本体定義（streamers）で channel_point_pack_names を渡しても
 * SQL に出ず、配列列が一度も書かれなかった（PR #1995 独立レビュー必須1）。一方、
 * 狭い定義（streamerChannelPointPackBindings）で UPDATE すると、今度は同じリクエストで
 * 送られた channel_point_reward_id などが SET から落ちる。設定 API は報酬 ID・名前・
 * パック割り当てを1リクエストで保存するため、全列を知っている定義で1本の UPDATE に
 * 閉じ込める必要がある（旧列ミラーと配列列を別 UPDATE に分けない理由は下の
 * streamerChannelPointPackBindings のコメント参照）。
 *
 * UPDATE は `.set()` に渡したキーだけを SET に出すので、この定義でも無関係な列は
 * SQL に現れない。設定 API は payload に channel_point_pack_names を含むときだけ
 * この定義を使い、含まないときは本体定義を使う（migration 未適用のデプロイ窓で、
 * パックと無関係の保存が 42703 にならないようにするため）。
 *
 * 禁止事項: `.insert()` / 無指定の `.select()` / 無指定の `.returning()` には使わない。
 * それらは定義の全列を列挙するため、デプロイ窓で 42703 になる（本体へ列を足さない
 * のと同じ理由）。migration 適用を本番・preview で確認したら本体へ一本化してよい。
 */
export const streamersWithChannelPointPackNames = pgTable('streamers', {
  ...streamerBaseColumns(),
  // 20261108120000: 選択全体（[] = 旧単一列を読む）。要素検証はアプリ層。
  channel_point_pack_names: jsonb('channel_point_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
})

// -----------------------------------------------------------------------------
// cards（カード）
// 根拠: 00001 初版, 00002 バトルステータス列追加, 00014 rarity_order（生成カラム）,
//       00026 intra_rarity_weight, 00037 card_number, 00048 rarity の固定 CHECK 撤廃
//       （列型は不変）, 00061 collection_name, 00067 max_issuance_count
// -----------------------------------------------------------------------------
export const cards = pgTable('cards', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  streamer_id: uuid('streamer_id').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  image_url: text('image_url'),
  // #899: 余白（フィット）モードで焼き込んだ余白の色。NULL = 余白なし（従来のトリミング画像）。
  // 表示側は NULL なら object-cover、非 NULL なら object-contain + この色を背景にする。
  image_padding_color: text('image_padding_color'),
  // 00001: NOT NULL DEFAULT 'common'（00048 以降は任意のカスタムレアリティ文字列を許容）
  rarity: text('rarity').notNull().default('common'),
  // 00014: GENERATED ALWAYS AS ... STORED（insert / update 不可の生成カラム）。
  // PostgREST が CASE 式で ORDER BY できないため DB 側で階層順数値を持つ。
  rarity_order: smallint('rarity_order').generatedAlwaysAs(
    sql`CASE rarity WHEN 'legendary' THEN 1 WHEN 'epic' THEN 2 WHEN 'rare' THEN 3 WHEN 'common' THEN 4 ELSE 5 END`
  ),
  // 00001: DECIMAL(5,4) NOT NULL DEFAULT 0.25
  drop_rate: numeric('drop_rate', { precision: 5, scale: 4, mode: 'number' }).notNull().default(0.25),
  // 00026: NUMERIC NOT NULL DEFAULT 1.0（同レアリティ内の排出重み）
  intra_rarity_weight: numeric('intra_rarity_weight', { mode: 'number' }).notNull().default(1.0),
  // 00037: 図鑑番号の手動指定（NULL = アプリ側フォールバック採番）
  card_number: integer('card_number'),
  // 00067: 発行上限（NULL = 無制限）
  max_issuance_count: integer('max_issuance_count'),
  // 00061: 所属パック名（NULL = 未分類 = 全報酬の抽選対象）
  collection_name: text('collection_name'),
  // 00001: DDL に NOT NULL は無い（DEFAULT true のみ）
  is_active: boolean('is_active').default(true),
  // 00002: バトルステータス（いずれも DDL に NOT NULL は無い。DEFAULT のみ）
  hp: integer('hp').default(100),
  atk: integer('atk').default(30),
  def: integer('def').default(15),
  spd: integer('spd').default(5),
  skill_type: text('skill_type').default('attack'),
  skill_name: text('skill_name').default('通常攻撃'),
  skill_power: integer('skill_power').default(10),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  // NOTE: cards.trade_wantable（#1790, 20261014100000）は意図的にここへ定義しない。
  // 下の cardTradeSettings を参照。
})

/**
 * cards のトレード設定列だけを持つ狭い定義（#1790, 20261014100000_card_trade_wantable.sql）。
 *
 * trade_wantable = トレードの「求めるカード」に指定できるか（既定 true）。
 *
 * cards 本体に列を足さない理由: cards はガチャ・デモ・図鑑・カード管理
 * （getStreamerData / GET /api/cards / gacha/demo 等）で無指定 `.select()`、
 * カード作成で `.insert()`（values に無い列も `default` として列挙される）、
 * 更新で無指定 `.returning()` されている。本体に列を足すと、planetscale-migrate と
 * アプリデプロイが非同期なデプロイ窓（issue #788）でそれら全経路が 42703 になり、
 * ガチャ実経路まで止まる。列を使うのはトレード（src/lib/trade.ts）とカード管理の
 * 指定可否トグル（src/lib/card-trade-wantable.ts）だけなので、そこだけがこの定義を
 * 参照し、各所で列欠落時のフォールバックを持つ。
 *
 * デプロイ窓では列を参照する経路だけがフォールバックを持つ点は、撤去済みの
 * tradeOffersWithoutQuantity（#1792）と同じ手法
 * （drizzle-kit による DDL 生成は使っておらず、DDL の正本は migration）。
 */
export const cardTradeSettings = pgTable('cards', {
  id: uuid('id').primaryKey(),
  streamer_id: uuid('streamer_id').notNull(),
  trade_wantable: boolean('trade_wantable').notNull().default(true),
})

/**
 * cards の GIF アニメーション時間列だけを持つ狭い定義
 * （#1025, 20261221130000_card_animation_duration.sql）。
 *
 * animation_duration_ms = GIF アニメーション 1 ループ分の総再生時間
 * （ミリ秒、フレーム delay はブラウザ実再生に揃えて正規化済み）。NULL = 延長情報なし。
 *
 * cards 本体に列を足さない理由は cardTradeSettings のコメントと同じ
 * （無指定 select / insert / returning が migration 未適用のデプロイ窓で
 * 42703 になるのを避ける）。読み書きは src/lib/card-animation-duration.ts
 * だけがこの定義を参照し、デプロイ窓では読み取りは「延長情報なし」、
 * 書き込みはスキップへ縮退する。
 */
export const cardAnimationDuration = pgTable('cards', {
  id: uuid('id').primaryKey(),
  streamer_id: uuid('streamer_id').notNull(),
  animation_duration_ms: integer('animation_duration_ms'),
})


// card_sound（狭い定義。Issue #809 のカード単位音声）
// cards 本体へ列を含めない理由は cardTradeSettings と同じ（デプロイ窓の 42703 回避）。
// 読み書きは src/lib/card-sound.ts 経由で、migration 未適用の窓では縮退する。
export const cardSound = pgTable('cards', {
  id: uuid('id').primaryKey(),
  streamer_id: uuid('streamer_id').notNull(),
  sound_url: text('sound_url'),
  sound_volume: integer('sound_volume'),
})

// -----------------------------------------------------------------------------
// users（視聴者）
// 根拠: 00001 初版, 00004 Twitch トークン列, 00005 tos_accepted_at,
//       00009 twitch_scopes, 00023 twitch_sub_verified_at / twitch_has_sub
// -----------------------------------------------------------------------------
export const users = pgTable('users', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  twitch_user_id: text('twitch_user_id').notNull(),
  twitch_username: text('twitch_username').notNull(),
  twitch_display_name: text('twitch_display_name').notNull(),
  twitch_profile_image_url: text('twitch_profile_image_url'),
  // 00004: DB には存在するが database.ts の Row 型には公開されていない
  // （トークンを API 応答に露出させないアプリ層の判断。列自体は DROP されていない）
  twitch_access_token: text('twitch_access_token'),
  twitch_refresh_token: text('twitch_refresh_token'),
  twitch_token_expires_at: timestamp('twitch_token_expires_at', { withTimezone: true, mode: 'string' }),
  // 20260724190000: OAuth refreshのisolate間single-flightと期限切れleaderのfencing
  twitch_refresh_lease_id: uuid('twitch_refresh_lease_id'),
  twitch_refresh_lease_expires_at: timestamp('twitch_refresh_lease_expires_at', { withTimezone: true, mode: 'string' }),
  // 00005: 利用規約同意日時（NULL = 未同意）
  tos_accepted_at: timestamp('tos_accepted_at', { withTimezone: true, mode: 'string' }),
  // 00009: text[] DEFAULT '{}'（DDL に NOT NULL は無い）
  twitch_scopes: text('twitch_scopes').array().default(sql`'{}'::text[]`),
  // 00023
  twitch_sub_verified_at: timestamp('twitch_sub_verified_at', { withTimezone: true, mode: 'string' }),
  // 00023: DDL に NOT NULL は無い（DEFAULT FALSE のみ）
  twitch_has_sub: boolean('twitch_has_sub').default(false),
  // 20260723150000 (#788): 非Affiliate配信者向けChannel Points Capability判定・オプトイン
  channel_points_capability: text('channel_points_capability').notNull().default('unknown'),
  channel_points_capability_checked_at: timestamp('channel_points_capability_checked_at', { withTimezone: true, mode: 'string' }),
  channel_points_enabled: boolean('channel_points_enabled').notNull().default(false),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// user_cards（ユーザーの所有カード）
// 根拠: 00001 初版, 00010 で UNIQUE(user_id, card_id) を撤廃（複数枚所持を許可）
// -----------------------------------------------------------------------------
export const userCards = pgTable('user_cards', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  user_id: uuid('user_id').notNull(),
  card_id: uuid('card_id').notNull(),
  obtained_at: timestamp('obtained_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// gacha_history（ガチャ履歴）
// 根拠: 00001 初版, 00033 reward_cost 追加, 00070 reward_id 追加
// -----------------------------------------------------------------------------
export const gachaHistory = pgTable('gacha_history', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  // Twitch EventSub メッセージ ID（冪等性キー、UNIQUE・NULL 許容）
  event_id: text('event_id'),
  user_twitch_id: text('user_twitch_id').notNull(),
  user_twitch_username: text('user_twitch_username'),
  card_id: uuid('card_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  // 00033: チャネルポイント消費量（EventSub 経由以外は NULL）
  reward_cost: integer('reward_cost'),
  // 00070: 起点になった Twitch チャネルポイント報酬 ID（EventSub 経由以外は NULL）
  reward_id: text('reward_id'),
  redeemed_at: timestamp('redeemed_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// gacha_history_event_tombstones（削除された履歴の冪等性キー）
// 根拠: 20261027000000 gacha history event tombstones
// 視聴者が履歴を削除しても、再送・replay で同じ event のカードを再発行しないため、
// 削除時に trigger が event_id を残す。migration 未適用の窓では参照すると 42P01 になる。
// -----------------------------------------------------------------------------
export const gachaHistoryEventTombstones = pgTable('gacha_history_event_tombstones', {
  event_id: text('event_id').primaryKey(),
  streamer_id: uuid('streamer_id').notNull(),
  user_twitch_id: text('user_twitch_id').notNull(),
  card_id: uuid('card_id').notNull(),
  redeemed_at: timestamp('redeemed_at', { withTimezone: true, mode: 'string' }),
  deleted_at: timestamp('deleted_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// streamer_chat_multi_delivery_settings（Issue #1549: N連チャット配送方式）
// 根拠: 20260912013000 paced multi draw chat
// -----------------------------------------------------------------------------
export const streamerChatMultiDeliverySettings = pgTable('streamer_chat_multi_delivery_settings', {
  streamer_id: uuid('streamer_id').primaryKey(),
  delivery_mode: text('delivery_mode').notNull().default('summary'),
  chunk_size: integer('chunk_size').notNull().default(3),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// chat_notification_outbox（Issue #708: transactional chat outbox）
// Twitch API配送はat-least-once。processing leaseで通常の同時送信を防ぐが、
// Twitch送信成功後〜sent記録前の停止時だけは重複送信を許容する。
// 20260912013000でN連チャットの配送snapshot/cursor列を追加（Issue #1549）。
// -----------------------------------------------------------------------------
export const chatNotificationOutbox = pgTable('chat_notification_outbox', {
  id: uuid('id').primaryKey().default(sql`extensions.uuid_generate_v4()`),
  batch_id: text('batch_id').notNull(),
  // Issue #1548: 1=flagスナップショットを尊重する旧セマンティクス、
  // 2=placeholder駆動（chat_announcement_multi_show_cardsを読まない）の
  // 新セマンティクス。書き込み側は必ずversionを明示するためDEFAULT=1は据え置き
  // （20261031120000でCHECKを{1,2}へ緩和し、RPCが2を書き込む）。
  payload_version: smallint('payload_version').notNull().default(1),
  payload: jsonb('payload').$type<Json>().notNull(),
  expected_draw_count: integer('expected_draw_count').notNull(),
  assembled_draw_count: integer('assembled_draw_count').notNull(),
  delivery_mode: text('delivery_mode').notNull().default('summary'),
  delivery_chunk_size: integer('delivery_chunk_size').notNull().default(3),
  delivery_cursor: integer('delivery_cursor').notNull().default(0),
  delivery_mode_resolved: boolean('delivery_mode_resolved').notNull().default(false),
  status: text('status').notNull().default('pending'),
  attempt_count: integer('attempt_count').notNull().default(0),
  next_attempt_at: timestamp('next_attempt_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  lease_id: uuid('lease_id'),
  lease_expires_at: timestamp('lease_expires_at', { withTimezone: true, mode: 'string' }),
  last_error: text('last_error'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  sent_at: timestamp('sent_at', { withTimezone: true, mode: 'string' }),
  dead_at: timestamp('dead_at', { withTimezone: true, mode: 'string' }),
  // 20260922100000で追加（Issue #1665）。continuation（正常な予算切れによる途中
  // 終了）とretry（一時障害）を区別し、continuationはattempt_countを消費しない。
  pending_kind: text('pending_kind').notNull().default('initial'),
  // 回収sweeperの二重enqueue防止用の短い予約期限。未予約行はNULL。
  wake_reserved_until: timestamp('wake_reserved_until', { withTimezone: true, mode: 'string' }),
})

// -----------------------------------------------------------------------------
// chat_channel_send_gate（Issue #1665: チャネル単位の送信間隔gate）
// 根拠: 20260922100000 chat_outbox_continuation_and_channel_gate
// summary/individual/chunkedのどの経路から送っても、また別outbox行・別Worker
// 実行にまたがっても、同じ配信者チャネルへの外部送信間隔（既定1.6秒）を守る。
// -----------------------------------------------------------------------------
export const chatChannelSendGate = pgTable('chat_channel_send_gate', {
  broadcaster_twitch_user_id: text('broadcaster_twitch_user_id').primaryKey(),
  next_send_at: timestamp('next_send_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// battles（対戦履歴）
// 根拠: 00002 初版, 00003 opponent_card_id の NOT NULL 撤廃 + opponent_card_data 追加
// -----------------------------------------------------------------------------
export const battles = pgTable('battles', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  user_id: uuid('user_id').notNull(),
  user_card_id: uuid('user_card_id').notNull(),
  // 00003: CPU 対戦（スナップショット保持）を許すため NULL 許容化
  opponent_card_id: uuid('opponent_card_id'),
  // 00003: 対戦時点の相手カードスナップショット
  opponent_card_data: jsonb('opponent_card_data').$type<Json>(),
  result: text('result').notNull(),
  // 00002: DDL に NOT NULL は無い（DEFAULT 0 のみ）
  turn_count: integer('turn_count').default(0),
  battle_log: jsonb('battle_log').$type<Json>(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// battle_stats（対戦統計）
// 根拠: 00002 初版
// -----------------------------------------------------------------------------
export const battleStats = pgTable('battle_stats', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  user_id: uuid('user_id').notNull(),
  // 以下は DDL に NOT NULL は無い（DEFAULT のみ。DB トリガーが常に値を入れる運用）
  total_battles: integer('total_battles').default(0),
  wins: integer('wins').default(0),
  losses: integer('losses').default(0),
  draws: integer('draws').default(0),
  // DECIMAL(5,2) DEFAULT 0
  win_rate: numeric('win_rate', { precision: 5, scale: 2, mode: 'number' }).default(0),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// storage_usage（ストレージ使用量。user_prefix = '_global_' はグローバル合計）
// 根拠: 00006 初版
// -----------------------------------------------------------------------------
export const storageUsage = pgTable('storage_usage', {
  user_prefix: varchar('user_prefix', { length: 8 }).primaryKey(),
  bytes_used: bigint('bytes_used', { mode: 'number' }).notNull().default(0),
  blob_count: integer('blob_count').notNull().default(0),
  // 00006: TIMESTAMP WITH TIME ZONE DEFAULT NOW()（NOT NULL は無い）
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// blob_files（個別ファイル情報。削除時のサイズ逆引き用）
// 根拠: 00006 初版
// -----------------------------------------------------------------------------
export const blobFiles = pgTable('blob_files', {
  // ファイルの公開 URL が主キー
  url: text('url').primaryKey(),
  user_prefix: varchar('user_prefix', { length: 8 }).notNull(),
  file_size: bigint('file_size', { mode: 'number' }).notNull(),
  // 'r2' | 'vercel'（CHECK 制約は DB 側で担保）
  storage_type: varchar('storage_type', { length: 10 }).notNull().default('r2'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// storage_reservations（保存前の容量予約。Issue #1907）
// 根拠: 20261023000000_storage_reservation_and_reconcile.sql
// -----------------------------------------------------------------------------
export const storageReservations = pgTable('storage_reservations', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  user_prefix: varchar('user_prefix', { length: 8 }).notNull(),
  file_size: bigint('file_size', { mode: 'number' }).notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
})

/**
 * Issue #1994: メイン報酬の複数パック割り当て列だけを持つ streamers の狭い定義
 * （20261108120000_add_reward_multi_pack_names.sql）。
 *
 * streamers 本体に列を足さない理由は cardTradeSettings と同じ: streamers は
 * auth callback / vote-campaign の `.insert()`（values に無い列も `default` として
 * 列挙される）や dashboard の無指定 `.select()` で全列を要求されるため、本体に足すと
 * planetscale-migrate とアプリデプロイが非同期なデプロイ窓（issue #788）でそれらが
 * 42703 になる（新規配信者の作成やダッシュボード表示が止まる）。列を使うのは
 * ガチャ抽選（src/lib/services/gacha.ts）と設定 API（src/app/api/streamer/settings）
 * だけなので、そこだけがこの定義を参照し、各所で列欠落時は旧単一列へフォールバックする。
 *
 * この定義は**読み取り専用**（設定ページ・設定 API の現在値読み取り）。書き込みは
 * 「旧単一列（先頭要素のミラー）+ 配列列 + 同時に保存する他の設定列」を1本の UPDATE に
 * 閉じ込めるため、全列を持つ streamersWithChannelPointPackNames を使う
 * （別々の UPDATE に分けると片方だけが成功し、古い配列が勝つ状態を作りうる。
 * また、この狭い定義で UPDATE すると reward_id など定義外のキーが SET から黙って落ちる）。
 *
 * 同じ物理テーブルを2つの pgTable で表すのは tradeOffersWithoutQuantity と同じ手法
 * （drizzle-kit による DDL 生成は使っておらず、DDL の正本は migration）。
 */
export const streamerChannelPointPackBindings = pgTable('streamers', {
  id: uuid('id').primaryKey(),
  twitch_user_id: text('twitch_user_id').notNull(),
  channel_point_collection_name: text('channel_point_collection_name'),
  // 20261108120000: 選択全体（[] = 旧単一列を読む）。要素検証はアプリ層。
  channel_point_pack_names: jsonb('channel_point_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
})

/**
 * Issue #1994: EventSub ガチャの streamer 読み取りで使う、channel_point_pack_names
 * まで含む定義。読み取り1クエリに畳むための専用定義で、42703（同列未デプロイ）
 * を検知したら streamers 本体定義で再試行する（gacha.ts 参照）。
 */
export const streamerEventSubGachaRead = pgTable('streamers', {
  id: uuid('id').primaryKey(),
  twitch_user_id: text('twitch_user_id').notNull(),
  channel_point_reward_id: text('channel_point_reward_id'),
  channel_point_collection_name: text('channel_point_collection_name'),
  channel_point_pack_names: jsonb('channel_point_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  chat_announcement_enabled: boolean('chat_announcement_enabled').notNull().default(false),
  chat_announcement_template: text('chat_announcement_template'),
  chat_announcement_multi_template: text('chat_announcement_multi_template'),
  chat_announcement_multi_show_cards: boolean('chat_announcement_multi_show_cards').notNull().default(true),
  raid_gacha_active_until: timestamp('raid_gacha_active_until', { withTimezone: true, mode: 'string' }),
  rarity_weights: jsonb('rarity_weights').$type<Record<string, number>>().default(sql`NULL`),
  rarity_weights_scope: text('rarity_weights_scope').notNull().default('global'),
  pack_rarity_weights: jsonb('pack_rarity_weights')
    .$type<Record<string, Record<string, number>>>()
    .default(sql`NULL`),
  default_card_pack_name: text('default_card_pack_name'),
})

// -----------------------------------------------------------------------------
// streamer_additional_gacha_rewards（追加のガチャ用チャネルポイント報酬）
// 根拠: 00008 初版, 00041 draw_count / is_raid_limited 追加, 00061 collection_name 追加
// -----------------------------------------------------------------------------
// 列定義を関数にしているのは、Issue #1994 の reward_pack_names 列を持つ拡張定義
// （streamerAdditionalGachaRewardsWithPackNames）と列を共有するため。Drizzle の列
// ビルダーはテーブルごとに新しいインスタンスが必要なので、tradeOfferBaseColumns と
// 同じく呼び出しごとに新しいオブジェクトを返す。
const additionalGachaRewardBaseColumns = () => ({
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  streamer_id: uuid('streamer_id').notNull(),
  reward_id: text('reward_id').notNull(),
  reward_name: text('reward_name'),
  // 00041: N 連ガチャの排出数
  draw_count: integer('draw_count').notNull().default(1),
  // 00041: レイド限定報酬フラグ
  is_raid_limited: boolean('is_raid_limited').notNull().default(false),
  // 00061: この報酬に紐付くパック名（NULL = 全カード対象）。
  // Issue #1994 以降は reward_pack_names の先頭要素のミラー（ロールバック互換）。
  collection_name: text('collection_name'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

export const streamerAdditionalGachaRewards = pgTable(
  'streamer_additional_gacha_rewards',
  additionalGachaRewardBaseColumns(),
)

/**
 * Issue #1994: reward_pack_names 列（20261108120000）まで含む追加報酬の定義。
 *
 * 本体（streamerAdditionalGachaRewards）に列を足さない理由: 追加報酬の作成は
 * `.insert()`（values に無い列も `default` として列挙される）で、本体に足すと
 * migration 未適用のデプロイ窓で作成が 42703 になる。この定義を使う経路
 * （ガチャ抽選・追加報酬 API・bootstrap）は、42703（reward_pack_names）を検知したら
 * 本体定義で再試行し、旧単一列 collection_name だけで動作する。
 *
 * 書き込み（追加報酬 API の INSERT / UPDATE）は、payload に reward_pack_names を
 * 含むときだけこの定義を使う。Drizzle は定義に無いキーを SET / INSERT 列から黙って
 * 捨てるため、本体定義へ reward_pack_names を渡しても SQL に出ない（PR #1995 必須1）。
 * 逆にパックと無関係な作成・更新は本体定義のままにし、デプロイ窓で壊さない。migration 適用を
 * 本番・preview で確認したら本体へ一本化してよい（tradeOffersWithoutQuantity と逆向きの同じ手法）。
 */
export const streamerAdditionalGachaRewardsWithPackNames = pgTable('streamer_additional_gacha_rewards', {
  ...additionalGachaRewardBaseColumns(),
  // 20261108120000: 選択全体（[] = collection_name を読む）。要素検証はアプリ層。
  reward_pack_names: jsonb('reward_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
})

/**
 * 確定枠（guaranteed_rarities / guaranteed_count, 20261130120000）まで含む追加報酬の定義。
 *
 * 本体・WithPackNames に列を足さない理由は WithPackNames と同じ: 追加報酬の `.insert()` /
 * 引数なし `.returning()` は定義の全列を列挙するため、足すと migration 未適用のデプロイ窓で
 * 確定と無関係な作成・更新まで 42703 になる。この定義は次の経路だけが使う。
 *   - 読み取り（GET・bootstrap・EventSub 抽選）: 最初にこの定義で SELECT し、確定列の 42703
 *     なら従来チェイン（確定列なし）へ落として `[] / 0` を補う。
 *   - 書き込み: 確定が有効（guaranteed_count > 0）な POST / PUT、および PUT の draw_count 変更時の
 *     保証解除・切り詰め。確定列の 42703 は 503（設定の黙った欠落を防ぐ。保証なしの保存は
 *     この定義を使わず従来経路のまま続行する）。
 *
 * reward_pack_names も含めるのは、確定列を持つ DB には必ず先行 migration（20261108120000）
 * の列もあるため（migration は順に適用される）。定義を1つに保ち、フォールバックの組み合わせ
 * 爆発を避ける。
 */
export const streamerAdditionalGachaRewardsWithGuarantee = pgTable('streamer_additional_gacha_rewards', {
  ...additionalGachaRewardBaseColumns(),
  reward_pack_names: jsonb('reward_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // 20261130120000: 確定枠の対象レアリティ群（[] = 確定なし）。要素の存在検証はアプリ層。
  guaranteed_rarities: jsonb('guaranteed_rarities').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
  // 20261130120000: N連の末尾に適用する確定枚数（0 = 確定なし。CHECK: <= draw_count <= 15）。
  guaranteed_count: integer('guaranteed_count').notNull().default(0),
})

/**
 * Issue #2005 (任意2): collection_name 列欠落窓（#393 フォールバック）の
 * INSERT 再試行用の縮退定義。`.insert()` は values に無い列も `default` として
 * 列挙するため、payload からキーを delete するだけでは列を剥がせない。
 * 物理的に collection_name を持たない定義が必要になる（WithPackNames と同じ手法）。
 */
const additionalGachaRewardColumnsWithoutCollectionName = () => {
  const columns: Record<string, unknown> = additionalGachaRewardBaseColumns()
  delete columns.collection_name
  return columns as ReturnType<typeof additionalGachaRewardBaseColumns>
}

export const streamerAdditionalGachaRewardsWithoutCollectionName = pgTable(
  'streamer_additional_gacha_rewards',
  additionalGachaRewardColumnsWithoutCollectionName(),
)

/**
 * Issue #2005 (任意2): reward_pack_names は残すが collection_name だけ欠落した窓
 * （例: 00061 のみ未適用で 20261108120000 は適用済み）の INSERT 再試行用定義。
 * PostgreSQL は1回の失敗で欠落列を1つしか報告しないため、POST の2段フォール
 * バックは collection_name → reward_pack_names の報告順序にも対応する必要がある。
 */
export const streamerAdditionalGachaRewardsPackNamesOnly = pgTable('streamer_additional_gacha_rewards', {
  ...additionalGachaRewardColumnsWithoutCollectionName(),
  reward_pack_names: jsonb('reward_pack_names').$type<string[]>().notNull().default(sql`'[]'::jsonb`),
})

// -----------------------------------------------------------------------------
// errors（エラーログ。GitHub Issue 自動作成用）
// 根拠: 00012 初版
// -----------------------------------------------------------------------------
export const errors = pgTable('errors', {
  // このテーブルのみ初版から gen_random_uuid()（他の初期テーブルは uuid_generate_v4()）
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  error_type: varchar('error_type', { length: 50 }).notNull(),
  message: text('message').notNull(),
  stack_trace: text('stack_trace'),
  context: jsonb('context').$type<Json>().default(sql`'{}'::jsonb`),
  // 'production' | 'preview'
  environment: varchar('environment', { length: 20 }).default('production'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  github_issue_created: boolean('github_issue_created').default(false),
  github_issue_number: integer('github_issue_number'),
  github_issue_url: text('github_issue_url'),
})

// -----------------------------------------------------------------------------
// streamer_storage_bonus（ストレージ容量ボーナス）
// 根拠: 00013 初版
// -----------------------------------------------------------------------------
export const streamerStorageBonus = pgTable('streamer_storage_bonus', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  streamer_id: uuid('streamer_id').notNull(),
  amount_mb: integer('amount_mb').notNull(),
  type: text('type').notNull(),
  // UNIQUE 制約の NULL 問題回避のため NOT NULL DEFAULT ''
  memo: text('memo').notNull().default(''),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// announcements（お知らせ）
// 根拠: 00016 初版
// -----------------------------------------------------------------------------
export const announcements = pgTable('announcements', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  title: text('title').notNull(),
  body: text('body').notNull(),
  // 'info' | 'warning' | 'critical'（CHECK 制約は DB 側で担保）
  severity: text('severity').notNull().default('info'),
  is_published: boolean('is_published').notNull().default(false),
  published_at: timestamp('published_at', { withTimezone: true, mode: 'string' }),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// announcement_reads（お知らせ既読管理）
// 根拠: 00016 初版
// -----------------------------------------------------------------------------
export const announcementReads = pgTable('announcement_reads', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  announcement_id: uuid('announcement_id').notNull(),
  // users テーブル未登録ユーザーも既読化できるよう FK なしの TEXT
  twitch_user_id: text('twitch_user_id').notNull(),
  read_at: timestamp('read_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// user_collection_hidden_streamers（マイコレクション一覧で非表示にした配信者）
// 根拠: db/planetscale/migrations/20261028120000_add_user_collection_hidden_streamers.sql
//       （Issue #1953。supabase/migrations ではなく PlanetScale 専用 migration）
// 一覧の見せ方だけの設定で、カード所持・直リンク・統計には影響しない。
// announcement_reads と同じく twitch_user_id キー（users への FK なし）。
// streamer_id のみ streamers(id) への FK（ON DELETE CASCADE）だが、スキーマ方針
// （FK は定義しない）に従いここでは型付けのみ。
// -----------------------------------------------------------------------------
export const userCollectionHiddenStreamers = pgTable(
  'user_collection_hidden_streamers',
  {
    twitch_user_id: text('twitch_user_id').notNull(),
    streamer_id: uuid('streamer_id').notNull(),
    hidden_at: timestamp('hidden_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  },
  (table) => [
    // PRIMARY KEY (twitch_user_id, streamer_id)。INSERT ... ON CONFLICT DO NOTHING の
    // conflict target（冪等な非表示）に使う。
    primaryKey({ columns: [table.twitch_user_id, table.streamer_id] }),
  ]
)

// -----------------------------------------------------------------------------
// support_codes（支援プラン共有コードマスタ。コードは SHA-256 ハッシュで保存）
// 根拠: 00017 初版
// -----------------------------------------------------------------------------
export const supportCodes = pgTable('support_codes', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  code_hash: text('code_hash').notNull(),
  // 'support' | 'patron'
  plan_type: text('plan_type').notNull(),
  // 'active' | 'rotating' | 'revoked'
  status: text('status').notNull().default('active'),
  // 00017: DDL に NOT NULL は無い（DEFAULT '' のみ。database.ts は non-null 扱い）
  memo: text('memo').default(''),
  activation_count: integer('activation_count').notNull().default(0),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// user_licenses（ユーザーの支援プランライセンス）
// 根拠: 00017 初版
// -----------------------------------------------------------------------------
export const userLicenses = pgTable('user_licenses', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  twitch_user_id: text('twitch_user_id').notNull(),
  code_id: uuid('code_id').notNull(),
  // 'support' | 'patron'
  plan_type: text('plan_type').notNull(),
  // FANBOX ID の参考情報（不正検知用）
  fanbox_id: text('fanbox_id'),
  activated_at: timestamp('activated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// support_inquiries（支援者限定問い合わせ）
// 根拠: 00019 初版, 00072 GitHub Issue 追跡カラム追加（Issue #633）
// -----------------------------------------------------------------------------
export const supportInquiries = pgTable('support_inquiries', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  twitch_user_id: text('twitch_user_id').notNull(),
  // 投稿時点の表示名スナップショット
  twitch_display_name: text('twitch_display_name').notNull(),
  // 'bug' | 'feature' | 'other'
  category: text('category').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  // 'open' | 'in_progress' | 'resolved' | 'closed'
  status: text('status').notNull().default('open'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  // Cron Worker (twica-error-reporter) による GitHub Issue 発行状況（00072）。
  // errors テーブルは DDL が単なる DEFAULT FALSE だが、support_inquiries の DDL は
  // NOT NULL DEFAULT FALSE のため notNull を付与する（eq.false ポーリングで NULL 漏れ防止）。
  github_issue_created: boolean('github_issue_created').notNull().default(false),
  github_issue_number: integer('github_issue_number'),
  github_issue_url: text('github_issue_url'),
})

// -----------------------------------------------------------------------------
// support_inquiry_messages（問い合わせへの後続メッセージ）
// 根拠: 00019 初版
// -----------------------------------------------------------------------------
export const supportInquiryMessages = pgTable('support_inquiry_messages', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  inquiry_id: uuid('inquiry_id').notNull(),
  // 'user' | 'admin'
  sender_type: text('sender_type').notNull(),
  // user: twitchUserId / admin: 'admin'
  sender_id: text('sender_id').notNull(),
  body: text('body').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// support_inquiry_messages の未読・通知の印（狭い定義）。
// 根拠: 20261225120000_support_inquiry_reply_flags.sql
// 上の定義へ含めないのは cardTradeSettings などと同じ理由で、migration 未適用の
// デプロイ窓で本体の読み書きを 42703 にしないため。operator_notified は
// twica-error-reporter だけが読み書きするのでここには置かない。
export const supportInquiryReplyFlags = pgTable('support_inquiry_messages', {
  id: uuid('id').primaryKey(),
  inquiry_id: uuid('inquiry_id').notNull(),
  sender_type: text('sender_type').notNull(),
  read_by_user: boolean('read_by_user').notNull().default(false),
})

// -----------------------------------------------------------------------------
// collection_completions（コレクションコンプリート達成記録）
// 根拠: 00030 初版, 00064 collection_name 追加（パック別コンプリート）
// -----------------------------------------------------------------------------
export const collectionCompletions = pgTable('collection_completions', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  twitch_user_id: text('twitch_user_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  // 達成時点のアクティブカード総数
  total_cards: integer('total_cards').notNull(),
  // 00064: NULL = 全体コンプリート（従来レコード）、'__default__' = デフォルトパック
  collection_name: text('collection_name'),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// channel_point_usage_stats（チャネルポイント使用量の累積集計。gacha_history の
// トリガーで維持される）
// 根拠: 00039 でテーブル化（00036 は同名 RPC のみで、テーブル定義は 00039 が初出）
// -----------------------------------------------------------------------------
export const channelPointUsageStats = pgTable(
  'channel_point_usage_stats',
  {
    streamer_id: uuid('streamer_id').notNull(),
    user_twitch_id: text('user_twitch_id').notNull(),
    username: text('username'),
    total_points: bigint('total_points', { mode: 'number' }).notNull().default(0),
    redemption_count: integer('redemption_count').notNull().default(0),
    last_redeemed_at: timestamp('last_redeemed_at', { withTimezone: true, mode: 'string' }),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
    updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  },
  (table) => [
    // 00039: PRIMARY KEY (streamer_id, user_twitch_id)
    primaryKey({ columns: [table.streamer_id, table.user_twitch_id] }),
  ]
)

// -----------------------------------------------------------------------------
// twitch_bot_accounts（チャット通知送信用 Twitch BOT アカウント）
// 根拠: 00040 初版
// -----------------------------------------------------------------------------
export const twitchBotAccounts = pgTable('twitch_bot_accounts', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  // 'streamer' | 'system'
  owner_type: text('owner_type').notNull(),
  // owner_type = 'system' の場合は NULL（CHECK 制約は DB 側で担保）
  streamer_id: uuid('streamer_id'),
  twitch_user_id: text('twitch_user_id').notNull(),
  twitch_username: text('twitch_username'),
  twitch_display_name: text('twitch_display_name'),
  twitch_access_token: text('twitch_access_token').notNull(),
  twitch_refresh_token: text('twitch_refresh_token').notNull(),
  twitch_token_expires_at: timestamp('twitch_token_expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  // 20260724190000: OAuth refreshのisolate間single-flightと期限切れleaderのfencing
  twitch_refresh_lease_id: uuid('twitch_refresh_lease_id'),
  twitch_refresh_lease_expires_at: timestamp('twitch_refresh_lease_expires_at', { withTimezone: true, mode: 'string' }),
  // text[] DEFAULT '{}'（NOT NULL は無い）
  scopes: text('scopes').array().default(sql`'{}'::text[]`),
  // 'active' | 'revoked' | 'error'
  status: text('status').notNull().default('active'),
  last_error: text('last_error'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// bot_link_requests（送信アカウントを別ブラウザから連携するための一時的な依頼）
// 根拠: db/planetscale/migrations/20261225000000_bot_link_requests.sql
// -----------------------------------------------------------------------------
export const botLinkRequests = pgTable('bot_link_requests', {
  // 配信者あたり1件（再発行で上書き）
  streamer_id: uuid('streamer_id').primaryKey(),
  token_hash: text('token_hash').notNull().unique(),
  expires_at: timestamp('expires_at', { withTimezone: true, mode: 'string' }).notNull(),
  // 以下は別ブラウザで許可が終わるまで NULL
  twitch_user_id: text('twitch_user_id'),
  twitch_username: text('twitch_username'),
  twitch_display_name: text('twitch_display_name'),
  twitch_access_token: text('twitch_access_token'),
  twitch_refresh_token: text('twitch_refresh_token'),
  twitch_token_expires_at: timestamp('twitch_token_expires_at', { withTimezone: true, mode: 'string' }),
  scopes: text('scopes').array(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// streamer_chat_sender_settings（配信者ごとのチャット送信者設定）
// 根拠: 00040 初版
// -----------------------------------------------------------------------------
export const streamerChatSenderSettings = pgTable('streamer_chat_sender_settings', {
  // streamers.id がそのまま主キー（1 配信者 1 設定）
  streamer_id: uuid('streamer_id').primaryKey(),
  // 'streamer' | 'custom_bot' | 'official_bot'
  sender_mode: text('sender_mode').notNull().default('streamer'),
  custom_bot_account_id: uuid('custom_bot_account_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// card_owner_stats（カード別所持ユーザーの累積集計。user_cards のトリガーで維持）
// 根拠: 00051 初版
// -----------------------------------------------------------------------------
export const cardOwnerStats = pgTable(
  'card_owner_stats',
  {
    streamer_id: uuid('streamer_id').notNull(),
    card_id: uuid('card_id').notNull(),
    user_twitch_id: text('user_twitch_id').notNull(),
    username: text('username'),
    display_name: text('display_name'),
    owned_count: integer('owned_count').notNull().default(0),
    last_obtained_at: timestamp('last_obtained_at', { withTimezone: true, mode: 'string' }),
    created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
    updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  },
  (table) => [
    // 00051: PRIMARY KEY (streamer_id, card_id, user_twitch_id)
    primaryKey({ columns: [table.streamer_id, table.card_id, table.user_twitch_id] }),
  ]
)

// -----------------------------------------------------------------------------
// card_stone_balances（カードストーン残高。ユーザー × 配信者ごとに 1 行）
// 根拠: 00059 初版
// -----------------------------------------------------------------------------
export const cardStoneBalances = pgTable('card_stone_balances', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  user_id: uuid('user_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  balance: integer('balance').notNull().default(0),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// card_stone_transactions（カードストーン取引履歴）
// 根拠: 00059 初版, 00060 request_id（冪等性キー）追加
// -----------------------------------------------------------------------------
export const cardStoneTransactions = pgTable('card_stone_transactions', {
  id: uuid('id').primaryKey().default(sql`uuid_generate_v4()`),
  user_id: uuid('user_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  // ON DELETE SET NULL のため NULL 許容
  card_id: uuid('card_id'),
  // 交換で削除された user_cards.id の記録（FK なし）
  user_card_id: uuid('user_card_id'),
  amount: integer('amount').notNull(),
  // 現状 'duplicate_exchange' のみ（CHECK 制約は DB 側で担保）
  type: text('type').notNull(),
  // 00060: クライアント生成の冪等性キー（旧レコードは NULL）
  request_id: uuid('request_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).default(sql`now()`),
})

// -----------------------------------------------------------------------------
// trade_offers（カードトレードのオープンオファー。completed 行がそのまま履歴になる）
// 根拠: 20260817100000 初版（Issue #722, #715 子2）、20261011120000（#1789 wanted_quantity）、
//       20261211000000（出品側の複数枚指定 offered_quantity）
// -----------------------------------------------------------------------------
// 列定義はファクトリで共有する。Drizzle の pgTable は列ビルダーからテーブルごとに列
// オブジェクトを生成するため、同じビルダーを2つのテーブルへ渡さず、呼び出しごとに新しい
// ビルダーを作る。
const tradeOfferBaseColumns = () => ({
  id: uuid('id').primaryKey().default(sql`extensions.uuid_generate_v4()`),
  offerer_user_id: uuid('offerer_user_id').notNull(),
  // 意図的に FK なし（migration のコメント参照。user_cards 行はカードストーン交換で
  // DELETE されうるため、FK CASCADE にすると completed 行=履歴が消えてしまう）
  offered_user_card_id: uuid('offered_user_card_id').notNull(),
  // ON DELETE SET NULL のため NULL 許容（カード定義削除後は snapshot 側で表示）
  offered_card_id: uuid('offered_card_id'),
  offered_streamer_id: uuid('offered_streamer_id').notNull(),
  wanted_card_id: uuid('wanted_card_id'),
  wanted_streamer_id: uuid('wanted_streamer_id').notNull(),
  offered_card_snapshot: jsonb('offered_card_snapshot').$type<Json>().notNull(),
  wanted_card_snapshot: jsonb('wanted_card_snapshot').$type<Json>().notNull(),
  // GENERATED ALWAYS AS (offered_streamer_id <> wanted_streamer_id) STORED。insert / update 不可
  is_cross_channel: boolean('is_cross_channel').generatedAlwaysAs(
    sql`offered_streamer_id <> wanted_streamer_id`
  ),
  // 'open' | 'completed' | 'cancelled'（CHECK 制約は DB 側で担保）
  status: text('status').notNull().default('open'),
  accepted_by_user_id: uuid('accepted_by_user_id'),
  // FK なし（所有権移転後も成立時点の記録として残す）
  accepted_user_card_id: uuid('accepted_user_card_id'),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
  // 冪等性キー: 作成用（request_id）と応諾用（accepted_request_id）を分離
  request_id: uuid('request_id'),
  accepted_request_id: uuid('accepted_request_id'),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const tradeOffers = pgTable('trade_offers', {
  ...tradeOfferBaseColumns(),
  // #1789: 応諾者が渡す wanted_card_id のコピー枚数（1〜10。CHECK は DB 側で担保）
  wanted_quantity: smallint('wanted_quantity').notNull().default(1),
  // 出品者が渡す offered_card_id のコピー枚数（1〜200。CHECK は DB 側で担保）。
  // offered_user_card_id（代表コピー）1枚 + tradeOfferExtraCopies の offered_quantity - 1 枚。
  // 全列の select / insert / returning がこの列を参照するため、20261211000000 を
  // DB に適用する前にこの定義を含むアプリをデプロイすると 42703 になる
  // （tasks/plans/trade-multi-copy-listing.md §1.9。アプリ側の縮退は入れない）。
  offered_quantity: smallint('offered_quantity').notNull().default(1),
})

// 複数枚の通常出品の、代表コピー以外のコピー（20261211000000）。書き込みは
// create_trade_offer RPC だけが行う。拘束中かどうかは親の status から DB 関数
// trade_copy_locked が導出する。
export const tradeOfferExtraCopies = pgTable('trade_offer_extra_copies', {
  offer_id: uuid('offer_id').notNull(),
  // 意図的に FK なし（trade_offers.offered_user_card_id と同じ理由）
  user_card_id: uuid('user_card_id').notNull(),
})

// -----------------------------------------------------------------------------
// trade_requests / trade_request_choices / trade_request_proposals
// （トレード募集: 複数候補 choice / 提案募集 open。20261222120000）
//
// 設計書: tasks/plans/trade-requests.md v3。
// 書き込みはすべて 20261222120000 の RPC（create/cancel/accept choice/
// create/withdraw/accept proposal）が行う。アプリは読み取りと DTO 組み立てに
// だけ使う。募集候補と active な提案のコピーは trade_copy_locked が拘束する。
// -----------------------------------------------------------------------------
export const tradeRequests = pgTable('trade_requests', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  requester_user_id: uuid('requester_user_id').notNull(),
  wanted_card_id: uuid('wanted_card_id'),
  wanted_streamer_id: uuid('wanted_streamer_id').notNull(),
  wanted_card_snapshot: jsonb('wanted_card_snapshot').$type<Json>().notNull(),
  // 'choice' | 'open'（CHECK 制約は DB 側で担保）
  mode: text('mode').notNull(),
  offered_streamer_id: uuid('offered_streamer_id'),
  // 'open' | 'completed' | 'cancelled'
  status: text('status').notNull().default('open'),
  request_id: uuid('request_id').notNull(),
  accepted_by_user_id: uuid('accepted_by_user_id'),
  accepted_request_id: uuid('accepted_request_id'),
  accepted_choice_position: smallint('accepted_choice_position'),
  accepted_proposal_id: uuid('accepted_proposal_id'),
  accepted_user_card_id: uuid('accepted_user_card_id'),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

/**
 * 20261224010000: オファー（mode='offer' の trade_requests 行）だけが使う列。
 *
 * tradeRequests 本体へ足さず狭い定義に分けるのは streamerChatLocale と同じ理由:
 * 本体の全列を選ぶ既存の募集クエリが、migration 未適用の窓で存在しない列を読んで
 * 失敗しないようにするため。
 */
export const tradeRequestOffers = pgTable('trade_requests', {
  id: uuid('id').primaryKey(),
  recipient_user_id: uuid('recipient_user_id'),
  declined_at: timestamp('declined_at', { withTimezone: true, mode: 'string' }),
})

// オファーの設定（20261224010000）。行が無い = 既定値。
export const tradeOfferStreamerSettings = pgTable('trade_offer_streamer_settings', {
  streamer_id: uuid('streamer_id').primaryKey(),
  enabled: boolean('enabled').notNull().default(false),
  // 'image' | 'text' | 'number'（CHECK 制約は DB 側で担保）
  card_display: text('card_display').notNull().default('number'),
  names_allowed: boolean('names_allowed').notNull().default(true),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const tradeOfferUserSettings = pgTable('trade_offer_user_settings', {
  user_id: uuid('user_id').primaryKey(),
  show_name: boolean('show_name').notNull().default(false),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const tradeRequestChoices = pgTable('trade_request_choices', {
  request_id: uuid('request_id').notNull(),
  position: smallint('position').notNull(),
  user_card_id: uuid('user_card_id').notNull(),
  card_id: uuid('card_id'),
  streamer_id: uuid('streamer_id').notNull(),
  card_snapshot: jsonb('card_snapshot').$type<Json>().notNull(),
  // その候補を選んだときに渡す枚数(1〜200。CHECK は DB 側で担保)
  quantity: smallint('quantity').notNull().default(1),
})

// choice 候補の代表コピー(user_card_id)以外のコピー。書き込みは create_trade_request が行い、
// 応諾時は選ばれた候補の全コピーを移転する。拘束判定は trade_copy_locked 系が親の
// status から導出する。
export const tradeRequestChoiceExtraCopies = pgTable('trade_request_choice_extra_copies', {
  request_id: uuid('request_id').notNull(),
  position: smallint('position').notNull(),
  user_card_id: uuid('user_card_id').notNull(),
})

// 候補つき出品の欲しいカードの2種類目以降(20261224030000)。1種類目は trade_requests.wanted_card_id。
// 書き込みは create_trade_request_multi_wanted と、渡すカードを指定する応諾 RPC だけが行う。
export const tradeRequestWantedOptions = pgTable('trade_request_wanted_options', {
  request_id: uuid('request_id').notNull(),
  position: smallint('position').notNull(),
  card_id: uuid('card_id'),
  card_snapshot: jsonb('card_snapshot').$type<Json>().notNull(),
})

export const tradeRequestProposals = pgTable('trade_request_proposals', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  request_id: uuid('request_id').notNull(),
  proposer_user_id: uuid('proposer_user_id').notNull(),
  offered_user_card_id: uuid('offered_user_card_id').notNull(),
  offered_card_id: uuid('offered_card_id'),
  offered_streamer_id: uuid('offered_streamer_id').notNull(),
  offered_card_snapshot: jsonb('offered_card_snapshot').$type<Json>().notNull(),
  wanted_card_id: uuid('wanted_card_id'),
  wanted_streamer_id: uuid('wanted_streamer_id').notNull(),
  wanted_card_snapshot: jsonb('wanted_card_snapshot').$type<Json>().notNull(),
  // 'active' | 'won' | 'lost' | 'withdrawn' | 'cancelled'
  status: text('status').notNull().default('active'),
  request_idempotency: uuid('request_idempotency').notNull(),
  accepted_user_card_id: uuid('accepted_user_card_id'),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// trade_auctions / trade_auction_bids / trade_auction_bid_items（オークション形式の出品）
// 根拠: 20261018030000_trade_auctions.sql（Issue #1791）、
//       20261211000000（出品側の複数枚指定 offered_quantity / trade_auction_extra_copies）
// 書き込みはすべて同 migration の RPC（create/place/withdraw/cancel/settle）が行う。
// アプリはこれらの定義を一覧・詳細の読み取りにだけ使う（src/lib/trade-auction.ts）。
// migration 未適用の窓では参照すると 42P01 になるため、オークション API は 503 を返し、
// 既存トレードの拘束判定は src/lib/trade.ts で「オークション拘束なし」へ縮退する。
// -----------------------------------------------------------------------------
export const tradeAuctions = pgTable('trade_auctions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  seller_user_id: uuid('seller_user_id').notNull(),
  // 意図的に FK なし（trade_offers.offered_user_card_id と同じ理由）
  offered_user_card_id: uuid('offered_user_card_id').notNull(),
  // ON DELETE SET NULL のため NULL 許容
  offered_card_id: uuid('offered_card_id'),
  offered_streamer_id: uuid('offered_streamer_id').notNull(),
  offered_card_snapshot: jsonb('offered_card_snapshot').$type<Json>().notNull(),
  ends_at: timestamp('ends_at', { withTimezone: true, mode: 'string' }).notNull(),
  selection_deadline: timestamp('selection_deadline', { withTimezone: true, mode: 'string' }).notNull(),
  // 'open' | 'completed' | 'cancelled' | 'expired'（CHECK 制約は DB 側で担保）
  status: text('status').notNull().default('open'),
  winning_bid_id: uuid('winning_bid_id'),
  request_id: uuid('request_id').notNull(),
  settle_request_id: uuid('settle_request_id'),
  completed_at: timestamp('completed_at', { withTimezone: true, mode: 'string' }),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  // 出品者が渡す offered_card_id のコピー枚数（1〜200。CHECK は DB 側で担保）。
  // offered_user_card_id（代表コピー）1枚 + tradeAuctionExtraCopies の offered_quantity - 1 枚。
  // デプロイ順の注意は tradeOffers.offered_quantity のコメントと同じ。
  offered_quantity: smallint('offered_quantity').notNull().default(1),
})

// 複数枚のオークション出品の、代表コピー以外のコピー（20261211000000）。書き込みは
// create_trade_auction RPC だけが行う。
export const tradeAuctionExtraCopies = pgTable('trade_auction_extra_copies', {
  auction_id: uuid('auction_id').notNull(),
  // 意図的に FK なし
  user_card_id: uuid('user_card_id').notNull(),
})

export const tradeAuctionBids = pgTable('trade_auction_bids', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  auction_id: uuid('auction_id').notNull(),
  bidder_user_id: uuid('bidder_user_id').notNull(),
  // ON DELETE SET NULL のため NULL 許容（表示はスナップショット）
  bid_card_id: uuid('bid_card_id'),
  bid_streamer_id: uuid('bid_streamer_id').notNull(),
  // 1〜10（CHECK は DB 側で担保）
  quantity: smallint('quantity').notNull(),
  bid_card_snapshot: jsonb('bid_card_snapshot').$type<Json>().notNull(),
  is_cross_channel: boolean('is_cross_channel').notNull(),
  // 'active' | 'withdrawn' | 'won' | 'lost'（CHECK 制約は DB 側で担保）
  status: text('status').notNull().default('active'),
  request_id: uuid('request_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const tradeAuctionBidItems = pgTable('trade_auction_bid_items', {
  bid_id: uuid('bid_id').notNull(),
  // 意図的に FK なし
  user_card_id: uuid('user_card_id').notNull(),
})

// -----------------------------------------------------------------------------
// トレードの「交換対象の制限」（配信者ごとの許可リスト, 20261124000000）
//
// 配信者 S は「交換対象リスト」W(S) を1つだけ持てる。S のカードが出品カード
// （オークションでは出品カード）になるとき、求めるカード（入札カード）に指定できるのは
// W(S) のカードだけ。設計は tasks/plans/trade-wanted-restriction.md v4。
//
//   rules: 配信者ごとに1行。行がある S のカードは W(S) 内のカードしか指定できない。
//          許可0件でも行は残り、その場合は誰も指定できない（fail-closed）。
//          行が無い配信者は制限なし。
//   items: 許可カード。(streamer_id, wanted_card_id) が主キー。出品カード自身を
//          含められる（リストは出品カードに依存しない）。
//
// 親子2テーブルにする理由は migration 冒頭の注記を参照（許可カードを全部削除しても
// 制限が外れない / 設定更新の直列化ロック行になる）。
// -----------------------------------------------------------------------------
export const tradeWantedAllowlistRules = pgTable('trade_wanted_allowlist_rules', {
  streamer_id: uuid('streamer_id').primaryKey(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const tradeWantedAllowlistItems = pgTable('trade_wanted_allowlist_items', {
  streamer_id: uuid('streamer_id').notNull(),
  wanted_card_id: uuid('wanted_card_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// -----------------------------------------------------------------------------
// card_exchange_rules / card_exchange_transactions（公式交換所）
// 根拠: 20261210000000_add_card_exchange_shop.sql（設計 tasks/plans/card-exchange-shop.md §4）
//
// rules は配信者の保存 API が直接書く。不変条件（id ごとの入力・受け取りの不変、
// 他配信者カードの拒否、総数 100、カード個別ルールの非循環）は DB のトリガーが強制し、
// 総数と循環は COMMIT 時に P0752 / P0753 として投げられる。
// transactions は RPC execute_card_exchange だけが書く（アプリは読み取り専用）。
// CHECK・partial UNIQUE・FK はこのファイルの方針どおり定義しない（実 DB 側が正）。
// -----------------------------------------------------------------------------
export const cardExchangeRules = pgTable('card_exchange_rules', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  streamer_id: uuid('streamer_id').notNull(),
  // 'rarity' | 'card'（CHECK 制約は DB 側で担保）
  rule_type: text('rule_type').$type<'rarity' | 'card'>().notNull(),
  // rule_type='rarity' のときだけ非 NULL
  input_rarity: text('input_rarity'),
  // rule_type='card' のときだけ非 NULL
  input_card_id: uuid('input_card_id'),
  // 1〜100（CHECK は DB 側で担保）
  input_quantity: smallint('input_quantity').notNull(),
  output_card_id: uuid('output_card_id').notNull(),
  // 1〜100（CHECK は DB 側で担保）
  output_quantity: smallint('output_quantity').notNull(),
  enabled: boolean('enabled').notNull().default(true),
  // true のとき、受け取りカードを未所持の視聴者にだけモザイク表示する(既定 false)。
  // 有効/無効と同じく保存 API で変更できる可変項目(設計 D6)。
  mosaic_output: boolean('mosaic_output').notNull().default(false),
  // true のとき、交換に出すカード(rule_type='card' の input_card_id)を未所持の
  // 視聴者にだけモザイク表示する(既定 false)。mosaic_output とは独立した可変項目で、
  // レアリティ別ルールでは true にできない(CHECK card_exchange_rules_mosaic_input_card_only)。
  mosaic_input: boolean('mosaic_input').notNull().default(false),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
  // 自動更新トリガーは無い。UPDATE する側が設定する
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

export const cardExchangeTransactions = pgTable('card_exchange_transactions', {
  id: uuid('id').primaryKey().default(sql`gen_random_uuid()`),
  user_id: uuid('user_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  // ON DELETE SET NULL のため NULL 許容（表示はスナップショット）
  rule_id: uuid('rule_id'),
  output_card_id: uuid('output_card_id'),
  // {ruleType, inputRarity | inputCard, inputQuantity, outputQuantity, outputCard}
  rule_snapshot: jsonb('rule_snapshot').$type<Json>().notNull(),
  // [{cardId, name, rarity, quantity}]
  consumed_items: jsonb('consumed_items').$type<Json>().notNull(),
  sets: smallint('sets').notNull(),
  // 消した / 作った user_cards.id（FK なし）
  consumed_user_card_ids: uuid('consumed_user_card_ids').array().notNull(),
  granted_user_card_ids: uuid('granted_user_card_ids').array().notNull(),
  // 冪等性キー（UNIQUE (user_id, request_id)）
  request_id: uuid('request_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().default(sql`now()`),
})

// =============================================================================
// database.ts（src/types/database.ts）と migrations（DDL）の食い違い一覧
// いずれも migration の DDL を正としてこのファイルへ反映済み。
//
// 1. DB に存在するが database.ts の Row 型に無い列:
//    - users.twitch_access_token / twitch_refresh_token / twitch_token_expires_at
//      （00004 で追加、DROP する migration は無い。トークンをアプリ層の型に露出
//      させない意図的な省略と思われるが、実 DB には存在するため定義した）
//    - cards.rarity_order（00014、GENERATED ALWAYS AS ... STORED。生成カラムで
//      insert / update 不可のため Row 型から省かれているが、select は可能）
//    - gacha_history.reward_id（00070 で追加。database.ts が未更新）
//
// 2. DB 型の相違:
//    - streamers.custom_rarities / card_pack_names は database.ts では string[] だが、
//      DB 型は text[] ではなく JSONB の文字列配列（00049 / 00062）。
//      jsonb().$type<string[]>() として実体に合わせた。
//
// 3. NULL 制約の相違（database.ts は non-null 扱いだが、DDL に NOT NULL が無く
//    DEFAULT のみの列。insert 時に DB 側で値が入るため実運用上 NULL はほぼ
//    発生しないが、DDL を正として .notNull() を付けていない）:
//    - streamers.is_active / created_at / updated_at
//    - users.twitch_scopes / twitch_has_sub / created_at / updated_at
//    - cards.is_active / hp / atk / def / spd / skill_type / skill_name /
//      skill_power / created_at / updated_at
//    - user_cards.obtained_at
//    - gacha_history.redeemed_at
//    - battles.turn_count / created_at
//    - battle_stats.total_battles / wins / losses / draws / win_rate / updated_at
//    - streamer_additional_gacha_rewards.created_at
//    - announcements.created_at / updated_at
//    - announcement_reads.read_at
//    - support_codes.memo
//    - streamer_storage_bonus.created_at
//    - twitch_bot_accounts.created_at / updated_at
//    - streamer_chat_sender_settings.created_at / updated_at
// =============================================================================

// #720: completion bonuses are outside the active collectible set.
export const packCompletionRewards = pgTable('pack_completion_rewards', {
  id: uuid('id').primaryKey().defaultRandom(),
  streamer_id: uuid('streamer_id').notNull(),
  collection_name: text('collection_name').notNull(),
  reward_card_id: uuid('reward_card_id').notNull(),
  created_at: timestamp('created_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
  updated_at: timestamp('updated_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});
export const packCompletionRewardGrants = pgTable('pack_completion_reward_grants', {
  id: uuid('id').primaryKey().defaultRandom(),
  twitch_user_id: text('twitch_user_id').notNull(),
  streamer_id: uuid('streamer_id').notNull(),
  collection_name: text('collection_name').notNull(),
  reward_card_id: uuid('reward_card_id').notNull(),
  granted_at: timestamp('granted_at', { withTimezone: true, mode: 'string' }).notNull().defaultNow(),
});
