[English](./README.md) | 日本語

# 第4層　Bombadil による UI プロパティテスト

`verification/bombadil/` は `@antithesishq/bombadil`（`>= 0.8.0`）と実際のヘッドレス Chromium を使い、`apps/web/` の製品コードを変更せずに `@anyprojects/web` を検証します。

## 構成

1. 単一オリジンのローカルスタブサーバー（`harness-server.mjs`）
   - ポートの競合を避けるため `127.0.0.1:0` にバインドし、OS が一時ポートを割り当てます。
   - Vite の一時本番ビルドを配信します。SPA は `index.html` にフォールバックし、存在しない `/assets/*` には必ず `404`、存在しない `/favicon.ico` には `204`、`/__harness/health` には稼働カウンターを含む JSON を `200` で返します。
   - `ws` で同一オリジンの `/ws` をアップグレードし、`@anyprojects/contracts` の `ClientFrame` / `ServerFrame` に従います。`subscribe` → `snapshot`、`StartChat`、`MoveChat`、`CreateProject`、`CreateThread`、`SendPrompt` → `message.started` → UTF-16 分割 `stream`（Markdown と XSS 検査用の `[click](javascript:alert(1))` を含む）→ `permission.upserted` → `message.completed`、`ResolvePermission`、`CancelTurn`、`SwitchEngine`、`requestBody` に対応します。
   - 会議日程の2候補には[ローカルの検証ページ](./fixtures/arena)と製品の `ArenaPreviewSession` を使います。要求時に候補ごとに異なるオリジンの一時ループバックリスナーを開き、Compare またはソケットを閉じると解放します。Worker のコマンドは実行しません。
   - HTTP と WebSocket のハンドラーを `try / catch` で囲み、不正なリクエストでサーバーが停止するのを防ぎます。
   - 終了時に稼働カウンター（`ws_subscribes`、`prompts_sent`、`stream_chunks_sent`、`permissions_resolved`、`turns_completed`、`turns_cancelled`、`engine_switches`、`threads_created` など）を記録します。

2. 一時ビルドの実行（`run-bombadil.mjs`）
   - `os.tmpdir()` 配下に一時ディレクトリ `anyprojects-bombadil-dist-*` を作成します。
   - `127.0.0.1:0` で `harness-server.mjs` を起動し、`origin` と `wsOrigin` を取得します。
   - `VITE_WS_URL=<wsOrigin>` を指定して `apps/web` を一時ディレクトリにビルドします。`apps/web/dist` と製品コードは変更しません。
   - Doctor で `/__harness/health`、`/`、存在しない `/assets/*` を検査します。デスクトップのレンダラーがバンドル内の `file:` URL からスクリプトとスタイルを解決できることも確認します。
   - `bombadil browser test --exit-on-violation` を専用プロセスグループ（`detached: process.platform !== "win32"`）で起動し、`linux` の `CI` では `--no-sandbox` を自動追加します。
   - 通常終了と `SIGINT`、`SIGTERM`、`SIGHUP` で冪等な `cleanupPromise` を共有します。`-pid` に `SIGTERM` を送り、1.5秒後に `SIGKILL` を送ります。`ESRCH` は終了済みと扱い、サーバーを閉じてカウンターを記録し、一時ディレクトリを削除します。

3. ESM のみで記述した時相仕様（`web.spec.ts`）
   - 専用の `verification/bombadil/tsconfig.json`（`lib: ["ES2023", "DOM", "DOM.Iterable"]`、`types: []`）で型検査します。`boa_engine` では Node.js API を使えません。
   - 初回マウントや再読み込み中の `Error: no actions available` を防ぐため、`weighted([...])` の末尾に `[1, "Wait"]` を置きます。
   - 初回のチャット追加を送信した後は、移動先のプロジェクト、チャット、ユーザーとアシスタントのメッセージの各 ID が画面上で一致するまで `Wait` だけを実行します。一度一致を確認すると、別のスレッドへ移っても待機に戻りません。

## 実行中の日英切替（第1・第2段階）

