English | [日本語](./ja/engine-switching.md)

# Engine Switching & Thread Orchestration

## Sub-features

- `engine-composer-switch`: Choose the model and reasoning effort in the composer or the new Worker form. The English dialog titles are `Choose model`, `Reasoning effort`.
- `thread-switch`: Selects between the Coordinator thread and Worker threads in `LeftSidebar`, updating `main header h1`, active timeline items, and `liveThreads` WebSocket subscriptions.
- `thread-create-worker`: Expands the `"New worker"` inline form in `LeftSidebar`, supports engine (`claude`, `codex`, `antigravity`, `grok`), optional model/effort, and `"Isolated Git Worktree"` toggle, creates a new worker thread via `CreateThread`, and immediately selects it.
- `project-switch-and-create`: Switches projects via the collapsible project tree (`section[data-project-node]` -> `"Select project <name>"`) or creates a new project (`"New project"` -> `"Create Project"`) with its primary coordinator thread.

## How to get to it (user POV)

1. Click the model name and choose a provider and model. Search across engines and use the arrow keys and Enter to select a result.
2. Check that the sidebar icons for chats and Workers match the composer. Codex uses the white OpenAI Blossom.
3. Click another thread under `Main chat` or `Workers` in `LeftSidebar` to switch timelines. Check the selected thread with `main[data-thread-id]`.
4. Click `"New worker"`, type a task title into `#new-worker-title`, pick an engine, and click `"Add"` to spawn and switch to a new worker thread.

## Driving it with harness

- **Preconditions**:
  - Connected to `harness-server.mjs` with active project `proj-harness-01` and initial threads `thread-coord-01` (`claude`) and `thread-worker-01` (`grok`).
- **Scenario 1 — Switch thread engine**:
  1. Click `main .ap-model-trigger` to open `dialog.ap-model-dialog`. In English the dialog also matches `dialog[aria-label="Choose model"]`.
  2. Browse `[data-provider="codex"]`. Escape preserves the current selection. Reopen and choose `[role="option"][data-engine="codex"][data-model=""]`.
  3. Confirm the server increments `engine_switches`, increments `thread.revision`, broadcasts `thread.upserted`, and the UI reflects the selected engine without errors.
- **Scenario 2 — Thread switching & worker creation**:
  1. Click `button` `"New worker"`, fill `textbox` `#new-worker-title`, and click `button` `"Add"`. The English placeholder is `"Worker task title"`.
  2. Confirm `Workers` increments, the new thread is selected in `main header h1`, and switching back and forth between Coordinator and Worker threads preserves each thread's isolated timeline.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesEngineOrThreadInteraction`, `threePaneShellIntegrity`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `connectionConvergesToConnected`.
- **Subscription synchronization**: `App.tsx` runs a SolidJS effect that re-sends `subscribe` whenever `(projectId, selectedThreadId)` changes. `harness-server.mjs` responds with a fresh snapshot using the same `epoch`, and `store.ts` reconciles with `merge: true` while preserving `selectedThreadId`.
- `providerIconsMatchEngine` checks the composer, provider tabs, search results, history and sidebar including reminded and archived Workers. Conversation badges use the same images. Icons stay on the left, with status and reminders on the right. Narrow rows prioritize status and time, retaining the provider tooltip and accessible name. Check the Coordinator block and connection dot.
- While offline, both `.ap-model-trigger` and `.ap-effort-trigger` are disabled. Retry after reconnecting.
- **Bounded thread creation**: In `web.spec.ts`, `createThreadActions` is gated with `threadCount < 6` so random exploration exercises creation without flooding the sidebar.
