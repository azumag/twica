# トレード募集（複数候補・提案募集）設計 v4

## 1. 背景と目的

現行の通常出品は「渡すカード1種（数量付き）× 求めるカード1種（数量付き）」の1対1の組み合わせしか表現できない。
そのため、

- 欲しいカードAがあるとき、自分が出せるB/C/D/Eのうち相手に好きな1枚を選んでもらう（複数候補）
- 欲しいカードAだけを募集し、Aを持っている人から「Aを出す代わりにBが欲しい」という提案を受け取る（提案募集）

のどちらも、既存の出品を複数立てる以外に表現できず、片方が成立しても他の出品が残る・候補カードを事前にすべて拘束できない、といった問題がある。

本設計では、この2つの要望を **「トレード募集（trade request）」** という1つのモデルで扱う。

### 1.1 スコープ（v1）

- 募集は「欲しいカードAを1枚」とする。募集の枚数は常に1で、数量列は持たない。
- 募集には次の2モードがある。
  - **候補選択型（choice）**: 募集主が渡せる候補カードを1〜5種類指定する。候補ごとに渡す枚数（1〜200枚、既存の出品枚数上限と同じ）を指定できる。応じる側は候補から1種類を選び、その候補の枚数を受け取って A を1枚渡す。
  - **提案募集型（open）**: 募集主は欲しいカードAだけを指定する。Aを持っている他ユーザーが「Aを出す代わりにBが欲しい」という提案を出し、募集主が1件を選んで成立させる。
- choice の候補カードは、既存の出品と同じく **すべて同じ配信者（コレクション）のカード** に限る。これによりクロス判定と交換対象制限（allowlist）を候補ごとに複雑化しない。
- 提案は **既存 `trade_offers` を再利用せず、専用テーブル `trade_request_proposals`** に持つ。これにより公開ボード・通常出品上限・オークション・既存応諾 RPC・旧アプリ互換への影響を構造的に避ける。
- 成立した取引は、双方の履歴（`/trade/mine`）に載るよう **完了済み `trade_offers` の履歴行を1行 INSERT** する（§5.6）。
- オークション、募集の数量>1、期限・自動失効、募集内容の編集、候補の混合コレクション、通知、per-streamer ボードの募集タブは v1 の対象外。

## 2. 既存モデルとの関係

| 既存 | 本設計 |
| --- | --- |
| `trade_offers`（通常出品） | そのまま。変更しない。募集成立時の履歴行だけ INSERT する |
| `trade_auctions` / bids | そのまま。変更しない |
| `trade_copy_locked` / `trade_copy_locked_excluding` | 募集候補と有効な提案のコピーも拘束対象に追加する |
| `trade_offers_enforce_copy_lock` トリガー | `trade_copy_request_locked` の判定を追加する（既存の `trade_copy_auction_locked` / `trade_copy_offer_extra_locked` は残す） |
| `TradeOfferDto` / `TradeAcceptModal` | 履歴行・提案 DTO で再利用。モーダルは submit URL / body を差し替え可能にする |
| `config/maintenance-write-surfaces.json` | 新しい書き込みルートを登録する |

## 3. データモデル

### 3.1 `trade_requests`

| 列 | 型 | 制約・意味 |
| --- | --- | --- |
| `id` | uuid | PK, `gen_random_uuid()` |
| `requester_user_id` | uuid | NOT NULL, 募集主。`users(id) ON DELETE CASCADE` |
| `wanted_card_id` | uuid | NULL 許容。`cards(id) ON DELETE SET NULL` |
| `wanted_streamer_id` | uuid | NOT NULL。`streamers(id) ON DELETE CASCADE` |
| `wanted_card_snapshot` | jsonb | NOT NULL, `StoredTradeCardSnapshot` 形式 |
| `mode` | text | NOT NULL, CHECK `in ('choice','open')` |
| `offered_streamer_id` | uuid | NULL（open は NULL、choice は候補の配信者）。`streamers(id) ON DELETE CASCADE` |
| `status` | text | NOT NULL DEFAULT 'open', CHECK `in ('open','completed','cancelled')` |
| `request_id` | uuid | NOT NULL, 作成の冪等キー |
| `accepted_by_user_id` | uuid | NULL（成立時の応諾者／提案者）。`users(id) ON DELETE SET NULL`（削除されると NULL になるため、成立状態の CHECK では非 NULL を要求しない） |
| `accepted_request_id` | uuid | NULL（成立操作の冪等キー） |
| `accepted_choice_position` | smallint | NULL（choice 成立時の候補位置 1..5） |
| `accepted_proposal_id` | uuid | NULL（open 成立時の提案 id。FK は持たない。提案者が削除されると提案行は CASCADE で消えうるため、履歴表示は完了済み `trade_offers` 行のスナップショットを使う） |
| `accepted_user_card_id` | uuid | NULL（成立時に応諾者／提案者が募集主へ渡したコピー id = A のコピー。FK なし） |
| `completed_at` | timestamptz | NULL |
| `created_at` / `updated_at` | timestamptz | NOT NULL DEFAULT now() |

制約:

- UNIQUE `(requester_user_id, request_id)`（作成の冪等性）
- CHECK `(mode = 'choice' AND offered_streamer_id IS NOT NULL) OR (mode = 'open' AND offered_streamer_id IS NULL)`
- CHECK 成立状態の整合:
  - `status = 'completed'` のとき、`accepted_request_id` / `accepted_user_card_id` / `completed_at` が非 NULL で、
    - choice なら `accepted_choice_position BETWEEN 1 AND 5` かつ `accepted_proposal_id IS NULL`
    - open なら `accepted_proposal_id IS NOT NULL` かつ `accepted_choice_position IS NULL`
  - `status <> 'completed'` のとき、`accepted_by_user_id` を含む上記の成立列はすべて NULL
- CHECK `accepted_choice_position IS NULL OR accepted_choice_position BETWEEN 1 AND 5`

インデックス（FK 列・一覧用のフルインデックス。部分インデックスはカスケード削除の参照検索に使えないため）:

- `(requester_user_id)`
- `(wanted_card_id)`
- `(wanted_streamer_id)`
- `(offered_streamer_id)`
- `(accepted_by_user_id)`
- `(accepted_proposal_id)`
- `(accepted_user_card_id)`
- `(status, wanted_streamer_id, created_at DESC, id DESC)`
- `(status, offered_streamer_id)`
- `(requester_user_id, status)`
- `updated_at` 自動更新トリガー（既存の `update_updated_at_column()` を再利用）

