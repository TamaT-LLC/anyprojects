English | [日本語](./ja/workspace-chat.md)

# Workspace Chat & Streaming Timeline

## Sub-features

- Select `button[data-fork-from-turn]` on a finished Coordinator or Worker turn. Check the default engine, enter an optional title and confirm **Fork from here**. Verify that `main[data-thread-id]` changes to the new Worker and the source remains available. Chat and supervisor sessions have no fork button.
- Under Settings, enter one relative path per line in `#project-worktree-copy-paths`. Check that `../bad` disables Save. Save valid paths and reload to verify blank lines and duplicates were removed.
- Use `[data-send-mode="queue"]` during a turn. Check Edit and Cancel in `[data-queued-next-prompt="true"]`, then Send now after Stop and during an autonomous Coordinator turn with a held reservation. Worker startup appears in `[data-thread-startup]`.
- Above the Coordinator composer, `[data-request-strip]` shows up to three open requests in priority order. Open all requests with `[data-request-all]` or history with `[data-request-closed]`. On mobile, `[data-request-summary]` counts only open requests and opens `[data-request-dialog]`. With no open requests, both the strip and summary disappear.
- With completed requests in the project, choose **Completed requests (N)** in ⌘K / Ctrl+K from Coordinator, Worker or Chat to open `[data-request-dialog]` on Coordinator. Select **Reply** on a `[data-request-id]` row. With no open requests, only the `[data-request-target]` chip appears. Select it to clear the target. Use `[data-request-toggle]` to close or reopen and `[data-request-jump]` to jump to the original message or latest report. Check `[data-request-status]` on the original message and `[data-action-request]` on the suggested action. The PR link opens the PR matching the current watch generation. It stays hidden while multiple watches are active.
- Find unread rows with `[data-unread]`. Select the count on a collapsed project (`[data-project-unread]`) to open its first unread thread. While reading older messages, use `[data-unread-jump]` to reach the bottom. The first new reply keeps its `[data-unread-divider]` until you send or switch threads.
- On first launch or after **New chat**, type in `main [data-welcome="true"] textarea[aria-label="Message"]`. The first send creates history. Identify the current chat by `main[data-thread-id]`.
- **New project** needs only a name. Use **+ Add repository** and **Add this folder** for each folder, then **Make primary** to select a Git repository or local folder. Workers edit local folders directly. Changes shows the path and manifest evidence. Examples populate a draft. Save a goal and select **Plan this goal** to request parallel work.
- Every message has `data-message-id`, `data-message-role` and `data-message-status`. Consecutive completed tools in the same turn share a single expandable row. Failed, running and cancelled tools stay separate. **Stop Turn** is available during active turns with sufficient scope. Empty interrupted messages are hidden. Interrupted, failed, and empty completed turns render inline recovery banners with `button[data-turn-resume-button]` or `button[data-turn-retry-button]`. Completed workers can be archived individually via `button[data-archive-worker]` or in bulk via `button[data-cleanup-completed-workers]`. Restart-interrupted idle threads show `"Interrupted"` instead of `"Idle"`. Locate individual messages with `[data-message-id]`.
- **Project progress** shows running, queued and attention-required work outside open requests. This includes Workers and comparisons that resume after a request closes. When no such items remain, only active Arena comparison buttons are shown. Select a task to open its thread, **Changes** to review it in place, or **Compare** for an Arena. Chat shows up to two active comparisons, counting the action above the composer. **View all … comparisons in Tasks** opens the full queue.
- **Attention** counts outstanding human decisions for this project independently of the coordinator's machine queue. The main composer suggests one action at a time. The priority order is approval, usage limit, input, comparison, task review, and proposed updates.

## How to get to it

