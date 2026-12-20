# AnyProjects Web Feature Map

Human- and agent-readable functional catalog for `@anyprojects/web`, paired with the Layer 4 Bombadil property tests in `verification/bombadil/`.

## 1. Screen & Pane Layout

At `/` the chat is the main workspace. Both side panels stay mounted so their state survives being hidden. Use only visible panels for actions. At widths up to 1059px the navigation and details open one at a time over an inert main pane.

| Region | Accessible landmark or control | Purpose |
| --- | --- | --- |
| Project navigation | `aside#ap-left`, **Toggle projects**, **Close projects** | 未所属の Chats、プロジェクトごとの Coordinator・Chat・Worker、比較、リマインダー、購読、設定、接続状態 |
| Workspace | `main[data-thread-id]`, **Project chat** or **Arena Split Comparison** | Project goal, conversation, progress, composer and comparison view |
| Project details | `aside#ap-right:not([hidden])`, **Toggle project details**, **Close details** | Inbox, Tasks, Context, Changes. Settings has a separate tab group. |
| チャットの整理 | **New chat**、**Add to project**、**Move chat**、`[data-chat-item="true"]` | 空の下書き、プロジェクトへの追加・移動・取り外し |
| アーカイブとゴミ箱 | **Chat actions for …**、**Project actions for …**、**Archive**、**Trash** | 名前変更、非表示、削除時のチャット保持選択、30日間の復元 |
| New project | `dialog[open]` named **New project** | Repository path, suggested name, optional engines and base branch |
| System | **Remote Supervisor Mode**, **Daemon Drain Banner**, **Remote Pairing Required** | Connection scope, update status and authentication |

Use the header shortcuts when visible. On small screens, open project details to access every tab. Escape dismisses composer options before a panel. On compact screens the backdrop closes the overlay.

## 2. Common Vocabulary & Stable Selector Conventions

All harness interactions and manual checks use **ARIA roles, accessible names, labels, placeholders, and semantic attributes** rather than hashed CSS classes or brittle DOM indices:

