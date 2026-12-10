# 設計: トレード出品側の複数枚指定（通常出品・オークション、1〜200枚）

- 状態: 設計案 v1（2026-12-10）。実装前に計画レビューを1回受ける（DB/migration・二重拘束・複数画面にまたがるため、CLAUDE.md「Review」の対象）。
- 対象ブランチ: `t3/trade-multi-card-listing`
- 前例（必読）:
  - `db/planetscale/migrations/20261011120000_trade_wanted_quantity.sql`（#1789: 欲しい側の ×N、compare-and-set、旧シグネチャの fail-closed ラッパー）
  - `db/planetscale/migrations/20261018030000_trade_auctions.sql`（#1791: `trade_copy_locked`、トリガー、オークション RPC 群）と `tasks/plans/issue-1791-trade-auction.md`
  - `db/planetscale/migrations/20261124000000_trade_wanted_allowlist_per_streamer.sql`（`accept_trade_offer` / `place_trade_auction_bid` / `trade_auction_bid_unsettleable_reason` の最新定義）

> 本書の行番号は 2026-12-10 時点の `c8ec6bac1` での値。

---

## 0. 確定要件と、この設計の中核の決定

| # | 要件 |
|---|---|
| R1 | 通常出品（`trade_offers`）で、同じカードを **1〜200枚** 出品できる |
| R2 | 出品枚数 `offered_quantity`（1〜200）と欲しい枚数 `wanted_quantity`（1〜10）の組み合わせはすべて許可する（N対M） |
| R3 | オークション（`trade_auctions`）の出品も 1〜200枚。入札側は今の「1種類 × 1〜10枚」のまま |
| R4 | 通常出品・オークション出品・入札のあいだで、拘束中のコピーを二重に使わせない |
| R5 | 作成フォーム・一覧・詳細・応諾・入札・成立・キャンセルの各画面と、利用ガイド（`messages/*.json`、`src/app/guide/trade/page.tsx`）を対応させる |

### 0.1 中核の不変条件（データモデル）

**採用: 「代表コピー + 追加コピー」方式。**

- `trade_offers.offered_user_card_id` / `trade_auctions.offered_user_card_id` は、今までどおり NOT NULL の **代表コピー**（選んだ N 枚のうち、`obtained_at, id` の順で最も古い1枚）を指す。
- 新しい子テーブル `trade_offer_extra_copies` / `trade_auction_extra_copies` には、**代表以外の N−1 枚だけ**を入れる。N=1 のときは子行が0件。
- 出品が持つコピーの集合は `{offered_user_card_id} ∪ 子テーブルの user_card_id` で、`offered_quantity = 1 + 子行の件数` が常に成り立つ（作成 RPC が保証し、応諾・成立・成立可否の判定で件数を検証する）。

**理由（不採用案との比較）:** 子テーブルに N 枚すべてを入れる案（全件方式）と比べた。判定基準は、backfill も旧関数の変更もせずに次の3つを正しく扱えるかどうか。

| 判定基準 | 代表+追加（採用） | 全件方式 |
|---|---|---|
| 既存の open 行（子行なし） | `offered_quantity` は既定値1、子行0件で、不変条件をそのまま満たす | backfill が必要（無ければ「子行0件=旧形式」という分岐が全経路に残る） |
| 旧アプリ（ロールバック後）が `trade_offers` に直接 INSERT する行 | 既定値1、子行0件で、そのまま正しい | 子行が作られない。AFTER INSERT トリガーで補うか、分岐が必要 |
| 旧 `create_trade_auction(text, uuid, integer, uuid)` が作る行 | 1枚出品としてそのまま正しい。旧関数は変更しない | 旧関数の置き換えが必要 |

さらに、既存の部分 UNIQUE `idx_trade_offers_open_user_card` が代表コピーをそのまま守り続ける。そのため、旧アプリが同じコピーを重ねて出品したときの従来の 23505 → `TRADE_CARD_ALREADY_LISTED` の挙動も変わらない。

全コピーの列挙は SQL ヘルパー（§1.3）に閉じ込め、各 RPC は「代表 + 追加」を直接書かない。

### 0.2 「拘束」の定義（R4）

`trade_copy_locked(user_card_id)` を正本とする今の方式（拘束専用テーブルは作らない。#1791 計画レビュー M9）を続け、追加コピーを判定に加える。すべての拘束取得・移転経路は「対象 user_cards 行を id 昇順で FOR UPDATE → ロック後に所有を確認 → 拘束を判定（別の文として評価）」の同じ手順を踏む。これで同じコピーをめぐる競合は行ロックで直列化される（#1791 計画レビュー M2 と同じ）。

---

## 1. DB スキーマ・マイグレーション設計

新しい migration: `db/planetscale/migrations/20261211000000_trade_multi_copy_listing.sql`（日時は実装時に決める）。

```
-- migration-transaction: required
-- migration-providers: planetscale
SET LOCAL lock_timeout = '5s';   -- 既存の trade_offers / trade_auctions に ALTER と CREATE OR REPLACE を行うため（20261018030000 と同じ理由）
```

`app-first` ヘッダーは付けない（DB 先行で安全。§1.9）。

### 1.1 列の追加（expand のみ）

```sql
ALTER TABLE public.trade_offers
  ADD COLUMN offered_quantity smallint NOT NULL DEFAULT 1,
  ADD CONSTRAINT trade_offers_offered_quantity_range
    CHECK (offered_quantity BETWEEN 1 AND 200);

ALTER TABLE public.trade_auctions
  ADD COLUMN offered_quantity smallint NOT NULL DEFAULT 1,
  ADD CONSTRAINT trade_auctions_offered_quantity_range
    CHECK (offered_quantity BETWEEN 1 AND 200);
```

- PostgreSQL 11 以降、定数 DEFAULT 付きの `ADD COLUMN ... NOT NULL` はテーブルを書き換えない（カタログ更新だけで済む）。CHECK の検証は、履歴（completed / cancelled）を含む全行を走査する。既存行はすべて1なので必ず通る。同じ形（`smallint NOT NULL DEFAULT 1` と CHECK の同時追加）の `20261011120000` が、本番と preview に適用済みである。
- 上限 200 は `src/lib/trade.ts` に新設する `TRADE_MAX_OFFERED_QUANTITY = 200` と一致させる（`TRADE_MAX_WANTED_QUANTITY` と同じ防御的二重化。理由は 20261011120000 冒頭の注記と同じ）。
- `wanted_quantity`（1〜10）は変えない。N対M の組み合わせに追加の制約は設けない（R2）。

### 1.2 子テーブル（追加コピー）

```sql
CREATE TABLE public.trade_offer_extra_copies (
  offer_id uuid NOT NULL REFERENCES public.trade_offers(id) ON DELETE CASCADE,
  -- offered_user_card_id と同じ理由で FK を張らない（user_cards 行は削除されうるため、FK CASCADE だと成立済みの履歴が消える）
  user_card_id uuid NOT NULL,
  PRIMARY KEY (offer_id, user_card_id)
);
-- trade_copy_locked() の判定用。UNIQUE にはしない（completed / cancelled の履歴では、同じコピーが別の出品に何度も現れうるため）
CREATE INDEX idx_trade_offer_extra_copies_user_card_id
  ON public.trade_offer_extra_copies (user_card_id);

CREATE TABLE public.trade_auction_extra_copies (
  auction_id uuid NOT NULL REFERENCES public.trade_auctions(id) ON DELETE CASCADE,
  user_card_id uuid NOT NULL,
  PRIMARY KEY (auction_id, user_card_id)
);
CREATE INDEX idx_trade_auction_extra_copies_user_card_id
  ON public.trade_auction_extra_copies (user_card_id);
```

