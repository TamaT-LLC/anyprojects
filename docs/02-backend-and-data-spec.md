[English](./en/02-backend-and-data-spec.md) | 日本語

# 02. バックエンド・プロセストポロジ・SQLite データ仕様書

## 1. プロセストポロジ（macOS First）

Electron UI の開閉とエージェント実行基盤の寿命を完全に切り離しつつ、サーバー異常終了時の子プロセス孤児化をカーネルレベルで防ぐトポロジを採用する。

```text
launchd (gui/$UID, label: com.tamat.anyprojects.server, KeepAlive)
 └─ apps/server daemon (ELECTRON_RUN_AS_NODE=1)
     ├─ server.lock (flock 排他ロック保持)
     ├─ control.sock (Desktop 制御専用 Unix Domain Socket, permission 0600)
     ├─ mcp.sock (MCP ブリッジ専用 Unix Domain Socket, permission 0600 — control.sock と物理分離)
     ├─ 127.0.0.1:<port> (WebSocket RPC — ローカル UI & tailscale serve 用)
     ├─ E2EE Companion Listeners (ap-e2ee-v1 専用・初期状態 OFF: LAN 0.0.0.0:43121 / Cloudflare 127.0.0.1:43122)
     ├─ main.db (Durable SQLite, WAL mode)
     ├─ journal.db (In-flight streaming text Journal SQLite, WAL mode)
     └─ lifeline pipe (write fd を server が保持)
         ├─ process-shim ─ [setsid: pgid A] claude-agent-acp ─ mcp-bridge (mcp.sock)
         ├─ process-shim ─ [setsid: pgid B] codex-acp        ─ mcp-bridge (mcp.sock)
         ├─ process-shim ─ [setsid: pgid C] agy acp --stdio --process-per-session
         └─ process-shim ─ [setsid: pgid D] grok agent --no-leader stdio

Electron main (apps/desktop) ── control.sock ──▶ apps/server (親子関係を持たない)
```

* Windows は `%LOCALAPPDATA%\anyprojects` に状態を保存する。相対パスと未設定時にはユーザーホーム配下の `AppData\Local\anyprojects` を使う。Desktop は接続ごとに `run/endpoints.json` を読み、制御専用のローカル名前付きパイプで `secrets\control.key` による HMAC v2 相互認証を行う。
* ログオン時にタスク スケジューラの `AnyProjects\Daemon` を対話ユーザーの通常権限で起動する。実行時間は無制限で、タスクの起動失敗時は 1 分間隔で最大 5 回再試行する。GUI サブシステムのホストが `run/daemon.env` を読み、Electron を Node モードで起動し、出力を logs に追記する。正常終了時は停止し、異常終了時は 3 秒後に再起動する。5 分間に 10 回異常終了した場合や実行ファイルがなくなった場合は終了コードを返して停止する。タスクの登録・実行に失敗した場合のみ独立起動に切り替え、応答待ちのタイムアウトでは二重起動しない。
* Windows のセットアップ版と ZIP 版では、`runtime/<buildId>` に世代を並置し、`runtime/current.json` の原子的な置換で切り替える。古い配布物を起動しても降格しない。現行・直前・稼働中のデーモンの世代は保持し、ロックされた旧世代の削除は次回に再試行する。自動更新は Linux と同じ版指定付き Ed25519 署名と ZIP の SHA-256 を検証し、ドレイン後に再検証する。鍵が未登録、失効済み、または署名が不正な場合は手動更新を案内する。
* Linux は `$XDG_DATA_HOME/anyprojects`（既定は `~/.local/share/anyprojects`）に状態を保存する。Desktop は所有者と権限を検証し、`run/endpoints.json` の制御ソケット、`$XDG_RUNTIME_DIR/anyprojects/control.sock`、従来の共通解決処理の順で接続先を探す。
* `systemctl --user show-environment` が成功すれば `~/.config/systemd/user/anyprojects-daemon.service`（0644）と環境ファイル（0600）を使う。`KillMode=mixed` と停止猶予 35 秒でデーモンに中断の記録を任せ、異常終了時は 3 秒後に再起動する（300 秒に 10 回まで）。ユーザーバスがなければ稼働を確認してから独立プロセスを起動する。
* デーモンは Electron の Node モードで起動する。deb と tar.gz は配置先を直接使う。AppImage は `runtime/.lock` の排他下で AppDir を一時ディレクトリへコピーし、初回または新しい版のときだけ `runtime/current` を `<buildId>` へ切り替える。直前の世代も残す。deb の更新でディスクとデーモンのビルド ID が異なる場合はドレイン後に再起動する。
* Linux の自己更新には `# version <v>` を含む `SHA256SUMS.txt` と Ed25519 署名 `SHA256SUMS.txt.sig`（JSON の `keyId` と Base64 の `signature`）が必要。release 環境の `RELEASE_SIGNING_PRIVATE_KEY`（PEM）と `RELEASE_SIGNING_KEY_ID` で署名し、同梱の公開鍵と失効リストで検証する。鍵の未設定、署名不備、書込不可、deb はドレイン前に手動更新を案内する。ハッシュ・リンク境界・版・ビルド ID を確認し、再起動の検証失敗時は退避版を戻す。codesign は macOS 専用。
* deb はユーザー名前空間制限用の sysctl が存在し AppArmor 4 以上のときだけプロファイルを導入する。サンドボックス無効時は警告を表示し、HTML・SVG・画像・動画・音声の埋め込みを止める。ウィンドウを閉じても通知購読を維持し、再起動操作で再表示する。鍵保管機能が `basic_text` または `unknown` の場合は `plain:v1:` として 0600 で保存する。Linux の mDNS と caffeinate は無効で、GUI でのフォルダ選択には zenity または kdialog を使う。
* UDS ソケット分離とパス長制限: デーモン制御用の `control.sock` とエージェント向け MCP 用の `mcp.sock` は物理分離し、ACP 子プロセスへは `mcp.sock` のみを渡すことで、MCP トークンしか持たないプロセスによる `drain` / `shutdown` 実行を防ぐ。`<dataDir>/<fileName>` が OS の `sun_path` 上限（macOS 103 バイト / Linux 107 バイト）を超える場合は、`@anyprojects/contracts` の `resolveDaemonSocketPath` により Desktop・Server 共通の決定論的短縮ディレクトリ（`/tmp/ap-<uid>-<hash12>/<fileName>`、ディレクトリ `0700`・所有者 UID 検証済み・ソケット `0600`）へフォールバックする。

### 1.1 ネイティブ `process-shim` 仕様
Node.js でラッパーを書くと1プロセスあたり数十 MB のオーバーヘッドが生じるため、数百行の極薄ネイティブバイナリ（C または Rust、macOS universal binary）として実装する。

1. `setsid()` を呼び出して新しいセッション・プロセスグループ（`pgid = pid`）を作成する。
2. 親（`server`）から継承した `stdin` / `stdout` / `stderr` はそのまま対象エージェント CLI へ素通しし、別 fd（例: `fd 3`）として渡された lifeline pipe の read 端を専用スレッド（または `kqueue`）で監視する（エージェント本体を `fork` + `execvp` で起動し、`fd 3` には `FD_CLOEXEC` を設定して孫には漏らさない）。
3. `server` がクラッシュまたは `SIGKILL` されてカーネルが lifeline pipe の write 端を閉じた時点で（EOF 検知）、`kill(-child_pgid, SIGTERM)` を送出し、5秒経過しても生存していれば `kill(-child_pgid, SIGKILL)` でプロセスグループ全体を確実に回収する。
4. 孫プロセスが独自に `setsid()` で別グループに移っても回収できるよう、エージェントとその子孫に `ANYPROJECTS_THREAD_ID` と `ANYPROJECTS_PROCESS_SCOPE` を環境変数で引き継ぐ。後者はデータディレクトリの実体パスを SHA-256 でハッシュした値とする。別名のパスで再起動しても値は変わらず、別のデータディレクトリで同じスレッド ID を使っても区別できる。

### 1.2 単一ランタイム・PATH 解決・アップデート

