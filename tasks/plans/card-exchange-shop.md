# 公式交換所（レアリティ別の一括交換ルール）設計

状態: **設計 v1（未着手。§0 のオーナー判断待ち）**／ 関連: #534（重複カード→石交換・休眠中）、#592（発行上限の数え方）、#715（トレード）、#720（コンプ報酬）、#1790 / `trade-wanted-restriction.md`（通貨カード運用）、#2130（カスタムレアリティの改名・削除の伝播）

> 現行 runtime は PlanetScale PostgreSQL 固定（`tasks/plans/README.md`）。本書は現行の DB helper（Drizzle + `withDbRetry`）と `db/planetscale/migrations` を前提にする。
> 要望は問い合わせ経由で受けた。リポジトリは公開なので、問い合わせ本文と投稿者は本書に載せない。

## 0. オーナー判断が必要な項目（推奨つき）

| # | 論点 | 推奨 | 代案 | 推奨の理由 |
|---|---|---|---|---|
| D1 | 発行上限（`max_issuance_count`）付きのカードを、交換に**出せる**か | **出せない**（入力から除外） | 出せる。そのうえで数え方を「生涯発行数」に変える migration を入れる | 上限は「現在の所有数」で数える（#592 で 2026-07-04 に決定）。上限付きカードを交換で消すと枠が空き、一点物がガチャから再び出る。#592 の決定では「石交換を実装するときに再検討する」としていた。本機能はその再検討の対象にあたる。除外ならテーブルも RPC も足さずに済む |
| D2 | 受け取りカードにも発行上限を適用するか | **適用する**（在庫として働く。数え方はガチャと同じ「現在の所有数」） | 適用しない（コンプ報酬と同じ） | 上限を設定した配信者は「この枚数より多く流通させない」つもりのはず。コンプ報酬が上限を見ないのは「1パック1回」で枚数が限られるからで、交換所は何度でも交換できる |
| D3 | 受け取りカードに無効（`is_active=false`）のカードを指定できるか | **できる**（有効・無効どちらも可） | 有効カードだけ | 無効カードはガチャに出ず、持っていればコレクションに表示される（§2）。交換所でしか手に入らない限定カードを作れる。ただし既存のトレードは無効カードを扱えない（§2）ので、設定画面でその旨を示す |
| D4 | 各カードを最低1枚残すことをサーバーで強制するか | **強制する**（交換に出せるのは被った分だけ） | UI の既定にするだけで、最後の1枚も出せる | コレクションとパックのコンプ状態を誤操作で崩さない。後から緩めるのは加法的な変更で済むが、後から締めると既存の挙動を変えることになる |
| D5 | 同じレアリティに複数のルールを置けるか | **置けない**（1レアリティ1ルール） | 置ける（メニュー方式） | 要望は「レアリティ→交換先」の一対一の対応。UNIQUE 制約を外す変更は加法的で、後から足せる |
| D6 | 交換所に出す受け取りカードの名前・画像を、未所持カードの公開設定（`show_unowned_card_*`）と関係なく表示するか | **表示する**（ルールを作ったことを公開への同意とみなし、設定画面に明記する） | 未所持カードの公開設定に従ってマスクする | 店頭の商品を見せない交換所は成り立たない。配信者が自分で選んだカードだけが対象になる |
| D7 | プランで制限するか | **制限しない** | 有料プラン限定 | トレードにもプラン制限が無い。現行のプラン制限はパック名の新規登録だけ（`src/lib/plan-gate.ts`） |
| D8 | #534（重複カード→石交換）をどうするか | **本機能で被りカードの使い道ができるので、#534 は再開しない方向で再評価する**（close するかはオーナー判断） | 両方を残す | 交換所は石交換を一般化したもの（受け取りが石ではなくカード）。#519（石で引く確定ガチャ）は保留中なので、石の残高を新たに使える場所は無い |

以下は推奨案（D1〜D8 すべて推奨）を前提に書く。判断が変わった項目は該当節を直す。

## 1. 要望と解釈

### 1.1 要望（一般化）
配信者が、**レアリティごとに交換レートを一括で設定**できるようにしたい。

- 例: コモン 1枚 → カード A ×1、エピック 1枚 → カード A ×10、レジェンダリー 1枚 → カード B ×1、独自レアリティ 10枚 → カード C ×1。
- 運営の回答は「公式交換所・ショップのイメージ」。

### 1.2 解釈
- **視聴者が自分で交換所に持ち込み、配信者が決めたレートで交換する。** 相手のいるトレードと違い、配信者が用意した窓口と交換するので、相手を待たずに成立する。要望の「自動で」はこの意味に取る。
- 交換に出すカードは「そのレアリティのカードなら何でもよい」。同じカードを N 枚そろえる必要は無く、混ぜてよい（独自レアリティ 10枚 = そのレアリティのカードを合計 10枚）。
- **対象外: ガチャで引いた瞬間に自動で変換すること。** ガチャ・overlay・チャット通知の実経路を変えることになり、引いたカードがコレクションに残らない。要望の例も「交換する」と書かれている。

