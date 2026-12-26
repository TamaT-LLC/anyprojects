English | [日本語](./ja/shared-context.md)

# Shared Context & Autonomous Loop Guard

## Sub-features

- **Search project context** searches published headings and bodies across all four document categories, with case and Unicode width normalization. Select a result to focus its section or note. Escape clears a search before closing the pane. Drafts and pending proposals are excluded.

- **Review & Distill Context** (`[data-curate-context-trigger]`) sends a user turn to the Coordinator. The badge appears at 8 active decisions or more than 4,000 characters. Discoveries are pull-only.
- **Suggested updates** includes one pending batch (`[data-curation-proposal-id]`, `data-curation-proposal-status="pending"`). Inspect architecture changes and retirement reasons. **Accept curation** (`[data-accept-curation]`) applies the entire batch. **Reject** (`[data-reject-curation]`) dismisses it. A revised proposal replaces the pending batch. Unrelated section edits do not block acceptance.
- **Retired (N)** (`[data-toggle-retired-entries]`) shows retired decisions and discoveries outside search. **Undo** (`[data-revert-curation]`) restores the latest batch unless a touched section changed. The harness seeds `curation-seed` for this round trip.
- `context-proposals-queue`: Displays pending Worker `shared_context_proposals` inside `<section aria-label="Worker Proposals Queue">` with `"Accept"` and `"Reject"` buttons (`ReviewContextProposal`) and moves reviewed items into `"Reviewed Proposals"`.
- `context-goal-editor`: Displays the user-canonical `goal` document and provides an inline `"Edit Goal"` -> `"Save Goal"` form (`textbox` `"Goal Heading"`, `textbox` `"Goal Document Body"`) dispatching `UpdateGoalDocument`.
- `context-architecture-sections`: Displays structured `architecture` sections with optimistic version tracking (`expectedVersion`), allowing inline `"Edit"` -> `"Save Section"` or `"+ Section"` creation via `ReplaceContextSection`.
- `context-append-logs`: Displays append-only chronological logs for `decisions` and `discoveries` showing `authorRole`, `sourceThreadId`, and `versionAdded`, plus an inline form (`textbox` `"Context Entry Title"`, `textbox` `"Context Entry Body"`, `"Append Entry"`) dispatching `AppendContextEntry`.
- `context-rule-promotion`: **Save as project rule** (`button[data-promote-context-rule]`) on trusted user messages and completed replies opens `[data-rule-draft]`. Choose `[data-rule-destination="decisions" | "architecture"]`, then a section with `[data-rule-section]` if needed. Edit `[data-rule-title]` and `[data-rule-body]`, then submit `[data-save-rule]`. Promoting another message appends to the open draft. Hidden for `supervisor`, unfiled chats, untrusted turns, streaming messages and messages whose full text has not been confirmed.
- `context-instruction-files`: **Instruction Files & Skills** (`details[data-instruction-files]`) requests `requestProjectInstructions` when opened. Rows use `[data-instruction-repo]`, `[data-instruction-file]` and `[data-skill-root]`. Engine badges use `[data-engine]` with `data-support="native" | "conditional" | "none"`. `conditional` means a `CLAUDE.md` or an unchecked link may keep the engine from reading it. `[data-refresh-instructions]` checks again, and reconnecting while it is open does so automatically. Hidden for `supervisor`.
- `coordinator-inbox-and-autonomous-guard`: Shows `inboxPendingCount` badges on the Coordinator thread and center header, and renders an `"Autonomous Loop Paused"` banner (`div[role="status"][aria-label="Autonomous Loop Paused"]`) with a `"Resume Autonomous Loop"` button (`ResumeAutonomousLoop`) whenever `autonomousPaused === true`.

## How to get to it (user POV)

1. Click **Context** or the project goal under the title. Select **Suggested updates** to open proposals. The proposal action in **Inbox** opens that queue directly.
2. Review any pending cards in `"Worker Proposals Queue"` by clicking `"Accept"` (commits to the target doc and increments `overallVersion`) or `"Reject"`.
3. Use the `"Context Document Selector"` buttons (`Goal`, `Architecture`, `Decisions`, `Discoveries`) to inspect and edit each SQLite-canonical document.
4. When the Coordinator hits `maxAutonomousTurns`, inspect the `"Autonomous Loop Paused"` banner in the center pane and click `"Resume Autonomous Loop"` to continue.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `sharedContext` (`overallVersion: 2`) with `goal` v1, `architecture` v1 (`#sync-spine`), `decisions` entry `entry-dec-01`, `discoveries` entry `entry-disc-01`, and two pending Worker proposals (`prop-seed-01`, `prop-seed-02`).
- **Scenario 1 — Review Worker proposals**:
  1. Open **Context**, then expand **Suggested updates**.
  2. Click `"Accept"` or `"Reject"` inside `section[aria-label="Worker Proposals Queue"]`. Identify the proposal and read its status using `[data-proposal-id]`, `data-proposal-status`.
  3. Confirm `harness-server.mjs` increments `context_proposals_reviewed`, broadcasts `context.proposalUpserted` (and `context.entryAppended` / `context.docUpdated` on accept), and moves the card into `"Reviewed Proposals"` (`data-proposal-status="accepted" | "rejected"`).
- **Scenario 2 — Append decision/discovery entry**:
  1. Click `"Decisions"` or `"Discoveries"` inside `fieldset[aria-label="Context Document Selector"]`. Identify the document with `[data-context-doc]`.
  2. Fill `input[aria-label="Context Entry Title"]` and `textarea[aria-label="Context Entry Body"]`, then click `"Append Entry"`.
  3. Confirm `harness-server.mjs` increments `context_entries_appended`, broadcasts `context.entryAppended`, and renders a new `article[data-context-entry-id]`. Identify the entry with `[data-context-entry-id]`.

- **Scenario 3 — Save a message as a project rule**:
  1. Click `[data-promote-context-rule]` on a completed message. **Context** opens and `[data-rule-draft]` receives focus.
  2. Keep **Decisions** selected and click `[data-save-rule]`.
  3. Confirm `harness-server.mjs` increments `context_entries_appended`, the new `article[data-context-entry-id]` appears and the draft closes.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesSharedContextProposals`, `permissionButtonsSymmetric`, `threePaneShellIntegrity`, `noNaNOrUndefinedText`, `noConsoleErrors`, `noUncaughtExceptions`.
- **Distinct proposal button labels**: Proposal buttons use `"Accept"` and `"Reject"` (never `"Approve"` / `"Deny"`) so permission tray button symmetry (`permissionButtonsSymmetric`) stays isolated to tool permission approvals.
- **Optimistic lock safety**: `ReplaceContextSection` always sends the store's latest `archDoc.version` as `expectedVersion`; stale edits return `VERSION_CONFLICT` from the server without corrupting canonical sections.
- **Idempotent proposal review**: Rapid exploratory clicks on `"Accept"` / `"Reject"` for an already-resolved proposal are acknowledged idempotently by `harness-server.mjs`.