Desktop はリモート表示中もローカルの制御接続と通知購読を維持する。ローカル起動の失敗はリモート表示を妨げない。リモートが 1 台でも接続中・接続処理中・エラーの間は非表示ウィンドウの 3 分後の破棄と更新の自動適用を見送る。更新通知と手動適用は利用できる。接続枠はトンネルの終了確認後に返す。
* 単一ランタイム: Electron アプリバンドル内のバイナリを `ELECTRON_RUN_AS_NODE=1` で起動して `apps/server` を動かす。Node バージョン不一致や `better-sqlite3` ネイティブアドオンの ABI 二重ビルド・コード署名問題を排除する。
* ログインシェル PATH 解決: `launchd` 配下は最小限の `PATH` しか持たないため、デーモン起動時にユーザーのデフォルトログインシェル（`$SHELL -lic 'env -0'`）から1回だけ環境変数を採取し、`~/.local/bin` や `mise` / `homebrew` 上の4エージェント CLI を確実に発見できるようにする。
* Drain アップデート: アプリ更新時は稼働中ターンを強制切断せず、新規ターン受付を一時停止（drain）→ 実行中ターンの完了（またはユーザー明示の中断）を待機 → graceful shutdown → バイナリ差し替え → 再起動の順で行う。
* デスクトップは起動時とディスク上の `buildId` を照合し、`/Applications/AnyProjects.app` などの差し替えを検知する。ローカル版の自動反映が有効なら、実行中ターンと承認待ちがない状態の継続を確認して反映する。GitHub Releases からの更新は SHA-256、コード署名、Bundle ID、既存署名にチーム指定があれば TeamIdentifier を検証し、起動確認に失敗したら旧バージョンに戻す。
* Phase 6 Companion トランスポート・E2EE・スリープ制御
  * ホスト識別鍵（`<dataDir>/host-identity.json`, mode `0600`）: 永続的なホスト ULID (`hostId`) と P-256 ECDSA 鍵ペアを保持し、SHA-256 フィンガープリントと SPKI 公開鍵を公開する。
  * `E2eeCompanionGateway`（`ap-e2ee-v1`）: `e2ee.clientHello` / `e2ee.serverHello`（P-256 ECDH + IEEE P1363 raw `r||s` ECDSA 署名検証）の後に方向別セッション鍵（`c2sKey` / `s2cKey`）と `routeHintKey` を HKDF-SHA256 で導出し、固定 AAD (`ap-e2ee-v1:box`) と 64bit 単調増加 `seq` から導出した 12-byte IV の一致検証を伴う AES-256-GCM `e2ee.box` で RPC を保護する。このゲートウェイは従来の `apd_` ベアラートークンを拒否し、`local` スコープへの昇格や `local` 専用コマンド（`IssueMobilePairingTicket` / `ConfigureCompanionTransports` 等）を一切許可しない。
  * 3経路と無権限露出の禁止: LAN（macOS `/usr/bin/dns-sd -R` による `_anyprojects._tcp` 広告、TXT は `hostId` と `v=1` のみ）、`tailscale serve`、`cloudflared`（Quick / Named）を独立して制御し、既定はすべて無効とする。
  * `CaffeinateService`: macOS `/usr/bin/caffeinate -w <daemonPid>` を制御し、アクティブターン中は `-i`、リモートトランスポート有効かつ `sleepPolicy === "ac_only"` で `-s`、`sleepPolicy === "always"` で `-i -s` を維持する（状態変化時のみプロセスを再起動）。
  * ステートレス Push Relay（`services/push-relay`）: APNs / FCM への中継のみを担い、DB・ディスク永続化やトークン/本文/暗号化経路ヒントのログ出力を行わない。`RegisterPushSubscription` は呼び出し元 `deviceId` にのみ紐づき、端末失効時は WS 切断と同時に Push 登録・配信も遮断する。`untrusted` 権限要求ではロック画面クイック承認用カテゴリ（`TRUSTED_PERMISSION`）を付与しない。

アーカイブ時は Worktree 削除の有無を問わず MCP トークンを失効させ、ACP セッションを破棄する。実行中ターン、承認待ち、保留中の Worker への催促がないセッションは既定で Worker が3分、Coordinator と Chat が15分で解放する。アイドル状態は最大4件とし、古いものから解放する。次のターンは `session/load` または Rehydration で再開する。

#### 1.2.1 4 エンジンの CLI 自動更新

* `EngineBinaryResolver` は Claude と Codex で明示指定（`CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH`）と同梱限定（`ANYPROJECTS_BUNDLED_ADAPTERS_ONLY=1`）を優先する。通常は信頼できるローカル CLI・管理版・同梱版の実行結果（`--version`）を比較し、同梱版と同じメジャーの最新版を選ぶ。Claude の外部候補は 2.1.328 以上とする。Antigravity（`agy`）と Grok はホスト CLI の導入・更新を追跡する。モデル一覧は実行ファイルの世代ごとに取得する。
* `AdapterBinaryUpdater` は起動後と 6 時間ごとに 4 社の更新を確認する。`ANYPROJECTS_DISABLE_PROVIDER_AUTO_UPDATE=1` または同梱限定で自動確認を止める。プロジェクトと `@chats` の設定では、購読済みの local / full がセーフモード外で `requestEngineBinaryUpdate` により全社または 1 社を手動更新できる。`EngineUsageSnapshot.binaries` でバージョン、導入元、更新可否、最終確認・更新時刻、保留・進行状況とパスを含まないエラーを配信する。世代ごとのバージョン検査は 30 秒間再利用する。
* Antigravity と Grok は、呼び出し元とリンク先のファイル・親ディレクトリを利用者が管理できる場合のみ、隔離した作業ディレクトリから `agy update` / `grok update` を標準入力なしで実行する（上限 180 秒）。使用中はターン終了まで保留し、対象のアイドル ACP のみを閉じ、更新中の新規起動は待機させる。更新前後に OS 別の署名検査（macOS の Team ID は順に `EQHXZ8M8AV` / `5Y6N3AJ54S`）を行い、更新後は再解決して版を確認する。未導入・外部管理の CLI は変更しない。
* ホスト CLI の差し替えは対象エンジンの終了処理中の ACP と既存の CLI 利用が終わるまで待つ。新規のターン・モデル取得・認証・ログイン・利用量取得・版の確認は、検証または隔離の完了後に実体を再解決する。更新コマンドの実行前に呼び出しパスと旧世代を `adapters/pending-<engine>.json` に保存する。停止で中断した場合は次回起動時に変更世代を検証し、不正な署名の世代を `quarantine.json` に隔離してから検証待ちを解除する。
* Claude と Codex では `AdapterBinaryUpdater` は起動を待たせず公式 npm のプラットフォーム別アーカイブを HTTPS で取得する。インストールスクリプトは実行しない。SHA-512、安全な展開、OS 別検証（macOS の Apple ルートに連なる Developer ID Application 署名・Team ID・署名時刻・Hardened Runtime、Windows の Authenticode、Linux の公開時の provenance 情報）、隔離した作業ディレクトリでの CLI の `--version` と同梱 ACP の `initialize` に成功してから `adapters/<engine>/current.json` を原子的に更新する。現行・直前の正常版と使用中の世代を保持する。隔離版はバージョンと SHA-256 を記録し、利用終了後の GC で実体を削除する。1 時間以上経過した作業用ディレクトリも回収する。
* `requested` 中のバイナリ起因の起動失敗だけを隔離対象とし、同梱版で一度だけ起動し直す。認証・クォータ・通信エラーは隔離しない。`dispatched` 以降、`session/prompt` は自動再送しない。

### 1.3 起動時リカバリの厳格な7ステップ
1. `flock(server.lock, LOCK_EX | LOCK_NB)` を取得。取得失敗時は既に別インスタンスが稼働中とみなして即 exit する。
2. Reaper 実行では `processes` テーブルの `(pid, pgid, start_time)` を OS のプロセステーブルと照合し、一致した残存グループを回収する。環境変数による追加の走査では、自分と同じ `ANYPROJECTS_PROCESS_SCOPE` と有効な `ANYPROJECTS_THREAD_ID` を持つプロセスに限定し、終了シグナルを送る直前にも PID、グループ、開始時刻を再確認する。旧バージョンで起動したプロセスは、スレッド ID だけでは所有者を特定できないため、DB の記録と照合できるものだけを回収する。
3. Git ロック清掃と Media CAS スイープでは、表示中のプロジェクトに接続されたリポジトリで `git worktree prune` を実行し、管理下の作業ツリーで稼働プロセスのない古い `index.lock` を除去する。アーカイブ済みとゴミ箱内のプロジェクトは対象から外し、復元後の次の起動から再開する。あわせて `<dataDir>/media/staging/*.tmp` の残骸削除と、`media_artifacts`（`availability = 'available'`）から参照されていない孤児 CAS ファイルおよび古い `media-cache` の回収を行う。
4. 中断ターンの確定: `turns.status IN ('dispatched', 'streaming')` のターンは**絶対に再送せず**、`TurnInterrupted` イベントを発行する。`journal.db` に残っていた途中テキストは `MessageInterrupted` イベントとして `main.db` に昇格コミットし、`journal.db` を空にする。
5. 未決 Permission の失効: `permissions.status = 'pending'` をすべて `PermissionExpired` に遷移させる。
6. Crash-Loop Safe Mode 判定: 直近5分以内に3回以上異常終了していた場合は Safe Mode で起動し、Outbox ワーカーと Subscriptions の自動実行を停止して UI に警告バナーを出す（自律ループによるクォータ焼失防止）。通常時は `idempotency_class = 'idempotent'` の未完了 Outbox のみ再開する。
7. `mcp.sock`（パーミッション `0600`）、`127.0.0.1:<port>`、および終了ハンドラ登録完了後の `control.sock`（パーミッション `0600`）の listen を開始する。

### 1.4 Graceful Shutdown 順序
1. 新規外部コマンドの受付を拒否し、配信中の全 HTTP メディアストリーム（`206 Partial Content` 含む）を破棄して `httpServer.close()` の無期限待機を防ぐ。
2. 稼働中の全 ACP セッションへ `session/cancel` を送出し、未決の `request_permission` にすべて `{ outcome: "cancelled" }` を返送（エージェント側のハング防止）。
3. `journal.db` を最終 flush し、中断イベントを記録。
4. 各プロセスグループへ `SIGTERM` を送り、最後に lifeline pipe を close して `flock` を解放する。

---

### 1.5 更新と運用ログ

ローカルビルドの自動適用では、Electron の再起動を伴う場合に限り、接続中または接続処理中のリモートホストを待つ。デーモンだけが古い場合は、ローカル画面の下書きを開始前と再読み込み直前に確認する。未保存または確認不能なら画面を保持する。トレイと設定に延期理由を表示し、候補または理由が変わったときだけ延期を記録する。

起動、ドレイン開始・解除、停止開始・完了を標準出力と `logs/daemon.jsonl`（0600、5 MiB、旧世代は最大 2 個）に記録する。停止理由にはシグナルまたは `control.sock` 経由の要求を含める。ローカルフォルダの消失・差し替えは `LocalFolderUnavailableError` とし、エンジン障害に数えない。ACP のタイムアウト詳細には最終通信からの時間と総時間をミリ秒で残し、Coordinator の `wall_clock_exceeded` は `idle_90s` と `hard_cap_240s` を区別する。

## 2. アーキテクチャ中核: Pure Orchestrator と 3層永続化

