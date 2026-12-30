[English](./en/03-acp-mcp-protocol-spec.md) | 日本語

# 03. ACP アダプタ・内蔵 MCP・プロンプト合成仕様書

## 1. 実機検証済み4エンジン Capability マトリクス

Phase 0 ハーネス（`pnpm probe:acp`）による実測結果と、各エンジンのプロセス起動・制御規約。すべてのエンジンは `1 Thread = 1 Dedicated Process`（`process-shim` 経由）で隔離起動する。

| 項目 | Claude Code | OpenAI Codex | Google Antigravity | xAI Grok Build |
| :--- | :--- | :--- | :--- | :--- |
| パッケージ / CLI | `@agentclientprotocol/claude-agent-acp` (`v0.117.1`) | `@agentclientprotocol/codex-acp` (`v2.14.0`) | `agy` (`v1.5.27`) | `grok` (`v2.0.5`) |
| 起動コマンド | `claude-agent-acp` | `codex-acp` | `agy acp --stdio --process-per-session` | `grok agent --no-leader stdio` |
| ACP Version | `1` | `1` | `1` | `1` |
| `load` / `resume` | `true` / `true` | `true` / `true` | `true` / `true` | `true` / `true` |
| `fork` | `true` | `true` | `true` | `false` (常に Rehydration) |
| `additionalDirs` | `true` | `true` | `true` | `false` |
| `systemPrompt` Cap | `override` (不使用) | `none` | `append` (補助利用) | `none` |
| MCP Transports | `stdio`, `http`, `sse` | `stdio`, `http` | `stdio`, `http` | `stdio`, `http`, `sse` |
| Mid-Turn Steering | `true` | `true` | `false` | `false` |
| Cancel Semantics | `keep` | `keep` | `keep` | `rewind` (`cancelRewind: true`) |
| Model / Effort 変更 | Runtime | Runtime | Runtime | Spawn 引数 (`-m`, `--reasoning-effort` → 再起動+Rehydration) |
| 重要な固有注意事項 | `--bare` は Keychain/OAuth を読まないため絶対に使わない | `node_modules/.bin/codex-acp` を pin 利用 | `--process-per-session` 必須 | `--no-leader` は `stdio` の前に置く。`initialize` 応答前に `_x.ai/settings/update` を送出 |

### 1.1 トランスポート直上フィルタ（`classifyAcpStdoutLine`）
ACP 子プロセスの `stdout` は `@agentclientprotocol/sdk` に渡す前に、必ず次の行単位フィルタを通す。
1. 非 JSON 行（バナー、デバッグ出力）：破棄し、最新64行の `DiagnosticRingBuffer` にのみ保持。
2. `_` プレフィックス通知（`id` なし、例: `_x.ai/settings/update`）：`initialize` 完了前であっても許容し、`ExtNotification` として捕捉して標準デコーダからは除外する（Durable Event には入れない）。
3. `_` プレフィックスリクエスト（`id` あり）：未対応拡張でエージェントがハングするのを防ぐため、即座に JSON-RPC Error `-32601 (Method not found)` を `stdin` へ返送する。

### 1.2 OAuth トークンリフレッシュ競合とエラー分類
* 同一エンジンの複数 Worker を同時起動する際は、OAuth リフレッシュトークンのローテーション競合を避けるため spawn を 250〜500ms ずつスタッガリングする。
* `EngineErrorKind` は `QuotaExceededError` / `AuthExpiredError` / `ProcessCrashedError` / `TimeoutError` / `LocalFolderUnavailableError` / `UnknownEngineError` の6種に正規化する。ローカルフォルダの障害はエンジン障害に数えず、再試行時のスロットを維持する。認証エラー時も新規起動を一時停止しない。
* ACP リクエストのタイマーが満了した場合は、過去の標準エラー出力にかかわらず `TimeoutError` とする。`session/prompt` の無通信タイムアウトは既定で20分、実効 `effort` が `high`・`xhigh`・`max` の場合は45分とする。`promptTimeoutMs` の明示指定を優先し、0以下で無効化する。`session/update`、ベンダー拡張通知・要求、`quota/status_update` の受信時と、対象スレッドで許可された AnyProjects MCP ツールの呼び出し時に計測をリセットする。承認待ちと同期フォーム入力待ちの間は計測を止め、すべて解決した時点から再び計測する。
* タイムアウトは可用性エラーとして扱い、Circuit Breaker を開かず、プロンプトを自動再送しない。タイムラインの Retry では失敗したターンのユーザー入力を新しいターンとして送信する。

#### ホスト別・エンジン別の認証状態

* デーモンごとに各エンジンの直近の証拠をメモリで保持する。任意の `EngineUsageSnapshot.auth` の初期状態は `unknown` とする。再確認時は利用量を独立して返し、認証結果を `EngineUsageUpdated` で配信する。ホスト切替時には前のスナップショットを破棄する。利用量の取得は成否とも認証の証拠にしない。
* バイナリ未解決なら `not_installed`、ターン完了・CLI の認証済み判定・Claude 以外の `session/new` 成功なら `authenticated` とする。Claude は未ログインでもセッションを作成できる。CLI の明確な未ログイン判定や `-32000 Authentication required` などの明確な RPC 認証拒否は `login_required`、認証済みからは `reauth_required` とする。標準エラー出力だけの一致、403 単独、タイムアウト、クラッシュ、設定エラー、解釈不能な結果では直前の状態を維持する。
* ACP・利用量・認証確認でバイナリ解決規則とプロファイル環境を共有し、各呼び出し側が lease を解放する。`claude auth status` はログイン有無、`codex login status` はログイン判定、`grok whoami --format json` は認証フィールドだけを参照する。既定プロファイルで明示した `CODEX_HOME` のディレクトリが存在しなければ作成もプローブも行わず、確認不能時の理由に `profile_dir_missing` を返す。Antigravity は保存先の引数を上書きせず、専用の `initialize` → `session/new` 後に即座に閉じる。
* 接続先ホストの公式 CLI が認証を管理する。ホストやコンテナの再作成時はプロファイルと OS の資格情報ストアを引き継ぐ。AnyProjects は他クライアントの認証情報を取り込まず、プロバイダー由来のアカウント識別情報や認証確認の生出力を配信・永続化しない。

#### ホスト共通のアカウント切替

* `EngineUsageSnapshot.accounts` はエンジンごとに `supportsMultiple`、`activeAccountId`、`accounts` を返す。各項目は不透明な ID、表示名、既定かどうか、短縮した保存先、任意の直近の認証状態を持つ。表示名は他の接続端末にも見えるため、秘密や個人情報を入力しない。
* `engineAuth.request` で `create_account`（追加して選択）、`select_account`、`rename_account`、`delete_account` を受け付ける。すべて `engine` を指定し、追加以外は `accountId`、追加と改名は前後の空白を除いた1〜48文字の `label` を渡す。制御文字、メールアドレス、絶対パスは禁止する。ローカルまたは E2EE の Full 端末に限り、セーフモードでは拒否する。既定を含め各8件までで、既定の改名・削除はできない。選択中のプロファイルを削除すると既定に戻る。
* デーモンは `engine-accounts.json`（0600）を原子的に更新し、`engine-accounts/<engine>/<id>`（0700）を Claude の `CLAUDE_CONFIG_DIR`、Codex の `CODEX_HOME`、Grok の `GROK_HOME` に指定する。既定からリンクできるのは許可したカスタマイズ項目だけ。Antigravity はホスト共通のログインを使い、切替にはログアウトと再ログインが必要となる。`HOME` は変更しない。
* ホストの切替は未所属の Chat と、対象エンジンでホストの選択に従うプロジェクトに適用する。ターン実行中は `engine_busy`、ログイン操作中は `in_progress` で拒否する。待機中の ACP を閉じる際、プロジェクトの固定先と起動時のアカウントが一致する保存済みセッションは再開用に残す。アカウントを削除すると、そのアカウントのセッションは固定の有無にかかわらず無効になる。認証、利用枠、モデル一覧は旧世代を破棄し、認証と利用枠を再取得して `EngineUsageUpdated` を配信する。ローカルの履歴はホスト単位で集計する。

