[English](../README.md) | 日本語

# AnyProjects Web の機能一覧

`@anyprojects/web` の機能を利用者とエージェントの双方が参照できるように整理し、`verification/bombadil/` の第4層 Bombadil プロパティテストと対応付けた。

## 1. 画面とペインの配置

`/` の主な作業領域はチャット。左右のペインは非表示の間もマウントしたままにして状態を保つ。操作対象は表示中のペインに限る。幅1059px以下では中央の操作を無効にし、その上にナビゲーションか詳細の一方を表示する。

| 領域 | ランドマークまたは操作部品 | 用途 |
| --- | --- | --- |
| プロジェクト一覧 | `aside#ap-left`、「プロジェクトの切り替え」、「プロジェクトを閉じる」 | 未所属のチャット、プロジェクトごとの Coordinator・チャット・Worker、比較、リマインダー、自動トリガー、設定、接続状態 |
| Space | `main[data-space-view="true"]`、`#ap-right #tab-thread` | アクティブな全プロジェクトと選択したエージェントの会話 |
| 作業領域 | `main[data-thread-id]`、「プロジェクトのチャット」または「Arena の分割比較」 | 目標、会話、進捗、入力欄、比較画面 |
| プロジェクト詳細 | `aside#ap-right:not([hidden])`、「プロジェクト詳細の切り替え」、「詳細を閉じる」 | 受信トレイ、Tasks、Context、変更、検証。設定は別のタブ群を使う |
| チャットの整理 | 「新規チャット」、「プロジェクトに追加」、「チャットを移動」、`[data-chat-item="true"]` | 下書きの作成、移動、プロジェクトからの取り外し |
| アーカイブとゴミ箱 | 「チャット操作」、「プロジェクト操作」、「アーカイブ」、「ゴミ箱」 | 名前変更、アーカイブ、削除時のチャット保持、30日以内の復元 |
| 新規プロジェクト | 「新規プロジェクト」という名前の `dialog[open]` | リポジトリのパス、名前の候補、任意のエンジンとベースブランチ |
| システム | 「リモート監督者モード」、「デーモンのドレイン通知」、「リモートペアリングの要求」 | 接続権限、更新状態、認証 |

表示されていればヘッダーのショートカットを使う。小画面ではプロジェクト詳細から全タブにアクセスできる。Escape はペインより先に入力欄の選択肢を閉じる。狭い画面では背景を押すと重ねて表示したペインが閉じる。ナビゲーション、表示中の詳細、詳細を開くボタンは順に `#ap-left`、`#ap-right:not([hidden])`、`[data-open-details]` で確認する。

## 2. 共通用語と安定したセレクタの選び方

検証環境と手動確認では ARIA ロール、アクセシブル名、ラベル、プレースホルダー、意味を持つ属性を使う。ハッシュ付きの CSS クラスや変更に弱い DOM の位置番号は避ける。

