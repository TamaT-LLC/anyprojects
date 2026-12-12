# Workspace Chat & Streaming Timeline

## Sub-features

- `chat-shell`: Renders the 3-pane workspace shell (`LeftSidebar`, `ChatTimeline`, `RightInspector`) and automatically connects to the daemon WebSocket to hydrate the initial snapshot.
- `chat-send-prompt`: Accepts user input in the composer (`Enter` or `"Send"` button), inserts an optimistic `"You"` message card immediately, and dispatches a `SendPrompt` command.
- `chat-stream-markdown`: Incrementally appends UTF-16 offset `stream` frames into the active `"Agent"` message card without layout shift or duplicate cards, sealing completed Markdown blocks and sanitizing links.
- `chat-cancel-turn`: Exposes the `"Stop Turn"` button while a turn is `requested`, `dispatched`, or `streaming`, sending `CancelTurn` and transitioning the in-flight message to `interrupted`.

## How to get to it (user POV)

1. Open `/` in the browser; the workspace automatically connects to `/ws` and selects the default project's coordinator thread (`"Coordinator — Harness Session"`).
2. Read the current thread title in the center header (`h1`) and existing timeline items (messages and tool call cards).
3. Type a prompt into the composer textbox (`"Message Claude Code… (Enter to send, Shift+Enter for newline)"`) and press `Enter` or click `"Send"`.
4. Observe the optimistic `"You"` message appear, followed by the `"Agent"` card streaming Markdown chunks and settling into a completed state (or click `"Stop Turn"` mid-stream to interrupt).

## Driving it with harness

- **Preconditions**:
  - Single-origin harness server running (`harness-server.mjs`) with initial project `proj-harness-01` and thread `thread-coord-01`.
  - Connection badge reports `WebSocket: connected`.
- **Scenario 1 — Prompt submission & Markdown streaming**:
  1. Locate `textbox` (`main textarea`) and verify it is enabled.
  2. Enter prompt text and dispatch `input`; click `button` `"Send"`.
  3. Assert a `"You"` message card appears once (zero duplicate ID suffixes) and an `"Agent"` card streams chunks until `streaming` badge clears and `"Stop Turn"` disappears.
  4. Verify safe `http://` Markdown links render as `<a href="http://...">` while `[click](javascript:alert(1))` renders as plain text with zero `<a href="javascript:...">` elements.
- **Scenario 2 — Turn cancellation**:
  1. While `button` `"Stop Turn"` is visible during streaming, click `"Stop Turn"`.
  2. Assert the active turn settles within 5 seconds (`streaming` badge and `"Stop Turn"` disappear) with zero command errors.

## Invariants & Gotchas

- **Bombadil properties**: `threePaneShellIntegrity`, `noJavascriptLinks`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `streamingTurnConverges`, `connectionConvergesToConnected`, `reachesConnectedWorkspaceShell`, `exercisesPromptAndStreaming`.
- **Optimistic merge invariant**: Client generates `userMessageId` (ULID) and inserts the card optimistically; when the server broadcasts `message.started` with the same `id`, `store.ts` merges in-place so `noDuplicateMessageIds` never trips.
- **Zero-flicker completion**: `message.completed` includes UTF-16 `len`. When `existing.text.length === op.len`, `store.ts` flips only `status` without rewriting `text`; otherwise it issues `requestBody`.
- **XSS link guard**: `parseInlineMarkdown` only permits `https://`, `http://`, and `mailto:`. Any `javascript:`, `vbscript:`, or `data:text/html` link stays plain text.
- **Reload / mount window**: Right after initial navigation or `Reload`, WebSocket status transitions from `connecting` to `connected`. Actions keep `[1, "Wait"]` in `weighted([...])` and connection convergence uses `always(now(...).implies(eventually(...).within(5, "seconds")))`.