### 3.2 `trade_request_choices`

| 列 | 型 | 制約・意味 |
| --- | --- | --- |
| `request_id` | uuid | NOT NULL, `trade_requests(id) ON DELETE CASCADE` |
| `position` | smallint | NOT NULL, 1..5 |
| `user_card_id` | uuid | NOT NULL（候補として拘束するコピー。FK なし） |
| `card_id` | uuid | NULL。`cards(id) ON DELETE SET NULL` |
| `streamer_id` | uuid | NOT NULL。`streamers(id) ON DELETE CASCADE` |
| `card_snapshot` | jsonb | NOT NULL |
| `quantity` | smallint | NOT NULL DEFAULT 1, CHECK 1..200（その候補を選んだときに渡す枚数） |

制約:

- PRIMARY KEY `(request_id, position)`
- UNIQUE `(request_id, user_card_id)`
- UNIQUE `(request_id, card_id)`（同じカード種別を候補に重複させない。NULL は複数可だが RPC が重複を拒否）
- CHECK `position BETWEEN 1 AND 5`
- CHECK `quantity BETWEEN 1 AND 200`

インデックス:

- `(user_card_id)`（`trade_copy_locked` の逆引き。最重要）
- `(card_id)`
- `(streamer_id)`

### 3.2.1 `trade_request_choice_extra_copies`

choice 候補の代表コピー（`trade_request_choices.user_card_id`）以外のコピー。

| 列 | 型 | 制約・意味 |
| --- | --- | --- |
| `request_id` | uuid | NOT NULL |
| `position` | smallint | NOT NULL, 1..5 |
| `user_card_id` | uuid | NOT NULL（FK なし） |

- PRIMARY KEY `(request_id, position, user_card_id)`
- FOREIGN KEY `(request_id, position)` REFERENCES `trade_request_choices(request_id, position) ON DELETE CASCADE`
- インデックス `(user_card_id)`（拘束判定の逆引き）

候補カードの全コピー（代表 + 追加）が、募集が `open` の間コピー拘束される。

### 3.3 `trade_request_proposals`

| 列 | 型 | 制約・意味 |
| --- | --- | --- |
| `id` | uuid | PK, `gen_random_uuid()` |
| `request_id` | uuid | NOT NULL, `trade_requests(id) ON DELETE CASCADE` |
| `proposer_user_id` | uuid | NOT NULL。`users(id) ON DELETE CASCADE` |
| `offered_user_card_id` | uuid | NOT NULL（提案者が出す A のコピー。FK なし） |
| `offered_card_id` | uuid | NULL。`cards(id) ON DELETE SET NULL` |
| `offered_streamer_id` | uuid | NOT NULL。`streamers(id) ON DELETE CASCADE` |
| `offered_card_snapshot` | jsonb | NOT NULL |
| `wanted_card_id` | uuid | NULL。`cards(id) ON DELETE SET NULL`（提案者が求める B） |
| `wanted_streamer_id` | uuid | NOT NULL。`streamers(id) ON DELETE CASCADE` |
| `wanted_card_snapshot` | jsonb | NOT NULL |
| `status` | text | NOT NULL DEFAULT 'active', CHECK `in ('active','won','lost','withdrawn','cancelled')` |
| `request_idempotency` | uuid | NOT NULL, 提案作成の冪等キー |
| `accepted_user_card_id` | uuid | NULL（won のとき提案者が受け取った B のコピー id。FK なし） |
| `completed_at` | timestamptz | NULL |
| `created_at` / `updated_at` | timestamptz | NOT NULL DEFAULT now() |

制約:

- CHECK `offered_card_id IS NULL OR wanted_card_id IS NULL OR offered_card_id <> wanted_card_id`
- UNIQUE `(proposer_user_id, request_idempotency)`（提案作成の冪等性）
- 部分 UNIQUE `(request_id, proposer_user_id) WHERE status = 'active'`（1募集につき1人1提案）
- CHECK 成立状態: `status = 'won'` のとき `accepted_user_card_id` / `completed_at` が非 NULL、それ以外は NULL

インデックス:

- `(request_id)`
- `(proposer_user_id)`
- `(offered_user_card_id)`（`trade_copy_locked` の逆引き。最重要）
- `(offered_card_id)`
- `(wanted_card_id)`
- `(offered_streamer_id)`
- `(wanted_streamer_id)`
- `(accepted_user_card_id)`
- `(request_id, status, created_at DESC, id DESC)`
- `(proposer_user_id, status)`
- `(request_id, proposer_user_id) WHERE status = 'active'`（部分 UNIQUE）
- `updated_at` 自動更新トリガー（既存の `update_updated_at_column()` を再利用）

## 4. コピー拘束（ロック）

募集候補と有効な提案は、既存のコピー拘束に追加する。

### 4.1 新関数

```
trade_copy_request_locked(p_user_card_id uuid) RETURNS boolean
```

- `trade_request_choices` で `open` な募集に紐づくコピー
- `trade_request_choice_extra_copies` で `open` な募集に紐づく追加コピー
- `trade_request_proposals` で `status = 'active'` かつ親募集が `open` な提案の `offered_user_card_id`

のいずれかなら TRUE。

### 4.2 `trade_copy_locked_excluding` の拡張

- 6引数版を新設する:
  `trade_copy_locked_excluding(p_user_card_id, p_offer_id, p_auction_id, p_bid_id, p_request_id, p_proposal_id)`
- 既存の4条件に加えて、
  - 募集候補: `r.status = 'open' AND r.id IS DISTINCT FROM p_request_id`
  - 提案: `p.status = 'active' AND r.status = 'open' AND p.id IS DISTINCT FROM p_proposal_id`
  を判定する。
- 既存の4引数版は6引数版を NULL で呼ぶラッパーに置き換える（既存呼び出し・旧アプリ互換）。
- `trade_copy_locked(p_user_card_id)` は6引数版を NULL で呼ぶ。
- `trade_offers_enforce_copy_lock` トリガーは既存の2関数に加えて `trade_copy_request_locked(NEW.offered_user_card_id)` を呼び、直接 INSERT でも募集候補・提案コピーの二重拘束を防ぐ。代表コピーどうしの重複は今までどおり部分UNIQUEの23505に任せ、`trade_copy_locked` へ単純置換しない。

### 4.3 募集の公開条件（一覧・詳細・応諾・提案作成で共有）

一覧・詳細・choice 応諾・提案作成のすべてで、同じ SQL 条件 `tradeRequestPublicCondition(viewerUserId)` を使う。