- プロジェクトのツリーと選択: 折りたためる一覧（`div[data-project-tree="true"]`）、プロジェクトのノード（`section[data-project-node]` に `data-active-project="true" | "false"`）、選択ボタン `"Select project <name>"`。ノードを特定する属性は `[data-project-node]`。
- `#ap-left .ap-pane-head img` の装飾用ロゴはタブのアイコンと同じ。隣の AnyProjects という名前が読み上げ用のラベルになる。
- モデルと推論強度は `button.ap-model-trigger` と `button.ap-effort-trigger` から選ぶ。操作ボタンのクラスは `.ap-model-trigger`、`.ap-effort-trigger`。
- WebSocket の接続表示: `<span title="WebSocket: connected | connecting | reconnecting | disconnected">` と `Daemon Sync` 内の状態バッジを確認する。
- 会話の見出し: レベル1の `heading`（`main header h1`）にプロジェクト、Worker または Arena の名前を表示する。チャットの識別には `main[data-thread-id]` を使う。
- 入力欄: `textbox`（`main textarea`）と `button` の `"Send"`。実行中は `"Stop Turn"` も使える。
- 承認操作: `button` の `"Approve"` と `button` の `"Deny"` が `Permission Approval Tray` 内にある。
- エージェントの質問とフォーム: 入力欄の上の `section[aria-label="Agent question"][data-elicitation-dock]`（`button[data-elicitation-option]`、`button[data-elicitation-custom-toggle]`、`input[data-elicitation-input]`、`button[data-elicitation-action="accept" | "decline" | "cancel"]`）、回答結果 `[data-settled-elicitation]`、受信トレイの判断から移動する `button[data-elicitation-jump]`（`"Answer in thread"`）。
- プロジェクトのタブ: `#ap-right [role="tablist"]` で「受信トレイ」、「Tasks」、「Context」、「変更」、「検証」を開く。「プロジェクト設定」で「一般」、「自動トリガー」、「リモート接続」を開く。「プロジェクト詳細に戻る」で直前のタブに戻る。
- 受信トレイの特権要求は `[data-privileged-command-tray] [data-privileged-command-card]` で個別に確認する。`privilegedCommandControlsValid` と `exercisesPrivilegedCommand` で操作と秘密欄を検査する。
- Task Board の操作: `section` `"Shared Task Board"`、`button` `"Kanban View"`／`"List View"`、`checkbox` `"Show Cancelled Tasks"`、`select` `"Task Status: <title>"`、`button` `"Open Thread"`。
- Shared Context の操作: `section` `"Shared Context"`、`searchbox`「プロジェクトの Context を検索」、`button`「更新の提案」→ `section` `"Worker Proposals Queue"`（`button` `"Accept"`／`"Reject"`）、`group` `"Context Document Selector"`（`Goal`、`Architecture`、`Decisions`、`Discoveries`）、`textbox` `"Context Entry Title"`／`"Context Entry Body"`、`button` `"Append Entry"`。
- 自律実行の制御: `status` `"Autonomous Loop Paused"` のバナーと `button` `"Resume Autonomous Loop"`。
- 差分と PR の操作: `combobox` `"Review changes in"`、`section` `"Verification Evidence"`（`[data-evidence-card]`、`[data-evidence-badge][data-evidence-status]`、`[data-evidence-warning]`、`[data-evidence-flaky]`、`[data-evidence-verdict]`、`button[data-run-verification]` `"Run Verification"`、`section[aria-label="Captured Media"]`）、`button` `"Refresh Diff"`、`button[data-review-file]`、「プルリクエストの準備」、`textbox` `"PR Title"`、`textbox` `"PR Body"`、`textbox` `"Base Branch"`、`checkbox` `"Draft PR"`、`button[data-create-pr-button]` `"Create PR"`。
- メディア成果物: ターンのメディア欄と Markdown 内の成果物（検証結果カードの `section[aria-label="Captured Media"]`、拡大表示の `dialog[aria-label="Media preview"]`、`<video controls playsinline>`、`<audio controls>`）、クリックで表示する `[data-untrusted-media-gate="true"]`（表示前は `<img>`／`<video>`／`<audio>` の `src` なし）、差分ビューアの変更前後のバイナリ比較（`oldBlobOid`／`newBlobOid`）。表示制限を確認する属性は `[data-untrusted-media-gate]`。
- 判断待ちの操作: `section` `"Decision Queue"`（`article[data-decision-card]`、`[data-unsandboxed-warning]`、`button[data-decision-option]`、`textbox` `"Decision response note"`、`checkbox` `"Record to SharedContext decisions"`）、`section` `"Execution Plans"`（`[data-execution-plan-card]`、`[data-plan-goal]`、`[data-plan-progress]`、`[data-plan-blockers]`、`[data-plan-next-decision]`、`button` `"Inspect plan"` に `aria-expanded`、旧形式は `[data-plan-summary]`）。判断カードを特定する属性は `[data-decision-card]`。
- スラッシュコマンドと `/btw` の操作: `section` `"Slash Command Hints"`（`/btw`、`/ask`、`/fork`、`/arena`）、`button[data-btw-chip-id]`（`"Open /btw thread: <title>"`）。
- 「方法を比較」で依頼ダイアログを開く。`[data-arena-item]` で `main[data-arena-view]` を開き、「プレビュー」、「要約」、「コード」を切り替える。`[data-preview-state="ready"]`、`button[data-arena-adopt]`、「採用方法」の選択欄、`button[data-confirm-arena]` を確認する。[比較の検証手順](./arena-and-failover.md)は狭い画面と成果物がない場合も扱う。
- リマインダー: `section` `"Remind Later"`（`+15m`、`+1h`、`Tomorrow 9:00`）、`section` `"Reminders"`（`button[data-reminder-wake]` `"Wake Now"`）。
- サーキットブレーカー、フェイルオーバー、プロジェクト設定: `section` `"Failover Suggestions"`（`button[data-failover-action="accept"]`、`button[data-failover-action="dismiss"]`）、`section` `"Engine Circuit Breakers"`、`section` `"Project Settings"`（`checkbox` `"Auto-failover"`、`textbox` `"Worktree Setup Script"`、`section` `"Verification Commands"` に `[data-verification-spec-editor]`／`button[data-add-verification-command]`／`button[data-save-verification-spec]`、`section` `"Bounded Self-Healing"` に `checkbox` `"Enable Bounded Auto-Repair"` と `combobox` `"Max Repair Attempts"`）。
- Worker 作成フォーム: `button` `"New worker"` → `#new-worker-title` → `button` `"Add"`。英語表示時のプレースホルダーは `"Worker task title"`。
- 自動トリガーとホスト操作は設定内にある。`#tab-subs` と `section[data-remote-access-panel]` を使う。自動トリガーの削除、端末解除、新規作業の一時停止にはそれぞれ `button[data-confirm-action]` を備えた確認ダイアログが開く。英語表示時のパネルのセレクタは `[aria-label="Subscriptions Panel"]`、`[aria-label="Remote Access Panel"]`。
- 「新規プロジェクト」では名前が必須。必要に応じて「リポジトリを追加」でフォルダを追加し、「プロジェクトを作成」で確定する。
- 設定でリポジトリの接続、メインへの変更、接続解除を行う。各行は `data-repository-id` と `data-repository-primary` で識別する。開始前に Worker の作業先か比較用リポジトリを選ぶ。英語表示時のセクションと各行のセレクタは `section[aria-label="Repositories"]`、`[data-repository-id]`、`[data-repository-primary]`。

