[English](../inspector-and-permissions.md) | 日本語

# 要対応と権限

初期状態は `#ap-right[hidden]`。ヘッダーの `[data-open-inbox]` で `#tab-inspector` を開く。作業を止めている承認待ちの件数が提案の件数より優先される。Worker の `[data-remind-disclosure]` と解決済み項目の `[data-recent-decisions-disclosure]` は初期状態で閉じる。

歯車から `#tab-context`、`#tab-tasks`、`#tab-subs`、`#tab-settings`、`#tab-remote` を選べる。プロジェクトに属さないチャットは設定とリモート接続のみ。自動トリガーの `[data-manual-subscription-disclosure]` を開いて手動で追加する。

## 承認トレイとデーモンの稼働情報

### 権限モードの変更

1. プロジェクト設定か Coordinator の入力欄でプロジェクトの既定値を指定する。Coordinator 自体は読み取り専用のまま。英語表示時の設定欄は `select[aria-label="Default tool execution permissions"]`。
2. Worker とチャットの会話で、通常の承認、Worktree 内の自動承認、許可されたすべてのツールの自動承認を選ぶ。プロジェクト既定に戻すと個別指定が解除される。モバイルでは選択欄の下に有効な既定値と説明があることを確認する。未所属のチャットは既定値を継承できない。英語表示時の会話別の設定欄は `select[aria-label="Tool execution permissions"]`。
3. 切断中、監督者モード、チャットの作成前は選択欄が無効になる。読み取り専用の会話では非表示になる。外部の自動トリガーなど、信頼できないターンの権限は自動承認で拡大しない。

### 機能の詳細

- 各カードには依頼された操作と入力、依頼元、会話が表示される。「ツールの詳細」で実際のツールを確認できる。「一括操作」では信頼済みの承認と外部要求を区別する。「すべて拒否」は両方を対象にする。
- 特権要求では承認カードと Decision の `[data-privileged-review]` にバッジ、入力全文、個別承認と開始後の強制停止に関する注意を表示する。監督者では承認が無効で理由が表示され、承認トレイから拒否できる。自動承認への切り替えは表示しない。Compare と一括操作の `[data-privileged-excluded]` で除外件数を確認する。一括拒否には特権要求も含む。

- `perm-pending-tray` は現在のプロジェクト全体で承認を待つツール実行要求を `RightInspector` の `"Permission Approval Tray"` に表示し、選択中の会話に属する要求を強調する。
- `decision-queue` はフェーズ7の判断事項を `section[aria-label="Decision Queue"]`（`article[data-decision-card]`）にまとめる。質問は1文で示し、`button[data-decision-option]` の操作には推奨候補とリスクを強調する。`reply`／`steer` には空でないメモが必要で、`mark_done` は Worker が `needs_input` で判断を求めた場合に選べる。`[data-unsandboxed-warning]` の警告は `human_approved_unsandboxed` の `critical` 承認時に表示する。`blockingScope.impactSummary` と任意の `"Decision response note"` も表示するが、メモはリモートの `supervisor` では非表示になる。判断カードと計画の識別に使う属性は `[data-decision-card]`、`[data-execution-plan-card]`。Coordinator の Routing 提案では `[data-routing-patch]` に現在と提案後の担当を並べ、スロットごとに `[data-routing-patch-slot]` の行を表示する。全スロットを1クリックで適用または却下でき、`supervisor` はどちらも操作できない。
- `button[data-approve-folder-write]` は接続フォルダの共通書き込みを許可してから信頼済みの要求を承認する。書き込み可能なスレッドの local / full でのみ表示する。
- `perm-resolve-decision` は各承認待ちに `"Approve"` と `"Deny"` のボタンを表示し、WebSocket で `ResolvePermission` を送る。`standard` モードで信頼済みの `execute` 要求には `button[data-approve-auto-worktree]`（`Approve & Auto-allow worktree`）も表示し、1クリックで会話を `auto_worktree` に切り替えられる。コマンド表示では不要な Worktree への `cd` 接頭辞を省き、表示専用の分類バッジ（`data-permission-category`）を付ける。承認カードと権限の Decision カードの `[data-escalation-reason]` には、承認が必要な理由を表示する。理由の記録がない旧要求では表示しない。
- `perm-recent-decisions` は処理済みの要求（`approved`、`denied`、`cancelled`、`expired`）を `"Recent Decisions"` に移し、`LeftSidebar` と `RightInspector` の保留件数を更新する。
- `daemon-sync-telemetry` は WebSocket の状態（`connected`／`connecting`／`reconnecting`／`disconnected`）、接続先 URL、短縮した `epoch`、単調増加する `durable seq`、最新ターンの状態とチェックポイントを表示する。

### 利用者の操作手順

