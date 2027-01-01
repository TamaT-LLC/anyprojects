English | [日本語](./ja/inspector-and-permissions.md)

# Decisions and permissions

Start at `#ap-right[hidden]`. Use `[data-open-inbox]` to open `#tab-inspector`. Blocking approvals take precedence over suggestions in the count. Worker reminders `[data-remind-disclosure]` and resolved history `[data-recent-decisions-disclosure]` start collapsed.

Use the gear for `#tab-context`, `#tab-tasks`, `#tab-subs`, `#tab-settings` and `#tab-remote`. Unfiled chats offer only General and Remote. Expand `[data-manual-subscription-disclosure]` in Subscriptions for manual setup.

## Permission Approval Tray & Daemon Telemetry

### Changing permission modes

1. Set the project default in Project settings or the Coordinator composer. The Coordinator remains read-only. The English settings selector is `select[aria-label="Default tool execution permissions"]`.
2. In Worker and Chat threads choose standard approval, automatic approval within the worktree, or automatic approval for all permitted tools. Use project default clears the override. On mobile, check the effective default and explanation below the selector. Unfiled chats cannot inherit a project default. The English thread selector is `select[aria-label="Tool execution permissions"]`.
3. The selector is disabled while disconnected, in supervisor mode and before chat creation. Read-only threads hide it. Automatic approval never expands permissions for untrusted turns such as external subscriptions.

### Sub-features

- Each card explains the requested action and shows the input, source and conversation. **Tool details** discloses the underlying tool. **Bulk actions** keeps trusted approvals separate from external requests. **Deny All** includes both.
- Privileged permission and Decision cards show a badge, full input and a warning about individual approval and forced stopping in `[data-privileged-review]`. Supervisors see a disabled approval button and the reason, and can deny in the tray. Mode upgrade actions are hidden. Check the excluded count in `[data-privileged-excluded]` in Compare and Bulk actions. Deny All includes privileged requests.

- `perm-pending-tray`: Displays pending tool execution permission requests across the active project in `RightInspector` under `"Permission Approval Tray"`, highlighting requests belonging to the currently selected thread.
- `decision-queue`: Displays unified Phase 7 decisions in `section[aria-label="Decision Queue"]` (`article[data-decision-card]`) with 1-sentence question, structured `button[data-decision-option]` actions (highlighting recommended option + risk level, requiring a non-empty note for `reply` / `steer` actions, and offering `mark_done` on worker `needs_input` escalations), `[data-unsandboxed-warning]` banner for `human_approved_unsandboxed` `critical` approvals, `blockingScope.impactSummary`, and optional `"Decision response note"` (hidden for `supervisor` remote scope). Use these attributes to distinguish decisions and plans `[data-decision-card]`, `[data-execution-plan-card]`. Routing proposals from the Coordinator list current and proposed routes in `[data-routing-patch]`, with one `[data-routing-patch-slot]` row per slot. One button applies or dismisses them all, and `supervisor` cannot use either.
- `button[data-approve-folder-write]` enables shared writes for the attached folder before approving a trusted request. Only local and full clients see this action on writable threads.
- `perm-resolve-decision`: Provides explicit `"Approve"` and `"Deny"` buttons for every pending permission, dispatching `ResolvePermission` over WebSocket. On `standard`-mode trusted `execute` requests, also shows `button[data-approve-auto-worktree]` (`Approve & Auto-allow worktree`) to escalate the thread to `auto_worktree` in one click. Commands strip redundant worktree `cd` prefixes and show a display-only category badge (`data-permission-category`). `[data-escalation-reason]` shows why approval is needed on the permission card and on permission Decision cards. Older requests without a recorded reason omit it.
- `perm-recent-decisions`: Moves resolved permissions (`approved`, `denied`, `cancelled`, `expired`) into the `"Recent Decisions"` list and updates pending badge counts in both `LeftSidebar` and `RightInspector`.
- `daemon-sync-telemetry`: Displays WebSocket status (`connected` / `connecting` / `reconnecting` / `disconnected`), endpoint URL, truncated `epoch`, monotonic `durable seq`, and latest turn status/checkpoint.

### How to get to it (user POV)