- A が閲覧者に可視（所持または A の配信者の `show_unowned_cards`）
- A が存在・active・`trade_wantable`
- A の配信者の `trade_enabled`
- choice のとき:
  - 全候補が閲覧者に可視（所持または候補の配信者の `show_unowned_cards`）
  - 全候補が存在・active
  - 候補配信者の `trade_enabled`、クロス時は A と候補の両配信者の `cross_channel_trade_enabled`
  - 候補配信者の allowlist に A が含まれる
- open のとき: A の配信者の `trade_enabled` と `trade_wantable` のみ（提案ごとの B の条件は提案側で確認）

扱い:

- **一覧**: この条件を SQL の WHERE に適用する（limit/offset/hasMore も可視集合だけで計算）。
- **詳細**: `status = 'open'` かつ公開条件を満たすか、当事者（募集主・提案者・成立相手）なら表示。それ以外は 404。終了済み（completed / cancelled）の募集は当事者だけが見られる（履歴として表示）。
- **choice 応諾の事前確認**: 既存 `precheckTradeAccept` と同じく、冪等リプレイ（成立済みで同じ受諾者・同じ `request_id`）を可視性判定より先に通す。リプレイでなければ公開条件を確認し、満たさなければ `TRADE_REQUEST_UNAVAILABLE`（409）。
- **choice 応諾 RPC**: 公開条件のうち、全候補の存在・active・閲覧者からの可視性、A の active・wantable、ゲート、allowlist を再確認する。A の定義が削除済みなら募集を `cancelled` にして `REQUEST_INVALID`、それ以外の条件不足は募集をキャンセルせず `REQUEST_INVALID` を返す（候補の1枚が無効化・削除された場合は一覧・詳細・応諾のすべてで成立不可になる）。
- **提案作成**: 募集が公開条件を満たすことに加え、提案者が出す A を所持していること、求める B が提案者に可視であること、B が募集主にも可視であること（`cardVisibleTo(B, 募集主)`）を確認する。B が募集主に見えない提案は作成時点で拒否し、提案者が不要に A を拘束しないようにする（既存オークション入札の `bidCardVisibleToSeller` と同じ考え方）。提案作成の事前確認も、**リプレイ（成立・取消後の再送を含む）を所持・可視性の判定より先に返す**。

## 5. RPC 設計

すべて `service_role` 実行・公開ロールから REVOKE する。業務エラーは JSONB `{ success: false, error: CODE }`、整合性の破れだけ例外でトランザクションを巻き戻す。エラーコードは `REQUEST_*` / `PROPOSAL_*` を追加し、既存コードと衝突させない。

共通の検証順序（情報漏えい対策）:

1. 引数・ユーザー解決
2. 冪等リプレイ（同じ `request_id` で別内容なら `REQUEST_ID_CONFLICT`）
3. 所有確認
4. カードの可視性（不存在・非公開・無効は同じコード）
5. 有効性・同一カード
6. チャネルゲート（trade_enabled / cross）
7. wantable
8. allowlist
9. 空き枚数・ロック
10. 上限

### 5.1 `create_trade_request`

引数: `p_twitch_user_id text, p_wanted_card_id uuid, p_choice_card_ids uuid[], p_choice_quantities smallint[], p_request_id uuid`

1. 引数・ユーザー解決。
2. 募集主の `users` 行を `FOR NO KEY UPDATE` でロックし、募集主単位の作成を直列化する（open はコピーロックがないため必須。choice も同じ順序に揃える）。
3. 冪等リプレイ: `(requester_user_id, request_id)` が既にあれば、要求した `wanted_card_id` / mode / 候補集合が一致するときだけ成功を返す。不一致は `REQUEST_ID_CONFLICT`。カード定義削除で既存行の card id が NULL の場合は、その比較だけを省略して冪等成功とする。
4. 候補配列と枚数配列を正規化（NULL は空配列）。候補が1〜5種類を超える、配列長が一致しない、カードが重複する、または枚数が1〜200の整数でない場合は `INVALID_REQUEST`。
5. 候補がある場合:
   - 候補の所有確認: 各候補カードについて募集主が1枚以上所持していなければ `CARD_NOT_OWNED`。
   - 候補カードの存在・active を確認（不存在は所有確認で弾かれる）。無効は `OFFERED_CARD_INACTIVE`。
   - 候補に A 自身が含まれる場合は `SAME_CARD`。
   - 全候補が同じ `streamer_id` であることを確認（混合は `INVALID_REQUEST`）。
6. A の可視性: `cards` が存在・active で、`streamers.show_unowned_cards` が TRUE または募集主が A を所持していること。満たさなければ不存在・非公開・無効を区別せず `WANTED_CARD_UNAVAILABLE`。
7. ゲート:
   - A の配信者の `trade_enabled`
   - choice のとき候補配信者の `trade_enabled`、候補配信者と A の配信者が異なる場合は両方の `cross_channel_trade_enabled`
   - choice のとき候補配信者の allowlist に A が含まれること
   - A の `trade_wantable` が TRUE
8. 候補がある場合、既存 `create_trade_offer` と同じ順序で処理する:
   - 候補カード集合について `user_id = 募集主 AND card_id = ANY(...) AND NOT trade_copy_locked(id)` を `ORDER BY id FOR UPDATE` で全ロック。
   - **ロック直後に同じ `request_id` の募集が先行 commit していないか再確認する**（並行再送対策。内容一致ならリプレイ成功、不一致なら `REQUEST_ID_CONFLICT`）。この再確認は上限・枚数判定より前に置く。
   - 上限: `open` な募集が10件以上なら `REQUEST_LIMIT`。
   - 候補ごとに空きコピーが必要枚数（quantity）以上あることを書き込み前に確認する。足りなければ `NOT_ENOUGH_CARDS`。
   - 候補ごとに `obtained_at ASC, id ASC` の最古の空きコピーを quantity 枚選び、全候補の ID を集める（不足なら `NOT_ENOUGH_CARDS`）。最初の一括ロックは対象文のスナップショットにあったコピーしかロックしないため、集めた全 ID を改めて `id` 昇順で `FOR UPDATE` し、ロック後の新しい文で「募集主所有かつ非拘束」の件数が一致することを確認する（待機中に空いたコピーが他の出品・入札に取られていればここで `NOT_ENOUGH_CARDS`）。
   - 確認後は選び直さず、確定した ID を position ごとに切り出し、代表1枚を `trade_request_choices`、残りを `trade_request_choice_extra_copies` に登録する。INSERT 件数が合わなければ例外でロールバックする。