#### プロジェクトごとのアカウント固定

* `UpdateProjectSettings.engineAccountOverrides` は Claude・Codex・Grok ごとの差分を受け取る。未指定のキーは維持し、`null` で固定を解除する。全件解除時は `Project.engineAccountOverrides` を省略する。更新にはローカルまたは Full 権限が必要となる。
* `"default"` は CLI の既定プロファイル、登録済みの小文字 UUID はそのホストの追加プロファイルに固定する。登録されていない UUID の新規指定は拒否する。固定後に削除された UUID は設定に残し、実行時はホストの選択に従う。
* `projects.engine_account_overrides_json` と `engine_sessions.account_id` は列追加で移行する。起動時のアカウントが一致する場合だけ、待機中の ACP、`session/load`、高速 fork を再利用できる。移行前の所有者を確認できないセッションは履歴から復元する。固定変更は実行中のターンに影響せず、異なるアカウントで待機中の ACP は閉じる。
* 認証の証拠は実際の起動先に記録する。ホストの認証表示と利用枠には選択中のアカウントだけを使う。モデル一覧は別アカウントのキャッシュやセッションを参照しない。

#### 専用のログイン入力とログアウト

Desktop は表示時のホスト ID とログインセッション ID を送信・キャンセル・終了の直前に照合する。再接続後はワークスペースの同期を待ってからセッションを再開する。ホストを切り替えると認証コードの入力欄を消去する。認可 URL とコードは下書きに保存しない。

* `EngineUsageSnapshot.authActions` がある場合だけ対応操作を表示する。`engineAuth.request` は `requestId` と `action`（`start` / `submit` / `cancel` / `resume` / `logout`）を送り、`engineAuth.result` を要求元だけに返す。通常のコマンド・再送・MCP には載せない。ローカル接続と E2EE の Full 端末だけに許可し、受信時と送信直前に再評価する。`engineAuth.session` は所有者（ローカルまたは同じ端末 ID）限定。切断後も再開でき、確定前の操作は端末失効で取り消す。
* `ENGINE_LOGIN` で開始可能なエンジンと方式を定める。終了処理中も含め、所有者ごとにログインは 1 件、エンジンごとに操作は 1 件に限る。実行中のターンがあるエンジンでは開始を拒否する。開始時は標準出力と標準エラーを合わせて 64 KiB、30 秒まで監視し、入力・ブラウザ待ちを 10 分、送信・確認を 60 秒に制限する。
* `awaiting_input` は Antigravity（`agy acp --login`）と Claude（`claude auth login`）で使う。両端で認可 URL を正規化前に検証する。Antigravity は `https://accounts.google.com/o/oauth2/auth` と既知の OAuth パラメーター 9 個に限り、重複や未知のキーを拒む。Claude は `https://claude.ai/oauth/authorize?z-` に英数字・ハイフン・アンダースコア 43 文字が続く URL に限る。実行先、要求元、用途、エンジンを確認し、専用の非公開入力欄に認可コードかリダイレクト URL を貼る。前後の空白を除いて 1〜8192 バイトの空白なし印字可能 ASCII に限る。再同期中は送信を無効にして未送信と表示する。送信前とホスト切替時に欄を空にする。
* `awaiting_browser` は Codex と Grok（いずれも `login --device-auth`）で使う。入力枠を作らず、標準入力を閉じない。両端で生の URL を照合し、Codex は `https://auth.openai.com/codex/device`、Grok は `https://cursor.com/loginDeepControl` に `challenge`（英数字・ハイフン・アンダースコア 43 文字）、`uuid`（小文字の 16 進表記）、`mode=login&redirectTarget=cli&surface=grok-build&supportsSelectedTeamLogin=true` がこの順に続くものだけを許可する。Codex は「one-time code」の案内に続くコードも必須とし、両端で 4〜64 文字の英数字とハイフン（先頭・末尾は英数字）に限る。複数や不正な値は拒否する。
* 認可 URL は待機中のみ、`userCode` は Codex のブラウザ待ちの間だけ所有者に返す。`submit.input` は、ホスト、セッション、所有者、エンジン、用途、期限が一致した受付枠を削除してから一度だけ CLI に渡す。入力、コード、認可 URL は履歴、DB、ログに保存しない。書き込み後に専用バッファをゼロ化するが、JS 文字列、WebSocket 圧縮バッファ、OS パイプ、スワップからの消去は保証できない。
* Codex は CLI 起動時に既存の認証情報が消え、取り消しても戻らない。`auth.json` の退避や復元はしない。`login_required` 以外では開始前に確認する。起動前に排他し、待機セッションを破棄して明示の `CODEX_HOME` を再確認する。存在しなければ作成も起動もせず `profile_dir_missing` を返す。終了まで新規 Codex ターンは待機する。他のエンジンはログイン待ちの間もターンを開始でき、コード送信時から再確認完了まで排他する。ログアウトでは全エンジンで待機セッション破棄前から排他し、CLI は 15 秒に制限する。
* 認可 URL 提示後の正常終了で変更が確定する。Claude が貼り付け前にループバックで完了した場合も含む。提示前の正常終了は `process_exited` とする。確定後は `committed: true` を通知して取消を無効にする。排他を取得できない場合も待機セッションだけを破棄して再確認する。`session_new` または `status_authenticated` なら検証済み、`rpc_auth_required` または `status_logged_out` なら `not_authenticated`、確認不能・時間切れなら `succeeded` と `verified: false` を返す。
* 起動後に未確定で終了した場合は CLI を停止し、Codex では待機セッションを再度破棄する。排他を解放して終了を通知した後、シャットダウン中を除きバックグラウンドで再確認する。Codex は確認不能でも古い認証済み表示を残さない。再確認では古い世代の結果を破棄する。`session/load` と高速 fork では RPC が明示した認証拒否に限り保存済み世代を維持する。

### 1.3 ACP Form Elicitation（`elicitation/create`, `mode: "form"`）と Alignment vs Delegation 境界
Claude Code `AskUserQuestion`（`@agentclientprotocol/claude-agent-acp`）、OpenAI Codex `request_user_input` / `request_user_input_async`（`@agentclientprotocol/codex-acp`）、および MCP サーバーのフォーム入力要求は、すべて標準 ACP v1 クライアント要求 `elicitation/create`（`mode: "form"`）として正規化する。
1. Capability 広告とロール・ターン境界（Alignment vs Delegation）
   * 有効（`clientCapabilities: { elicitation: { form: {} } }` を広告）: `chat` スレッド、`ExecutionPlan` に属さない直接対話 `/btw`・`/fork` Worker（`planId == null`）、および `coordinator` スレッドの人間対話ターン（`turn.triggerKind === "user"`）。
   * バックグラウンド `coordinator` ターンの即時非ブロック拒否: `coordinator` は同一 ACP セッション上で `user` ターンと `inbox` / `subscription` 等の自動集約ターンを実行するため、`turn.triggerKind !== "user"` のターン中に到着した `elicitation/create` は UI に滞留させず即座に JSON-RPC Error `-32000`（`"Interactive form elicitation is unavailable in background turns; use escalate_decision instead."`）を返送し、`coordinator_inbox` の集約ループ停止を防ぐ。
   * 自律委譲 Worker の無効化: `origin IN ("spawned", "arena")` または `planId !== null` の自律 Worker は `clientCapabilities: {}` で起動し（万一 `elicitation/create` を送出した場合も `AcpSessionClient` が `-32601` で即時拒否）、非同期の `finish({ status: "needs_input" })` → `escalate_decision` 経路へ統一する。
   * `url` モード: OAuth・外部ブラウザ誘導を伴う `mode: "url"` は広告せず、要求時は JSON-RPC Error `-32602`（Unsupported elicitation mode）で fail-closed 拒否する。