On Desktop, open `[data-desktop-hosts-dialog]` from `[data-desktop-host-switcher]`. **Connect** keeps the view and **Show** switches it. The limit is one local and four remote hosts. Only with multiple connections, check `section[data-host-attention-list]` inside the left pane, `.ap-host-label[data-host-id]`, the composer's `aria-describedby` and the permission card's host name. Select a row to review approvals, questions, failures and Worker completions on that host. Notification clicks never reconnect a disconnected host.

Check that unsent attachments, Worker form input and ordinary question drafts survive a switch. New project dialog input, scroll position and expansion state reset. Version 1 excludes Decision, failover and Compare completion events from unsubscribed projects.
For projects that are not loaded, notifications for `untrusted` approval requests use the standard approval heading.

1. Open `/` to start an unfiled draft. Use **Toggle projects** to open the sidebar.
2. Enter text in **Message**. On desktop, Enter sends and Shift+Enter inserts a line break. On touch and mobile devices, Enter inserts a line break. Tap **Send** or press ⌘+Enter or Ctrl+Enter to send. Enter never sends during IME composition. With slash suggestions open on mobile, Enter still inserts a line break. Tap a suggestion to select it.
3. Scroll up while streaming. The timeline holds the reading position until **Latest** or scrolling to the bottom resumes following.
4. Choose **Add to project**, select a project and click **Add chat**. Check history, open the Coordinator and type a draft. Switching the review target in Evidence must preserve the draft and `main[data-thread-id]`.
5. Use **New worker** under Workers, fill `#new-worker-title` and add a thread. The count in `[data-worker-count]` matches the Worker rows in `section[aria-label="Workers"]` and the new conversation receives focus.
6. Switch projects and reload in the same tab. Check that the saved selection and draft return and subscriptions settle. A stale snapshot cannot switch back to the previous project.

## Groups and project completion

1. Choose **Create Group** or **Create Group from this Project** in a project menu. Use **Change Group** after work and delivery finish. **Also update Group default** starts unchecked in project settings. Archive and Trash support restoring a Group.
2. Toggle `[data-group-toggle]` and check `aria-expanded` without changing the selected thread or subscription. Open `[data-open-group]` or use **+** to focus the new project composer. In Space, changing `[data-space-group]` leaves desks and slots in place.
3. Send one sentence to create a project. Choose an existing target to enqueue instead. On touch and mobile devices, verify that Enter inserts a line break in Group Coordinator messages, new projects and direct replies. Send with **Send**, ⌘+Enter or Ctrl+Enter. On mobile, check the destination above each reply, switch targets with a draft, and try Enter during IME composition or resync. Open history from failed or interrupted cards. Only authorized users can see unread excerpts. Supervisor sees the active Group name only.
4. Expand **Group assets** to edit Shared Context. Load discoveries explicitly. In **Close project**, check `[data-blocker]`, consent to each subscription stop, review the additions and confirm via `[data-close-confirm]`. Undo uses the resulting architecture version and keeps the project archived.
5. Open **Ask the Group Coordinator** with `[data-group-talk]`. The first `[data-group-send]` starts a dedicated conversation. Use `[data-group-stop]` during a turn and check that the partial reply stays visible and a new message can be sent. If the turn fails before a reply starts, reopening the panel shows a failure notice at `[data-group-turn-failed]`. Closing the panel stops the stream and leaves child subscriptions unchanged. Use `[data-group-review-close]` to review a proposed closure and confirm it manually. Supervisors see neither the conversation nor proposals.
6. Each dispatch card `[data-inline-key]` stays below its original user message `[data-group-message]` through reconnections. Open history with `[data-dispatch-history]`, reply directly to the destination Coordinator or review closure with `[data-dispatch-close]`. **Needs attention and recent results** `[data-group-strip]` includes entries `[data-strip-key]` whose messages have left the last 40. Failed, cancelled, interrupted and unknown outcomes are distinct from success.
7. On a terminal entry, **Consult with result** `[data-group-consult]` appends only the confirmed project name (or a placeholder), outcome, observed merged PR numbers and verified landed SHAs to `[data-group-draft]`. Excerpts stay out. The Group Coordinator starts only when the user sends the message. Supervisors receive no conversation, cards, index or consultation controls.
8. On a **Held** card `[data-intake-hold="held"]`, check the preceding project `[data-intake-predecessor]`, the wait for work completion or landing `[data-intake-gate]` and its outcome `[data-intake-outcome]`. Failed, cancelled and untrusted predecessors move a reservation to the top of Group Home and the index. Reservations also need attention if a prerequisite cannot be verified `[data-intake-warning="unavailable"]` or all predecessors succeeded but delivery remains on hold `[data-intake-warning="review"]`. Unavailable predecessors reveal no names or message text.
9. Choose **Send now** `[data-intake-release]` or **Cancel reservation** `[data-intake-cancel]` on Group Home, in the conversation or in the index. Both actions are available during preceding work. Sending disables all controls for that reservation. **Reservation cancelled** `[data-intake-hold="cancelled"]` removes the pending label and reply field and keeps the result in the index.
10. In the closure dialog, `[data-blocker="heldIntakes"]` counts reservations for this project. `[data-blocker="dependentReservations"]` counts later reservations waiting for unsettled work here. Either count blocks closure while positive.
11. After losing a creation or direct reply acknowledgement, resync and check `requestGroupDispatchReceipt`. Acceptance clears the draft, a missing receipt allows a manual retry with the same dispatch ID and a conflict shows an error. The client never resends automatically.
12. Bombadil opens Studio after Space in both languages at three widths, stops the running turn and checks the closure proposal. `groupDispatchIntegrity` checks keys, placement below the message, attention priority, status, history, reply destination and draft contents. `exercisesReservations` requires manual release inline and cancellation from the index. `exercisesGroupHome` also requires adding an older result to the draft. On a separate connection, `supervisorIsolation` checks that the conversation, cards, index and reservation controls stay hidden. The stub detects any detail request, reservation command or receipt lookup from that connection.