- 形は `trade_auction_bid_items`（`src/lib/db/schema.ts:989`）と同じ。子行は作成時に1回だけ書き、以後は変わらない。拘束中かどうかは親の状態から導出する（`trade_auction_bid_items` と同じ考え方）。
- **open な追加コピーの重複は部分 UNIQUE で防げない。** 子テーブルに status 列が無いため。防ぐのは「行ロック + `trade_copy_locked`」で、入札コピー（`trade_auction_bid_items`）と同じ守り方になる。非正規化した status 列を子テーブルに持たせる案は、親との同期のずれが新たな不整合の原因になるので採らない。
- 権限は既存と同じく `REVOKE ALL ... FROM PUBLIC, anon, authenticated` と `GRANT SELECT, INSERT, UPDATE, DELETE ... TO service_role`。書き込みは新しい RPC だけが行う（アプリは読み取りにだけ使う）。

### 1.3 コピー列挙のヘルパー

```sql
-- 出品が持つコピーの全集合（代表 + 追加）。id 昇順の配列（ロック順に使う）
CREATE FUNCTION public.trade_offer_copy_ids(p_offer_id uuid) RETURNS uuid[]
LANGUAGE sql STABLE AS $$
  SELECT array_agg(c.user_card_id ORDER BY c.user_card_id)
  FROM (
    SELECT o.offered_user_card_id AS user_card_id FROM public.trade_offers o WHERE o.id = p_offer_id
    UNION ALL
    SELECT e.user_card_id FROM public.trade_offer_extra_copies e WHERE e.offer_id = p_offer_id
  ) c
$$;
-- public.trade_auction_copy_ids(p_auction_id uuid) も同じ形で作る
```

### 1.4 拘束判定の拡張

| 関数 | 変更 |
|---|---|
| `trade_copy_offer_extra_locked(uuid)`（新規） | `EXISTS (SELECT 1 FROM trade_offer_extra_copies e JOIN trade_offers o ON o.id = e.offer_id WHERE e.user_card_id = $1 AND o.status = 'open')` |
| `trade_copy_auction_locked(uuid)`（置き換え） | 既存の2条件に、**オークションの追加コピー**（`trade_auction_extra_copies` JOIN `trade_auctions` で `status='open' AND trade_auction_holds_cards(a.id)`）を OR で加える |
| `trade_copy_locked_excluding(uuid, p_offer_id uuid, p_auction_id uuid, p_bid_id uuid)`（新規） | 拘束の全経路（通常出品の代表・通常出品の追加・オークションの代表・オークションの追加・有効な入札）を列挙する。指定した出品・オークション・入札の拘束は数えない（NULL なら除外なし）。応諾・成立で「このトランザクションの対象以外に拘束されていないか」を確かめる防御に使う |
| `trade_copy_locked(uuid)`（置き換え） | `trade_copy_locked_excluding($1, NULL, NULL, NULL)` |

- すべて `LANGUAGE sql VOLATILE`。既存と同じく、`clock_timestamp()` を使う `trade_auction_holds_cards` を呼ぶため。
- `settle_trade_auction` が自前で拘束を列挙している防御（20261018030000 の 1221〜1246 行付近、`v_listed_count`）は、`trade_copy_locked_excluding(target, NULL, v_auction.id, v_bid.id)` に置き換える。こうしないと、新しく増える追加コピーの経路が判定から漏れる。
- アプリ（`src/lib/trade.ts` の `copyLockedExpr` 521行）は `public.trade_copy_locked()` を呼んでいるだけなので、**アプリ側の変更は要らない**。`listTradeableOwnedCopies`・`acceptStateFor`・作成の事前チェックは、DB 関数の置き換えだけで追加コピーを拘束中として扱うようになる。旧アプリ（ロールバック後）も同じ関数を呼ぶので、自動的に正しく表示される。

### 1.5 トリガー `trade_offers_enforce_copy_lock`（置き換え）

旧アプリ（ロールバック後）は、今後も `trade_offers` へ直接 INSERT する。旧アプリが出品しようとするコピーが**別の open な通常出品の追加コピー**だった場合、部分 UNIQUE（代表コピーだけが対象）では検出できない。そこで、トリガーの拘束判定を次のように広げる。

```sql
IF public.trade_copy_auction_locked(NEW.offered_user_card_id)
   OR public.trade_copy_offer_extra_locked(NEW.offered_user_card_id) THEN
  RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'TRADE_CARD_LOCKED';
END IF;
```

- エラーは既存の `P0001 TRADE_CARD_LOCKED` を使い回す。今のアプリは `isTradeOfferTriggerError`（`src/lib/trade.ts:561`）でこれを `TRADE_CARD_ALREADY_LISTED` に読み替えるので、新しいコードは増えない。
- 通常出品の代表コピーどうしの重複は、今までどおり部分 UNIQUE の 23505 に任せる（旧アプリの既知の挙動を変えない）。
- 新しい作成 RPC が親行を INSERT するときもこのトリガーは発火するが、RPC が先に同じ行のロックを持っているので再ロックはすぐ通り、判定の結果も一致する。

### 1.6 通常出品の作成 RPC `create_trade_offer`（新規）

今の作成は、アプリの直接 INSERT（`createTradeOffer`、`src/lib/trade.ts:1109`）で行っている。N 枚の選定・ロック・親子の INSERT を1つのトランザクションで行うため、RPC に移す。

```
create_trade_offer(
  p_twitch_user_id text,
  p_offered_card_id uuid,
  p_offered_quantity smallint,
  p_wanted_card_id uuid,
  p_wanted_quantity smallint,
  p_request_id uuid
) RETURNS jsonb
```

**役割の分担。** 可視性（`cardVisibleTo`）・`trade_wantable`・交換対象の制限・チャネル設定のゲート・エラーの優先順位は、**今の TS の事前チェック（1回の読み取り）に残す**。可視性は、隠れたカードの存在を漏らさない順序で判定する必要があり、TS の規則（`src/lib/trade.ts` 冒頭）が正本だからである。RPC は「所有・拘束・枚数・上限・スナップショット」という、書き込みの正しさに必要な判定だけを行う。今の INSERT 経路も、ゲート類を書き込み時点では再確認していない（応諾 RPC が再確認する）ので、この分担で保証が弱くなることはない。

**手順（エラーは JSONB で返す方式。整合性の破れだけ例外）:**

1. 引数の NULL → `RAISE 'INVALID_ARGUMENTS'`。ユーザーの解決（見つからなければ `USER_NOT_FOUND`）。
2. **冪等リプレイ**（すべての検証より前）: `(offerer_user_id, request_id)` の行があれば、`{success:true, offer, offeredUserCardIds, idempotentReplay:true}` を返す。
3. 枚数の範囲（offered 1..200 / wanted 1..10）→ 範囲外なら `INVALID_QUANTITY`。`p_offered_card_id = p_wanted_card_id` → `SAME_CARD`。
4. カード定義: 出品カードの `cards` 行が無い → `CARD_NOT_OWNED`。`is_active IS NOT TRUE` → `OFFERED_CARD_INACTIVE`。求めるカードの行が無い、または無効 → `WANTED_CARD_UNAVAILABLE`（TS の事前チェックを経ない呼び出しへの防御）。
5. **候補コピーのロック（3段構成の (1)）**: `user_id = me AND card_id = p_offered_card_id AND NOT trade_copy_locked(id)` を `ORDER BY id FOR UPDATE` する（LIMIT なし。accept の (1) と同じ）。
6. ロック後にリプレイを再確認する（同じ requestId の並行再送が上のロックで直列化されるため。`create_trade_auction` と同じ）。
7. **出品上限**: open な通常出品と拘束中のオークションの合計が 10 以上なら `OFFER_LIMIT`。数えるのは**出品の件数**で、枚数ではない（200枚の出品も1件と数える。§4.1）。
8. **(2) 選定**: 同じ条件で `ORDER BY obtained_at, id LIMIT p_offered_quantity` を選ぶ（FOR UPDATE を付けない理由は 20261011120000 の注記と同じ）。件数が足りなければ `NOT_ENOUGH_CARDS`。
9. **(3) 選定行の再ロックと数え直し**: `id = ANY(v_ids) ORDER BY id FOR UPDATE` のあと、別の文で `user_id = me AND NOT trade_copy_locked(id)` を数える。N 枚に満たなければ `NOT_ENOUGH_CARDS`（ここまで何も書いていない）。
10. INSERT: 親行（`offered_user_card_id = v_ids[1]`（最古）、`offered_quantity = N`、`wanted_quantity`、スナップショットは `cards` から RPC が作る）を入れ、続けて子行（`v_ids[2:]`）を入れる。`is_cross_channel` は生成列なので指定しない。
11. 子行の INSERT 件数が N−1 でなければ `RAISE 'TRADE_OFFER_COPY_INSERT_MISMATCH'`（防御。部分的な INSERT をコミットさせない）。
12. `{success:true, offer: to_jsonb(row), offeredUserCardIds: (v_ids を id 昇順に並べたもの), idempotentReplay:false}` を返す。