2. 双方向キャンセル排他とタイマー連動
   * エージェントからの JSON-RPC `$/cancel_request`（`params.requestId`）を `session/request_permission` と `elicitation/create` の双方で処理し、ユーザー応答との競合は `claimPendingPermission` / `claimPendingElicitation` で単一確定させる。
   * `delivery === "sync"` の未決 Elicitation（および未決 Permission）待機中は、`AcpSessionClient` のプロンプト無通信タイムアウトと Coordinator の 90秒 Wall-Clock 予算タイマー（`PausableBudgetTimer`）を一時停止する。`delivery === "async"` の未決 Elicitation は `session/prompt` 完了と同時に `ElicitationCancelled(reason: "turn_ended")` で同期クローズする。
3. Secret ゼロ永続化
   * `isSecret: true` フィールドの平文値は認証済みクライアント→デーモン送信コマンド `ResolveElicitation`（ローカル `apl_` トークン接続・TLS・または `ap-e2ee-v1` 暗号化トランスポート。クライアント側 `pendingCommands` や Web Storage には保持しない）で1回送信された後、`SessionManager` のプロセス内 RAM Vault にのみ一時保持し、ACP 子プロセス `stdin` へ1回書き出した直後にゼロクリアする。`event_log`・SQLite `elicitations` テーブル・サーバーから配信される全 WebSocket フレーム（`snapshot` / `delta`）・Web Storage には `"[REDACTED]"` プレースホルダのみを記録する。

---

## 2. ロール別内蔵 MCP ブリッジ仕様（`stdio <-> UDS 0600`）

TCP ポート（`http://127.0.0.1:...`）はバインド事故・DNS rebinding・URL トークンログ残留リスクがあるため使用しない。4エンジンすべてが必須対応する `stdio` MCP 一本に統一する。

Electron 配下の `mcp-bridge` は PATH 上の対応する `node`（JS は 22 以上、TS は 24 以上）を優先し、見つからない場合は `ELECTRON_RUN_AS_NODE=1` を使う。CLI は標準入力の終了または標準出力の `EPIPE` で終了する。

### 2.1 接続と認可の仕組み
1. `session/new`（および `session/load` / `session/resume` 時にも毎回再指定）の `mcpServers` に `{ name: "anyprojects", command: "<path-to-mcp-bridge>", args: [], env: { ANYPROJECTS_CONTROL_SOCK: "<mcp.sock path>", ANYPROJECTS_CAP_TOKEN: "<random-256bit-token>" } }` を渡す。**`ANYPROJECTS_CONTROL_SOCK` には Desktop 制御用の `control.sock` ではなく、MCP 専用の `mcp.sock`（`0600`）を渡す**ことで、MCP トークンしか持たないエージェントプロセスからデーモン制御（`drain` / `shutdown`）を物理的に隔離する。
2. `apps/server` はトークンから `(projectId, threadId, role, trustLevel)` を解決し、ロールに応じたツール一覧（`tools/list`）のみを公開・認可する。**ツール引数でエージェントが自己申告する `threadId` 等は認可に使わない。**
3. エージェントが `"anyprojects"` MCP サーバーのツール呼び出しに対して ACP `session/request_permission` を送ってきた場合（`_meta` / `mcp__anyprojects__*` 等のツール名に加え、Antigravity 等の `call_mcp_tool` / `list_resources` / `read_resource` ラッパーの `rawInput.ServerName` を含む）、Adapter 層でサーバー名一致を確認して即座に auto-allow する。ただし、ターン自体が `trustLevel = "untrusted"`（GitHub PR/CI・Slack 等の外部 Subscription 起因）の場合、サーバー側で `spawn_worker` / `fork_arena` は即時実行せず `Permission`（`trustLevel: "untrusted"`, `origin: "mcp_spawn_worker" | "mcp_fork_arena"`）を発行して人間の明示的な承認待ちにする。
4. エンジンごとの MCP タイムアウト差を踏まえ、`get_privileged_command_result` の明示待機（`waitMs <= 8000`）を唯一の例外として、内蔵 MCP ツールは 2秒以内に応答を返す非ブロッキング設計とし、待機系ツール（`wait_for_worker` 等）は一切作らない。スキーマは全エンジン互換のためネストの浅いフラットな JSON Object（string / number / boolean / enum / string[]）に限定する。提案ツールでは構造化配列と購読設定オブジェクトを許可する。

#### Chat のツールと所属変更

未所属の Chat（`@chats`）は専用の MCP 権限で `initialize`、`tools/list`、`tools/call("present_html")`、`tools/call("present_interactive")` のみ利用できる。他のツールは直接呼んでも `FORBIDDEN` で拒否する。所属後は `list_workers`、`git_summary`、`read_shared_context` も利用できる。要求ごとにトークンと現在の所属を照合する。

`present_html({ title, html })` は正規化後1〜160文字のタイトルと空でない UTF-8 の HTML を受け取る。1件256 KiB、1ターン4件、1スレッド合計20 MiB まで。Coordinator、Chat、読み取り専用を含む Worker が利用できる。review Worker では一覧から除外し実行も拒否する。未信頼ターンでは `untrusted: true` を記録する。ツール入力の要約はタイトルとサイズのみで、結果は `{ artifactId, title, byteLength }`。

`present_interactive({ surfaceId?, title, html, fieldsJson })` は同じ権限・実行中ターン・タイトル制限を使い、HTML の件数と容量は両ツールで合算する。戻り値には `surfaceId`（省略時は自動生成）と `revision` が加わる。ID は `[A-Za-z0-9._:-]` の1〜128文字。`fieldsJson` は UTF-8 で64 KiB、32項目までの `ElicitationFormSchema` の JSON 文字列。機密指定は拒否する。

子は `anyprojects:state` イベントの `detail.values` と `detail.readOnly` で入力を復元する。`window.anyprojects.draft(values)` で現在の全値を渡す。空欄の任意項目はキーを省略し、`null` や `NaN` は渡さない。`window.anyprojects.requestSubmit()` で親の確認を要求する。親が明示操作で送る `SendPrompt.surfaceSubmission` は `{ surfaceId, revision, values, resubmit? }`。サーバーは最新版と信頼度、再送信の明示、各値を検証し、保存したラベルと値から発話を生成する。

`postMessage` v1 の上限はメッセージ全体で 64 KiB。復元用の `state` に必要な最大 119 バイトを確保し、入力・保存・既定値・版の引き継ぎで `values` の JSON を UTF-8 で 65,417 バイトまでとする。復元できない場合はエラーを表示する。親は確認や終了の前に子の保留中の入力を受け取る。未準備・応答失敗と入力不正を区別し、停止後の明示的な再起動では直前の有効値を復元する。

操作画面自体が `untrusted` の場合は常に閲覧専用とする。信頼済みの画面でも、Coordinator を含め直近のターンが `untrusted` の間は保存と送信を拒否する。次に信頼済みのターンが直近になれば、この制限は解除される。閲覧と編集の切り替え時は子を停止し、編集可能になったら下書きを再取得してユーザーの起動操作を待つ。実行中・権限待ち・同期回答待ちの送信は `THREAD_BUSY` とし、割り込みもキュー投入もしない。Coordinator への操作画面の送信には未配送の Inbox 通知を含めず、次回の通常配送に残す。

移動時はトークンを失効させ、次のターンを新しい ACP セッションで開始する。履歴の再構成では `chat_context_start` 以降の発話とツールだけを使う。離脱前の会話名や中断理由も引き渡さない。作業フォルダは会話 ID に対応し、ファイル自体は消去しない。

### 2.2 Coordinator ロール公開ツール一覧

Coordinator のプロンプトと `list_workers` から、同じ Project に接続したリポジトリの ID、パス、既定フラグ、ベースブランチが分かる。`repoId` にはこの一覧の ID を使う。未知、切断済み、別プロジェクトの ID は拒否する。`spawn_worker` で対象を省略すると通常は既定を使い、接続がなければ専用の Workspace を使う。レビューや再試行では元の Worker の割り当てを引き継ぐ。`reviewOf` と `retryOf` を併用する場合は、両方の作業先が一致する必要がある。Git 接続がある状態でも `workspace=true` で Git なしを指定できる。

