English | [日本語](./ja/diff-and-pr.md)

# Diff Viewer, Worktree Conflicts & Pull Requests

## Sub-features

- Select **Changes** in the project tabs (`#tab-diff`) to open `section[aria-label="Diff and Pull Request"]`. **Review changes in** selects a thread independently of the main chat. Arena candidates have a link back to the comparison.
- `diff-viewer-shiki-worker`: Renders changed files (`+add / -del`, `A`/`M`/`D`/`R` status badges) and unified diffs with fixed `20px` monospace `.ap-diff-line` rows. Plain monospace renders immediately to lock row height (zero layout shift), while `apps/web/src/workers/shiki-worker.ts` highlights syntax tokens off the main thread using Shiki's JS RegExp engine.
- `diff-refresh`: Clicking `button` `"Refresh Diff"` (or opening **Changes** on a thread with no cached diff) sends `{ t: "requestDiff", threadId }` and updates `store.state.diffs[threadId]` on `{ t: "diff", diff }`.
- `worktree-conflict-badges`: Displays a worker warning in `LeftSidebar`, a conflict summary in the Inbox (with a quick `"View Diff"` button), and as a full `Worktree Conflict Warning` banner in `DiffViewer` whenever `conflictThreadIds` or `conflictDetails` are present.
- `create-pull-request`: Inline PR form (`textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, submit `button[data-create-pr-button]` `"Create PR"`) dispatches `CreatePullRequest` and renders created PR cards with safe `https?://` `"Open PR ↗"` links on `pr.created`. Locate the form with `[data-pr-form]`.
- `evidence-card-and-gate`: `section[aria-label="Verification Evidence"]` (`[data-evidence-card]`) renders status badge `[data-evidence-badge][data-evidence-status]`, bound `baseSha` / `mergedTreeHash` / `headTreeHash`, `TestDeltaSummary` warnings (`[data-evidence-warning]`), flaky count (`[data-evidence-flaky]`), independent `ReviewVerdict` (`[data-evidence-verdict]`), and `button[data-run-verification]` (`"Run Verification"`). `Create PR` is disabled (`[data-pr-evidence-blocked]`) whenever evidence is `contract_partial`, `stale`, `failed`, `unmergeable`, `awaiting_approval`, `running`, or `unverifiable`. Read the status from `[data-evidence-status]`.

## How to get to it (user POV)

1. For an active worker with write access, select **Changes** in **Project progress**. After the worker finishes, use **Ready for review** or **Tasks** to review unmerged changes. You can also select **Changes** in the header. On compact screens use **Toggle project details** and **Changes**.
2. Choose the target in **Review changes in**. The conversation stays on its current thread. Changing the active chat or project resets the review target.
3. Read the summary, next steps and conflicted files when available. Inspect the changed files list (`+add / -del`) and click any file to view its syntax-highlighted unified diff; click `"Refresh Diff"` to re-query the latest checkpoint diff.
4. Open **Prepare a pull request**. Fill `"PR Title"` (and optional `"PR Body"`, `"Base Branch"`, `"Draft PR"`) and click `"Create PR"` to dispatch `CreatePullRequest` and display the resulting PR link.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `thread-worker-01` with worktree `ap/verify-streaming-01` and a conflict against `thread-coord-01` on `["src/auth.ts", "src/sync.ts"]`.
- **Scenario 1 — Inspect Shiki-highlighted diff**:
  1. Open the panel with `button[data-open-details]` if hidden. Click `button[role="tab"][aria-label="Changes"]` and verify the review selector matches `[data-review-thread-id]`.
  2. Confirm `harness-server.mjs` receives `{ t: "requestDiff", threadId }`, increments `ws_diff_requests`, and returns a deterministic multi-file diff (`src/auth.ts`, `docs/phase2-notes.md`).
  3. Open `button[data-review-file]`. Focus the **Changes in &lt;path&gt;** region and scroll with the arrow keys. Confirm `.ap-diff-line` rows render with fixed `20px` height and zero console errors / uncaught exceptions as the Shiki Web Worker streams token colors.
- **Scenario 2 — Create Pull Request**:
  1. Open **Prepare a pull request**. Fill `input[aria-label="PR Title"]` and `textarea[aria-label="PR Body"]`, then click `"Create PR"`.
  2. Confirm `harness-server.mjs` increments `prs_created`, broadcasts `pr.created`, and the UI renders an `"Open PR ↗"` link with a safe `http(s)://` href.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesDiffAndPrTab`, `changesMatchReviewSelection`, `exercisesReviewAcrossThreads`, `nonAdoptableEvidenceDisablesAdoptAndPr`, `exercisesDecisionQueueAndEvidenceCard`, `noJavascriptLinks`, `noConsoleErrors`, `noUncaughtExceptions`, `noUnexpectedHttp5xx`, `threePaneShellIntegrity`, `permissionButtonsSymmetric`.
- **Zero layout shift**: Every diff row uses `.ap-diff-line` (`line-height: 20px; min-height: 20px`) before and after Shiki tokens arrive, and `highlightLinesWithShiki` guarantees exact line-count parity with the input lines.
- **Offline / test fallback**: When `Worker` is unavailable (e.g., Vitest node/jsdom) or encounters an error, `createShikiHighlightClient` falls back cleanly to plain monospace tokens without throwing.
- **Safe PR links**: `DiffViewer` validates every `prUrl` against `/^https?:\/\//i` before rendering an anchor, preserving `noJavascriptLinks`. In `harness-server.mjs`, stub PR URLs point to `${origin}/#pr-<N>` so automated Bombadil clicks remain single-origin.