部分 UNIQUE の 23505（リプレイの競合など）は RPC の中で捕まえない。アプリが従来どおり処理する（§2.1）。

### 1.7 応諾 `accept_trade_offer`（5引数版を新設し、4引数版はラッパーにする）

```
accept_trade_offer(
  p_twitch_user_id text, p_trade_offer_id uuid, p_request_id uuid,
  p_expected_wanted_quantity smallint,
  p_expected_offered_quantity smallint
) RETURNS jsonb
```

20261124000000 の4引数版（85〜375行）からの変更点:

1. **枚数の照合（compare-and-set）**: 冪等リプレイ判定の後で、`wanted_quantity <> p_expected_wanted_quantity OR offered_quantity <> p_expected_offered_quantity` なら `QUANTITY_MISMATCH` を返す。受け取る側の枚数も照合するのは、「利用者が画面で見て同意した内容」以外では成立させない原則（#1789）を両側にそろえるため。受け取る枚数が多い場合でも、同意していない取引の成立は避ける。
2. **出品コピーの実在チェック（ロック順2番目）を N 枚に広げる**: `v_offered_ids := trade_offer_copy_ids(offer.id)`。後述の一括ロックの後に、`user_id = offerer_user_id` の件数が `offered_quantity` と一致し、かつ `array_length(v_offered_ids) = offered_quantity`（子行が欠けていない）ことを確かめる。満たさなければ、今と同じく `cancelled` に更新して `OFFER_INVALID` を返す。
3. **出品コピーへの防御**: `trade_copy_locked_excluding(id, offer.id, NULL, NULL)` が真の出品コピーが1枚でもあれば `OFFER_INVALID`（cancelled にする）。作成 RPC が排他を保証しているので、正常な経路では到達しない。それでも過去の不整合（`db-readonly-check-trade-offer-ownership*.yml` が観測している種類のもの）が残っていた場合に、他の拘束に使われているコピーを移さないための防御。settle の `v_listed_count`（レビュー任意1）と同じ考え方。
4. **ロック順の統一（デッドロック対策）**: 今は「出品者のコピー → 応諾者の候補 → 選定行」の順に3回ロックしている。これを、出品コピーと応諾者の候補を**1つの文で id 昇順に**ロックする形に改める。

   ```sql
   PERFORM 1 FROM user_cards
   WHERE id = ANY (v_offered_ids)
      OR (user_id = v_user_id AND card_id = v_offer.wanted_card_id AND NOT public.trade_copy_locked(id))
   ORDER BY id
   FOR UPDATE;
   ```

   `place_trade_auction_bid` が「入札者のコピー + 出品コピー」を1文でロックしているのと同じ形。2つの集合はカードの種類が違う（`trade_offers_different_cards` CHECK）ので重ならない。全体が id 順になるので、応諾・入札・成立・作成のあいだの循環待ちは、各 RPC の「選定行の再ロック」（3段構成の (3)）でしか起こらない**はず**。ただしこれは**未検証の推論**で、§5.3 の S-M2〜S-M4 で確かめる。理論上残る 40P01 は、今と同じくアプリ側の1回再試行で扱う。

   **性能上の注意（未検証）:** `id = ANY(...) OR (user_id = ... AND card_id = ...)` の OR 条件が、最大のテーブルである `user_cards` を全件走査せず、主キーと `idx_user_cards_user_card` の BitmapOr になることを確かめる必要がある。§5.2 で `EXPLAIN` の確認手順を設ける。全件走査になる場合は、2つの集合を `UNION` した id の配列を先に作り、`WHERE id = ANY(v_all_ids) ORDER BY id FOR UPDATE` の1文にする（id 昇順の1文という性質は保たれる）。
5. 支払いコピーの選定と数え直し（(2)(3)）は今のまま（`trade_copy_locked` は §1.4 で追加コピーを含むようになる）。
6. **移転**: 支払い側の UPDATE（件数 = `wanted_quantity`、合わなければ例外）の後、出品側を `UPDATE user_cards SET user_id = acceptor, obtained_at = now() WHERE id = ANY(v_offered_ids) AND user_id = offerer`。件数が `offered_quantity` と合わなければ `RAISE 'TRADE_OFFER_TRANSFER_MISMATCH'`。今の出品側 UPDATE は件数を見ていないので、ここで検査を加える。
7. **返却 JSON**: 既存キーはすべて維持し、意味も変えない。追加するキー:

   | キー | 値 | リプレイ時 |
   |---|---|---|
   | `receivedUserCardId`（既存） | 代表コピー（= `offered_user_card_id`） | 同じ |
   | `receivedUserCardIds`（追加） | 出品コピーの全集合（id 昇順） | 子テーブルから同じ値を返す（再送しても同じ結果） |
   | `offeredQuantity`（追加） | `offered_quantity` | 同じ |
   | `givenUserCardId`（既存） | 支払いコピーの最古の1枚 | 同じ |
   | `givenUserCardIds`（追加、初回のみ） | 支払いコピーの全集合 | 返さない（保存していないため。ルートの再構成に任せる。§2.4） |

   今のアプリ（ロールバック先）の検証 `isValidTradeAcceptRpcResult`（`src/lib/trade.ts:2293`）は、キーの有無と型だけを見るので、キーが増えても通る。

**4引数版（`CREATE OR REPLACE`、本体をラッパーに置き換える）:**

```sql
-- 今のアプリ（ロールバック先）用。受け取り枚数1として5引数版を呼ぶ。
-- ×N の出品には QUANTITY_MISMATCH が返る。今のアプリは ACCEPT_ERRORS で
-- TRADE_OFFER_UNAVAILABLE(409) に対応付け済み（src/app/api/trades/[id]/accept/route.ts:47）で、何も移転しない。
v_result := public.accept_trade_offer(p_twitch_user_id, p_trade_offer_id, p_request_id, p_expected_quantity, 1::smallint);
RETURN v_result;
```

**3引数版**は今のまま（4引数版を呼び、`QUANTITY_MISMATCH` を `OFFER_NOT_OPEN` に読み替える）。出品枚数の不一致も同じ `QUANTITY_MISMATCH` で4引数版から上がってくるので、読み替えリストの変更は要らない。成立済みの冪等リプレイは、5引数版が枚数照合より前に返すので、どの版から再送しても成功する。

### 1.8 オークションの RPC

#### `create_trade_auction`（5引数のオーバーロードを追加）

```
create_trade_auction(p_twitch_user_id text, p_offered_card_id uuid, p_offered_quantity smallint,
                     p_duration_hours integer, p_request_id uuid) RETURNS jsonb
```

- 4引数版（`text, uuid p_user_card_id, integer, uuid`）は**変更しない**。1枚のオークションとしてそのまま正しい（§0.1）。引数の数が違うので、オーバーロードの解決は一意になる。DEFAULT 引数は使わない（呼び出しが曖昧になるため）。
- 手順は今の4引数版（20261018030000 の 630〜736行）に、通常出品の作成 RPC と同じ3段構成の選定を組み合わせたもの: リプレイ → 期限の検証 → 枚数の検証 → 候補のロック → リプレイの再確認 → カードの有効性 → `trade_enabled` → 出品上限 → (2) の選定 → (3) の再ロックと数え直し（`NOT_ENOUGH_CARDS`）→ 親行（代表 = 最古）と子行の INSERT。
- 返り値: `{success, auction: to_jsonb(row)（offered_quantity を含む）, offeredUserCardIds, idempotentReplay}`。

