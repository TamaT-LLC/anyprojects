English | [日本語](./ja/README.md)

# AnyProjects Web Feature Map

Human- and agent-readable functional catalog for `@anyprojects/web`, paired with the Layer 4 Bombadil property tests in `verification/bombadil/`.

## 1. Screen & Pane Layout

At `/` the chat is the main workspace. Both side panels stay mounted so their state survives being hidden. Use only visible panels for actions. At widths up to 1059px the navigation and details open one at a time over an inert main pane.

| Region | Accessible landmark or control | Purpose |
| --- | --- | --- |
| Project navigation | `aside#ap-left`, **Toggle projects**, **Close projects** | Unfiled chats, Coordinator, chats and Workers by project, comparisons, reminders, subscriptions, settings and connection status |
| Space | `main[data-space-view="true"]`, `#ap-right #tab-thread` | All active projects and the selected agent’s conversation |
| Workspace | `main[data-thread-id]`, **Project chat** or **Arena Split Comparison** | Project goal, conversation, progress, composer and comparison view |
| Project details | `aside#ap-right:not([hidden])`, **Toggle project details**, **Close details** | Inbox, Tasks, Context, Changes and Verify. Settings has a separate tab group. |
| Chat organization | **New chat**, **Add to project**, **Move chat**, `[data-chat-item="true"]` | Create a draft, move a chat or remove it from a project |
| Archive and trash | **Chat actions**, **Project actions**, **Archive**, **Trash** | Rename, archive, keep chats on deletion or restore within 30 days |
| New project | `dialog[open]` named **New project** | Repository path, suggested name, optional engines and base branch |
| System | **Remote Supervisor Mode**, **Daemon Drain Banner**, **Remote Pairing Required** | Connection scope, update status and authentication |

Use the header shortcuts when visible. On small screens, open project details to access every tab. Escape dismisses composer options before a panel. On compact screens the backdrop closes the overlay. Check navigation, visible details and the details trigger with `#ap-left`, `#ap-right:not([hidden])`, `[data-open-details]`.

## 2. Common Vocabulary & Stable Selector Conventions

All harness interactions and manual checks use **ARIA roles, accessible names, labels, placeholders, and semantic attributes** rather than hashed CSS classes or brittle DOM indices:

- **Project tree & selector**: collapsible project tree (`div[data-project-tree="true"]`), project nodes (`section[data-project-node]` with `data-active-project="true" | "false"`), and select button `"Select project <name>"`. Locate nodes with `[data-project-node]`.
- The decorative logo in `#ap-left .ap-pane-head img` matches the tab icon. The adjacent AnyProjects name provides the accessible label.
- Choose the model and reasoning effort with `button.ap-model-trigger` and `button.ap-effort-trigger`. The trigger classes are `.ap-model-trigger`, `.ap-effort-trigger`.
- **WebSocket connection indicator**: `<span title="WebSocket: connected | connecting | reconnecting | disconnected">` + status badge in `Daemon Sync`
- **Thread heading**: `heading` level 1 (`main header h1`) showing the project, worker or Arena title. Use `main[data-thread-id]` for chat identity
- **Prompt composer**: `textbox` (`main textarea`) + `button` `"Send"` (and `"Stop Turn"` while a turn is active)
- **Permission actions**: `button` `"Approve"` and `button` `"Deny"` inside the `Permission Approval Tray` section
- **Agent Question / Form Elicitation controls**: `section[aria-label="Agent question"][data-elicitation-dock]` docked above composer (`button[data-elicitation-option]`, `button[data-elicitation-custom-toggle]`, `input[data-elicitation-input]`, `button[data-elicitation-action="accept" | "decline" | "cancel"]`), settled summary `[data-settled-elicitation]`, and Inbox Decision jump `button[data-elicitation-jump]` `"Answer in thread"`
- **Project tabs** use `#ap-right [role="tablist"]` for **Inbox**, **Tasks**, **Context**, **Changes** and **Verify**. **Project settings** opens **General**, **Subscriptions** and **Remote access**. **Back to project details** returns to the previous project tab.
- Review each privileged request in the Inbox under `[data-privileged-command-tray] [data-privileged-command-card]`. Check actions and the password field with `privilegedCommandControlsValid` and `exercisesPrivilegedCommand`.
- **Task Board controls**: `section` `"Shared Task Board"`, `button` `"Kanban View"` / `"List View"`, `checkbox` `"Show Cancelled Tasks"`, `select` `"Task Status: <title>"`, `button` `"Open Thread"`
- **Shared Context controls**: `section` `"Shared Context"`, `searchbox` **Search project context**, `button` **Suggested updates** → `section` `"Worker Proposals Queue"` (`button` `"Accept"` / `"Reject"`), `group` `"Context Document Selector"` (`Goal`, `Architecture`, `Decisions`, `Discoveries`), `textbox` `"Context Entry Title"` / `"Context Entry Body"`, `button` `"Append Entry"`
- **Autonomous Guard controls**: `status` `"Autonomous Loop Paused"` banner + `button` `"Resume Autonomous Loop"`
- **Diff & PR controls**: `combobox` `"Review changes in"`, `section` `"Verification Evidence"` (`[data-evidence-card]`, `[data-evidence-badge][data-evidence-status]`, `[data-evidence-warning]`, `[data-evidence-flaky]`, `[data-evidence-verdict]`, `button[data-run-verification]` `"Run Verification"`, `section[aria-label="Captured Media"]`), `button` `"Refresh Diff"`, `button[data-review-file]`, **Prepare a pull request**, `textbox` `"PR Title"`, `textbox` `"PR Body"`, `textbox` `"Base Branch"`, `checkbox` `"Draft PR"`, `button[data-create-pr-button]` `"Create PR"`
- **Media Artifact controls**: Turn Media Strip & Markdown inline artifacts (`section[aria-label="Captured Media"]` on Evidence Card, `dialog[aria-label="Media preview"]` Lightbox, `<video controls playsinline>`, `<audio controls>`), `[data-untrusted-media-gate="true"]` click-to-reveal gate (zero `<img>` / `<video>` / `<audio>` `src` before reveal), and DiffViewer Before/After binary media comparison (`oldBlobOid` / `newBlobOid`). Check the reveal gate with `[data-untrusted-media-gate]`.
- **Decision Queue controls**: `section` `"Decision Queue"` (`article[data-decision-card]`, `[data-unsandboxed-warning]`, `button[data-decision-option]`, `textbox` `"Decision response note"`, `checkbox` `"Record to SharedContext decisions"`), `section` `"Execution Plans"` (`[data-execution-plan-card]`, `[data-plan-goal]`, `[data-plan-progress]`, `[data-plan-blockers]`, `[data-plan-next-decision]`, `button` `"Inspect plan"` with `aria-expanded`, legacy `[data-plan-summary]`). Identify decision cards with `[data-decision-card]`.
- **Slash Commands & `/btw` controls**: `section` `"Slash Command Hints"` (`/btw`, `/ask`, `/fork`, `/arena`), `button[data-btw-chip-id]` (`"Open /btw thread: <title>"`)
- **Compare approaches** opens the request dialog. `[data-arena-item]` opens `main[data-arena-view]` with **Preview**, **Summary** and **Code**. Verify `[data-preview-state="ready"]`, `button[data-arena-adopt]`, the **Adoption Strategy** selector and `button[data-confirm-arena]`. [Comparison scenarios](./arena-and-failover.md) include narrow screens and missing artifacts.
- **Reminders controls**: `section` `"Remind Later"` (`+15m`, `+1h`, `Tomorrow 9:00`), `section` `"Reminders"` (`button[data-reminder-wake]` `"Wake Now"`)
- **Circuit Breaker, Failover & Project Settings controls**: `section` `"Failover Suggestions"` (`button[data-failover-action="accept"]`, `button[data-failover-action="dismiss"]`), `section` `"Engine Circuit Breakers"`, `section` `"Project Settings"` (`checkbox` `"Auto-failover"`, `textbox` `"Worktree Setup Script"`, `section` `"Verification Commands"` with `[data-verification-spec-editor]` / `button[data-add-verification-command]` / `button[data-save-verification-spec]`, `section` `"Bounded Self-Healing"` with `checkbox` `"Enable Bounded Auto-Repair"` and `combobox` `"Max Repair Attempts"`)
- **Worker creation form**: `button` `"New worker"` -> `#new-worker-title` -> `button` `"Add"`. The English placeholder is `"Worker task title"`.
- **Subscriptions and host controls** are grouped under settings. Use `#tab-subs` and `section[data-remote-access-panel]`. Subscription deletion, device revocation and pausing new work each open a dialog with `button[data-confirm-action]`. English panel selectors include `[aria-label="Subscriptions Panel"]`, `[aria-label="Remote Access Panel"]`.
- **New project** requires a name. Use **+ Add repository** for optional folders and finish with **Create Project**.
- Connect, promote or disconnect repositories in Settings. Identify rows by `data-repository-id` and `data-repository-primary`. Choose the Worker target or comparison repository before starting. In English, locate the section and rows with `section[aria-label="Repositories"]`, `[data-repository-id]`, `[data-repository-primary]`.