9. 候補がない場合（open）: 上限確認（`open` な募集が10件以上なら `REQUEST_LIMIT`）→ INSERT。
10. INSERT:
   - choice: `trade_requests` + `trade_request_choices` + `trade_request_choice_extra_copies`
   - open: `trade_requests` のみ
   - 一意制約違反（並行する同一 `request_id`）は `ON CONFLICT DO NOTHING` / 23505 捕捉で既存行を読み直し、内容一致ならリプレイ成功、不一致なら `REQUEST_ID_CONFLICT`。
11. 成功 JSONB（request 行 + choices 配列 + `idempotentReplay`）を返す。

### 5.2 `cancel_trade_request`

引数: `p_twitch_user_id text, p_trade_request_id uuid`

- 募集行を `FOR UPDATE`。存在しない・募集主でない場合はどちらも `REQUEST_NOT_FOUND`。
- `status = 'open'` でなければ `REQUEST_NOT_OPEN`。
- 募集を `cancelled` に更新。同じ募集の `active` な提案をすべて `cancelled` に更新し、提案コピーを解放する。候補コピーは募集の status 変更で自動的に解放される。
- 冪等性: 既に `cancelled` の再送は `REQUEST_NOT_OPEN`（既存 `cancel_trade_offer` と揃える）。

### 5.3 `accept_trade_request_choice`

引数: `p_twitch_user_id text, p_trade_request_id uuid, p_request_id uuid, p_chosen_position smallint`

1. 募集行を `FOR UPDATE`。存在しなければ `REQUEST_NOT_FOUND`。
2. 冪等リプレイ: `status = 'completed' AND accepted_by_user_id = user AND accepted_request_id = p_request_id` のとき、`mode = 'choice'` かつ `accepted_choice_position = p_chosen_position` なら成功を返す。位置が違えば `REQUEST_ID_CONFLICT`。
3. `status = 'open'` かつ `mode = 'choice'` を確認。募集主自身の応諾は `SELF_ACCEPT_FORBIDDEN`。
4. ゲート再確認: A が存在・active・wantable、A配信者・候補配信者の `trade_enabled`、クロス時は両 `cross_channel_trade_enabled`、候補配信者の allowlist に A。A の定義が削除済み（`wanted_card_id IS NULL`）なら募集を `cancelled` にして `REQUEST_INVALID` を返す。A が無効化・非公開・非 wantable の場合はキャンセルせず `REQUEST_INVALID`。
5. 選ばれた位置の候補が存在し、カード定義が active であること。候補のカード定義が削除済みなら `REQUEST_INVALID`。
   さらに §4.3 の公開条件を再確認する: 全候補が存在・active で応諾者から可視、A が active・wantable、ゲート・allowlist を満たす。満たさなければ `REQUEST_INVALID`（募集はキャンセルしない）。
6. ロック: **選ばれた候補の全コピー（代表 + 追加の quantity 枚）**と、応諾者の A の空きコピー候補を、1つの文で `id` 昇順に `FOR UPDATE`（未選択の候補は募集行ロックで直列化されるためロックしない）。
7. 選ばれた候補の全コピーが数量分そろって募集主所有で、この募集以外の拘束に使われていないことを確認（`trade_copy_locked_excluding(..., p_request_id, NULL)`）。不整合なら `REQUEST_INVALID`（募集はキャンセルしない。他の候補・再作成は妨げない）。
8. 応諾者の A コピーを既存と同じ3段構成で選定・再ロック・枚数再確認（1枚）。足りなければ `CARD_NOT_OWNED`。
9. 所有権移転:
   - 選ばれた候補の全コピー（quantity 枚）: 募集主 → 応諾者
   - A コピー: 応諾者 → 募集主
   - 更新件数がそれぞれ quantity 件・1件でなければ例外でロールバック。
10. 募集を `completed` に更新（`accepted_by_user_id`, `accepted_choice_position`, `accepted_request_id`, `accepted_user_card_id` = 応諾者が渡した A コピー, `completed_at = now()`）。他の候補コピーは status 変更で自動的に解放される。
11. 履歴行を `trade_offers` に INSERT する（§5.6）。募集主視点: offered = 選ばれた候補（`offered_quantity = quantity`、代表以外のコピーは `trade_offer_extra_copies`）、wanted = A（1枚）。
12. 成功 JSONB（応諾者視点: 受け取る候補スナップショット、渡す A スナップショット、コピー id、`receivedQuantity = quantity`、`givenQuantity = 1`、`idempotentReplay`）を返す。冪等リプレイでは履歴行（`offered_quantity` を含む）から同じ値を返す。

### 5.4 `create_trade_request_proposal`

引数: `p_twitch_user_id text, p_trade_request_id uuid, p_wanted_card_id uuid, p_request_id uuid`

1. 募集行を `FOR UPDATE`。存在しなければ `REQUEST_NOT_FOUND`。
2. 冪等リプレイ: `(proposer_user_id, request_id)` が既にあれば、`request_id`（募集）・`wanted_card_id` が一致するときだけ成功を返す（カード定義削除で既存の card id が NULL の場合はその比較を省略）。不一致は `REQUEST_ID_CONFLICT`。**リプレイは状態・自己提案・募集モードの判定より前に返す**（募集が成立・取消した後に応答が失われた再送も成功させる）。
3. 募集が `open` でない場合は `REQUEST_NOT_OPEN`、`mode <> 'open'` の場合は `REQUEST_INVALID`。
4. 募集主自身の提案は `SELF_PROPOSAL_FORBIDDEN`。
5. 提案者の `users` 行を `FOR NO KEY UPDATE` でロックし、提案者単位の上限判定を直列化する（別々の募集への同時提案で10件上限を超えにくくする）。
6. 募集の `wanted_card_id` が NULL なら `REQUEST_INVALID`（例外にしない）。
7. 提案者が A を1枚以上所持していなければ `CARD_NOT_OWNED`。
8. B の可視性: B が存在・active で、提案者と募集主の両方にとって可視（所持または配信者の公開設定）でなければ `WANTED_CARD_UNAVAILABLE`（§4.3。募集主に見えない提案を作らせない）。
9. A・B の active、A <> B（同一カードは `SAME_CARD`）、A の `trade_wantable`、B の `trade_wantable` を確認。
10. ゲート: A配信者・B配信者の `trade_enabled`、クロス時は両 `cross_channel_trade_enabled`、A配信者の allowlist に B。
11. 上限: 提案者の `active` な提案が10件以上、またはこの募集の `active` な提案が20件以上なら `PROPOSAL_LIMIT`。同じ募集への自分の `active` な提案は部分UNIQUEでも拒否（`PROPOSAL_ALREADY_EXISTS`）。
12. A の空きコピーを既存 `create_trade_offer` と同じ3段構成で1枚選定・ロック・再確認。足りなければ `NOT_ENOUGH_CARDS`。
13. `trade_request_proposals` に INSERT（`offered_card_id` = 募集の A、`wanted_card_id` = B、snapshots、`request_idempotency` = p_request_id）。並行再送は一意制約を捕捉して読み直し、内容一致ならリプレイ成功。
14. 成功 JSONB（proposal 行 + `idempotentReplay`）を返す。