### 2.1 単一コマンドキューと Pure Orchestrator
* コマンドの発生源は ① WebSocket UI クライアント、② 内蔵 MCP ブリッジ（Coordinator/Worker からのツール呼出）、③ ACP ランタイム（ターン完了・Permission 要求等）、④ Subscription Watcher の4系統ある。
* これらをすべて単一の直列コマンドキューに通し、I/O を一切持たない純粋関数 `decide(state, command) -> { events, outboxEffects }` で評価する。
* `EventSink` が1つの SQLite トランザクション内で `event_log` 追記・全 Projection テーブル更新・`outbox` 挿入・`command_receipts` 記録を原子的にコミットする。
* SQLite 接続分離: `better-sqlite3` の同期読み取りが ACP の stdio ストリーム処理を詰まらせないよう、書き込み用の単一 Writer 接続と、重い Snapshot / 履歴クエリ用の Read-Only 接続（必要に応じて Worker Thread）を分離する。

### 2.2 3層ストリーム境界

| 層 | 保存先 | 対象 | ライフサイクル |
| :--- | :--- | :--- | :--- |
| **Durable** | `main.db` (`event_log` + `blobs`) | `TurnStarted/Ended/Interrupted`, `MessageStarted`, `MessageCompleted`, ToolCall 開始/終端, Permission 要求/決着, Thread/Task/Context/Media メタデータ更新 | 永久保持（`event_version` と upcaster で前方互換性を維持。64KB 超の大きなテキスト系 Tool 出力・検証ログは SHA-256 アドレス指定の `blobs` テーブルに外出しし、画像・動画・音声バイナリは SQLite に入れず `<dataDir>/media/` CAS に分離） |
| **Journal** | `journal.db` (`inflight_messages`) | 進行中メッセージの累積 `text`（assistant / thought） | メッセージごとに1行のみ保持し、250〜500ms 間隔で UPSERT。ターン完了（`MessageCompleted`）コミット後に該当行を DELETE |
| **Ephemeral** | `apps/server` メモリバッファ | UTF-16 offset 付きテキストストリーム、Tool 実行中プログレス | 購読中 WebSocket クライアントへ `sentOff[mid]` ベースで pull-flush 配信 |

---

### 特権要求の記録と単回実行

DB v20 の `privileged_commands` には操作 ID ごとの要求と状態、上限付きの出力要約を保存する。`event_log` の `PrivilegedCommand` 系イベントは Requested、Resolved、Started、Finished、Cancelled、Expired、Interrupted の7種類。パスワード、出力要約、メモリ上の実行段階はイベントに含めない。未終了は各スレッド1件、ホストごとに承認待ち8件、許可後から実行終了までは1件に制限する。

許可後に権限、信頼度、作業先、変更可能な入力を再照合する。`StartPrivilegedCommand` の初回コミット成功時だけデーモンが `/usr/bin/sudo -k -A --` に引数配列を渡す。標準入力を無視し、Outbox に載せず、再起動時に再送しない。認証済み askpass が専用の 0600 UDS に接続した場合だけ入力を求める。専用の `SecretInputBroker` が UTF-8 の1〜1,023バイトを一度だけ消費し、前後空白を保持する。取消時は接続を閉じて終了を待つ。

同じ UID のプロセス間の隔離や、JS 文字列、圧縮バッファ、パイプ、スワップの完全消去は保証しない。実パスワードの誤入力と配布版 `.app` での askpass 起動は、オーナー実機での確認が必要。

## 3. SQLite スキーマ定義（DDL）

### 3.1 `main.db`（イベントログ・Outbox・Projections）

#### Chat の所属と移行

- 単独の会話は `threads.role = 'chat'`、`project_id IS NULL` で保存する。イベントと購読では予約値 `@chats` を使い、対応する Project 行は作らない。Chat の `repoId` は常に `null`。専用フォルダは初回利用時に `<dataDir>/chats/<threadId>/workspace` に作成し、所属変更時に移動させない。
- `StartChat` は `ThreadCreated` と最初の通常ターン、発話、Outbox、コマンドの受領記録を同じトランザクションに保存する。プロンプト配送は従来どおり最大1回。
- `MoveChat` は移動元とリビジョン、実行状態を検証する。新規作成が必要なら `ProjectCreated` を先に記録し、移動元の `ChatLeft` と移動先の `ChatMoved` を一緒に確定する。スレッド ID と過去のイベントは保持する。所属変更を含む全体の再構築では全購読先のイベントを `seq` 順に再生する。移動時に旧セッションを失効させ、Project を離れるときは次のタイムライン番号を `chat_context_start` として保存する。
- 旧 DB では起動時のロック取得と中断処理後に `threads` を再構築し、外部キーを検証してから確定する。履歴のある旧 Coordinator は `MainChatMigrated` で同じ ID の Chat に移行する。管理用の Coordinator を作成し、Inbox、作業ツリー、脇道タスク、予約済みの起動先を引き継ぐ。既存の分岐は元の会話 ID と履歴の上限を保持する。空の Coordinator はそのまま残す。旧 Project の作業ファイルやリポジトリをチャットの専用フォルダへ複製しない。

#### チャットとプロジェクトの表示状態

- `ManageLibraryItem` は対象の種別と所属、操作、`expectedVersion` を検証し、`LibraryItemChanged` を記録する。名前・状態・変更時刻・バージョンを同じトランザクションで更新する。既存の行は `active`、バージョン 0 から始める。`threads.status` は実行状態のまま保つ。
- プロジェクトの削除で `chats: "keep"` を選んだときは、対象のチャットごとに `ChatLeft` と `ChatMoved` を同じコミットに含める。`chats: "trash"` とアーカイブでは所属を変えず、親の状態で表示を制御する。復元するときは対象を `active` に戻す。
- ゴミ箱の期限はサーバー時刻で `library_changed_at + 30 × 24時間` とする。期限以降の一覧表示と復元を拒否する。論理削除のためイベントログと投影を保持する。リポジトリの登録や Git の参照を変更せず、作業ツリーを削除する Outbox も生成しない。
- 非表示にする前に実行中のターン、承認・引き継ぎ待ち、Worker の起動待ち、進行中の作業ツリー操作を確認する。非表示の間は対象のセッションを閉じ、リマインダー、Inbox の自律起動、外部イベント購読を休止する。

#### Project とリポジトリの対応

- `ProjectCreated` は最初の接続を含む従来の v1 と `repository = null` の v2 を受け付ける。`RepositoryAttached`、`RepositoryDetached`、`PrimaryRepositoryChanged` は接続先、変更後の既定 ID、作業先を切り替える Coordinator の ID を保存する。
- DB v26 は既存のテーブルに `shared_write` と `additional_write_repo_ids_json` を追加する。各ターンは担当先、Worker の追加先、共通許可先のうち接続中で実体が一致するフォルダを対象とし、実パスを重複なく辞書順にロックする。中断時を含め終了時に全て解放する。途中の許可は次の要求から反映し、使用中のフォルダは自動許可しない。
- `project_repositories.attached = 1` の行だけを接続一覧に含める。既定は接続があれば1件、なければ0件。既定を外した場合は残りの ID の昇順で先頭を選ぶ。切断した行は Worktree、PR、履歴との参照を保持する。
- サーバーは接続時にチェックアウトと Git ディレクトリの実体パス、デバイス番号、inode、作成時刻をハッシュ化して `checkout_identity` に保存する。同じ Project 内で実体パスと登録済みの識別子がともに一致する場合だけ旧 ID を再利用し、保留中の引き継ぎを再評価する。旧データの識別子は NULL のままにし、現在のリンク先から過去の実体を推定しない。
- Worker の `ThreadCreated` v2 は `thread.repoId` に対象の ID または Git なしを示す `null` を記録する。Coordinator ではこのフィールドを省略する。旧 DB に `threads.repo_id` を追加するトランザクションで、既存 Worker に Worktree の対象を優先し、なければ当時の既定を記入する。次の起動時に Git なしの Worker を上書きしない。隔離が必要な Worker には `requires_worktree` を記録し、Worktree を作れなければ実行を止める。
- Worktree の作成・削除が終わるまでその接続を外せない。Arena は `repo_id` に1件の接続先を保存し、採用前に勝者と Worktree の対象が一致するか確認する。既定変更時は Coordinator の古いセッションを終了扱いにし、最新の Git チェックポイントと Worktree の対応を解除する。会話、Shared Context、Worker の割り当て、ディスク上のファイルは保持する。履歴を復元するときは対象リポジトリ内のチェックポイントに限定する。
- Git なしの作業ディレクトリは初回利用時に `<dataDir>/projects/<projectId>/workspace`（Coordinator）または `<dataDir>/projects/<projectId>/workers/<threadId>`（Worker）に作る。Git の Outbox、チェックポイント、競合検出、PR 作成は利用しない。