1. 「受信トレイ」または「メッセージ」欄の上の承認通知を開く。
2. バッジが要求ごとに数えていることを確認する。受信トレイの合計には保留中の提案、引き継ぎ、作業が止まった会話、レビューも含まれる。
3. 承認トレイで操作、依頼元、会話、入力を確認する。「ツールの詳細」を展開して実際のツール名と種類を確認する。
4. 保留中のカードで `"Approve"` か `"Deny"` を押す。トレイから `"Recent Decisions"` に移り、状態バッジが更新されることを確認する。

5. 接続診断は「設定と状態」またはプロジェクト詳細の「プロジェクト設定」から開く。

### 検証環境での操作手順

- 前提条件
  - 初期の承認待ちは `perm-seed-01`（`shell.exec`）。さらに `fs.write` の承認要求を `SendPrompt` のターン中に発行する。同時に保留できるのは4件まで。初期カードは `[data-permission-card="perm-seed-01"]` で特定する。
  - WebSocket の状態は `connected`。確認する属性は `[data-connection-status]`。
- シナリオ1: 承認または拒否を確定する
  1. `button[data-open-inbox]` を開き、`RightInspector` に `button` の `"Approve"` と `button` の `"Deny"` が同数あることを確認する。
  2. 保留中のカードで `button` の `"Approve"` または `button` の `"Deny"` を押す。
  3. サーバーが `ResolvePermission` を受信して `permission.upserted` を配信し、`"Recent Decisions"` が `RightInspector` に表示されることを確認する。
- シナリオ2: 切断中の操作制限と再読み込み後の保持
  1. 再読み込みして設定を開く。`"Daemon Sync"` が5秒以内に `connected` に戻り、スタブデーモンのスナップショットに含まれる過去の判断が残ることを確認する。
- シナリオ3　macOS の特権コマンドを個別に確認する
  1. `thread-worker-01` の `[data-privileged-notice]` から受信トレイを開く。`[data-privileged-command-tray]` 内の `[data-privileged-command-card]` で、引数ごとの `[data-privileged-argv]` と入力パスの警告を確認する。通常の ACP 権限トレイとは別に扱い、一括許可にも一括拒否にも含めない。
  2. `[data-privileged-action="allow-once"]` または `[data-privileged-action="deny"]` を選ぶ。監督者と直接リモート接続では両方が無効になる。スタブは実行を模擬し、初回を含めて最大5件発行する。
  3. `[data-privileged-owner="true"][data-privileged-phase="awaiting_secret"]` のときだけ `input[data-privileged-secret]` にテスト値を入力する。`data-privileged-action` の `submit` または `cancel` を選び、`data-privileged-status` の終端を確認して `dismiss` で閉じる。

- シナリオ 4 — Plan の保留と再開
  1. 依頼行または依頼一覧で `[data-request-swarm-progress]` を確認する。`[data-request-plan-hold]` を押し、権限待ちが優先表示されることを確認する。ほかに対応が不要な場合は、実行中に「次の区切りで停止予定」と表示される。
  2. `[data-execution-plan-card]` から同じ Plan を再開し、両方のボタンが切り替わることを確認する。証拠で Worker — Verify Streaming を選び、`[data-evidence-review-rounds]` のレビュー順を確認する。

- シナリオ 5 — プロバイダーのバージョン確認と更新
  1. プロジェクトまたは `@chats` の設定で `[data-provider-updates]` を開き、4 社の `[data-provider-card]` と `[data-provider-version]` でバージョンと導入元を確認する。
  2. `[data-update-provider]` または `[data-update-all-providers]` を押す。更新中のボタンが無効になり、最終確認時刻が進むこと、セーフモード外で接続中の local / full だけが更新を開始できることを確認する。

### 不変条件と注意点

- Bombadil の検査項目: `providerUpdateControlsValid`、`privilegedCommandControlsValid`、`exercisesPrivilegedCommand`、`permissionButtonsSymmetric`、`exercisesPermissionResolution`、`exercisesDecisionQueueAndEvidenceCard`、`nonAdoptableEvidenceDisablesAdoptAndPr`、`noNaNOrUndefinedText`、`safeModeNotUnexpectedlyActive`、`connectionConvergesToConnected`。
- ボタンの対称性: 各承認待ちカードには必ず `"Approve"` と `"Deny"` の両方を表示する（`approveButtonCount === denyButtonCount`）。`!isConnected` のときは両方とも無効にする。
- 連打時の冪等性: 探索中の連打で `ResolvePermission` が同一の `permissionId` に対し差分の受信前に2回送信される場合がある。スタブデーモンは処理済みの要求に同じ結果を返し、不要なエラーバナーを出さない。
- スタブの保留上限: `harness-server.mjs` では新たな承認待ちを `MAX_PENDING_PERMISSIONS = 4` に制限し、ランダム探索中にトレイの項目を維持しながら DOM が増え続けるのを防ぐ。