#### `place_trade_auction_bid`（6引数版を新設し、5引数版はラッパーにする）

```
place_trade_auction_bid(p_twitch_user_id text, p_auction_id uuid, p_bid_card_id uuid,
                        p_quantity smallint, p_request_id uuid,
                        p_expected_offered_quantity smallint) RETURNS jsonb
```

20261124000000 の 404〜656行からの変更点:

1. 冪等リプレイの後で `v_auction.offered_quantity <> p_expected_offered_quantity` なら `QUANTITY_MISMATCH` を返す。入札者は「×N をもらう」と画面で見て入札したことになる。
2. 出品コピーのロック: `OR id = v_auction.offered_user_card_id` を `OR id = ANY(v_offered_ids)` にする（`v_offered_ids := trade_auction_copy_ids(auction.id)`）。
3. 「出品者がまだ持っていて、open な通常出品に使われていない」の確認を N 枚に広げる。`user_id = seller` の件数が `offered_quantity` に満たない、または `trade_copy_locked_excluding(id, NULL, auction.id, NULL)` が真のコピーが1枚でもあれば `AUCTION_NOT_OPEN`（意味は今と同じ）。
4. 入札コピーの選定・数え直し・状態更新は今のまま。

**5引数版（`CREATE OR REPLACE`、本体をラッパーに置き換える）:** 6引数版を `p_expected_offered_quantity = 1` で呼び、`QUANTITY_MISMATCH` を `AUCTION_NOT_OPEN` に読み替える。今のアプリの `RPC_ERRORS`（`src/lib/trade-auction.ts:128`）は未知のコードを受け取ると throw して 500 になるため、今のアプリが知っているコードへ読み替える。

#### `settle_trade_auction`（5引数版を新設し、4引数版はラッパーにする）

```
settle_trade_auction(p_twitch_user_id text, p_auction_id uuid, p_bid_id uuid, p_request_id uuid,
                     p_expected_offered_quantity smallint) RETURNS jsonb
```

20261018030000 の 1096〜1281行からの変更点:

1. リプレイの後で `offered_quantity <> p_expected_offered_quantity` なら `QUANTITY_MISMATCH`。出品者は作成時に N を選んでいるが、成立の画面が古いバンドルだと「1枚を渡す」と表示される。手放す枚数が画面と違う状態での成立を防ぐ。
2. ロック: `id = ANY(v_item_ids || v_offered_ids) ORDER BY id FOR UPDATE`（今と同じ1文の id 昇順で、対象を N 枚に広げるだけ）。
3. 所有の数え直し: `v_owned_count <> v_bid.quantity + 1` を `<> v_bid.quantity + v_auction.offered_quantity` にし、`array_length(v_offered_ids) = offered_quantity`（子行が欠けていない）も確かめる。
4. 防御の `v_listed_count` を `trade_copy_locked_excluding(target, NULL, v_auction.id, v_bid.id)` に置き換える（§1.4）。
5. 出品側の UPDATE: `WHERE id = ANY(v_offered_ids) AND user_id = seller` とし、件数チェック `<> 1` を `<> offered_quantity` にする。
6. 返却: 既存キー（`givenUserCardId` は代表コピー、`receivedUserCardIds` と `quantity` は入札側）の意味は**変えない**。`givenUserCardIds`（出品コピーの全集合、id 昇順。リプレイ時も子テーブルから同じ値）と `offeredQuantity` を追加する。今のアプリの `received.length !== quantity` の検査（`src/lib/trade-auction.ts:1254`）は入札側のことなので、そのまま通る。

**4引数版（ラッパー）:** 5引数版を期待枚数1で呼び、`QUANTITY_MISMATCH` を `AUCTION_NOT_OPEN` に読み替える。

#### `trade_auction_bid_unsettleable_reason`（置き換え）

20261124000000 の 658行以降の定義で、「出品コピーが出品者のもとにある」の EXISTS を、`trade_auction_copy_ids` の全件について所有件数 = `offered_quantity`（かつ配列の長さ = `offered_quantity`）を確かめる検査に置き換える。満たさなければ `AUCTION_BID_INVALID`。入札者が取り下げられる入札と、出品者が選べない入札が常に一致する性質（#1791）は保たれる。

#### `withdraw_trade_auction_bid` / `cancel_trade_auction` / `trade_auction_holds_cards`

変更しない。追加コピーの拘束は親の状態から導出するので、取消や流札になった時点で、追加の書き込みなしに解放される。

### 1.9 デプロイ窓とロールバックへの備え（expand-only）

`planetscale-migrate.yml` は push 時に migration を適用し、アプリは Workers Builds が別系統でデプロイする。そのため、通常は **DB が先に新しくなる**（`docs/QA.md`「migrationとアプリの適用順序」）。

| 状態 | 挙動 | 安全性 |
|---|---|---|
| **新 DB + 今のアプリ**（DB 先行の窓・アプリのロールバック後） | 今のアプリは4引数の accept・5引数の bid・4引数の settle・4引数の create_trade_auction・直接 INSERT を使う。×N の出品が無ければ、すべて従来どおり成立する。×N の出品・オークションに対しては、ラッパーが既知のコード（`QUANTITY_MISMATCH` → 409 / `AUCTION_NOT_OPEN`）で拒否し、何も移転しない。一覧では ×N の出品が「1枚」に見える（今のアプリは `offered_quantity` を知らないため）が、成立はできない | fail-closed。データは壊れない。拘束の表示は DB 関数経由なので正しい |
| **新アプリ + 旧 DB**（migration の失敗・遅延） | Drizzle の `tradeOffers` / `tradeAuctions` の全行 select と `.returning()` が `offered_quantity` を参照して 42703、新しい RPC は 42883 になる。トレードの読み書きがエラーになり、migration の適用後に自然に復旧する。誤った結果を返したり書いたりすることは無い | 20261124000000 の前例どおり、**アプリ側の縮退は入れない**。理由: (1) 通常の順序は DB 先行で、この窓は migrate の失敗時だけ起こる。(2) #1789 型の縮退（全行を1枚とみなす読み取り + 書き込みは旧経路）は、Drizzle の全行定義を「狭い別定義」に分ける大きな変更を要し、窓が閉じた後には不要なコードになる。(3) 書き込みが誤った結果を残すことは無い。代わりに、リリース手順で「planetscale-migrate の成功を、アプリのデプロイ前に確認する」ことを昇格 PR の確認項目に加える |
| migration のロールバック | expand-only のため行わない（列とテーブルを残したまま、アプリだけを戻す。上の1行目の状態になる） | — |

**今のバンドル（古い JS）+ 新しいサーバー**の場合: 古いバンドルは accept で `offeredQuantity` を送らない。サーバーは既定値1で照合し、×N の出品には 409 を返す。作成では `offeredUserCardId` だけを送り、旧経路（1枚）で作成される（§2.1）。

**新しいバンドル + ロールバック後のサーバー**の場合（ロールバック前から開いていたタブ）: 新しいバンドルは常にカード形式（`offeredCardId`）で送る。旧ルートは `offeredUserCardId` が無いと 400 を返す（`src/app/api/trades/route.ts:106-122`、`auctions/route.ts:90-97`）。そのため起きるのは「作成が 400 になる（1枚の出品も含む）。何も書かれない」で、×N のつもりの出品が1枚で登録されることは**起こらない**。応答の枚数を検査する仕組み（`errorTradeQuantityMismatch` 型）は守る経路が無いので、出品枚数については作らない（YAGNI）。

1枚の出品もカード形式で送る（旧形式は使わない）。旧形式で送れば、ロールバック中も1枚の出品だけは成功する。しかし、フォームが選んだコピーの ID が古くなる問題と経路の二重化が残る。ロールバックは一時的な状態で、その間の 400 は fail-closed（何も書かれない）なので、経路を1本にする方を選ぶ。

---