### 検証用の初期データ（`verification/bombadil/harness-server.mjs`）

- エポック: `01JHARNESS0000000000000001`
- プロジェクト: `proj-harness-01`（`"AnyProjects Verification Workspace"`、Coordinator は `claude`、Worker は `codex`）
- 会話
  - `thread-coord-01`: `"Coordinator — Harness Session"` (`role: coordinator`, `preferredEngine: claude`)
  - `thread-worker-01`: `"Worker — Verify Streaming"` (`role: worker`, `preferredEngine: grok`)
- 履歴: アシスタントの歓迎メッセージ（Markdown、安全な同一オリジンのリンク、XSS 検査用の `[click](javascript:alert(1))`）と完了済みの `workspace.inspect` 呼び出し。
- 承認と質問: `perm-seed-01`（`shell.exec`、`status: pending`）と `elicit-seed-01`（`ask_user_question`、`delivery: "async"`、`status: pending`、対応する判断は `decision:elicit:elicit-seed-01`）。
- Tasks: `task-seed-01`（`"Verify Streaming & Checkpoint Diff"`、`in_progress`、担当は `thread-worker-01`）と `task-seed-02`（`"Audit Coordinator Read-Only Guard"`、`queued`）。
- Shared Context: `goal` のバージョン1、`architecture` のバージョン1（`#sync-spine`）、`decisions` の項目（`entry-dec-01`）、`discoveries` の項目（`entry-disc-01`）、保留中の Worker 提案2件（`prop-seed-01`、`prop-seed-02`）。
- フェーズ4: `arena-seed-01`（`"Conference schedule"`、`claude` と `codex` の比較、`status: ready`）、`thread-reminded-01`（`"Worker — Deferred Audit"`、`status: reminded`）、`engineCircuits`（`grok: open`、ほかは `closed`）、`failover-seed-01`（`grok` → `codex`、`status: pending`）。
- フェーズ5: `sub-seed-github-pr`（`github_pr`、有効、`untrusted`）、`sub-seed-cron`（`cron`、無効、`trusted`）、`perm-untrusted-01`（`mcp_spawn_worker`、`trustLevel: "untrusted"`）、`device-seed-01`（`supervisor`）、`tailscaleStatus`（`installed: true, running: true`）、`daemonStatus`（`phase: "running"`）。
- フェーズ7・7.5・8: `verificationSpecs`（`repo-harness-01` の `typecheck` と `test`）、`verificationRuns`（`vrun-worker-01` `verified_full`、`vrun-partial-01` `contract_partial`、`vrun-failed-01` `failed` と `TestDeltaSummary` の警告、`vrun-unmergeable-01` `unmergeable`、`vrun-stale-01`／`02` `stale` と不安定な結果の比率）、`thread-nongit-01`（`unverifiable`）、`workspaceVerificationRuns`（`ws-run-nongit-01` と16進64桁の `manifestSha256`）、`verdict-worker-01`（`approve`、`independent`）、`decisions`（`decision-question-01`、`decision-adopt-partial`）、`executionPlans`（`plan-seed-01` の3ノードは `contract` が検証済み、`implement` が実行中、`audit` が保留中）。
- フェーズ9のメディア: `mediaDeliveryMode: "direct_http"`、`media.issueTicket` と `GET|HEAD /media/:id?ticket=...`（68バイトの1×1 PNG で `200 OK`／`206 Partial Content`／`416`／`401`／`403`）、`media-verif-01`（`trusted`、`repository_verification` が `vrun-worker-01` に対応）、`media-untrusted-01`（`untrusted`、`turn` が `turn-seed-01` に対応し `[data-untrusted-media-gate="true"]` で表示を制限）。

