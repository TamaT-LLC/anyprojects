# AnyProjects Web Feature Map

Human- and agent-readable functional catalog for `@anyprojects/web`, paired with the Layer 4 Bombadil property tests in `verification/bombadil/`.

## 1. Screen & Pane Layout

`@anyprojects/web` is a single-page 3-pane desktop/browser control plane mounted at `/`.

| Route / Region | Kind | Visible Landmark / Heading | Primary Role |
| --- | --- | --- | --- |
| `/` — Left Pane | Always mounted (`<aside>` #1) | Brand `AnyProjects`, `Connection Mode`, `Project`, `Coordinator`, `Workers (N)`, `Arenas (N)`, `Reminders (N)`, `Subscriptions (enabled/total)` | Connection/mode/drain indicators, project selector/creation, coordinator inbox badge & thread switching, worker creation, Arena launcher, Reminders (`"Wake Now"`), and Subscriptions summary |
| `/` — Center Pane | Always mounted (`<main>`) | `<header><h1>{thread.title} / {arena.title}</h1></header>` (or empty-state prompt) | Remote Supervisor / Daemon Drain / Safe Mode / Autonomous Loop Paused / Quota Failover / command error banners, Chat Timeline (`btwChip`, Markdown, slash-command hints & parser) OR Arena Split Comparison (`ArenaSplitView`) |
| `/` — Right Pane | Always mounted (`<aside>` #2) | 6 Tabs: `Inspector & Permissions`, `Task Board`, `Shared Context`, `Diff & PR`, `Subscriptions`, and `Remote Access` | Live WebSocket sync telemetry, Worker `"Remind Later"`, `"Engine Circuit Breakers"`, `"Project Settings"`, pending permissions (with `UNTRUSTED APPROVAL GATE` & batch controls), Shared Task Board, Shared Context, Shiki Diff & PR viewer, Subscriptions, and Tailscale Remote Access |
| `/` — Disconnected / Empty State | Transient / unconfigured | `Waiting for daemon connection…`, `Reconnect Now` button | Disables prompt/engine/permission mutations while offline and allows manual reconnect |

## 2. Common Vocabulary & Stable Selector Conventions

All harness interactions and manual checks use **ARIA roles, accessible names, labels, placeholders, and semantic attributes** rather than hashed CSS classes or brittle DOM indices:

- **Project tree & selector**: collapsible project tree (`div[data-project-tree="true"]`), project nodes (`section[data-project-node]` with `data-active-project="true" | "false"`), and select button `"Select project <name>"`
- **Thread engine selector**: `combobox` with accessible name `"Switch Thread Engine"` (`select[aria-label="Switch Thread Engine"]`)
- **WebSocket connection indicator**: `<span title="WebSocket: connected | connecting | reconnecting | disconnected">` + status badge in `Daemon Sync`
- **Thread heading**: `heading` level 1 (`main header h1`) displaying the currently selected thread title
- **Prompt composer**: `textbox` (`main textarea`) + `button` `"Send"` (and `"Stop Turn"` while a turn is active)
- **Permission actions**: `button` `"Approve"` and `button` `"Deny"` inside the `Permission Approval Tray` section
- **Right pane tabs**: `tablist` `"Right Inspector Tabs"` -> `tab` `"Inspector & Permissions"`, `tab` `"Task Board"`, `tab` `"Shared Context"`, `tab` `"Diff & PR"`, `tab` `"Subscriptions"`, and `tab` `"Remote Access"`
- **Task Board controls**: `section` `"Shared Task Board"`, `button` `"Kanban View"` / `"List View"`, `checkbox` `"Show Cancelled Tasks"`, `select` `"Task Status: <title>"`, `button` `"Open Thread"`
- **Shared Context controls**: `section` `"Shared Context"`, `section` `"Worker Proposals Queue"` (`button` `"Accept"` / `"Reject"`), `group` `"Context Document Selector"` (`Goal`, `Architecture`, `Decisions`, `Discoveries`), `textbox` `"Context Entry Title"` / `"Context Entry Body"`, `button` `"Append Entry"`
- **Autonomous Guard controls**: `status` `"Autonomous Loop Paused"` banner + `button` `"Resume Autonomous Loop"`
- **Diff & PR controls**: `button` `"Refresh Diff"`, `textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, `button` `"Create PR"`
- **Slash Commands & `/btw` controls**: `section` `"Slash Command Hints"` (`/btw`, `/ask`, `/fork`, `/arena`), `button[data-btw-chip-id]` (`"Open /btw thread: <title>"`)
- **Arena Split Comparison controls**: `section` `"Arenas"` (`button[data-arena-item]`), `main` `"Arena Split Comparison"`, `button` `"Back to Chat"`, `combobox` `"Adoption Strategy"`, `button` `"Discard Arena"`, `article[data-arena-worker-id]` (`button[data-arena-adopt]`)
- **Reminders controls**: `section` `"Remind Later"` (`+15m`, `+1h`, `Tomorrow 9:00`), `section` `"Reminders"` (`button[data-reminder-wake]` `"Wake Now"`)
- **Circuit Breaker, Failover & Project Settings controls**: `section` `"Failover Suggestions"` (`button[data-failover-action="accept"]`, `button[data-failover-action="dismiss"]`), `section` `"Engine Circuit Breakers"`, `section` `"Project Settings"` (`checkbox` `"Auto-failover"`, `textbox` `"Worktree Setup Script"`)
- **Worker creation form**: `button` `"+ Thread"` -> `textbox` placeholder `"Worker task title"` -> `button` `"Add"`
- **Phase 5 Subscriptions, Remote Access & Drain controls**: `section` `"Subscriptions"` / `"Subscriptions Panel"` (`button` `"Toggle Create Subscription Form"`, `button` `"Poll Now"`), `role="note"` `[data-untrusted-approval-gate="true"]`, `section` `"Remote Access Panel"` (`form` `"Pair New Device"`, `section` `"Issued Pairing Token"`, `section` `"Tailscale Status"`, `section` `"Daemon Lifecycle"`), `status` `"Daemon Drain Banner"`, `status` `"Remote Supervisor Mode"`, and `dialog` `"Remote Pairing Required"`
- **Project creation form**: `button` `"+ New"` -> `textbox` placeholders `"Project name"` / `"/path/to/git/repo"` -> `button` `"Create Project"`

### Default Harness Fixtures (`verification/bombadil/harness-server.mjs`)

- **Epoch**: `01JHARNESS0000000000000001`
- **Project**: `proj-harness-01` (`"AnyProjects Verification Workspace"`, coordinator `claude`, worker `codex`)
- **Threads**:
  - `thread-coord-01`: `"Coordinator — Harness Session"` (`role: coordinator`, `preferredEngine: claude`)
  - `thread-worker-01`: `"Worker — Verify Streaming"` (`role: worker`, `preferredEngine: codex`)
- **Seed Timeline**: Welcome assistant message (with Markdown, safe same-origin link, and `[click](javascript:alert(1))` XSS probe) + completed `workspace.inspect` tool call
- **Seed Permission**: `perm-seed-01` (`shell.exec`, `status: pending`)
- **Seed Tasks**: `task-seed-01` (`"Verify Streaming & Checkpoint Diff"`, `in_progress`, assigned to `thread-worker-01`) & `task-seed-02` (`"Audit Coordinator Read-Only Guard"`, `queued`)
- **Seed Shared Context**: `goal` v1, `architecture` v1 (`#sync-spine`), `decisions` entry (`entry-dec-01`), `discoveries` entry (`entry-disc-01`), and 2 pending Worker proposals (`prop-seed-01`, `prop-seed-02`)
- **Seed Phase 4 Fixtures**: `arena-seed-01` (`"Arena — Token Validator"`, `claude` vs `codex`, `status: ready`), `thread-reminded-01` (`"Worker — Deferred Audit"`, `status: reminded`), `engineCircuits` (`grok: open`, others `closed`), and `failover-seed-01` (`grok` -> `codex`, `status: pending`)
- **Seed Phase 5 Fixtures**: `sub-seed-github-pr` (`github_pr`, enabled, `untrusted`), `sub-seed-cron` (`cron`, disabled, `trusted`), `perm-untrusted-01` (`mcp_spawn_worker`, `trustLevel: "untrusted"`), `device-seed-01` (`supervisor`), `tailscaleStatus` (`installed: true, running: true`), and `daemonStatus` (`phase: "running"`)

## 3. Running the Verification Harness

```bash
# Typecheck Bombadil spec
pnpm verify:ui:typecheck

# Automated Bombadil exploration (builds apps/web into os.tmpdir(), product code untouched)
pnpm verify:ui -- --time-limit 20s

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
- [Arena Split Diff Comparison, Circuit Breaker & Quota Failover](./arena-and-failover.md)
- [Subscriptions, Untrusted Approval Gate, Remote Pairing & Daemon Drain](./subscriptions-and-remote.md)