| ツール名 | 主な引数 | 動作・戻り値 |
| :--- | :--- | :--- |
| `spawn_worker` | `{ taskTitle, prompt, role?, workClass?, workClassReason?, targetPaths?, profile?, reviewOf?, retryOf?, baseBranch?, repoId?, workspace?, workRequestId?, newWorkRequestTitle? }` | 対象を含む依頼内容で重複を判定し、Worker を起動またはキュー投入する。`workerThreadId`、`taskId`、`repoId`、`status` を返す。`untrusted` では人間の承認を待つ |
| `fork_arena` | `{ taskTitle, prompt, engines: string[], baseBranch?, repoId?, workRequestId?, newWorkRequestTitle? }` | 選択した1件のリポジトリで同じ起点から比較する。`untrusted` では人間の承認を待つ |
| `list_workers` | `{ statusFilter? }` | 接続一覧と、各 Worker の対象、状態、`revision`、最新の進捗要約、競合有無を返す |
| `inspect_worker` | `{ workerThreadId, includeDiffStat?: boolean }` | 指定 Worker の対象と結果（登録済み `MediaArtifact` のメタデータ要約を含む。バイナリ本体は含まない）を返す。差分は該当リポジトリに接続している場合だけ取得する |
| `steer_worker` | `{ workerThreadId, feedbackPrompt, workRequestId?, newWorkRequestTitle? }` | 完了・質問待ち・ブロック中の Worker に追加指示ターンを投入する |
| `cancel_worker` | `{ workerThreadId, reason }` | 指定 Worker の実行中ターンをキャンセルする |
| `archive_worker` | `{ workerThreadId?, allCompleted?, taskOutcome? }` | 非稼働 Worker をアーカイブし、競合を解消する。信頼済みの呼び出しで書き込み可能な 1 件を指定したときだけ、PR マージ確認後に `taskOutcome: "merged"` を渡せる。採用済みまたはマージ確認済みの Task は `merged`、それ以外の未完了 Task は `cancelled` にする。未採用の書き込み可能なブランチは保持し、一括操作では引き続き未採用の書き込み可能な worktree を除外する。未信頼の呼び出しは拒否する。 |
| `git_summary` | `{ repoId?, refRange?, maxCommits? }` | Coordinator に Bash を許さない代替として、`git log --oneline` やブランチ間の `diff --stat` を安全に読み取り専用で返す |
| `read_repo_file` | `{ repoId?, path, ref?, startLine?, endLine? }` | 割当先のテキストまたは Git の通常ファイルを読み、`{ repoId, path, ref, resolvedCommitSha, blobOid, startLine, endLine, totalLines, truncated, content }` を返す。行番号は 1 から始まり両端を含む。1 回につき 800 行、UTF-8 で 131072 バイトまで。 |
| `git_diff` | `{ repoId?, baseRef, targetRef?, path?, statOnly?, maxBytes? }` | 2つの ref / コミット / チェックポイント間の差分を読み取り専用で返す（オプションインジェクション・パストラバーサルを拒否し、`maxBytes` 上限で切り詰め） |
| `list_files` | `{ repoId?, path?, maxDepth?, maxEntries?, includeHidden? }` | Coordinator に `ls` / `find` を許さない代替として、シンボリックリンクを追跡せず接続リポジトリ（未接続時はプロジェクト Workspace）配下のファイル一覧を件数・深さ・時間上限付きで返す |
| `search_files` | `{ query, repoId?, path?, caseSensitive?, maxResults?, includeHidden? }` | Coordinator に `rg` / `grep` を許さない代替として、リテラル部分一致（バイナリ・256KB超・シンボリックリンク・ハードリンク除外）でテキスト検索し、`{ file, line, text }` を上限付きで返す |
| `read_shared_context` | `{ docName }` | 指定ドキュメント（`goal` / `architecture` / `decisions` / `discoveries`）の現在のバージョンと本文を返す |
| `get_verification_playbook` | `{ phase, layer? }` | 診断と実装の静的な手順を返す。信頼されていないターンでも参照できる。実装時は層の指定が必須。引数が不正なら JSON-RPC の `-32602` を返す。 |
| `append_context_entry` | `{ docName: "decisions" \| "discoveries", title, body }` | ID 付きで追記し、新しい `contextVersion` を返す。`untrusted` ターンでは実行できない。 |
| `replace_context_section` | `{ docName: "architecture", sectionId, heading, body, expectedVersion }` | `architecture` の文書版と `expectedVersion` を照合する。不一致なら `VERSION_CONFLICT` とともに `currentVersion` と `currentDoc` を返す。一致したら人の採用を待つ整理案として登録する。`goal` への書き込みと `untrusted` ターンでの実行は禁止する。 |
| `review_context_proposals` | `{ proposalId, decision: "accept" \| "reject" }` | 信頼済みの Coordinator ターンでは、信頼済み Worker の `decisions`・`discoveries` 提案を採用できる。`architecture` の提案、提案時の Decision または Worker の履歴が `untrusted` の提案は、人が UI で採用する。却下はどの提案でも可能。`untrusted` ターンでは採用も却下もできない。 |
| `curate_shared_context` | `{ summary, sectionUpserts?, entryRetirements? }` | 設計の節の追加・更新、有効な項目の退役、またはその両方を提案する。`untrusted` ターンでは実行できない。新しい案の検証が通ると旧保留案を却下する。人が採用する際に対象の節と項目の有効性を照合し、無関係な編集を残して一括反映する。直近の整理は競合を確認してワンクリックで取り消せる。 |
| `get_routing_config` | `{}` | 現在のプリセット、固定スロット、全7スロットの解決結果、エンジンごとの導入状況と取得済みモデル一覧（`modelsFetched`、`routingAuthoritative` 付き）、スロット別に直近50件までの実績件数と合格率を返す。実績には、プロファイルと、実際に動いたエンジン、モデル、effort の組ごとの内訳（`generations`、新しい順に最大8件。省いた件数は `omittedGenerations`）が付き、`sampleSize`、`passRate`、`firstPassRate`、`cleanReviewRate`、`adoptRate`、`avgRepairs`、`avgReviewRejects` を比較できる。推薦に使う世代は `isCurrentGeneration` で示す。設定の変更もモデル一覧の取得も行わない |
| `propose_routing_update` | `{ source: "user_request" \| "research", summary, updates: [{ slot, target }] }` | 1〜7スロットの変更を1枚の Decision（`reason: "routing_update_proposal"`）にまとめ、`{ decisionId, status: "pending", updatesCount, summary }` を返す。設定は承認まで変わらない。`target` を省略するか `null` にすると固定を外す |
| `propose_subscription` | `{ action, subscriptionId?, kind?, name?, config?, promptTemplate?, cooldownMs?, summary? }` | 作成・変更・無効化・削除を提案する。cron の onlyWhenChanged は既定で有効。 |
| `propose_goal` | `{ sections, expectedVersion?, summary? }` | 1〜12 節を提案し、承認時に目標の版を照合して全文を置き換える。 |
| `schedule_followup` | `{ action, targetThreadId?, delayMinutes?, remindAt?, note? }` | 自身または待機可能な Worker の再確認を7日以内に1件予約、または取り消す。 |
| `submit_plan` | `{ title, goal, nodesJson, workRequestId?, newWorkRequestTitle?, … }` | 実行計画と配下の Worker を依頼に紐付け、承認を求める。 |
| `update_work_requests` | `{ updates: [{ action, workRequestId?, userMessageId?, title?, next?, awaitReply?, summary? }] }` | 1〜32 件の変更を指定順に一括確定する。信頼済み Coordinator のみ利用できる。 |
| `watch_github_pr` | `{ pruneStopped?, prNumber?, repo?, repoId?, headSha?, watchChecks?, watchReviewsAndComments?, watchStateChange?, pollIntervalSeconds?, expiresInMinutes?, cancel?, workRequestId?, newWorkRequestTitle? }` | 1件の PR をサーバー側で監視し、条件を満たすと Coordinator を1回だけ起動する。`{ status: "watching", subscriptionId, repo, prNumber, replaced, pollIntervalSeconds, expiresAt }` を返す。`cancel: true` は有効な監視を止め、`status` に `cancelled` または `not_watching` を返す。`untrusted` ターンでは実行できない |

