English | [日本語](./ja/arena-and-failover.md)

# Arena previews, summaries, decisions and failover

## Start and resume

- Open **Compare** (`button[aria-label="Compare approaches"]`) in the composer. A dialog copies the current request. Change it, select two to four distinct engines, and choose whether to request a web preview. A single selection disables **Start comparison**. Cancel leaves the chat draft alone. A successful submission clears only an identical draft. The explicit `/arena` command still works.
- Open a comparison from **Project progress**, **Inbox**, **Tasks**, or `section[aria-label="Arenas"] button[data-arena-item]`. The sidebar groups closed comparisons under **Past comparisons**. The sidebar entry uses `[data-arena-item]`.
- Under **Past comparisons**, move an adopted or discarded comparison to **Trash** with `button[data-trash-past-arena]`, or select `button[data-clear-past-arenas]` and confirm to move all past comparisons in the project. For 30 days, you can restore a comparison to **Past comparisons** from **Trash**. Confirming **Delete permanently** ends recovery immediately.
- `main[data-arena-view]` identifies the selected comparison. The request discloses the common base commit and context version. **Back to Chat** leaves the comparison. Each version links to its own conversation and **Back to comparison** returns from the conversation.

## Compare results

Choose **Isolated Workspace (Non-Git)** and compare answers, HTML and attachments. On a completed candidate, use `[data-arena-adopt]` and confirm **Select this result**. No Git strategy appears.

1. The harness seeds `arena-seed-01`, **Conference schedule**, with two complete workers. The markup and diffs come from the same [standalone example pages](../bombadil/fixtures/arena). The harness uses the production preview server. No agent CLI or development server is started for a candidate.
2. Inspect `article[data-arena-worker-id]` under `.ap-arena[data-mode="preview"]`. Each active page has its own `iframe[sandbox="allow-scripts"][referrerpolicy="no-referrer"]`. Save a talk in A and check that B has its own state. Toggle **Sync scroll**, scroll a page, and compare relative positions. Try **Mobile · 390 px**, **Desktop · 1280 px** and **Fit to pane**. Changing modes keeps the current interaction state. Identify each candidate with `[data-arena-worker-id]`.
3. At a workspace width below 756px, switch versions in `fieldset[aria-label="Switch version"]`. Wider workspaces support expansion and, with three or four candidates, the **Left version** and **Right version** selectors. Picking the other side's version swaps sides.
4. **Summary** includes the worker's report, next steps, warnings, recorded check commands from the latest turn, and file totals. A completed command is labeled **Ran**. Review its output separately. **Code** opens per-worker diffs. The current view is represented by `.ap-arena[data-mode]`.
5. Without an artifact, review the summary first. **Set up a preview** offers an unsent draft for the worker. Only a user can attach a local server. External addresses, reserved ports and credentials are invalid. Remote connections deliver verified `srcdoc` or `dataUrl` previews over the authenticated WebSocket without opening new ports or allowing manual attachment of local server URLs.

## Confirm or cancel

- `button[data-arena-adopt]` opens a dialog with the worker summary and the **Adoption Strategy** selector. Cancel or press Escape and check that no action was sent. In the isolated harness, confirming with `button[data-confirm-arena="adopt"]` should increment `arenas_adopted` and mark the winning article with `data-arena-winner="true"`. A changed or stale target cannot be confirmed. **Discard Arena** has a separate `button[data-confirm-arena="discard"]`. Check adoption, confirmation, the winner and discard with `[data-arena-adopt]`, `[data-confirm-arena="adopt"]`, `[data-arena-winner="true"]`, `[data-confirm-arena="discard"]`.
- Close the comparison, change projects or disconnect. The old preview session must be released. Server and client tests also cover subscription scope, session replacement, late replies and timeouts.
- The Chromium spec checks `exercisesArenaSplitView`, `exercisesLivePreview`, `previewFramesAreIsolated`, `exercisesArenaConfirmation` and `exercisesArenaAdoption`.

## Usage limits

- The harness seeds a Grok limit and a pending handoff to Codex. Open **Inbox** to inspect `[data-failover-action="accept"]` and `[data-failover-action="dismiss"]`. Confirm that a decision clears the matching suggestion and its pending marker. Find both actions with `[data-failover-action]`.
- **LeftSidebar footer → Usage** (`button[aria-label^="Engine usage"]`) displays four quiet fixed-order dots (`[data-usage-dot]`) and surfaces a single headline only when an engine is limited, overloaded, or has <= 20% remaining. Clicking opens `dialog[aria-label="Engine usage"]` (floating popover on desktop, bottom sheet on mobile) with fixed-order `[data-usage-engine]` cards, provider-reported quota bars (`% left`), and expandable AnyProjects local consumption rows. When the left sidebar is collapsed, `WorkspaceHeader` exposes a compact `Engine usage` trigger next to `Toggle projects`.
- **Sign-in status** appears in Settings and each usage card for the connected host. `[data-auth-state]` shows Not installed, Sign-in required, Authenticated, Sign in again, or Unable to verify. Expand **Profile storage** to see the path (`[data-auth-profile]`) and what to preserve when rebuilding. Follow the CLI instructions on that host and use **Refresh usage and sign-in status** (`[data-refresh-engine-usage]`). Changing hosts clears the previous result.
- Start sign-in from an engine’s usage card (`[data-engine-login]`). Check the host and requester, then open or copy the link. Claude and Antigravity accept a single submission from the private field (`[data-login-input]`, `[data-login-submit]`). Grok only requires browser approval. For Codex, copy the code (`[data-login-code]`, `[data-login-copy-code]`) only for a sign-in you started. Never share it.
- Starting Codex sign-in clears existing credentials even if you cancel. Confirm before starting unless sign-in is required. New Codex turns wait until sign-in ends. Cancel with `[data-login-cancel]`. Confirm sign-out per engine with `[data-engine-logout]`. Older daemons hide unsupported actions.
- **ModelPicker** shows the selected engine's single-line usage summary (`.ap-model-usage-strip`) below the engine tabs and attaches `.ap-model-quota` (`<span>`, never `<small>`) for model-specific pools or cross-engine search rows.
- **Settings & status → General** contains `[aria-label="Auto-failover"]`, the collapsed worktree setup script, and the availability section with `[data-circuit-engine]` and `[data-circuit-state]`, plus an `Open usage & quotas` button linked to the same dialog. Saved routing changes affect future assignments.
- **Settings & status → General → Routing outcomes** (`[data-routing-scoreboard]`) lists recent Worker results by slot (`[data-routing-slot]`) and model generation (`[data-routing-generation="current"]` or `"previous"`). Rates appear in `[data-routing-metric]`. `[data-routing-empty]` means nothing is recorded yet, and `[data-refresh-routing-outcomes]` reloads the list.