## 2. 既存機能との関係（調査結果）

| 既存 | 内容 | 本機能との関係 |
|---|---|---|
| `user_cards` | 1行 = 1枚。所有枚数は行数（00010 以降、同じカードを複数枚持てる） | 交換に出したコピーは **DELETE**、受け取りは **INSERT**。トレードのような `user_id` の付け替えではない |
| `trade_copy_locked(user_card_id)`（20261018030000） | 通常出品・オークション出品・有効な入札に使われているコピーを「拘束中」と判定する唯一の関数 | **拘束中のコピーは交換に出せない**（#534 にも「出品中のコピーを交換対象から除外する」必要があると明記されている）。RPC はコピーを FOR UPDATE したあとでこの関数を呼ぶ |
| `cards.max_issuance_count`（00067）と #592 | 発行上限は `user_cards` の COUNT（現在の所有数）で数える。ガチャ RPC は `cards` 行を FOR UPDATE したうえで数える | D1: 上限付きカードは入力にしない。D2: 受け取りカードの上限は、ガチャと同じ方法（`cards` 行を FOR UPDATE → COUNT）で確かめる |
| コンプ報酬（#720、20260907000000） | 報酬カードは無効のまま保ち、有効化はトリガー `prevent_activating_reward_card` で拒否する。付与は `grant_pack_completion_reward` が「その時点ですべて所有しているか」で判定し、1パック1回 | **報酬カードは受け取りカードにできない**（交換で手に入るとコンプの意味が無くなる）。所有の判定は現在の所有数なので、D4 の「最低1枚を残す」で未付与のコンプを崩さない |
| カードストーン（00059 / 00060、#534） | `exchange_duplicate_card_for_stones` は休眠中で、アプリからの呼び出しは無い | 使わない。D8 |
| トレードの有効カード条件（`cardIsActive`、`src/lib/trade.ts`） | 出品カード・求めるカードとも `is_active=true` が必要 | 受け取りカードが無効だと、交換で得た後にトレードへ出せない。D3 の注記で示す |
| ガチャの抽選対象（`src/lib/services/gacha.ts`） | `is_active=true` のカードのうち報酬のパック指定に合うもの。パック指定の無い報酬はすべての有効カードから引く | 「ガチャには出ないがトレードには使えるカード」は今は表せない。§12 の将来課題とする |
| 所持カードの表示（`get_user_card_counts`、baseline） | `is_active` で絞らない。所持している無効カードもコレクションに出る | 受け取りカードが無効でも、コレクションに表示される |
| `card_owner_stats`（トリガー `trg_sync_card_owner_stat`、行単位） | `user_cards` を INSERT / DELETE するたびに、その (user, card) の枚数を数え直す | 何もしなくても集計は保たれる。ただし行数に比例して重くなるので、1回の交換枚数に上限を置く（§3.4） |
| 所有ベースの公開ランキング（`get_card_ranking` の「蒐集カード数」、#934。配信者の opt-in が必要） | 有効カードの**種類数**で順位を決め、合計枚数は表示だけに使う | 交換では種類数が減らず（D4）、増えるのは受け取りカードの1種類まで。合計枚数の表示は交換で増減する。対応は不要 |
| 通常出品の INSERT トリガー（`trade_offers_enforce_copy_lock`） | コピーを FOR UPDATE して所有と拘束を確かめる。**コピーの行が無ければ拒否せずに通す**（応諾時に `accept_trade_offer` が `OFFER_INVALID` で cancelled にする）。ボード（`openOfferConditions`）とマイトレード（`tradeableStateFor`）は出品コピーの実在を見ない | 交換所は、コピーを DELETE する初めての日常的な経路になる。§4.3 の「残るリスク」を参照 |
| カスタムレアリティ（`streamers.custom_rarities`） | 一覧を丸ごと置き換えて保存する。名前を変えても消しても、`cards.rarity` には伝わらない（#2130） | ルールは `cards.rarity` の文字列と照合する。一覧から消えたレアリティのルールにも、そのレアリティのカードが残っていれば当たる。設定画面では警告バッジを出す（§3.1） |
| トレード設定の置き場所 | `/dashboard/account` のコレクション設定セクション（`TradeSettings`、`CARD_TRADE_UI_VISIBLE` で表示を切り替える） | 交換所の設定も同じセクションに置く |
| メンテナンス中の書き込み | `src/middleware.ts` が /api の書き込みを一律に止める。`config/maintenance-write-surfaces.json` への登録は CI（`check:maintenance-surfaces`）で強制される | 新しい書き込み route は 2本。どちらも `block` で登録する |

