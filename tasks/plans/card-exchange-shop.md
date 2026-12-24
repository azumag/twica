# 公式交換所（レアリティ別・カード個別の固定交換ルール）設計

状態: **設計 v2（未着手。§0.1 のオーナー判断は確定済み。§0.2 の追加論点は推奨案で書いた。設計レビュー待ち）**／ 関連: #534（重複カード→石交換・休眠中）、#592（発行上限の数え方）、#715（トレード）、#720（コンプ報酬）、#934（カードランキング）、#1790 / `trade-wanted-restriction.md`（通貨カード運用）、#2130（カスタムレアリティの改名・削除の伝播）

> 現行 runtime は PlanetScale PostgreSQL 固定（`tasks/plans/README.md`）。本書は現行の DB helper（Drizzle + `withDbRetry`）と `db/planetscale/migrations` を前提にする。
> 要望は問い合わせ経由で受けた。リポジトリは公開なので、問い合わせ本文と投稿者は本書に載せない。

### v1 → v2 の変更点（要約）
- **D4 を変更**: 「各カードを最低1枚残す」をサーバーで強制しない。拘束されていないコピーは最後の1枚まで出せる。UI でカードごとに枚数を選ばせ、確認ダイアログで「手元から無くなるカード」を明示する（§3.2、§6.2）。
- **D5 を変更**: 同じレアリティに複数のルールを置ける。重複は `(入力, 受け取りカード)` の組で禁止し、ルールの総数は配信者ごとに 100 までとする（§3.1、§4.1）。
- **カード個別ルールを追加**: 「カード A ×N → カード Z ×M」。レアリティ別ルールと組み合わせて「コモン → コイン A」「コイン A ×10 → 限定 Z」の2段階交換を完結できる（§3.1）。
- **循環防止を作り直す**: v1 の「受け取りカードはどのルールでも入力にできない」を、「レアリティ別ルールの入力からだけ除外する」に緩めた。そのうえで、カード個別ルールの辺が作るグラフを DB で非循環に保つ。証明と、保存時と実行時の役割分担は §3.5 に書く。
- **ロック順を直す**: v1 は「ルール行 FOR SHARE → 受け取りカードの `cards` 行」の順だった。この順は、受け取りカードを削除するときの「`cards` 行 → CASCADE でルール行」と逆向きで、デッドロックになりうる。v2 では `cards` 行を先にロックする（§4.3）。

## 0. オーナー判断

### 0.1 確定済み（2026-12-10）

| # | 論点 | 確定内容 |
|---|---|---|
| D1 | 発行上限（`max_issuance_count`）付きのカードを交換に**出せる**か | **出せる（2026-12-10 に変更）**。レアリティ別・カード個別のどちらの入力でも同じ。変更前は「出せない」だった（下の変更履歴） |
| D2 | 受け取りカードにも発行上限を適用するか | **適用する**。在庫として働き、数え方はガチャと同じ「現在の所有数」 |
| D3 | 受け取りカードに無効（`is_active=false`）のカードを指定できるか | **できる**。交換所でしか手に入らない限定カードや通貨カードを作れる。既存のトレードは無効カードを扱えない（§2）ので、設定画面でその旨を示す |
| D4 | 各カードを最低1枚残すことをサーバーで強制するか | **強制しない（v1 の推奨から変更）**。拘束中（出品・入札中）でないコピーは最後の1枚まで出せる。UI ではカードごとに枚数を選べるようにし、「被った分をまとめて選ぶ」「すべて選ぶ」の補助ボタンを置く。確認ダイアログでは「手元から無くなるカード」を明示する |
| D5 | 同じレアリティに複数のルールを置けるか | **置ける（v1 の推奨から変更）**。例: コモン 1枚 → A ×1 と、コモン 5枚 → B ×1 を並べられる。カード個別ルールも同様に複数置ける |
| D6 | 交換所に出すカードの名前・画像を、未所持カードの公開設定（`show_unowned_card_*`）と関係なく表示するか | **表示する**。ルールを作ったことを公開への同意とみなし、設定画面にその旨を明記する |
| D7 | プランで制限するか | **制限しない** |
| D8 | #534（重複カード→石交換）をどうするか | **再開しない方向**（close の判断はオーナー） |

**D1 の変更履歴**
- 2026-12-10（オーナー判断）: 「出せない」から「出せる」へ変更した。上限は「現在の所有数」で数える（#592）ので、上限付きカードを交換で消すと枠が空き、一点物もガチャから再び出うる。これは許容する。受け取り側の在庫（D2）は変えない。migration は `20261210120000_allow_capped_card_exchange_input.sql`。保存時の `EXCHANGE_RULE_INPUT_CAPPED`、設定画面の警告、カード編集画面の注記は撤去した。RPC は `INPUT_UNAVAILABLE` を返さなくなった（アプリ側の対応表には適用順序の窓のために残す）。**本書の §3 以降にある「D1」の記述（入力に発行上限が無いこと）は変更前の内容で、現在は適用しない。**

**D6 の変更履歴**
- 2026-12-24（オーナー判断）: 交換ルールごとに「受け取りカードをモザイク表示」（`card_exchange_rules.mosaic_output`、既定 `false`）を選べるようにした。migration は `20261224000000_card_exchange_mosaic.sql`。モザイクはそのカードを1枚も持っていない視聴者にだけかかり、拘束中（出品・入札中）のコピーでも所持扱いになる。カード名は表示し、隠すのは絵だけ。未所持の視聴者には元画像 URL を一切送らず（API 応答・HTML に含めない）、極小画像のルート `/api/card-exchange/{streamerId}/mosaic/{cardId}?v={元URLのSHA-256の先頭16桁}` を配る。作れない場合は伏せ絵（プレースホルダー）とし、元画像へのフォールバックは絶対にしない（fail-closed）。交換所以外の表示（コレクションページの未所持カード公開設定など）には影響しない。D6 の「未所持カードの公開設定と関係なく交換所に表示する」はカード名について維持し、絵はルールごとのこの設定に従う。交換に出すカード側のモザイク表示は下の追加履歴で別トグルとして拡張した。
- 2026-12-24（方式変更）: モザイク画像を Cloudflare Images の変換でサーバー生成する方式をやめ、**配信者のブラウザで作る**方式に置き換えた（Cloudflare Images の変換は一切使わず、`wrangler.toml` の `[images]` / `[env.preview.images]` も削除）。配信者本人用の管理ルート `GET/PUT /api/streamer/card-exchange-mosaic/{cardId}` を追加する。GET はセッションと `canUseStreamerFeatures` で認証し、所有カード（他人・不明は404）について現在の元画像のモザイクが R2 に保存済みなら 204、未保存なら元画像を同一オリジン（CORS で canvas が汚染されないように）で返す。元画像の取得は https のみ・認証情報入り URL 拒否・redirect manual・10秒 timeout・`UPLOAD_CONFIG.ALLOWED_TYPES` のみ・10MB 上限（Content-Length と実バイト数の両方）。PUT `?v=` は CSRF 検証必須で、body は PNG を64KBで打ち切り、署名・IHDR・幅1〜16px・高さ1〜64px・64KB以下を検証する。`v` が現在の元画像の SHA-256 先頭16桁と違えば 409（取得後に画像が差し替わった場合に古い絵を保存しない）。保存キーは配信者ごとに分けて `mosaic/w16/{streamerId}/{元URLのSHA-256}.png`（同じ外部 URL を使う別配信者に上書きされないため）。ブラウザ側では GET（204 なら完了）→ `createImageBitmap` → canvas で幅16px・高さ `max(1, min(64, round(16*h/w)))` → `toBlob("image/png")` → CSRF 付き PUT の順で処理し、同時実行は最大4、同じカードの処理中の重複は1つにまとめ、完了結果は保持せず毎回サーバーに確認する。設定画面はモザイク（受け取りカード、およびカード個別ルールでは交換に出すカード）を ON にした時点と ON の行の対象カードを選び直した時点で作成を始め、保存時はモザイク ON の全対象カードの作成（保存済みは 204 で即終了、対象カードはカード id で重複排除）を待ってからルールを保存し、進み具合「モザイク画像を作成中 n/m」を表示する。作れないカードがあっても保存は通し、保存成功の後に「モザイク画像を作れなかったカードがあります。そのカードは「非表示」になります。もう一度保存すると作り直します。」と表示する。視聴者向けルート `/api/card-exchange/{streamerId}/mosaic/{cardId}` は認証・認可をそのままに、保存済みの PNG を中身まで検証して返すだけにし、無ければ 404 を返す（元画像の fetch・Images binding・生成はすべて削除）。カード画像を差し替えた後は新しい元 URL のモザイクが未生成のため、交換ルールを保存し直すまでそのカードは「非表示」になる。
- 2026-12-24（交換に出すカードへ拡張）: 交換ルールごとに「交換に出すカードをモザイク表示」（`card_exchange_rules.mosaic_input`、既定 `false`、受け取り側の `mosaic_output` とは独立）を追加した。migration は `20261224020000_card_exchange_mosaic_input.sql`（`mosaic_input boolean NOT NULL DEFAULT false` と、レアリティ別ルールでは `false` を強制する CHECK `card_exchange_rules_mosaic_input_card_only`）。設定できるのはカード個別ルール（`rule_type='card'`）だけで、レアリティ別ルールの行にはチェックボックスを出さず、サーバー（PUT body の検証）でも `true` を拒否し、DB の CHECK でも拒否する。PUT body の `mosaicInput` は省略可（既存行は現在値を維持、新規行は `false`、boolean 以外は拒否。`deleteRuleIds` の方式は変えない）。モザイクのかかり方・カード名の扱い・元画像 URL を未所持の視聴者へ一切送らない点・ブラウザで作って R2 に保存する方式・失敗時の非表示（fail-closed）は受け取り側と同じ。モザイク対象の集合は有効ルールの（`mosaic_output` の受け取りカード）∪（`mosaic_input` の入力カード）で、交換所応答・履歴・交換成功応答・視聴者向けモザイクルート `/api/card-exchange/{streamerId}/mosaic/{cardId}` の認可のすべてがこの同じ集合を使う（同じカードが受け取り・入力のどこに現れても、未所持なら隠す）。設定画面は入力側のチェックを ON にした時点・ON の行の入力カードを選び直した時点・保存時に、受け取り側と同じ仕組みでモザイク画像を作り、保存時は対象カードをカード id で重複排除する。失敗時の案内・ガイド・設定画面の注意書きも受け取りカードに限らない文言にした。