## Reviewing HTML

1. Inspect the source and any untrusted warning in `[data-html-artifact]`. **Copy HTML** and **Expand** grant no execution permission.
2. On verified macOS Desktop, read the WebRTC warning and start one card via `button[data-html-start]`. Expansion preserves the iframe. **Reload preview** recreates it. **Source** and **Stop preview** remove it.
3. Starting a third preview stops the first. Offscreen cards stay stopped when they return. Browsers, Windows and Linux Desktop, older main processes, Android, iOS and residual tokens allow source only. Markdown HTML remains inert.

## Interactive surfaces

Interactive Surfaces in the Inbox lists only the latest unsubmitted revision of each surface per thread. Open in conversation focuses the original card. Submission clears the entry until a newer revision arrives. Archived and trashed threads are excluded. `[data-interactive-inbox] [data-locate-surface]` → `[data-html-artifact-id]`.

1. Select `[data-open-surface]` on a `[data-interactive]` card. In `source-only` mode verify that `[data-surface-pane]` shows source with submission disabled.
2. On supported Desktop, use `[data-surface-start]` and edit a value. Resize across 1059 px and check that the iframe and its contentWindow survive. Switch hosts and check the unsaved warning and stopped frame.
3. Open `[data-surface-review]` and verify every label and value. Only `[data-surface-submit]` sends. Verify that busy, old, untrusted and supervisor views cannot submit. Reopening a submitted revision requires explicit resubmission.

## Moving chats

1. After an unfiled chat receives a reply, select **Add to project → New project**. Edit the name suggested from the first line and choose **Create & move**.
2. Create another chat in a project. Select **Move chat → Remove from project → Remove**. Check for duplicates on a second device.
3. Drop `[data-chat-item="true"]` onto an existing project. Reload and verify selection and history. On a local server check that **Inbox → Chat files** shows the same folder.
4. Bombadil exercises both flows with `exercisesUnfiledChat` and `exercisesAddChatToProject`. `chatsAreUniqueAndSeparateFromWorkers` detects duplicates and chats listed as Workers.

