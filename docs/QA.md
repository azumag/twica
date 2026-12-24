# 現行 QA

## 通常ゲート

```bash
npm run check:supabase-shutdown
npm run typecheck
npm run lint
npm run test:unit
npm run test:integration
npm run workers:build
npm run auxiliary-workers:build
npm run check:supabase-shutdown -- --require-open-next --require-aux-workers
```

analysis dashboard は `analysis/` で `npm ci`, `npx tsc --noEmit`, `npm run build` を実行し、
生成 bundle に旧 provider が含まれないことを CI で確認します。

### 同じ内容への CI の省略

`ci.yml` は、同じ git tree で過去7日以内に成功した test・build・PostgreSQL 17・i18n lint を
省略します。省略された job は GitHub 上で skipped と表示されます。

- 昇格PRや main への push で skipped になった job は、`Detect changed paths` のログにある
  `already verified for tree <tree> = true` で、検証済みによる省略かどうかを確認します。
  `false` で skipped なら、変更ファイルの判定による従来の skip です。
- 昇格PR専用の `lint` と、base と比較する migration 順序チェックは省略しません。
- 全 job をやり直すときは、run の「Re-run all jobs」を使います。再実行では記録を参照しません。
- この省略は CI だけの扱いです。累積変更テストや実経路ゲートの省略根拠にはなりません。

## Preview 実経路ゲート

下記の対応表のいずれかの行に該当する変更は preview へ配備し、対応表で決まる**すべての確認必須項目**を実行します。複数の経路にまたがる変更は項目番号の和集合とし、共有 DB/OAuth/Worker/queue の影響経路を特定できない場合は 1-7 をすべて対象にします。

- DB または OAuth: 1, 2, 3, 4, 5, 6, 7
- Worker または queue の共有基盤（下記の個別経路に分類できない変更。Queue replay 単独の保守変更を除く）: 1, 2, 3, 4, 5, 6, 7
- EventSub または gacha: 1, 2, 3, 4, 5, 6
- overlay: 1, 2, 3, 4, 5
- chat: 1, 2, 3, 4
- Queue replay（内部保守経路のみ）: 通常の実引き換えE2Eは追加しない。Queue replay自体を変更した場合だけ、秘密情報を使わない unit/integration/contract/maintenance test を別枠で実行する。
- WebSocket または polling gap recovery: 1, 5
- analysis dashboard またはその集計: 6
- upload: 1, 2, 7

対応表の行に該当する項目は対象外にできません。対応表にない影響について追加の項目確認を対象外とする場合だけ、その影響と判断理由を昇格PRへ明記し、未記録のまま省略してはなりません。

ここでいうE2Eは、利用者の操作（Twitchでの報酬引き換え）から利用者が観測できる結果（履歴、chat、overlay表示）までを実際に通す確認です。EventSub direct、Queue replay、DB relay、管理APIなどの内部保守経路や、秘密情報・管理者権限を必要とする操作は、通常の利用者向けE2Eの必須条件にしません。内部経路を変更した場合は、実引き換えを代用にせず、秘密情報なしで実行できる適切な unit/integration/contract/maintenance test を別に行います。Worker/DBログはE2E結果を相関する証拠として扱い、MCPで取得できない場合は未確認として記録します。認証回避や秘密情報の取得で補完してはなりません。

chat の再試行挙動を確認する場合、自己回復中の `pending` は warn ではなく info の `[postRedemptionNotify] chat announcement retry scheduled` として記録されるため、この文字列を明示的に検索し、warn だけの確認で見落とさないようにします。

Twitch画面の「ビッツとポイントの残高」はBitsを含む複合表示であり、数値だけをチャネルポイント残高と解釈しません。対象チャネルの配信者本人（アカウント所有者）は、ポイント残高表示やBits残高を理由に実引き換えを中止せず、報酬メニュー表示・交換操作・引き換え結果を一次証拠にします。視聴者アカウントでは実際のチャネルポイント不足を別途確認し、Bits残高を代用根拠にしません。

- 配信者本人のアカウントでも、チャネルがオフラインのままチャネルポイントを引き換えられる。オフラインだけを理由に実引き換えを`実施不可`扱いにせず、正確なTwitchログイン名、preview用報酬、現在のログインセッション、報酬メニュー表示を確認して交換を試す。
- Twitchのオフライン状態、報酬メニューの表示可否、固定overlayの黒画面は別ゲートとして記録する。overlayが黒画面でも、報酬が利用可能ならチャネルポイント交換、Twitchチャット、履歴、Workerログを独立して確認し、各結果を分けて報告する。

この対応表は `docs/E2E_SCENARIO.md` に定義された Preview Twitch 実経路の必須シナリオを置き換えません。変更が同シナリオの対象になる場合は、対応表の項目と併せて該当シナリオも実行します。

### 固定overlayの先行観測順序

overlayを含む実引き換えでは、次の順序を必須とする。設定画面のiframe、`プレビューDEMO`、`OBS DEMO`、Cloudflareが発行する個別preview URLだけの表示は、固定overlayの実引き換え証拠に数えない。

1. 現行設定から固定URL `https://twica-preview.tsubasa-azumagakito.workers.dev` のoverlay URLを確定し、専用のブラウザタブで**交換前に**開く。交換後に開いたタブは過去イベントを再生するとは限らないため、その結果だけで表示失敗／成功を判定しない。
2. 交換前に同じタブで接続状態（`DO_CONNECTED`、`POLLING_ACTIVE` または購読完了）を確認し、そのタブを閉じずに維持する。設定画面のiframeとは別クライアントなので、iframeだけの接続・表示を固定overlayの接続確認に代用しない。
3. 接続済みの同じタブを開いたまま、正確なpreview報酬を実際に交換する。交換時刻、overlay接続時刻、対象カード／報酬を対応付けて記録する。
4. イベント受信後は同じタブを直ちに確認する。画像メタデータ取得と表示アニメーションの待ち時間を含む一つの有効窓（目安: 受信後2--5秒）内に、カード名・レアリティのDOMと画像のロード済み画素（`img.naturalWidth > 0` など）を確認し、スクリーンショットまたはDOM状態を保存する。イベントログ、履歴、チャット、合成demoだけではこのゲートを通過させない。
5. `result=null` の透明な待機状態や、表示時間（既定値）を過ぎてから撮った黒画面は「待機中／撮影遅れ」として分けて記録する。受信を確認したのに有効窓内でカードDOMまたは画素が得られない場合だけ、固定overlay表示ゲートのブロッカーとする。

続いて、変更影響の対応表で決まる下記の利用者向けE2E項目を、累積変更全体に対して実行する。