### 0.2 v2 で新たに出た論点（推奨案で書いた。ブロッカーではない）

| # | 論点 | 推奨（本書の前提） | 代案 | 推奨の理由 |
|---|---|---|---|---|
| E1 | カード個別ルールの**入力カード**も、未所持カードの公開設定と関係なく交換所に表示するか | **表示する**（D6 の延長） | 公開設定に従ってマスクする | 「何を何枚持ち込めばよいか」が見えない交換所は成り立たない。入力カードも配信者自身が選んだカードに限られる |
| E2 | 同じ `(入力, 受け取りカード)` の組で、別のレートのルールを並べられるか（例: コモン 1枚 → A ×1 と コモン 10枚 → A ×12 のまとめ買い割引） | **並べられない**（partial UNIQUE で禁止） | 並べられる | 同じ受け取りカードに別のレートが並ぶと、どれを使えばよいか視聴者が迷う。後から UNIQUE を外す変更は加法的で済む |
| E3 | 配信者あたりのルール総数の上限 | **100**（レアリティ別とカード個別の合計） | 50（設定画面の見通しを優先する） | レアリティは既定 4 種 + カスタム最大 50 で 54 種類ある。そのすべてに1本ずつ置いたうえで、カード個別ルールや同じレアリティの複数ルールの余地も残せる。循環チェック（再帰 CTE）と除外集合の計算は、100 本でも軽い |
| E4 | コンプ報酬カード（`pack_completion_rewards.reward_card_id`）を、**入力として**消費してよいか | **してよい**（受け取りにはできない。これは v1 と同じ） | 入力からも除外する | 付与済みの報酬は `already_granted` で再付与されない（§2）ので、消しても増殖しない。手放すかどうかは所有者が決めてよい |
| E5 | 循環のない連鎖による増幅（例: A ×1 → B ×100、B ×1 → C ×100 で 1 → 10,000）に、深さの上限を置くか | **置かない** | 連鎖の段数を制限する | 循環が無いかぎり増幅は有限で、配信者が設定したレートどおりの結果になる（§3.5）。段数の上限は安全性に寄与しない |

## 1. 要望と解釈

### 1.1 要望（一般化）
配信者が、**交換レートを固定で設定**できるようにしたい。

- レアリティ別: コモン 1枚 → カード A ×1、エピック 1枚 → カード A ×10、レジェンダリー 1枚 → カード B ×1、独自レアリティ 10枚 → カード C ×1。
- カード個別（v2 で追加）: カード A ×10 → カード Z ×1。
- 運営の回答は「公式交換所・ショップのイメージ」。両者を組み合わせると、「被りカード → 通貨カード（コイン）→ 限定カード」という2段階の交換を、交換所の中で完結できる。

### 1.2 解釈
- **視聴者が自分で交換所に持ち込み、配信者が決めたレートで交換する。** 相手のいるトレードと違い、配信者が用意した窓口と交換するので、相手を待たずに成立する。要望の「自動で」はこの意味に取る。
- レアリティ別ルールで交換に出すカードは「そのレアリティのカードなら何でもよい」。同じカードを N 枚そろえる必要は無く、混ぜてよい（独自レアリティ 10枚 = そのレアリティのカードを合計 10枚）。
- カード個別ルールで交換に出すカードは、指定された1種類だけ。
- **対象外: ガチャで引いた瞬間に自動で変換すること。** ガチャ・overlay・チャット通知の実経路を変えることになり、引いたカードがコレクションに残らない。

## 2. 既存機能との関係（調査結果）

| 既存 | 内容 | 本機能との関係 |
|---|---|---|
| `user_cards` | 1行 = 1枚。所有枚数は行数（00010 以降、同じカードを複数枚持てる） | 交換に出したコピーは **DELETE**、受け取りは **INSERT**。トレードのような `user_id` の付け替えではない |
| `trade_copy_locked(user_card_id)`（20261018030000） | 通常出品・オークション出品・有効な入札に使われているコピーを「拘束中」と判定する唯一の関数 | **拘束中のコピーは交換に出せない**。RPC はコピーを FOR UPDATE したあとでこの関数を呼ぶ |
| `cards.max_issuance_count`（00067）と #592 | 発行上限は `user_cards` の COUNT（現在の所有数）で数える。ガチャ RPC（`execute_gacha_transaction_with_chat_outbox`、20261031120000）は、**引いたカードの `cards` 行を、上限の有無に関係なく FOR UPDATE する**。1回の呼び出しでロックする `cards` 行は1行だけ | D1: 上限付きカードは入力にしない。D2: 受け取りカードの上限は、ガチャと同じ方法（`cards` 行を FOR UPDATE → COUNT）で確かめる。§4.3 のロック順は、このガチャのロックと矛盾しない順にする |
| コンプ報酬（#720、20260907000000） | 報酬カードは無効のまま保ち、有効化はトリガー `prevent_activating_reward_card` で拒否する。付与は `grant_pack_completion_reward` が「その時点でパックの有効カードをすべて所有しているか」で判定し、`pack_completion_reward_grants` で1パック1回に限る。`grant_pack_completion_reward` と `set_pack_completion_reward` は `streamers` 行を FOR UPDATE する | **報酬カードは受け取りカードにできない**（交換で手に入るとコンプの意味が無くなる）。入力としては消費できる（E4）。D4 の変更により、**付与の前に**パックのカードの最後の1枚を交換に出すと、コンプが未達に戻る。付与の後に出しても、報酬は回収されず、再付与もされない。交換 RPC は `streamers` 行をロックしない（§4.3） |
| カードストーン（00059 / 00060、#534） | `exchange_duplicate_card_for_stones` は休眠中で、アプリからの呼び出しは無い | 使わない。D8 |
| トレードの有効カード条件（`cardIsActive`、`src/lib/trade.ts`） | 出品カード・求めるカードとも `is_active=true` が必要 | 受け取りカードが無効だと、交換で得た後にトレードへ出せない。D3 の注記で示す |
| ガチャの抽選対象（`src/lib/services/gacha.ts`） | `is_active=true` のカードのうち報酬のパック指定に合うもの | 無効の通貨カードはガチャに出ない。交換所でしか手に入らない |
| 所持カードの表示（`get_user_card_counts`、baseline） | `is_active` で絞らない。所持している無効カードもコレクションに出る | 受け取りカードが無効でも、コレクションに表示される |
| `card_owner_stats`（トリガー `trg_sync_card_owner_stat` → `refresh_card_owner_stat`、行単位） | `user_cards` を INSERT / DELETE するたびに、その (user, card) の枚数を数え直す。枚数が 0 になれば行を DELETE し、それ以外は `INSERT … ON CONFLICT DO UPDATE` で書く。`card_owner_stats.card_id` は `cards` への FK（`ON DELETE CASCADE`） | 何もしなくても集計は保たれる。行数に比例して重くなるので、1回の交換枚数に上限を置く（§3.4）。カード削除の CASCADE とのロックの関係は §4.3 |
| 所有ベースの公開ランキング（`get_card_ranking` の「蒐集カード数」、#934。配信者の opt-in が必要） | 有効カードの**種類数**（`COUNT(DISTINCT card_id)` かつ `is_active = true`）で順位を決め、合計枚数は表示だけに使う | D4 の変更により、交換で最後の1枚を出すと**種類数が減りうる**。増えるのは、有効な受け取りカードを新たに得たときの1種類だけ（無効カードは数えない）。交換で種類数を水増しする経路は無いので、ランキング側の対応は不要。確認ダイアログで「手元から無くなるカード」を示す（§6.2） |
| 通常出品の INSERT トリガー（`trade_offers_enforce_copy_lock`） | コピーを FOR UPDATE して所有と拘束を確かめる。**コピーの行が無ければ拒否せずに通す**（応諾時に `accept_trade_offer` が `OFFER_INVALID` で cancelled にする） | 交換所は、コピーを DELETE する初めての日常的な経路になる。§4.3 の「残るリスク」を参照 |
| カスタムレアリティ（`streamers.custom_rarities`） | 一覧を丸ごと置き換えて保存する。名前を変えても消しても、`cards.rarity` には伝わらない（#2130） | レアリティ別ルールは `cards.rarity` の文字列と照合する。一覧から消えたレアリティのルールにも、そのレアリティのカードが残っていれば当たる。設定画面では警告バッジを出す（§3.1） |
| トレード設定の置き場所 | `/dashboard/account` のコレクション設定セクション（`TradeSettings`、`CARD_TRADE_UI_VISIBLE` で表示を切り替える） | 交換所の設定も同じセクションに置く |
| メンテナンス中の書き込み | `src/middleware.ts` が /api の書き込みを一律に止める。`config/maintenance-write-surfaces.json` への登録は CI（`check:maintenance-surfaces`）で強制される | 新しい書き込み route は 2本。どちらも `block` で登録する |

## 3. 仕様

### 3.1 ルール（配信者が設定する）
ルールは2種類ある。どちらも有効・無効を切り替えられる。

| 種類 | 形 | 入力の条件（保存時） |
|---|---|---|
| **レアリティ別**（`rule_type='rarity'`） | 「レアリティ R のカード **N 枚** → カード X **M 枚**」 | R は保存時点の配信者のレアリティ一覧（既定 4 種 + `custom_rarities`）から選ぶ |
| **カード個別**（`rule_type='card'`） | 「カード A **N 枚** → カード X **M 枚**」 | A は配信者自身のカード（有効・無効を問わない）。`max_issuance_count IS NULL`（D1）。A ≠ X |