## 3. 検証環境の実行

```bash
# Bombadil 仕様の型検査
pnpm verify:ui:typecheck

# Bombadil の自動探索（製品コードを変更せず apps/web を os.tmpdir() にビルド）
pnpm verify:ui -- --time-limit 30s
pnpm verify:ui -- --width 390 --height 844 --time-limit 45s

# 単独のスタブサーバーで手動確認
pnpm --filter @anyprojects/web build
node verification/bombadil/harness-server.mjs --dist apps/web/dist --port 43199
```

手動確認用の URL は `http://127.0.0.1:43199/?ws=ws://127.0.0.1:43199/ws`。

## 4. 機能別ガイド

- [Space のフロアとスレッドドロワー](./space-view.md)
- [チャットとストリーミング履歴](./workspace-chat.md)
- [承認トレイとデーモンの稼働情報](./permission-tray.md)
- [エンジンの切り替えとスレッド管理](./engine-switching.md)
- [差分ビューア、Worktree の競合とプルリクエスト](./diff-and-pr.md)
- [Shared Task Board](./task-board.md)
- [Shared Context と自律実行の制御](./shared-context.md)
- [`/btw` などのスラッシュコマンドとリマインダー](./btw-and-reminders.md)
- [Arena のプレビュー、要約、採用判断とフェイルオーバー](./arena-and-failover.md)
- [自動トリガー、外部要求の承認、リモートペアリングとデーモンのドレイン](./subscriptions-and-remote.md)
- [モバイル連携（Android・iOS の E2EE シェル）](./mobile-companion.md)
- [エージェントの質問フォーム（`AskUserQuestion`／`request_user_input`／MCP フォーム）](./elicitation.md)

## 表示言語

「設定 → 一般 → 表示言語」（`select[data-ui-locale]`）はプロジェクト未選択でも使える。`system`、`ja`、`en` から選ぶ。上記の英語のアクセシブル名は英語表示時の値。言語を問わず検査するには `[data-connection-status]`、`[data-permission-card]`、`[data-task-id]`、`[data-context-doc]`、`[data-review-file]`、`#new-worker-title` を使う。必要に応じて Bombadil は日英両方のラベルを照合する。

## 形式検証の閲覧

プロジェクト詳細（モバイルは作業）から検証（`#tab-verify`）を開く。検出後はヘッダーのショートカットも表示される。変更の検証結果カードから「形式仕様」でも開ける。リポジトリまたは Worker を選び、TLA+、Lean 4、UI と機能マップ、境界を切り替える。拡大画面で図の拡大や遷移の確認ができる。Escape で閉じる。英語表示時のタブ、ショートカット、パネル、対象選択欄のセレクタは `[role="tab"][aria-label="Verify"]`、`button[aria-label="Verify"]`、`section[aria-label="Formal verification"]`、`select[aria-label="Verification source"]`。拡大画面、ズーム、遷移選択のセレクタは `dialog[aria-label="Formal verification viewer"][open]`、`button[aria-label="Zoom in"]`、`select[aria-label="Inspect transitions"]`。

全体診断は `[data-verify-diagnose-all]`、個別診断は 0 件の `[data-verify-layer]` を選び `[data-verify-propose-layer]` で依頼する。Coordinator に送った依頼文と層別件数を確認する。送信できない理由は `[data-verify-onboarding-disabled-reason]` に表示される。Worker 表示では `[data-verify-switch-main]` で戻る。Git 未接続なら `[data-verify-open-settings]` から設定を開き、`[data-settings-open-verify]` で戻る。

## 画面マップ

検証は次の2表を読み取る。画面名は一意にし、遷移元と遷移先にも同じ名前を使う。文書はこのディレクトリのファイル名で指定する。検査項目は Bombadil のエクスポート名で、実行結果を表すものではない。未登録の場合はハイフン（`-`）を使う。

### 画面一覧