1. Twitch の実チャネルポイント報酬を複数回引き換える。
2. 各結果が順番どおり overlay に表示される。
3. 各結果の chat メッセージが送信される。
4. EventSub direct の利用者向け経路を確認する。Queue replay は通常E2Eの必須項目ではなく、Queue replay変更時だけ上記の秘密情報なし内部テストを別枠で行う。
5. overlay WebSocket を再接続し、polling gap recovery で欠落・重複がないことを確認する。
6. analysis dashboard の主要集計が PlanetScale の値と一致することを確認する（`npm run check:analysis-dashboard-vs-sql`、`docs/analysis-dashboard-db-permissions.md`「確認手順」参照。対象環境の限定read接続文字列が実行環境に無い場合は、ブラウザ目視ではなくこの未接続自体を証跡として起票する）。このスクリプトはRPCと基礎集計SQLの数値一致のみを検証し、`adminApiPg.ts` → UI への表示ラベル・フィールド結線までは検証しないため、UI側の目視確認も引き続き併用する。
7. 対象ファイルのアップロード、保存先からの取得、権限境界、Workerログを確認する。

### 実引き換えの自動実行（項目 1-3 と Workerログ）

項目 1-3 と固定overlayの先行観測順序は、ローカルの `npm run e2e:preview-redemption` で自動実行できます。実行するのは人の端末だけで、CI からは実行しません（Twitch の報酬交換は API で発生させられず、ログイン済みの Twitch 画面が必要なため）。

```sh
npm run e2e:preview-redemption -- login           # 初回のみ。専用プロファイルの Chrome を通常起動して Twitch と preview に手動ログインし、Cmd+Q で終了する
npm run e2e:preview-redemption -- check           # 交換せずに到達性を確認する（ポイントを消費しない）
npm run e2e:preview-redemption -- run --count 2   # 実引き換え。実チャネルのチャットに通知が流れる
```

- `run` は、交換前に固定overlay（`/overlay/<streamerId>?debug=true`）を開いて `Status: connected` を確認し、同じタブを維持したまま Twitch のポップアウトチャットで対象報酬を交換します。交換ごとに、overlay のカード DOM と画像画素（または明示 fallback）の最初の陽性 sample、`/api/gacha-history` の新しい行、そのカード名を含むチャット行を対応付けます。
- 既定（`--logs on`）では、アプリ・overlay-realtime・chat-delivery の preview Worker を `wrangler tail` で観測し、EventSub の受信（HTTP 200）が交換回数ぶんあること、例外・5xx・再試行ログ（`chat announcement retry scheduled` を含む）が無いことも判定に含めます。tail の event はリクエストヘッダーを捨ててから保存します。`wrangler login` していないと tail が起動せず、交換前に中止します。`--logs off` は Worker ログを確認しないため、結果に `logs: "skipped"` が残り、QA の実経路ゲートの証拠としては不足します。
- `--user` は交換する Twitch アカウントの表示名です（既定 `あずまぐ`）。履歴・overlay・チャット通知の交換者名は表示名で記録されるため、ログイン名ではなく表示名を指定します。交換直前の履歴・表示・チャットを基準に、新しい表示インスタンス、カード名、交換者、交換後の履歴時刻を照合します。同じユーザーの同時交換で対応が曖昧な場合は不合格にします。交換者・カード名を省略／変更したカスタム chat テンプレートは自動相関できないため、標準通知文で実行します。
- 縦長画像や imageOnly レイアウトでは「<交換者> が引いたカード」とカード名の帯が描画されません（`portraitShowUsername` / `portraitShowName` は既定で非表示）。この場合ハーネスは、新しいカード DOM の表示インスタンス、画像画素（または明示 fallback）、`img.alt`／代替表示の `aria-label` に残るカード名で履歴行と対応付け、`result.json` の各交換に `overlayStatus: "matched-name-hidden"` を記録します。テキスト照合の成功は `"matched"`、新しい表示を観測したが履歴行と一意に対応付けられなかった場合は `"shown-unidentified"`（観測した表示を `overlayUnmatched` に残す）、表示自体を検知できなかった場合は `"not-detected"` で、いずれも不合格側に倒します。チャット照合は overlay 照合とは独立に行うため、overlay を検知できなかった交換でも通知の送信有無は `chatMatchCount` に残ります。
- JSON tail の接続成立は受信 event で確認します。交換前に全 Worker から event を受信するまで最大 90 秒待ち（chat-delivery は毎分 cron も観測可能。overlay-realtime は WebSocket が閉じるまで event が出ないため、交換前に限り overlay タブを再読み込みします）、終了・切断・未受信の場合は実交換を開始しません。交換期間にも全 Worker の受信が必要で、起動時の event だけを交換成功の証拠にしません。
- 結果は `~/.twica-preview-e2e/runs/<時刻>-<mode>/` に `result.json`・`worker-logs.json`・スクリーンショットで残ります。
- 既定の対象（チャネル `azumagbanjo`、報酬 `ドッスン君？！`、streamerId）は preview DB の `streamers` に合わせています。変わった場合は `--channel` / `--reward` / `--streamerId` で上書きします。
- 報酬が Twitch 側で無効（`is_enabled=false`）だと報酬メニューに出ず、`check` が失敗します。テスト前に配信者が有効にし、終了後に無効へ戻します。
- 項目 4 の EventSub direct は、このハーネスの交換が Twitch から実際に届く EventSub を通ることで確認します。項目 5-7 は対象外のため、該当する変更では別途実行します。

production 反映後は同じ主要経路を smoke test し、旧 provider の outbound request と
Secret access がゼロであることを観測してから旧 Secret を削除します。

## Preview→main昇格PRのタイトル・本文契約

mainへの昇格PRは、タイトルと本文の先頭を一般ユーザー向けの説明にし、その後ろへ技術的な証跡を記載します。利用者が「何が変わるか」「既存の使い方に影響があるか」を先に理解できることを必須とします。

- タイトルは、実装用語やPR番号の列挙だけでなく、リリースの利用者向け効果を説明する。
- 本文の最初の見出しは完全一致の `## このリリースで変わること` とし、画面・操作・データへの影響を一般ユーザー向けに記載する。変更が内部テスト・運用だけの場合も、その事実とユーザー影響なしを明記する。
- その後に `対象PRと固定SHA`、累積release-unit一覧、レビュー、CI、previewデプロイ、ブラウザー／実経路の確認、main昇格条件を記載する。
- テンプレートは自動適用を前提にせず、Web UIまたは `gh pr create --template .github/PULL_REQUEST_TEMPLATE/release.md` などで明示指定し、見出し本文を必ず記入する。既定テンプレートが表示されても、空欄のまま昇格してはならない。
- baseが`main`、headが`preview`のPRは、`opened`・`reopened`・`edited`・`synchronize`時のマージ前チェックでこの見出しの本文が空または欠落している場合に失敗させる。マージ後の`push`通知側でも、昇格要約欠落をwarningとjob failureのバックストップとして扱う。
- `preview`へマージする機能PRと`main`への直接マージはこの見出しの契約外であり、通知本文は対象セクションがあればその本文、無ければサニタイズしたPRタイトルを使う。warningやjob failureとして扱うのは`preview → main`昇格PRの要約欠落だけとする。
- Discord通知へ渡す本文からHTMLコメント、内部機械マーカー、外部リンク記法を漏らさず、ユーザー向けの説明だけを送る。fork由来PRの本文は採用せず、サニタイズしたタイトルへフォールバックする。`preview`へマージする機能PRは未リリースのpreview配備として、`→ preview`と表示してmainのリリース通知と区別する（preview通知はworkflowが`preview`ブランチに載った時点、main通知はworkflowが`main`ブランチに載った時点で有効。`docs/discord-main-merge-notification.md`参照）。