## 3. 仕様

### 3.1 ルール（配信者が設定する）
- ルール = 「レアリティ R のカード **N 枚** → カード X **M 枚**」。有効・無効を切り替えられる。
- **1配信者につき1レアリティ1ルール**（D5）。選べるレアリティの数（4種 + カスタム最大 50）より多くは作れない。
- R は保存時点の配信者のレアリティ一覧（既定 4種 + `custom_rarities`）から選ぶ。保存済みのルールの R が一覧から消えた場合、内容を変えずに再保存するのは許す（他のルールを編集するたびに削除を強いないため）。この場合は設定画面に「一覧に無いレアリティ」の警告バッジを出す。照合は常に `cards.rarity = R`。
- X は**その配信者自身のカード**（有効・無効を問わない。D3）。ただし次のカードは選べない。
  - コンプ報酬に設定されているカード（`pack_completion_rewards.reward_card_id`）。
- N と M はどちらも **1〜100** の整数。
- X が削除されたらルールも消える（FK `ON DELETE CASCADE`）。交換履歴はスナップショットで表示する。

### 3.2 交換に出せるコピー
視聴者 U がルール r（配信者 S、レアリティ R）で交換に出せるコピーは、次の条件をすべて満たす `user_cards` 行に限る。

1. `user_id = U`、カードの `streamer_id = S`、`rarity = R`
2. カードの `max_issuance_count IS NULL`（D1）
3. カードが **S のどのルールの受け取りカードでもない**（§3.5。ルールの有効・無効を問わない）
4. `trade_copy_locked(id)` が false（出品中・入札中でない）
5. **カードごとに、拘束されていないコピーを1枚残す**（D4）。カード c について、交換に出せる枚数 = max(0, 拘束されていないコピー数 − 1)

5 で「拘束されていないコピーを1枚残す」としたのは、出品中のコピーは成立すると手元から消えるからである。所有数 − 1 で数えると、残した1枚が出品中のコピーになることがある。

消すコピーは、同じカードの中で**入手の新しい順**（`obtained_at DESC, id DESC`）に選ぶ。最初に手に入れたコピーを残すため。

### 3.3 受け取り
- 受け取りカード X を K×M 枚 INSERT する（K = セット数。§3.4）。`obtained_at` は now()。
- X に発行上限があれば、`現在の所有数 + K×M ≤ max_issuance_count` を満たさないかぎり交換全体を拒否する（`OUTPUT_SOLD_OUT`。D2）。一部だけ受け取らせることはしない。
- `gacha_history` には書かない（ガチャ統計・ランキング・排出統計に交換所の分を混ぜない）。記録は §4.2 の専用テーブルに残す。

### 3.4 1回の交換
- 視聴者は「カードごとの枚数」を指定する（例: カード P を 3枚、Q を 7枚）。合計枚数 T は N の倍数でなければならず、K = T / N（≥ 1）。
- 1回の上限: **出す枚数 T ≤ 200、受け取る枚数 K×M ≤ 200**。N, M ≤ 100 なので、どのルールでも 1セットは必ず収まる。上限は `card_owner_stats` の行単位トリガー（§2）と、RPC がロックする行の数を抑えるため。
- 交換は取り消せない（UI の確認ダイアログで明示する）。

### 3.5 不変条件: 無限増殖を防ぐ
「**どれかのルールの受け取りカードは、どのルールでも交換に出せない**」を不変条件にする。

- これが無いと、例えば「エピック 1枚 → A ×10」で A 自身がエピックなら、A を出して A が10倍になり続ける。2つのルールでも循環する（コモン → A(レア) ×2、レア → B(コモン) ×2 なら1周で4倍）。
- 判定は RPC が交換の時点で行う（§4.3）。ルールを保存する時点では禁止しない。受け取りカードと同じレアリティのルールがあっても、そのカードが入力から外れるだけで害は無い。設定画面に「受け取りカードは交換に出せません」と注記する。
- 無効にしたルールの受け取りカードも除外する。有効・無効を切り替えて循環を作れないようにするため。

### 3.6 設定変更と交換の競合（compare-and-set）
視聴者が画面を開いた後で配信者がレートを変えた場合に、知らないレートで交換させない。

- 交換リクエストには、画面に表示していたルールの内容（R・N・X・M）を `expected` として含める。RPC はルール行を FOR SHARE で読んで比べ、一致しなければ何も書かずに `RULE_CHANGED` を返す。既存の `accept_trade_offer` の `p_expected_quantity` と同じ考え方。
- ルールの id は保存しても変わらない（§5.1 は差分更新）。変わっていないルールで交換中の視聴者を巻き込まない。