### Default Harness Fixtures (`verification/bombadil/harness-server.mjs`)

- **Epoch**: `01JHARNESS0000000000000001`
- **Project**: `proj-harness-01` (`"AnyProjects Verification Workspace"`, coordinator `claude`, worker `codex`)
- **Threads**:
  - `thread-coord-01`: `"Coordinator — Harness Session"` (`role: coordinator`, `preferredEngine: claude`)
  - `thread-worker-01`: `"Worker — Verify Streaming"` (`role: worker`, `preferredEngine: grok`)
- **Seed Timeline**: Welcome assistant message (with Markdown, safe same-origin link, and `[click](javascript:alert(1))` XSS probe) + completed `workspace.inspect` tool call
- **Seed Permission & Elicitation**: `perm-seed-01` (`shell.exec`, `status: pending`) and `elicit-seed-01` (`ask_user_question`, `delivery: "async"`, `status: pending`, paired with `decision:elicit:elicit-seed-01`)
- **Seed Tasks**: `task-seed-01` (`"Verify Streaming & Checkpoint Diff"`, `in_progress`, assigned to `thread-worker-01`) & `task-seed-02` (`"Audit Coordinator Read-Only Guard"`, `queued`)
- **Seed Shared Context**: `goal` v1, `architecture` v1 (`#sync-spine`), `decisions` entry (`entry-dec-01`), `discoveries` entry (`entry-disc-01`), and 2 pending Worker proposals (`prop-seed-01`, `prop-seed-02`)
- **Seed Phase 4 Fixtures**: `arena-seed-01` (`"Conference schedule"`, `claude` vs `codex`, `status: ready`), `thread-reminded-01` (`"Worker — Deferred Audit"`, `status: reminded`), `engineCircuits` (`grok: open`, others `closed`), and `failover-seed-01` (`grok` -> `codex`, `status: pending`)
- **Seed Phase 5 Fixtures**: `sub-seed-github-pr` (`github_pr`, enabled, `untrusted`), `sub-seed-cron` (`cron`, disabled, `trusted`), `perm-untrusted-01` (`mcp_spawn_worker`, `trustLevel: "untrusted"`), `device-seed-01` (`supervisor`), `tailscaleStatus` (`installed: true, running: true`), and `daemonStatus` (`phase: "running"`)
- **Seed Phase 7 / 7.5 / 8 Fixtures**: `verificationSpecs` (`repo-harness-01` with `typecheck` & `test`), `verificationRuns` (`vrun-worker-01` `verified_full`, `vrun-partial-01` `contract_partial`, `vrun-failed-01` `failed` + `TestDeltaSummary` warnings, `vrun-unmergeable-01` `unmergeable`, `vrun-stale-01`/`02` `stale` + flaky ratio), `thread-nongit-01` (`unverifiable`), `workspaceVerificationRuns` (`ws-run-nongit-01` with 64-hex `manifestSha256`), `verdict-worker-01` (`approve`, `independent`), `decisions` (`decision-question-01`, `decision-adopt-partial`), and `executionPlans` (`plan-seed-01` with 3 nodes: `contract` verified, `implement` running, `audit` pending)
- **Seed Phase 9 Media Fixtures**: `mediaDeliveryMode: "direct_http"`, `media.issueTicket` & `GET|HEAD /media/:id?ticket=...` (`200 OK` / `206 Partial Content` / `416` / `401` / `403` with 68-byte 1x1 PNG), `media-verif-01` (`trusted`, `repository_verification` on `vrun-worker-01`), and `media-untrusted-01` (`untrusted`, `turn` on `turn-seed-01` behind `[data-untrusted-media-gate="true"]`)