## Preview昇格時の累積変更テスト

previewからmainへ昇格する際のテスト対象は、起点となった単一PRではなく、同じpreview HEADに含まれる昇格対象**全PRの累積変更**とする。

- ここでいう実行主体は`trigger_actor`と`writer_login`を分離する。`trigger_actor`はワークフローコンテキストの`github.actor`として記録し、`writer_login`は実際に書き込みへ使う認証主体として決める。GITHUB_TOKENを使うGitHub Actionsでは`writer_login=github-actions[bot]`をallow-listと完全一致で照合し、`trigger_actor`との一致は要求しない。手動実行でも同様に起動者とwriterを別々に検証し、writerを取得できない、allow-list外、または実行コンテキストが曖昧な場合はコメントを書き込まず`blocked`とする。書き込み後はコメントの`user.login`を読み戻し、照合した`writer_login`との一致を確認する。
- 以下でいう「累積release-unit一覧」はpreview→main昇格PR本文の一覧を指し、Issue本文の`Release units`一覧とは別物とする。`cancelled`化では昇格PR本文の累積一覧から対象PR/旧HEADを除外する一方、Issue本文の旧`release-unit`行は`cancelled`として保持し、Issue本文の全SHA保持・一行性のreadback不変条件を満たす。
- 「記録が無い」ことによる`blocked`は、リリース記録の初期化・回復条件に該当しない場合にだけ適用する。空markerのbootstrapではrecord行の作成・対象PRコメントのreadbackをキー行のseedより先に完了し、canonical移送では旧canonical leaseを保持したまま新canonical leaseを取得してから新recordを正規化し、最終readbackまで両leaseを保持する。
- 通常のcanonical marker更新でも、対象キー以外の全`preview-gate-release-record`・lease・moved・他キー状態行を保持してread-modify-writeし、recordの欠落や重複を読み戻しで検証する。

