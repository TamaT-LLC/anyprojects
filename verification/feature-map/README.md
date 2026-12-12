# AnyProjects Web Feature Map

Human- and agent-readable functional catalog for `@anyprojects/web`, paired with the Layer 4 Bombadil property tests in `verification/bombadil/`.

## 1. Screen & Pane Layout

`@anyprojects/web` is a single-page 3-pane desktop/browser control plane mounted at `/`.

| Route / Region | Kind | Visible Landmark / Heading | Primary Role |
| --- | --- | --- | --- |
| `/` — Left Pane | Always mounted (`<aside>` #1) | Brand `AnyProjects`, `Project`, `Coordinator`, `Workers (N)` | Connection indicator, project selector/creation, coordinator inbox badge & thread switching, worker thread creation |
| `/` — Center Pane | Always mounted (`<main>`) | `<header><h1>{thread.title}</h1></header>` (or empty-state prompt) | Safe Mode / Autonomous Loop Paused / command error banners, thread header, Coordinator inbox indicator & engine switcher, zero-flicker Markdown chat timeline, tool call cards, prompt composer |
| `/` — Right Pane | Always mounted (`<aside>` #2) | 4 Tabs: `Inspector & Permissions`, `Task Board`, `Shared Context`, and `Diff & PR` | Live WebSocket sync & inbox telemetry, pending permission approval/denial, Shared Task Board (Kanban/List), SQLite-canonical Shared Context & Worker proposals queue, Web Worker Shiki diff viewer, and PR creation |
| `/` — Disconnected / Empty State | Transient / unconfigured | `Waiting for daemon connection…`, `Reconnect Now` button | Disables prompt/engine/permission mutations while offline and allows manual reconnect |

## 2. Common Vocabulary & Stable Selector Conventions

All harness interactions and manual checks use **ARIA roles, accessible names, labels, placeholders, and semantic attributes** rather than hashed CSS classes or brittle DOM indices:

- **Active project selector**: `combobox` with accessible name `"Active Project"` (`select[aria-label="Active Project"]`)
- **Thread engine selector**: `combobox` with accessible name `"Switch Thread Engine"` (`select[aria-label="Switch Thread Engine"]`)
- **WebSocket connection indicator**: `<span title="WebSocket: connected | connecting | reconnecting | disconnected">` + status badge in `Daemon Sync`
- **Thread heading**: `heading` level 1 (`main header h1`) displaying the currently selected thread title
- **Prompt composer**: `textbox` (`main textarea`) + `button` `"Send"` (and `"Stop Turn"` while a turn is active)
- **Permission actions**: `button` `"Approve"` and `button` `"Deny"` inside the `Permission Approval Tray` section
- **Right pane tabs**: `tablist` `"Right Inspector Tabs"` -> `tab` `"Inspector & Permissions"`, `tab` `"Task Board"`, `tab` `"Shared Context"`, and `tab` `"Diff & PR"`
- **Task Board controls**: `section` `"Shared Task Board"`, `button` `"Kanban View"` / `"List View"`, `checkbox` `"Show Cancelled Tasks"`, `select` `"Task Status: <title>"`, `button` `"Open Thread"`
- **Shared Context controls**: `section` `"Shared Context"`, `section` `"Worker Proposals Queue"` (`button` `"Accept"` / `"Reject"`), `group` `"Context Document Selector"` (`Goal`, `Architecture`, `Decisions`, `Discoveries`), `textbox` `"Context Entry Title"` / `"Context Entry Body"`, `button` `"Append Entry"`
- **Autonomous Guard controls**: `status` `"Autonomous Loop Paused"` banner + `button` `"Resume Autonomous Loop"`
- **Diff & PR controls**: `button` `"Refresh Diff"`, `textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, `button` `"Create PR"`
- **Worker creation form**: `button` `"+ Thread"` -> `textbox` placeholder `"Worker task title"` -> `button` `"Add"`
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