`spawn_worker` の `role` は `implement`（既定）、`review`、`explore`、`chore`。`chore` は `gh` の照会、ログの確認、掃除など、コマンドの実行を伴う軽い作業に使う。読み取り専用にはならず、実装 Worker と同じツールと権限規則に従う。常に `chore` スロット（`slotReason: "role:chore"`）で解決し、`targetPaths` が高リスクのパスに一致しても、再試行でも `implement_hard` へ昇格しない。`workClass` に `standard` 以外を指定できるのは `implement` だけ。候補はどのプリセットでも `chore-grok-fast`、`chore-codex-low`、`chore-claude-low`、`chore-agy` の順。

Claude Fable を使う場合は、`spawn_worker` の `profile` に次の ID を指定するか、スロットを `engine: "claude"`、`model: "fable"` と対応する `effort` に固定する。固定時に `profileId` を省くと、スロットと `effort` に応じて表の ID を補う。プリセットは Fable を自動選択しない。

| スロット | `high` | `max` |
| --- | --- | --- |
| `implement`、`implement_hard` | `impl-claude-fable-high` | `impl-claude-fable-max` |
| `visual` | `visual-claude-fable-high` | `visual-claude-fable-max` |
| `review` | `review-claude-fable-high` | 組み込み ID なし |

`role: "implement"` で `workClass` に `high_repair_cost`、`visual`、`perf` を指定するときは、`workClassReason` に理由を1行で書く。

* `visual` は UI とレイアウトの調整に使う。`balanced` と `speed` は Codex（high）、`quality` は Claude（max）を優先する。既定の Worker が Codex または Claude ならそのエンジンを優先する。どちらも利用できない場合に限り、プリセットは `visual-agy` を使う。保存済みの固定設定は引き続き有効。
* `perf` は高速化やメモリ使用量・描画負荷の削減に使う。全プリセットで Antigravity の Gemini Neon（`perf-agy-neon`、`gemini-4-neon-high`）を優先する。取得済みの有効なモデル一覧に Neon がなければ `perf-agy`（Antigravity の既定モデル）、次に `impl-codex-xhigh`、`impl-claude-high` の順に試す。
* `visual` と `perf` は、高リスクのパスに一致した場合や、プロファイルを明示せずに品質上の失敗を再試行する場合に `implement_hard` に昇格する。可用性の問題による再試行では元のスロットを維持する。

`propose_routing_update` は `untrusted` ターン、重複スロット、未知のフィールド、未導入のエンジン、`routingAuthoritative` な一覧にないモデル、現在と同じ内容だけの提案を拒否する。モデルの拒否時は `availableModels` を返す。一覧を取得していないエンジンではモデル ID を照合しない。同じスロットを含む保留中の提案は、新しい提案が `superseded` にする。承認と却下は `local` と `full` だけに許可し、承認すると全スロットを1つのトランザクションで反映する。固定の `source` は `user_request` なら `user`、`research` なら `research` になる。`user` の固定があるスロットには、実績に基づく `routing_recommendation` を出さず、固定した時点で保留中の推薦も `superseded` にする。根拠にしたモデルが変わった推薦の扱いは 02 章「モデルごとの Routing 実績」を参照。

`watch_github_pr` は `subscriptions` に `source: "github_pr"` と `config.oneShot` を保存する。テーブル定義は変えない。`repo` を省略すると、`repoId`（省略時は既定のリポジトリ）の `origin` から github.com の `owner/name` を求める。同じ PR への再実行は既存の監視を置き換え、基準値を取り直す。確認間隔は15〜300秒（既定30秒）、期限は5〜1440分（既定120分）。

信頼済みの Coordinator は `watch_github_pr({ pruneStopped: true })` でプロジェクト内の停止済み単発監視を整理できる。PR 番号を併記しても対象を絞らず、整理だけを行う。戻り値は `{ status: "pruned", deletedCount }`。ほかの操作では `prNumber` が必須となる。

発火またはキャンセル時は無効化にとどめる。起動時はアーカイブ済み・ゴミ箱内のプロジェクトを除いて整理する。通知を受けた Coordinator ターンが正常終了したときは、配達した `runId` と一致する監視だけを整理する。失敗・中断時は整理しない。どの経路でもサーバー内部の `DeleteSubscription` に `onlyStoppedPrWatch: true` を指定し、削除時点でプロジェクトの一致、無効状態、有効な単発設定、未配達または稼働中の Coordinator ターン（`requested`、`dispatched`、`streaming`）に配達済みの通知がないことを再確認する。個別の削除が拒否されても起動、ターン完了、ほかの監視の整理は続行する。

* 発火条件: PR が `OPEN` でなくなる（`state_changed`）、未完了のチェックがなくなる（`checks_settled`）、レビュー、会話コメント、インラインのレビュースレッドのいずれかの件数が初回の値を上回る（`activity_increased`）、期限を過ぎる（`expired`）。同時に成立した場合はこの順で1つを選ぶ。
* 必須チェックの報告待ちなど、GitHub がチェック全体を未完了としている間は、件数が0でも完了と判定しない。
* チェックが1件もない間は、先頭コミットを確認してから90秒間は完了と判定しない。その後もチェックがなければ、チェックだけを監視している場合に限り `no_checks` として発火する。`headSha` を渡すと、同じ90秒間は別のコミットのチェックを無視する。
* 発火と `enabled: false` への変更は、同じ `RecordSubscriptionTrigger` で確定する。以後は確認も起動も行わない。
* 監視の対象は作成時の `owner/name` と PR 番号に固定する。別の PR に変える `UpdateSubscription` は拒否する。
* 作成、置き換え、再開のたびに（置き換え後の設定が同じでも）新しい `runId` を `cursor_state_json` に保存し、すぐに初回の確認を行う。以前の `runId` で始めた確認の結果は破棄する。発火した理由は同じ列の `firedReason` に残し、画面の「完了」と「期限切れ」はこの値で決める。
* 信頼境界: `isValidGithubPrOneShotWatch` を満たす設定だけを `trusted` とし、通常の `github_pr` は `untrusted` のままにする。GitHub には件数と状態だけを問い合わせる。通知には検証済みの `owner/repo`、PR 番号、組み立てた URL、固定の列挙値、件数だけを入れる。

Shared Context を変更する Coordinator ツールは権限トークンと現在のターンの信頼度を確認する。過去の Subscription が `untrusted` でも、その後の信頼済みユーザーターンは制限しない。Worker の提案を Inbox に通知する際はスレッドの信頼履歴（`INV-EVD-004`）を引き継ぐ。

#### Project 内の作業の紐付け

紐付けに成功した作業ツールは、続く呼び出しで指定できるように `workRequestId` を返す。人間の発話と通知が混ざるターンでも、ツール呼び出しごとに所属を解決する。明示した `workRequestId` または `newWorkRequestTitle` の一方を優先する。省略時は `reviewOf`、`retryOf`、`steer_worker` の対象 Worker、同一 PR の既存監視から継承する。未所属の Worker への `steer_worker` は、依頼を明示しない限り、返信先があっても未所属のまま続行する。この場合は発話を消費せず、自動起票もしない。ほかのツールで継承できない場合は発話の明示的な返信先を使う。開いている依頼が 0 件で、そのターンの未整理の人間発話が 1 件の場合に限り自動起票する。所属先が終了済みの場合、曖昧な場合、明示引数を併用した場合、Worker の系譜と衝突した場合は起動せず、開いている候補を返す。終了済みの依頼で作業を続けるには、先に明示的に再開するか、人間がその依頼を返信先に指定して発話する。発話履歴も台帳もない従来の直接呼び出しでは起票しない。