共通:
- X は**その配信者自身のカード**（有効・無効を問わない。D3）。ただし、コンプ報酬に設定されているカード（`pack_completion_rewards.reward_card_id`）は選べない。
- N と M はどちらも **1〜100** の整数。
- **重複の禁止**（E2）: 同じ配信者の中で、レアリティ別は `(R, X)`、カード個別は `(A, X)` の組がそれぞれ一意。同じレアリティ・同じ入力カードに、受け取りカードの違うルールは何本でも置ける（D5）。
- **総数の上限**（E3）: 1配信者につき、レアリティ別とカード個別を合わせて **100 本**。
- **循環の禁止**: カード個別ルールの辺が循環を作る保存は拒否する（§3.5）。
- **ルールの id ごとに、種類・入力（R または A）・受け取りカード X は変えられない。** 変えられるのは N・M・有効/無効だけ。種類・入力・受け取りを変えたいときは「削除して追加」になる（§5.1）。こうすると、循環の判定は INSERT のときだけで足りる（§3.5）。
- X または A のカードが削除されたら、ルールも消える（FK `ON DELETE CASCADE`）。交換履歴はスナップショットで表示する。
- レアリティ別ルールの R が、保存後に配信者のレアリティ一覧から消えた場合: 内容を変えずに再保存するのは許す（他のルールを編集するたびに削除を強いないため）。設定画面に「一覧に無いレアリティ」の警告バッジを出す。照合は常に `cards.rarity = R`。
- カード個別ルールの A に、保存後に配信者が発行上限を付けた場合: ルールは残すが交換はできない（RPC が `INPUT_UNAVAILABLE` を返す）。設定画面に警告バッジを出す。カード編集画面でも、上限を付ける前に「交換所の入力に使われています」と注記する。

### 3.2 交換に出せるコピー
視聴者 U がルール r（配信者 S）で交換に出せるコピーは、次の条件をすべて満たす `user_cards` 行に限る。

**レアリティ別ルール（入力レアリティ R）:**
1. `user_id = U`、カードの `streamer_id = S`、`rarity = R`
2. カードの `max_issuance_count IS NULL`（D1）
3. カードが **S のどのルール（種類・有効/無効を問わない）の受け取りカードでもない**（§3.5 の除外。これが循環防止の要）
4. `trade_copy_locked(id)` が false（出品中・入札中でない）

カードの `is_active` は問わない（無効化された旧カードの被りも交換に出せる）。コンプ報酬カードも、R に当たれば出せる（E4）。

**カード個別ルール（入力カード A）:**
1. `user_id = U`、`card_id = A`（A の `streamer_id = S`）
2. A の `max_issuance_count IS NULL`（D1。保存後に上限が付いた場合は `INPUT_UNAVAILABLE`）
3. `trade_copy_locked(id)` が false

A がどれかのルールの受け取りカードであってもよい（2段階交換の通貨カードがこれにあたる）。A の `is_active` は問わない（無効の通貨カードを使える）。

**共通:**
- **最後の1枚も出せる**（D4）。カード c について、交換に出せる枚数 = 拘束されていないコピー数。
- 消すコピーは、同じカードの中で**入手の新しい順**（`obtained_at DESC, id DESC`）に選ぶ。最初に手に入れたコピーを残すため。

### 3.3 受け取り
- 受け取りカード X を K×M 枚 INSERT する（K = セット数。§3.4）。`obtained_at` は now()。
- X に発行上限があれば、`現在の所有数 + K×M ≤ max_issuance_count` を満たさないかぎり交換全体を拒否する（`OUTPUT_SOLD_OUT`。D2）。一部だけ受け取らせることはしない。
- `gacha_history` には書かない（ガチャ統計・ランキング・排出統計に交換所の分を混ぜない）。記録は §4.2 の専用テーブルに残す。

### 3.4 1回の交換
- 1回の交換は1つのルールだけを使う。
- レアリティ別: 視聴者は「カードごとの枚数」を指定する（例: カード P を 3枚、Q を 7枚）。合計枚数 T は N の倍数でなければならず、K = T / N（≥ 1）。
- カード個別: 視聴者はセット数 K を指定する。T = K×N（カードは A だけ）。
- 1回の上限: **出す枚数 T ≤ 200、受け取る枚数 K×M ≤ 200**。N, M ≤ 100 なので、どのルールでも 1セットは必ず収まる。上限は `card_owner_stats` の行単位トリガー（§2）と、RPC がロックする行の数を抑えるため。
- 2段階交換（コモン → A、A ×10 → Z）は2回の交換として行う。1回の交換で連鎖をまとめて実行することはしない（§12）。
- 交換は取り消せない（UI の確認ダイアログで明示する）。

### 3.5 不変条件: 循環（無限増殖）を防ぐ

#### 3.5.1 なぜ v1 の規則では足りないか
v1 は「どのルールの受け取りカードも、どのルールでも交換に出せない」で循環を防いでいた。これでは「コモン → A」と「A ×10 → Z」を同時に置けない（A が受け取りカードなので、カード個別ルールの入力にもできない）。v2 では、この除外を**レアリティ別ルールの入力だけ**に残し、カード個別ルールの循環は別の方法で防ぐ。

#### 3.5.2 交換グラフ
配信者 S について、ある時点の**交換グラフ** G を次のように定める。頂点は S のカード、辺 u → v は「u のコピーを消して v のコピーを作る交換がある」ことを表す。

- **カード個別ルール** A → X（有効・無効を問わない）: 辺 A → X。この辺はルール行だけで決まり、カードの属性で変わらない（§3.1 で id ごとに A と X は不変）。
- **レアリティ別ルール** R → X: 実行時点で §3.2 の条件 1〜3 を満たすすべてのカード c について、辺 c → X。この辺の集合は、カードのレアリティ・発行上限・カードの追加・ルールの追加で変わる。

ルールの有効・無効は辺の有無に影響させない。無効のルールで交換はできないが、グラフ上は辺として数える（有効・無効を切り替えて循環を作れないようにするため）。

**循環が無ければ増殖は有限**: G が非循環なら、カードをトポロジカル順に並べられる。どの交換も、ある頂点のコピーを消して、順序が後ろの頂点のコピーを作る。手元のコピーは有限で、各頂点から先の経路も有限なので、交換を何回繰り返しても作れるコピーの総数には上限がある。連鎖で倍率が掛け合わさること（E5 の例）はありうるが、それは配信者が設定したレートの結果で、無限ではない。逆に G に循環があれば、倍率の積が 1 を超える循環で無限に増やせる（例: コモン → A(レア) ×2、レア → B(コモン) ×2 なら1周で4倍）。したがって **「G が常に非循環」が守るべき不変条件**である。

#### 3.5.3 非循環であることの証明
**主張**: 次の2つが成り立つなら、G は**どの時点でも**非循環である。

- (I1) **レアリティ別ルールの入力から、S のいずれかのルールの受け取りカードを除外する**（§3.2 の条件 3。実行時に評価する）
- (I2) **カード個別ルールの辺だけからなる部分グラフ G_card が非循環**（保存時に DB が保証する。§4.1）

**証明**: G に循環 C があると仮定する。C がレアリティ別の辺 c → X を1本でも含むなら、C の上で c に入ってくる辺 b → c がある。その辺がカード個別ルールでもレアリティ別ルールでも、c はそのルールの受け取りカードである。すると (I1) により c はレアリティ別の入力から除外されているので、c → X は存在しない。これは矛盾である。よって C はカード個別の辺だけからなり、G_card の循環になる。これは (I2) に反する。∎

この証明は、カードの `rarity`・`max_issuance_count`・`is_active` の値にも、ルールの有効・無効にも依存しない。したがって、次のどの操作でも循環は生まれない。

| 操作 | 影響 | 循環が生まれない理由 |
|---|---|---|
| カードのレアリティ変更（例: 受け取りカード Z をコモンに変える） | レアリティ別の辺の集合が変わる | Z は受け取りカードなので (I1) で除外され続ける。辺の始点は常に「何からも作られないカード」（入次数 0）で、入次数 0 の頂点は循環に乗れない |
| カードの追加・有効化・無効化・発行上限の変更 | レアリティ別の辺の集合が変わる（上限を付けると辺が減る） | 同上 |
| ルールの有効・無効の切り替え | G は変わらない（無効のルールも辺として数える） | — |
| ルールの N・M の変更 | G は変わらない（辺の有無は N・M に依存しない） | — |
| ルール・カードの削除（カード削除の CASCADE を含む） | 削除したルールの辺は消える。一方で、そのルールの受け取りカードが他のどのルールの受け取りカードでもなくなると、(I1) の除外から外れ、そのカードを始点とするレアリティ別の辺が**増える**ことがある | 増えた辺の始点は、その時点で何からも作られないカード（入次数 0）なので、循環に乗れない。証明は各時点の状態について成り立つ |
| カード個別ルールの追加 | G_card に辺が増える | 保存時のチェックで (I2) を保つ（§4.1） |
| レアリティ別ルールの追加 | 新しい受け取りカード X が (I1) の除外集合に入り、辺 c → X が増える | 証明はルールの集合によらず成り立つ |

#### 3.5.4 保存時チェックと実行時チェックの役割分担