### 3.7 公開範囲
- 交換所のページ（ルール一覧と受け取りカードの名前・画像・レアリティ）は、**ログインした誰にでも**見せる（D6）。ルールの設定画面に「受け取りカードは交換所で誰にでも表示されます」と書く。
- 交換に出せるカードの一覧は、本人の所持カードだけを返す。
- 受け取りカードの残り在庫（D2）は、発行上限のあるカードに限って「残り n 枚」と表示する。0 のときは「在庫切れ」。

## 4. DB 設計

migration: `db/planetscale/migrations/<timestamp>_add_card_exchange_shop.sql`。ヘッダーは `-- migration-transaction: required` と `-- migration-providers: planetscale`。**テーブル・関数の追加だけ（加法的）**。旧アプリは新しいオブジェクトを参照しないので、**app-first ヘッダーは付けない**。

### 4.1 ルール
```sql
CREATE TABLE public.card_exchange_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  -- cards.rarity と照合する文字列。長さはカスタムレアリティの上限（MAX_RARITY_KEY_LENGTH）に合わせる
  input_rarity text NOT NULL CHECK (char_length(input_rarity) BETWEEN 1 AND 40),
  input_quantity smallint NOT NULL CHECK (input_quantity BETWEEN 1 AND 100),
  output_card_id uuid NOT NULL REFERENCES public.cards(id) ON DELETE CASCADE,
  output_quantity smallint NOT NULL CHECK (output_quantity BETWEEN 1 AND 100),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (streamer_id, input_rarity)            -- D5
);
-- 受け取りカードの削除（CASCADE）と、§3.5 の除外判定（streamer_id で引く）に使う
CREATE INDEX idx_card_exchange_rules_output_card ON public.card_exchange_rules (output_card_id);
```
- 「X は S のカード」「X はコンプ報酬カードではない」はテーブル制約にせず、保存 API と RPC の両方で検証する（他配信者のカードの混入は API 層で止める。`trade_wanted_allowlist_items` と同じ流儀）。

### 4.2 交換履歴
```sql
CREATE TABLE public.card_exchange_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  rule_id uuid REFERENCES public.card_exchange_rules(id) ON DELETE SET NULL,
  output_card_id uuid REFERENCES public.cards(id) ON DELETE SET NULL,
  -- 交換時点のルールと受け取りカード: {inputRarity, inputQuantity, outputQuantity,
  --   outputCard: {id, name, rarity, image_url, image_padding_color}}
  rule_snapshot jsonb NOT NULL,
  -- 出したカード: [{cardId, name, rarity, quantity}]
  consumed_items jsonb NOT NULL,
  sets smallint NOT NULL CHECK (sets >= 1),
  -- 消した / 作った user_cards.id。FK なし（行は消えている、または今後のトレードで移る。
  -- card_stone_transactions.user_card_id と同じ扱い）
  consumed_user_card_ids uuid[] NOT NULL,
  granted_user_card_ids uuid[] NOT NULL,
  request_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, request_id)
);
CREATE INDEX idx_card_exchange_transactions_user_streamer
  ON public.card_exchange_transactions (user_id, streamer_id, created_at DESC);
```
- 権限は既存のテーブルと同じく service_role のみ（`REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT … TO service_role`）。
- 将来の不正検知（#729）で「誰がいつ何を何枚消して何を得たか」を追えるよう、id の配列も残す。

### 4.3 交換 RPC
```sql
public.execute_card_exchange(
  p_twitch_user_id text,
  p_rule_id uuid,
  p_expected_input_rarity text,
  p_expected_input_quantity smallint,
  p_expected_output_card_id uuid,
  p_expected_output_quantity smallint,
  p_card_ids uuid[],        -- 出すカード（重複なし）
  p_quantities smallint[],  -- p_card_ids と同じ長さ。各 ≥ 1
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
```
業務上起こりうる失敗は、どの書き込みよりも前に `{success:false, error:<CODE>}` を返す（`accept_trade_offer` と同じ）。書き込みを始めた後の不整合は `RAISE` でトランザクションごと巻き戻す。

手順（番号の順にロックを取る）:

1. 引数を検証する（NULL、配列の長さ、各枚数 ≥ 1、カード id の重複）。違反は `RAISE 'INVALID_ARGUMENTS'`（アプリ層で先に弾くので、通常は届かない）。`users.twitch_user_id` から U を引く。
2. **`pg_advisory_xact_lock(hashtext('twica.card_exchange:' || U)::bigint)`**。同じ利用者の交換を直列にする。二重送信の2本目は1本目の確定を待ってから 3 に進むので、「コピーがもう無い」ではなく確実にリプレイになる。advisory lock の前例は `20261023000000_storage_reservation_and_reconcile.sql`。
3. **冪等リプレイ**: `card_exchange_transactions` に (U, p_request_id) があれば、保存した結果を `idempotentReplay: true` で返す。
4. **ルール行を FOR SHARE** で読む。無ければ `RULE_NOT_FOUND`、`enabled=false` なら `RULE_DISABLED`、`expected` のどれかが違えば `RULE_CHANGED`（§3.6）。T = Σp_quantities が N の倍数でなければ `INVALID_QUANTITY`。K = T / N。T > 200 または K×M > 200 なら `LIMIT_EXCEEDED`。
5. **受け取りカード X の `cards` 行を FOR UPDATE**。無い、`streamer_id ≠ S`、コンプ報酬カードのいずれかなら `OUTPUT_UNAVAILABLE`。`max_issuance_count` があれば、X の `user_cards` を COUNT して、上限を超えるなら `OUTPUT_SOLD_OUT`（残数を添える）。ここはガチャ RPC と同じロックなので、同じカードのガチャ排出と直列になり、上限を超えて出ることは無い。
6. **出すカードの定義を検証する**（`cards` 行はロックしない）。p_card_ids のどれかが §3.2 の 1〜3 を満たさなければ `INVALID_SELECTION`。3 は「S のルールの `output_card_id` に含まれない」で判定する。
7. **U のコピーをロックする**: `SELECT id FROM user_cards WHERE user_id = U AND card_id = ANY(p_card_ids) ORDER BY id FOR UPDATE`。得た id を配列に保持する。
8. カードごとに、7 で**ロックした行だけ**を対象にして「拘束されていないコピー」を数える（`NOT trade_copy_locked(id)`）。交換に出せる枚数（その数 − 1）より指定が多ければ `NOT_ENOUGH_COPIES`。足りていれば、新しい順に指定枚数を選ぶ。
   - 7 のロックの後に評価するので、出品・入札の確定はすべて見えている。出品トリガー・入札 RPC はコピーを FOR UPDATE してから拘束を作るので、7 から確定までの間に、ロック中のコピーに新しい拘束が付くことは無い。
   - 7 の後にガチャで増えたコピーは 7 の配列に入っていないので、選ばれない。
9. `DELETE FROM user_cards WHERE id = ANY(selected) AND user_id = U`。消えた行数が T と違えば `RAISE`（8 のロックの下では起こらない防御）。
10. `INSERT INTO user_cards (user_id, card_id) SELECT U, X FROM generate_series(1, K*M) RETURNING id`。
11. `card_exchange_transactions` に INSERT して、成功を返す: `{success:true, transactionId, sets, grantedCount, outputCard, consumedItems, idempotentReplay:false}`。

**ロック順とデッドロック**: 利用者の advisory lock → ルール行（FOR SHARE）→ 受け取りカードの `cards` 行（FOR UPDATE）→ 利用者の `user_cards`（id 順）。
- ガチャ RPC: `cards` 行 → `user_cards` へ INSERT。既存の `user_cards` 行は待たない。循環しない。
- カード削除（`cards` 行 → CASCADE で `user_cards`）: 交換でロックする `user_cards` は入力カードのものだけで、受け取りカード X のコピーは含まない（§3.5）。入力カード Y の削除は「Y の行 → Y のコピー」を待つが、交換は Y の `cards` 行を待たない。循環しない。
- ルール保存 API: ルール行だけを更新する。`user_cards` も `cards` もロックしない。
- `accept_trade_offer`・入札 RPC: 同じ利用者のコピーを交換と別の順で取りうるので、40P01（デッドロック）は理論上残る。アプリ側で1回だけ再試行する（`acceptTradeOffer` と同じ扱い）。
- 6 で入力カードの行をロックしないので、交換と同時に配信者が入力カードのレアリティ・上限を変えると、変更の直前に交換したのと同じ結果になる。`accept_trade_offer` が `trade_wantable` をロックしないのと同じ判断。

**受け取りカードのロックを持つ時間**: 5 の `cards` 行のロックは、9 の DELETE と 10 の INSERT が終わるまで続く。その間、行単位トリガー（§2）が最大 200 + 200 回、(user, card) の枚数を数え直す。受け取りカード X が有効なカードなら、同じ時間だけ X のガチャ排出（EventSub 経由を含む）が待たされる。§3.4 の 1回 200 / 200 の上限は、この待ち時間の上限でもある。X が無効なカードならガチャは X を引かないので、待たせない。所要時間は §10 で preview で測る。

**残るリスク（v1 では受け入れる）: 消えたコピーに出品が残る。** 同じ利用者が、別のタブで同じコピーの出品と交換を同時に行うと、次の順で起こる。
1. 出品 API のアプリ側チェックを通る
2. 交換が確定してコピーを DELETE する
3. 出品の INSERT トリガーは、コピーの行が無いので通す（既存の仕様。§2）
4. 実在しないコピーの open な出品が残る

