# 開発ガイド

## リポジトリをクローン

```bash
git clone https://github.com/remkf/kf3-notification-search
cd ./kf3-notification-search
```

## 依存関係をインストール

```bash
bun install
```

`bun install`の`prepare`でローカルR2へダミーデータを投入し、認証済みの場合は本番R2の初期データで置き換える。本番R2を取得できない場合も、ダミーデータを使って開発を続けられる。ログイン後に本番データを再取得する場合は次を実行する。

```bash
bun run seed:production
```

## Cloudflareへログイン

```bash
bunx cf auth login
```

## Cloudflareリソースを準備

### KV namespace

KV namespaceを初回だけ作成し、表示されたIDを `cloudflare.config.ts` の`KF3_NOTIF_CACHE`へ設定する。既存namespaceを使う場合は作成を省略する。

```bash
bunx cf kv namespaces create --title KF3_NOTIF_CACHE
```

### 本番データ用R2

既存の場合は作成を省略する。

```bash
bunx cf r2 buckets create --name kf3-notif-data
```

### バックアップ用R2

対象アカウントとバケット名を確認する。`replace`はルール全体を置き換えるため、以下は新規バケット専用。既存バケットでは`get`で現在のルールを確認し、残すルールも含めて設定する。

```bash
bunx cf r2 buckets create --name kf3-notif-backup
bunx cf r2 buckets lifecycle replace kf3-notif-backup --rules '[{"id":"daily-90d","enabled":true,"conditions":{"prefix":"daily/"},"deleteObjectsTransition":{"condition":{"type":"Age","maxAge":7776000}}}]'
bunx cf r2 buckets locks replace kf3-notif-backup --rules '[{"id":"daily-30d","enabled":true,"prefix":"daily/","condition":{"type":"Age","maxAgeSeconds":2592000}},{"id":"monthly-30d","enabled":true,"prefix":"monthly/","condition":{"type":"Age","maxAgeSeconds":2592000}}]'
bunx cf r2 buckets lifecycle get kf3-notif-backup
bunx cf r2 buckets locks get kf3-notif-backup
```

Lifecycleは`daily/`だけを90日後に削除する。`monthly/`にはexpire ruleを設定せず長期保持する。Bucket Lockは削除だけでなく上書きも防ぎ、適用後のobjectにも作用する。30日lockより短いexpire期間は設定しない。

### archive更新Queue

Queueを初回deploy前に一度だけ作成する。既存Queueを使う場合は作成を省略する。

```bash
bunx cf queues create --queue-name kf3-notif-archive-update
```

producerとconsumerは同じWorkerに設定し、Queue名は`kf3-notif-archive-update`とする。

### legacyデータの初回移行

既存データを初回移行する場合は、リポジトリ外のファイルを指定してdata bucketへアップロードする。既存の`entries_merged_20241107.json`は互換性のため残し、削除しない。

```bash
bunx cf r2 objects put entries_merged_20241107.json --bucket-name kf3-notif-data --file="D:/path/to/entries_merged_20241107.json" --content-type=application/json
```

通常の累積archiveは`KF3_NOTIF_DATA/archive/current.json`である。これがない初回だけ`entries_merged_20241107.json`を読み込み、Queue consumerまたは03:15 JSTのscheduled fallbackの初回更新で`archive/current.json`を作成する。backupは`KF3_NOTIF_BACKUP/daily/YYYY/MM/DD/`と`KF3_NOTIF_BACKUP/monthly/YYYY-MM.json`へ保存する。

refresh制御は`KF3_REFRESH_COORDINATOR` Durable ObjectのSQLite stateへ保存し、`getByName("kf3-news")`のleaseと5分cooldownで公開refreshの同時実行と連続実行を制限する。既存R2の`control/news-refresh.json`は初回bootstrap時だけ読み、以降は制御に使わない。KV finalization前にはleaseの残り時間が20秒未満の場合だけ、`renew` RPCで5分間へ延長する。表示用本文は`kf3-news`、可変時刻は`kf3-news-refresh-state`へ分離し、304で本文を再利用できる場合は本文再保存とpost-write HEADを省略する。refreshはcurrent、daily、monthly、公式ETag stateを変更せず、R2の公式確認時刻stateを`waitUntil()`で更新する。merge差分がある場合またはcurrentが未作成の場合に`kf3-notif-archive-update` Queueへbest-effortで通知する。background処理に失敗してもrefreshは200を返す。

## ローカルで実行

通常の開発画面は次で起動する。

```bash
bun run dev
```

Worker、ローカルR2、scheduled handler、Queue consumerを確認する場合は次を起動する。

```bash
VITE_SITE_ORIGIN=http://127.0.0.1:8787 bun run preview
```