- mainとの差分およびpreview→main昇格PRの差分を固定し、含まれる全PR番号・各HEAD SHA・preview merge SHAを記録する。
- 各PRの呼び出し元、共有契約、DB/キュー/Worker/overlay経路を横断して確認し、PR同士の組み合わせによる退行も対象にする。
- いずれかの構成PRが上記「Preview 実経路ゲート」の対応表のいずれかの行に該当する場合、対応表で決まる全項目を累積変更全体に対して再実行し、履歴、チャット、overlay、Workerログを相関させる。対応表の行に該当する項目は除外できず、対応表にない影響について追加確認を対象外とする場合だけ、その影響と理由を昇格PRへ記録する。単一PRだけのテスト成功や合成demo表示は代替にならない。
- 累積変更のいずれかに必須レビュー・必須CI・実経路ゲートの未達があれば、（緊急本番修正の例外を除き）昇格を止め、原因と対象PRをIssueまたは昇格PRへ記録する。
- 構成PRを切り離す場合は、対象PRをrevertする変更をpreviewへ反映して新しいHEADを作り、旧 `release-unit` 行を `superseded` へ in-place 更新し、置換先の `status=open` 行が同じ本文書き込み後に存在することをensureする（未登録なら追加し、既存なら追加せずopen状態を検証する）。置換先のHEAD SHAとrevertの証拠を記録し、残りのPRだけを新しいリリース単位として再レビュー・再テストする。`superseded` は終端状態で未解消単位には数えない。未達ゲートを飛ばして部分昇格してはならない。
- fix-forwardで旧preview HEADを昇格対象から外し、revertではない修正で置換先HEADを作る場合は、旧 `release-unit` 行を `abandoned` へ in-place 更新し、置換先HEAD SHAとredaction済みの理由・証拠を記録する。置換先の `status=open` 行が同じ本文書き込み後に存在することをensureし（未登録なら追加、既存なら追加せずopen状態を検証）、`abandoned` は終端状態で未解消単位には数えない。旧行の終端化、置換先行のensure、読み戻し検証を一つでも完了できない場合は旧行を変更せず `blocked` としてリリースを阻害する。
- リリース単位自体を撤回し置換先HEADを作らない場合は、旧 `release-unit` 行を `cancelled` へ in-place 更新し、redaction済みの撤回理由・証拠と、対象PR番号・旧HEAD SHAがpreview→main昇格PRの差分および累積release-unit一覧から除外されたことをGitHub/昇格PR本文の最新読み戻しで確認した証拠を、同じ本文書き込みで記録する。`cancelled` は終端状態で未解消単位には数えず、旧行の更新・撤回理由・除外確認の記録・読み戻し検証を一つでも完了できない場合は旧行を変更せず `blocked` としてリリースを阻害する。
- 構成PRを再投入する場合は、revertのrevertを含む新しいPRとして、累積変更全体を再レビュー・再テストする。
- Issueを作成する場合は、対象環境を `preview` または `production` のいずれかに固定し、事象名を次の閉じた集合から選ぶ: `ci-failure`、`workers-build-failure`、`deploy-failure`、`health-check-failure`、`real-path-db`、`real-path-oauth`、`real-path-eventsub`、`real-path-gacha`、`real-path-overlay`、`real-path-chat`、`real-path-upload`、`real-path-queue-replay`、`real-path-websocket-gap-recovery`、`real-path-analysis-dashboard`、`unknown-failure`。該当しない場合は `unknown-failure` とする。タイトルは `[preview-gate] <対象環境>: <事象名>` とし、重複判定キーはこのタイトルの対象環境と事象名だけにする。HEAD/merge SHAはキーに含めず、Issue本文の観測メタデータとして追記する。
- 新規Issueの本文は、`<!-- preview-gate-issue-lease: owner=<実行ID>; lease_until=<UTC ISO8601> -->` 行、完全一致する見出し `## Release units`、その直下の `<!-- release-unit-migration: v1 -->`、その直後の単一リスト、最初の `release-unit: preview-head:<SHA>; status=open` 行の順に作成する。本文の作成後に読み戻してlease行・見出し・marker・marker直後のリスト・行がそろっていることを確認できない場合は `blocked` としてリリースを阻害する。
- 起票前に `auto-generated` と `bug` の両ラベルの存在を確認し、無ければ作成する。ラベルの作成・付与に失敗した場合は起票せず、阻害理由を記録する。**Issue作成時には必ず両ラベルを付与する。**重複判定の本命は、`GET /repos/azumag/twica/issues?state=open&per_page=100&page=<n>` を`Link: rel="next"`が無くなるまで全ページ走査して得た項目のうち、`pull_request`フィールドを持たないIssueのタイトル完全一致である。完全一致Issueのラベルが欠けていれば両ラベルを修復してから使用する。REST Issues List APIが失敗した場合は起票せず、阻害状態を記録して次回の同じリリースゲート実行で再試行する。GitHub Searchを使う場合も `repo:azumag/twica is:issue is:open in:title "[preview-gate] <対象環境>: <事象名>"` に限定し、候補取得後にタイトル完全一致を確認する。Searchはラベル欠損Issueを見落とし得るため、REST結果を常に優先する。
- GitHub Searchは補助であり、重複判定の唯一のガードにしない。マーカーの正本は、同じpreview HEADのpreview→main昇格PRが存在する場合はそのPR、存在しない場合は**同じpreview HEADから当該リリース単位として列挙した昇格対象PR**のうち最小のPR番号とし、選択したPR番号をリリース記録へ記載する。マーカーは正本PRの**1つの機械可読コメントを更新**して管理し、コメント内にキーごとの状態行を置き、各キーについて常に最新状態だけを有効とする。ここでいう正本Issueのマーカーは、正本PR上のコメントから正本Issue番号を指す状態行を管理することをいう。状態は次のいずれかである: `<!-- preview-gate-key: <対象環境>: <事象名>; state=pending; owner=<実行ID>; lease_until=<UTC ISO8601> -->`、`<!-- preview-gate-key: <対象環境>: <事象名>; state=created; issue=#<番号> -->`、`<!-- preview-gate-key: <対象環境>: <事象名>; state=retired; issue=#<番号> -->`、`<!-- preview-gate-key: <対象環境>: <事象名>; state=blocked; issue=#<番号またはunknown>; reason=<redacted-summary>; at=<UTC ISO8601> -->`。昇格PRが後から作られた場合は、起点PRの最新マーカー状態を昇格PRへ移送し、起点PR側には移送先PR番号を記録する。両方を同時に正本として扱わない。
- リリース記録の正本は、canonical markerコメント内にキー行とは別に1行だけ置く `<!-- preview-gate-release-record: preview-head:<SHA>; canonical-pr=#<PR番号> -->` 行とする。この行はIssueが未作成で`pending`だけを保持する段階にも必ず先に作成し、書き込み直後に読み戻して現在のpreview HEADとcanonical PR番号が一致することを確認する。探索範囲は、当該リリース単位として列挙した現在のpreview HEADの全構成PR、直前HEADから`superseded`/`abandoned`/`cancelled`になった構成PR、同じまたは直前HEADを指すpreview→main昇格PR、および各 `preview-gate-moved` が指す旧canonical PRとし、その範囲のコメントを全ページ読み戻して旧canonicalを特定する。記録が無い、複数ある、SHAまたはPR番号が衝突する場合は状態を推測せず`blocked`としてリリースを阻害する。
- リリース記録が無い場合の初期化と回復を区別する。探索範囲に状態行を持つcanonicalコンテナが1つだけありrecordだけが欠けている場合は、そのコンテナへ現在のHEAD・canonical PR番号に正規化したrecordをcanonical lease下で作成して読み戻し、`blocked`から該当する`pending`/`created`状態へ戻す。状態行もrecordも無い場合だけ、選択したcanonical PRに空markerを作成してrecordを先にreadbackし、その後に状態をseedする。複数コンテナの同値recordはcomment ID最小の正本へ統合して他をmoved化し、値が異なる場合は推測せず`blocked`のまま維持し、次回実行で同じread-modify-writeと読み戻しを再試行する。記録欠落・衝突による`blocked`は、探索範囲でrecordがちょうど1件になり状態とのHEAD/PR一致を読み戻せた場合だけ解除し、HEAD変更だけでは解除しない。
- preview HEADの変化でcanonical PRを選び直す場合は、pending/created/retired/blockedを含む同じ`<対象環境>: <事象名>`キーの全状態とリリース記録行を、記録に残る旧canonical PRから新canonical PRへ先に移送する。canonical leaseを保持したまま、新canonicalへの書き込みではリリース記録を必ず `preview-head:<新SHA>; canonical-pr=#<新PR番号>` に正規化し、対象コメントだけを読み戻してその値を検証する。その成功後にだけ旧canonicalのリリース記録行を削除して更新する。移送中は旧record 1件を確認済みで新recordを書き込んだ一時的な2件状態を許容し、このlease下では重複衝突と扱わない。旧canonicalには固定marker行を保持したまま単独の `<!-- preview-gate-moved: to=#<PR番号> -->` 行を残し、両PRを読み戻して状態集合・移送先PR番号・リリース記録の最終的な一意性を検証するまで、新canonicalで`pending`作成、Issue起票、状態遷移を行ってはならない。移送lease外で複数recordがある場合、旧canonicalが特定できない、複数の値が衝突する、または移送・読み戻しに失敗する場合は新canonicalを`blocked`としてリリースを阻害し、HEAD変更でblocked状態を消してはならない。
- canonical markerの`reason=<redacted-summary>`は、redaction後に改行（LF/CR）、`;`、`<!--`、`-->`、バッククォート、`<`、`>`を含めず、ASCII英数字・空白・`.`・`_`・`-`だけで120文字以内に正規化する。正規化できない入力は`_`へ置換し、正規化後の1行全体を検証してから書き込む。canonicalコメント内の同一キーは常に1行だけとし、複数行を読み戻した場合は行順や`at`を推測せず`blocked`として解消する。したがって「最新状態」は、readback後に正本コメントに1行だけ残った状態を指す。
- 正本PRのcanonical markerコメントは、リポジトリの既定ブランチ`main`から読み戻した`.github/preview-gate-release-bots.txt`に1行ずつ固定した許可投稿者に含まれ、本文の1行目が単独の固定文字列 `<!-- preview-gate-marker -->` で、2行目以降が許可された `preview-gate-release-record` / `preview-gate-key` / `preview-gate-lease` / `preview-gate-moved` 行だけで構成されるコメントとする。allow-listはpreview HEADや昇格PRの差分から読まず、`main` refまたはファイルの読み戻しに失敗した場合は`blocked`とする。allow-listファイルがmainにまだ存在しない初回導入中は、通常のpreviewゲートを実行せず、状態・Issue操作を行わない`blocked`として報告する。ただし初回導入を完了するため、`.github/preview-gate-release-bots.txt`を追加し、`AGENTS.md`・`CLAUDE.md`・`docs/QA.md`などのリリース規則文書だけを更新するdocs-only PRに限り、marker/Issue操作なしで、通常のレビュー・必須CI・Workers Buildを満たしたうえでmainへ先行昇格してよい。この例外はコード・設定・実経路変更が混在する場合、必須ゲートが未達の場合、またはmain反映後のallow-list存在・内容readbackに失敗した場合は適用せず、mainでreadbackが成功するまで他のPRを昇格してはならない。自由文、引用、箇条書き、コードフェンス、バッククォート、`release-unit` 行を含むコメントはcanonical候補にしない。allow-listファイルはUTF-8の1行1ログインで、空行と`#`始まりの行だけを無視し、前後空白の除去や大文字小文字の正規化は行わず、不正な行があれば`blocked`とする。コメント一覧を全ページ読み戻し、許可投稿者の構造条件を満たす該当コメントが複数ある場合はcomment IDが最小のものだけを正本コンテナとする。状態入力・lease入力・旧形式migration候補も許可投稿者のコメントに限定する。allow-list外コメントは本文を状態・証拠・migration・衝突判定へ収集・解析せず、Issue番号やleaseも取り込まない。全ページ読み戻しはコメントの存在と許可投稿者によるcanonical IDの確定にだけ使う。実行時のGitHub認証ログインがこのファイルに無い場合は、コメントを書き込まず`blocked`として停止する。
- 固定マーカーがまだ無い既存PRを一度だけ移行する場合も、`.github/preview-gate-release-bots.txt`の許可投稿者コメントのうち、本文全体が機械行だけで構成される構造化コンテナ（canonical形状、または旧形式の専用marker/key/lease/release-unit行だけを含むlegacy形状）に限って候補を収集する。各行は専用構文に完全一致し、前後空白・Markdown引用/箇条書き・コードフェンス・バッククォート・自由文を含めてはならない。`<!-- claude-auto-review-preview -->`で始まるコメント、レビュー本文、デプロイ通知、証拠コメントなど、機械行以外の行を1行でも含むコメントはコメント全体を候補外とし、そこから個別のmarker/release-unit行を抜き出してはならない。旧コメントの専用lease行はseedせず、正本コンテナを確定した後に現在の実行IDでcanonical PR leaseを取得する。候補の同一キーの状態、owner、lease期限、Issue番号が同一ならcomment ID最小の正本コンテナへmergeし、値が異なる場合は古い行を推測して採用せず、正本コンテナの対象キーを正式な`state=blocked; issue=#unknown; reason=marker-state-conflict; at=<UTC ISO8601>`または`state=blocked; issue=#unknown; reason=issue-id-conflict; at=<UTC ISO8601>`へ更新して読み戻し、Issue操作を停止する。allow-list外の行はこの衝突判定にも使わず、既存Issueの重複防止は必ずRESTのタイトル完全一致確認で行う。
- 該当するcanonicalコメントが無い場合は、まず固定マーカーだけを含む空のコメントを1つ作成し、作成直後に全ページを再取得してcomment ID最小を正本に確定する。正本の作成・読み戻しに成功するまで状態操作を行ってはならず、失敗時は`blocked`とする。正本確定後に上記のallow-list内の旧形式行を収集してmerge・読み戻しし、衝突があれば正本の対象キーへ`blocked`を書き込む。衝突が無ければキー行だけをseedし、seedと読み戻しに成功するまでIssue操作を行わない。他の同マーカーコメントは状態判定に使わず、正本への統合・読み戻しが完了するまで削除・クローズ扱いにしない。
- `marker-state-conflict`または`issue-id-conflict`を正本へ書き込んだ後は、その正本のblocked行を回復用の唯一の状態とし、非canonicalコメントの行を再度衝突として再判定しない。次回実行はRESTで同一タイトルのIssueとラベルを再確認し、`issue=#unknown`なら正しいIssue番号を正本行へ修復する。open Issueが見つからない場合は全stateの完全一致Issueを確認し、クローズ済みまたは未作成ならcanonical PR leaseを保持したまま`pending`から新規Issueを作成して読み戻し、`created`へ遷移する。active leaseが無いこととこの遷移を読み戻せない場合だけ`blocked`のままリリースを阻害する。
- 正本PRの機械可読markerコメントの更新と、起点PRから正本PRへのmarker移送は、canonical PR単位のowner・期限レコードで協調する。GitHubのコメント更新は原子的なロックとして扱えないため、更新前に最新コメントを取得し、他キーの全状態行を保持したまま対象キーだけをmergeして書き込み、直後に全コメントを読み戻してcanonicalコメントの内容と対象状態を検証する。所有者不一致・期限切れ・読み戻しで他の書き込みを観測した場合は書き込みを続けず、最新コメントを再取得して冪等にmerge・再適用し、3回で成功しなければ`blocked`としてリリースを阻害する。markerの読み戻し確認が成功するまで、対応するIssueの状態変更やクローズを完了扱いにしてはならない。
- leaseの正本は、canonical PR用は正本PRの機械可読markerコメント内の `<!-- preview-gate-lease: scope=canonical-pr:<PR番号>; owner=<実行ID>; lease_until=<UTC ISO8601> -->` 行、Issue用は対象Issue本文の`## Release units`の直前に置く `<!-- preview-gate-issue-lease: owner=<実行ID>; lease_until=<UTC ISO8601> -->` 行とする。Issue用leaseを正本PRコメントに置いてはならず、異なるpreview HEADから同じIssueを更新する実行も必ずこのIssue本文の同じ行を読み戻して協調する。本文の形状は、完全一致見出し1個、見出し直下のmigration marker 1個、marker直後の単一リスト1個、各SHAの`release-unit`行1行を先に検証する。migration markerが無い、またはこの形状検証に失敗した場合だけ、最新本文を取得し、既存本文の全release-unit行を保持しながら欠けているissue lease行・見出し・marker・marker直後の単一リストを重複なくread-modify-writeで修復する。markerが無い場合は修復後に旧形式行のmigrationを実行し、移行と読み戻しが完了した同じ本文書き込みでmarkerを追加する。markerが既にある場合は旧形式migrationを再実行せず、既存のrelease-unit行を保持した形状修復だけを行う。issue lease行の不在だけで形状が正しい場合はbootstrapを起動せず、lease取得のread-modify-writeだけを行う。修復後の読み戻しで見出し・marker・marker直後のリストが各1個であることを確認できない場合は状態操作を行わず`blocked`とする。`owner` はスケジュール実行ごとに一意な実行ID、TTLは取得時から10分で、GitHub API応答の`Date`ヘッダーを基準に2分ごとまたは期限の2分前に同じread-modify-write手順で`lease_until`を更新する。更新に失敗した、またはAPI時刻が期限に達した実行は直ちに書き込み・クローズを中止して`blocked`とし、期限切れを確認した別実行だけが最新本文・コメントを読み戻して再取得する。canonical PR leaseを先に協調し、Issue本文・証拠コメント・クローズを扱う時はIssue本文のissue leaseも協調する。対象のmarker・Issue本文・証拠コメントの読み戻し検証が完了した後に専用行を同じread-modify-writeで削除し、削除の読み戻しに失敗した場合は`blocked`とする。`pending`の10分リースはIssue作成操作だけを保護する別物であり、これらのleaseの代替にならない。
- まずREST Issues List APIで完全一致Issueを確認し、見つかれば既存Issue本文のmigration・読み戻し検証を先に完了してから`created`マーカーを設定し、そのIssueへ証拠をコメントする。Issueが無く`pending`のリースが期限内なら新規起票せず、期限とキーを阻害理由として記録する。期限切れならREST APIで再確認し、なお無ければ新しい10分間の`pending`マーカーを設定してからIssueを作成する。マーカーが無い場合も同じ順序で`pending`を設定してから作成する。`created`マーカーのIssueがクローズ済み・削除済みなら、そのマーカーを`retired`へ更新し、同じキーの新しいリリース単位として`pending`から再起票する。
- 既存Issueの本文に `<!-- release-unit-migration: v1 -->` が無い場合は、本文の単一リストからは前後空白・Markdown引用/箇条書き・コードフェンス・バッククォートを含まない専用構文の行だけを、コメントからは上記の機械行だけで構成された構造化コンテナの行だけを収集して、旧形式の `release-unit: preview-head:<SHA>; status=<open|resolved|superseded|abandoned|cancelled>` をredaction・重複検証する。レビュー本文、証拠コメント、`<!-- claude-auto-review-preview -->`で始まるコメント、自由文を含むコメントから個別の行を抜き出してはならない。収集した行を `Release units` 本文の単一リストへ移行し、同じ本文にこの移行完了マーカーを追加する。allow-list外コメントの本文は移行候補・証拠・衝突判定に使わない。本文と許可コメントで同一SHAの状態が衝突する場合は安全側として `open` を採用し、コメント由来の `resolved` は移行時に `open` として再検証対象にする。`superseded` 行は置換先HEAD SHAとrevertの証拠がそろっている場合だけ保持し、`abandoned` 行は置換先HEAD SHAとredaction済みの理由・証拠がそろっている場合だけ保持し、`cancelled` 行はredaction済みの撤回理由・証拠と対象PR/旧HEAD SHAの昇格差分・昇格PR本文の累積release-unit一覧からの除外確認の読み戻し証拠がそろっている場合だけ保持する。必要な証拠が欠ける場合は終端状態を `open` として再検証対象にする。マーカーの書込み、移行、読み戻しのいずれかに失敗した場合は、クローズ・再起票・状態変更を行わず `blocked` としてリリースを阻害し、次回実行で同じ移行を再試行する。移行完了後は許可コメント内の旧行を一覧判定に使わず、コメントは証拠の追記だけにする。
- 完全一致Issueを見つけた場合は、`created` マーカーの設定や証拠コメントの追記より先に、上記の本文・許可コメントのmigration、`## Release units`・migration marker・全release-unit行の読み戻し検証を完了する。読み戻しでは完全一致見出しがちょうど1個、見出し直下のmigration markerがちょうど1個、marker直後のリストがちょうど1個、各SHAの`release-unit`行がちょうど1行であることを確認する。移行完了マーカーの存在だけでは成功とみなさず、本文形状または読み戻し検証に失敗した場合は `created` への遷移やコメント追記を行わず `blocked` として次回実行に回す。
- `superseded` または `abandoned` 化は、置換先の `release-unit: preview-head:<新SHA>; status=open` 行が同じIssue本文の同じ書き込み後に存在することをensureした場合にだけ許可する。未登録なら追加し、既存なら追加せず`status=open`であることを検証する。旧行の終端状態への更新、置換先行のensure、必要な証拠、読み戻し検証を一つでも完了できない場合は旧行を変更せず `blocked` としてリリースを阻害する。
- `superseded`/`abandoned`の置換先行について、上記で「追加」と表記した箇所はすべて「同じ本文書き込み後に存在することをensureする」の意味とし、同一SHAの既存`status=open`行を再追加してはならない。既存行が`open`以外、重複、または読み戻しで一意に確認できない場合は状態を推測せず`blocked`とする。
- `cancelled` 化は置換先行を要求せず、撤回理由・証拠と対象PR/旧HEAD SHAがpreview→main昇格PRの差分および**昇格PR本文の累積release-unit一覧**から除外されたことの読み戻し証拠を同じIssue本文の同じ書き込みで追加する場合にだけ許可する。Issue本文の`Release units`一覧から旧行を削除してはならず、旧行を`cancelled`として保持する。旧行の終端状態への更新、理由または除外確認の追加、読み戻し検証を一つでも完了できない場合は旧行を変更せず `blocked` としてリリースを阻害する。
- 重複Issueを正本へ統合する際は、`superseded`/`abandoned`/`cancelled` 行、置換先HEAD SHA、revertまたはfix-forwardまたは撤回の理由・証拠も全release-unit情報として移送・読み戻し検証の対象に含める。これらを移送できない場合は重複Issueを閉じず `blocked` としてリリースを阻害する。
- 同一Issueの`Release units`本文更新、新しいrelease-unitの追加、状態遷移、証拠コメント、正本PRのmarker更新、クローズは、上記のissue leaseを協調し、常に最新本文を取得して全行を冪等にmerge・書き込み・読み戻し検証する。所有者不一致、期限切れ、他の書き込みの観測、またはleaseの再取得・再適用に失敗した場合は書き込みやクローズを行わず`blocked`としてリリースを阻害する。
- `release-unit` は固定したpreview HEAD SHAを使う `preview-head:<SHA>` とし、preview merge SHA・昇格PR番号はその単位の観測メタデータとして同じIssueへ記録する。Issue本文の `Release units` 単一リストを正本とし、各単位を `release-unit: preview-head:<SHA>; status=<open|resolved|superseded|abandoned|cancelled>` の形式で一度だけ行として置く。必須レビュー・必須CI・preview/実経路確認・必要なゲートの確認結果を単一のリリース担当者が集約し、すべて完了した時だけ、既存の `open` 行を本文内で in-place 更新して `resolved` にする（`resolved` 行を追記してはならない）。対象PRの切り離しで置換先HEADが作られた場合だけ、旧行を `superseded` へ in-place 更新して置換先SHAとrevertの証拠を記録する。revertではないfix-forwardで旧HEADを昇格対象から外す場合は、旧行を `abandoned` へ in-place 更新して置換先HEAD SHAとredaction済みの理由・証拠を記録する。リリース単位自体を撤回する場合は、旧行を `cancelled` へ in-place 更新してredaction済みの撤回理由・証拠と、対象PR/旧HEAD SHAが昇格PR本文の昇格差分・累積release-unit一覧から除外されたことの読み戻し証拠を記録する。`cancelled`行はIssue本文の一覧に残し、昇格PR本文の累積release-unit一覧からだけ除外する。`superseded`/`abandoned` では置換先の `status=open` 行を同じ本文書き込みで追加し、終端状態は未解消単位に数えない。Issueコメントは証拠の追記だけに使い、release-unit一覧の判定には使わない。新しいSHAの同一事象でも重複起票せず、最新本文を再取得して既存の全`preview-head:<SHA>`行を保持したまま、未登録の`preview-head:<新SHA>`を`status=open`として本文の単一リストへ一度だけ追加し、読み戻しで新行と既存行のSHA集合・一行性を検証してから、その単位の証拠をコメントする。本文への追加または読み戻し検証に失敗した場合は`blocked`としてリリースを阻害する。Issueは**現在列挙されている未解消（`open`）のリリース単位がゼロ**になった時だけクローズし、`open`単位が一つでもある間はクローズしてはならない。クローズ済みIssueに同じキーが再発した場合は、`retired`マーカーから新しいリリース単位の`pending`へ進み、新しいIssueを作成する。クローズ時は対応するマーカーを`retired`へ更新する。
- Issue作成直前にREST Issues List APIでタイトル完全一致をもう一度確認し、既存Issueがあれば作成せず追記する。作成に成功したら直ちに`created; issue=#<番号>`マーカーを設定する。作成応答が不明、または作成後のマーカー更新に失敗した場合でも、次回の同じリリースゲート実行はREST Issues List APIの完全一致を先に行い、見つかったIssueへ追記してマーカーを修復する。完全一致Issueが無く、`pending`リースが期限切れになった場合だけ再起票を許可する。REST、ラベル、マーカー、Issue作成のいずれかが失敗した場合は正本PRのマーカーを`blocked`へ更新し、キー・失敗した操作・時刻・(redacted)済みエラー概要を記録する。次回の同じリリースゲート実行がこの`blocked`を再確認して、成功すれば`pending`または`created`へ遷移させて再試行する。マーカー更新自体に失敗した場合は起票せず、その失敗を最終報告の阻害理由として残す。10分間の`pending`リースはIssue作成操作だけを保護し、実経路テスト全体の期限ではない。通常のスケジュール実行は同一リリース単位を直列処理する。Issue本文の`Release units`を更新する前には必ず最新本文を再取得し、その本文に存在する全`preview-head:<SHA>`を保持したまま、対象SHAの状態遷移をマージして書き込む。書き込み直後に本文を再取得し、書き込み前に存在した全`preview-head:<SHA>`の集合が保持され、各SHAが本文の`release-unit`行にちょうど一行ずつ存在し、今回意図した状態遷移（新しい`open`行の追加、`open`→`resolved`、`open`→`abandoned`（置換先`status=open`行を同じ書き込みで追加）、`open`→`superseded`（置換先`status=open`行を同じ書き込みで追加）、または`open`→`cancelled`（対象PR/旧HEAD SHAの昇格差分・累積release-unit一覧からの除外確認の読み戻し証拠を同じ書き込みで保持））が反映されていることを検証する。状態文字列の意図した変更自体は行の欠落・重複・競合とはみなさない。SHAの欠落・重複・競合、または意図した状態遷移の未反映があればクローズや別の状態変更を行わず、最新本文を再取得して統合・再適用し、3回試行しても読み戻し検証に成功しない場合は`blocked`としてリリースを阻害する。クローズ操作の直前にもIssue本文を再取得し、未解消の`open`行がゼロであることを再確認する。競合で重複Issueが生じた場合は`created_at`が最古、同値ならIssue番号が最小のIssueを正本にする。重複Issueを閉じる前に、全`release-unit`の一覧・open/resolved/superseded/abandoned/cancelled状態・redaction済み証拠・Issue番号を正本へ移送し、正本Issueのラベルとマーカーを更新する。移送と更新がすべて成功した後にだけ重複Issueへ統合コメントを付けてクローズし、失敗時は重複Issueを閉じずリリースを阻害する。したがって重複起票の不在を保証するのではなく、直前再確認と競合後の完全な統合で最小化する。Search APIの障害・インデックス遅延・プロセス停止では、次回の同じリリースゲート実行があればIssue起票を回復できる。
- 証拠を記録する前に、種別を問わず資格情報・認証情報・署名鍵・接続文字列・署名付きURL・個人識別値をすべて `(redacted)` に置換する。代表例はアクセストークン、リフレッシュトークン、`client_secret`、Cookie、`session_id`、`EVENTSUB_REPLAY_SECRET`、PlanetScale接続文字列、Cloudflare APIトークン、Twitch EventSub署名シークレット、OAuthの`code`/`state`である。未加工のログやスクリーンショットは添付せず、redaction済みの抜粋だけを証拠として記録する。
- 通常のリリースは、レビュー判定、必須CI、preview検証、必要な実経路確認、main昇格、productionデプロイ、タグとリリース本文の確認を順に満たしてから完了とする。緊急本番修正だけは明示的な例外として、最小テストと静的検証後に復旧を優先できるが、復旧後に独立レビューと未達ゲートの充足を終えるまで成功扱いにしない。