1. Open **Inbox** or the approval notice above **Message**.
2. Verify the badge counts individual requests. The Inbox total also includes pending proposals, handoffs, blocked threads and reviews.
3. In the approval tray, review the action, origin, conversation and input. Expand **Tool details** for the underlying tool name and kind.
4. Click `"Approve"` or `"Deny"` on a pending card and confirm it moves out of the pending tray into `"Recent Decisions"` with an updated status badge.

5. For connection diagnostics, open **Settings & status** or use **Project settings** in project details.

### Driving it with harness

- **Preconditions**:
  - Harness initializes with seed pending permission `perm-seed-01` (`shell.exec`) and emits additional pending `fs.write` permissions during `SendPrompt` turns (capped at 4 concurrent pending requests). Locate the initial card with `[data-permission-card="perm-seed-01"]`.
  - WebSocket is `connected`. Inspect `[data-connection-status]`.
- **Scenario 1 — Approve / Deny resolution**:
  1. Open `button[data-open-inbox]` and verify `RightInspector` renders equal counts of `button` `"Approve"` and `button` `"Deny"`.
  2. Click `button` `"Approve"` or `button` `"Deny"` on a pending permission card.
  3. Assert the server receives `ResolvePermission`, broadcasts `permission.upserted`, and `"Recent Decisions"` becomes visible in `RightInspector`.
- **Scenario 2 — Offline guard & reload persistence**:
  1. Reload, open settings and verify `"Daemon Sync"` converges back to `connected` within 5 seconds and preserves prior resolved decisions from the stub daemon snapshot.
- Scenario 3 — Review a macOS privileged command individually
  1. Open the Inbox from `[data-privileged-notice]` on `thread-worker-01`. Check each `[data-privileged-argv]` and the input path warning in `[data-privileged-command-card]` under `[data-privileged-command-tray]`. This separate tray excludes these requests from both bulk approval and bulk denial of ACP permissions.
  2. Choose `[data-privileged-action="allow-once"]` or `[data-privileged-action="deny"]`. Both are disabled for supervisors and direct remote connections. The stub simulates execution and issues at most five requests including the seed.
  3. Enter a test value in `input[data-privileged-secret]` only for `[data-privileged-owner="true"][data-privileged-phase="awaiting_secret"]`. Choose `submit` or `cancel` via `data-privileged-action`, check the terminal `data-privileged-status` and close with `dismiss`.

- Scenario 4 — Hold and resume a plan
  1. Check `[data-request-swarm-progress]` in the request strip or expanded list. Select `[data-request-plan-hold]` and check that a pending permission keeps its priority. Otherwise expect “Stopping at next boundary” while work drains.
  2. Resume the same plan from `[data-execution-plan-card]`. Check that both controls update. In Evidence, select Worker — Verify Streaming and check the ordered reviews in `[data-evidence-review-rounds]`.

- Scenario 5 — Check provider versions and updates
  1. In project or `@chats` settings, find `[data-provider-updates]`. Check the version and source for each of the four providers using `[data-provider-card]` and `[data-provider-version]`.
  2. Use `[data-update-provider]` or `[data-update-all-providers]`. Check that busy controls are disabled, the last check time advances, and only connected local or full clients outside safe mode can start an update.

### Invariants & Gotchas

- **Bombadil properties**: `providerUpdateControlsValid`, `privilegedCommandControlsValid`, `exercisesPrivilegedCommand`, `permissionButtonsSymmetric`, `exercisesPermissionResolution`, `exercisesDecisionQueueAndEvidenceCard`, `nonAdoptableEvidenceDisablesAdoptAndPr`, `noNaNOrUndefinedText`, `safeModeNotUnexpectedlyActive`, `connectionConvergesToConnected`.
- **Button symmetry**: Every pending permission card must render both `"Approve"` and `"Deny"` (`approveButtonCount === denyButtonCount`). Both buttons are disabled whenever `!isConnected`.
- **Idempotent double-click handling**: Rapid exploratory clicks can send two `ResolvePermission` commands for the same `permissionId` before the delta returns; the stub daemon acknowledges already-resolved permissions idempotently without surfacing spurious error banners.
- **Pending cap in stub**: `harness-server.mjs` caps newly spawned pending permissions at `MAX_PENDING_PERMISSIONS = 4` so random exploration keeps the tray populated without unbounded DOM growth.