`update_work_requests` の `create` にはタイトルを、`update` には ID を渡す。どちらでも未整理の `userMessageId` を紐付けられる。`chat_only` は依頼を作らず発話を整理する。`next` には 1 行のメモを指定し、null で消す。`awaitReply` は true またはメモで設定し、false または null で解除する。設定前に受け付けた発話を後から紐付けても返信待ちは解除しない。`close` は要約付きで閉じ、`reopen` は ID を指定して再開する。Coordinator のプリアンブルには `[Active Work Requests]` として、開いている依頼を最大 8 件（ID、タイトル、導出状態、残作業）、未整理の直近 8 件までの発話 ID、返信先を載せる。160 文字を超える ID や制御文字・書式制御文字・行区切りを含む ID は表示しない。省略件数を `(+N more)` で示す。発話本文はこの欄には含めない。

### 2.3 Worker ロール公開ツール一覧

| ツール名 | 主な引数 | 動作・戻り値 |
| :--- | :--- | :--- |
| `finish` | `{ status: "done" \| "blocked" \| "needs_input", summary, nextSteps? }` | **Worker 必須ツール**。タスクの終端状態と要約を記録し、`coordinator_inbox` に通知を積む。Worker が `finish` を呼ばずに `end_turn` した場合、Server は1回だけ自動催促ターンを送り、それでも呼ばれなければ `status: "needs_input"` 相当として Coordinator にエスカレーションする |
| `checkpoint` | `{ summary, nextSteps }` | 長時間作業の区切りごとに現在の進捗と次の一手を記録する（突然の Quota 枯渇時の Handoff Packet 原料になる） |
| `read_shared_context` | `{ docName }` | Shared Context の参照 |
| `get_verification_playbook` | `{ phase, layer? }` | 診断と実装の静的な手順を返す。信頼されていないターンでも参照できる。実装時は層の指定が必須。引数が不正なら JSON-RPC の `-32602` を返す。 |
| `propose_context_update` | `{ targetDoc: "architecture" \| "decisions" \| "discoveries", title, body }` | 実装中に発見した仕様や決定事項を Coordinator へ提案する（直接書き込みによる競合を防止） |
| `attach_artifact` | `{ path, label? }` | 自身の Worktree / Workspace 配下に生成した画像・動画・音声の相対パスを Media CAS へ登録し、`{ artifactId, kind, mimeType, byteLength }`（または容量超過・対象外形式の構造化エラー）を返す。`finish` の成否を阻害しないよう終端ツールとは分離し、最初の非同期 I/O 前に当ターンの `turnId` とサーバー導出 `trustLevel` を同期固定する。読み取り専用の `review` Worker には公開しない |
| `list_files` / `search_files` / `git_summary` / `git_diff` / `read_repo_file`（`review`・`explore` Worker） | Coordinator と同じ読み取り専用スキーマ | 読み取り専用 `review` Worker はシェル実行が機械拒否されるため、チェックポイント比較とコード調査を内蔵 MCP ツールで完結できるようにする |
| `submit_review`（`review` Worker 専用） | `{ targetThreadId, targetTreeHash?, verdict, summary, findingsJson? }` | 対象 Worker とツリーハッシュに束縛した構造化レビュー判定を記録する |

---

### 2.4 macOS の特権ツール

* `request_privileged_command({ argv, cwd?, reason })` は承認を要求し、操作 ID を返す。秘密やシェル、ラッパーを渡さない。先頭は root 所有の書き換え制限付き実行ファイルの絶対パスとし、作業先は割り当て範囲に限る。引数は1〜64個、合計4,000 UTF-16 コード単位かつ16 KiB 以内。
* `get_privileged_command_result({ operationId, waitMs? })` は要求元スレッドの状態と出力要約を取得する。待機は既定0、整数で最大8,000ミリ秒。`interrupted` や結果が `unknown` のときは自動再要求しない。
* Safe Mode 外の trusted かつ書き込み可能な実装・`chore` Worker とプロジェクト所属 Chat にだけ、一覧・初期化時の指示・Role Contract で案内する。Coordinator、review、explore、読み取り専用、未所属 Chat、untrusted は対象外。Safe Mode では稼働中でも一覧から外し、呼び出しを拒否する。内蔵 MCP の呼び出し自体は ACP で自動許可し、実行は人が別途判断する。

## 3. Coordinator の 4層 Read-Only 防御と Permission ポリシー

### 3.1 Coordinator のファイル書き換え防止（4層防御）
1. エンジン別プロファイル制限: Write / Edit / Bash ツールを起動オプションまたはセッション設定で無効化（Codex は read-only sandbox を適用）。
2. 作業場所の分離。Git 接続時は `<dataDir>/worktrees/<projectId>/coordinator-ro-<repoId>` の detached HEAD で動かし、ターン終了時に意図しない変更を破棄して違反を記録する。Git なしでは専用の Workspace を使う。いずれもエンジンの読み取り専用設定と権限判定を適用する。
3. ACP Permission ハンドラ強制: `"anyprojects"` MCP（`call_mcp_tool` 等のラッパー経由を含む）は自動許可し、`"anyprojects"` 以外の外部 MCP ツールは `trusted` ターンでは自動許可、`untrusted` ターンでは `tool_kind` によらず人間の明示承認（`escalate`）へ回す。ホストツールは `tool_kind` が `read` / `search` / `think` のみ自動許可し、それ以外（`edit` / `delete` / `move` / シェル `execute` 等）は機械的に `deny` を返す。なお、明示 `name` を持たず `title` にフォールバックしたツール名は MCP 判定に使わない。
4. アクティビティ連動ターン予算: Coordinator が自分で長時間のコード読解に没頭しないよう、無通信/停滞 90秒または 1ターン絶対上限 240秒（同期フォーム質問・承認待ち中は一時停止）を超過したら警告または委譲促進を行う。

### 3.2 Worker / Chat の Permission ポリシー

Project Settings と Coordinator の Composer でプロジェクト既定値を変更できる。Worker / Chat はスレッドの設定を優先し、未指定または `null` ならプロジェクト設定を継承する。未所属 Chat（`@chats`）の既定は `standard`。次の権限要求から評価し、承認待ちの要求には遡及しない。設定変更コマンド `UpdateProjectSettings` と `UpdateThreadPermissionMode` は local / full に限定し、supervisor には `REMOTE_SCOPE_FORBIDDEN` を返す。

* `spawn_worker.additionalWriteRepoIds` は同一プロジェクトに接続したローカルフォルダの ID 配列。担当先と重複を除き昇順で保存する。review / explore には指定できない。`SetFolderSharedWrite` は local / full 限定。追加先と共通許可先には担当先と同じ権限モードを適用し、Coordinator、読み取り専用、untrusted の制約を維持する。
* `standard`（既定）では以下の規則に加え、trusted の外部 MCP と実行中の計画の `extraAllowedCommands` に一致する作業領域内の単一コマンドを自動許可する。
* `auto_worktree` では trusted の実行要求について、認識できるローカルコマンドを追加で許可する。複合コマンドは全区間を解析し、作業ディレクトリ・引数・リダイレクト先の実パスを Worktree / Workspace 内に制限する（リダイレクトの /dev/null は例外）。展開、外部通信、権限昇格、破壊的な操作、判別不能な構文は承認に回す。Git はサブコマンドとオプションを完全一致で検査する。参照操作に加えて最終区間の `git add` / `git commit` を許可し、`git config`、`git stash`、共有 ref の変更、オプションの省略形は承認に回す。前置の環境変数は `env` 経由を含め許可したキーに限る。出力リダイレクトやファイルの変更に後続区間がある場合も承認に回す。検証タスク同士は `CI=1 pnpm test && pnpm typecheck` のように引数とファイル参照を伴わない場合に連結できる。この検査はコマンド入力が対象で、プロジェクトのスクリプトや Git フックが内部で行う操作までは隔離できない。
* `auto_trusted` は trusted の Worker / Chat で、外部通信や作業領域外の変更を含む禁止対象外のツールを自動許可する。
* Compare では local / full のクライアントが `StartArena` の `permissionMode` で各候補の初期値を指定する。画面の初期値は `auto_trusted`。MCP の `fork_arena` や untrusted ターンからは指定できない。一括承認の対象は信頼済みの要求に限る。