この出品はボードに出て、出品者の上限（10件）にも数えられる。誰かが応諾しようとした時点で `accept_trade_offer` が `OFFER_INVALID` を返して cancelled にする。出品者はマイトレードから取り消せる。起きるのはアプリ側チェックから INSERT までの短い間だけで、カード定義の削除でも同じことは起こりうる。根本対策は「status='open' の INSERT で、行が無いコピーを拒否する」ようにトリガーを変えることだが、既存の契約と `tests/fixtures/add-card-trading-postgres.sql` の前提を変えるので、別 Issue に切り出す。

`COMMENT ON FUNCTION` に本書への参照を残し、`REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT EXECUTE … TO service_role`。

### 4.4 `src/lib/db/schema.ts`
2テーブルを追加する。既存テーブル（`cards` など）に列は足さない。`scripts/verify-db-schema.js` で DB と定義を双方向に突き合わせる。

## 5. API

### 5.1 配信者: `PUT /api/streamer/card-exchange-rules`
- body: `{ rules: [{ id?, inputRarity, inputQuantity, outputCardId, outputQuantity, enabled }] }`。配信者はセッションから決める（body の streamerId は受けない）。
- **差分で更新する**: id のある行は内容が変わったときだけ UPDATE、id の無い行は INSERT、送られなかった既存の行は DELETE。1トランザクションで、**DELETE → UPDATE → INSERT の順**に行う。ルールの id を保つことで、内容が変わっていないルールの交換が `RULE_CHANGED` にならない。
- **既存のルールの inputRarity は変えられない**（id のある行で、保存済みの値と違えば 400）。レアリティが実質的にルールの鍵なので、変えるときは「削除して追加」にする。UI は、保存済みの行のレアリティを変えたら id を外して送る。こうすると、2つのルールのレアリティを入れ替える保存も、先に DELETE が走るので UNIQUE (streamer_id, input_rarity) に途中でぶつからない（UNIQUE は遅延しない制約なので、UPDATE で入れ替えると途中で違反になる）。
- 検証（API 層）: UUID の正規化、R の正規化（trim + NFC。カスタムレアリティの検証と同じ規則）、R が一覧にあること（§3.1 の例外を含む）、R の重複なし、N と M が 1〜100、X が S のカードであること、X がコンプ報酬カードでないこと。他配信者のカードと存在しないカードは区別せず 404。
- 定型処理: CSRF、`validateContentType`、`rateLimits.streamerSettings`、`canUseStreamerFeatures`、テーブルが無いときは 503（`trade-wanted-restrictions` と同じ縮退）。
- 初期表示に使う読み込みは、`/dashboard/account` のサーバーコンポーネントから直接呼ぶ（`getTradeWantedRestrictionSettings` と同じ形）。

### 5.2 視聴者: `GET /api/card-exchange/[streamerId]`
- 返す内容:
  - `rules[]`: 有効なルールだけ。R・N・M と、受け取りカード（id、名前、画像、レアリティ、余白色、発行上限があれば残数）
  - `eligible[ruleId][]`: 本人のカードごとに、所有数・拘束されていない数・交換に出せる数（§3.2）
- 有効なルールが無ければ `rules: []`（ページは「この配信者の交換所は準備中です」と出す）。
- 拘束の判定は `src/lib/trade.ts` の `copyLockedExpr`（`trade_copy_locked`）を export して使う。ここで独自の判定を書かない。
- ログインが必要。`rateLimits` に読み取り用の設定を足す（`tradeRead` と同じ 100/分）。

### 5.3 視聴者: `POST /api/card-exchange/[streamerId]/exchanges`
- body: `{ ruleId, expected: { inputRarity, inputQuantity, outputCardId, outputQuantity }, items: [{ cardId, quantity }], requestId }`
- アプリ層で形・上限・合計が N の倍数であることを先に確かめてから、RPC を呼ぶ。40P01 は1回だけ再試行する（同じ requestId なので、結果は1回分にしかならない）。
- RPC のエラーは §7 の表どおりに HTTP へ変換する。表に無いコードは 500（何も書かれていない）。
- 定型処理: CSRF、新設の `rateLimits.cardExchangeWrite`（10/分。`tradeWrite` と同じ値で、名前を分けてトレードと枠を共有しない）。

### 5.4 視聴者: `GET /api/card-exchange/[streamerId]/history?cursor=`
- 本人の、その配信者での交換履歴。新しい順に 20件ずつ。表示はスナップショットから組み立てる。

### 5.5 共通
- `config/maintenance-write-surfaces.json` に `PUT /api/streamer/card-exchange-rules` と `POST /api/card-exchange/[streamerId]/exchanges` を `block` で登録する。
- 応答は `Cache-Control: private, no-store`。

## 6. UI

### 6.1 配信者: `/dashboard/account` のコレクション設定セクション
`TradeSettings` の下に `CardExchangeSettings` を置く。