## 2. API・バックエンド設計

### 2.1 通常出品の作成 `POST /api/trades`（`src/app/api/trades/route.ts`）

**リクエスト（追加分）:**

```jsonc
{
  "offeredCardId": "uuid",        // 新しい形式: カード定義を指定する（サーバーが空きコピーから最古 N 枚を選ぶ）
  "offeredQuantity": 3,           // 1..TRADE_MAX_OFFERED_QUANTITY(200)。省略時は1
  "offeredUserCardId": "uuid",    // 旧形式（古いバンドル用）。offeredCardId と同時に送ったら 400
  "wantedCardId": "uuid", "wantedQuantity": 1, "requestId": "uuid"
}
```

- 検証: `offeredCardId` と `offeredUserCardId` のどちらか一方だけを受け付ける。`offeredQuantity` は整数で 1..200。`offeredUserCardId` と一緒に `offeredQuantity > 1` が来たら 400。
- `createTradeOffer`（`src/lib/trade.ts:1109`）の変更:
  - 入力を `{ offered: { kind: "copy", userCardId } | { kind: "card", cardId, quantity } }` にする。
  - 事前チェックの読み取り（`runChecks`）では、出品側を「copy」なら今の JOIN、「card」なら `cards` の JOIN にし、加えて「空きコピー数」`count(*) FILTER (WHERE NOT trade_copy_locked(id))` を読む。空きコピー数が quantity に満たなければ、新しいコード `TRADE_NOT_ENOUGH_CARDS`（409）を返す。既存の API コード `trade-api.ts:88` を再利用する。
  - 書き込みは、**card 形式なら `create_trade_offer` RPC**、copy 形式なら今の直接 INSERT（古いバンドル用。数リリース後に撤去する Issue を起票する）。quantity=1 の card 形式も RPC を通す（経路を1本にする）。
  - RPC の結果の対応付け: `NOT_ENOUGH_CARDS` → `TRADE_NOT_ENOUGH_CARDS`、`OFFER_LIMIT` → `TRADE_OFFER_LIMIT`、`CARD_NOT_OWNED` → `TRADE_CARD_NOT_OWNED`、`OFFERED_CARD_INACTIVE`・`SAME_CARD`・`WANTED_CARD_UNAVAILABLE` は既存の同名コード、`INVALID_QUANTITY` → `INVALID_REQUEST`。未知のコードは throw して 500（`runAuctionRpc` と同じく、成功に見せない）。RPC の 40P01 は1回だけ再試行する（`acceptTradeOffer` と同じ方針）。
  - `maskOfferRow` によるマスクは、RPC の結果の行に対して今と同じく行う。
  - RPC が返す `to_jsonb(row)` は、Drizzle の `.returning()` と時刻文字列の形式が違う（`timestamptz` の JSON 表現）。そこで、RPC の結果からは `id` だけを取り、Drizzle で1回読み直して `TradeOfferRow` を得る（`findOfferByCreateRequest` を流用する）。こうすると、型と形式が今の INSERT 経路と同じになる。読み直しは commit 後に行うので、失敗した場合は `maskOfferRow` と同じく fail-closed で扱う（出品はできているものとして、名前と画像を伏せて返す）。
- **応答**: `tradeOffer` に `offeredQuantity` を追加する。`offeredUserCardId` は代表コピーとして残す。
- requestId: フォームが選択キーに **出品枚数を含める**（`${offeredCardId}:${offeredQuantity}:${wantedCardId}:${wantedQuantity}`）。枚数を変えて再送したときに、古い出品がリプレイで返らないようにする。

### 2.2 オークションの作成 `POST /api/trades/auctions`

- リクエスト: `{ offeredCardId, offeredQuantity, durationHours, requestId }`（新しい形式）と、`{ offeredUserCardId, durationHours, requestId }`（旧形式）のどちらか。
- `createTradeAuction`（`src/lib/trade-auction.ts:1010`）は、card 形式なら5引数の RPC を、copy 形式なら4引数の RPC を呼ぶ。
- 応答の `auction` に `offeredQuantity` を追加する（完了画面とマイトレードの表示用）。

### 2.3 入札・成立

- `POST /api/trades/auctions/[id]/bids`: body に `offeredQuantity`（画面で見た出品枚数。省略時は1）を追加する。`placeTradeAuctionBid` は6引数の RPC を呼ぶ。
- `POST /api/trades/auctions/[id]/settle`: body に `offeredQuantity` を追加する。`settleTradeAuction` は5引数の RPC を呼ぶ。応答に `givenUserCardIds` と `offeredQuantity` を追加する。`givenUserCardId` は残す。
- `RPC_ERRORS` に `QUANTITY_MISMATCH: "TRADE_AUCTION_QUANTITY_MISMATCH"` を追加する。新しい API コード（409、文言は「表示が古くなっています。再読み込みしてください」）にし、`trade-api.ts` のステータス表とメッセージ表にも加える。UI は、このコードを受け取ったら詳細を読み直す。

### 2.4 応諾 `POST /api/trades/[id]/accept`

- body に `offeredQuantity` を追加する（省略時は1。古いバンドルは「1枚もらう」としか表示していないので、×N の出品は 409 で拒否される）。検証は 1..200 の整数。
- `acceptTradeOffer` / `callAcceptTradeOfferRpc`（`src/lib/trade.ts:2335`）は5引数版を呼ぶ。
- `isValidTradeAcceptRpcResult` に、成功時の `receivedUserCardIds` が UUID の配列で長さが `offeredQuantity` と等しく、`receivedUserCardId` を含むことの検査を加える。
- 監査ログ "Card trade completed" に `offeredQuantity` と `receivedUserCardIds` を追加する。`givenUserCardIds` は、RPC が返したとき（初回の応諾）はその値を使い、リプレイ時は今の再構成（`getTradeOfferAuditParticipants`）にする。200枚の UUID は約 7.4KB になる。Workers のログ1行の上限の具体値は**未確認**なので、実装時に Cloudflare の公式ドキュメントで確かめる。上限が不安な場合は、ID を配列ではなく件数と先頭数件にする。
- 応答: `...result` を広げているので、`receivedUserCardIds` と `offeredQuantity` は自動的に含まれる。

### 2.5 一覧・詳細・マイトレード（読み取り）

- `TradeOfferDto` に `offeredQuantity: number`、`TradeAuctionDto` に `offeredQuantity: number` を追加する。`toOfferDto`（1669行）と `toAuctionDto`（`trade-auction.ts:457`）に1行ずつ足す。`offerRowFields`（310行）は `wanted_quantity` と同じく `mapWith(Number)` で読む。
- `offeredUserCardId`（自分の出品だけに返す）は代表コピーのまま。追加コピーの ID は一覧に出さない（第三者がコピーを追跡できないようにする方針（1693行の注記）は維持する。キャンセルは出品 ID で行うので不要）。
- `canAccept`（`acceptStateFor`）は応諾者の支払い側だけを見るので変更しない。
- `listTradeableOwnedCopies` は1コピー1行のまま。200枚を出品するには利用者が200枚以上を持っている必要があり、その場合は1チャネル分の結果が数百行になる。これは今も同じ（`ownedCount` の window 関数）なので許容する。性能が問題になったら、カード単位に集計する版を別 Issue で検討する（YAGNI）。

### 2.6 「1コピー前提」の洗い出しと対応