## main昇格後の本番実行バージョン確認

mainマージ後は、タグ・ワークフロー・Workers Buildsの成功に加えて、**本番が実際に新バージョンで動いていること**を確認してから完了とする。2026-11-09のv1.120.0では、デプロイAPIが新バージョンを100%と表示していたのに、実リクエストは約15分間旧バージョンが処理し、チャット通知が13件失敗した（#2022）。デプロイAPIの表示（`wrangler deployments list` / `cf workers deployments list`）や「ビルドがsuccess」は、実行バージョンの証拠にならない。

次の3点を、デプロイ後に実測する。いずれかが一致しなければ成功扱いにせず停止する。

1. **期待するバージョン**: `cf builds list --external-script-id <twica Worker tag>` でmain SHAのビルドを見つけ、`cf builds logs get <build-uuid>` の `Current Version ID` を控える。
2. **実際に実行しているバージョン**: 本番の公開URLへGETを数回送った後、Workerログの `$workers.scriptVersion.id` を確認する。マージ後のイベントがすべて期待するバージョンであること。

   ```bash
   now=$(($(date +%s)*1000))
   cf o11y telemetry query --query-id adhoc-prod-ver-check --view events --limit 100 \
     --timeframe-from $((now-300000)) --timeframe-to $((now+60000)) \
     --parameters-filters '[{"key":"$metadata.service","operation":"eq","type":"string","value":"twica"}]' \
     --parameters-order-by-value timestamp --parameters-order-by-order asc
   ```
