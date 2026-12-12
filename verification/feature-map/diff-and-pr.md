# Diff Viewer, Worktree Conflicts & Pull Requests

## Sub-features

- `right-pane-tabs`: Switches the right inspector pane (`<aside>` #2) via `role="tablist"` (`"Right Inspector Tabs"`) between `tab` `"Inspector & Permissions"` and `tab` `"Diff & PR"`.
- `diff-viewer-shiki-worker`: Renders changed files (`+add / -del`, `A`/`M`/`D`/`R` status badges) and unified diffs with fixed `20px` monospace `.ap-diff-line` rows. Plain monospace renders immediately to lock row height (zero layout shift), while `apps/web/src/workers/shiki-worker.ts` highlights syntax tokens off the main thread using Shiki's JS RegExp engine.
- `diff-refresh`: Clicking `button` `"Refresh Diff"` (or opening `"Diff & PR"` on a thread with no cached diff) sends `{ t: "requestDiff", threadId }` and updates `store.state.diffs[threadId]` on `{ t: "diff", diff }`.
- `worktree-conflict-badges`: Displays `! Conflicts: <files>` badges in `LeftSidebar`, in the Inspector tab (with a quick `"View Diff"` button), and as a full `Worktree Conflict Warning` banner in `DiffViewer` whenever `conflictThreadIds` or `conflictDetails` are present.
- `create-pull-request`: Inline PR form (`textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, submit `button` `"Create PR"`) dispatches `CreatePullRequest` and renders created PR cards with safe `https?://` `"Open PR ↗"` links on `pr.created`.

## How to get to it (user POV)

1. Select a thread in `LeftSidebar` (worker threads with conflicting checkpoints display `! Conflicts: <files>`).
2. In the right pane header, click the `"Diff & PR"` tab (or `"View Diff"` on the conflict banner).
3. Inspect the changed files list (`+add / -del`) and click any file to view its syntax-highlighted unified diff; click `"Refresh Diff"` to re-query the latest checkpoint diff.
4. Fill `"PR Title"` (and optional `"PR Body"`, `"Base Branch"`, `"Draft PR"`) and click `"Create PR"` to dispatch `CreatePullRequest` and display the resulting PR link.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `thread-worker-01` with worktree `ap/verify-streaming-01` and a conflict against `thread-coord-01` on `["src/auth.ts", "src/sync.ts"]`.
- **Scenario 1 — Inspect Shiki-highlighted diff**:
  1. Click `button[role="tab"][aria-label="Diff & PR"]`.
  2. Confirm `harness-server.mjs` receives `{ t: "requestDiff", threadId }`, increments `ws_diff_requests`, and returns a deterministic multi-file diff (`src/auth.ts`, `docs/phase2-notes.md`).
  3. Confirm `.ap-diff-line` rows render with fixed `20px` height and zero console errors / uncaught exceptions as the Shiki Web Worker streams token colors.
- **Scenario 2 — Create Pull Request**:
  1. Fill `input[aria-label="PR Title"]` and `textarea[aria-label="PR Body"]`, then click `"Create PR"`.
  2. Confirm `harness-server.mjs` increments `prs_created`, broadcasts `pr.created`, and the UI renders an `"Open PR ↗"` link with a safe `http(s)://` href.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesDiffAndPrTab`, `noJavascriptLinks`, `noConsoleErrors`, `noUncaughtExceptions`, `noUnexpectedHttp5xx`, `threePaneShellIntegrity`, `permissionButtonsSymmetric`.
- **Zero layout shift**: Every diff row uses `.ap-diff-line` (`line-height: 20px; min-height: 20px`) before and after Shiki tokens arrive, and `highlightLinesWithShiki` guarantees exact line-count parity with the input lines.
- **Offline / test fallback**: When `Worker` is unavailable (e.g., Vitest node/jsdom) or encounters an error, `createShikiHighlightClient` falls back cleanly to plain monospace tokens without throwing.
- **Safe PR links**: `DiffViewer` validates every `prUrl` against `/^https?:\/\//i` before rendering an anchor, preserving `noJavascriptLinks`. In `harness-server.mjs`, stub PR URLs point to `${origin}/#pr-<N>` so automated Bombadil clicks remain single-origin.