### 5.5 `withdraw_trade_request_proposal` / `accept_trade_request_proposal`

#### withdraw

引数: `p_twitch_user_id text, p_trade_request_id uuid, p_proposal_id uuid`

- 募集行 → 提案行の順で `FOR UPDATE`。提案が存在しない・提案者でない場合は `PROPOSAL_NOT_FOUND`。
- `status = 'withdrawn'` なら冪等成功。`status <> 'active'` なら `PROPOSAL_NOT_ACTIVE`。
- `withdrawn` に更新し、提案コピーを解放。成功 JSONB を返す。

#### accept

引数: `p_twitch_user_id text, p_trade_request_id uuid, p_proposal_id uuid, p_request_id uuid`

1. 募集行を `FOR UPDATE`。存在しない・募集主でない場合は `REQUEST_NOT_FOUND`。
2. 提案行を `FOR UPDATE`。存在しない・別募集の提案なら `PROPOSAL_NOT_FOUND`。
3. 冪等リプレイ: 募集が `completed` で `accepted_proposal_id = p_proposal_id AND accepted_request_id = p_request_id` なら成功を返す。それ以外の `completed` は `REQUEST_NOT_OPEN`。
4. `status = 'open'` かつ `mode = 'open'`、提案が `active` であることを確認。
5. ゲート再確認: 募集の A が存在・active・wantable、提案の B が存在・active・wantable、A/B配信者の `trade_enabled`、クロス時は両 `cross_channel_trade_enabled`、A配信者の allowlist に B。A が NULL なら募集を `cancelled`、その募集の全 `active` 提案を `cancelled` にして `REQUEST_INVALID`（提案者の上限枠を残さない）。
6. ロック: 提案の A コピー1枚と、募集主の B の空きコピー候補を1つの文で `id` 昇順に `FOR UPDATE`。
7. A コピーが提案者所有で、この提案以外の拘束に使われていないこと（`trade_copy_locked_excluding(..., NULL, p_proposal_id)`）を確認。不整合なら提案を `lost` にして `PROPOSAL_INVALID`（募集は開いたまま）。
8. 募集主の B コピーを既存と同じ3段構成で選定・再ロック・枚数再確認（1枚）。足りなければ `CARD_NOT_OWNED`（提案・募集は開いたまま）。
9. 所有権移転:
   - A コピー: 提案者 → 募集主
   - B コピー: 募集主 → 提案者
   - 更新件数不一致は例外でロールバック。
10. 提案を `won` に更新（`accepted_user_card_id` = 提案者が受け取った B コピー、`completed_at = now()`）。募集を `completed` に更新（`accepted_by_user_id` = 提案者、`accepted_proposal_id`、`accepted_request_id`、`accepted_user_card_id` = 提案者が募集主へ渡した A コピー、`completed_at = now()`）。同じ募集の他の `active` な提案を `lost` に更新する。
11. 履歴行を `trade_offers` に INSERT する（§5.6）。募集主視点: offered = B、wanted = A。
12. 成功 JSONB（A/B スナップショット、コピー id、`idempotentReplay`）を返す。

### 5.6 履歴行の INSERT

choice / open の成立時に、双方の `/trade/mine` 履歴に出るよう `trade_offers` に **`status = 'completed'` の行を1行** INSERT する。

- `offerer_user_id` = 募集主
- `offered_user_card_id` = 募集主が渡した代表コピー（choice: 選ばれた候補の代表、open: B）
- `offered_card_id` / `offered_streamer_id` / `offered_card_snapshot` = そのカード
- `wanted_card_id` / `wanted_streamer_id` / `wanted_card_snapshot` = A
- `wanted_quantity = 1`、`offered_quantity` = choice は選ばれた候補の数量（1〜200）、open は1。choice で2枚以上なら残りのコピーを `trade_offer_extra_copies` に登録する
- `status = 'completed'`, `accepted_by_user_id` = 応諾者/提案者
- `accepted_user_card_id` = 応諾者/提案者が渡した A コピー
- `accepted_request_id` = 成立操作の `p_request_id`
- `completed_at = now()`
- `request_id` = `gen_random_uuid()`（作成用キーとは独立。`idx_trade_offers_offerer_request` と衝突させない）
- 既存の `trade_offers_different_cards` CHECK を満たす（A と候補/B は別カード）。

この行は `status = 'completed'` のため公開ボード・`open` 一覧・コピー拘束には影響しない。

注意: open の成立では、実際の交換は「提案者が A を出し、募集主が B を出す」向きだが、
履歴行は既存の履歴 UI（offerer 視点）に合わせて「募集主が B を出し、A を受け取る」向きで保存する。
allowlist の判定は既存の通常出品と同じく「出品するカード（この場合は提案者が出す A）の配信者」の設定を見る。

## 6. サービス・API 設計

### 6.1 `src/lib/trade-requests.ts`

- `TradeRequestDto`
  - `id`, `requester`, `wantedCard`（A）, `mode`
  - `choices: TradeRequestChoiceDto[]`（choice のみ、`position` と `quantity` 付き）
  - `offeredStreamer` / `wantedStreamer`
  - `status`, `createdAt`, `updatedAt`, `completedAt`
  - `isOwnRequest`
  - `canAcceptChoice?` / `wantedOwnedCount?`（choice でログイン済みの他人の募集）
- `TradeRequestProposalDto`
  - proposal id, requestId, proposer, offeredCard（A）, wantedCard（B）, status, createdAt, completedAt
  - 募集主向け: `canAccept`（Bを払えるか）, `wantedOwnedCount`