## 3. Running the Verification Harness

```bash
# Typecheck Bombadil spec
pnpm verify:ui:typecheck

# Automated Bombadil exploration (builds apps/web into os.tmpdir(), product code untouched)
pnpm verify:ui -- --time-limit 30s
pnpm verify:ui -- --width 390 --height 844 --time-limit 45s

# Manual inspection with standalone stub server
pnpm --filter @anyprojects/web build
node verification/bombadil/harness-server.mjs --dist apps/web/dist --port 43199
```

For manual checks, open `http://127.0.0.1:43199/?ws=ws://127.0.0.1:43199/ws`.

## 4. Feature Catalog

- [Space floor and Thread drawer](./space-view.md)
- [Workspace Chat & Streaming Timeline](./workspace-chat.md)
- [Permission Approval Tray & Daemon Telemetry](./permission-tray.md)
- [Engine Switching & Thread Orchestration](./engine-switching.md)
- [Diff Viewer, Worktree Conflicts & Pull Requests](./diff-and-pr.md)
- [Shared Task Board](./task-board.md)
- [Shared Context & Autonomous Loop Guard](./shared-context.md)
- [`/btw` Slash Commands & Reminders](./btw-and-reminders.md)
- [Arena previews, summaries, decisions and failover](./arena-and-failover.md)
- [Subscriptions, Untrusted Approval Gate, Remote Pairing & Daemon Drain](./subscriptions-and-remote.md)
- [Mobile Companion (Android & iOS E2EE Shell)](./mobile-companion.md)
- [Agent Form Elicitations (`AskUserQuestion` / `request_user_input` / MCP Form)](./elicitation.md)

## Display language

**Settings → General → Language** (`select[data-ui-locale]`) works without a selected project. Choose `system`, `ja` or `en`. English accessible names above describe the English locale. For cross-language checks use `[data-connection-status]`, `[data-permission-card]`, `[data-task-id]`, `[data-context-doc]`, `[data-review-file]` and `#new-worker-title`. Bombadil also matches both translations where needed.

## Viewing formal verification

Open Verify (`#tab-verify`) in project details or Work on mobile. The header shortcut appears after detection. You can also follow **Formal specs** from the evidence card in Changes. Select the repository or Worker, then TLA+, Lean 4, UI & Feature Map or Boundaries. Expand the viewer to zoom and inspect transitions. Close it with Escape. In English, check the tab, shortcut, panel and source selector with `[role="tab"][aria-label="Verify"]`, `button[aria-label="Verify"]`, `section[aria-label="Formal verification"]`, `select[aria-label="Verification source"]`. Check the expanded viewer, zoom and transition controls with `dialog[aria-label="Formal verification viewer"][open]`, `button[aria-label="Zoom in"]`, `select[aria-label="Inspect transitions"]`.

Use `[data-verify-diagnose-all]` for a repository assessment or select an empty `[data-verify-layer]` and use `[data-verify-propose-layer]`. Check the Coordinator prompt and live counts. Look for `[data-verify-onboarding-disabled-reason]` when sending is unavailable. Return from a Worker with `[data-verify-switch-main]`. With no Git repository, follow `[data-verify-open-settings]` and return through `[data-settings-open-verify]`.