3. **利用者から見える差**: 今回のリリースで新設したルート（GETで副作用のないもの）が、404ではなくpreviewと同じ応答（200/401/400/307など）になること。新設ルートが無いリリースでは、HTMLのNext.jsビルドIDが新バンドルのものであることを確認する。

反映されていない場合の扱い:

- 数分待っても旧バージョンのままなら、リリースを成功扱いにせず、`production` / `deploy-failure` として記録する。
- 応急処置は、同じバージョンを再度100%にするデプロイ（`cf workers deployments create --script-name twica --strategy percentage --versions '[{"version_id":"<期待するバージョン>","percentage":100}]'`）。本番を変更する操作なので、事前に `--dry-run` で内容を確認し、ユーザーの承認を得てから実行する。旧バージョンへのロールバックは、DB migration適用済みの場合は安全と限らない。
- チャット通知に影響する変更（outbox、decoder、`payload_version`）を含むリリースでは、マージ後に `chat_notification_outbox` の `dead` 行が増えていないことも確認する。
- アプリの先行デプロイが必要なmigration（`app-first` ヘッダー付き）の扱いは、次節「migrationとアプリの適用順序」に従う。

### deploy-failure 再発時の証拠採取

デプロイAPIが新バージョンを示しているのに旧バージョンが実行され続ける事象が再発した場合、原因調査のために次の証拠を採取する。**応急処置の再デプロイは証拠採取の後に行う。** 再デプロイで実行バージョンが切り替わると、旧版が処理した期間のログ流入が止まり、切り替わり前後の対比が取りにくくなるため。

