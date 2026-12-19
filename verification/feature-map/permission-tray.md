# Permission Approval Tray & Daemon Telemetry

## Permission Mode の切り替え

1. Project Settings の `select[aria-label="Default tool execution permissions"]` または Coordinator の Composer でプロジェクト既定を変更する。Coordinator 自体は読み取り専用のまま。
2. Worker / Chat の `select[aria-label="Tool execution permissions"]` で、通常の承認・作業フォルダ内のコマンド自動承認・許可されたツール全般の自動承認を区別する。Use project default で上書きを解除し、モバイル幅では有効な既定値と説明を選択欄直下に表示する。未所属 Chat にこの選択肢はない。
3. 未接続、supervisor、新規 Chat の作成前は変更できない。readOnly のスレッドでは非表示。外部 Subscription などの untrusted ターンには自動承認の拡大を適用しない。

## Sub-features

- Each card explains the requested action and shows the input, source and conversation. **Tool details** discloses the underlying tool. **Bulk actions** keeps trusted approvals separate from external requests. **Deny All** includes both.

- `perm-pending-tray`: Displays pending tool execution permission requests across the active project in `RightInspector` under `"Permission Approval Tray"`, highlighting requests belonging to the currently selected thread.
- `decision-queue`: Displays unified Phase 7 decisions in `section[aria-label="Decision Queue"]` (`article[data-decision-card]`) with 1-sentence question, structured `button[data-decision-option]` actions (highlighting recommended option + risk level, requiring a non-empty note for `reply` / `steer` actions, and offering `mark_done` on worker `needs_input` escalations), `[data-unsandboxed-warning]` banner for `human_approved_unsandboxed` `critical` approvals, `blockingScope.impactSummary`, and optional `"Decision response note"` (hidden for `supervisor` remote scope).
- `perm-resolve-decision`: Provides explicit `"Approve"` and `"Deny"` buttons for every pending permission, dispatching `ResolvePermission` over WebSocket. On `standard`-mode trusted `execute` requests, also shows `button[data-approve-auto-worktree]` (`Approve & Auto-allow worktree`) to escalate the thread to `auto_worktree` in one click. Commands strip redundant worktree `cd` prefixes and show a display-only category badge (`data-permission-category`).
- `perm-recent-decisions`: Moves resolved permissions (`approved`, `denied`, `cancelled`, `expired`) into the `"Recent Decisions"` list and updates pending badge counts in both `LeftSidebar` and `RightInspector`.
- `daemon-sync-telemetry`: Displays WebSocket status (`connected` / `connecting` / `reconnecting` / `disconnected`), endpoint URL, truncated `epoch`, monotonic `durable seq`, and latest turn status/checkpoint.

## How to get to it (user POV)

1. Open **Inbox** or the approval notice above **Message**.
2. Verify the badge counts individual requests. The Inbox total also includes pending proposals, handoffs, blocked threads and reviews.
3. In the approval tray, review the action, origin, conversation and input. Expand **Tool details** for the underlying tool name and kind.
4. Click `"Approve"` or `"Deny"` on a pending card and confirm it moves out of the pending tray into `"Recent Decisions"` with an updated status badge.

5. For connection diagnostics, open **Settings & status** or use **Project settings** in project details.

## Driving it with harness

- **Preconditions**:
  - Harness initializes with seed pending permission `perm-seed-01` (`shell.exec`) and emits additional pending `fs.write` permissions during `SendPrompt` turns (capped at 4 concurrent pending requests).
  - WebSocket is `connected`.
- **Scenario 1 — Approve / Deny resolution**:
  1. Open `button[data-open-inbox]` and verify `RightInspector` renders equal counts of `button` `"Approve"` and `button` `"Deny"`.
  2. Click `button` `"Approve"` or `button` `"Deny"` on a pending permission card.
  3. Assert the server receives `ResolvePermission`, broadcasts `permission.upserted`, and `"Recent Decisions"` becomes visible in `RightInspector`.
- **Scenario 2 — Offline guard & reload persistence**:
  1. Reload, open settings and verify `"Daemon Sync"` converges back to `connected` within 5 seconds and preserves prior resolved decisions from the stub daemon snapshot.

## Invariants & Gotchas

- **Bombadil properties**: `permissionButtonsSymmetric`, `exercisesPermissionResolution`, `exercisesDecisionQueueAndEvidenceCard`, `nonAdoptableEvidenceDisablesAdoptAndPr`, `noNaNOrUndefinedText`, `safeModeNotUnexpectedlyActive`, `connectionConvergesToConnected`.
- **Button symmetry**: Every pending permission card must render both `"Approve"` and `"Deny"` (`approveButtonCount === denyButtonCount`). Both buttons are disabled whenever `!isConnected`.
- **Idempotent double-click handling**: Rapid exploratory clicks can send two `ResolvePermission` commands for the same `permissionId` before the delta returns; the stub daemon acknowledges already-resolved permissions idempotently without surfacing spurious error banners.
- **Pending cap in stub**: `harness-server.mjs` caps newly spawned pending permissions at `MAX_PENDING_PERMISSIONS = 4` so random exploration keeps the tray populated without unbounded DOM growth.