| 箇所 | 前提 | 対応 |
|---|---|---|
| `accept_trade_offer` の出品側の実在チェック・UPDATE | 1行 | §1.7 で N 枚にする |
| `place_trade_auction_bid` の出品コピーのロックと確認 | `offered_user_card_id` だけ | §1.8 |
| `settle_trade_auction` の `+1` と `<> 1` | 1枚 | §1.8 |
| `trade_auction_bid_unsettleable_reason` の EXISTS | 1枚 | §1.8 |
| `trade_offers_enforce_copy_lock` | 代表の重複は部分 UNIQUE で十分 | §1.5 で追加コピーも判定する |
| `trade_copy_locked` / `_auction_locked` | 代表だけ | §1.4 |
| `src/lib/trade-client.ts:317` `viewerSides` | 出品側の `quantity: 1` が固定値 | `offer.offeredQuantity` にする（MyTrades とキャンセル画面がそろう） |
| 監査ログ（accept / settle のルート） | 受け取るのは1枚 | §2.3・§2.4 |
| `db-readonly-check-trade-offer-ownership{,-production}.yml` | 代表コピーの所有者だけを数える | §2.7 |
| 通知 | — | トレード専用の通知モジュールは無い（`src` 全体で `trade_offers` / `trade_auctions` を参照するのは `src/lib/trade*.ts`・`schema.ts`・`src/app/api/trades` だけであることを grep で確認した）。対応は不要 |

#### 2.6.1 `trade_copy_locked` を経由せずに user_cards を移動・削除する経路（二重拘束の完全防止の根拠）

`db/planetscale/migrations/*.sql` 全体を `UPDATE (public.)user_cards` / `DELETE FROM (public.)user_cards` で grep し、`src` を `userCardsTable` / `user_cards` で grep した結果（2026-12-10）:

| 経路 | 挙動 | 区分 | 対応 |
|---|---|---|---|
| `accept_trade_offer`・`settle_trade_auction` の UPDATE | 所有者を移す | 今回の変更対象 | §1.7・§1.8 で N 枚にする |
| `exchange_duplicate_card_for_stones`（baseline 353行。`DELETE FROM user_cards` は 493行） | コピーを削除する。拘束を見ていない | **既存の穴**（休眠中。`src` に呼び出し元が無いことを grep で確認した） | 20261018030000 の注記（「公開する場合は判定の追加が必要」）がそのまま追加コピーにも及ぶ。`trade_copy_locked` を呼ぶ形で公開すれば、§1.4 の拡張で追加コピーも自動的に守られる。今回は変更しない。公開時の要件として、本書と関数のコメントに追記する |
| `user_cards.card_id` の FK `ON DELETE CASCADE`（baseline 3314行。カード定義の削除 `DELETE /api/cards/[id]`） | そのカードのコピーがすべて消える | 既存（設計どおり） | `trade_offers.offered_card_id` が `ON DELETE SET NULL` で NULL になり、応諾・成立で `OFFER_INVALID` / `AUCTION_BID_INVALID` になる。追加コピーも同じカードなので同時に消え、件数検査（§1.7 の2・§1.8）でも検出される。新しい穴は無い |
| `user_cards.user_id` の FK `ON DELETE CASCADE`（baseline 3322行。ユーザーの削除） | そのユーザーのコピーがすべて消える | 既存 | 出品者の削除では、`trade_offers` / `trade_auctions` の `offerer_user_id` / `seller_user_id` の FK CASCADE で出品ごと消え、子テーブルも CASCADE で消える。入札者の削除も同じ。新しい穴は無い |
| `execute_gacha_transaction`・`pack-completion-reward.ts`（`user_cards` は INSERT と LEFT JOIN の読み取りだけ） | 新しいコピーを作る | 対象外 | 既存のコピーを動かさない |
| `src/app/api/user-cards/route.ts`・`src/app/api/cards/route.ts` | 読み取りだけ（select） | 対象外 | — |
| `analysis/`（分析ダッシュボード） | `analysis/src` に `trade` を含むファイルは無い（grep） | 対象外 | トレードの件数・枚数の集計は無い |

結論: 今回の変更で**新しく生じる**「拘束を見ずにコピーを動かす経路」は無い。既存の穴は休眠中の `exchange_duplicate_card_for_stones` の1つだけで、§1.4 の拡張によって、公開時に必要な対応が増えることは無い（`trade_copy_locked` を呼べば追加コピーも含まれる）。

### 2.7 運用チェック YAML

`db-readonly-check-trade-offer-ownership.yml` と `-production.yml` に、次の件数の SELECT を**同じ文で**追加する（preview と production の SQL が一致していることは、`tests/unit/db-readonly-check-trade-offer-ownership-workflow.test.ts` の契約テストが固定している）。

- `open_offer_extra_copies_owner_mismatch`: open な出品の追加コピーのうち、今の所有者が出品者でないもの
- `open_offer_extra_copies_missing_copy`: open な出品の追加コピーのうち、user_cards 行が無いもの
- `open_offers_quantity_inconsistent`: open な出品のうち `offered_quantity <> 1 + 子行の件数` のもの（不変条件の観測）
- オークションについても同じ3つ（`status='open'` の行を対象にする。holds の判定は時刻に依存するので、観測では status だけで絞る）
- 子テーブルが無い環境（migration の適用前）では `to_regclass` が NULL を返し、後続の集計が失敗する。これは今の「観測不能」の扱いと同じ。

出力は件数だけにする（行データやユーザー識別子は出さない。今と同じ）。

---

## 3. フロントエンド UI・ガイド設計

### 3.1 作成フォーム `src/components/TradeCreateForm.tsx`

- `OwnedCardGroup` の `availableUserCardId` を `freeCount`（`!isListed` のコピー数）に置き換える。グループ化の関数 `groupOwnedCopies`（118行）で数える。「選べる」の判定は `freeCount > 0`。おすすめ順（`ownedCount > 1`）は今のまま。
- Step 1 でカードを選んだ後に、**「渡す枚数」**の入力を表示する（通常出品とオークションで共通）。
  - 上限は `min(freeCount, TRADE_MAX_OFFERED_QUANTITY)`。ページから `maxOfferedQuantity` を prop で渡す（`maxWantedQuantity` と同じ渡し方）。
  - **UI 部品の判断**: 選択肢が最大 200 個になるので、ネイティブの `<select>` は使いにくい。`<input type="number" min=1 max=上限 step=1 inputMode="numeric">` に「−」「＋」ボタンと「最大」ボタンを添える。値は送信時と blur 時に、整数への丸めと上限・下限での切り詰めを行う。今の `<select>` を採った理由（入力の解析が要らない。`TradeCreateForm.tsx:482` の注記）とは矛盾するので、その注記を「欲しい枚数（≤10）は select、渡す枚数（≤200）は数値入力」と書き直す。上限が 10 以下のとき（空きが少ないとき）は select にそろえる案もあるが、部品が切り替わると戸惑うので、渡す枚数は常に数値入力にする。
  - 出品カードを変えたら、渡す枚数を1に戻す。
- 送信: card 形式（`offeredCardId`、`offeredQuantity`）で送る。requestId の選択キーに枚数を含める（§2.1）。
- 応答の検査: 出品枚数については追加しない（§1.9。ロールバック後のサーバーはカード形式を 400 で拒否するので、枚数がずれて登録される経路が無い）。今の欲しい枚数の検査（`errorTradeQuantityMismatch`）はそのまま残す。
- 確認文: `createConfirmSummary*` を、渡す側・欲しい側の両方の枚数を受け取る1つの ICU メッセージにする。オークションの `createAuctionConfirmSummary` には `{count}` を加える。

### 3.2 表示の変更

| 画面 | ファイル | 変更 |
|---|---|---|
| ボードの行 | `TradeOfferRow.tsx`（120行付近） | 出品側の `TradeCardSummary` に `quantity={offer.offeredQuantity}` を渡す（×N のバッジは `TradeCardSummary` が既に持っている） |
| コレクション別の一覧 | `TradeCollections.tsx` | `TradeOfferRow` / `TradeAuctionRow` を使っているので、それぞれの変更で自動的に対応する |
| 応諾モーダル | `TradeAcceptModal.tsx` | 受け取る側に `quantity={offer.offeredQuantity}` を渡す。成功表示（112行付近）にも ×N を出す。POST の body に `offeredQuantity` を追加する。警告文 `confirmModalWarning` に「受け取る枚数」を加える |
| マイトレード・キャンセル | `MyTrades.tsx`・`TradeCancelModal.tsx` | `viewerSides` を直すだけで対応する（§2.6） |
| オークションの行・マイオークション | `TradeAuctionRow.tsx:51`・`MyTradeAuctions.tsx:130` | 出品カードに `quantity={auction.offeredQuantity}` を渡す |
| オークションの詳細 | `TradeAuctionDetail.tsx`（386行の出品カード、728行の入札確認、756行の成立確認） | 3か所に `quantity` を渡す。入札と成立の POST に `offeredQuantity` を追加する。`TRADE_AUCTION_QUANTITY_MISMATCH` を受け取ったら詳細を読み直す |
| 成立・取消の確認文 | `auctionSettleConfirmWarning`・`auctionCancelConfirmWarning` | 枚数を表示に入れる（「出品カード ×{count} は手元に戻り…」） |