- 1行 = 1ルール: `[有効]` `[交換に出すレアリティ ▼] × [N]` → `[受け取るカード（選択）] × [M]` `[削除]`。「ルールを追加」ボタンは、まだルールの無いレアリティがあるときだけ出す。
- 行の警告・注記:
  - 一覧に無いレアリティ（§3.1）
  - 受け取りカードが無効のとき:「ガチャには出ません。トレードには使えません」
  - 受け取りカードに発行上限があるとき:「残り n 枚。在庫が無くなると交換できません」
  - 受け取りカードが他のルールの入力レアリティに当たるとき:「このカードは交換に出せません」
- セクションの先頭に注意書きを置く。「受け取りカードは交換所で誰にでも表示されます。発行上限のあるカードは交換に出せません。各カード 1枚は視聴者の手元に残ります」。
- 保存は1ボタン（§5.1 の差分更新）。保存中は二重送信を防ぎ、失敗したら入力を戻さずエラーを出す。

### 6.2 視聴者: `/collection/[streamerId]/exchange`
- 入口: 配信者別コレクション（`/collection/[streamerId]`）の見出しに「交換所」ボタン。有効なルールがあるときだけ出す。
- ルール一覧: 1枚のカードにつき「[レアリティ] × N → [受け取りカードの画像] 名前 × M」と、「交換に出せる枚数: n 枚」。
- ルールを選ぶと、交換に出せるカードの一覧（画像・名前・所有数・枚数の増減ボタン）を出す。
  - 「被った分をまとめて選ぶ」ボタン: 各カードの交換に出せる枚数をすべて入れ、合計を N の倍数に切り下げる。切り下げで外す分は、交換に出せる枚数が少ないカードから外す（同数ならカード id 順）。被りの多いカードほど優先して交換に回り、結果は毎回同じになる。
  - 下部に「選択 T 枚 = K セット → 受け取り: X × K×M」。N の倍数でないときは「あと r 枚で次のセット」と出し、交換ボタンを押せなくする。
- 確認ダイアログ: 出すカードと枚数の一覧、受け取るカードと枚数、「交換は取り消せません」。送信時に requestId を作り、再送では同じ値を使う。
- 結果: 「X を n 枚受け取りました」。一覧と残数を読み直す。`RULE_CHANGED` のときは「交換レートが変わりました」と出し、最新のルールを読み直す（自動では交換しない）。
- 「交換履歴」タブ: §5.4。
- 375px 幅で崩れないこと。

### 6.3 公開の手順
`src/lib/constants.ts` に `CARD_EXCHANGE_UI_VISIBLE` を置き、preview で確認が終わるまで false にする。false の間は設定セクションと視聴者の入口ボタンを描画しない（`CARD_TRADE_UI_VISIBLE` と同じ運用）。API は false でも動く。

### 6.4 文言と案内
- 文言は `messages/ja.json` と `messages/en.json` の `cardExchange.*` に置く（`npm run lint:i18n`）。
- `/guide` に交換所の説明を足す。トレードとの違い（相手が要らない・レートは配信者が決める・取り消せない）を書く。

## 7. エラー

| RPC のコード | HTTP | 利用者への表示 | 備考 |
|---|---|---|---|
| `RULE_NOT_FOUND` / `RULE_DISABLED` | 409 | この交換は現在受け付けていません | 一覧を読み直す |
| `RULE_CHANGED` | 409 | 交換レートが変わりました。内容を確認してください | §3.6 |
| `INVALID_QUANTITY` / `LIMIT_EXCEEDED` | 400 | 枚数を確認してください | アプリ層で先に弾くので、通常は届かない |
| `INVALID_SELECTION` | 409 | 交換に出せないカードが含まれています | 配信者がカードのレアリティや上限を変えた直後などに起きる |
| `NOT_ENOUGH_COPIES` | 409 | 交換に出せる枚数が足りません | 出品・入札で拘束されたか、別の画面で交換した |
| `OUTPUT_UNAVAILABLE` | 409 | この交換は現在受け付けていません | 受け取りカードの削除・コンプ報酬への指定 |
| `OUTPUT_SOLD_OUT` | 409 | 受け取りカードの在庫が足りません（残り n 枚） | D2 |
| `USER_NOT_FOUND`（RAISE） | 500 | — | セッションがあれば起きない |

## 8. テスト（すべて CI で走らせる。ローカルでは走らせない）

- **unit**
  - ルール保存 body の解析（境界値、レアリティの正規化・重複、UUID）
  - 「被った分をまとめて選ぶ」の計算（N の倍数への切り下げ、減らす順、1枚残し）
  - RPC エラー → HTTP の対応表（既存の `TRADE_ACCEPT_RPC_ERRORS` と同じく集合で固定する）
  - migration の文面（権限、関数の引数、`SECURITY INVOKER` と `search_path`）