`bun run dev`はCloudflare公式Vite plugin上でHonoXのUI/HMRとWorkerを同時に起動する。`bun run preview`はビルド済みのWorkerとStatic Assetsを起動する。どちらもローカルのKV、R2、Durable Object、Queueを使用する。`cf r2 objects`でローカルデータを操作するときは必ず`--local`を付ける。省略すると本番バケットが対象になる。

本番の`GET /`はStatic AssetsからSSG済みshellを返す。ブラウザはHTML解析中に`GET /api/kf3-news`のpreloadを開始し、hydration後のIslandがその結果を利用する。必要に応じて`POST /api/kf3-news/refresh`を別リクエストで呼ぶ。Workerを起動せず、公式取得やmergeのCPU時間をshellへ持ち込まない。

## scheduled handlerをローカルで確認

`bun run preview`を起動した状態で、03:15 JSTのscheduled fallbackに相当するUTC時刻を指定する。scheduled handlerは`controller.scheduledTime`をarchive更新の時刻として使用する。

```bash
curl "http://localhost:8787/cdn-cgi/handler/scheduled?format=json&cron=15+18+*+*+*&time=1785608100000"
```

固定時刻`1785608100000`は`2026-08-01T18:15:00Z`、JSTでは`2026-08-02 03:15:00`である。

確認項目:

- responseの`outcome`が`ok`
- local R2に`archive/current.json`、`daily/2026/08/02/...json`、`monthly/2026-08.json`が作成される
- 内容変更がない2回目はdailyとcurrentが増えず、monthlyは既存扱いになる
- Queue consumerとscheduled fallbackが同じ`updateNewsArchive`を実行し、Queue consumerはheartbeatを送らない
- Queue consumerのbatch sizeとconcurrencyが1で、失敗時のretry delayが60秒になる
- local testがproduction bucketと本番Queueを変更していない
- 304経路で公式本文とcurrent本文の不要な処理を行わない
- `GET /`がStatic Assetsからお知らせ取得なしのSSG済みshellを返す
- GETのmerged本文KVと可変state KVを並列に読み、本文KV miss時はR2 snapshotを投影して同じJSONをGET専用KVへwrite-throughする
- GETのKV write-through失敗でもHTTP 200と`news_api_cache_write_failed`ログを維持する
- refresh実行中が202、成功が200、cooldownが429、依存障害が503になる
- refreshの公式304かつKV v2/current ETag一致時にR2 current本文を読まずKV JSONを再利用し、本文再保存とpost-write HEADを省略する
- KV finalization前にrefresh leaseの残り時間が20秒未満の場合だけ、Durable Objectの`renew` RPCで5分間へ延長し、延長できない場合はKVへ書き込まず202を返す
- refresh invocation自身は表示用本文KV、可変state KV、Durable Objectのrefresh制御stateを同期更新し、R2公式確認時刻stateと必要なQueue通知を`waitUntil()`へ登録する
- Queue consumer完了後にcurrent、daily、monthly、公式ETag state、公式確認時刻stateが更新され、refresh由来の表示KVが維持される
- Queue送信失敗でもrefreshが200を返し、`news_archive_update_enqueue_failed`を記録する
- refresh本体、scheduled、Queue invocationの処理はリクエスト内で完了し、refreshのQueue送信とR2公式確認時刻state更新だけを`waitUntil()`へ登録している
- Workers LogsとTracingが有効で、refreshの公式fetch、KV、R2のI/O spanをWorkers Observabilityで確認できる

## Queue consumerをローカルで確認

Queue consumerは `cloudflare.config.ts` の`kf3-notif-archive-update`を使用し、batch size 1、concurrency 1で動作する。consumer invocation開始時の`Date.now()`を`updateNewsArchive`へ渡し、`trigger=queue`、`invalidateDisplayCache=false`で実行する。consumerはrefresh由来の表示KVを維持し、heartbeatを送らず、更新失敗時はmessageをackせず60秒後にretryする。

producerのenqueue契約とconsumer handlerの実行契約は、それぞれ独立したテストとして次で確認する。

```bash
bun run test
```

unit testは`Queue.send()`をmockしてrefreshのenqueue契約を確認し、Worker binding testは合成したmessage batchで`handler.queue()`を直接呼び、実R2とKVに対するconsumer契約を確認する。CloudflareまたはMiniflareによる実Queue配送はこのテストの対象外である。

Workerテストは本番と同じQueue名をローカルシミュレーター内で使用する。テストでHealthchecks.ioへ接続したり、本番Queueへ送信したりしない。

## テストとデプロイ

### テスト