×N のバッジの表示幅: `quantityBadge` は `×{count}` で、最大 `×200` の4文字。今のバッジの枠に収まるので、レイアウトの変更は要らない（実画面で確認する。§5.4）。

### 3.3 ガイド・メッセージ

- `messages/ja.json` と `messages/en.json` の両方を更新する（`tests/unit/i18n-message-parity.test.ts` が、両者のキー集合の深層一致を固定している）。
- `src/app/guide/trade/page.tsx`:
  - `offer.steps.cards.description` を「渡すカードと**渡す枚数（1〜{maxOffered}枚）**、欲しいカードと欲しい枚数（1〜{max}枚）」にする。`TRADE_MAX_OFFERED_QUANTITY` を import して渡す。
  - オークションの手順（`auction.steps…`。ja.json 2148行の「カードを1枚」）を「カードと枚数（1〜{maxOffered}枚）」にする。
  - タイムラインの例（2132行「ドラゴン1枚を」、2140行「ドラゴン1枚と」）は、例の数値を `exampleQuantities.ts` に移して変数にする（`EXAMPLE_AUCTION_OFFERED = 1` のままでもよいが、複数枚の例を1つ見せるなら2）。
  - `offer.example.caption` は既に `{give}` / `{want}` 変数になっている。`EXAMPLE_OFFER_GIVE` を2以上にして、N対M の例にする。
  - FAQ の「同じ1枚のカードを、出品・オークション・入札に重ねて使うことはできません」（2228行）は、複数枚の出品でも正しい。「出品した枚数ぶんのカードが使えなくなる」旨を1文足す。
  - `offer.rules.limit` に「出品の上限は件数で数えます（何枚まとめて出品しても1件）」を足す。
- `exampleQuantities.ts` の値の範囲を確かめるテスト（`trade-guide-page.test.tsx` 等）の上限を、`TRADE_MAX_OFFERED_QUANTITY` に合わせて更新する。

---

## 4. エッジケース・セキュリティ・パフォーマンス

### 4.1 規模とクエリ数

- **作成（最大200枚）**: RPC の呼び出し1回で、文の数は一定（候補のロック1・選定1・再ロック1・数え直し1・INSERT 2）。子行の INSERT は `SELECT unnest(...)` の1文。`trade_copy_locked` は1行あたり索引の探索が数回なので、利用者がそのカードを数百枚持っていても数 ms 程度で済む見込み（**未計測の見積もり**。§5.3 の並行スクリプトで所要時間を記録する）。
- **応諾（200 + 10枚）**: 一括ロックの1文が、出品200行と応諾者の候補（そのカードの所持全件）をロックする。`FOR UPDATE` の行数は数百で、PostgreSQL のロックは行のヘッダーに記録される（ロックテーブルを消費しない）ため、件数による問題は無い。UPDATE は2文。
- **成立（200 + 10枚）**: 同じ規模。
- **出品上限**: 件数で数えるので、1人が拘束できるコピーは最大で 10件 × 200枚 = 2000枚（加えて入札 10件 × 10枚）。乱用の目安として許容する。枚数の上限を別に設ける要件は無い。

### 4.2 並行性

| 競合 | 直列化の仕組み | 結果 |
|---|---|---|
| 同じ利用者が同じカードを並行して2回、それぞれ N 枚で出品する | 両方の RPC が候補の全件を id 順でロックする。後から来た方はロックを待ち、(2) の選定と (3) の数え直しで、先に commit された出品の拘束を見る | 合計が空きを超えれば、後の方が `NOT_ENOUGH_CARDS`。二重の拘束は起きない |
| 出品の作成と、同じコピーへの入札・オークション作成・応諾の支払い | すべて同じ user_cards 行をロックしてから `trade_copy_locked` を別の文で評価する | 先に commit した方が勝ち、後の方はそのコピーを空きとして数えない |
| 旧アプリの直接 INSERT と、新しい RPC による追加コピーの拘束 | トリガーが同じ行を FOR UPDATE し、`trade_copy_offer_extra_locked` を評価する | `TRADE_CARD_LOCKED` → `ALREADY_LISTED` |
| 応諾と、出品者による取消（UPDATE status） | オファー行のロック（応諾の起点）と、取消の CAS が同じ行を取り合う | 今と同じ |
| 応諾と、オークションの成立（同じ利用者が両方の当事者） | 両方とも、id 順の一括ロック → (3) の再ロックの順に取る | 循環待ちが起きうるのは (3) の段階だけ。40P01 はアプリが1回再試行し、2回目も失敗したら `TRADE_BUSY` |
| 時刻の境界（オークションの選択期限の直前の成立） | 今の settle と同じく、ロック取得後に `clock_timestamp()` で再判定する | 変更なし |

### 4.3 セキュリティ

- 新しい RPC と子テーブルには、既存のトレード RPC と同じ REVOKE / GRANT を付ける（service_role だけ）。
- 追加コピーの ID は、出品者本人の応答（作成・成立・応諾の結果）にだけ含める。公開の一覧には出さない。
- 枚数の入力は API 層と DB の CHECK の二重で検証する。200 を超える値や負の値は、どちらでも拒否される。
- 可視性の判定は今のまま（出品カード・求めるカードのどちらも、枚数は可視性に影響しない）。
- 同意していない枚数で成立させない: 応諾・入札・成立の3つの経路すべてで、出品枚数を compare-and-set で照合する。

### 4.4 その他のエッジケース

- 追加コピーのうち1枚だけが削除・移動された場合: 応諾では `OFFER_INVALID`（cancelled にする）、成立では `AUCTION_BID_INVALID`（成立可否の判定と一致するので、入札者は取り下げられる）。
- カード定義が削除された場合: 今と同じく `offered_card_id` が NULL になり、`OFFER_INVALID` / `AUCTION_BID_INVALID` になる。
- 空きがちょうど N 枚で、その1枚が直前に入札に使われた場合: 作成は `NOT_ENOUGH_CARDS`。フォームは一覧を読み直す（`router.refresh()`）。
- N=1 の card 形式: RPC が代表1枚だけの出品を作る（子行0件）。今の直接 INSERT で作った行と区別できない（そうなるように設計している）。

---

## 5. テスト計画（すべて CI で実行する。ローカルでは走らせない）

### 5.1 migration の契約テスト（unit）

新しいファイル `tests/unit/trade-multi-copy-listing-migration.test.ts` を、`trade-auction-migration.test.ts` / `trade-wanted-restriction-migration.test.ts` と同じ形式で作る。

- 置き換える各関数について、直前の定義との差分が §1 の変更点だけであることを固定する（`accept_trade_offer` の4引数・5引数、`place_trade_auction_bid` の5引数・6引数、`settle_trade_auction` の4引数・5引数、`trade_auction_bid_unsettleable_reason`、`trade_copy_*`、トリガー）。
- 非加法的な文（`DROP FUNCTION`、`DROP TABLE` など）を含まないこと（`scripts/db-migrate.js` のガードにかからないこと）。
- CHECK の上限 200 が `TRADE_MAX_OFFERED_QUANTITY` と一致すること。
- すべての新しい関数・テーブルに REVOKE / GRANT があること。
- 4引数の `create_trade_auction` を置き換えていないこと。

### 5.2 DB 統合テスト（pg、`tests/integration/`）

新しいファイル `trade-multi-copy-pg.test.ts` に以下を入れ、必要なケースは `trade-auction-pg.test.ts` にも追加する。