```sql
-- 1. Event Sourcing & Outbox Core
CREATE TABLE command_receipts (
  command_id TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  result_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  repo_id TEXT,
  aggregate_kind TEXT NOT NULL, -- 'project' | 'thread' | 'turn' | 'task' | 'context'
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  command_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_event_log_project_seq ON event_log(project_id, seq);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  byte_length INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  effect_type TEXT NOT NULL, -- 'CREATE_WORKTREE' | 'REMOVE_WORKTREE' | 'START_TURN' | 'RUN_MERGE_TREE'
  idempotency_class TEXT NOT NULL CHECK (idempotency_class IN ('idempotent', 'at-most-once')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_outbox_pending ON outbox(status, created_seq);

-- 2. Projects & Multi-Repository Projections
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
  permission_mode TEXT NOT NULL DEFAULT 'standard' CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted')),
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
  max_autonomous_turns INTEGER NOT NULL DEFAULT 0,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  routing_preset TEXT NOT NULL DEFAULT 'balanced',
  require_independent_review INTEGER NOT NULL DEFAULT 1,
  slot_profile_overrides_json TEXT, -- 旧クライアント向けの写し（組み込みプロファイルの ID のみ）
  slot_route_overrides_json TEXT,   -- 正本。スロットごとの { engine, model, effort, source, onUnavailable, note?, profileId?, updatedAt }
  engine_account_overrides_json TEXT, -- エンジンごとの固定先（default または UUID）。未指定ならホストの選択に従う
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  library_status TEXT NOT NULL DEFAULT 'active' CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE project_repositories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
  shared_write INTEGER NOT NULL DEFAULT 0,
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 1,
  attached INTEGER NOT NULL DEFAULT 1
);

-- 3. Threads, Worktrees, Engine Sessions & Turns
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  chat_context_start INTEGER NOT NULL DEFAULT 0,
  repo_id TEXT REFERENCES project_repositories(id),
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'chat')),
  origin TEXT NOT NULL CHECK (origin IN ('primary', 'spawned', 'btw', 'fork', 'arena')),
  arena_group_id TEXT,
  parent_thread_id TEXT,
  fork_from_seq INTEGER,
  title TEXT NOT NULL,
  preferred_engine TEXT NOT NULL,
  preferred_model TEXT,
  preferred_effort TEXT,
  permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('standard','auto_worktree','auto_trusted')),
  status TEXT NOT NULL CHECK (status IN (
    'idle', 'queued', 'running', 'awaiting_permission',
    'reminded', 'needs_input', 'blocked', 'completed', 'failed', 'archived'
  )),
  read_only INTEGER NOT NULL DEFAULT 0,
  additional_write_repo_ids_json TEXT,
  requires_worktree INTEGER NOT NULL DEFAULT 0,
  requires_detached_worktree INTEGER NOT NULL DEFAULT 0,
  routing_json TEXT,
  used_families_json TEXT,
  remind_at INTEGER,
  remind_note TEXT,
  finish_summary TEXT,
  finish_next_steps TEXT,
  latest_checkpoint_summary TEXT,
  latest_checkpoint_ref TEXT,
  conflict_thread_ids_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  library_status TEXT NOT NULL DEFAULT 'active' CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0,
  CHECK (role = 'chat' OR project_id IS NOT NULL)
);

CREATE TABLE thread_worktrees (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  worktree_path TEXT NOT NULL,
  branch_name TEXT, -- NULL for Coordinator detached HEAD worktree
  base_branch TEXT NOT NULL,
  base_remote_ref TEXT,
  base_commit TEXT NOT NULL,
  PRIMARY KEY (thread_id, repo_id)
);

CREATE TABLE engine_sessions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine TEXT NOT NULL,
  model TEXT,
  account_id TEXT NOT NULL DEFAULT 'default', -- ACP 起動時に実際に使ったアカウント
  acp_session_id TEXT,
  generation INTEGER NOT NULL,
  synced_through_seq INTEGER NOT NULL DEFAULT 0,
  contract_version_injected INTEGER,
  context_version_injected INTEGER,
  cli_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'expired', 'crashed', 'closed')),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_engine_sessions_gen ON engine_sessions(thread_id, generation);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine_session_id TEXT REFERENCES engine_sessions(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge')),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  status TEXT NOT NULL CHECK (status IN ('requested', 'dispatched', 'streaming', 'completed', 'failed', 'interrupted')),
  ordinal INTEGER,
  preamble_blob_sha256 TEXT REFERENCES blobs(sha256),
  start_checkpoint_ref TEXT,
  end_checkpoint_ref TEXT,
  error_kind TEXT,
  error_detail TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  execution_engine TEXT,
  execution_model TEXT,
  execution_effort TEXT
);

-- 4. Timeline Items & Permissions
CREATE TABLE prompt_attachments (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  thread TEXT NOT NULL,
  meta TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX idx_attachment_hash ON prompt_attachments(hash);

CREATE TABLE messages (
  id TEXT PRIMARY KEY, -- Client-supplied ULID for user messages, Server ULID for assistant/thought
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'thought')),
  status TEXT NOT NULL CHECK (status IN ('streaming', 'complete', 'interrupted')),
  text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_thread_ord ON messages(thread_id, ordinal);

CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  acp_tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  input_summary TEXT NOT NULL,
  output_summary TEXT,
  failure_attribution_json TEXT, -- v22 で追加。旧データは NULL のまま原因未確認として扱う。
  output_blob_sha256 TEXT REFERENCES blobs(sha256),
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE permissions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  engine_generation INTEGER NOT NULL,
  acp_request_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  input_summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'cancelled', 'expired')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  origin TEXT,
  subscription_id TEXT,
  escalation_reason_json TEXT -- v25 で追加。旧データは NULL のまま理由の記録なしとして扱う。
);

-- 5. Coordinator Durable Inbox
CREATE TABLE coordinator_inbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'user_message', 'worker_finished', 'worker_failed', 'worker_question',
    'btw_spawned', 'btw_finished', 'conflict', 'context_proposal', 'subscription', 'reminder'
  )),
  ref_id TEXT NOT NULL,
  ref_rev INTEGER NOT NULL DEFAULT 0,
  wakes INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'trusted',
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'superseded')),
  delivered_turn_id TEXT REFERENCES turns(id),
  created_seq INTEGER NOT NULL,
  summary TEXT
);
CREATE INDEX idx_inbox_pending ON coordinator_inbox(thread_id, status, created_seq);

-- 6. Shared Task Board & Shared Context
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  assigned_thread_id TEXT REFERENCES threads(id),
  arena_group_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'review', 'merged', 'cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE task_prs (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  pr_url TEXT NOT NULL,
  PRIMARY KEY (task_id, repo_id)
);

CREATE TABLE shared_context_docs (
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('goal', 'architecture', 'decisions', 'discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  sections_json TEXT NOT NULL DEFAULT '[]', -- [{ sectionId, heading, body }] for goal/architecture
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, doc_name)
);

CREATE TABLE shared_context_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('decisions', 'discoveries')),
  author_role TEXT NOT NULL,
  source_thread_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  version_added INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE shared_context_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_doc TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at INTEGER NOT NULL
);

-- 7. Subscriptions, Remote Device Pairing & Subprocess Reaper Tracking
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('github_pr', 'github_ci', 'slack', 'cron')),
  config_json TEXT NOT NULL,
  cursor_state_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  last_triggered_at INTEGER,
  last_error TEXT,
  dedupe_accepted_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_subscriptions_project ON subscriptions(project_id);

CREATE TABLE subscription_trigger_dedupe (
  subscription_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  inbox_item_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  event_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, dedupe_key)
);

CREATE TABLE device_tokens (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('supervisor', 'full')),
  token_hash TEXT NOT NULL UNIQUE, -- SHA-256 hex のみ保存（平文トークンは永続化しない）
  token_prefix TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'token' CHECK (auth_method IN ('token', 'e2ee_key')),
  public_key TEXT,
  public_key_fingerprint TEXT,
  route_hint_key_hex TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE device_push_subscriptions (
  device_id TEXT PRIMARY KEY REFERENCES device_tokens(id),
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  push_token TEXT NOT NULL,
  privacy_mode TEXT NOT NULL DEFAULT 'summary' CHECK (privacy_mode IN ('summary', 'redacted')),
  filter_json TEXT NOT NULL,
  relay_url TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE companion_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lan_enabled INTEGER NOT NULL DEFAULT 0,
  tailscale_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_mode_json TEXT NOT NULL DEFAULT '{"kind":"quick"}',
  sleep_policy TEXT NOT NULL DEFAULT 'ac_only' CHECK (sleep_policy IN ('ac_only', 'always', 'off')),
  updated_at INTEGER NOT NULL
);

CREATE TABLE processes (
  pid INTEGER PRIMARY KEY,
  pgid INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);

-- 8. Phase 4: Arenas, Engine Circuit Breakers, Failover Suggestions & /btw Chips
CREATE TABLE arenas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  context_version INTEGER NOT NULL,
  context_snapshot_sha256 TEXT,
  source_thread_id TEXT NOT NULL,
  source_seq INTEGER NOT NULL,
  engines_json TEXT NOT NULL,
  worker_thread_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'adopted', 'discarded')),
  winner_thread_id TEXT,
  dedup_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE engine_circuits (
  engine TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('closed', 'open', 'half_open')),
  consecutive_quota_errors INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  cooldown_until INTEGER,
  last_error TEXT
);

CREATE TABLE failover_suggestions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  failed_engine TEXT NOT NULL,
  suggested_engine TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'dismissed')),
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE btw_chips (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  engine TEXT,
  status TEXT,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_btw_chips_thread_ord ON btw_chips(thread_id, ordinal);

CREATE TABLE pending_worker_launches (
  worker_thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_branch TEXT,
  base_remote_ref TEXT,
  from_commit TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('queued', 'untrusted_approval')),
  permission_id TEXT,
  btw_meta_json TEXT,
  created_at INTEGER NOT NULL
);

-- 11. Media Artifacts Metadata (Binary bytes live in <dataDir>/media/<ab>/<sha256>)
CREATE TABLE media_artifacts (
  id TEXT PRIMARY KEY,                                  -- ULID
  project_id TEXT REFERENCES projects(id),              -- NULL for unfiled @chats
  repo_id TEXT REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('turn', 'repository_verification', 'workspace_verification')),
  source_id TEXT NOT NULL,                              -- turn_id or verification run_id
  command_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
  relative_path TEXT NOT NULL,
  label TEXT,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  availability TEXT NOT NULL DEFAULT 'available' CHECK (availability IN ('available', 'evicted')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_media_artifacts_thread_created ON media_artifacts(thread_id, created_at DESC);
CREATE INDEX idx_media_artifacts_source ON media_artifacts(source_kind, source_id, created_at ASC);
CREATE INDEX idx_media_artifacts_sha256_avail ON media_artifacts(sha256, availability);
```