## Handoff to Coordinator

1. In a project Chat, press `button[data-handoff-chat="true"]`. Verify the prompt is sent without confirmation and `main[data-thread-id]` switches to the Coordinator.
2. In an unfiled Chat, press the same button. Escape or an outside click closes `[data-handoff-menu="true"]`. Selecting `button[data-handoff-target-project]` moves the Chat, sends the prompt and navigates in one action.
3. Even with no projects, `button[data-handoff-new-project="true"]` creates one from the Chat title and opens its Coordinator. An active user turn queues the prompt. A full queue leaves the Chat unfiled and shows an error.

## Archive and trash

1. Open chat or project actions. Rename rejects whitespace alone and preserves Japanese names across reconnects.
2. Archive an idle item and restore it from **Archive**. Check history and uniqueness. Active items cannot be archived.
3. Cancel **Move to trash** and verify nothing changes. Confirm with a test item, check the deadline in Trash and restore it.
4. Try both project deletion options. Kept chats become unfiled. Chats trashed together return to the restored project. Both options preserve local repositories and files.
5. `libraryActionsAreSafe` checks that Workers lack chat menus and that deletion offers two mutually exclusive choices, explains retention and preserves files.
6. Move archived Workers to Trash individually with `button[data-trash-archived-worker]` or in bulk with `button[data-clear-archived-workers]`. Restore a Worker to the archived list or confirm **Delete permanently** in Trash.

## Repository connections

1. Create a project by name alone. Check its Coordinator and a Worker without Git.
2. In Settings, connect two repositories under `section[aria-label="Repositories"]`. Use **Make primary** and check that exactly one is primary.
3. Select a non-default target for a new Worker. A second Worker using **Workspace · No Git** should have no Git diff or PR controls.
4. Disconnect the target and confirm. Sending resumes only after reconnecting the same checkout at the original path. A different clone or missing legacy identity cannot resume it. Workspace Workers remain available.
5. Select the same repository in new Worker and `/ASK` drafts. Disconnect the last repository and reselect Workspace in both drafts. After completion, Changes shows a summary without Git controls.
6. A disconnected Worker blocks ordinary sends and `/fork`. Target Workspace for `/btw` or `/ask`, or another connected repository for `/arena`. The original target stays unchanged. Reconnect it and check both sidebar and header replace **Disconnected repository** with its name and sending resumes.
7. Enter a Worker title in `#new-worker-title`, switch projects and return. Add and Enter are disabled during loading. Check the draft, default repository and isolated Worktree selection afterward.

## Driving it with harness

- **Preconditions**:
  - Single-origin harness server running (`harness-server.mjs`) with initial project `proj-harness-01` and thread `thread-coord-01`.
  - Connection badge reports `WebSocket: connected`.
- **Scenario 1 — Prompt submission & Markdown streaming**:
  1. Locate `textbox` (`main textarea`) and verify it is enabled.
  2. Enter prompt text and dispatch `input`; click `button` `"Send"`.
  3. Assert a `[data-message-role="user"]` card appears once per ID and a `[data-message-role="assistant"]` card streams chunks until `streaming` badge clears and `"Stop Turn"` disappears.
  4. Verify safe `http://` Markdown links render as `<a href="http://...">` while `[click](javascript:alert(1))` renders as plain text with zero `<a href="javascript:...">` elements.
- **Scenario 2 — Turn cancellation**:
  1. While `button` `"Stop Turn"` is visible during streaming, click `"Stop Turn"`.
  2. Assert the active turn settles within 5 seconds (`streaming` badge and `"Stop Turn"` disappear) with zero command errors.

## Invariants & Gotchas