- **Project tree & selector**: collapsible project tree (`div[data-project-tree="true"]`), project nodes (`section[data-project-node]` with `data-active-project="true" | "false"`), and select button `"Select project <name>"`
- **左上のロゴ** は `#ap-left .ap-pane-head img` にタブと同じ AnyProjects の画像を表示する。隣にアプリ名があるため、ロゴは読み上げ対象から外す。
- **モデルと推論強度** は `button.ap-model-trigger` と `button.ap-effort-trigger` から選択する。
- **WebSocket connection indicator**: `<span title="WebSocket: connected | connecting | reconnecting | disconnected">` + status badge in `Daemon Sync`
- **Thread heading**: `heading` level 1 (`main header h1`) showing the project, worker or Arena title. Use `main[data-thread-id]` for chat identity
- **Prompt composer**: `textbox` (`main textarea`) + `button` `"Send"` (and `"Stop Turn"` while a turn is active)
- **Permission actions**: `button` `"Approve"` and `button` `"Deny"` inside the `Permission Approval Tray` section
- **Agent Question / Form Elicitation controls**: `section[aria-label="Agent question"][data-elicitation-dock]` docked above composer (`button[data-elicitation-option]`, `button[data-elicitation-custom-toggle]`, `input[data-elicitation-input]`, `button[data-elicitation-action="accept" | "decline" | "cancel"]`), settled summary `[data-settled-elicitation]`, and Inbox Decision jump `button[data-elicitation-jump]` `"Answer in thread"`
- **Project tabs** use `#ap-right [role="tablist"]` for **Inbox**, **Tasks**, **Context** and **Changes**. **Project settings** opens **General**, **Subscriptions** and **Remote access**. **Back to project details** returns to the previous project tab.
- **Task Board controls**: `section` `"Shared Task Board"`, `button` `"Kanban View"` / `"List View"`, `checkbox` `"Show Cancelled Tasks"`, `select` `"Task Status: <title>"`, `button` `"Open Thread"`
- **Shared Context controls**: `section` `"Shared Context"`, `searchbox` **Search project context**, `button` **Suggested updates** → `section` `"Worker Proposals Queue"` (`button` `"Accept"` / `"Reject"`), `group` `"Context Document Selector"` (`Goal`, `Architecture`, `Decisions`, `Discoveries`), `textbox` `"Context Entry Title"` / `"Context Entry Body"`, `button` `"Append Entry"`
- **Autonomous Guard controls**: `status` `"Autonomous Loop Paused"` banner + `button` `"Resume Autonomous Loop"`
- **Diff & PR controls**: `combobox` `"Review changes in"`, `section` `"Verification Evidence"` (`[data-evidence-card]`, `[data-evidence-badge][data-evidence-status]`, `[data-evidence-warning]`, `[data-evidence-flaky]`, `[data-evidence-verdict]`, `button[data-run-verification]` `"Run Verification"`, `section[aria-label="Captured Media"]`), `button` `"Refresh Diff"`, `button[data-review-file]`, **Prepare a pull request**, `textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, `button[data-create-pr-button]` `"Create PR"`
- **Media Artifact controls**: Turn Media Strip & Markdown inline artifacts (`section[aria-label="Captured Media"]` on Evidence Card, `dialog[aria-label="Media preview"]` Lightbox, `<video controls playsinline>`, `<audio controls>`), `[data-untrusted-media-gate="true"]` click-to-reveal gate (zero `<img>` / `<video>` / `<audio>` `src` before reveal), and DiffViewer Before/After binary media comparison (`oldBlobOid` / `newBlobOid`)
- **Decision Queue controls**: `section` `"Decision Queue"` (`article[data-decision-card]`, `[data-unsandboxed-warning]`, `button[data-decision-option]`, `textbox` `"Decision response note"`, `checkbox` `"Record to SharedContext decisions"`), `section` `"Execution Plans"` (`[data-execution-plan-card]`, `[data-plan-goal]`, `[data-plan-progress]`, `[data-plan-blockers]`, `[data-plan-next-decision]`, `button` `"Inspect plan"` with `aria-expanded`, legacy `[data-plan-summary]`)
- **Slash Commands & `/btw` controls**: `section` `"Slash Command Hints"` (`/btw`, `/ask`, `/fork`, `/arena`), `button[data-btw-chip-id]` (`"Open /btw thread: <title>"`)
- **Compare approaches** opens the request dialog. `[data-arena-item]` opens `main[data-arena-view]` with **Preview**, **Summary** and **Code**. Verify `[data-preview-state="ready"]`, `button[data-arena-adopt]`, the **Adoption Strategy** selector and `button[data-confirm-arena]`. [Comparison scenarios](./arena-and-failover.md) include narrow screens and missing artifacts.
- **Reminders controls**: `section` `"Remind Later"` (`+15m`, `+1h`, `Tomorrow 9:00`), `section` `"Reminders"` (`button[data-reminder-wake]` `"Wake Now"`)
- **Circuit Breaker, Failover & Project Settings controls**: `section` `"Failover Suggestions"` (`button[data-failover-action="accept"]`, `button[data-failover-action="dismiss"]`), `section` `"Engine Circuit Breakers"`, `section` `"Project Settings"` (`checkbox` `"Auto-failover"`, `textbox` `"Worktree Setup Script"`, `section` `"Verification Commands"` with `[data-verification-spec-editor]` / `button[data-add-verification-command]` / `button[data-save-verification-spec]`, `section` `"Bounded Self-Healing"` with `checkbox` `"Enable Bounded Auto-Repair"` and `combobox` `"Max Repair Attempts"`)
- **Worker creation form**: `button` `"New worker"` -> `textbox` placeholder `"Worker task title"` -> `button` `"Add"`
- **Subscriptions and host controls** are grouped under settings. Use `[aria-label="Subscriptions Panel"]` and `[aria-label="Remote Access Panel"]`. Subscription deletion, device revocation and pausing new work each open a dialog with `button[data-confirm-action]`.
- **プロジェクト作成** は **New project** で **Project name** を入力して **Create Project** を押す。**+ Add repository** から複数のフォルダを追加できる。追加は任意。
- **接続先管理** は `section[aria-label="Repositories"]` の **Connect repository**、**Make primary**、**Disconnect** を使う。各行を `data-repository-id` と `data-repository-primary` で識別する。Worker 作成時は **Worker target**、Arena では **Comparison repository** を選ぶ。

### Default Harness Fixtures (`verification/bombadil/harness-server.mjs`)

- **Epoch**: `01JHARNESS0000000000000001`
- **Project**: `proj-harness-01` (`"AnyProjects Verification Workspace"`, coordinator `claude`, worker `codex`)
- **Threads**:
  - `thread-coord-01`: `"Coordinator — Harness Session"` (`role: coordinator`, `preferredEngine: claude`)
  - `thread-worker-01`: `"Worker — Verify Streaming"` (`role: worker`, `preferredEngine: grok`)
- **Seed Timeline**: Welcome assistant message (with Markdown, safe same-origin link, and `[click](javascript:alert(1))` XSS probe) + completed `workspace.inspect` tool call
- **Seed Permission & Elicitation**: `perm-seed-01` (`shell.exec`, `status: pending`) and `elicit-seed-01` (`ask_user_question`, `delivery: "async"`, `status: pending`, paired with `decision:elicit:elicit-seed-01`)
- **Seed Tasks**: `task-seed-01` (`"Verify Streaming & Checkpoint Diff"`, `in_progress`, assigned to `thread-worker-01`) & `task-seed-02` (`"Audit Coordinator Read-Only Guard"`, `queued`)
- **Seed Shared Context**: `goal` v1, `architecture` v1 (`#sync-spine`), `decisions` entry (`entry-dec-01`), `discoveries` entry (`entry-disc-01`), and 2 pending Worker proposals (`prop-seed-01`, `prop-seed-02`)
- **Seed Phase 4 Fixtures**: `arena-seed-01` (`"Conference schedule"`, `claude` vs `codex`, `status: ready`), `thread-reminded-01` (`"Worker — Deferred Audit"`, `status: reminded`), `engineCircuits` (`grok: open`, others `closed`), and `failover-seed-01` (`grok` -> `codex`, `status: pending`)
- **Seed Phase 5 Fixtures**: `sub-seed-github-pr` (`github_pr`, enabled, `untrusted`), `sub-seed-cron` (`cron`, disabled, `trusted`), `perm-untrusted-01` (`mcp_spawn_worker`, `trustLevel: "untrusted"`), `device-seed-01` (`supervisor`), `tailscaleStatus` (`installed: true, running: true`), and `daemonStatus` (`phase: "running"`)
- **Seed Phase 7 / 7.5 / 8 Fixtures**: `verificationSpecs` (`repo-harness-01` with `typecheck` & `test`), `verificationRuns` (`vrun-worker-01` `verified_full`, `vrun-partial-01` `contract_partial`, `vrun-failed-01` `failed` + `TestDeltaSummary` warnings, `vrun-unmergeable-01` `unmergeable`, `vrun-stale-01`/`02` `stale` + flaky ratio), `thread-nongit-01` (`unverifiable`), `workspaceVerificationRuns` (`ws-run-nongit-01` with 64-hex `manifestSha256`), `verdict-worker-01` (`approve`, `independent`), `decisions` (`decision-question-01`, `decision-adopt-partial`), and `executionPlans` (`plan-seed-01` with 3 nodes: `contract` verified, `implement` running, `audit` pending)
- **Seed Phase 9 Media Fixtures**: `mediaDeliveryMode: "direct_http"`, `media.issueTicket` & `GET|HEAD /media/:id?ticket=...` (`200 OK` / `206 Partial Content` / `416` / `401` / `403` with 68-byte 1x1 PNG), `media-verif-01` (`trusted`, `repository_verification` on `vrun-worker-01`), and `media-untrusted-01` (`untrusted`, `turn` on `turn-seed-01` behind `[data-untrusted-media-gate="true"]`)

