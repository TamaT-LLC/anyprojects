# Engine Switching & Thread Orchestration

## Sub-features

- `engine-header-switch`: Switches a thread's `preferredEngine` (`claude`, `codex`, `antigravity`, `grok`) using the header `<select aria-label="Switch Thread Engine">`, plus optional `"Model"` / `"Effort"` overrides (`button` `"Configure Model and Effort"`), dispatching `SwitchEngine` and updating badges and composer placeholder.
- `engine-composer-quick-switch`: Quick-switch buttons for all 4 engines (`claude`, `codex`, `agy`, `grok`) in the composer footer dispatch the same `SwitchEngine` command.
- `thread-switch`: Selects between the Coordinator thread and Worker threads in `LeftSidebar`, updating `main header h1`, active timeline items, and `liveThreads` WebSocket subscriptions.
- `thread-create-worker`: Expands the `"+ Thread"` inline form in `LeftSidebar`, supports engine (`claude`, `codex`, `antigravity`, `grok`), optional model/effort, and `"Isolated Git Worktree"` toggle, creates a new worker thread via `CreateThread`, and immediately selects it.
- `project-switch-and-create`: Switches projects via the collapsible project tree (`section[data-project-node]` -> `"Select project <name>"`) or creates a new project (`"+ New"` -> `"Create Project"`) with its primary coordinator thread.

## How to get to it (user POV)

1. In the center header, open the `"Switch Thread Engine"` dropdown (or click `claude` / `codex` in the composer footer) and pick another engine.
2. Observe the engine badge in both the center header and the thread item in `LeftSidebar` update immediately after the delta arrives.
3. Click another thread under `Coordinator` or `Workers (N)` in `LeftSidebar` to switch timelines.
4. Click `"+ Thread"`, type a task title into `"Worker task title"`, pick an engine, and click `"Add"` to spawn and switch to a new worker thread.

## Driving it with harness

- **Preconditions**:
  - Connected to `harness-server.mjs` with active project `proj-harness-01` and initial threads `thread-coord-01` (`claude`) and `thread-worker-01` (`codex`).
- **Scenario 1 — Switch thread engine**:
  1. Locate `combobox` `"Switch Thread Engine"` (`select[aria-label="Switch Thread Engine"]`).
  2. Change its value to `"codex"`, `"antigravity"`, `"grok"`, or `"claude"` and dispatch `change`.
  3. Confirm the server increments `engine_switches`, increments `thread.revision`, broadcasts `thread.upserted`, and the UI reflects the selected engine without errors.
- **Scenario 2 — Thread switching & worker creation**:
  1. Click `button` `"+ Thread"`, fill `textbox` `"Worker task title"`, and click `button` `"Add"`.
  2. Confirm `Workers (N)` increments, the new thread is selected in `main header h1`, and switching back and forth between Coordinator and Worker threads preserves each thread's isolated timeline.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesEngineOrThreadInteraction`, `threePaneShellIntegrity`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `connectionConvergesToConnected`.
- **Subscription synchronization**: `App.tsx` runs a SolidJS effect that re-sends `subscribe` whenever `(projectId, selectedThreadId)` changes. `harness-server.mjs` responds with a fresh snapshot using the same `epoch`, and `store.ts` reconciles with `merge: true` while preserving `selectedThreadId`.
- **Controls disabled offline**: `select[aria-label="Switch Thread Engine"]` and composer quick-switch buttons are disabled while disconnected (`!isConnected`), so custom actions gate on `pageSnapshot.current.isConnected`.
- **Bounded thread creation**: In `web.spec.ts`, `createThreadActions` is gated with `threadCount < 5` so random exploration exercises creation without flooding the sidebar.