- **Bombadil properties**: `threePaneShellIntegrity`, `workerCountsMatchSidebar`, `noJavascriptLinks`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `streamingTurnConverges`, `connectionConvergesToConnected`, `reachesConnectedWorkspaceShell`, `exercisesPromptAndStreaming`.
- **Optimistic merge invariant**: Client generates `userMessageId` (ULID) and inserts the card optimistically; when the server broadcasts `message.started` with the same `id`, `store.ts` merges in-place so `noDuplicateMessageIds` never trips.
- **Zero-flicker completion**: `message.completed` includes UTF-16 `len`. When `existing.text.length === op.len`, `store.ts` flips only `status` without rewriting `text`; otherwise it issues `requestBody`.
- **Bounded snapshot & earlier history pagination**: Snapshots deliver the trailing 80 timeline items per thread with `timelinePagination`. When older items remain on the server, `button[data-load-older-history="true"]` (or scrolling near the top) loads previous pages via `requestTimelinePage`, preserves reading scroll position via `scrollHeight` delta, and displays `[data-older-history-error="true"]` with `button[data-retry-older-history="true"]` on failure.
- **File references** appear as a single chip with the filename and line range. Local and Full E2EE project clients open numbered code after sync and highlight the cited lines. The dialog offers path copying and a GitHub link when available.
- **Standalone Chat and read-only connections** open GitHub from the chip or reveal a copyable path when there is no link. The browser never navigates to `file:`.
- **XSS link guard**: `parseInlineMarkdown` only permits `https://`, `http://`, and `mailto:`. Any `javascript:`, `vbscript:`, or `data:text/html` link stays plain text.
- **Reload / mount window**: Right after initial navigation or `Reload`, WebSocket status transitions from `connecting` to `connected`. Actions keep `[1, "Wait"]` in `weighted([...])` and connection convergence uses `always(now(...).implies(eventually(...).within(5, "seconds")))`.

## Sending images and files

1. Use `button[aria-label="Attach files"]` to attach multiple files to a new chat and existing Coordinator and Worker threads. At 390 px check chips and removal buttons fit.
2. Drop files onto desktop history and paste an image into the composer. Plain text goes into the body. SVG files have no image preview.
3. Remove one file with `button[aria-label^="Remove "]` and send the rest with an empty body after upload using **Send** or, on desktop, Enter. Reload and check image and file chips in `[data-message-role="user"]`.
4. Selecting 11 files or over 50 MiB in total shows a composer error. Supervisor mode blocks attachments.

- Background inputs appear in collapsed `details[data-background-trigger]`. Expand to inspect the original text.

### Silent background checks

Consecutive silent turns share a closed `details[data-silent-turn-group="true"]`. A single check shows its headline when available. Expand it to inspect inputs, tools and replies. Select **Should have notified me** (`[data-flag-silent-turn]`) once per turn. Two flags among the latest 50 background turns propose briefing. New Cron schedules offer **Only wake when project or repo state changed (0 tokens when idle)**.

## Composer and quick actions

Check for at most one `[data-next-action-card]` immediately before `.ap-composer`. Open the permission chip and check the scope of `select[data-permission-mode-select]`. Use both ⌘K / Ctrl+K and `[data-open-command-palette]` to open Shared Context, Task Board and Compare. Check that /compare and /arena suggestions open the same dialog.

## `/btw` Slash Commands & Reminders

### Sub-features

- `slash-command-composer`: Pure parser (`apps/web/src/slash-commands.ts`) intercepts `/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>`, `/ask [--engine <id>] <question>` (read-only alias), `/fork [--engine <id>] [title]`, and `/arena <engine1,engine2,...> <prompt>` from the composer, backed by quick hint pills above the textarea (`section[aria-label="Slash Command Hints"]`).
- `btw-timeline-chips`: Renders non-blocking side-task completions in the Coordinator timeline as compact `btwChip` buttons (`button[data-btw-chip-id]`) displaying the `/btw` pill, `EngineBadge`, optional `read-only` badge, live `ThreadStatusDot` + status pill, title, and one-click jump to the spawned worker thread without waking or blocking the Coordinator.
- `worker-remind-later`: Exposes a `section[aria-label="Remind Later"]` control in `RightInspector` on Worker threads with quick presets (`+15m`, `+1h`, `Tomorrow 9:00`) dispatching `ScheduleReminder`.
- `reminders-sidebar-section`: Moves `reminded` worker threads out of Active Workers into a dedicated `section[aria-label="Reminders"]` in `LeftSidebar`, showing scheduled target time, optional note, thread jump, and a `"Wake"` (`CancelReminder`) button.

