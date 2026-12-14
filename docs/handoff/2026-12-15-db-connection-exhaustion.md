# DB接続枠枯渇インシデントと対策設計（2026-12-12〜15）

## 事象

2026-12-12 未明（JST 02:03–02:21、03:59–04:10）に本番DB接続エラー65件が発生した。
PlanetScale Postgres ログで原因は確定している。

> `FATAL: remaining connection slots are reserved for roles with the SUPERUSER attribute`

- PlanetScale: `max_connections=25`、`superuser_reserved_connections=3`（PostgreSQL仕様上、
  SUPERUSER接続も含めた全接続数が22に達した時点で非SUPERUSERの新規接続は拒否される）
- 平常時の接続内訳（ライブ接続で実測）: idle 16本 = prod DB 10本 + preview DB 5本
  （いずれも Hyperdrive 設定上限ちょうど）+ `pscale_exporter` 1本
- 枯渇時は idle が21本（+active）まで増え、上限22に到達。PgBouncer の auth file
  リフレッシュ（10秒周期）も失敗し続けた（84回/70回）。既存接続は生きていたため
  ガチャ引き換え自体は成功していた。

## 再発履歴（訂正済み件数）

LogsQL の二重計上（`postgres` コンテナの FATAL 行と `psbouncer` コンテナの
`failed to refresh auth file` 行を同時に拾う）を避け、`"[POSTGRES]" AND
"remaining connection slots"` で再集計した真値:

| UTC日 | Postgres FATAL | うちPgBouncer由来 | 別クライアント由来 |
| --- | ---: | ---: | ---: |
| 2026-12-08 | 50 | 49 | 1 |
| 2026-12-10 | 2 | 2 | 0 |
| 2026-12-11 | 291 | 154 | 137 |
| 2026-12-13 | 6 | 5 | 1 |

- 全て JST 01–05時台に集中。ガチャ負荷・GitHub Actions とは相関しない（実測）。
- 12-13 のエピソードは、analysis ダッシュボード RPC（`get_analysis_*`）が直結で
  一斉実行されたことが Insights で特定できており、ローカル直結が引き金。
  12-08/12-10/12-11 は発生源未確定（Hyperdrive のソフト上限超過によるプール増殖が有力仮説）。

## 根本構造

常駐接続（prod 10 + preview 5 + 内部1〜3）で上限22のうち平常時17〜18本を使用し、
余白は4本程度しかない。Hyperdrive の `origin_connection_limit` はソフト上限で
（Cloudflare公式）、高負荷時に超過接続が作られるため、少しの増加で溢れる。

## 対策（この設計で確定）

### 1. 本番 Hyperdrive の上限を 10→5 に下げる（外部設定・日中に実施）

予算の積み上げ（上限22に対する非Hyperdrive消費の最大値5本から再計算した）:

| 項目 | 本数 |
| --- | --- |
| 非SUPERUSER上限 | 22 |
| 非Hyperdrive消費（exporter 1 + 常時不明最大2 + auth瞬時1 + 単発運用（psql/migration/MCP）1） | 最大5 |
| Hyperdrive予算 | 17 |
| preview（公式最小値のため変更不可） | 5 |
| prod上限 P | **5** |

- P=5 の平常時合計は約12本（最大15本）。悲観ケース（片方のプールが二重化）でも20本に収まり、
  ローカル直結2本を重ねても22本の境界に届く。
- P=6（旧案）は悲観ケースの余白が0〜1本しかなく、再決定の結果5を採用する。
  配信ホットパスの同時実行需要は実測で低く（active最大4本/8日、平均≪1本）、
  5本でも待ち行列が実害になる水準ではない。
- preview は最小値5のまま（下げられない）。
- Workers側 postgres.js `max: 5` は変更しない。Hyperdrive はトランザクション単位で
  プールするため、Worker側maxはオリジン接続の常駐数を決めず、下げても減らない。

適用手順（本番）:

1. 事前確認（V0）: `cf hyperdrive get 1dc2ec4d087e41a6931e8e18944c1fd2` で
   `origin_connection_limit` と `caching.disabled === true`（キャッシュ無効）を確認する。
   全Hyperdrive設定の一覧も確認する（`cf hyperdrive list`）。
2. 実施時間帯: JST日中・配信なし・JST 01–05時を避け、ローカル直結作業中でもない時間。
   定期処理の集中する時刻（毎時05分のstats-aggregator、UTC 04:17のstorage-maintenance、
   毎20分のeventsub自動ドレイン）も避ける。直前の合計接続数が18本以下であることを確認する。
3. 変更: `cf hyperdrive update 1dc2ec4d087e41a6931e8e18944c1fd2 --origin-connection-limit 5`
   （`edit` というサブコマンドは存在しない）。
   実行前に `--dry-run` で送信ボディに `caching-disabled: false` が混入しないことを確認する。
4. 適用確認: `cf hyperdrive get` で `caching.disabled === true` と
   `origin_connection_limit === 5` が維持されていることを確認（キャッシュが誤有効だと
   イベントポーリングの鮮度が壊れる）。
5. 30分間、ライブ接続を1分間隔で観測する（prodが5本以下に収まるまでの時間、全体最大本数）。
   全体が20本以上になったらそれ以上の編集は行わない。
