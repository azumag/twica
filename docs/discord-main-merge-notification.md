# Discord マージ通知の運用

`main` または `preview` へマージされた PR は `.github/workflows/notify-discord-on-push.yml` から Discord へ通知されます。昇格 PR 本文のマージ前検証は、`.github/workflows/notify-discord-main-merge.yml` の `validate-promotion-summary` job が担当します。

通知と検証は、public リポジトリで `pull_request_target` がデフォルトブロックされる問題を避けるため、信頼境界ごとに別 workflow へ分離しています。

- 昇格 PR 本文の検証: `notify-discord-main-merge.yml` で通常の `pull_request` トリガーだけを使い、secret は使いません。`push` トリガーは持たせません。
- Discord 通知: `notify-discord-on-push.yml` でマージ後の `push` トリガーだけを使い、信頼された `main` / `preview` ブランチ context でだけ `DISCORD_WEBHOOK_URL` を参照します。`pull_request` トリガーは持たせません。

したがって preview マージ通知は、変更済み workflow が `preview` ブランチに載った時点で有効になります。main マージ通知は、変更済み workflow が `main` に載った時点で有効になります。`pull_request_target` のときとは異なり、preview 側通知の有効化に既定ブランチ `main` への昇格を待つ必要はありません。

検証 workflow のファイル名 `notify-discord-main-merge.yml` は、通知処理も同居していた当時のままです。required status check と既存参照を壊さないためにファイル名と job 名 `validate-promotion-summary` を据え置いています。通知本体は `notify-discord-on-push.yml` なので、検証 workflow へ `push` トリガーや通知 job を再び追加しないでください。required status check の context は job 名であり、job 名を変更する場合は repository rules / branch protection の required check 設定を同時に更新してください。

## 必須 Repository Secret

GitHub Actions の Repository Secret として `DISCORD_WEBHOOK_URL` を設定してください。

1. GitHub リポジトリの **Settings → Secrets and variables → Actions** を開く。
2. **New repository secret** を選ぶ。
3. Name に `DISCORD_WEBHOOK_URL`、Secret に通知先 Discord チャネルの Webhook URL を設定する。

Webhook URL は認証情報として扱い、リポジトリ、Issue、PR、CI ログ、チャットへ値を貼り付けないでください。Workflow は Secret が未設定の場合、通知前の検証ステップで失敗します。

## 通知の流れ

- `main` 向け PR がマージされたときに、production の更新として 🚀 の文言で通知します。
- `preview` 向け PR（機能 PR）がマージされたときも、同じ workflow から 🧪 の文言で通知します。preview は未リリースの配備なので、`→ preview` と表示して main のリリース通知と区別します。
- `push` event には PR 本文やタイトルが含まれないため、通知 job はマージコミットまたは squash commit に紐づく PR を GitHub API `GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls` で解決します。API が返した候補のうち `merge_commit_sha` が push 先頭 commit (`GITHUB_SHA`) と一致し、マージ済みで、かつ PR の base ref が push を受けたブランチ (`github.ref_name`) と一致する PR だけを採用します。PR 内部の commit が後から push された場合や、別ブランチ向け PR に紐付く commit である場合を新しいマージとして誤通知しないためです。この参照には job 単位の `pull-requests: read` だけを使い、write 権限は持たせません。
- GitHub の commit-to-PR association はマージ直後に反映遅れを起こすことがあるため、一致する PR が無い場合は最大 3 回・5 秒間隔で再確認してからスキップします。それでも見つからない場合、`main` への push では `::warning::` を出して通知欠落を可視化します（`preview` では `::notice::`）。
- ブランチ作成・削除はマージではないため、通知解決ステップで API 参照や secret 参照へ進む前にスキップします。直接 push など、マージ済み PR が commit に紐付かない場合は、PR タイトル・本文を用いる通知契約を満たせないため通知をスキップして job を成功させます。commit message から通知本文を推測して誤ったリリース告知はしません。
- `preview → main` の昇格 PR では、PR 本文の最初の `## このリリースで変わること` セクションを通知本文として利用します。
- `preview` へのマージと `main` への直接マージには昇格要約の契約がありません。対象セクションが無ければ、サニタイズした PR タイトルを通知本文に使います（preview の PR 本文は対象セクションがある場合だけ通知に載ります）。
- fork からの PR では PR 本文を通知本文として採用せず、サニタイズした PR タイトルへフォールバックします。fork が削除されて API 上 `head.repo` を解決できない場合も、同一リポジトリと確認できない入力として本文を破棄します。
- 昇格要約の欠落を warning と job failure として扱うのは、base が `main` かつ head が同一リポジトリの `preview` である昇格 PR だけです。base ref は信頼できる push ref (`github.ref_name`) から取得するため、PR head からは左右できません。
- 通知の宛先環境は base ref で決まります。production（🚀 / `→ main`）の文言は base が `main` と一致したときだけ使い、それ以外は preview の文言へ倒します。これにより、`BASE_REF` の欠落や将来の分岐追加があっても、未リリースの配備を「リリース済み」として告知しません。
- fork 判定は、信頼された push context の `GITHUB_REPOSITORY` と PR head 由来の `HEAD_REPOSITORY` を比較して行います。`HEAD_REPOSITORY` は非信頼入力として扱い、信頼側の基準値には使用しません。
- Secret を読むのはマージ後の `push` workflow だけです。`pull_request` validation workflow では secret を参照せず、PR head の checkout や実行をどちらの workflow にも追加しないでください。

## 運用確認

Secret の値そのものは表示せず、Repository Secret に `DISCORD_WEBHOOK_URL` が存在することだけを確認します。

- `main` マージ後に Actions の通知 job が成功し、Discord に production の通知が 1 件だけ届くことを確認する。
- 変更済み workflow が載った `preview` へのマージ後に、通知 job が成功し、Discord に preview の通知が 1 件だけ届くことを確認する。
- 直接 push を運用上許可している場合は、PR に紐付かない push で通知 job がエラーなくスキップされることを確認する。

Refs #1027 #1091