| 分類 | 画面 | 開き方 | セレクタ | 文書 | 検査項目 |
| --- | --- | --- | --- | --- | --- |
| ナビゲーション | プロジェクト | ヘッダーからプロジェクト一覧を開く | #ap-left | README.md | threePaneShellIntegrity |
| ナビゲーション | Worker | プロジェクトを展開して Worker を確認する | [data-worker-count] | workspace-chat.md | workerCountsMatchSidebar |
| ナビゲーション | リマインダー | 延期した Worker をサイドバーから探す | [data-reminder-thread] | btw-and-reminders.md | exercisesReminders |
| ナビゲーション | 自動トリガー | 設定から自動トリガーを開く | #ap-right[data-panel="subs"] | subscriptions-and-remote.md | exercisesSubscriptionsPanel |
| ナビゲーション | リモート接続 | 設定からリモート接続を開く | [data-remote-access-panel] | subscriptions-and-remote.md | exercisesRemotePairingAndDrain |
| 作業領域 | Space | サイドバーで Space、またはプロジェクトで「Space で表示」を選ぶ | main[data-space-view="true"] | space-view.md | exercisesSpaceView |
| プロジェクト詳細 | スレッド | Space でエージェントを選ぶ | #ap-right [data-space-thread-drawer] | space-view.md | spaceShellAndDrawerIntegrity |
| 作業領域 | チャット | プロジェクトから会話を選ぶ | main[data-thread-id] | workspace-chat.md | exercisesPromptAndStreaming |
| 作業領域 | 入力欄 | 会話の下の入力欄を選ぶ | main textarea | workspace-chat.md | exercisesPromptAndStreaming |
| 作業領域 | モデル選択 | 入力欄のモデル名を押す | dialog.ap-model-dialog | engine-switching.md | exercisesEngineOrThreadInteraction |
| 作業領域 | Compare | 比較を開始し、進捗から開く | main[data-arena-view] | arena-and-failover.md | exercisesArenaSplitView |
| 作業領域 | エージェントの質問 | 質問が届くと入力欄の上に表示される | [data-elicitation-dock] | elicitation.md | exercisesElicitationResolution |
| プロジェクト詳細 | 受信トレイ | プロジェクト詳細から受信トレイを開く | #ap-right[data-panel="inspector"] | permission-tray.md | exercisesDecisionQueueAndEvidenceCard |
| プロジェクト詳細 | Tasks | Tasks で作業一覧を開く | [data-task-board-view] | task-board.md | exercisesTaskBoardTab |
| プロジェクト詳細 | Context | Context で共有資料を開く | #ap-right[data-panel="context"] | shared-context.md | exercisesSharedContextProposals |
| プロジェクト詳細 | 変更 | 変更で差分を確認する | #ap-right[data-panel="diff"] | diff-and-pr.md | exercisesDiffAndPrTab |
| プロジェクト詳細 | 検証 | 検証から導入する層の診断を依頼する | #ap-right[data-panel="verify"] | README.md | exercisesVerificationOnboarding |
| プロジェクト詳細 | 設定 | 設定と状態を開く | #ap-right[data-panel="settings"] | README.md | - |

### 画面遷移

| 移動元 | 操作 | 移動先 |
| --- | --- | --- |
| プロジェクト | Space | Space |
| チャット | Space で表示 | Space |
| Space | エージェントを選択 | スレッド |
| スレッド | スレッドを全画面で開く | チャット |
| Space | チャットに戻る | チャット |
| プロジェクト | プロジェクトを展開 | Worker |
| プロジェクト | 会話を選択 | チャット |
| チャット | プロジェクト詳細から設定を開く | 設定 |
| Worker | Worker を選択 | チャット |
| リマインダー | 延期した会話を選択 | チャット |
| 設定 | 自動トリガーを選択 | 自動トリガー |
| 設定 | リモート接続を選択 | リモート接続 |
| チャット | メッセージを入力 | 入力欄 |
| チャット | 詳細から受信トレイを開く | 受信トレイ |
| チャット | 詳細から Tasks を開く | Tasks |
| チャット | 詳細から Context を開く | Context |
| チャット | 詳細から変更を開く | 変更 |
| チャット | 詳細から検証を開く | 検証 |
| 入力欄 | モデル名を選択 | モデル選択 |
| 入力欄 | Compare で比較を開始 | Compare |
| 受信トレイ | 比較を開く | Compare |
| Tasks | 候補を比較 | Compare |
| Tasks | 会話を開く | チャット |
| 変更 | 検証結果から形式仕様を開く | 検証 |