- **integration（実 PostgreSQL。`tests/integration/card-exchange-pg.test.ts`）**
  - 成功（複数カード・複数セット）。`card_owner_stats` が交換後の枚数と一致する
  - 1枚残し、拘束中のコピーを除外、受け取りカードを入力にできない、上限付きカードを入力にできない
  - `RULE_CHANGED`、`RULE_DISABLED`、`OUTPUT_SOLD_OUT`、`OUTPUT_UNAVAILABLE`（コンプ報酬カード、削除済み）
  - 冪等: 同じ requestId の再送は `idempotentReplay`、二重に消費しない
  - 新しい順に消費する（最初に入手したコピーが残る）
- **並行（`tests/fixtures/card-exchange-concurrency.sh`。既存の `trade-auction-concurrency.sh` と同じ形）**
  - 同じ requestId の同時2本 → 成功1 + リプレイ1
  - 同じコピーへの交換と出品の同時実行 → 出品が先に確定したら、交換はそのコピーを数えない（`NOT_ENOUGH_COPIES` か、他のコピーで成立）。交換が先に確定したら、交換は成立し、INSERT された出品は応諾時に `OFFER_INVALID` で cancelled になる（§4.3 の残るリスク）。どちらの順でも、1枚のコピーが交換と成立トレードの両方に使われることは無い
  - 発行上限 1 の受け取りカードへの、交換とガチャ排出の同時実行 → 上限を超えない
- 新しいテストファイルは `.github/workflows/ci.yml` のパスフィルタに追加する（実 PG のテストは列挙したファイルだけが走る）。

## 9. migration とデプロイの順序（デプロイ窓 #788）
- migration は加法的なので、旧アプリを壊さない。
- 新アプリが migration より先に動いた場合、テーブルが無い（42P01）と API は 503 を返し、UI は「準備中」を出す。`CARD_EXCHANGE_UI_VISIBLE=false` で出す間は、利用者からは見えない。
- 後片付けの migration（contract）は要らない。

## 10. QA（preview）
- migration を含むので、`docs/QA.md` の「Preview 実経路ゲート」の **DB 行（項目 1〜7 すべて）**に当たる。交換所はガチャ・overlay・チャットのコードに触れない。それでも、DB の行は「対象外にできない」と定められているので、preview 昇格時に**実チャネルポイント引き換えを含む確認**が要る。これは `twica-preview-redemption` の手順で行う。
- 交換所そのものの確認（preview、固定 URL）:
  1. 配信者として、ルールを作る（有効カード・無効カード・上限付きカード）→ 保存 → 再読み込みしても残る
  2. 視聴者として、交換所を開き、被った分をまとめて選ぶ → 交換 → コレクションで枚数が増減している
  3. 出品中のコピーが一覧の数から外れている
  4. 配信者がレートを変えた後に、古い画面から交換する → `RULE_CHANGED`
  5. 上限付きの受け取りカードの在庫切れ
  6. 375px 幅
  7. 最大枚数（出す 200 / 受け取る 200）で交換し、交換 API の応答時間を測る。受け取りカードが有効なら、これがガチャ排出の最大の待ち時間になる（§4.3）
- ブラウザの操作は subagent に任せる。本番アカウントの状態を変える操作は、明示の指示が無いかぎりしない（CLAUDE.md）。preview の検証用データは後で消す。

## 11. 実装の分割
1. **DB**: migration（2テーブル + RPC）、`schema.ts`、integration・並行テスト、CI のパスフィルタ
2. **配信者**: 保存 API、`CardExchangeSettings`、maintenance の登録、i18n
3. **視聴者**: 読み取り・交換・履歴の API、`/collection/[streamerId]/exchange`、入口ボタン、ガイド、i18n
4. **公開**: preview 確認後に `CARD_EXCHANGE_UI_VISIBLE=true`

1 は独立レビューの対象（DB・所有権の移動）。2・3 は複数画面にまたがるので、どちらかで1回だけ独立レビューを行う（CLAUDE.md「Review」）。

## 12. 対象外・将来
- ガチャで引いた瞬間の自動変換（§1.2）
- **カードを指定した入力**（例: コイン A ×10 → カード Z）。「通貨で買うショップ」にあたる。§3.5 の循環防止をグラフで判定する必要があるので v1 では入れない。当面は、配信者が自分のアカウントでトレードを出品して代わりにできる（「交換対象の制限」で求むを通貨カードに絞る運用、#1790）。
- 同じレアリティへの複数ルール（D5）
- ガチャに出ないがトレードには使える「交換専用カード」（§2 のガチャの抽選対象の行）
- 交換のチャット通知・overlay 表示
- 配信者向けの利用統計（ルールごとの交換回数）。`card_exchange_transactions` から後で出せる