## 3. Running the Verification Harness

```bash
# Typecheck Bombadil spec
pnpm verify:ui:typecheck

# Automated Bombadil exploration (builds apps/web into os.tmpdir(), product code untouched)
pnpm verify:ui -- --time-limit 30s
pnpm verify:ui -- --width 390 --height 844 --time-limit 45s

# Manual inspection with standalone stub server
pnpm --filter @anyprojects/web build
node verification/bombadil/harness-server.mjs --dist apps/web/dist --port 43199
# Open http://127.0.0.1:43199/?ws=ws://127.0.0.1:43199/ws in a browser
```

## 4. Feature Catalog

- [Workspace Chat & Streaming Timeline](./workspace-chat.md)
- [Permission Approval Tray & Daemon Telemetry](./permission-tray.md)
- [Engine Switching & Thread Orchestration](./engine-switching.md)
- [Diff Viewer, Worktree Conflicts & Pull Requests](./diff-and-pr.md)
- [Shared Task Board](./task-board.md)
- [Shared Context & Autonomous Loop Guard](./shared-context.md)
- [`/btw` Slash Commands & Reminders](./btw-and-reminders.md)
- [Arena previews, summaries, decisions and failover](./arena-and-failover.md)
- [Subscriptions, Untrusted Approval Gate, Remote Pairing & Daemon Drain](./subscriptions-and-remote.md)
- [Mobile Companion (Android & iOS E2EE Shell)](./mobile-companion.md)
- [Agent Form Elicitations (`AskUserQuestion` / `request_user_input` / MCP Form)](./elicitation.md)

## 形式検証の閲覧