秘密領域と内蔵 MCP の判定後、申告されたツール種別にかかわらず、コマンド位置にある `sudo`、`sudoedit`、`doas`、`su`、`pkexec` を検査する。Coordinator と読み取り専用スレッドでは拒否し、その他は trusted の外部 MCP や計画の追加許可より優先して個別承認に回す。添付の読み取りでも自動承認しない。不可視文字を明示した入力が 4,000 文字を超える場合と、空でない選択肢から `allow_once` を確認できない場合は即時拒否する。パスワードを尋ねず、コマンドや標準入力にも書かない。

* `Permission.privileged` は特権要求でのみ `true`。既存イベントの欠落は通常扱いとし、DB v17 では `permissions.privileged` の既定値を 0 とする。Decision は `privileged_command`、高リスク、推奨なし。ローカルか full に限って個別承認できる。supervisor は `ResolvePermission` で拒否できるが、`ResolveDecision` で解決できない。一括承認、モード変更を伴う承認、ロック画面の承認から除外する。一括拒否は可能。
* 検査対象は文字列、引数列、`command`、`CommandLine`、`cmd`、`argv`、`executable` と引数。コマンドがない `execute` に限りタイトルも使う。引用、置換、既知のラッパーとシェル入力を解析し、16 KiB または入れ子 4 段を超える場合やオプションが不明な場合は対象語を保守的に検索する。引数を誤検出する場合があり、変数展開、別名、スクリプトの中身、ACP に届かない実行を網羅できない。

Coordinator と readOnly スレッドの非読取ホスト操作は常に拒否する。外部 Subscription 等による untrusted ターンや信頼度未指定時には緩和せず、変更、実行、外部 MCP は承認に回す。内蔵 MCP の Worker 起動には §2 の承認規則が適用される。

#### Claude の権限モードの固定
Claude の ACP セッションは常に `default`（Manual）で動かし、許可と拒否を上記の `PermissionMode` に一元化する。`~/.claude/settings.json` の `permissions.defaultMode` や、アダプタの既定値 `auto` には従わない。

* `initialize` が `sessionCapabilities.options` を広告した場合は、`session/new` と `session/load`（fast fork を含む）の `configOptions` に `mode = "default"` を指定する。
* 応答、`current_mode_update`、`config_option_update` で別のモードが報告されたら `session/set_mode` で戻す。`-32601` の場合は、広告された `mode` 設定を `session/set_config_option` で変更する。
* 通知はセッション ID ごとに受信順で記録する。要求の応答を待つ間に届いた通知を、応答に含まれる `default` で打ち消さない。`session/new` と `session/load` の応答前に届いた通知も対象とする。応答を待つ間は未知のセッションの通知も 64 件まで記録し、別のモードの記録は捨てない。別のモードの記録だけで上限を超えたら、開始を失敗させる。
* ターンの途中でも戻す。ただし `plan` は計画の承認を壊さないよう維持し、次のターンの前に戻す。
* 戻せない場合はセッションの開始または `session/prompt` の送信を中止する。ターンの途中なら `session/cancel` を送り、応答を待たずにエージェントのプロセスを破棄する。ターンは停止を待ってから失敗にする。ターンの応答が先に届いた場合も、復旧の結果を確認するまでターンを終えない。応答がエラーでも、戻せなければ復旧の失敗を優先して伝え、プロセスを破棄する。Coordinator のターンでは、停止後に専用の作業ツリーを検査し、変更があれば元に戻して違反を記録する。
* `session/prompt` の送信前にモードの復旧を待つ間は、同じセッションの中断だけを受け付ける。中断したら送信せず、契約や Shared Context を注入済みにしない。
* モードを報告しないアダプタには何も送らない。

#### 承認を求めた理由（`escalationReason`）
ポリシーが承認に回した要求には、判定した分岐を `Permission.escalationReason` と Decision の `evidence.escalationReason` に記録する。判定結果は変えない。記録のない旧データや未知のコードでは理由を表示しない。

| `code` | 承認に回した理由 |
| :--- | :--- |
| `unassigned_local_folder` | 割り当てられていない接続フォルダに触れる。`folderRepoId` と `folderName` で対象を示す |
| `outside_worktree` | 対象が作業領域の外にある、または中に収まると確認できない |
| `auto_worktree_rejected` | `auto_worktree` の実行要求を、作業領域内の安全なコマンドと確認できない |
| `privileged_command` | 特権コマンドを検出した |
| `untrusted_turn` | ターンが untrusted、または信頼度が未指定。untrusted ターンからの `spawn_worker` / `fork_arena` を含む |
| `standard_mode` | 現在のモードがこの種類の操作を自動許可しない。`auto_worktree` での `fetch` なども含む |
| `mcp_validation_required` | MCP の接続先が矛盾している、または引数を解釈できない |

