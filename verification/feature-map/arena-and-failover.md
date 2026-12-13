# Arena Split Diff Comparison, Circuit Breaker & Quota Failover

## Sub-features

- `arena-sidebar-list`: Lists project Arenas inside `section[aria-label="Arenas"]` in `LeftSidebar` (`button[data-arena-item]`) with status pills (`running`, `ready`, `adopted`, `discarded`) and competing engine badges.
- `arena-split-view`: Clicking an Arena opens `ArenaSplitView` inside `<main aria-label="Arena Split Comparison">` with `<header><h1>{arena.title}</h1></header>`, `"← Back to Chat"` button, fairness snapshot metadata (`baseCommit` + `contextVersion`), `"Adoption Strategy"` (`Merge` vs `Create PR`), `"Discard Arena"` button, and side-by-side candidate columns (`article[data-arena-worker-id]`) displaying engine badge, turn status, `finish`/`checkpoint` summary, Shiki-highlighted unified diff (`.ap-diff-line`), and `"Adopt Winner"` button.
- `quota-failover-banner`: Renders pending `FailoverSuggestion` entries inside `section[aria-label="Failover Suggestions"]` at the top of `ChatTimeline` with `"Switch to <engine> & Continue"` (`AcceptFailover`) and `"Dismiss"` (`DismissFailover`) buttons, or an all-engines rate-limited fallback notice when `suggestedEngine === null`.
- `engine-circuit-breakers-and-settings`: Displays live circuit states (`Closed`, `Open (Cooldown)`, `Half-Open`) for all 4 engines inside `section[aria-label="Engine Circuit Breakers"]`, alongside a compact `section[aria-label="Project Settings"]` in `RightInspector` with the `"Auto-failover"` toggle and `"Worktree Setup Script"` input (`UpdateProjectSettings`).

## How to get to it (user POV)

1. In `LeftSidebar`, click an Arena under `Arenas (N)` (or start one with `/arena claude,codex <prompt>`).
2. Compare candidate summaries and syntax-highlighted diffs side-by-side in the Center Pane, choose `Adopt: Merge` or `Adopt: Create PR`, and click `"Adopt Winner"` (or `"Discard Arena"` / `"← Back to Chat"`).
3. When an engine hits a quota limit, review the amber `"Quota Failover"` banner in the Center Pane and click `"Switch to <engine> & Continue"` (or `"Dismiss"`).
4. In `RightInspector` (`"Inspector & Permissions"`), inspect `"Engine Circuit Breakers"` pills and configure `"Auto-failover"` or `"Worktree Setup Script"` under `"Project Settings"`.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `arena-seed-01` (`"Arena — Token Validator"`, `claude` vs `codex`, `status: ready`), open circuit on `grok`, and pending failover `failover-seed-01` (`grok` -> `codex`).
- **Scenario 1 — Arena Split Comparison & Adoption**:
  1. Click `aside button[data-arena-item]` to open `main[data-arena-view="arena-seed-01"]`.
  2. Verify at least 2 `article[data-arena-worker-id]` columns render with candidate summaries and Shiki `.ap-diff-line` patches.
  3. Click `main button[data-arena-adopt]` and confirm `harness-server.mjs` increments `arenas_adopted`, sets `data-arena-status="adopted"`, archives non-winner threads, and disables re-adoption.
  4. Click `main button[aria-label="Back to Chat"]` to return to the chat timeline.
- **Scenario 2 — Quota Failover Banner & Project Settings**:
  1. Locate `[data-failover-id="failover-seed-01"]` inside `section[aria-label="Failover Suggestions"]`.
  2. Click `button[data-failover-action="accept"]` (or `"dismiss"`), confirming the banner clears (`pendingFailoverCount === 0`) and `failovers_accepted` / `failovers_dismissed` increments.
  3. Toggle `input[aria-label="Auto-failover"]` in `section[aria-label="Project Settings"]` and confirm `project_settings_updated` increments.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesArenaSplitView`, `exercisesFailoverBanner`, `threePaneShellIntegrity`, `noJavascriptLinks`, `noNaNOrUndefinedText`, `noConsoleErrors`, `noUncaughtExceptions`.
- **3-pane shell continuity in Arena mode**: `ArenaSplitView` renders as `<main>` with `<header><h1>{arena.title}</h1></header>` so `hasThreePanes` (`2 asides + 1 main`) and `hasActiveThread` (`main header h1` non-empty) remain true throughout Arena exploration.
- **Distinct error vs failover dismissal**: Command error banners are marked with `data-command-error="true"` so Failover banner `"Dismiss"` buttons never false-positive `hasCommandError`.
- **Irreversible adoption idempotency**: Once an Arena is `"adopted"` or `"discarded"`, `"Adopt Winner"` and `"Discard Arena"` disable immediately, and the harness acknowledges duplicate clicks idempotently without emitting errors.