## UI Map

Verify reads the two tables below. Use unique screen names and repeat them exactly at both ends of each transition. Documents are local filenames. Properties refer to Bombadil exports, not test results. A dash (`-`) indicates no link.

### UI screens

| Group | Screen | How to open | Selector | Document | Property |
| --- | --- | --- | --- | --- | --- |
| Navigation | Projects | Toggle projects in the header | #ap-left | README.md | threePaneShellIntegrity |
| Navigation | Workers | Expand a project to see its Workers | [data-worker-count] | workspace-chat.md | workerCountsMatchSidebar |
| Navigation | Reminders | Find a deferred Worker in the sidebar | [data-reminder-thread] | btw-and-reminders.md | exercisesReminders |
| Navigation | Subscriptions | Choose Subscriptions in Settings | #ap-right[data-panel="subs"] | subscriptions-and-remote.md | exercisesSubscriptionsPanel |
| Navigation | Remote access | Open Remote access in Settings | [data-remote-access-panel] | subscriptions-and-remote.md | exercisesRemotePairingAndDrain |
| Workspace | Space | Choose Space in the sidebar or Focus in Space in a project | main[data-space-view="true"] | space-view.md | exercisesSpaceView |
| Project details | Thread | Select an agent in Space | #ap-right [data-space-thread-drawer] | space-view.md | spaceShellAndDrawerIntegrity |
| Workspace | Chat | Select a conversation in a project | main[data-thread-id] | workspace-chat.md | exercisesPromptAndStreaming |
| Workspace | Composer | Focus the input below the conversation | main textarea | workspace-chat.md | exercisesPromptAndStreaming |
| Workspace | Choose model | Click the model name in the composer | dialog.ap-model-dialog | engine-switching.md | exercisesEngineOrThreadInteraction |
| Workspace | Arena | Start a comparison and open it from project progress | main[data-arena-view] | arena-and-failover.md | exercisesArenaSplitView |
| Workspace | Agent question | Wait for a question above the composer | [data-elicitation-dock] | elicitation.md | exercisesElicitationResolution |
| Project details | Inbox | Open Inbox in project details | #ap-right[data-panel="inspector"] | permission-tray.md | exercisesDecisionQueueAndEvidenceCard |
| Project details | Tasks | Open Tasks to view the board | [data-task-board-view] | task-board.md | exercisesTaskBoardTab |
| Project details | Context | Open Context to read shared documents | #ap-right[data-panel="context"] | shared-context.md | exercisesSharedContextProposals |
| Project details | Changes | Open Changes to review the diff | #ap-right[data-panel="diff"] | diff-and-pr.md | exercisesDiffAndPrTab |
| Project details | Verify | Request a layer assessment from Verify | #ap-right[data-panel="verify"] | README.md | exercisesVerificationOnboarding |
| Project details | Settings | Open Settings & status | #ap-right[data-panel="settings"] | README.md | - |

### UI transitions

| From | Action | To |
| --- | --- | --- |
| Projects | Space | Space |
| Chat | Focus in Space | Space |
| Space | Select an agent | Thread |
| Thread | Open full thread | Chat |
| Space | Back to chat | Chat |
| Projects | Expand a project | Workers |
| Projects | Select a conversation | Chat |
| Chat | Project details → Settings & status | Settings |
| Workers | Select a Worker | Chat |
| Reminders | Open a deferred conversation | Chat |
| Settings | Subscriptions | Subscriptions |
| Settings | Remote access | Remote access |
| Chat | Type a message | Composer |
| Chat | Project details → Inbox | Inbox |
| Chat | Project details → Tasks | Tasks |
| Chat | Project details → Context | Context |
| Chat | Project details → Changes | Changes |
| Chat | Project details → Verify | Verify |
| Composer | Select the model name | Choose model |
| Composer | Compare → Start comparison | Arena |
| Inbox | Open the comparison | Arena |
| Tasks | Compare versions | Arena |
| Tasks | Conversation | Chat |
| Changes | Evidence → Formal specs | Verify |