接続中は重み付き探索で `languageActions`（重み28）が選ばれることがあります。設定が閉じていれば設定を開き、開いていれば `switchLocale` が文書の言語を読み、`select[data-ui-locale]` で反対の言語（`ja` または `en`）を選んでバブリングする `change` イベントを送ります。同じセッションでシェル、右ペイン、Compare の探索を続け、どちらの言語でも時相プロパティを検査します。短時間のランダム探索では切替前に終了することがあります。

## 画面幅と言語の検証

英語の 1280×800 では `web.spec.ts` を既定で30秒実行する。続いて `shell-responsive.spec.ts` を日本語の 1280×800 と日英の 800×800・390×844 で各6秒実行する。ハーネスは起動前に `?lang=en` または `?lang=ja` を `localStorage` の `anyprojects.ui.locale` に設定する。パネル操作中に `aria-expanded`、背景、`main[inert]` の整合性を検査する。

各条件で保留中の予約を会話内から手動解禁し、別の予約を索引から取り消す。続いて `group-supervisor.spec.ts` を同じ日英 3 画面幅で各 6 秒実行する。スタブの supervisor として Studio を開き、会話・配送カード・操作の非表示と、詳細・予約操作・受理照会の送信が 0 件であることを確認する。

`--time-limit` は最初の実行に適用する。幅または高さを指定すると英語の画面幅検証のみ、`--headed` または `--reproduce` の単独指定では全機能検証のみを実行する。

Tailwind v4 の標準色は `@theme { --color-*: initial; }` で無効化した。色はトークンまたはその `color-mix()` から選ぶ。スタイル台帳の `counts` は空で、全ファイルの許容違反数はゼロ。

Shell は幅 640px 未満で狭幅レイアウト、1060px 未満で左右のパネルをドロワーにする。粗いポインターの操作領域は画面幅にかかわらず 44px 以上とする。メイン領域と Inspector はそれぞれ `workspace` コンテナを持ち、子要素は 400・600・800px を境界に切り替わる。

## 実行コマンド

```bash
# リポジトリ切断の拒否条件と /btw の対象を WebSocket 経由で確認する
node --test verification/bombadil/harness-server.test.mjs

# すべての仕様を高速に型検査する（通常の CI で実行）
pnpm verify:ui:typecheck

# ヘッドレス Chromium で初回の探索を20秒にする
pnpm verify:ui -- --time-limit 20s

# コンパクト表示とパネル移動を試す
pnpm verify:ui -- --width 390 --height 844 --time-limit 45s

# デバッグと bombadil browser inspect 用にトレースを出力する
pnpm verify:ui -- --time-limit 30s --output-path /tmp/anyprojects-bombadil-trace.bin

# ブラウザーを表示して実行する
pnpm verify:ui -- --headed --time-limit 20s

# 手動確認用のスタブを単独起動する（ビルド済みの apps/web/dist が必要）
node verification/bombadil/harness-server.mjs --dist apps/web/dist --port 43199
# http://127.0.0.1:43199/?port=43199 を開いてスタブの WebSocket に接続する
```

## 公開プロパティ（`web.spec.ts`）