6. ロールバック: `cf hyperdrive update <id> --origin-connection-limit 10`。
   ただし接続枯渇（FATAL発生中）の最中は上限を戻さない（接続が増えて悪化する）。

### 2. ローカル直結クライアントの上限を2に絞る（PRで実施）

直結接続はHyperdriveを経由せず、そのまま上限22を消費する。

- `src/lib/db/client.ts` の Node用シングルトン（next dev）: `max: 5 → 2`
  （Workers用の `max: 5` は据置き）
- `analysis/dev/adminApiPg.ts`: `max: 5 → 2`
- DBロール側: `twica_analysis_prod` / `twica_analysis_preview` の
  `CONNECTION LIMIT 5 → 2`（PlanetScale Consoleでの手作業。`docs/analysis-dashboard-db-permissions.md` 参照）

### 3. 接続数の定期監視（error-reporter Workerのcronに相乗り）

`workers/error-reporter/src/index.ts` の `processDbConnectionWatch` を追加する。

- 5分cronで `pg_stat_activity`（client backend）を `datname` 別に数える。
  新しい接続を持たず既存プールを1文借りるだけなので、枯渇中も既存接続で動く見込み。
- 異常条件: 合計18本以上（`pg_stat_activity` の client backend 母集団基準。メトリクス値とは1〜2本差がありうる）、またはクエリ自体が接続枯渇系エラー
  （`53300`/remaining connection slots、Hyperdriveプール取得失敗、接続クローズ、接続タイムアウト）で失敗した場合。
- 重複抑止は EventSub backlog 監視と同方式（専用ラベル + Issues List API `state=open` +
  API失敗時はfail-closedで起票しない）で、5分毎の重複Issue量産を防ぐ。
- 公開リポジトリへの出力は許可リスト方式に限定する: `datname` は `prod`/`preview`/`other` に
  正規化し、件数と分類済みエラー種別のみ書く。ロール名・pod名・IP・生エラーメッセージは書かない。
- 限界: 5分間隔のため40秒程度の短いスパイクは見逃しうる。ログ側のFATAL集計が補完線になる。

### 4. セキュリティ是正（優先タスク）

- 組織の `mcp_access_level` は `read_write` で、書き込み（`execute_write_query`）・
  課金系（`start_insights_agent_run`）・請求変更系ツールがエージェントに露出している。
  読み取り専用への制限（組織/MCPクライアント側）を優先して実施する（ユーザー操作が必要）。
- 制限できない間は運用ルールで書き込み系・課金系ツールの使用を禁止する。
- `execute_read_query` でトークン列を含むテーブル（`users`、`twitch_bot_accounts` 等）は
  読まない。障害対応で使うのはライブ接続（クエリ本文なし）・メトリクス・ログ・集計値に限る。

## 再発時の初動（観測手順)

1. `list_branch_live_connections` を取得する（`include_query_text` は付けない）。
   `usename` がアプリ用ロール以外、または `client_addr` がHyperdriveプール範囲外なら直結（H2）。
   `datname=prod` が設定上限超えなら prod 設定の超過（H1）。
2. Postgresログで件数を取る:
   `"[POSTGRES]" AND "remaining connection slots" | stats by (_time:5m) count() n, min(_time) first, max(_time) last`
   （`"[POSTGRES]"` を付けないと `failed to refresh auth file` 行を二重計上する）
3. `planetscale_primary_postgres_connection_state` メトリクスを障害窓前後で確認する。
4. `cf o11y` 等でWorker側DBエラー時刻と照合する。
5. やってはいけないこと: `pg_terminate_backend` で接続を切る、枯渇中に
   `execute_read_query` を連打する（自らも枠を奪う）、Hyperdrive上限を上げる。

閾値（変更後の平常時は約12〜15本）:

| レベル | 条件 |
| --- | --- |
| 注意 | prodが上限5超、またはpreviewが5超 |
| 警戒 | 合計18本以上 |
| 危険 | 合計20本以上、またはFATAL/`failed to refresh auth file` が1件でも発生 |

## 検証

- V0（実設定値の読み取り確認）は実施済み（2026-12-15、`cf hyperdrive get/list`）: prod は
  上限10・キャッシュ無効、preview は上限5・キャッシュ無効であることを確認した。
  アカウント内のHyperdrive設定は他にSupabase向きの未使用2件（いずれも上限60）のみで、
  このクラスタへの接続はprod/previewの2設定だけであることを確認した。
- previewでの先行検証は行わない（previewは既に最小5で下げ幅がなく、上げると共有枠を圧迫する）。
  代わりに preview の実経路（上限5のプールでガチャ引き換えが通ること）は
  既存の preview 実経路確認手順で必要時に実施する。
- 本番適用後14日間を観測期間とし、合格条件は「FATAL日次0件」かつ「全体ピーク20本以下」。

## 未確認事項

- 12-08/12-10/12-11 の発生源（H1/H2の確定、どのHyperdrive設定か）
- Hyperdrive設定編集時の反映挙動（即時か、プール二重化の有無と所要時間）
- 枯渇中にライブ接続ツール・監視クエリが動くか
- メトリクス接続数とライブ一覧の差1〜2本の正体
- JST 01–05時に集中する理由