- 作成: N 枚の出品で、代表が最古で、子行が N−1 件、`offered_quantity = N` になる。リプレイは同じ結果を返す。空きが足りなければ `NOT_ENOUGH_CARDS`。上限は件数で数える。
- 拘束: 追加コピーが、通常出品（新しい RPC と、旧形式の直接 INSERT → トリガーの `TRADE_CARD_LOCKED`）・オークションの作成・入札・応諾の支払いのすべてから拘束中として扱われる。オークションの追加コピーも同じ。流札・取消・成立で解放される。
- 応諾: N対M（たとえば 200 対 10、3 対 1、1 対 10）で、両方向の移転の件数が正しい。`receivedUserCardIds` がリプレイでも同じ。出品枚数・欲しい枚数のどちらが違っても `QUANTITY_MISMATCH` になり、何も移転しない。追加コピーが1枚欠けていれば `OFFER_INVALID` になり、cancelled になる。
- ラッパー: 4引数の accept で ×N の出品 → `QUANTITY_MISMATCH`。3引数の accept → `OFFER_NOT_OPEN`。5引数の bid と4引数の settle で ×N のオークション → `AUCTION_NOT_OPEN`。1枚の出品・オークションは、どの版でも従来どおり成立する。
- オークション: ×N の出品への入札と成立（入札 ×M）。成立の返却に `givenUserCardIds` と `offeredQuantity` が含まれ、`quantity` は入札枚数のまま。追加コピーが欠けている入札は成立できず、入札者は取り下げられる（`trade_auction_bid_unsettleable_reason`）。
- 既存行の互換: migration の適用前に作った行（子行なし、既定値1）が、すべての RPC で1枚として扱われる。

`tests/fixtures/add-card-trading-postgres.sql` の前提（トリガーはコピー行の無い INSERT を通す）を変えていないことも確かめる。

- **実行計画の確認**: 統合テストの中で、§1.7 の4の一括ロック文に `EXPLAIN (FORMAT JSON)` をかけ、`user_cards` に `Seq Scan` が無いことを確かめる（テスト用の DB は行が少ないので、`SET enable_seqscan = off` を付けない状態で索引の経路が選ばれるかは参考値にとどめる。判定は「OR の両側に使える索引があること」と「Seq Scan に落ちた場合は UNION 配列の版に切り替える」までにする）。
- **CI への登録**: pg 統合テストは `ci.yml` の `npm run test:integration`（297行）で実行される。ただし、そのジョブを動かすかどうかは paths フィルタ（119〜136行の列挙）で決まるので、新しいファイル `tests/integration/trade-multi-copy-pg.test.ts` をこの列挙に加える。加え忘れると、この PR で統合テストが走らないまま「緑」になる。

### 5.3 並行シナリオ（`tests/fixtures/trade-auction-concurrency.sh` に追加）

- S-M1: 同じ利用者の同じカードで、N 枚の出品を2本並行して作成する。空き < 2N のとき、片方だけが成功する。
- S-M2: 応諾（支払いコピー）と、同じコピーでの入札を並行させる。
- S-M3: オークションの成立と、そのオークションの追加コピーでの通常出品（旧形式の直接 INSERT を含む）を並行させる。
- S-M4: 200 対 10 の応諾を2本並行させる（同じ出品）。1本だけが成立する。所要時間を記録する。
- 各シナリオの最後に、`trade_copy_locked` の重複（同じコピーが2つ以上の有効な拘束に属している）が0件であることを確かめる SQL を流す。
- 実行の手段: `trade-auction-concurrency.sh` は `ci.yml` の 679行（`add-card-trading-concurrency.sh` は 670行）で CI が実行し、paths フィルタ（101〜102行）にも登録済み。既存ファイルへの追記なので、CI の設定変更は要らない。ローカルでは走らせない。
- §1.7 の4の「循環待ちは (3) の段階でしか起きない」という推論は、S-M2〜S-M4 で 40P01 の発生回数を記録して確かめる（再試行で吸収できる頻度か）。

### 5.4 unit / コンポーネントテスト

- `trade-service.test.ts` / `trade-api.test.ts`: card 形式と copy 形式の入力検証（同時に指定したら 400、範囲外は 400、既定値1）、RPC のエラーの対応付け、応答の `offeredQuantity`、40P01 の1回再試行。
- `trade-accept-api.test.ts` / `trade-accept-service.test.ts`: `offeredQuantity` の既定値と検証、`receivedUserCardIds` の検証（長さの不一致は 500）、監査ログの項目。
- `trade-auction-api.test.ts` / `trade-auction-service.test.ts`: 5引数の create、6引数の bid、5引数の settle、`TRADE_AUCTION_QUANTITY_MISMATCH` の対応付け。
- `trade-client.test.ts`: `viewerSides` が出品者と応諾者の両方の役割で、出品側の枚数を返す。
- `trade-create-flow-page.test.tsx` / `trade-create-flow-data.test.ts`: 渡す枚数の入力（上限が `min(空き, 200)`、丸め、カードを変えたら1に戻る）、POST の body（常にカード形式）、requestId の選択キーに枚数が入っていること。
- `trade-pages.test.tsx` / `trade-collections-ui.test.tsx`: ×N のバッジ（出品側）、応諾モーダルの受け取り側の ×N と、POST の `offeredQuantity`。
- `trade-guide-page.test.tsx`（`tests/unit` で `exampleQuantities` を参照しているのはこのファイルだけであることを grep で確認した）/ `trade-guide-components.test.tsx`: 新しい上限の表示、例の数値の範囲。
- `i18n-message-parity.test.ts`: ja と en のスコープ・キーの集合が深層で一致することを検査している（67〜72行で確認）。テストは変更せず、両方の言語にキーを足して通ることを確かめる。
- `db-readonly-check-trade-offer-ownership-workflow.test.ts`: 追加した SELECT が preview と production で同一であること。

### 5.5 Preview での実画面確認

ガチャ・overlay・チャットには影響しないので、QA.md の実引き換えゲートは対象外。トレードの実画面（作成・ボード・応諾・オークションの入札と成立・マイトレード・ガイド）を preview で確認する。状態を変える操作（出品・応諾・成立）は本番アカウントに影響するので、実施前にユーザーの了承を得る（CLAUDE.md「実画面での検証」）。

---

## 6. 実装の分割（提案）

1. **PR-1（DB）**: migration、契約テスト、統合テスト、並行シナリオ、運用 YAML。今のアプリと組み合わせても安全（§1.9 の1行目）なので、単独でリリースできる。
2. **PR-2（API・ドメイン）**: `src/lib/trade.ts`・`src/lib/trade-auction.ts`・API ルート・`schema.ts`。PR-1 が本番 DB に適用された後にリリースする（Drizzle の全行定義が `offered_quantity` を参照するため。§1.9 の2行目）。
3. **PR-3（UI・ガイド）**: フォーム・表示・メッセージ・ガイド。PR-2 と同じリリースでもよい。

PR-1 は DB/migration を含むので、独立レビューを1回受ける（CLAUDE.md「Review」）。

## 7. 未決事項（計画レビューで確認したい点）

1. 渡す枚数の UI（数値入力 + ±ボタン + 最大ボタン）でよいか（§3.1）。
2. オークションの成立で、出品者の手放す枚数も compare-and-set で照合する方針（§1.8）。作成時に同意済みなので不要という見方もあるが、古いバンドルによる表示のずれを防ぐために入れている。
3. 旧形式（`offeredUserCardId`）の作成経路をいつ撤去するか（撤去用の Issue を起票する前提）。
4. `accept_trade_offer` のロック順を「1文での id 昇順の一括ロック」に変えること（§1.7 の4）。既存の並行テスト（`add-card-trading-concurrency.sh`）がすべて通ることを CI で確かめる。
5. 新しいバンドルは1枚の出品もカード形式で送るため、アプリのロールバック中は（開いたままのタブからの）作成がすべて 400 になる（§1.9）。fail-closed として許容してよいか。