| 分類 | プロパティ | 保証する性質 |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 健全性                  | `noUncaughtExceptions`, `noUnhandledPromiseRejections`, `noConsoleErrors`, `noHttpErrorCodes`, `noUnexpectedHttp5xx` | 実行時例外、未処理の Promise 拒否、コンソールエラー、HTTP エラー応答、リソース取得時の `>= 500` が発生しない |
| 安全性 (`always`)       | `threePaneShellIntegrity`                                                                                            | 非表示でもナビゲーションと詳細を開け、メイン領域が残り、コマンドエラーが出ない |
| 安全性 (`always`) | `exactlyOnePrimaryWhenConnected` | 接続一覧に重複がなく、1件以上接続しているときだけ既定が1件ある |
| 安全性 (`always`) | `workerCountsMatchSidebar` | 展開した各プロジェクトの Worker 数がセッション中の追加分も含めて一覧と一致する |
| 安全性 (`always`) | `changesMatchReviewSelection` | チャットが別スレッドでも差分と PR の対象がレビューの選択と一致する |
| 安全性 (`always`)       | `noJavascriptLinks`                                                                                                  | `[click](javascript:alert(1))` をストリーム配信しても Markdown から `<a href="javascript:...">` が生成されない |
| 安全性 (`always`)       | `noDuplicateMessageIds`                                                                                              | 楽観表示したユーザーメッセージとストリーム中の応答でタイムラインの ID が重複しない |
| 安全性 (`always`)       | `noNaNOrUndefinedText`                                                                                               | 計測バッジ、カウンター、ラベルに意図しない `NaN` や `undefined` が表示されない |
| 安全性 (`always`)       | `permissionButtonsSymmetric`                                                                                         | 保留中の権限カードに承認と拒否の両方がある |
| 安全性 (`always`)       | `safeModeNotUnexpectedlyActive`                                                                                      | 正常なデーモンスタブでクラッシュループのセーフモード通知が出ない |
| 収束性             | `connectionConvergesToConnected`                                                                                     | マウントまたは再読み込みから5秒以内に WebSocket が再接続し、スレッドが選択される |
| 収束性             | `streamingTurnConverges`                                                                                             | ストリーム中のターンが5秒以内に完了または中断する |
| 活性 (`eventually`) | `reachesConnectedWorkspaceShell`                                                                                     | 接続済みでスレッドを選択したワークスペースに到達する |
| 活性 (`eventually`) | `exercisesPromptAndStreaming`                                                                                        | 少なくとも1回送信し、アシスタントの応答をストリームで受け取る |
| 活性 (`eventually`) | `exercisesPermissionResolution`                                                                                      | 保留中の権限を承認または拒否し、最近の決定を確認する |
| 安全性 (`always`) | `chatsAreUniqueAndSeparateFromWorkers` | チャットを二重に表示せず、Worker として扱わない |
| 活性 (`eventually`) | `exercisesUnfiledChat`, `exercisesAddChatToProject` | 初回は未所属で送信し、プロジェクトへの追加時のチャット ID、移動先 ID、ユーザーとアシスタントのメッセージ ID が10秒以内に移動後の画面と一致する |
| 活性 (`eventually`) | `exercisesEngineOrThreadInteraction`                                                                                 | スレッドのエンジンを切り替えるか Worker スレッドを追加する |

`exercisesReviewAcrossThreads` は会話とは別の差分対象を確認します。`exercisesArenaAdoption` は候補ターンが完了した勝者の状態を確認します。非表示の詳細は訪問に数えません。メッセージの検査では装飾に依存せず、完全な `data-message-id`、役割、状態を読み取ります。

## 意図的な変更による検出力の確認

検査が実際に失敗を検出することを次の手順で確かめます。

1. `web.spec.ts` に必ず偽になる `always` 不変条件を一時追加し、`pnpm verify:ui -- --time-limit 10s` が終了コード2で失敗することを確認します。
2. `web.spec.ts` に型エラーを一時的に入れ、`pnpm verify:ui:typecheck` が終了コード2で失敗することを確認します。
3. 両方の変更を戻して `pnpm verify:ui -- --time-limit 20s` を実行し、終了コード0で稼働カウンター（`ws_subscribes`、`prompts_sent`、`permissions_resolved`、`turns_completed`、`engine_switches`）がゼロでないことを確認します。

## Compare の検証範囲

ブラウザーで用意済みの比較を開き、レビューモードと表示幅の切替、候補の仮選択、取消、確定を試せます。フレームのサンドボックスが不透明なオリジンを保ち、リファラーを送らないことを検査し、プレビューの準備完了と確認ダイアログの両方を観測します。採用処理は別途確定操作を行ってから進みます。

手動では「Conference schedule」を開き、片側で講演をブックマークし、一覧をスクロールして幅を変えます。狭い幅では A から B に切り替えて A に戻します。双方向でスクロールが同期し、同期を切ると反対側が動かないことを確認します。[Arena のシナリオ](../feature-map/ja/arena-and-failover.md)も参照してください。