- `listTradeRequests({ twitchUserId?, streamerId?, page })`
  - `open` のみ。閲覧者の所持コレクション（`collectedStreamerIdsSubquery`）の配信者を求める募集に絞る。
  - `streamerId` は **求めるカード A の配信者（`wanted_streamer_id`）** を指す。
  - 可視性・ゲートは `openOfferConditions` と同じ水準:
    - A が閲覧者に可視（所持 or `show_unowned_cards`）
    - A が active かつ `trade_wantable`
    - A の配信者の `trade_enabled`
    - choice は全候補が閲覧者に可視、全候補 active、候補配信者の `trade_enabled`、クロス時は両 `cross_channel_trade_enabled`、候補配信者の allowlist に A
  - 自分の募集は上記フィルタに関係なく別枠（`listMyTradeRequests`）で必ず返す。
- `getTradeRequestDetail({ requestId, twitchUserId? })`
  - 募集詳細。提案一覧は募集主なら全件、提案者なら自分の提案のみ。他の閲覧者には提案を返さない。
  - 公開条件（§4.3）を満たさず、当事者（募集主・提案者・成立相手）でもない場合は null（API は 404）。
  - 募集主向けの提案一覧には **`cardVisibleTo(B, 募集主)`** を適用し、募集主に非公開のカードBの行を出さない（所持していれば必ず可視なので、成立可能な提案は消えない）。
  - 提案には既存の `maskTradeCards` を通す。
- `listMyTradeRequests({ twitchUserId })`
  - 募集主の自分の募集（全 status、可視性・ゲートで絞らない）と、提案者の自分の active 提案（提案先の募集が open でなくても表示）を返す。キャンセル・取り下げの導線。
- `createTradeRequest`, `cancelTradeRequest`, `acceptTradeRequestChoice`
- `createTradeRequestProposal`, `withdrawTradeRequestProposal`, `acceptTradeRequestProposal`
- 既存 `createTradeOffer` / `acceptTradeOffer` の事前検証ロジック（可視性・ゲート・allowlist・エラー順序）を共有できるよう、内部ヘルパーを切り出す。ただし既存の公開シグネチャと挙動は変えない。

### 6.2 API

| メソッド・パス | 用途 |
| --- | --- |
| `GET /api/trades/requests` | 募集一覧（`streamerId`, `page`）。ログイン必須（ハブ用）・`tradeRead` |
| `GET /api/trades/requests/mine` | 自分の募集・自分の提案一覧。ログイン必須 |
| `POST /api/trades/requests` | 募集作成（認証・CSRF・`tradeWrite`。body: `{ wantedCardId, choices?: Array<{ cardId, quantity }>, requestId }`） |
| `GET /api/trades/requests/[id]` | 募集詳細（提案一覧を含む。閲覧者依存） |
| `POST /api/trades/requests/[id]/cancel` | 募集キャンセル（募集主のみ） |
| `POST /api/trades/requests/[id]/accept` | 候補選択型の応諾（`chosenPosition`, `requestId`） |
| `POST /api/trades/requests/[id]/proposals` | 提案作成（`wantedCardId`, `requestId`） |
| `POST /api/trades/requests/[id]/proposals/[proposalId]/withdraw` | 提案の取り下げ（提案者のみ） |
| `POST /api/trades/requests/[id]/proposals/[proposalId]/accept` | 提案の採用（`requestId`） |

- 不存在・権限なしは同じ 404 を返す。既存の応諾 API に合わせ、非公開・無効化による成立不可は 409（`TRADE_REQUEST_UNAVAILABLE`）とし、404 と使い分ける。
- 他人の `user_card_id` は DTO に含めない（RPC の戻り値にあるコピー id は内部監査用に留め、API では返さない）。
- 募集・提案の作成・応諾・リプレイ応答にも `maskTradeCards` を適用する。COMMIT 後のマスク処理が失敗した場合は、500 にせず名前と画像を空にして成功を返す。
- 40P01 は同じ `requestId` で1回だけ再試行し、尽きたら 503 `TRADE_BUSY`。
- 新しい書き込みルート（POST 6本）を `config/maintenance-write-surfaces.json` に登録する。
- 既存の `/api/trades/[id]/accept` は提案と無関係（提案は `trade_offers` ではないため直接応諾できない）。

## 7. UI 設計

### 7.1 エントリポイント

- `/trade` ハブに「募集」タブ（`?tab=requests`）を追加する。
  - 「募集一覧」: 閲覧者の所持コレクションを求める `open` な募集。
  - 「自分の募集・提案」: 自分の募集（status 問わず、ゲートで絞らない）と自分の active 提案。キャンセル・取り下げボタン。
  - 上部に「募集する」ボタン（`/trade/new?kind=request`）。
- 募集行に、求めるカード（A）、候補カード一覧（quantity 付き）または「提案受付中」、募集主、作成日時、操作ボタンを表示。choice の行では既存の所持数表示と同じく A の所持数を表示する。

### 7.2 募集作成

既存の `/trade/new` ユニファイドフローに `kind=request` を追加する。

1. 形式: 出品 / オークション / 募集
2. 募集の渡し方: 「候補カードを指定する」場合は候補コレクションを選択。「相手に提案してもらう」場合はスキップ（open）。
3. 欲しいカードのコレクションを選択。
4. カード選択:
   - choice: 渡す候補（1〜5種類、各1〜200枚）と欲しいカード（1枚）を選択。候補は選択後に枚数を指定でき、初期値は1枚。
   - open: 欲しいカード（1枚）だけを選択。
- 既存の `TradeCreateForm` のカード選択 UI・可視性フィルターを再利用し、`kind=request` 用のフォーム分岐を追加する。
- 作成成功後は `/trade?tab=requests&listed=request` で通知する。

### 7.3 募集詳細・提案

- `/trade/requests/[id]`: 求めるカードA、候補（choice）または提案フォーム（open）、提案一覧（募集主のみ全件、提案者は自分の提案のみ）。
- 応諾は既存の `TradeAcceptModal` を拡張して再利用する:
  - `submitUrl` / 追加のリクエストボディ / 成功後の文言を props で差し替え可能にする。
  - choice の応諾では、選んだ候補を「もらう」、Aを「渡す」として表示。
  - open の提案採用では、提案 DTO（Aをもらう、Bを渡す）をそのまま表示。
- 提案作成フォームは既存の `/trade/new?kind=proposal&request=<requestId>` に寄せる:
  - 出品カードは募集の A に固定、求めるカードBは既存の wantable カタログ（提案者の所持コレクションのゲートを通る配信者の可視・wantable なカード）から選ぶ。
  - B は募集主が所持しているとは限らないため、募集主にだけ `canAccept` を返し、募集主は払える提案だけ採用できる。
- 提案の取り下げは募集詳細および「自分の募集・提案」から行う。