### How to get to it (user POV)

1. In the Coordinator composer, open **Commands** and choose a slash command (`/btw`, `/ask`, `/fork`, `/arena`) or type `/btw --engine codex --read-only Check token expiry` and use **Send** or, on desktop, `Enter`.
2. Observe a compact `btwChip` card appear directly in the Coordinator timeline (without starting a Coordinator turn); click the chip to open the `/btw` worker thread.
3. Select any Worker thread in `LeftSidebar`, open the **Inbox** tab in `RightInspector`, and click `+15m`, `+1h`, or `Tomorrow 9:00` under `"Remind Later"`.
4. Confirm the worker moves from `Workers` into `Reminders` in `LeftSidebar`, then click `"Wake"` to return it to Active Workers immediately.

### Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `thread-reminded-01` (`"Worker — Deferred Audit"`, `status: reminded`) in `section[aria-label="Reminders"]`.
- **Scenario 1 — `/btw` and `/ask` non-blocking dispatch**:
  1. Enter `/btw --engine codex --read-only Check Phase 4 chip rendering` into `main textarea` and click `"Send"`.
  2. Confirm `harness-server.mjs` increments `btw_spawned`, broadcasts `thread.upserted` + `btw.spawned` without creating a Coordinator turn, and a `button[data-btw-chip-id]` renders in the Coordinator timeline with `data-btw-readonly="true"`.
- **Scenario 2 — Wake & schedule Reminders**:
  1. Open project navigation if hidden and locate `[data-reminder-thread="thread-reminded-01"]` inside `section[aria-label="Reminders"]` and click `button[data-reminder-wake]`.
  2. Confirm `harness-server.mjs` increments `reminders_cancelled`, broadcasts `thread.upserted` with `status: "idle"`, and the thread moves back into Active Workers.
  3. On a Worker thread in **Inbox**, click `button[data-remind-preset="15m"]` and confirm `reminders_scheduled` increments and the worker re-appears in `Reminders`.

### Invariants & Gotchas

- **Bombadil properties**: `exercisesBtwSlashCommand`, `exercisesReminders`, `threePaneShellIntegrity`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `noConsoleErrors`, `noUncaughtExceptions`.
- **No Coordinator wake on `/btw`**: `BtwRequested` never dispatches a Coordinator turn or inserts a `user` message into the Coordinator timeline; only `btwChip` is appended.
- **Safe reminder timestamp formatting**: `formatReminderTime` guards against `null` and `NaN`, returning `"Scheduled"` so `noNaNOrUndefinedText` never trips.
- **Inline slash syntax errors**: Malformed slash commands show a local inline hint (`[data-slash-error="true"]`) near the composer without emitting a server `command.error` banner.
- In Coordinator and Worker threads, confirming `/compare` with **Send** or, on desktop, Enter opens Compare with any prompt following the command prefilled. The built-in option takes precedence over matching engine commands regardless of case. Review actions without a target thread open the Task Board.

## Saved images

Open `[data-media-preview-trigger]` and choose `[data-image-annotate]`. Tap and drag on `[data-image-layer]`. Check numbered `[data-image-pin]` markers, comment, remove a pin and test arrow keys in both fields. Use `[data-image-insert]` to check composer focus and the Coordinator reply target. Reopen and use `[data-image-send]` to check that acknowledgement clears the submitted pins.