| 検査 | どこで | 何を守るか | なぜそこで |
|---|---|---|---|
| (I2) G_card の非循環、自己ループ禁止（A ≠ X） | **保存時**（API で事前検証し、DB のトリガーで強制） | 静的なグラフ | カード個別の辺はルール行だけで決まり、行の id ごとに不変。INSERT のときだけ調べればよい |
| ルール総数 ≤ 100、`(入力, X)` の一意性、A と X が S のカードであること | 保存時（API + DB） | 表の整合 | 同上。他配信者のカードが混ざると、`streamer_id` で絞る循環判定と除外集合をすり抜けるので、DB でも拒否する |
| (I1) レアリティ別入力からの受け取りカードの除外 | **実行時**（RPC） | 動的な辺 | レアリティ別の辺は、カードの属性によって保存後にも変わる。保存時に禁止しても、後のレアリティ変更で崩れる。実行時に、その時点のルール集合で除外すれば常に正しい |
| D1（入力に発行上限が無いこと）、入力カードのレアリティ一致、所有と拘束 | 実行時（RPC。保存時にも D1 を事前検証する） | 動的な属性 | 同上 |

(I1) で除外する集合は「S のルールの受け取りカードすべて」で、ルールの種類も有効・無効も問わない。交換 RPC が配信者単位の共有ロック（§4.3 の手順 4）を持っている間は、ルールの INSERT・UPDATE が止まるので、この集合は**増えない**。一方で、カード削除の CASCADE によるルールの DELETE はこのロックを取らない（§4.1.1）。そのため、交換の途中で集合が**縮む**ことはある。縮んでも循環は生まれない。§3.5.3 の証明は各時点の状態について成り立ち、除外から外れたカードはその時点で何からも作られないカードだからである。共有ロックの役割は、「交換の途中で新しい受け取りカードが加わり、入力に選んだカードが実は受け取りカードだった」という状態を作らせないことにある。

設定画面では、受け取りカードを入力に使えるのはカード個別ルールだけだと注記する（§6.1）。受け取りカードと同じレアリティのレアリティ別ルールがあっても、そのカードが入力から外れるだけで害は無い。

### 3.6 設定変更と交換の競合（compare-and-set）
視聴者が画面を開いた後で配信者がレートを変えた場合に、知らないレートで交換させない。

- 交換リクエストには、画面に表示していたルールの内容（種類・入力・N・X・M）を `expected` として含める。RPC はロックを取ったあとにルール行を読み直して比べ、一致しなければ何も書かずに `RULE_CHANGED` を返す。既存の `accept_trade_offer` の `p_expected_quantity` と同じ考え方。
- ルールの id は保存しても変わらない（§5.1 は差分更新）。変わっていないルールで交換中の視聴者を巻き込まない。

### 3.7 公開範囲
- 交換所のページ（ルール一覧、受け取りカードとカード個別ルールの入力カードの名前・画像・レアリティ）は、**ログインした誰にでも**見せる（D6、E1）。ルールの設定画面に「交換所に使うカードは誰にでも表示されます」と書く。
- 交換に出せるカードの一覧は、本人の所持カードだけを返す。
- 受け取りカードの残り在庫（D2）は、発行上限のあるカードに限って「残り n 枚」と表示する。0 のときは「在庫切れ」。

## 4. DB 設計

migration: `db/planetscale/migrations/<timestamp>_add_card_exchange_shop.sql`。ヘッダーは `-- migration-transaction: required` と `-- migration-providers: planetscale`。**テーブル・関数・トリガーの追加だけ（加法的）**。既存テーブルへの DDL は無い。旧アプリは新しいオブジェクトを参照しないので、**app-first ヘッダーは付けない**。

### 4.1 ルール（1テーブルに統合する）

**選定: 1テーブル + 種類の列（`rule_type`）+ 排他 CHECK + partial UNIQUE。** 別テーブル案と比べた理由:
- `card_exchange_transactions.rule_id` の FK 先が1つで済む。
- 総数 100 の数え上げと、(I1) の除外集合（受け取りカードの一覧）が1つのクエリで済む。
- 交換 RPC・保存 API・設定 UI の行モデルが1本で済む。
- 欠点は NULL を取る列が2つあることだけで、排他 CHECK で整合を保てる。1テーブルに種別列を持たせる形（single-table inheritance）は、種類ごとの差が入力列だけのときの定石である。

```sql
CREATE TABLE public.card_exchange_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  rule_type text NOT NULL CHECK (rule_type IN ('rarity', 'card')),
  -- rule_type='rarity' のときだけ使う。cards.rarity と照合する文字列。
  -- 長さはカスタムレアリティの上限（MAX_RARITY_KEY_LENGTH = 40）に合わせる
  input_rarity text CHECK (char_length(input_rarity) BETWEEN 1 AND 40),
  -- rule_type='card' のときだけ使う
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
  -- 自己ループ（A → A）は長さ 1 の循環
  CONSTRAINT card_exchange_rules_no_self_loop CHECK (input_card_id IS DISTINCT FROM output_card_id)
);
-- E2: 同じ (入力, 受け取り) の組は1本だけ
CREATE UNIQUE INDEX uq_card_exchange_rules_rarity
  ON public.card_exchange_rules (streamer_id, input_rarity, output_card_id) WHERE rule_type = 'rarity';
CREATE UNIQUE INDEX uq_card_exchange_rules_card
  ON public.card_exchange_rules (streamer_id, input_card_id, output_card_id) WHERE rule_type = 'card';
-- 受け取りカード・入力カードの削除（CASCADE）で引くため
CREATE INDEX idx_card_exchange_rules_output_card ON public.card_exchange_rules (output_card_id);
CREATE INDEX idx_card_exchange_rules_input_card ON public.card_exchange_rules (input_card_id) WHERE input_card_id IS NOT NULL;
-- 一覧・総数・除外集合・循環判定は streamer_id で引く
CREATE INDEX idx_card_exchange_rules_streamer ON public.card_exchange_rules (streamer_id);
```

#### 4.1.1 保存時の不変条件を DB で強制する（トリガー2本）
API でも同じ検証をする（利用者に分かるエラーを返すため）。DB のトリガーは、API の漏れや直接の SQL でも不変条件を破らせないための最後の砦である。

**配信者単位のルールロック**: キーは `hashtext('twica.card_exchange_rules:' || streamer_id)::bigint`。

- 保存（INSERT・UPDATE）は**排他**で取る。交換 RPC は**共有**で取る（§4.3）。
- `streamers` 行の FOR UPDATE は使わない。`grant_pack_completion_reward` / `set_pack_completion_reward` が `streamers` 行を FOR UPDATE するので、それを使うと、ガチャのコンプ付与と交換・保存が互いに待つことになる。
- ルールの **DELETE ではロックを取らない。** 辺を消しても循環は生まれない（§3.5.3）。また、カード削除の CASCADE は「`cards` 行 → ルール行」の順にロックを取る。ここでこのロックを取ると、`cards` 行を握った削除が、交換の共有ロックを待つことになる。交換は `cards` 行を待つので、デッドロックになる。

**(1) `card_exchange_rules_guard`**（BEFORE INSERT OR UPDATE, FOR EACH ROW）
1. 配信者単位のルールロックを排他で取る（`pg_advisory_xact_lock`）。保存 API がトランザクションの先頭で取っていれば再取得になるだけで、害は無い。
2. UPDATE で `streamer_id`・`rule_type`・`input_rarity`・`input_card_id`・`output_card_id` のどれかが変わるなら、`RAISE … ERRCODE 'P0750' 'EXCHANGE_RULE_IMMUTABLE'`（§3.1）。
3. INSERT で、`output_card_id`（と、カード個別なら `input_card_id`）の `cards.streamer_id` が NEW.streamer_id と違うなら、`'P0751' 'EXCHANGE_RULE_FOREIGN_CARD'`。`cards` に複合 UNIQUE を足して複合 FK にする方法もあるが、既存テーブルへの DDL になるので避ける。カードの `streamer_id` は、既存トリガー `prevent_activating_reward_card` が変更を監視する列で、通常の経路では変わらない。

**(2) `card_exchange_rules_assert_graph`**（CONSTRAINT TRIGGER AFTER INSERT, DEFERRABLE INITIALLY DEFERRED, FOR EACH ROW）
コミット時に評価する。保存 API は1つのトランザクションで複数行を INSERT するので、途中の状態ではなく、すべての行を書いた後の状態で判定するため。

0. **NEW の行がもう無ければ、何もせずに返す**（`IF NOT EXISTS (SELECT 1 FROM public.card_exchange_rules WHERE id = NEW.id) THEN RETURN NULL; END IF;`）。遅延トリガーは、同じトランザクションの中でその行を後から DELETE しても、コミット時に INSERT 時点の NEW のまま発火する。この判定が無いと、消えた辺 A → X が閉じていたはずの「X から A への経路」を今の表で見つけて、偽の `P0753` を出す。
1. 配信者のルール総数を数え、100 を超えれば `'P0752' 'EXCHANGE_RULE_LIMIT'`（E3）。
2. NEW がカード個別ルール（A → X）なら、X から G_card の辺をたどって A に届くかを再帰 CTE で調べる。届けば `'P0753' 'EXCHANGE_RULE_CYCLE'`。
   ```sql
   WITH RECURSIVE reach(card_id) AS (
     SELECT NEW.output_card_id
     UNION                                   -- UNION（ALL ではない）なので、既存の循環があっても停止する
     SELECT r.output_card_id
       FROM public.card_exchange_rules r
       JOIN reach ON r.input_card_id = reach.card_id
      WHERE r.streamer_id = NEW.streamer_id AND r.rule_type = 'card'
   )
   SELECT EXISTS (SELECT 1 FROM reach WHERE card_id = NEW.input_card_id);
   ```
   **新しい辺ごとに「その辺を閉じる経路があるか」を調べれば、すべての循環を検出できる**: 保存前の G_card は非循環（帰納法の仮定）なので、保存後に循環があるなら、それは新しい辺を少なくとも1本含む。その辺 A → X を含む循環は、X から A への経路そのものである。UPDATE では入力と受け取りが変わらない（(1) の 2）ので、グラフは INSERT でしか変わらない。