### 7.4 メッセージ

`messages/ja.json` / `messages/en.json` の `trade` 名前空間に募集用の文言を追加する。既存の `i18n-message-parity` / `i18n-static-keys` を通す。

## 8. セキュリティ・可視性

- 募集・提案のカード名・画像・#N は既存の `maskTradeCards` を通す。
- 一覧は §6.1 の可視性・ゲートを SQL の WHERE で適用し、limit/offset/hasMore を可視集合だけで計算する。
- 提案一覧は募集主と提案者本人にだけ返す。募集主向けには `cardVisibleTo(B, 募集主)` を適用する。
- 提案作成・応諾は RPC でも所有・拘束・ゲート・wantable・allowlist を再確認する。TS の事前検証だけに依存しない。
- 募集主・提案者の認可は RPC 内で `users.id` を解決して確認する。不存在・権限なしは同じ 404 にする。非公開・無効化による成立不可は 409（`TRADE_REQUEST_UNAVAILABLE`）にする（既存応諾 API と同じ）。
- レート制限は既存の `tradeRead` / `tradeWrite` を使う。

## 9. デプロイ・マイグレーション

- 新規マイグレーション `20261222120000_trade_requests.sql`（最新の `20261221120000_add_streamer_chat_locale.sql` の後）。
- 追加のみ（新テーブル、関数の追加・置換）。既存テーブルの列追加・バックフィルは行わない。
- 先頭で `SET LOCAL lock_timeout = '5s'` を設定する（`migration-transaction: required` / `migration-providers: planetscale`）。FK 追加で users / cards / streamers にもロックを取る。
- 新テーブルには `updated_at` トリガーと、テーブル・関数それぞれの明示的な REVOKE / GRANT（`service_role` のみ）を付ける。
- migration 適用後にアプリをデプロイする（migration-first）。旧アプリは新テーブル・新関数を参照しないため互換性は保たれる。
- 新アプリは `trade_requests` / `trade_request_choices` / `trade_request_choice_extra_copies` / `trade_request_proposals` と新しい拘束関数を参照する。migration 未適用環境では 42P01/42883 になるため、migration の適用成功を確認してからアプリをデプロイする。
- 既存の `trade_offers` / `trade_auctions` の RPC は変更しない（履歴行の INSERT は新 RPC 内で行う）。

## 10. テスト方針

- マイグレーション契約テスト:
  - 新テーブル・制約・インデックス（特に `trade_request_choices.user_card_id` と全 FK 列のフルインデックス）
  - `trade_request_choices.quantity`（1〜200）と `trade_request_choice_extra_copies` の複合PK・FK・逆引きインデックス、拘束判定2関数への組み込み
  - 置換する関数は「最新定義 + 意図した差分だけ」を文字列で固定（`20261217120000` の `create_trade_offer` 等を基準にする）
  - 旧シグネチャのラッパーが残ること
  - REVOKE/GRANT
  - `ci.yml` のパスフィルターと実行ステップに新 migration / integration test を追加
- サービス単体テスト: SQL 形状（可視性・ゲート・マスク・提案の非公開）、DTO 変換、エラーコード対応、冪等性。
- API 単体テスト: 認証・CSRF・レート制限・入力正規化・エラー HTTP ステータス。
- UI テスト: 募集一覧・詳細・作成フォーム・提案作成/取り下げ/採用・choice 応諾、i18n（ja/en）。
- 実 PostgreSQL integration テスト（CI で実行）:
  - 同じ募集への2人同時応諾、応諾とキャンセル、提案採用と提案者取り下げ、同じ `requestId` の同時作成（choice/open）
  - 空きコピー1枚での同一 `requestId` の並行 choice 作成、募集9件での open 並行作成、成立後・取消後の提案作成再送リプレイ
  - 募集作成と旧経路の直接 INSERT・オークション・入札・カード交換所の拘束競合
  - 通常出品10件でも提案でき、提案10件でも通常出品・オークションを作れること
  - 提案が公開ボード・ハブ・展開 API・第三者の詳細応答に出ないこと
  - 非公開の候補を含む募集への詳細取得・choice 応諾の直接呼び出しが拒否されること
  - 候補の1枚だけが無効化・削除されたときに、一覧・詳細・choice 応諾の結果が一致すること
  - A・候補・Bそれぞれの削除・無効化・wantableオフ・allowlist変更・チャネル設定オフ
  - 未所持・非公開・不存在のカード ID でエラーが区別できないこと
  - 成立・キャンセル・不成立のそれぞれで候補と提案コピーが解放されること
  - 成立済み募集の応諾者の users 行を削除できること（`accepted_by_user_id` の `ON DELETE SET NULL` と CHECK の整合）
  - choice / open の両方で `trade_requests.accepted_user_card_id` が A のコピーを指すこと
  - choice 成立が双方の `/trade/mine` 履歴に出ること
  - choice の複数枚（quantity）: 指定枚数のロック・移転、履歴 `offered_quantity` と `trade_offer_extra_copies`、リプレイの枚数、200枚上限、空き枚数不足、quantity 違いの `REQUEST_ID_CONFLICT`

## 11. 代替案と採否

- **通常出品に候補配列を追加する案**: 既存ボードにそのまま乗るが、`trade_offers` の代表カード・複数枚・オークション・トリガー・RPC が複雑化する。また open 募集を表現できない。採用しない。
- **提案を `trade_offers` に相乗りさせる案**: 公開ボード・上限・既存応諾 RPC・ロールバック時の露出など除外漏れが構造的に起きやすい。採用しない。
- **募集専用テーブル + 提案専用テーブル（本設計）**: 新規テーブルは増えるが、既存の出品・オークション・応諾 RPC を変更せず、拘束判定だけを共有できる。成立時は履歴行を1行 INSERT して既存の履歴 UI を再利用する。

## 12. 設計レビュー（v1）への対応

v1 レビューの必須指摘は次のように解消した。

