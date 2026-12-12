# Shared Task Board

## Sub-features

- `task-board-views`: Switches between `"Kanban View"` (columns `queued` / `in_progress` / `review` / `merged`) and `"List View"` inside `<section aria-label="Shared Task Board">`, with an optional `"Show Cancelled Tasks"` checkbox filter.
- `task-card-telemetry`: Renders each task's title, status badge, assigned Worker `EngineBadge` and thread title, latest `checkpoint` (or `finish`) summary, worktree `! Conflicts:` badge when conflicting, and safe `https?://` `"Open PR ↗"` link when a PR exists for the assigned thread.
- `task-jump-to-thread`: Clicking `"Open Thread"` (`button[aria-label="Jump to thread for <title>"]`) selects the assigned Worker thread in the center chat timeline.
- `task-status-transition`: Selecting a new status in `select[aria-label="Task Status: <title>"]` dispatches `UpdateTaskStatus` over WebSocket and updates the card position/badge on `task.upserted`.

## How to get to it (user POV)

1. In the right pane tab bar (`tablist` `"Right Inspector Tabs"`), click the `"Task Board"` tab.
2. Toggle between `"Kanban"` and `"List"` views, or check `"Show Cancelled Tasks"` to inspect cancelled items.
3. Inspect each task card's engine badge, latest checkpoint summary, conflict badge, and PR link.
4. Click `"Open Thread"` to jump directly to the assigned Worker thread, or change the status dropdown (`Queued` / `In Progress` / `Review` / `Merged` / `Cancelled`) to transition the task.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `task-seed-01` (`"Verify Streaming & Checkpoint Diff"`, `status: in_progress`, assigned to `thread-worker-01` with checkpoint summary and conflict details) and `task-seed-02` (`"Audit Coordinator Read-Only Guard"`, `status: queued`).
- **Scenario 1 — Transition task status & toggle views**:
  1. Click `button[role="tab"][aria-label="Task Board"]`.
  2. Verify `section[aria-label="Shared Task Board"]` renders seeded `article[data-task-id]` cards.
  3. Change `select[aria-label^="Task Status:"]` to `"review"` or `"merged"`.
  4. Confirm `harness-server.mjs` increments `task_status_updates`, broadcasts `task.upserted`, and the card's `data-task-status` updates without errors.
  5. Click `button[aria-label="List View"]` and `button[aria-label="Kanban View"]` and confirm cards remain intact.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesTaskBoardTab`, `threePaneShellIntegrity`, `noJavascriptLinks`, `noNaNOrUndefinedText`, `noConsoleErrors`, `noUncaughtExceptions`.
- **Safe PR link guard**: Task card PR links validate `prUrl` against `/^https?:\/\//i` before rendering an `<a>` element, preserving `noJavascriptLinks`.
- **Offline safety**: Status transition `<select>` controls are disabled whenever `!isConnected`.
- **Phase 1/2 tab preservation**: Adding `"Task Board"` and `"Shared Context"` tabs preserves the exact accessible names `"Inspector & Permissions"` and `"Diff & PR"` inside `role="tablist"`.