ツール出力の新規 Blob は 256 KiB までとし、超過時は元のバイト数・SHA-256 と先頭・末尾を JSON に保存する。検証ログ、preamble、Arena のスナップショットは対象外。アーカイブの最終更新から 7 日超またはスレッド自身・現在所属する Project・Arena のいずれかのゴミ箱期限後、進行中のターンがなければ出力参照を最大 500 件ずつ解除する。要約とイベントは保持し、履歴と fork は欠損した Blob を参照しない。共有参照が残る本体は保持する。新規 DB は増分回収を有効にし、アイドル時に対応 DB のみ最大 128 ページずつ回収する。

アーカイブ時に active セッションを closed にする。アイドル解放では再開用に保持する。Worktree の残骸は必要なチェックポイント成功後、稼働のない管理下の未登録ディレクトリに限って撤去する。管理ルートは設定済みの `worktreesRoot` を使う。Git の登録を確認した後、直下の `.git` が存在しない場合のみ撤去する。別リポジトリを指す可能性があるため、通常ファイルも拒否する。

#### モデルごとの Routing 実績

DB v24 は `routing_outcomes` に `actual_model`、`actual_effort`（どちらも `TEXT`、不明なら `NULL`）と `review_reject_count`（`INTEGER NOT NULL DEFAULT 0`）を追加する。テーブルは再構築せず、既存の行と、これらの項目がない旧形式の `RoutingOutcomeRecorded` は「モデル不明、差し戻し 0 回」として読む。

DB v24 は `turns` にも、ターンを動かした経路として `execution_engine`、`execution_model`、`execution_effort`（いずれも `TEXT`）を追加する。`TurnRequested` でスレッドの設定を記録し、`TurnDispatched` で実際のセッションの値に確定する。その後にエンジンを切り替えても変わらない。既存の行と、経路のない旧形式のイベントでは `NULL` のまま残す。

* `actual_model` には、検証対象のターン（不明ならスレッド全体）の最新の完了済み返信で使われたモデルを記録する。その返信で特定できない場合や、モデルの系統が実行エンジンと合わない場合は、ターンの `execution_model` を使う。Antigravity は複数の提供元のモデルを動かせるため、系統が違っても返信のモデルをそのまま記録する。
* `family` は `actual_model` から求める。例えば Antigravity で `claude-opus-5-6` が動いた場合は `anthropic` になる。モデルが不明なら `engine` から求める。
* `engine` と `actual_effort` には、ターンの `execution_engine` と `execution_effort` を使う。検証中にエンジンを切り替えても、実際に動いたエンジンの実績になる。
* ターンに経路の記録がない場合は、スレッドの現在のエンジンを `engine` とし、モデルと effort は Routing の指定、スレッドの指定の順に使う。Routing のエンジンが現在のエンジンと異なる場合、Routing の指定は使わない。
* `review_reject_count` は差し戻されたツリーを重複なく数える。検証後の差し戻しは最新の検証行にも反映する。
* `source=review` は対象 Worker とサイクルごとに初回合否・最終判定・対象ツリーを保存する。修正と再レビューは同じ行を更新し、承認後の新しい指示で次のサイクルに進む。検証結果は両方とも `NULL` とし、検証率と推薦は検証行（旧形式を含む）から計算する。アーカイブだけでは実績を作らない。

実績スコアは差し戻し 1 回につき 0.08、最大 3 回分を減点する。同じプロファイルに複数のモデルが記録されている場合、推薦の計算には、そのプロファイルのエンジンで最後に動いたモデルの実績だけを使う。別エンジンへ引き継いだ実績は、同じモデルが動いた場合も含めて、標本にも最新モデルの判定にも数えない。同時刻の実績は ID の降順で並べる。使用中のプロファイルのモデルが切り替わった直後は、必要な標本数がたまるまで推薦を出さない。

推薦の Decision には、比較した 2 つのプロファイルの最新モデルを `currentActualModel` と `recommendedActualModel` として記録する（記録がなければ `null`）。新しい実績でどちらかの最新モデルが変わると、同じプロジェクトとスロットの保留中の推薦を `superseded` にする。モデルが一致しない推薦の適用は `INVALID_STATE` で拒否し、却下は許可する。この 2 項目がない旧形式の推薦は、モデル不明として比較する。

軽作業用の `chore` は `slot` の値として記録し、`implement` と `implement_hard` の実績には含めない。
UI の調整は `visual`、性能改善は `perf` として集計する。`perf` で実装用のプロファイルに切り替わった場合も、実績のスロットは `perf` のままにする。

#### Project の依頼と人間の発話

スキーマ v28 では `work_requests`（主キー `id`）と `coordinator_prompt_intakes`（主キー `user_message_id`）に `project_id` と `data_json` を保存する。両表に Project の索引を置く。v1 の `WorkRequestUpserted` と `CoordinatorPromptIntakeUpserted` を元の操作と同じトランザクションで確定する。既存イベントの変換は不要。人間が Coordinator に `SendPrompt` を送ると、ターンと発話の ID を記録する。`targetWorkRequestId` があれば、その依頼に紐付け、必要に応じて再開し、返信待ちを解除する。指定がない発話は紐付けまたは `chat_only` の確定まで `unrouted` とする。背景通知の受付行は作らない。

未整理の発話を後から紐付けた場合、受付時刻が返信待ちの開始時刻より後なら、その依頼の返信待ちを解除する。同時刻の場合は、待機を設定したターン（`requestedInTurnId`）と発話のターンが同じスレッドにあれば、ターンの順序で判定する。順序が不明なら待機を維持する。

各依頼はタイトル、起点と報告の参照、Worker・計画・Arena の ID、待機条件、残作業（`next`）、版、時刻を持つ。タイトルと null 以外の残作業は各 1〜160 文字の 1 行に収める。完了は `closure` のみに記録し、時刻、主体、任意の要約、直近の人間の発話 ID を保存する。PR 待ちは購読 ID と実行世代の両方を追う。同一リポジトリ・同一番号の PR を再監視すると、その PR を待つ開いている全依頼の世代を付け替える。

Project スナップショットは ID 別の `workRequests` を含む。関連する事実の変化も `workRequest.upserted` 差分で届ける。どちらもサーバーが同じ事実から `derivedStatus`、`statusReason`、`subStatus`、`canClose`、`closeBlockers`、`closedSinceLastUserPrompt` を導出する。上から最初に該当した行を採用する。

| 状態 | 条件 |
| --- | --- |
| `closed` | 終了記録がある。 |
| `waiting_on_user` | 承認、作業を止めている判断、Compare の選択、返信、停止した Worker への対応が必要。Coordinator が失敗・中断し、自動で進む手段がないときは `stopped`。 |
| `running` | 関連作業、検証、計画ノード、Coordinator ターンが稼働中、または Coordinator を起こす未配達通知がある。 |
| `waiting` | PR 監視、Worker の空き待ち、リマインダー、次の手順のいずれかを待つ。 |

Worker が `blocked`、`failed`、`needs_input` になった場合、該当する起動通知が配達待ち（`pending` かつ `wakes`）の間と、配達先の Coordinator ターンが処理している間は `running` とする。処理後も解消しなければ `waiting_on_user` に移る。自動生成された個別の質問は処理中も終了を妨げる。別の承認や人間への判断依頼がある場合は、そちらを優先する。

計画 ID または参加 Worker で紐付く `IntegrationTrain` と、計画配下を含む Worker の `WorkspaceVerificationRun` は、キュー待ち・実行中とも検証中として扱い、終了を拒否する。統合結果の採用判断は `sourceRefId` で対象の `IntegrationTrain` と照合する。採用判断や検証の承認が未決なら `waiting_on_user` とし、終了を拒否する。

両者とも、稼働中・キュー待ちの作業、検証、有効な監視、未決の権限要求・特権操作・入力要求・判断、稼働中・未選択の Arena がある間は閉じられない。Worker が `finish` を報告した後も、所属 Worker に `requested`・`dispatched`・`streaming` のターンが残る間は終了を拒否する。履歴件数を制限したスナップショットでも同じ条件を使う。`canClose` は人間の操作可否を表す。Coordinator はさらに `next` を消す必要がある。local と full のクライアントは `projectId` と `workRequestId` を指定して `CloseWorkRequest` または `ReopenWorkRequest` を送れる。supervisor には許可しない。手動終了時は残作業を保持する。終了を拒否した場合は具体的な `closeBlockers` を返す。

有効な世代の GitHub 単発監視で `MERGED` を観測すると、状態変更の通知を無効にしていても、同じ Project で PR URL が一致する Worker に `PullRequestMerged` v1 を記録する。アーカイブ時にこの事実または信頼済みの明示結果を使って Task をマージ済みにする。ローカルブランチの保持は引き続きローカルの採用状況で判定する。

### 3.2 `journal.db`（進行中ストリームの一時退避）