**並行保存でも破れない理由**: 2本の保存がそれぞれ循環の片側（A → B と B → A）を INSERT する場合を考える。ロックが無ければ、どちらのコミット時の判定も、自分の辺しか見えずに通ってしまう。ここでは (1) が INSERT の時点で排他ロックを取り、コミットまで持つ。2本目の INSERT は1本目のコミットを待つ。2本目のコミット時の判定（READ COMMITTED で、文ごとに新しいスナップショットを取る）には1本目の辺が見えるので、循環として拒否される。総数 100 の判定も同じ理由で破れない。

### 4.2 交換履歴
```sql
CREATE TABLE public.card_exchange_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  streamer_id uuid NOT NULL REFERENCES public.streamers(id) ON DELETE CASCADE,
  rule_id uuid REFERENCES public.card_exchange_rules(id) ON DELETE SET NULL,
  output_card_id uuid REFERENCES public.cards(id) ON DELETE SET NULL,
  -- 交換時点のルールと入力・受け取りカード:
  --   {ruleType, inputRarity | inputCard: {id, name, rarity, image_url, image_padding_color},
  --    inputQuantity, outputQuantity, outputCard: {id, name, rarity, image_url, image_padding_color}}
  -- 入力カードは FK にしない。FK にすると、この INSERT が入力カードの cards 行に
  -- KEY SHARE を取り、§4.3 のロック順に新しい待ちが加わる。入力カードは消えうる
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
-- ON DELETE SET NULL の FK 用。索引が無いと、カード・ルールを削除するたびに履歴を全件走査する。
-- その間、削除する側は cards 行を握り続けるので、§4.3 のロック待ちが長くなる
CREATE INDEX idx_card_exchange_transactions_rule
  ON public.card_exchange_transactions (rule_id) WHERE rule_id IS NOT NULL;
CREATE INDEX idx_card_exchange_transactions_output_card
  ON public.card_exchange_transactions (output_card_id) WHERE output_card_id IS NOT NULL;
```
- 権限は既存のテーブルと同じく service_role のみ（`REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT … TO service_role`）。ルールのテーブルも同じ。
- 将来の不正検知（#729）で「誰がいつ何を何枚消して何を得たか」を追えるよう、id の配列も残す。

### 4.3 交換 RPC（レアリティ別・カード個別で共通の1本）
```sql
public.execute_card_exchange(
  p_twitch_user_id text,
  p_rule_id uuid,
  p_expected_rule_type text,
  p_expected_input_rarity text,      -- rule_type='card' のときは NULL
  p_expected_input_card_id uuid,     -- rule_type='rarity' のときは NULL
  p_expected_input_quantity smallint,
  p_expected_output_card_id uuid,
  p_expected_output_quantity smallint,
  p_card_ids uuid[],        -- 出すカード（重複なし）。カード個別では [A] の1要素
  p_quantities smallint[],  -- p_card_ids と同じ長さ。各 ≥ 1
  p_request_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp
```
業務上起こりうる失敗は、どの書き込みよりも前に `{success:false, error:<CODE>}` を返す（`accept_trade_offer` と同じ）。書き込みを始めた後の不整合は `RAISE` でトランザクションごと巻き戻す。

1本にまとめる理由: 2種類の違いは「入力コピーの候補の決め方」（手順 7）だけで、ロック・在庫・削除・付与・履歴は共通。2本に分けるとロック順の検証も2倍になる。

手順（番号の順にロックを取る）:

1. 引数を検証する（NULL、配列の長さ、各枚数 ≥ 1、カード id の重複、`p_expected_rule_type` と expected の入力列の組み合わせ）。違反は `RAISE 'INVALID_ARGUMENTS'`（アプリ層で先に弾くので、通常は届かない）。`users.twitch_user_id` から U を引く。
2. **利用者単位の排他ロック** `pg_advisory_xact_lock(hashtext('twica.card_exchange:' || U)::bigint)`。同じ利用者の交換を直列にする。二重送信の2本目は1本目の確定を待ってから次に進むので、「コピーがもう無い」ではなく確実にリプレイになる。advisory lock の前例は `20261023000000_storage_reservation_and_reconcile.sql`。
   - **冪等リプレイ**: `card_exchange_transactions` に (U, p_request_id) があれば、保存した結果を `idempotentReplay: true` で返す。リプレイには 3 以降のロックは要らない。
3. **ルール行を素読みする**（行ロックは取らない）。無ければ `RULE_NOT_FOUND`。ここで配信者 S、受け取りカード X、カード個別なら入力カード A を得る。S・X・A は id ごとに不変（§3.1、§4.1.1）なので、この素読みの値をロックの対象に使ってよい。
4. **配信者単位のルールロックを共有で取る**（`pg_advisory_xact_lock_shared`、キーは §4.1.1）。
   - 共有ロック同士はぶつからないので、他の視聴者の交換は待たない。待つのはルールの保存（排他）だけ。
   - これで、交換が確定するまでルールの INSERT・UPDATE は起きない。レートと (I1) の除外集合は増えも変わりもしない。カード削除の CASCADE による DELETE だけは起こりうる（§3.5.4）。
5. **`cards` 行をロックする。id の昇順で、1行ずつ**:
   - 受け取りカード X: `FOR UPDATE`（D2 の在庫判定。ガチャ RPC と同じロック）
   - カード個別ルールの入力カード A: `FOR KEY SHARE`（A の削除と直列にする。ガチャの FOR UPDATE とはぶつかるが、通貨カードは多くが無効でガチャに出ない）
   - レアリティ別ルールの入力カードはロックしない（下の「ロック順」で理由を書く）
   - ロックしようとした行が無ければ（削除済み）、`RULE_NOT_FOUND`（X か A が消えていれば、ルールも CASCADE で消えている）。
6. **ルール行を読み直して compare-and-set**（行ロックは取らない）。無ければ `RULE_NOT_FOUND`、`enabled=false` なら `RULE_DISABLED`、`expected` のどれかが違えば `RULE_CHANGED`（§3.6）。ここで読んだ値が交換に使う確定値になる。この後でルール行が変わることは無い。保存（INSERT・UPDATE）は手順 4 の共有ロックで止まっている。CASCADE による削除は、X と A の `cards` 行を 5 でロックしているので起きない。続けて次を確かめる:
   - X が S のカードでない、またはコンプ報酬カード → `OUTPUT_UNAVAILABLE`
   - カード個別で、A に `max_issuance_count` がある（D1。保存後に付けられた）→ `INPUT_UNAVAILABLE`
   - T = Σp_quantities が N の倍数でない → `INVALID_QUANTITY`。K = T / N。T > 200 または K×M > 200 → `LIMIT_EXCEEDED`
   - X に `max_issuance_count` があれば、X の `user_cards` を COUNT して、上限を超えるなら `OUTPUT_SOLD_OUT`（残数を添える）。5 の FOR UPDATE はガチャ RPC と同じロックなので、同じカードのガチャ排出と直列になり、上限を超えて出ることは無い。
7. **出すカードの定義を検証する**:
   - レアリティ別: p_card_ids のどれかが §3.2 の条件 1〜3 を満たさなければ `INVALID_SELECTION`。条件 3 は「S のルール（種類・有効/無効を問わない）の `output_card_id` の集合に含まれない」で判定する（(I1)）。入力カードの `cards` 行はロックしないので、ここでの読みは素読み。
   - カード個別: p_card_ids が `[A]` でなければ `INVALID_SELECTION`。
8. **U のコピーをロックする**: `SELECT id FROM user_cards WHERE user_id = U AND card_id = ANY(p_card_ids) ORDER BY id FOR UPDATE`。得た id を配列に保持する。
9. カードごとに、8 で**ロックした行だけ**を対象にして、拘束されていないコピー（`NOT trade_copy_locked(id)`）を数える。指定がそれより多ければ `NOT_ENOUGH_COPIES`。足りていれば、新しい順に指定枚数を選ぶ（D4: 最後の1枚も選べる）。
   - 8 のロックの後に評価するので、出品・入札の確定はすべて見えている。出品トリガー・入札 RPC はコピーを FOR UPDATE してから拘束を作るので、8 から確定までの間に、ロック中のコピーに新しい拘束が付くことは無い。
   - 8 の後にガチャで増えたコピーは 8 の配列に入っていないので、選ばれない。
10. `DELETE FROM user_cards WHERE id = ANY(selected) AND user_id = U`。消えた行数が T と違えば `RAISE`（9 のロックの下では起こらない防御）。
11. `INSERT INTO user_cards (user_id, card_id) SELECT U, X FROM generate_series(1, K*M) RETURNING id`。
12. `card_exchange_transactions` に INSERT して、成功を返す: `{success:true, transactionId, sets, grantedCount, outputCard, consumedItems, idempotentReplay:false}`。

**ロック順**: 利用者の advisory（排他）→（ルール行の素読み）→ 配信者のルール advisory（共有）→ `cards` 行（id 昇順。X は FOR UPDATE、A は FOR KEY SHARE）→ 利用者の `user_cards`（id 昇順）→（トリガー経由で）`card_owner_stats` の (U, card) 行。**ルール行には行ロックを取らない。**