supervisor にも配信されるため、`folderName` はパスの末尾だけとし、絶対パスを含めない。OS によらず `/` と `\` の両方を区切りとして扱う。区切り、`..`、ドライブ文字、制御文字を含む値は、記録時と DB からの読み込み時に捨てる。

#### standard のファイル操作と承認要求
* 自動許可（`trusted` ターン）: 自身の割り当て `worktree_path` または専用 Workspace 配下へのファイル読み書き、および `"anyprojects"` MCP ツール。
* 人間への非同期承認要求（UI Permission Tray & OS 通知）: `worktree_path` 外への書き込み、`git push`、破壊的コマンド、外部ネットワーク送信、および `trustLevel = "untrusted"` ターン（承認済み外部 Subscription 由来 Worker を含む）におけるファイル変更・外部通信（Coordinator に同期承認させると循環待ちデッドロックになるため、承認主体は常に人間または事前定義ルールとする）。

---

## 4. 3チャネル注入・`PromptComposer`・コンテキスト引き継ぎパケット

### 4.1 3チャネル注入戦略
`codex-acp` と `grok` が `systemPrompt` capability を持たないため、以下の3チャネルで全4エンジン均一に規律と記憶を維持する。
1. Role Contract（400 tokens 以内）: MCP サーバーの `instructions` と各 MCP ツールの `description`（コンテキスト圧縮で消えない最強チャネル）＋ 初回ターンプリアンブル（および N=8 ターンごとの定期再掲、`agy` のみ `systemPrompt.append` にも追加）。
2. **Shared Context** — 初回は `goal` の全文、文書順の `architecture`（6,000文字）、有効な `decisions`（4,000文字）を注入する。文字数は UTF-16 コード単位で数え、決定は新しい順に選び、時系列順に並べる。省略時は全文の取得方法を添える。プリアンブルは `turns.preamble_blob_sha256` に保存し、チャットには表示しない。
   `engine_sessions.context_version_injected < currentVersion` の場合、注入済みの版と、文書更新・整理・取り消しの最新の版 `lastRewriteVersion` を比較する。注入済みの版が古ければ、空になった場合も含めて全文を置換する（`replace`）。それ以外は有効な決定の追記だけを注入し（`delta`）、追記がなければ注入を省く（`skip`）。いずれもカーソルを進める。保留案の登録では版を進めない。
3. **詳細の取得と整理** — 全文は `read_shared_context` で取得する。`discoveries` は自動注入しない。有効な決定が8件以上、またはタイトルと本文の合計が4,000文字を超えた場合、書き込み可能な Coordinator の信頼済みユーザーターンに `[Context Hygiene Hint]` を添える。稼働中・応答待ちの Worker、未処理の Inbox 通知、保留中の整理案がいずれもないときに限り、同じセッションで各版につき1回だけ表示する。整理のための自動起動は行わない。

### 4.2 Handoff Packet（異種エンジン Failover / Rehydration 仕様）
エンジン切り替え時・`session/resume` 失効時・異種エンジン `/fork` 時は、LLM を使わず `main.db` と Git Checkpoint Ref から以下の5セクションを決定的に合成して新セッションの初回プロンプトに渡す。
1. Role Contract & Shared Context Snapshot（バージョン固定）
2. Task Definition（元タスクの指示と受け入れ条件）
3. Conversation Digest はユーザー発話、直近3ターンの応答、過去の Checkpoint 要約とツール履歴を24,000字まで収める。超過時は直近の応答と人間の指示（Worker は `coordinator_steer` も含む）を新しい順に確保し、時系列順に表示する。背景入力は起動種別とターン範囲ごとに集計し、Coordinator と Chat のタスク定義から除外する。長大な発話は先頭と末尾を残す。`rehydration/`（0700、ファイルは0600）にスレッドごとの最新2世代と実行中の参照分を保持し、完全削除時に掃除する。
4. Filesystem State（`git diff <base_commit>...<latest_checkpoint_ref> --stat` と現在の未コミット `git status --short`）
5. Resume Instruction（最後の `checkpoint.nextSteps` と、中断復帰時は「まず `git status` と現在のファイル状態を確認してから続行せよ」という照合指示）

### 4.3 Brief Packet（`/btw` 直接起動仕様）
1. Worker Role Contract
2. Shared Context Snapshot（バージョン固定）
3. ユーザーの `/btw` 指示全文と `@file` メンション解決パス
4. Coordinator 会話の直近 K ターン逐語抜粋（上限 6,000 tokens、「さっきのあれ」等の指示語解決用。解決不能な場合は `finish({ status: "needs_input" })` で質問させる規約を明記）
5. UI で選択中だった Worker があればその最新 `checkpoint` 要約
6. 現在稼働中の他 Worker 一覧と各自の変更ファイル集合（競合回避の事前認知用）
7. `base_commit` SHA と `finish` 呼び出し必須規約


## チャットのファイルプレビューと共有スナップショット

`filePreview.request` は通常の認証済みWebSocketの補助RPCで、ACPやMCPのツールではない。`filePreview.result` は要求元だけに返し、共有解除時の `filePreview.revoked` は対象端末にのみ知らせる。本文・共有一覧は `snapshot`、`delta`、監査イベント、HTTPメディアチケットへ混ぜない。

- `open` は購読中の有効なプロジェクトで、ローカル接続または現在も認可された E2EE の Full 端末のフォアグラウンド接続だけに許可する。クライアントは接続時と復帰時に購読より先に `clientPresence` を送り、非表示になったら `foreground: false` を送る。登録リポジトリ、フォルダ、表示可能な Worktree 内の 2 MiB 以下の UTF-8 テキストを対象とし、機密パスとシンボリックリンクによる脱出を拒否する。Coordinator や消失した Worktree のリンクは対応するリポジトリで解決する。`direct` で指定行周辺を最大 96 KiB 返す。本文はメモリだけに保持し、閉じる操作、画面遷移、権限喪失時に破棄する。
- `share` / `revoke` はMacローカル接続のみ。作成時に登録リポジトリまたは現存する同プロジェクトのWorktree内のチャット参照と、登録されたFullの鍵ペア端末を確認する。本文はMacの利用者がファイルピッカーで選んだ最大12 KiBのUTF-8テキストであり、デーモンがパスを開くことはない。
- `list` / `read` のリモート利用はE2EEで認証済みの指定Full端末、対象プロジェクトを購読中のフォアグラウンド接続だけに許可する。閲覧はMac発行の共有IDに限定し、端末・プロジェクト・対象範囲・期限を毎回再確認する。
- 互換用の共有スナップショットはデーモンのメモリに最長 1 時間保持し、`read` が返す有効期間は最長 5 分とする。直接プレビューでは切断時に本文を破棄する。ダイアログを開いたまま再接続した場合は、同期完了後に `open` で再取得する。端末への保存やオフラインでの再表示は行わない。

## 添付の転送と ACP 配信

認証済み WebSocket と E2EE トンネルで `attachment` 要求と `attachment.result` 応答を requestId で対応付ける。local / full のみ利用できる。begin で送信先とファイル情報を指定し、chunk で先頭から最大 32 KiB ずつ Base64 にして渡す。finish で受信長を照合し、サーバー発行 ID を返す。read はその ID と送信先、バイト位置で取得する。

SessionManager が画像対応エンジンに image ブロックを渡す。一般ファイルと画像非対応時は `attachments/staged/<id>/<安全な名前>` に 0444 でコピーし、絶対パスを通知する。embeddedContext に対応する場合、64 KiB 以下で NUL を含まない UTF-8 テキストを resource として渡す。添付領域へのファイル操作では当該スレッドのステージ済みファイルの読み取りだけを許す。

## PR レビューガイドの単発生成

購読中のプロジェクトで local と full は `GenerateReviewGuide { projectId, threadId, repoId, prUrl, model?, locale }` を送れる。Gateway は対象スレッドの登録済み PR とリモートを照合し、同一 PR の重複実行を拒否する。受理時に `command.ack` を返し、状態変更を `reviewGuide.changed` で通知する。全スコープで `requestReviewGuide { repoId, prUrl, refresh? }` と `requestReviewGuideFile { repoId, prUrl, path }` が使える。応答は `reviewGuide` と `reviewGuideFile` で、任意の `requestId` を引き継ぐ。購読外の結果は null。本文を Coordinator、Shared Context、GitHub へ渡さない。

検証済みの darwin、同梱 claude-agent-acp 0.119.0、同梱 Claude CLI 2.1.354 の組み合わせで、空の一時ディレクトリと許可リストの環境変数を用いて shim 経由で起動する。スレッドは作らず、MCP、ツール、設定読み込み、セッション永続化を無効にする。権限、elicitation、ツール呼び出しの到達時は即時に中止して結果を破棄する。生成を drain の稼働数に含め、強制中断または10分の期限でプロセスグループを停止する。再試行や別エンジンへの切り替えは行わない。

題名・本文・差分を信頼しないデータとして区切り、入力は合計256 KiB、各ファイル32 KiB 以内とする。JSON の `purpose`、`steps[{title, reason, refs[{id, side?, line?, note}]}]`、`humanDecisions[]`、`testFocus[]` を検証する。送信済みのファイル ID とハンク ID からパスを解決し、旧行・新行を照合する。不確かな行はハンクまたはファイル参照に降格し、未知の ID は捨てる。参照済みと未参照を重複なく合計して全件に一致させる。失敗理由は `auth_required`、`engine_unavailable`、`engine_version_unverified`、`diff_unavailable`、`invalid_output`、`tool_attempted`、`timeout`、`engine_error` に限る。

上記の目標・購読提案と再確認予約は trusted の Coordinator 専用。引数不正は `-32602`、権限不足は `-32004`。目標・購読提案は保留中の Decision を1枚作る。解決できるのは local または full の所有者に限り、承認と変更を同時に確定する。

### 読み取り専用の調査とレビュー対象の固定

Coordinator と review・explore は上記の調査ツール 5 種を使う。秘密パス、親への移動、シンボリックリンク、サブモジュール、バイナリを拒否する。フォルダと Git のない Workspace では `ref` を指定できない。明示した `HEAD` は固定したレビューコミット、割当作業ツリーの HEAD、既定ブランチの順で解決する。Git の既定の読み取り先は固定したレビューコミット、割当作業ツリー、コミット済みの blob の順に選ぶ。HEAD、ブランチ、タグ、origin、そこから到達できるコミットとツリー、呼出元の固定 SHA、同じ Project のチェックポイント参照を許可する。`submit_review` は review 専用で、`git_diff` の既定の比較先と判定はともに固定した内容を指す。別の Worker やツリーへの判定は拒否する。
