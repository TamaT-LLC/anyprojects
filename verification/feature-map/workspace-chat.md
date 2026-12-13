# Workspace Chat & Streaming Timeline

## Sub-features

- The project name and goal link sit above Main chat. Use `main[data-thread-id]` to identify the live thread.
- The empty workspace offers **Add local repository**. After creation, the starter buttons fill the **Message** field without sending. Once a goal is saved, **Plan this goal** prepares a request to break it into parallel tasks for review.
- Every message has `data-message-id`, `data-message-role` and `data-message-status`. Consecutive completed tools in the same turn share a single expandable row. Failed, running and cancelled tools stay separate. **Stop Turn** is available during active turns with sufficient scope.
- **Project progress** groups tracked work and independent workers. Select a task to open its thread, **Changes** to review it in place, or **Compare** for an Arena. Chat shows up to two active comparisons, counting the action above the composer. **View all … comparisons in Tasks** opens the full queue.
- **Inbox** counts outstanding human decisions for this project independently of the coordinator's machine queue. The main composer suggests one action at a time. The priority order is approval, usage limit, input, comparison, task review, and proposed updates.

## How to get to it

1. Open `/`. The harness initially selects the coordinator. Use **Toggle projects** if the navigation is hidden.
2. Enter text in **Message**. Shift+Enter adds a newline. Enter sends after IME composition ends.
3. Scroll up while streaming. The timeline holds the reading position until **Latest** or scrolling to the bottom resumes following.
4. Draft another message, open a worker diff from progress and switch the target in **Review changes in**. Verify the draft and `main[data-thread-id]` stay unchanged.
5. Use **New worker** under Workers and add a thread. The worker count matches the rows in `section[aria-label="Workers"]` and the new conversation receives focus.
6. Switch projects and reload in the same tab. Check that the saved selection and draft return and subscriptions settle. A stale snapshot cannot switch back to the previous project.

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
- **XSS link guard**: `parseInlineMarkdown` only permits `https://`, `http://`, and `mailto:`. Any `javascript:`, `vbscript:`, or `data:text/html` link stays plain text.
- **Reload / mount window**: Right after initial navigation or `Reload`, WebSocket status transitions from `connecting` to `connected`. Actions keep `[1, "Wait"]` in `weighted([...])` and connection convergence uses `always(now(...).implies(eventually(...).within(5, "seconds")))`.