各経路との関係:
- **ガチャ RPC**: `cards` 行を1行だけ FOR UPDATE → `user_cards` へ INSERT → `card_owner_stats` の (視聴者, そのカード) 行。保持したまま別の `cards` 行を待つことは無い。交換は `cards` 行をすべて取ってから `user_cards` に進むので、両者の待ちは循環しない。
- **受け取りカード X の削除**（`cards` X 行 → CASCADE で X のコピー、`card_owner_stats`、ルール行）: 交換は X の `cards` 行を最初にロックする。削除が先なら、交換は X の行を待ち、削除の確定後に行が無いので `RULE_NOT_FOUND` を返す。交換が先なら、削除は X の行を待つ。**v1 は「ルール行 FOR SHARE → X 行」の順で、削除の「X 行 → ルール行（CASCADE）」と逆向きのため、デッドロックになりえた。v2 ではルール行をロックしないことで解消した。**
- **カード個別ルールの入力 A の削除**（`cards` A 行 → CASCADE で A のコピー、ルール行など）: 交換は A の `cards` 行を FOR KEY SHARE で持つので、削除は交換の確定を待つ。交換が後なら、A の行を待ち、確定後に行が無いので `RULE_NOT_FOUND`。A の行を取らないと、削除が CASCADE で「ルール行と A のコピー」を、交換が「コピー」と（履歴 INSERT の FK 検査で）「ルール行」を、それぞれ異なる順で取りうる。CASCADE の評価順（`user_cards` とルール行のどちらが先か）は**未確認**なので、順序に依存しないように A の行で直列にする。
- **レアリティ別ルールの入力 c の削除**（`cards` c 行 → CASCADE で c のコピー、`card_owner_stats`）: 交換は c の `cards` 行を取らない。c を取ると、交換1回で最大 200 種類の `cards` 行を握ることになる。その間、それらのカード（ガチャで最もよく出るコモンを含む）のガチャ排出がすべて止まる。それは避けたい。その代わり、次のデッドロックが**理論上残る**: 交換が c のコピーを握り、削除が `card_owner_stats` の (U, c) 行を CASCADE で先に握った場合、互いに相手を待つ。CASCADE の評価順は未確認。起きれば PostgreSQL が片方を 40P01 で中断する。交換側はアプリが1回だけ再試行する（同じ requestId なので結果は1回分にしかならない）。削除側は配信者のカード削除の失敗として表示され、再操作で済む。カードの削除はまれな操作なので受け入れる。§8 の並行テストで、どちらの順でもデータが壊れないことを確かめる。
- **ルールの保存**: 配信者のルール advisory（排他）→ ルール行 → FK 検査で `cards` 行に KEY SHARE。交換とは advisory で直列になる。保存中にそのカードが削除されると、「保存: ルール行 → `cards` 行」と「削除: `cards` 行 → ルール行（CASCADE）」が逆向きになり、40P01 がありうる。保存側は配信者の操作なので、エラーを表示して再保存してもらう（アプリは再試行しない）。
- **`accept_trade_offer`・入札 RPC**: 同じ利用者のコピーを交換と別の順で取りうるので、40P01 は理論上残る。アプリ側で1回だけ再試行する（`acceptTradeOffer` と同じ扱い）。
- **コンプ報酬（`grant_pack_completion_reward` / `set_pack_completion_reward`）**: `streamers` 行を FOR UPDATE するが、交換はこの行を取らない。`set_pack_completion_reward` は報酬カードの `cards` 行を FOR UPDATE するので、交換の手順 5 と同じ行で直列になる。交換の確定前に報酬へ指定されたなら、手順 6 で `OUTPUT_UNAVAILABLE` になる。

**入力カードの属性の同時変更**: 7 で入力カード（レアリティ別）の行をロックしないので、交換と同時に配信者が入力カードのレアリティ・上限を変えると、変更の直前に交換したのと同じ結果になる。`accept_trade_offer` が `trade_wantable` をロックしないのと同じ判断。この競合で循環は生まれない。(I1) の除外集合は手順 4 の共有ロックで増えなくなり（縮むことはある。§3.5.4）、§3.5.3 の証明はカードの属性にも、その時点のルール集合にもよらないため。

**受け取りカードのロックを持つ時間**: 5 の `cards` 行のロックは、10 の DELETE と 11 の INSERT が終わるまで続く。その間、行単位トリガー（§2）が最大 200 + 200 回、(user, card) の枚数を数え直す。受け取りカード X が有効なカードなら、同じ時間だけ X のガチャ排出（EventSub 経由を含む）が待たされる。§3.4 の 1回 200 / 200 の上限は、この待ち時間の上限でもある。X が無効なカードならガチャは X を引かないので、待たせない。カード個別ルールの入力 A が有効なカードなら、A のガチャ排出も同じだけ待つ。所要時間は §10 で preview で測る。

**残るリスク（v1 から変わらず受け入れる）: 消えたコピーに出品が残る。** 同じ利用者が、別のタブで同じコピーの出品と交換を同時に行うと、次の順で起こる。
1. 出品 API のアプリ側チェックを通る
2. 交換が確定してコピーを DELETE する
3. 出品の INSERT トリガーは、コピーの行が無いので通す（既存の仕様。§2）
4. 実在しないコピーの open な出品が残る

この出品はボードに出て、出品者の上限（10件）にも数えられる。誰かが応諾しようとした時点で `accept_trade_offer` が `OFFER_INVALID` を返して cancelled にする。出品者はマイトレードから取り消せる。起きるのはアプリ側チェックから INSERT までの短い間だけで、カード定義の削除でも同じことは起こりうる。根本対策は「status='open' の INSERT で、行が無いコピーを拒否する」ようにトリガーを変えることだが、既存の契約と `tests/fixtures/add-card-trading-postgres.sql` の前提を変えるので、別 Issue に切り出す。D4 の変更で最後の1枚も消えるようになったが、このリスクの起こり方は変わらない。

`COMMENT ON FUNCTION` に本書への参照を残し、`REVOKE ALL … FROM PUBLIC, anon, authenticated; GRANT EXECUTE … TO service_role`。トリガー関数も同じ。

### 4.4 `src/lib/db/schema.ts`
2テーブルを追加する。既存テーブル（`cards` など）に列は足さない。`scripts/verify-db-schema.js` で DB と定義を双方向に突き合わせる（partial UNIQUE と CHECK を含む）。

## 5. API

### 5.1 配信者: `PUT /api/streamer/card-exchange-rules`
- body: `{ rules: [{ id?, ruleType: 'rarity'|'card', inputRarity?, inputCardId?, inputQuantity, outputCardId, outputQuantity, enabled }], deleteRuleIds: string[] }`。配信者はセッションから決める（body の streamerId は受けない）。
- **差分で更新する**: id のある行は内容が変わったときだけ UPDATE、id の無い行は INSERT、**`deleteRuleIds` に挙げた行だけ DELETE**。1トランザクションで、**配信者のルール advisory（排他）→ DELETE → UPDATE → INSERT の順**に行う。ルールの id を保つことで、内容が変わっていないルールの交換が `RULE_CHANGED` にならない。
  - 2026-12-17 改訂: 当初は「送られなかった既存の行は DELETE」の全置換だったが、古いタブで保存すると別のタブで追加した（= そのタブが知らない）ルールまで黙って消える問題があった（#2150 指摘4）。削除は利用者の削除操作を送る `deleteRuleIds` だけで行い、body に無い保存済みルールは残す。`deleteRuleIds` にあっても既に無い id（他のタブが先に消した）は無視する。UI は、保存済みの行の不変項目を変えたとき id を外して送るのに加えて、その id を `deleteRuleIds` に入れる（削除して追加）。なお保存後の全体が DB トリガーで検査されるため、他のタブの追加分と合わせて総数・循環に違反する保存は COMMIT 時に拒否される。
- **既存のルール（id のある行）では、ruleType・入力（inputRarity / inputCardId）・outputCardId は変えられない**。保存済みの値と違えば 400（DB のトリガーでも拒否する。§4.1.1）。UI は、保存済みの行のこれらを変えたら id を外して送る（削除して追加）。UPDATE は UNIQUE の対象列に触れないので、DELETE → UPDATE → INSERT の順なら、途中で partial UNIQUE にぶつからない。たとえば2つのルールの受け取りカードを入れ替える保存でも、先に DELETE が走る。
- 検証（API 層。DB と同じ規則を先に確かめ、利用者に分かるエラーを返す）:
  - UUID の正規化、R の正規化（trim + NFC。カスタムレアリティの検証と同じ規則）、R が一覧にあること（§3.1 の例外を含む）
  - N と M が 1〜100、総数 ≤ 100、`(入力, X)` の重複なし
  - X が S のカード、X がコンプ報酬カードでない
  - カード個別: A が S のカード、A ≠ X、A に `max_issuance_count` が無い（D1）
  - **G_card が非循環であること**: 保存後のカード個別ルールの集合で、DFS による循環検出を行う（`src/lib/card-exchange/graph.ts`。純関数）。循環があれば 400 で、循環をなすルールの id の列を返す。UI はそれを使って該当行に印を付ける
  - 他配信者のカードと存在しないカードは区別せず 404
- DB のトリガーが `P0750`〜`P0753` を返した場合（API の検証と DB の間で状態が変わった場合）は、それぞれ 400 / 404 / 400 / 409 に変換する。**`P0752` と `P0753` は遅延トリガーから出るので、文の実行時ではなく COMMIT のときに投げられる。** エラーの対応付けは、トランザクション全体（`db.transaction(...)` の await）を囲んで行い、COMMIT の例外も捕まえる。
- 40P01 は再試行せずに 409 で「もう一度保存してください」と返す。`withDbRetry` は既定で再試行せず、`idempotent: true` を付けても再試行するのは接続断系の SQLSTATE（`57P01`・`08006` など。`src/lib/db/retry.ts` の `RETRYABLE_SQLSTATES`）だけで、40P01 と P07xx は含まない（2026-12-10 にコードで確認）。保存では `withDbRetry` を既定（非冪等）で使う。
- 定型処理: CSRF、`validateContentType`、`rateLimits.streamerSettings`、`canUseStreamerFeatures`、テーブルが無いときは 503（`trade-wanted-restrictions` と同じ縮退）。
- 初期表示に使う読み込みは、`/dashboard/account` のサーバーコンポーネントから直接呼ぶ（`getTradeWantedRestrictionSettings` と同じ形）。

### 5.2 視聴者: `GET /api/card-exchange/[streamerId]`
- 返す内容:
  - `rules[]`: 有効なルールだけ。種類・N・M、入力（レアリティ、またはカード個別の入力カードの id・名前・画像・レアリティ・余白色。E1）、受け取りカード（id、名前、画像、レアリティ、余白色、発行上限があれば残数）。並びは種類 → 入力 → 作成順。
  - `eligibleByRarity[R][]`: 有効なレアリティ別ルールの入力レアリティごとに、本人のカードの一覧（id、名前、画像、所有数、拘束されていない数 = 交換に出せる数）。§3.2 の条件 1〜3 で絞る。同じレアリティの複数ルールで共有する。
  - `eligibleByCard[A]`: 有効なカード個別ルールの入力カードごとに、所有数と拘束されていない数。
  - `outputUsage[X][]`: 受け取りカード X を入力に使える、有効なカード個別ルールの id（2段階交換の案内に使う。§6.2）。