- `cf workers deployments list --script-name twica` の出力（デプロイAPIが示すバージョン配分・deployment ID・時刻。実行バージョンとの乖離を記録する一次証拠）
- telemetry の `$workers.scriptVersion.id` の時系列。旧版が実行していた期間が分かるよう、上記クエリの `--timeframe-from` を事象の開始前まで広げて採取する
- 本番のHTMLに埋め込まれる Next.js ビルドIDと、新旧両バンドルのビルドIDの突き合わせ結果（旧版実行の独立した証拠）
- 期待バージョンの根拠: `cf builds list --external-script-id <twica Worker tag>` の対象ビルドと `cf builds logs get <build-uuid>` の `Current Version ID`
- 補助 Worker（`twica-chat-delivery`、`twica-overlay-realtime` など）でも同じ scriptVersion 確認を行う。v1.120.0 では補助 Worker が同時に旧版だったか未確認のまま残った論点のため、採取対象に含める
- 被害範囲の記録: 事象の発生時刻（UTC）と、`chat_notification_outbox` の `dead` 行の件数・時刻など利用者影響の範囲

採取した証拠は時刻をすべて UTC で記録し、`production` / `deploy-failure` のIssueへredaction済みで添える。原因調査はこの証拠を使って別途行う。

## migrationとアプリの適用順序

