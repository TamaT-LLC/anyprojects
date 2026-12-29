[English](../subscriptions-and-remote.md) | 日本語

# 自動トリガー、外部要求の承認、リモートペアリングとデーモンのドレイン

## 機能の詳細

- 停止済みの単発 PR 監視があるときは `button[data-prune-stopped-watches]` で一括整理できる。確認を挟まず、未配達または処理中の通知がある監視・有効な監視・継続トリガーは残す。旧デーモンが整理に未対応の場合は更新を案内し、個別削除は行わない。
- 個別の削除、権限の取り消し、一時停止では確認ダイアログ（`button[data-confirm-action]`）が開く。キャンセルまたは Escape では対象に変更を加えない。

- `subscriptions-panel` はプロジェクトの自動トリガー（`github_pr`、`github_ci`、`slack`、`cron`）を `LeftSidebar`（`Subscriptions (enabled/total)`）と右ペインの `"Subscriptions"`（`Subs`）タブ（`SubscriptionsPanel`）の両方に表示する。作成、有効・無効の切り替え、`"Check now"`、削除、5項目の Cron 式のリアルタイム検証に対応する。

- 定常オペレーション整理（平日 9 時）とルーティング・モデル世代検診（月曜 10 時）は Cron の下書きを作る。local / full の利用者が名前・時刻・指示を編集して保存するまで実行されない。
- `one-shot-pr-watch` は Coordinator のツール `watch_github_pr` で作成した PR 監視。`SubscriptionsPanel` に `単発監視 PR #N` のバッジと状態（`[data-pr-watch-status="watching|completed|expired|stopped"]`）を表示する。`trusted` なので `UNTRUSTED` バッジは付かない。スイッチで監視を止められる。期限を過ぎた監視のスイッチは操作できない。
- `untrusted-approval-gate` は外部の自動トリガーによる承認要求（`trustLevel === "untrusted"`、`mcp_spawn_worker`／`mcp_fork_arena` を含む）を `"Permission Approval Tray"` の先頭に分け、`[data-untrusted-approval-gate]` の警告を目立たせる。`"Approve All Trusted (N)"` の一括承認からは除外し、必ず人が1件ずつ明示的に承認する。
- `remote-access-pairing` の「リモート接続」設定タブ（`RemoteAccessPanel`）は接続モード（`Local`／`Remote: Supervisor`／`Remote: Full`）、Tailscale Serve の状態と切り替え（ローカル限定）、`"Pair New Device"` のトークン発行機能を表示する。`Issued Pairing Token` は1度だけ表示され、`"Dismiss Token"` で閉じる。`"Paired Devices"` の一覧では `"Revoke"` が使える。
- `remote-auth-gate` はリモート WebSocket が `4401`（`remoteAuthRequired`）か `4403`（`remoteRevoked`）で閉じたとき、再接続を繰り返さず `RemotePairingGate` で `apd_...` トークンの入力を求める。`?token=` のクエリは `history.replaceState` で直ちに取り除き、値はメモリ内だけに保持する。
- `remote-supervisor-mode` は `isCommandAllowedForAuthContext`（`@anyprojects/contracts` が提供）で画面操作を制限する。`Remote: Supervisor` モードでは上部に `"Remote Supervisor — Read & Approve/Deny Only"` バーを表示し、無効な入力欄を隠す。履歴の閲覧と承認・拒否は引き続き利用できる。
- `daemon-drain-banner` は `SystemStatusBar` が `"Daemon Drain Banner"` を `daemonStatus.phase === "draining"` のときに表示する。残りの実行中ターン数（または `"Ready to restart (0 active turns)"`）と `"Cancel Drain"`、`"Force Interrupt Turns"` の操作が表示される。

## 利用者の操作手順

1. `LeftSidebar` で `"Connection Mode"` の表示（`Local`／`Remote: Supervisor`／`Remote: Full`）と `"Subscriptions (enabled/total)"` の欄を確認する。接続モードとサイドバーの項目を確認するときは `[data-connection-mode]`、`[data-sidebar-subscription]` を使う。
2. `"Inbox"` タブを `RightInspector` で開き、`[data-untrusted-approval-gate]` のカードを `"Permission Approval Tray"` の先頭で確認して `"Approve"` または `"Deny"` を押す。
3. 「設定と状態 → 自動トリガー」を開き、一覧表示、切り替え、手動確認、削除、作成（`+ Subscription`）を行う。
4. 「リモート接続」で Tailscale、ペアリング、登録済み端末、ホスト更新の操作を確認する。ネットワーク診断とペアリングフォームは個別に展開できる。

## 検証環境での操作手順

- 前提条件
  - `harness-server.mjs` の初期データは `sub-seed-github-pr`（`github_pr`、有効、`untrusted`）、`sub-seed-cron`（`cron`、無効、`trusted`）、`perm-untrusted-01`（`mcp_spawn_worker`、`trustLevel: "untrusted"`）、`device-seed-01`（`supervisor`）、`tailscaleStatus`（`installed: true, running: true`）、`daemonStatus`（`phase: "running"`）。
- シナリオ1: 外部要求に回答する
  1. 「受信トレイ」を開き、`[data-permission-card="perm-untrusted-01"]` に `[data-untrusted-approval-gate="true"]` が表示されることを確認する。
  2. `"Approve"` または `"Deny"` を押して、保留が解除され `"Recent Decisions"` に移ることを確認する。
- シナリオ2: 自動トリガーの作成・参照・更新・削除と手動確認
  1. 「設定と状態 → 自動トリガー」を開く。タブの識別子は `#tab-subs`。
  2. `"Create Subscription"` で `cron` を選び、名前、有効な5項目のスケジュール、依頼文を入力して送信する。
  3. 新しい設定が `SubscriptionsPanel` と `LeftSidebar` の両方に表示されることを確認する（`Subscriptions (2/3)`）。行と手動確認ボタンの識別には `[data-subscription-id]`、`[data-subscription-poll]` を使う。
- シナリオ3: リモートペアリングとデーモンのドレイン
  1. 「設定と状態 → リモート接続」を開く。パネルの識別には `section[data-remote-access-panel]` を使う。
  2. 「端末をペアリング」（`details.ap-pair`）を展開する。`"Pair New Device"` を送信し、`"Issued Pairing Token"` が一度だけ表示されて `"Dismiss Token"` で消えることを確認する。その後、追加した端末の登録解除を確定する。端末と解除ボタンの識別には `[data-paired-device-id]`、`[data-revoke-device]` を使う。
  3. `[aria-label="Begin Daemon Drain"]` を押して「新規作業の一時停止」を確定する。`"Daemon Drain Banner"` が表示され、入力欄が無効になることを確認したら `"Cancel Drain"` を押す。ドレイン状態は `[data-daemon-draining]` で確認する。

## 不変条件と注意点

- Bombadil の検査項目: `untrustedPermissionsAlwaysHaveGateCallout`、`localConnectionModeDisplayed`、`exercisesSubscriptionsPanel`、`exercisesRemotePairingAndDrain`、`exercisesUntrustedPermissionGate`。
- 生のトークンは永続化しない。`ws-client.ts` のペアリングトークン（`?token=` または `RemotePairingGate`）と、1回限りの `issuedDeviceToken`（`store.ts` 内）はメモリだけに保持し、`localStorage` や `sessionStorage` に書き込まない。
- 監督者の権限制御を統一する。`ws-client.ts`（`isClientFrameAllowedForAuthContext`）と `harness-server.mjs` はどちらも `REMOTE_COMMAND_ACCESS` を適用し、監督者セッションからの依頼送信と Tailscale・端末の設定変更を防ぐ。