1. 提案を既存応諾 API から直接成立できない → 提案を `trade_offers` ではなく専用テーブルにしたため、`accept_trade_offer` の対象にならない。
2. トリガーが募集候補との衝突を確認しない → `trade_copy_request_locked` を追加し、`trade_offers_enforce_copy_lock` から呼ぶ。
3. `create_trade_offer` 呼び出し + UPDATE の破綻 → 提案作成を専用 RPC にし、最初の INSERT で提案テーブルに書く。上限・冪等性も専用。
4. 提案除外箇所の不足 → `trade_offers` に提案を入れないため除外漏れが起きない。
5. `trade_request_choices(user_card_id)` 等のインデックス不足 → 全 FK 列と逆引き列にフルインデックスを追加。
6. 募集作成の検証順序・可視性 → §5.1 に固定順序を明記。候補の所有確認を active/同一配信者判定より前に置き、A の可視性を確認し、候補に A 自身を含む場合を拒否。
7. 作成の並行再送で冪等性が破れる → ロック後の再確認、open の一意制約捕捉による読み直し、内容不一致は `REQUEST_ID_CONFLICT`。
8. 募集主が自分の募集に到達できない → `listMyTradeRequests` と「自分の募集・提案」一覧を追加し、可視性・ゲートで絞らない。提案の取り下げ RPC・API・UI も追加。
9. choice の成立が履歴に残らない → 成立時に完了済み `trade_offers` 履歴行を INSERT し、`accepted_user_card_id` も保存。
10. 一覧と成立時のゲート不一致 → 一覧条件を `openOfferConditions` と同水準にし、提案作成・採用時に A の wantable も再確認。A が NULL の場合は例外でなく業務エラー。
11. 募集主に非公開の B が伝わる → 募集主向け提案一覧に `cardVisibleTo(B, 募集主)` を適用。

任意指摘の主な採用:
- 1募集につき1人1提案の部分 UNIQUE を追加。
- 応諾時は選ばれた候補コピーだけをロック・検証。
- 候補の指定は `card_id` ではなく不変の `position` を使う。
- 引数名を `p_trade_request_id` に統一。
- `wanted_quantity` 列は v1 では持たない。
- 提案は専用テーブルにして、ロールバック時の公開ボード露出を構造的に排除。
- `trade_request_proposals(offered_user_card_id)` の逆引きインデックスと、全 FK 列の単独インデックスを追加。
- `accepted_by_user_id` は `ON DELETE SET NULL` とし、成立 CHECK の非 NULL 条件から外す。
- 一覧・詳細・choice 応諾・提案作成で共有する公開条件を §4.3 に定義。
- 冪等リプレイは「ロック → リプレイ再確認 → 状態・上限・枚数判定」の順に統一（open は募集主の users 行ロックで直列化）。
- `trade_requests.accepted_user_card_id` はモードに関係なく「応諾者／提案者が募集主へ渡した A のコピー」に統一。
- 提案作成時に、提案者が求める B が募集主からも可視であることを確認。
- 提案 INSERT の 23505 は制約名で「冪等キー衝突（リプレイ）」と「1人1提案の衝突（`PROPOSAL_ALREADY_EXISTS`）」を区別する。
- 所有権移転では `obtained_at = now()` も更新する。
- ロック対象は ID 配列を集めてから `id = ANY(...)` を `ORDER BY id FOR UPDATE` でロックする2文構成にする（`user_cards` の全表走査を避ける）。

## 13. v4: 候補の複数枚対応（2026-12-22 追加要件）

ユーザー追加要件: 「候補は各1枚ではなく、複数枚可能にしてほしい（上限200くらい）」。
オークションは対象外のまま。

- choice の候補を「カード種別 × 枚数」に拡張する。候補数は1〜5種類、各候補の枚数は1〜200枚（既存の `TRADE_MAX_OFFERED_QUANTITY = 200` と同じ上限）。
- `trade_request_choices.quantity` と `trade_request_choice_extra_copies` を追加し、候補の全コピーを `open` な募集の間拘束する。
- `create_trade_request` は候補ごとの枚数配列を受け取り、各候補の最古の空きコピーを quantity 枚選定して代表 + 追加コピーとして登録する。冪等比較は card id と quantity の組で行う。
- `accept_trade_request_choice` は選ばれた候補の全コピー（quantity 枚）と応諾者の A 1枚を交換する。履歴 `trade_offers` は `offered_quantity = quantity`、残りコピーを `trade_offer_extra_copies` に登録する。応諾者視点の応答に `receivedQuantity` / `givenQuantity` を追加する。
- UI: 作成フォームで候補ごとに枚数（初期1、最大は空きコピー数と200の小さい方）を指定できる。一覧・詳細・応諾確認モーダルは候補の数量バッジ（×N）と受け取り枚数を表示する。
- API: `POST /api/trades/requests` の body を `choices: [{ cardId, quantity }]` に変更（未リリースのため旧 `choiceCardIds` は持たない）。

## 14. v5: 欲しいカードの複数対応（2026-12-24 追加要件）

ユーザー追加要件: 「渡すカードだけでなく、もらうカードも複数選べるようにする」。
通常出品の候補つき出品（`trade_requests` の `mode='choice'`）で、欲しいカードも最大5種類挙げられるようにした。

- 1種類目は従来どおり `trade_requests.wanted_card_id`、2種類目以降（最大4種類）を新テーブル
  `trade_request_wanted_options(request_id, position, card_id, card_snapshot)` に保存する。
  欲しいカードはすべて同じ配信者（渡す候補と同じ制約）に限る。
- 作成: `create_trade_request_multi_wanted` が候補カードの所有確認、全 wanted の可視性、
  同一配信者・`trade_wantable`・allowlist を検証してから既存 `create_trade_request` に委譲し、
  2種類目以降を保存する。冪等リプレイは wanted の集合で照合する（応諾で位置が入れ替わるため）。
- 応諾: 5引数版 `accept_trade_request_choice(..., p_given_card_id)` が、指定された欲しいカードを
  1種類目と入れ替えてから既存4引数版に委譲する。選択可否は option の所属と独立に検証して
  同じ拒否応答にそろえ、option 行は `FOR UPDATE` でロックする。業務エラー時はサブトランザクションで
  入れ替えを戻す。旧4引数版はシグネチャを変えず、位置1のカード削除時に残りの選択肢があれば
  募集をキャンセルしない分岐だけを追加する。
- サービス/API: 作成に `otherWantedCardIds`、応諾に `givenCardId` を追加する。`givenCardId` 省略時は
  レスポンスの代表 `wantedCard` と同じ規則で閲覧者が渡せる wanted option を解決する。
  一覧・詳細 DTO に `wantedOptions` を追加し、`wantedCardId` 絞り込みは閲覧者が渡せる wanted だけに
  一致させる。成立後の履歴は実際に渡されたカードを指す。
- UI: 出品フォームの候補モードで欲しいカードも最大5種類まで選択でき、詳細画面で応じる人が
  渡す欲しいカードを選ぶ。一覧・マイトレード・取り消し確認は `wantedOptions` をすべて表示する。