`planetscale-migrate.yml` はmain（previewではpreview側DB）へのpushでmigrationを即時適用し、アプリ（Worker）のデプロイはWorkers Buildsが別系統で行う。このため、同じリリースに入れたmigrationは**アプリより先に本番DBへ入る**。DB先行で問題が出る変更は、順序を運用で分ける（#2023、案1）。

**アプリ先行が必要な変更**とは、新しいDB状態を旧アプリが正しく扱えないものをいう。例: 旧アプリのdecoderが未知値をDLQ化する値（`payload_version=2` など）をDB関数が書き始める、旧アプリが読む列のNOT NULL化・型変更・削除、旧アプリが呼ぶ関数の契約変更。列やテーブルの追加のような加法的な変更は、DB先行で構わない。

規則:

1. アプリ先行が必要なmigrationは、依存するアプリ変更とは**別のPR・別のリリース**にする。リリースNでは「新旧どちらのDB状態でも動くアプリ」だけを昇格し、リリースN+1でmigrationを昇格する。
2. そのmigrationの先頭（`migration-transaction` / `migration-providers` の直後）に、依存するアプリ変更を示すヘッダーを書く。ツールは解釈しない通常のSQLコメントで、昇格時の機械的な検出（`grep`）と人の確認に使う。

   ```sql
   -- app-first: <アプリ変更のPR番号>（<旧アプリで何が壊れるか>）
   ```
3. 昇格時は、累積差分に含まれるmigrationを列挙し（`git diff --name-only <merge-base> origin/preview -- db/planetscale/migrations`）、`app-first` ヘッダー付きのものについて次を確認する。
   - 依存するアプリ変更が**すでに本番で実行されている**こと。「main昇格後の本番実行バージョン確認」を通過した先行リリースに含まれることを、PR番号とバージョンで示す。
   - 依存するアプリ変更が**同じ昇格に含まれている**場合は昇格を止め、migrationの構成PRを「構成PRを切り離す場合」の手順で切り離して、次のリリースに回す。
4. 確認の結果（対象migration、依存PR、本番で実行中のバージョン）を、昇格PR本文の「確認済み」に記録する。

previewでも同じpush時適用が走るため、previewで実経路を確認するときは、依存するアプリ変更を先にpreviewへ入れてからmigrationを入れる。

## Transactional chat outbox

ガチャ確定とチャット通知payloadは
`execute_gacha_transaction_with_chat_outbox` が同じDB transactionでcommitします。
Twitch Chat APIにはidempotency keyがないため配送保証は **at-least-once** です。
通常の同時relayは60秒のowner-fenced leaseで抑止しますが、Twitch送信成功後かつ
DBの`sent`記録前に実行環境が停止した場合だけ、lease失効後に同じ通知が重複し得ます。
欠落を避けるため、この境界では再送を優先します。

- チャット無効時はoutbox行を作らず、DB容量とrelay負荷を増やしません。
- 429、5xx、通信障害は1分、5分、15分、60分のbackoffで最大5回試行します。
- scope/credential欠落、429以外の4xx、不正payloadは`dead`へ移し、後続を塞ぎません。
- N連は最終drawのtransactionで全`gacha_history`を順序付き再構成し、全件揃った
  完成済み`pending`だけを作ります。途中失敗で配送不能な`building`行を残しません。
- N連途中のDB一時障害は、ライブWebhookへ2xxを返す前に生通知を7日TTLのKV durable
  inboxへ保存します。Cron replayが確定済みprefixを飛ばして残りを完遂し、最終drawが
  outboxを組み立てます。KV保存にも失敗した通常時だけ503を返してTwitch再送を要求します。
- `{num}`、`{unique}`、`{all}`、`{newCards}`、`{packUnique}`、`{packAll}`はガチャcommit
  時点の値をoutboxへ保存し、relay時に現在の所有数/catalogを再読込しません。backoff中に
  別ガチャや設定変更が起きても、初回に送る予定だった本文を維持します。
  `{packUnique}`/`{packAll}`は、単発・N連どちらかのテンプレートがそのトークンを含む場合だけ
  outbox INSERT triggerが`chatSnapshot.packCounts`へ保存し、値が無い行では空文字になります。
  トークンを使い始めた後に旧アプリへロールバックすると、旧アプリは置換しないため
  `{packUnique}`/`{packAll}`が文字のままチャットに出ます。
- `sent`は7日、`dead`は調査用に30日保持した後、Cron relayが削除します。
- DB outbox relayはmaintenance EventSubのKV一覧取得より先に実行します。KV障害中も
  チャットbacklogは1回につき最大`limit`件ずつ進みます。

保証境界は新RPCを使うアプリrevisionのdeploy時刻です。schema-first期間に旧RPCで
すでに全drawが完了した履歴は、当時チャット送信済みか判定できないためbackfillせず、
重複通知を避けます。旧revisionで一部だけ完了し、新revisionで最終drawを再開した
バッチは、最終transactionが既存履歴を再構成してoutboxを作ります。

### 障害確認

```sql
SELECT id, batch_id, status, expected_draw_count, assembled_draw_count,
       attempt_count, next_attempt_at, lease_expires_at, last_error,
       created_at, sent_at, dead_at
FROM chat_notification_outbox
WHERE status IN ('pending', 'processing', 'dead')
ORDER BY created_at;
```

`dead`を再送する前に、`last_error`、Twitch scope/token、payload、対応する
`gacha_history.event_id`を確認します。N連が部分完了してoutbox自体が無い場合は、
通知行だけを手作業で作らず、ガチャ部分完了の原因を先に調査します。再送して安全だと
確認した`dead` 1件だけを次のように戻し、管理relayを1回実行します。

```sql
UPDATE chat_notification_outbox
SET status = 'pending',
    attempt_count = 0,
    next_attempt_at = now(),
    lease_id = NULL,
    lease_expires_at = NULL,
    last_error = NULL,
    dead_at = NULL,
    updated_at = now()
WHERE id = '<confirmed-outbox-uuid>'::uuid
  AND status = 'dead';
```

```bash
EVENTSUB_REPLAY_SECRET=... npm run replay:maintenance-eventsub -- \
  --url=https://<target-preview-or-production-host> --limit=20
```

復旧後は対象行が`sent`になり、同じ`batch_id`のチャットが高々1回追加されたことを
確認します。送信成功後のack前停止を意図的に再現した試験では重複が許容結果です。

CIはPostgreSQL 17 serviceへPlanetScale baselineと全追加migrationを順次適用し、
旧/新RPC、single/N連、歯抜け復旧、NULL副作用0、権限、lease fencingを実SQLで検証します。
SQL本文の文字列検査だけをmigration構文のgateにしてはいけません。