- プロジェクトの右ペイン（モバイルは Work）で `[role="tab"][aria-label="Verify"]` を開く。検出済みの場合はヘッダーの `button[aria-label="Verify"]`、Changes の Evidence からは「Formal specs」でも開ける。
- `section[aria-label="Formal verification"]` 内の `select[aria-label="Verification source"]` で対象を切り替え、TLA+、Lean 4、UI & Feature Map、Boundaries を選択する。
- Expand で `dialog[aria-label="Formal verification viewer"][open]` を開く。図の `button[aria-label="Zoom in"]` と `select[aria-label="Inspect transitions"]` で拡大・遷移確認を行い、Close または Escape で閉じる。

## UI Map

Verify の UI Map は次の2表から画面構成と移動先を描画する。画面名は一意にし、移動元と移動先には同じ表記を使う。仕様書はこのディレクトリ内のファイル名を指定する。テスト名は Bombadil のエクスポート名で、実行結果は表さない。対応が未登録の場合は `-` を使う。

### UI screens

| Group | Screen | How to open | Selector | Document | Property |
| --- | --- | --- | --- | --- | --- |
| Navigation | Projects | ヘッダーの Toggle projects で一覧を開く | #ap-left | README.md | threePaneShellIntegrity |
| Navigation | Workers | プロジェクトを展開して Workers を確認する | [aria-label="Workers"] | workspace-chat.md | workerCountsMatchSidebar |
| Navigation | Reminders | 延期した Worker をサイドバーから探す | [data-reminder-thread] | btw-and-reminders.md | exercisesReminders |
| Navigation | Subscriptions | 設定の Subscriptions を選ぶ | [aria-label="Subscriptions Panel"] | subscriptions-and-remote.md | exercisesSubscriptionsPanel |
| Navigation | Remote access | 設定からリモート接続を開く | [aria-label="Remote Access Panel"] | subscriptions-and-remote.md | exercisesRemotePairingAndDrain |
| Workspace | Chat | プロジェクトから会話を選ぶ | main[data-thread-id] | workspace-chat.md | exercisesPromptAndStreaming |
| Workspace | Composer | 会話の下部にある入力欄を選ぶ | [aria-label="Message composer"] | workspace-chat.md | exercisesPromptAndStreaming |
| Workspace | Choose model | 入力欄のモデル名を押す | dialog[aria-label="Choose model"] | engine-switching.md | exercisesEngineOrThreadInteraction |
| Workspace | Arena | 比較を開始し、進捗から比較を開く | [aria-label="Arena Split Comparison"] | arena-and-failover.md | exercisesArenaSplitView |
| Workspace | Agent question | エージェントの質問が届くと入力欄の上に表示される | [data-elicitation-dock] | elicitation.md | exercisesElicitationResolution |
| Project details | Inbox | プロジェクト詳細で Inbox を選ぶ | [role="tab"][aria-label="Inbox"] | permission-tray.md | exercisesDecisionQueueAndEvidenceCard |
| Project details | Tasks | Tasks でタスク一覧を開く | [aria-label="Shared Task Board"] | task-board.md | exercisesTaskBoardTab |
| Project details | Context | Context で共有資料を開く | [role="tab"][aria-label="Context"] | shared-context.md | exercisesSharedContextProposals |
| Project details | Changes | Changes で差分を確認する | [role="tab"][aria-label="Changes"] | diff-and-pr.md | exercisesDiffAndPrTab |
| Project details | Verify | 検証設定のあるプロジェクトで Verify を選ぶ | [aria-label="Formal verification"] | README.md | - |
| Project details | Settings | Settings & status を開く | [aria-label="Project settings"] | README.md | - |

### UI transitions

| From | Action | To |
| --- | --- | --- |
| Projects | プロジェクトを展開 | Workers |
| Projects | 会話を選択 | Chat |
| Chat | Project details → Settings & status | Settings |
| Workers | Worker を選択 | Chat |
| Reminders | 延期した会話を選択 | Chat |
| Settings | Subscriptions | Subscriptions |
| Settings | Remote access | Remote access |
| Chat | メッセージを入力 | Composer |
| Chat | Project details → Inbox | Inbox |
| Chat | Project details → Tasks | Tasks |
| Chat | Project details → Context | Context |
| Chat | Project details → Changes | Changes |
| Chat | Project details → Verify | Verify |
| Composer | モデル名を選択 | Choose model |
| Composer | Compare → 比較を開始 | Arena |
| Inbox | 比較を開く | Arena |
| Tasks | Compare versions | Arena |
| Tasks | Conversation | Chat |
| Changes | Evidence → Formal specs | Verify |

### 表示言語

設定 → 一般の `select[data-ui-locale]`（Language / 表示言語）はプロジェクト未選択時も利用可能。値は `system`、`ja`、`en`。Bombadil は表示言語に依存しない属性または日英両方のラベルで操作・判定する。