```sql
CREATE TABLE inflight_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

---

## 4. 不可視 Git Checkpoint Ref と競合検知

1. 一時 Index による非破壊スナップショット
   * ターンの開始時および終了時に、OS 一時ファイル `TMP_INDEX` に現在の index をコピー（または初期化）し、`GIT_INDEX_FILE=$TMP_INDEX git add -A && GIT_INDEX_FILE=$TMP_INDEX git write-tree` で未追跡・未コミット変更をすべて含む tree SHA を生成する。
   * `git commit-tree <tree> -p <HEAD>` でコミットオブジェクトを作り、`git update-ref refs/anyprojects/checkpoints/<threadId>/<turnId> <commit>` に記録した後、`TMP_INDEX` を削除する。ユーザーの作業ツリーも実際の `.git/index` も一切汚れない。
2. 共有 `.git` の排他制御
   * `worktree add/remove`、`branch` 作成、`update-ref`、`fetch`、`gc` は必ず `repoId` 単位の `Semaphore(1)` を取得して直列実行する。
   * 管理下リポジトリには `git config gc.auto 0` を設定し、全スレッドが `idle` の時間帯にのみアプリ主導でメンテナンスを行う。
   * Worktree ブランチ名は Arena 衝突を避けるため `ap/<slug>-<shortThreadId>` 形式とする。
3. 効率的な未コミット込み競合検知
   * ある Worker のターンが終了して新しい `end_checkpoint_ref` が生成された際、まず `git diff --name-only <base_commit>...<end_checkpoint_ref>` で変更ファイル集合 `F_i` を計算してメモリキャッシュする。
   * 他に稼働中またはレビュー待ちの Worker `j` のうち、`F_i ∩ F_j ≠ ∅` となるペアに対してのみ `git merge-tree --write-tree <checkpoint_i> <checkpoint_j>` を実行し、終了コード非0の場合に競合ファイル一覧を抽出して `ConflictDetected` イベントを発行する。

---

Git の `reviewOf` は対象の停止を確認し、起動前に作業ツリーまたはチェックポイントからコミットとツリーを確定する。未コミットの変更も取り込み、両方の SHA をルーティング情報に保存する。再起動後も含め、待機からの昇格時に再解決する。ベースブランチへの暗黙の切り替えは禁止する。Coordinator のターン開始時はリポジトリをロックし、変更のない管理下の detached 作業ツリーを更新する。ローカルの origin 追跡参照をローカルブランチより優先する。

## 5. `coordinator_inbox` と Turn Scheduler の動作規則

| Coordinator の現在状態 | 到着イベント | スケジューラの動作 |
| :--- | :--- | :--- |
| `idle` | `wakes = 0` の通知（`/btw` 等） | `pending` として保存するのみ。ターンは起動しない |
| `idle` | `wakes = 1` の Worker / System 通知 | 先着から500ms（兄弟実装 Worker が稼働中の通常完了だけは最大10秒、最後の兄弟停止時に即配送）で、trusted の起床通知がある場合のみ trusted 項目をまとめる。外部の untrusted 項目は隔離トリアージに送り、主 Coordinator にはポインタも渡さない（連続する同一 `ref_id` の通知は最新 `ref_rev` に畳み込む） |
| `idle` | ユーザー発話 | デバウンスなしで即座に `trusted` な `pending` 項目のみをマージしてターン起動（`untrusted` 項目は信頼済みユーザーターンへ混在させず、保留する） |
| `running` (`trigger_kind != 'user'`) | ユーザー発話 | 現ターンを `session/cancel` し、そのターンで配送中だった inbox 項目をすべて `pending` に戻した上で、`trusted` な `pending` 項目のみをマージしユーザー発話を末尾に置いた統合プロンプト（「まずユーザーの発話に回答せよ」と明示）で即座に新ターンを起動（`untrusted` 項目は信頼済みユーザーターンへ混在させず保留する。待機中に daemon が drain へ入った場合はターンを開始せずキューへ保留） |
| `running` (`trigger_kind == 'user'`) | ユーザー発話 | 1件を永続化して即時に受領を返し、正常完了後にだけ自動送信する。 |
| `running`（任意） | Worker / System 通知 | `pending` に積む。さらにそのターン中に Coordinator が任意の MCP ツールを呼んだ際、レスポンス JSON の `_pendingNotifications` フィールドにポインタ要約を相乗りさせて次ターンを待たずに認知させる |

### 暴走防止ガード
* `projects.max_autonomous_turns`（`maxAutonomousTurns`）の既定値は `0`（無制限）。Project Settings で 1〜100 ターンの上限を設定できる。ユーザー発話を挟まない連続した `inbox`・`subscription` ターンの合計が上限に達すると、自動起動を一時停止して UI で継続の確認を求める。
* `running` 状態の Worker 数が `projects.max_concurrent_workers`（既定 4）に達している場合、新規 `spawn_worker` / `/btw` は `status = 'queued'` で待機し、空きが出た順に Outbox から起動する。

## 6. Arena プレビューの配信

`WsGateway` は認証済みでプロジェクトを購読中の接続から Arena ID を受け取り、現在のプロジェクトで進行中・選択待ちの比較に所属する Worker、リポジトリと Worktree を再確認する。パスや起動コマンドはクライアントから受け取らない。

* リモート接続（モバイルを含む）では `openVerifiedFile` で検査し、既存の WebSocket で HTML を `srcdoc`、画像・動画・音声・3D モデルを `dataUrl`、Markdown・Mermaid 図・CSV/TSV 表・構造化データを UTF-8 検証済み `text` として返す。HTML 内の相対参照 CSS・JS・画像・`<video>`・`<audio>`・`<source>` を埋め込み、CSP（`media-src data: blob:` を含む）で外部通信を遮断する。候補ごとに 2 MiB（テキスト系は 512 KiB、Mermaid 図は 256 KiB）、応答全体で 6 MiB を上限とし、超過時は `too-large` を返す。追加ポートは開かない。以下の HTTP 配信はローカル専用。

* ローカル接続の `ArenaPreviewSession` は接続ごとに最大1つ。HTTP 配信が必要な成果物（HTML・画像・動画・音声・3D モデル）が見つかった場合のみ 127.0.0.1 の動的ポートを使い、案ごとに128ビットのランダム値を含む `<hex>.localhost` を割り当てる（全案がテキスト系または利用不可の場合はポートを開かずに直接返す）。ゲートウェイの購読先変更、置き換え、解放、比較の終了、Worktree の変更、切断、サーバー停止時に破棄する。URL はイベント、SQLite、Outbox、投影状態に含めない。
* 探索順は、(1) 静的 HTML・ビルド（`preview.html`・`preview/index.html`・`dist/`・`build/`・`out/`・`storybook-static/`・`apps/web/dist/`・`web/dist/` の `index.html`）、(2) 画像・SVG（`preview.{png,webp,jpg,jpeg,gif,avif,svg}` および `preview/` 配下）、(3) 動画（`preview.{mp4,webm,mov}` および `preview/` 配下）、(4) 音声（`preview.{mp3,wav,flac,ogg,opus,m4a,aac,aiff,aif,weba}` および `preview/` 配下）、(5) 3D モデル（`preview.{glb,gltf}` および `preview/` 配下；`.glb` は `glTF` マジック、`.gltf` は UTF-8 JSON オブジェクトを検証）、(6) Mermaid 図（`preview.{mmd,mermaid}`・`preview/{preview,diagram}.mmd`）、(7) Markdown（`preview.md`・`preview/{index,README}.md`）、(8) 表（`preview.{csv,tsv}` および `preview/` 配下）、(9) 構造化データ・テキスト（`preview.{json,yaml,yml,toml,xml,sql,txt}` および `preview/` 配下）、(10) ルートの `index.html`。ビルド前のソースを参照する HTML や NUL バイト・不正 UTF-8 を含むテキストはスキップする。サーバーは[探索対象、許可する拡張子、静的アセットの制限](../apps/server/src/ws/arena-preview.ts#L12-L179)を定め、[要求されたパスを検査する](../apps/server/src/ws/arena-preview.ts#L472-L486)。
* 許可された Host に対する GET と HEAD だけを処理する。正規パス、ファイル種別、リンクとサイズを検査し、隠しパス、`node_modules`、シンボリックリンク・ハードリンクなどは配信しない。非 HTML 応答には `Accept-Ranges: bytes` を付与し、`If-None-Match`（`304`）判定後に単一バイト範囲の HTTP `Range`（`206 Partial Content` / 不正範囲 `416`）を同一 `FileHandle` からストリーム配信する。上限は HTML が 2 MiB、テキスト系プレビューが 512 KiB（Mermaid 図は 256 KiB）、動画・音声が 100 MiB、`.glb` が 32 MiB、その他の静的アセットが 12 MiB。ルート直下のエントリファイルには静的アセットの追加制限を適用し、`package.json` やソースコードを遮断する。`.gltf` のみ同階層の `.bin` と画像テクスチャの参照を許可する。
* HTTP の CSP とブラウザの iframe sandbox でスクリプトの実行範囲を制限する。HTML 応答は `sandbox allow-scripts` と同一オリジン限定の `media-src`/`img-src`/`connect-src` を付与し、非 HTML 応答（SVG・メディア等）はスクリプトを許さない `sandbox` + `default-src 'none'` を付与する。HTML 以外のプレビュー種別は `<iframe>` を使わず SolidJS DOM（3D は遅延ロードの Three.js キャンバス）で直接描画する。ユーザーが手で指定するローカルアプリには iframe 側の制約を適用し、この配信サーバーは経由しない。

---

## 7. Media Artifact CAS と成果物メディア配信

Worker の生成メディアおよび独立検証（Playwright 等）のスクリーンショット・録画を、一時領域（Verification Sandbox や整理対象の Worktree）の寿命から切り離して安全に保持・配信する。Pure Orchestrator 不変条件を守るため、ファイル検証・ハッシュ計算・容量予約・変換はすべて Runtime / Effect 層で実行し、Orchestrator には純粋なメタデータイベント（`MediaArtifactsRecorded` / `MediaArtifactsEvicted`）のみを渡す。

1. TOCTOU・ハードリンク・Confused Deputy を防ぐ単一 `fd` 取り込み
   * ルート（Worktree / Workspace / `realWorkspaceDir`）を正規化し、走査時はシンボリックリンクディレクトリを一切辿らない（最大深さ 8・最大 2,000 エントリ・走査 5 秒上限）。
   * [arena-preview.ts](../apps/server/src/ws/arena-preview.ts#L488-L511) と共通の `openVerifiedArtifact` 手順（`open` 前 `realpath` 一致 → `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` → `handle.stat()` による通常ファイル・サイズ上限・`nlink === 1` ハードリンク拒否 → `lstat` との `dev / ino` および `open` 後 `realpath` 再照合）を必須とする。
   * パスの再 `open` を禁止し、検証済みの同一 `FileHandle` からストリーム読み取りを行いながら Magic Bytes による MIME 検証・画像寸法検査（上限 `64 MP`）・SHA-256 算出・`<dataDir>/media/staging/<ulid>.tmp`（`0600`）への書き込みを1パスで行い、`stat.size` 不一致時は破棄する。
   * v1 許可 MIME: 画像 `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`（15 MiB / 件）、動画 `video/mp4`, `video/webm`, `video/quicktime`（100 MiB / 件）、音声 `audio/mpeg`, `audio/wav`（RIFF/RF64）, `audio/ogg`（Ogg/Opus）, `audio/mp4`, `audio/flac`, `audio/aac`（ADTS/ADIF）, `audio/aiff`（AIFF/AIFC）, `audio/webm`（`.weba`）（100 MiB / 件）。`blob:` URL 上で HTTP CSP が効かない `image/svg+xml` は v1 対象外（テキスト Diff および `<img>` Data URL プレビュー維持）とする。1 ターンまたは 1 検証 Run あたり最大 20 件・全種別合計 250 MiB までとする。
   * 直接ファイルプレビュー（`direct-file-preview.ts`）はリポジトリおよび Worktree に加え、`<dataDir>/workspaces/<projectId>/<threadId>`・`<dataDir>/chats/<threadId>/workspace`・`<dataDir>/projects/<projectId>/{workspace,workers/<threadId>}` を対象スレッドの所属・非表示状態・`resolveThreadTrustLevel`（`untrusted` 伝播）を検証した上で解決し、非存在・他プロジェクト・非表示スロットは fail-closed で拒否する。
2. CAS 状態遷移・事前容量予約・GC
   * `sha256` 単位の In-Memory Lease を保持したまま `fsync` 後に `<dataDir>/media/<sha256[0..2]>/<sha256>`（ファイル `0600`、親ディレクトリ `0700`）へ原子的 `rename` し、`event_log` と `media_artifacts` への記録完了後に Lease を解放する（`staging -> published -> referenced -> evicted`）。
   * 総容量上限（既定 5 GiB、派生キャッシュ込み）およびディスク空き容量下限（2 GiB）を事前予約で強制する。上限超過時は Lease 非保持かつアクティブ配信中でない古い動画から `MediaArtifactsEvicted` イベントで `availability = 'evicted'` を確定させた後に `unlink` する（削除直前に同一ロック内で `availability = 'available'` の残存参照数 0 を再確認する）。
   * `Changes` タブのバイナリ画像・動画比較は `event_log` や `media_artifacts` を汚さず、Diff 算出時の Git スナップショット（`baseCommit` と `diffTargetRef` / `liveSnapshot.treeSha`）から解決した `beforeBlobOid` / `afterBlobOid` をサーバー内部の短命 In-Memory Capability に束縛し、`git cat-file -s` 検査後に `git cat-file blob <oid>` から直接ストリーム配信する。
3. トランスポート強制分離（Direct HTTP `Range` vs `ap-e2ee-v1` チャンク）
   * サーバーは WS 接続登録時にクライアント変更不能な `deliveryTransport: "local" | "direct_remote" | "e2ee"` を記録する。**`deliveryTransport === "e2ee"` の接続に対する `media.issueTicket`（平文 HTTP チケット発行）はサーバー側で常に拒否**する。
   * Direct HTTP（`local` / `direct_remote`）: `WsGateway` の HTTP ハンドラ先頭で `GET` / `HEAD /media/:targetId` のみを既存 `authenticateRequest` より前に分岐し、起動ごと生成の 256-bit 鍵による短命（5分）HMAC チケット（`principal: { kind: "local", bootEpoch } | { kind: "remote", deviceId }`, `targetKind`, `targetId`, `sha256`, `exp`）を定数時間検証する。`local` チケットは `classifyConnection(req).kind === "local"`（プロキシヘッダ・非ループバック `Host` なし）でない限り拒否し、URL は Electron `file://` でも解決できるよう接続中の WS エンドポイント origin から絶対 URL で組み立てる。単一 `Range`（`206 Partial Content` / 不正範囲 `416`）を返し、リクエストごとに対象デバイスの有効性と Project / Chat の非表示状態（`!isHidden`）を再検査する。進行中の HTTP ストリームは `deviceId`・`projectId` 別に追跡し、端末失効（`disconnectDevice`）・Archive/Trash 非表示化・デーモン終了時に即座に `destroy()` する。応答には `X-Content-Type-Options: nosniff`、`Content-Security-Policy: default-src 'none'; img-src 'self'; media-src 'self'; sandbox`、`Referrer-Policy: no-referrer`、`Cache-Control: private, no-store` を付与する。
   * E2EE チャンク転送（`e2ee`）: `ap-e2ee-v1` 暗号化チャネル上の `media.open` / `media.readChunk` / `media.close` で配信する。[gateway.ts](../apps/server/src/ws/gateway.ts#L111) の `64 KiB` バックプレッシャー閾値を圧迫して会話ストリームを遅延させないよう、サーバー側で 1 チャンクの生バイト長を `24〜32 KiB`・1 接続あたり in-flight 1 件に制限し、`ws.bufferedAmount > 32 KiB` の間は会話デルタ・権限要求・失効通知を優先する。
4. OS サンドボックス隔離 `ffmpeg` オンデマンド変換（iOS WebM 互換）
   * iOS `WKWebView` クライアントが `video/webm` に対して `preferMp4: true` を要求した場合のみ、ホストのログインシェル PATH 上の `ffmpeg` を専用最小 `sandbox-exec` プロファイル（`(deny network*)`、読み取りは入力 CAS 1ファイルと実行に必要なシステムライブラリのみ、`<dataDir>` とユーザー `$HOME` 拒否、書き込みは専用一時出力先のみ）＋ `process-shim` で起動する。
   * 引数は `-nostdin -protocol_whitelist file,pipe -f matroska -map 0:v:0 -map 0:a:0? -dn -sn` に固定し、同一 `sha256` の single-flight・`Semaphore(1)`・待機キュー上限 2 件・60 秒タイムアウト・最大再生時間 10 分・出力上限 48 MiB を強制し、正常終了後に `<dataDir>/media-cache/<sha256>.h264.mp4` へ原子的 `rename` する。`sandbox-exec` または `ffmpeg` 不在時はエラーにせず `transcode_unavailable` を返す。

## チャットの HTML 保存と回収

DB v18 は `html_artifacts` に `id`, `project_id`, `thread_id`, `turn_id`, `ordinal`, `title`, `byte_length`, `sha256`, `untrusted`, `created_at` を保存する。`HtmlArtifactPresented` v1 はメタデータのみを記録する。履歴・再生・`/fork` は順序とメタデータを復元する。`MoveChat` で `project_id` を同時更新し、未所属は `@chats` を使う。スレッドとターンの削除は外部キーで連鎖する。

DB v19 は `ensureColumns` で `kind`（既存行は `html`）、`surface_id`、`revision`、`schema_json`、`submitted_revision` を追加する。`surface_id` がある行にはスレッド・画面・版の部分一意索引を付ける。採番、合算上限の確認、スキーマ保存と互換値の引き継ぎは同じトランザクションで行う。

`surface_drafts` の主キーは `(thread_id, surface_id)`。初回保存は期待版 0 で挿入し、更新は `base_revision` と `draft_version` の両方が一致したときに限る。競合時は `CONFLICT` と最新の下書きを返す。新版では ID と型が一致し、新制約を満たす値だけを残し、残りには有効な既定値を使う。`MoveChat` は両テーブルの所属を更新する。HTML 本文・スキーマ・下書きはイベントとスナップショットから除く。確定後の発話は通常の `MessageStarted` に記録し、`TurnRequested.surfaceSubmission` は画面 ID と版だけで送信済み状態を復元する。

本文は `<dataDir>/html-artifacts/<先頭2桁>/<sha256>` に保存する。ディレクトリは `0700`、ファイルは `0600`。ハッシュ単位で一時ファイルへの書き込み、同期、リネームから DB 確定までを直列化する。読み取り時はリンクを拒否し長さと SHA-256 を照合する。添付と同じ5分間隔でロック内で参照を再確認し、孤立した本文と1時間以上前の一時ファイルを回収する。

## 発話の添付と回収

DB v15 で `messages.attachments_json` と `prompt_attachments` を追加する。後者はアップロードごとの ID、プロジェクト、スレッド、メタデータ、ハッシュ、サイズ、更新時刻を保持する。チャットを移動すると送信済み添付の所属も移る。既存発話は添付なしとして復元する。`TurnRequested.userMessage` と `MessageStarted.item` でメタデータだけを記録し、履歴再構築でも保持する。

本体は `<dataDir>/attachments/blobs/<先頭2桁>/<sha256>` に 0600 で原子的に保存し、読み取り時にハッシュを検査する。検査後にファイル識別子、時刻、サイズが変化した場合は再検査する。登録上限は 1 万件、論理サイズ合計 2 GiB。起動時と 5 分ごとに、24 時間以上経過した未参照の登録を回収する。同じハッシュの登録が残っている本体は保持する。読み取り専用コピーは登録ごとに 1 個、合計最大 2 GiB とし、登録消失時または作成から 24 時間経過後に回収する。進行中のターンがあるスレッドでは期限による回収を延期する。

`POST /api/attachments?projectId=…&threadId=…&filename=…&mimeType=…` は生のファイルを受信し、確定したメタデータを返す。同じパスの GET は projectId、threadId、id で取得する。既存のローカルトークンまたは full 端末の認証が必要。配信時は nosniff と sandbox CSP を適用し、一般ファイルには attachment を指定する。

## PR レビューガイドの保存と差分

DB v16 で `main.db` に `pr_review_guides` を追加する。主キーは `(repo_id, repo_slug, pr_number)`。ホストを含む小文字の slug と `project_id` で対象を照合する。成功した本文と生成時の SHA、試行 ID、生成日時を、進行中または直近の失敗・中断の情報と分けて保持する。`attempt_status = 'generating'` かつ `attempt_id` が一致する成功だけが本文を置換する。起動時に生成中の行は `interrupted` として復旧し、再送しない。ガイドは専用テーブルで管理し、`event_log`、Outbox、Journal、スレッドの履歴には記録しない。

登録済み PR と origin を照合し、`gh pr view` でメタデータを取得する。リポジトリの共通 Git ディレクトリ単位で排他し、`refs/anyprojects/review-guides/` に base と PR head を取得する。SHA が変化した場合の取り直しは1回まで。共通祖先がない場合や一覧を確定できない場合は `diff_unavailable` とする。差分の範囲は `mergeBaseSha..headSha` で、同一のリネーム検出条件で `--name-status -z` の全件に `--numstat -z` の行数を対応付ける。`changedFiles` との不一致は `countMismatch` で通知する。

`outline` は照合済みの ref から計算し、`guide_json` に保存しない。エンジン確認より先に差分を取得するため、非対応環境でも変更ファイルを表示できる。鮮度の問い合わせは PR ごとに60秒間まとめ、head SHA、merge base SHA、base ブランチ名で比較する。確認できなければ `unknown` を返す。個別パッチは保存したガイドの SHA と一覧にあるパスに限定する。

### 背景ターンの通知と起床予算

Coordinator は背景ターン中に `resolve_turn` で `silent` または `briefing` を宣言できる。宣言は実行を終了しない。完了・失敗・中断イベント v2 は最終判定、要約、理由を記録する。ユーザー入力は対象外（null）。未解決の承認や質問は interrupt、未宣言・信頼できない入力・提案・ユーザー入力による割込みを除く異常終了は最低 briefing とする。旧イベントには判定を補わない。`turns.attention_json` は宣言・判定・監査情報を、`coordinator_inbox.trigger_json` は集約元と受信時刻を保存する。

新規 Cron の `onlyWhenChanged` は既定で有効。既存設定では省略時に無効。プロジェクト状態と Git HEAD のダイジェストが同じならスロットだけ更新する。GitHub は本人の PR コメントと、同じブランチで新しい head を確認済みの古い CI 失敗を除外し、同じ原因のコメントを90秒、失敗を120秒集約する。成功・実行中の CI も head 判定に含める。PR 作成はコメントと分け、集約元の ID を保存する。信頼できないイベントは保留を維持する。停止・削除後の定期購読は起床しない。背景 Worker の自動継続と中断時の報告済み使用量も予算に含める。

購読による起床はプロジェクトごとに同時1件、1時間3件、24時間10件、キャッシュを除く使用量が24時間で50,000トークンに達したら停止する。同じ原因は10分待つ。Worker の完了・質問と単発の PR 監視は対象外。進捗のない未宣言の完了・失敗・中断が同じ購読で2回続くと停止し、質問を1件作成する。ユーザー入力による中断は数えない。子 Worker の失敗や停止がなく、結果を宣言して正常終了した観測は成功とする。直近50件の背景ターンで2件の通知希望が集まると briefing への変更を提案し、採用時だけプロジェクトに適用する。見送り後は新たな希望だけを数える。

### 外部通知の隔離トリアージと再確認

Project ごとに非表示の読み取り専用 Chat 行でターン履歴を管理し、配送と実行開始を同時に記録する。毎回、空の一時ディレクトリで検証済みの同梱 Claude を起動する。ツール、MCP サーバー、権限トークン、Project の Context は渡さず、対話要求があれば終了する。ドレインや再起動で中断した項目は保留に戻す。隔離処理と Coordinator の再確認は定期購読と自律実行回数・背景予算を共有し、報告された未キャッシュ入力と出力を計上する。再確認を予約しても実行状態は維持し、待機中に限り起床する。

隔離処理は1回8件、入力は合計16,000文字以内とし、外部本文とテンプレートに別々の上限を設ける。Coordinator が Worker に設定した予約も背景予算に含め、人間の予約は除外する。購読変更の承認を推奨するのは無効化と削除だけとする。

隔離処理は受信時に検証して保存した参照を使い、同じチャンネルの通知も個別に抜粋を残す。購読の提案後に名前・設定・有効状態が変わると承認を拒否する。ポーリングのカーソル更新は競合に含めない。onlyWhenChanged を既定で有効にするのは cron の新規作成提案に限る。

有効な ignore は観察済みとする。briefing は低リスクの助言、エンジン利用不可は購読ごとに未解決の中リスク助言1件に集約し、要対応・形式不正は決裁が必要な Decision にする。どちらも証拠を untrusted とし、推奨選択肢は設定しない。所有者が引き継ぐと、検証済み参照と本人のメモだけを送る。外部本文とモデルが作った見出しは Coordinator の入力や Shared Context に含めない。

自動修復が無効でも、実行中の計画または本文のある目標があれば、直近のユーザー発話から Worker ごとに最大1回修復できる。信頼、チェックポイント、検証に関する既存の制限を維持し、再失敗は人間の判断に委ねる。push やマージの権限は与えない。

## スレッドごとの次回送信と起動状態

スキーマ v29 は `threads` に NULL 許容の `queued_prompt_json` と `startup_json` を追加する。v1 の `ThreadNextPromptChanged` と `ThreadStartupChanged` を記録し、値が null なら投影を消す。アーカイブとゴミ箱への移動でも消去する。

Worker・Chat・Coordinator の人間による通常発話は1件だけ予約できる。実行枠待ちの Worker も対象とする。Coordinator の自律ターンには既存の中断と Inbox 再配送を優先する。予約は `waiting` で保存し、正常完了時に `ready`、中断・失敗時に `held` とする。再起動で中断した場合も `held` を自動送信しない。枠や書き込みロックの解放後に再評価し、予約 ID の照合、消費、次の `TurnRequested` を直列キュー内で一括確定する。Coordinator は信頼済みの未配送通知だけを統合し、返信先を発話受付に引き継ぐ。`session/prompt` は再試行しない。

自動送信が `THREAD_BUSY` で待たされた場合は `ready` を維持する。それ以外のエラーは警告に記録し、予約 ID が一致する `ready` の予約を `held` に戻す。Coordinator は待機中の Inbox を再評価する。自律ターン中に保留した予約を「今すぐ送信」すると、自律ターンを中断して Inbox を再配送し、人間への応答を優先する。Worker では `ready` の予約だけが `finish` の呼び出しを促す再通知を抑止する。

Worktree の作成に成功していれば、セットアップの非ゼロ終了を Coordinator に通知し、終了コードを記録して Worker の起動を続ける。リポジトリ不在、Worktree 作成失敗、エンジン起動失敗では起動を中止する。

## 終了したターンからの分岐と Worktree の初期ファイル

`ForkThread` は `fromTurnId` と従来の `fromSeq` のいずれかを受け取る。ターンを指定すると、サーバーは同じプロジェクトとスレッドに属することを確認し、`TurnCompleted`、`TurnFailed`、`TurnInterrupted` の終端イベントの `event_log.seq` を `forkFromSeq` に保存する。実行中のターンや終端イベントのないターンは拒否する。新しい Worker はこの位置までの会話を復元する。Git では終了時、開始時、指定位置以前の順に Checkpoint を探し、基点を特定できなければ分岐を拒否する。元スレッドの履歴、Evidence、ReviewVerdict、WorkRequest は書き換えない。

`Project.worktreeCopyPaths` の正本は SQLite の `projects.worktree_copy_paths`。既存 DB には列を追加し、初期値を空配列にする。リポジトリから設定や実行指示を取り込まない。各行の前後の空白を取り除き、空行と重複を除く。相対パスは最大32件、各256文字まで。絶対パス、制御文字、逆斜線、コロン、空の区間、`.`、`..`、`.git` は拒否する。

書き込み可能な Worktree の初回セットアップと未完了時の再試行では、初期状態の記録、コピー、設定済みスクリプトの実行の順に処理する。コピーだけの場合も生成物の指紋を記録し、未変更のものを Checkpoint から除外する。Coordinator、review、explore の読み取り専用 Worktree には複製しない。未信頼の起動（承認後も含む）では、配下の全階層で `.env*`、鍵ファイル、名前に `secret` や `credential` を含む項目などの秘密パスを除外する。信頼済みの起動では設定した `.env.local` も複製する。

既存の実ディレクトリには不足分だけを追加し、既存ファイルとリンクは上書きしない。新しいファイルやディレクトリは同じ親の一時領域で複製を終えてから、項目ごとに `rename` で原子的に配置する。通常ファイルは排他的に作成し、Copy-on-Write 非対応の環境では通常コピーを使う。新規ディレクトリは元の権限に所有者の読み書きと実行を加える。存在しないコピー元、特殊ファイル、Git 管理領域はスキップする。リンクは辿らず、複製した対象への相対リンクだけを再作成する。

搬入1回の上限は深さ64、50万エントリ、120秒。処理の区切りで期限を確認する。上限超過や I/O エラー時は一時領域を清掃し、セットアップを未完了のまま起動に失敗する。再試行時は中断で残った未追跡の一時領域を先に清掃し、配置済みの項目を保持して不足分を複製し直す。