```bash
bun run test
bun run test:e2e
bun run test:e2e:preview
bun run lint
bun run format:check
bunx tsc --noEmit
VITE_SITE_ORIGIN=https://<worker-host> bun run build
```

SSGのOG image URLを固定するため、`VITE_SITE_ORIGIN`はbuild時に必須である。ローカルのpreviewでも、使用するoriginを指定してbuildする。

全ゲートとローカルscheduled確認が成功し、導入状態ドキュメントの受け入れ条件を確認した後にdeployする。本番外部状態と受け入れ項目は [お知らせアーカイブ導入状態](./news-archive-rollout.md) を参照する。

### Healthchecks.io

Healthchecks.ioのHobbyist planで`kf3notif-daily-archive` checkを作成し、Cron scheduleを`15 18 * * *`、timezoneをUTC、grace timeを30分に設定する。これは03:15 JSTのscheduled fallbackを監視対象とし、Queue consumerにはheartbeatを設定しない。メンテナーのメール通知を有効にした後、check固有のping URLを対話入力でWorker secretへ保存する。URL自体をshell履歴、log、Gitへ残さない。

```bash
bunx cf workers secrets update HEALTHCHECKS_PING_URL --worker kf3notif --type secret_text
```

### Cloudflare Rate LimitingとWAF

refreshは公開routeのため、アプリケーションのDurable Object leaseと5分cooldownに加え、Cloudflare Rate LimitingとWAFを推奨する。

- Rate Limitingは`POST /api/kf3-news/refresh`に限定し、送信元IPごとの短時間反復POSTを抑制する。
- GET `/`と`GET /api/kf3-news`へrefresh用の厳しい制限を適用しない。
- WAF Managed Rulesを有効化し、refresh routeには必要に応じてPOST以外、大きすぎるbody、明らかな異常自動化を対象にcustom ruleを追加する。
- Rate LimitingとWAFのblock、challenge、429をWorkers Logsと突き合わせ、正規refreshを誤検知しないことを確認する。
- エッジ制御はアプリケーションのJSON検証、公式データ検証、lease、cooldownの代替にしない。

### デプロイ

```bash
VITE_SITE_ORIGIN=https://<worker-host> bun run deploy
```

デプロイ後はWorkerのURLで次を確認する。

```bash
curl -i "https://<worker-host>/"
curl -i "https://<worker-host>/api/kf3-news"
curl -i -X POST "https://<worker-host>/api/kf3-news/refresh"
```

`GET /`がshellだけを返し、GETがKV snapshotまたはR2 snapshotを返し、refreshが実行中202、成功200、cooldown429、依存障害503の契約に従うことを確認する。archive更新経路は次の順で確認する。

1. refreshの構造化ログと契約テストで、refresh invocation自身がcurrent、daily、monthly、公式ETag stateを書き込まず、公式確認時刻stateを更新することを確認する。
2. merge差分がある場合またはcurrentが未作成の場合に`news_archive_update_queued`が記録され、Queue送信失敗でもrefreshが200を返すことを確認する。
3. `news_archive_queue_succeeded`の後にcurrent、daily、monthly、公式ETag state、公式確認時刻stateが更新され、refresh由来の表示KVが維持されることを確認する。

refresh response直後のR2状態だけでrefresh自身の書き込み有無を判定しない。確認前にQueue consumerがarchiveを更新する可能性がある。お知らせの仕様は [お知らせ機能共通仕様](./news-spec.md)、ページ取得は [お知らせページリクエスト仕様](./news-page-request-spec.md)、archive更新は [お知らせアーカイブ更新仕様](./news-archive-update-spec.md) を参照する。

### CloudflareダッシュボードからGit連携で自動デプロイ

CloudflareのWorkers Buildsを使うと、GitHubまたはGitLabのリポジトリへのpushをトリガーに、Workerのbuildとdeployを自動実行できる。

既存Workerを接続する場合:

1. Cloudflare dashboardの **Workers & Pages** で対象Workerを開く。
2. **Settings** の **Builds** から **Connect** を選ぶ。
3. Gitリポジトリとbuild settingsを設定する。
4. 選択したブランチへpushすると、Workers Buildsがbuildとdeployを実行する。

新規Workerの場合は **Workers & Pages** の **Create application** から **Import a repository** を選び、リポジトリを接続して **Save and Deploy** を実行する。

Cloudflare dashboardのWorker名と `cloudflare.config.ts` の`worker.name`を一致させる。`bun run deploy`がビルドも実行するため、ビルドコマンドは空欄にし、デプロイコマンドに`bun run deploy`を指定する。環境変数`VITE_SITE_ORIGIN`には本番サイトのオリジンを設定する。詳細は [Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) を参照する。
