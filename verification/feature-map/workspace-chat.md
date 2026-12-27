English | [日本語](./ja/workspace-chat.md)

# Workspace Chat & Streaming Timeline

## Sub-features

- On first launch or after **New chat**, type in `main [data-welcome="true"] textarea[aria-label="Message"]`. The first send creates history. Identify the current chat by `main[data-thread-id]`.
- **New project** needs only a name. Use **+ Add repository** and **Add this folder** for each folder, then **Make primary** to select a Git repository or local folder. Workers edit local folders directly. Changes shows the path and manifest evidence. Examples populate a draft. Save a goal and select **Plan this goal** to request parallel work.
- Every message has `data-message-id`, `data-message-role` and `data-message-status`. Consecutive completed tools in the same turn share a single expandable row. Failed, running and cancelled tools stay separate. **Stop Turn** is available during active turns with sufficient scope. Empty interrupted messages are hidden. Interrupted, failed, and empty completed turns render inline recovery banners with `button[data-turn-resume-button]` or `button[data-turn-retry-button]`. Completed workers can be archived individually via `button[data-archive-worker]` or in bulk via `button[data-cleanup-completed-workers]`. Restart-interrupted idle threads show `"Interrupted"` instead of `"Idle"`. Locate individual messages with `[data-message-id]`.
- **Project progress** shows work in progress, queued work, and items that need attention. When no such items remain, only active Arena comparison buttons are shown. Select a task to open its thread, **Changes** to review it in place, or **Compare** for an Arena. Chat shows up to two active comparisons, counting the action above the composer. **View all … comparisons in Tasks** opens the full queue.
- **Inbox** counts outstanding human decisions for this project independently of the coordinator's machine queue. The main composer suggests one action at a time. The priority order is approval, usage limit, input, comparison, task review, and proposed updates.

## How to get to it

On Desktop, open `[data-desktop-hosts-dialog]` from `[data-desktop-host-switcher]`. **Connect** keeps the view and **Show** switches it. The limit is one local and four remote hosts. Only with multiple connections, check `section[data-host-attention-list]` inside the left pane, `.ap-host-label[data-host-id]`, the composer's `aria-describedby` and the permission card's host name. Select a row to review approvals, questions, failures and Worker completions on that host. Notification clicks never reconnect a disconnected host.

Check that unsent attachments, Worker form input and ordinary question drafts survive a switch. New project dialog input, scroll position and expansion state reset. Version 1 excludes Decision, failover and Compare completion events from unsubscribed projects.
For projects that are not loaded, notifications for `untrusted` approval requests use the standard approval heading.

1. Open `/` to start an unfiled draft. Use **Toggle projects** to open the sidebar.
2. Enter text in **Message**. Shift+Enter adds a newline. Enter sends after IME composition ends.
3. Scroll up while streaming. The timeline holds the reading position until **Latest** or scrolling to the bottom resumes following.
4. Choose **Add to project**, select a project and click **Add chat**. Check history, open the Coordinator and type a draft. Switching the review target in Changes must preserve the draft and `main[data-thread-id]`.
5. Use **New worker** under Workers, fill `#new-worker-title` and add a thread. The count in `[data-worker-count]` matches the Worker rows in `section[aria-label="Workers"]` and the new conversation receives focus.
6. Switch projects and reload in the same tab. Check that the saved selection and draft return and subscriptions settle. A stale snapshot cannot switch back to the previous project.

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
3. Remove one file with `button[aria-label^="Remove "]` and send the rest with an empty body after upload using Enter or Send. Reload and check image and file chips in `[data-message-role="user"]`.
4. Selecting 11 files or over 50 MiB in total shows a composer error. Supervisor mode blocks attachments.

- Background inputs appear in collapsed `details[data-background-trigger]`. Expand to inspect the original text.

### Silent background checks

Consecutive silent turns share a closed `details[data-silent-turn-group="true"]`. A single check shows its headline when available. Expand it to inspect inputs, tools and replies. Select **Should have notified me** (`[data-flag-silent-turn]`) once per turn. Two flags among the latest 50 background turns propose briefing. New Cron schedules offer **Only wake when project or repo state changed (0 tokens when idle)**.