- 有効なルールが無ければ `rules: []`（ページは「この配信者の交換所は準備中です」と出す）。
- 拘束の判定は `src/lib/trade.ts` の `copyLockedExpr`（`trade_copy_locked`）を export して使う。ここで独自の判定を書かない。
- (I1) の除外集合は、RPC と同じく「S のすべてのルール（無効を含む）の受け取りカード」で計算する。無効のルールを返さないのは `rules[]` だけ。
- ログインが必要。`rateLimits` に読み取り用の設定を足す（`tradeRead` と同じ 100/分）。

### 5.3 視聴者: `POST /api/card-exchange/[streamerId]/exchanges`
- body: `{ ruleId, expected: { ruleType, inputRarity?, inputCardId?, inputQuantity, outputCardId, outputQuantity }, items: [{ cardId, quantity }], requestId }`。カード個別では items は `[{ cardId: A, quantity: K×N }]` の1要素。
- アプリ層で形・上限・合計が N の倍数であることを先に確かめてから、RPC を呼ぶ。40P01 は1回だけ再試行する（同じ requestId なので、結果は1回分にしかならない）。`withDbRetry` は 40P01 を再試行しないので、`src/lib/trade-auction.ts` の「40P01 を同じ requestId で1回だけ再試行し、2回目も 40P01 なら busy を返す」実装と同じ形を、呼び出し側で書く。
- RPC のエラーは §7 の表どおりに HTTP へ変換する。表に無いコードは 500（何も書かれていない）。
- 定型処理: CSRF、新設の `rateLimits.cardExchangeWrite`（10/分。`tradeWrite` と同じ値で、名前を分けてトレードと枠を共有しない）。

### 5.4 視聴者: `GET /api/card-exchange/[streamerId]/history?cursor=`
- 本人の、その配信者での交換履歴。新しい順に 20件ずつ。表示はスナップショットから組み立てる。

### 5.5 共通
- `config/maintenance-write-surfaces.json` に `PUT /api/streamer/card-exchange-rules` と `POST /api/card-exchange/[streamerId]/exchanges` を `block` で登録する。
- 応答は `Cache-Control: private, no-store`。

## 6. UI

### 6.1 配信者: `/dashboard/account` のコレクション設定セクション
`TradeSettings` の下に `CardExchangeSettings` を置く。ルールは2つの小見出しに分けて並べる。

- **「レアリティで交換」**: 1行 = 1ルール。`[有効]` `[交換に出すレアリティ ▼] × [N]` → `[受け取るカード（選択）] × [M]` `[削除]`。同じレアリティの行を何本でも置ける（D5）。
- **「カードで交換（通貨カード）」**: 1行 = 1ルール。`[有効]` `[交換に出すカード（選択）] × [N]` → `[受け取るカード（選択）] × [M]` `[削除]`。入力カードの選択肢から、発行上限付きのカードと、受け取りカードと同じカードを外す。
- 「ルールを追加」ボタンは各小見出しの下に置き、総数が 100 に達したら押せなくする（「ルールは合わせて 100 本までです」）。
- 保存済みの行で、入力・受け取りカード・種類を変えた場合は、その行を「新しいルール」として扱う（§5.1）。UI 上では行の先頭に「変更後は新しいルールになります」と小さく出す。
- 行の警告・注記:
  - 一覧に無いレアリティ（§3.1）
  - 受け取りカードが無効のとき:「ガチャには出ません。トレードには使えません」
  - 受け取りカードに発行上限があるとき:「残り n 枚。在庫が無くなると交換できません」
  - 受け取りカードが、いずれかのレアリティ別ルールの入力レアリティに当たるとき:「このカードはレアリティでの交換には出せません。カードで交換のルールでのみ使えます」
  - 受け取りカードが、いずれかのカード個別ルールの入力になっているとき:「このカードは『A ×N → Z』で使えます」（2段階交換の確認用）
  - カード個別ルールの入力カードに、保存後に発行上限が付いたとき:「発行上限のあるカードは交換に出せません。このルールは使えません」
- 保存で循環が見つかったとき（§5.1）: 該当する行に印を付け、「A → B → A のように、交換が一周するルールは保存できません」と出す。
- セクションの先頭の注意書き:「交換所に使うカードは誰にでも表示されます。発行上限のあるカードは交換に出せません。視聴者は手持ちの最後の1枚まで交換に出せます」。
- 保存は1ボタン（§5.1 の差分更新）。保存中は二重送信を防ぎ、失敗したら入力を戻さずエラーを出す。

### 6.2 視聴者: `/collection/[streamerId]/exchange`
- 入口: 配信者別コレクション（`/collection/[streamerId]`）の見出しに「交換所」ボタン。有効なルールがあるときだけ出す。
- ルール一覧: 種類ごとにまとめ、1枚のカードにつき次を出す。
  - レアリティ別:「[レアリティ] × N → [受け取りカードの画像] 名前 × M」と「交換に出せる枚数: n 枚」（同じレアリティの他のルールと共有する数であることが分かるよう、レアリティごとに並べる）
  - カード個別:「[入力カードの画像] 名前 × N → [受け取りカードの画像] 名前 × M」と「所持: n 枚（交換に出せる m 枚）」
- **レアリティ別ルールを選んだとき**: 交換に出せるカードの一覧（画像・名前・所有数・枚数の増減ボタン）を出す。各カードの枚数は 0〜「拘束されていない数」の範囲で自由に選べる（D4）。
  - 補助ボタン「被った分をまとめて選ぶ」: 各カードについて、拘束されていないコピーを1枚ずつ残した枚数を入れる。
  - 補助ボタン「すべて選ぶ」: 各カードについて、拘束されていないコピーをすべて入れる。
  - 補助ボタン「選択をクリア」。
  - 2つのまとめて選ぶボタンは、どちらも合計を N の倍数に切り下げる。切り下げで外す分は、選んだ枚数が少ないカードから外す（同数ならカード id 順）。多く持っているカードほど優先して交換に回り、結果は毎回同じになる。
  - 下部に「選択 T 枚 = K セット → 受け取り: X × K×M」。N の倍数でないときは「あと r 枚で次のセット」と出し、交換ボタンを押せなくする。
- **カード個別ルールを選んだとき**: セット数 K の増減（0〜⌊拘束されていない数 / N⌋）と「最大」ボタン。下部に「A × K×N → X × K×M」。
- **確認ダイアログ**:
  - 出すカードと枚数の一覧、受け取るカードと枚数、「交換は取り消せません」。
  - **「手元から無くなるカード」**: `所有数 − 選択数 = 0` になるカードを、一覧の先頭に警告色で並べる。1件以上あれば「コレクションやパックのコンプ状態から外れます」と添える。
  - `所有数 − 選択数 > 0` でも、残りが拘束中（出品・入札中）のコピーだけのカードは、「出品・入札中の分だけが残ります（成立すると無くなります）」として別に示す。
  - 送信時に requestId を作り、再送では同じ値を使う。
- 結果:「X を n 枚受け取りました」。一覧と残数を読み直す。X を入力に使えるカード個別ルールがあれば（`outputUsage`）、「X を使う交換を見る」リンクを出す（2段階交換の案内）。`RULE_CHANGED` のときは「交換レートが変わりました」と出し、最新のルールを読み直す（自動では交換しない）。
- 「交換履歴」タブ: §5.4。
- 375px 幅で崩れないこと。

### 6.3 公開の手順
`src/lib/constants.ts` に `CARD_EXCHANGE_UI_VISIBLE` を置き、preview で確認が終わるまで false にする。false の間は設定セクションと視聴者の入口ボタンを描画しない（`CARD_TRADE_UI_VISIBLE` と同じ運用）。API は false でも動く。

### 6.4 文言と案内
- 文言は `messages/ja.json` と `messages/en.json` の `cardExchange.*` に置く（`npm run lint:i18n`）。
- `/guide` に交換所の説明を足す。トレードとの違い（相手が要らない・レートは配信者が決める・取り消せない・最後の1枚も出せる）と、通貨カードを使った2段階交換の例を書く。

## 7. エラー

| RPC のコード | HTTP | 利用者への表示 | 備考 |
|---|---|---|---|
| `RULE_NOT_FOUND` / `RULE_DISABLED` | 409 | この交換は現在受け付けていません | 一覧を読み直す。入力・受け取りカードの削除もここに入る |
| `RULE_CHANGED` | 409 | 交換レートが変わりました。内容を確認してください | §3.6 |
| `INVALID_QUANTITY` / `LIMIT_EXCEEDED` | 400 | 枚数を確認してください | アプリ層で先に弾くので、通常は届かない |
| `INVALID_SELECTION` | 409 | 交換に出せないカードが含まれています | 配信者がカードのレアリティや上限を変えた直後、そのカードが受け取りカードに指定された直後などに起きる |
| `INPUT_UNAVAILABLE` | 409 | このカードは現在交換に出せません | カード個別の入力カードに、保存後に発行上限が付いた（D1） |
| `NOT_ENOUGH_COPIES` | 409 | 交換に出せる枚数が足りません | 出品・入札で拘束されたか、別の画面で交換した |
| `OUTPUT_UNAVAILABLE` | 409 | この交換は現在受け付けていません | 受け取りカードがコンプ報酬に指定された |
| `OUTPUT_SOLD_OUT` | 409 | 受け取りカードの在庫が足りません（残り n 枚） | D2 |
| `USER_NOT_FOUND`（RAISE） | 500 | — | セッションがあれば起きない |

保存 API（DB トリガー）のコード:

| SQLSTATE / メッセージ | HTTP | 備考 |
|---|---|---|
| `P0750 EXCHANGE_RULE_IMMUTABLE` | 400 | 入力・受け取り・種類の変更。API で先に弾く |
| `P0751 EXCHANGE_RULE_FOREIGN_CARD` | 404 | 他配信者のカード。API で先に弾く |
| `P0752 EXCHANGE_RULE_LIMIT` | 400 | 総数 100 超過 |
| `P0753 EXCHANGE_RULE_CYCLE` | 409 | API の事前検証の後に、同時の保存で循環ができた場合 |

## 8. テスト（すべて CI で走らせる。ローカルでは走らせない）

- **unit**
  - ルール保存 body の解析（境界値、2種類の形、レアリティの正規化、重複の組、総数 100、UUID、不変項目の変更検出）
  - 循環検出（`graph.ts`）: 自己ループ、2-循環、長い循環、循環の無い分岐・合流（ダイヤモンド形）、循環をなすルール id の列。**ランダムなグラフに対する総当たりの検証**（頂点 ≤ 8 の全辺集合で、DFS の判定と「推移閉包に (v, v) があるか」を突き合わせる）
  - 「被った分をまとめて選ぶ」「すべて選ぶ」の計算（N の倍数への切り下げ、減らす順、拘束中のコピーの扱い）
  - 確認ダイアログの「手元から無くなるカード」と「拘束中の分だけが残るカード」の判定
  - RPC エラー → HTTP の対応表（既存の `TRADE_ACCEPT_RPC_ERRORS` と同じく集合で固定する。`INPUT_UNAVAILABLE` と P0750〜P0753 を含む）
  - migration の文面（権限、関数の引数、`SECURITY INVOKER` と `search_path`、トリガーの DEFERRABLE INITIALLY DEFERRED）
- **integration（実 PostgreSQL。`tests/integration/card-exchange-pg.test.ts`）**
  - 成功（レアリティ別で複数カード・複数セット、カード個別）。`card_owner_stats` が交換後の枚数と一致する
  - **2段階交換**: コモン → 無効カード A、A ×10 → Z を続けて行う。A が無効でも両方成立する
  - 最後の1枚も出せる（D4）。拘束中のコピーは除外され、最後の1枚が拘束中なら `NOT_ENOUGH_COPIES`
  - (I1): どのルール（無効のルール、カード個別ルールを含む）の受け取りカードも、レアリティ別ルールの入力にできない（`INVALID_SELECTION`）。ただしカード個別ルールの入力にはできる
  - **レアリティ変更で循環が生まれない**: 受け取りカード Z のレアリティを、Z を受け取るルールの入力レアリティに変えても、Z はレアリティ別の入力にならない
  - D1: 上限付きカードはレアリティ別の入力にならない。カード個別の入力カードは保存で拒否される。保存後に上限を付けると `INPUT_UNAVAILABLE`
  - 同じレアリティに複数のルール（D5）。同じ `(入力, X)` の組の2本目は UNIQUE 違反
  - トリガー: 直接の SQL で循環（2-循環・3-循環）を INSERT すると、コミット時に `P0753`。自己ループは CHECK 違反。101 本目は `P0752`。他配信者のカードは `P0751`。入力・受け取りの UPDATE は `P0750`。1トランザクションで「循環を作る INSERT と、それを解消する DELETE」を両方行えばコミットできる。消すのが**新しく入れた辺**の場合（遅延トリガーの手順 0 で何もせずに返る）と、**既存の辺**の場合の両方を確かめる
  - `RULE_CHANGED`、`RULE_DISABLED`、`OUTPUT_SOLD_OUT`、`OUTPUT_UNAVAILABLE`（コンプ報酬カード）、`RULE_NOT_FOUND`（入力カード・受け取りカードの削除）
  - 冪等: 同じ requestId の再送は `idempotentReplay`、二重に消費しない
  - 新しい順に消費する（最初に入手したコピーが残る）
- **並行（`tests/fixtures/card-exchange-concurrency.sh`。既存の `trade-auction-concurrency.sh` と同じ形）**
  - 同じ requestId の同時2本 → 成功1 + リプレイ1
  - **2本の保存が循環の両辺（A → B と B → A）を同時に INSERT → 片方だけがコミットでき、もう片方は `P0753`**
  - 2本の保存が同時に 100 本目と 101 本目を入れる → 片方は `P0752`
  - 交換とルールの保存の同時実行 → 保存は交換の確定を待つ。交換は保存前のルールで成立するか、保存後なら `RULE_CHANGED`
  - 同じコピーへの交換と出品の同時実行 → 出品が先に確定したら、交換はそのコピーを数えない（`NOT_ENOUGH_COPIES` か、他のコピーで成立）。交換が先に確定したら、交換は成立し、INSERT された出品は応諾時に `OFFER_INVALID` で cancelled になる（§4.3 の残るリスク）。どちらの順でも、1枚のコピーが交換と成立トレードの両方に使われることは無い
  - 発行上限 1 の受け取りカードへの、交換とガチャ排出の同時実行 → 上限を超えない
  - **カード削除との同時実行**: 受け取りカード X の削除、カード個別の入力 A の削除、レアリティ別の入力 c の削除を、それぞれ交換と同時に行う。X と A はデッドロックせずに、どちらかの順で確定する。c は 40P01 がありうる（§4.3）が、どの結果でもコピー数・`card_owner_stats`・履歴が矛盾しない
- 新しいテストファイルは `.github/workflows/ci.yml` のパスフィルタに追加する（実 PG のテストは列挙したファイルだけが走る）。
- 委託先への指示にも「テストをローカルで走らせない。書いたテストは CI で確認する」と明記する。

## 9. migration とデプロイの順序（デプロイ窓 #788）
- migration は加法的なので、旧アプリを壊さない。
- 新アプリが migration より先に動いた場合、テーブルが無い（42P01）と API は 503 を返し、UI は「準備中」を出す。`CARD_EXCHANGE_UI_VISIBLE=false` で出す間は、利用者からは見えない。
- 後片付けの migration（contract）は要らない。

## 10. QA（preview）
- migration を含むので、`docs/QA.md` の「Preview 実経路ゲート」の **DB 行（項目 1〜7 すべて）**に当たる。交換所はガチャ・overlay・チャットのコードに触れない。それでも、DB の行は「対象外にできない」と定められているので、preview 昇格時に**実チャネルポイント引き換えを含む確認**が要る。これは `twica-preview-redemption` の手順で行う。
- 交換所そのものの確認（preview、固定 URL）:
  1. 配信者として、ルールを作る（レアリティ別を同じレアリティに2本、無効の通貨カード A を受け取るルール、A ×10 → Z のカード個別ルール、上限付きの受け取りカード）→ 保存 → 再読み込みしても残る
  2. 循環するカード個別ルール（Z → A を追加）を保存しようとして拒否され、該当行に印が付く
  3. 視聴者として、交換所を開き、レアリティ別で「被った分をまとめて選ぶ」→ 交換 → コレクションで枚数が増減している
  4. 続けて A ×10 → Z を交換する（2段階交換）。結果画面の「A を使う交換を見る」から辿れる
  5. 最後の1枚を含む選択で、確認ダイアログに「手元から無くなるカード」が出る
  6. 出品中のコピーが一覧の数から外れている
  7. 配信者がレートを変えた後に、古い画面から交換する → `RULE_CHANGED`
  8. 上限付きの受け取りカードの在庫切れ
  9. 375px 幅
  10. 最大枚数（出す 200 / 受け取る 200）で交換し、交換 API の応答時間を測る。受け取りカードが有効なら、これがガチャ排出の最大の待ち時間になる（§4.3）
- ブラウザの操作は subagent に任せる。本番アカウントの状態を変える操作は、明示の指示が無いかぎりしない（CLAUDE.md）。preview の検証用データは後で消す。

## 11. 実装の分割
1. **DB**: migration（2テーブル + トリガー2本 + RPC）、`schema.ts`、integration・並行テスト、CI のパスフィルタ
2. **共通ロジック**: `src/lib/card-exchange/`（循環検出 `graph.ts`、ルール body の解析、まとめて選ぶ計算、エラー対応表）と unit テスト。2・3 から使うので先に入れる
3. **配信者**: 保存 API、`CardExchangeSettings`（2種類の行、警告、循環エラーの表示）、maintenance の登録、i18n
4. **視聴者**: 読み取り・交換・履歴の API、`/collection/[streamerId]/exchange`（レアリティ別とカード個別の選択 UI、確認ダイアログ、2段階交換の案内）、入口ボタン、ガイド、i18n
5. **公開**: preview 確認後に `CARD_EXCHANGE_UI_VISIBLE=true`

1 は独立レビューの対象（DB・所有権の移動・循環防止のトリガー・ロック順）。3・4 は複数画面にまたがるので、どちらかで1回だけ独立レビューを行う（CLAUDE.md「Review」）。2 は主担当のセルフレビューで足りる。

## 12. 対象外・将来
- ガチャで引いた瞬間の自動変換（§1.2）
- 1回の操作で連鎖をまとめて実行すること（コモン → A → Z を1回で）。2回の交換で同じ結果になり、RPC のロック範囲が広がるので入れない
- 同じ `(入力, 受け取り)` の組で別のレートを並べること（まとめ買い割引。E2）
- 複数種類のカードを組み合わせた入力（例: A ×5 + B ×5 → Z）。辺の数が増えるだけで §3.5 の証明はそのまま使えるが、要望に無い
- ガチャに出ないがトレードには使える「交換専用カード」（無効の通貨カードはトレードに出せない。§2）
- 交換のチャット通知・overlay 表示
- 配信者向けの利用統計（ルールごとの交換回数）。`card_exchange_transactions` から後で出せる
- 「status='open' の出品 INSERT で、行が無いコピーを拒否する」トリガーの変更（§4.3 の残るリスク。別 Issue）
