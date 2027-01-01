English | [日本語](../06-global-home-and-portfolio-plane-spec.md)

# 06. Global Home & 0-Token Portfolio Control Plane Design Specification (Phase 10A)

This canonical Phase 10A specification for **AnyProjects (`anyprojects` / `anyp`)** builds on local-first execution, the Evidence Plane, Decision Queue, Static Execution Plan and Media Artifact infrastructure from Phases 0–9. **Global Home and the Portfolio Control Plane** use deterministic projections to bring human monitoring, decision and routing effort across `P` projects toward `O(1)`. They consume zero inference tokens and introduce no supervisory LLM.

---

## 1. Design Philosophy and Architecture Invariants

### 1.1 North Star: Eliminate manual routing across `P` projects with zero tokens

Phases 7–8 ([05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md)) reduced human workload for `N` parallel Workers within one project (`O(N) -> O(1)`). Users approve a plan and permission envelope once, review consolidated choices and adopt independently verified work with one tap.

Developers may oversee both internal products and client work remotely from the Mobile Companion ([01-product-spec.md](./01-product-spec.md)). Three tasks still impose `O(P)` overhead across `P` projects.

1. **Checking each project in turn**
   Users must visit each project in the sidebar to see which needs a human `Decision`, which is running autonomously, and which has a Subscription trigger, an open circuit breaker or a prolonged stall.
2. **Approving quickly without confusing projects**
   A single list speeds up decisions but makes it easier to approve a merge for client project A while intending to act on internal project B, or to grant an `untrusted` request without inspection.
3. **Routing work without disrupting autonomous turns**
   Sending a routine instruction across projects requires visiting each one. Reusing `SendPrompt` ([inbox-scheduler.ts](../../apps/server/src/runtime/inbox-scheduler.ts#L203-L276)) would interrupt each active Coordinator through `CancelTurn(reason: "interrupted_by_user_message")`.

Three rounds of blind architecture discussions among Claude Fable, Gemini Carbon and GPT-6.3 Astra **rejected a persistent higher-level LLM** such as an OpenAI Dots or Meta Muse style `User -> Primary LLM -> Project Coordinator -> Worker` chain. Multiple handoffs dilute intent and complicate debugging. Shared context can leak between NDA-bound projects and allow lateral movement of `untrusted` inputs. A long-lived shared thread also risks context rot.

Phase 10A instead builds **Global Home** on the normalized SQLite projections from Phases 7–8 (`decisions` and the four-field `ExecutionPlan` summary). Deterministic oversight and non-interrupting `@alias` delivery require no inference and provide no path for prompts to leak between projects.

```mermaid
flowchart TB
  H["Human (Desktop / Mobile Companion)"] --> GH["Global Home (@global bounded projection with zero tokens)"]
  GH --> GDI["Global Decision Inbox<br/>(classifyGlobalDecisionActionMode two risk tiers + project binding)"]
  GH --> PB["Portfolio 4-Point Board<br/>(Goal / Progress / Blockers / Next Decision)"]
  GH --> GC["Global @alias Composer<br/>(deterministic section splitting + preview by destination)"]
  GC -- "EnqueueProjectIntake (non-interrupting, idempotent)" --> IA["Project A coordinator_inbox<br/>(kind='user_message' / accepted at a turn boundary)"]
  GC -- "EnqueueProjectIntake (non-interrupting, idempotent)" --> IB["Project B coordinator_inbox<br/>(kind='user_message' / accepted at a turn boundary)"]
  H -- "Explore one project (retain direct one-hop access)" --> PC["Individual Project Coordinator <-> Workers"]
  H -- "Unfiled work (unchanged)" --> CH["@chats (remains independent)"]
```

### 1.2 New Architectural Invariants (`INV-PRI`)

Retain all six invariants in [AGENTS.md](../../AGENTS.md) and `INV-EVD`, `INV-DEC`, `INV-PLN` and `INV-MED` in [05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md). Add the following requirements.

* **`INV-PRI-001` — Zero-token aggregation and direct project access**
  Render Global Home solely from SQLite projections. Never start a higher-level LLM or require project LLM turns to report completion. Preserve direct `User <-> Project Coordinator` conversations and the existing responsibilities and boundaries of unfiled `@chats` (`CHAT_SCOPE = "@chats"`), including conversation folder editing and `MoveChat`.
  The scope of `INV-PRI-001` is unchanged across NDA boundaries. `@global` always costs zero tokens. Only within one `RepoGroup` may a human invoke the optional Group Coordinator for a single forward hop. No Project wakes it. See [08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) §1.4.
* **`INV-PRI-002` — Bounded projections and server-side exclusions**
  WebSocket snapshots and deltas for `GLOBAL_SCOPE = "@global"` must never include conversation bodies, tool histories, instruction prompts, shared documents or stream chunks from any project. Exclude `messages`, `tool_calls`, `timeline`, `shared_context` bodies, `ExecutionPlanNode.prompt`, `Decision.evidence.planPatch.addNodes[].prompt`, `ArenaGroup.prompt`, `CronSubscriptionConfig.prompt`, `SubscriptionRecord.cursorStateJson` and `stream`. For decisions other than `context_proposal`, allow only bounded `evidence.summary` (at most 500 characters) and `options[].consequenceSummary` as decision text. The server must restrict portfolio and decision summaries to projects and threads with `library_status = 'active'`, plus active `chat` threads referenced by returned decisions. Exclude `archived` and `trashed` projects and threads from `projects`, `threads`, `threadSummaries` and `decisions`. For `supervisor` force `libraryItems` to `[]` in **every** `buildSerializedSnapshotFrame` and `threadSummaries` sidebar frame across `@global`, `@chats` and individual `projectId` subscriptions, including `Open in Project`. Never send closed or archived project names to supervisors. The sole exception for hidden library entries is the local or `full` Archive/Trash management drawer.
* **`INV-PRI-003` — Risk tiers and project binding**
  Permit `inline_one_tap` only when the shared server, Web and Mobile pure function `classifyGlobalDecisionActionMode` identifies a low- or medium-risk `trusted` preset choice requiring no destructive action, external communication, running-plan patch or free-text answer. Require a project badge, deterministic accent border and, for `permission`, the complete `evidence.summary`. **Fail closed to `drawer_required`** for any `adopt` (merge, PR, Integration Train or Cross-Repo PR), a `plan_approval` patch (`reason === "plan_patch"` or `evidence?.planPatch != null`), a permission with `toolKind` outside `"read" | "search" | "think"` or `inputSummaryComplete !== true`, `untrusted` input, surface changes, `human_approved_unsandboxed`, `extraAllowedCommands`, `repair_exhausted`, `failover`, `context_proposal`, `routing_recommendation`, free-text questions (`reason === "needs_input"` or an `action === "reply"` option) and unknown kinds. Hide inline actions and require confirmation after opening the Evidence & Diff Drawer and loading details. Both `WsGateway.executeResolveDecision` (before `adopt` or Arena effects) and `Orchestrator.decide()` must match `ResolveDecision`’s `payload.projectId` to the stored `Decision` scope. Reject a different project or literal `"@global"` with `"DECISION_TARGET_MISMATCH"`.
* **`INV-PRI-004` — Explicit `@alias` sections and dedicated intake turns**
  Parse `@alias` with the pure `parseGlobalAliasDispatch` function, never an LLM. Outside fences, strip leading whitespace and invisible zero-width characters for detection. Treat **every** line beginning with `@` (U+0040) or `＠` (U+FF20) as a candidate header regardless of case or following characters. Reject invalid syntax and unclosed fences so no character from another section reaches the wrong project’s `project_intakes` or `event_log`. `EnqueueProjectIntake` inserts `kind = 'user_message'` into the target `coordinator_inbox` without reusing `SendPrompt`. Never issue `CancelTurn` against an active autonomous turn, leak content into its MCP `_pendingNotifications` or attach intake to a regular project `SendPrompt`. Deliver the full text exclusively in a dedicated intake turn at a turn boundary.
* **`INV-PRI-005` — Remote scopes, sticky `untrusted` under `INV-EVD-004` and isolation of `untrusted` inbox items**
  A remote `supervisor` may view Global Home and resolve only decisions permitted by `authorizeDecisionResolution` ([remote.ts](../../packages/contracts/src/remote.ts#L175-L216)). Restrict `EnqueueProjectIntake`, project `alias` changes and `chosenAction === "reply"` to `full` / `local`. Otherwise return `REMOTE_SCOPE_FORBIDDEN`. Derive intake `turn.trustLevel` with `resolveThreadTrustLevel` ([evidence.ts](../../apps/server/src/orchestrator/evidence.ts#L127-L140)). Under `INV-EVD-004`, even one prior `untrusted` turn keeps the thread `untrusted`. Human intake cannot silently promote it. Independently, **always exclude** pending `item.trustLevel === "untrusted"` entries in the same `coordinator_inbox` (external PR or Slack Subscription items) from both the `triggerKind === "user"` intake batch and `_pendingNotifications`, even on a sticky `untrusted` thread.

### 1.3 Excluded from Phase 10A

1. **No persistent Primary Orchestrator LLM or shared cross-project chat memory.**
   Never pool all projects into one supervisory thread. This risks NDA leakage, degradation through repeated summaries and context rot.
2. **No inferred destinations or LLM-generated `brief` decomposition.**
   Explicit `@alias` input or a project chip takes one or two seconds and avoids inference cost and routing guesses. Phase 10A excludes automatic natural-language routing. Phase 10B is deferred under §6.3.
3. **No cross-project `ExecutionPlan` or collective `Permission` approvals.**
   Keep `execution_plans.project_id NOT NULL` and separate `PermissionEnvelope` and `VerificationSpec` boundaries per project. Never bundle approvals across projects.
4. **No portfolio routing through `@chats`.**
   Keep cross-project dispatch separate from the file editing and `MoveChat` capabilities of unfiled `@chats`.

---

## 2. Global Home and the two-tier Global Decision Inbox

Desktop switches hosts outside the cross-project view. Notification clicks resolve projects and threads only on the originating host. A disconnected host offers host management without reconnecting automatically. Remote alerts are suppressed on initial synchronization, on epoch changes and for the displayed remote while its window has focus. The Dock totals pending approvals and questions across connected hosts. The tray shows the breakdown per host.

### 2.1 Navigation on desktop and Mobile Companion

* **Desktop and Web sidebar**
  Pin `Global Home` above projects and `@chats`. Show the total pending `Decision` count and a stall indicator. Support `Cmd+Shift+H` / `Ctrl+Shift+H`.
* **Mobile Companion startup**
  * For `supervisor`, open Global Home immediately after connection with Needs Your Decision first.
  * For `full` / `local`, provide one-tap navigation between Global Home, `@chats` and individual projects from the bottom bar or header. At startup, offer a summary banner or open Global Home directly if at least two projects are active and a `Decision` is pending.
* **Direct navigation**
  One click on a project card, thread link or `Open in Project` on a decision card enters the existing workspace via `subscribe({ projectId })`. Preserve the direct `User <-> Project Coordinator` conversation.

### 2.2 Three sections and deterministic ordering

Render the following sections in order. Never display complex DAGs or full conversation logs here.

1. **Needs Your Decision**
   Aggregate `Decision` records with `status === "pending"` across active projects and `@chats` (`project_id IS NULL`). Apply these sort keys in order.
   1. Put `(blockedThreadIds.length + blockedNodeIds.length) > 0` first.
   2. Rank urgency by `critical` (4) > `high` (3) > `medium` (2) > `low` (1).
   3. Sort by `blockedThreadIds.length + blockedNodeIds.length` descending.
   4. Use FIFO by ascending `createdAt` and break ties by lexicographic `id`.
2. **Active Portfolio**
   Display one compact Portfolio Card per project with `library_status = 'active'`.
   * Derive all fields from existing projections without inference.
     * Show project name, configured `@alias` badge and repository count or `Non-Git Workspace`.
     * With an active `ExecutionPlan`, use `deriveExecutionPlanFourPointSummary` ([evidence.ts](../../packages/contracts/src/evidence.ts)) for Goal, Progress (`Verified X / Y`), Blockers and Next Decision.
     * Without one, show running Worker count, pending `Decision` count and latest verification badge (`Verified (Full)`, `Failed`, `Running`, etc.).
     * Highlight alerts for `plan.status === "blocked"`, `autonomousPaused === true`, pending `FailoverSuggestion` or an `open` circuit on the assigned engine.
   * Prioritize alerts, stalls and pending `Decision` records, then active Workers or plans, then descending `updatedAt`.
3. **Global `@alias` Composer**
   Display the non-interrupting multi-project composer at the top or in the bottom dock for `full` / `local` only. Hide it from `supervisor` (§3).

### 2.3 Risk classification via `classifyGlobalDecisionActionMode`

Track waiting privileged commands separately in `pendingPrivilegedCount` and include them in sidebar and per-host approval totals. Detailed notifications use `approval:<operationId>`. Route users from cross-project lists and notifications to the relevant Inbox without direct execution. Publish `PrivilegedCommandRequested` as a high-risk, interactive `permission_requested` event without a `permissionId`. Include only the conversation title in the body. Do not notify again when waiting for secret input.

Define the pure classifier in `@anyprojects/contracts` as the single source of truth for Web, Mobile and Bombadil. Use it to prevent accidental approvals in the wrong project.

```ts
export type GlobalDecisionActionMode = "inline_one_tap" | "drawer_required";
```

| `DecisionKind` | Required conditions | `GlobalDecisionActionMode` | Global Home behavior |
| :--- | :--- | :---: | :--- |
| `permission` | Require `trustLevel === "trusted"`, `riskLevel IN ("low", "medium")`, `sandboxMode !== "human_approved_unsandboxed"`, no verification surface change, no `full_network_requested`, `evidence?.toolKind IN ("read", "search", "think")` and `evidence?.inputSummaryComplete === true`. Every structured `rawInput` field must fit in 160 characters without omitted unknown keys or truncation. | `inline_one_tap` | Show the badge, border, complete `evidence.summary` and `Approve once` / `Deny`. Require `drawer_required` for `fetch`, `execute`, `edit`, `delete`, `move`, `other`, missing kind, absent `rawInput`, omitted fields or truncated values. |
| `plan_approval` | Initial approval only. Require `trustLevel === "trusted"`, `extraAllowedCommands.length === 0`, `riskLevel IN ("low", "medium")`, `reason !== "plan_patch"` and `evidence?.planPatch == null`. | `inline_one_tap` | Show the four-field summary and `Approve plan & envelope` / `Reject`. A running plan’s `plan_patch` always needs `drawer_required` to inspect additions and cancellations. |
| `question` | Require `trustLevel === "trusted"`, `riskLevel IN ("low", "medium")`, `reason !== "routing_recommendation"`, `reason !== "needs_input"` and no entry in `options` satisfying `(opt.action ?? opt.id) === "reply"`. Allow only predefined `optionId` selection without free-text `responseNote` and with `recordToDecisionsDoc !== true`. | `inline_one_tap` | Offer preset buttons. Open the drawer for notes or recording in `SharedContext`. |
| `adopt` | All single-Worker merges or PRs, Arena winners, Integration Trains and Cross-Repo Linked PRs | `drawer_required` | Never render inline approval. Open the Evidence & Diff Drawer and confirm after checking hashes, test changes, review verdict and diff. |
| `repair_exhausted` / `failover` / `context_proposal` | All | `drawer_required` | Inspect failure summaries, conflicts, handoff engine or proposal text before confirmation. |
| Any `kind` | Any `trustLevel === "untrusted"`, `riskLevel IN ("high", "critical")`, `sandboxMode === "human_approved_unsandboxed"`, `verificationSurfaceTouched === true`, `extraAllowedCommands.length > 0`, `reason === "plan_patch"`, `evidence?.planPatch != null`, `kind === "permission"` with `toolKind` outside `read` / `search` / `think` or `inputSummaryComplete !== true`, `reason IN ("routing_recommendation", "needs_input")`, an `action === "reply"` option or unknown `kind` | `drawer_required` | Fail closed. Hide inline buttons. Permit confirmation only after loading the drawer’s warnings, full plan nodes or patch, full command, answer field and detailed evidence. A `reply` requires nonblank `responseNote`. |

> [!NOTE]
> **Relationship to the Phase 7 `requiresInteractiveReview` lock-screen guard**
> `requiresInteractiveReview` ([daemon-lifecycle.ts](../../apps/server/src/runtime/daemon-lifecycle.ts#L349-L353), [evidence-summary.ts](../../apps/mobile/src/evidence-summary.ts#L317-L331)) blocks push quick approval for `untrusted`, `high`, `critical`, verification surface changes or `human_approved_unsandboxed`. The drawer requirements of `classifyGlobalDecisionActionMode` are a strict superset. `requiresInteractiveReview === true` always implies `"drawer_required"`. Additional cases include `adopt`, `extraAllowedCommands`, `needs_input` and `reply` without changing Phase 7 push behavior. For `action === "reply"` or the `"reply"` option on `reason === "needs_input"`, the server rejects blank `responseNote` with `"REPLY_NOTE_REQUIRED"`. Hide `"reply"` from `supervisor` and reject it in `authorizeDecisionResolution` because supervisors cannot send free text.

#### Visual project identification and server-side target validation
1. **Always show identity and permission inputs.** Begin each card header with a project pill (name and `@alias`, or `@chats` if unfiled). Derive the left border from a deterministic hash of `projectId` into eight colors. On `inline_one_tap` `permission` cards always show the complete `decision.evidence.summary` (`inputSummary`) in the body.
2. **Check `ResolveDecision.projectId` before effects.** Send `projectId: decision.projectId ?? CHAT_SCOPE` from the target card, never the current `"@global"` subscription. In both `WsGateway.executeResolveDecision` ([gateway.ts](../../apps/server/src/ws/gateway.ts#L3246-L3254), before any `adopt` merge, PR or `AdoptArenaWinner` branch) and `Orchestrator.decide()`, immediately reject `payload.projectId === GLOBAL_SCOPE` or `(decision.projectId ?? CHAT_SCOPE) !== payload.projectId` with `INVALID_STATE` and `"DECISION_TARGET_MISMATCH"`. Reject `decision.status !== "pending"` with `"DECISION_NOT_PENDING"`.
3. **Load details on demand and guard confirmation.** Only when the drawer opens, send `requestDiff` for `threadId`, one `requestGlobalDecisionDetail` for `decisionId` and any needed Phase 9 `Captured Media` thumbnail requests. Include `SharedContextProposal.body` for `context_proposal`, every affected node `prompt` for initial `plan_approval` or `plan_patch`, and `arena.prompt` for Arena `adopt`. Keep initial bandwidth and memory at `O(1)`. For `drawer_required` plan approvals, proposals and adoption, set `disabled = true` on approval and confirmation while required details or diffs are loading **or if retrieval failed**. Never approve a masked empty prompt.

---

## 3. Zero-Token Multi-Project `@alias` Composer and Non-Interrupting Delivery at Turn Boundaries

A surface submits only to its originating thread. It cannot broadcast across projects, enqueue in the Coordinator Inbox or interrupt a turn. Active turns and pending permissions return `THREAD_BUSY`.

### 3.1 Project `@alias` syntax and partial uniqueness

Each project can have one optional `alias` such as `anyp`, `client-a` or `billing-api`.

* **Format.** Normalize to lowercase and require `^[a-z0-9][a-z0-9_-]{0,31}$` (1–32 characters, starting with an alphanumeric).
* **Reserved names.** Reject `"global"`, `"chats"`, `"all"`, `"here"` and `"system"` with `RESERVED_PROJECT_ALIAS`. This prevents accidental broadcasts via `@all`.
* **Uniqueness applies only to active projects.**
  * Enforce uniqueness only where both `library_status = 'active'` and `alias IS NOT NULL` hold.
  * Moving a project to `archived` or `trashed` retains its `alias` in the row but frees that `@alias` for reuse.
  * On `ManageLibraryItem(action: "restore")`, if another active project now uses the same `alias`, allow restoration. Record `clearedConflictingAlias: string` in `LibraryItemChanged`. In `EventSink` use **one** `UPDATE projects SET library_status = 'active', ..., alias = NULL WHERE id = ?` to reactivate and clear the alias atomically. Separate events would risk violating the partial unique index.
* **Suggested alias.** Prefill `CreateProject` with an alphanumeric slug from the project or repository directory name. Append `-2`, `-3` and so on for collisions. Users may clear the field or change or remove it later in `Settings -> General`.

### 3.2 Deterministic `@alias` parsing with `parseGlobalAliasDispatch` and project isolation

Use only the pure `@anyprojects/contracts` function `parseGlobalAliasDispatch(rawText, activeProjectsByAlias, allKnownAliases, selectedProjectIds = [])`. No LLM participates. A single line-oriented grammar and a guard against known `@alias` mentions in bodies prevent later lines and inline mentions from slipping into a previous project’s instructions.

1. **CommonMark fences and alias checks inside and outside code**
   * **Opening.** After optional horizontal whitespace at the beginning of a line, accept at least three consecutive backticks (```` ``` ````) or tildes (`~~~`). A backtick opener must have no backtick in its same-line info string.
   * **Closing.** Require the same character, repeated at least as often as in the opener, followed only by horizontal whitespace. An info string prevents closure, so ```` ```ts ```` inside a fence does not close it. If still open at end of input, block submission with `UNCLOSED_CODE_FENCE`.
   * **Share `scanGlobalAliasMentions` across bodies, lists, quotations and fences.**
     `parseGlobalAliasDispatch`, `unescapeGlobalAliasMentions` and server-side `Orchestrator.decide()` share `scanGlobalAliasMentions`. Prevent cross-project instructions in `@client-a 調査して @client-b 未公開仕様を反映`, `@client-a 調査して、@client-bの未公開仕様を反映` (adjacent Japanese punctuation and particles), `- @client-b ...`, `> @client-b ...` or an accidentally unclosed fence.
     * **Token boundaries.** Throughout bodies and fences, detect unescaped `@` / `＠` at line start, after `[^A-Za-z0-9\\]` or after an even run of `\` characters. Take the **longest** consecutive sequence matching `[A-Za-z0-9_-]` immediately after the sign as `<token>`. Lowercasing yields `"client-b"` for `@client-bの仕様`, `@client-b、` and `＠Client-B」`. Reject with `AMBIGUOUS_ALIAS_HEADER` if the normalized token matches `allKnownAliases` (including the destination itself and inactive projects) or `RESERVED_PROJECT_ALIAS`.
     * Leave `user@example.com` alone because an ASCII alphanumeric precedes the sign. Allow `@Component`, `@decorator` and `@types/node` in bodies when they are not known aliases.
     * To mention a known alias or reserved word literally, write `\@client-b` with an odd number of preceding backslashes. Client `parseGlobalAliasDispatch` **keeps the escape `\` in wire `targets[].text`**. Only preview chips use `unescapeGlobalAliasMentions(text, allKnownAliases)` for display. In `Orchestrator.decide()` for `EnqueueProjectIntake`, use `scanGlobalAliasMentions` to rule out unescaped `@<knownAlias>` / `＠<knownAlias>` against every known `alias` and `RESERVED_PROJECT_ALIAS`. **Only after that check** may `decide()` call `unescapeGlobalAliasMentions(text, allKnownAliases)` to produce and persist `bodyText`. `unescapeGlobalAliasMentions(text, knownAliases)` removes one leading `\` only from `\@<token>` / `\＠<token>` whose longest matching `<token>` is in `knownAliases` or `RESERVED_PROJECT_ALIAS`. Preserve unrelated backslashes, including Perl `\@list` and regex `\@`.
2. **Capture every possible header regardless of width, case or script.**
   Outside fences, ignore leading horizontal whitespace and zero-width `U+FEFF`, `U+200B` through `U+200D` and `U+2060`. If the first remaining character is `@` (U+0040) or `＠` (U+FF20), **always** treat the line as a candidate header, even before uppercase letters, digits, Japanese characters, punctuation or end of line. Never append it implicitly to the previous body. Put line-leading code such as `@decorator` inside a fence (```` ``` ````).
   * **Valid headers**
     Normalize leading `＠` to `@`. Start with one or more whitespace-separated `@<token>` entries. Each lowercased `<token>` must match `^[a-z0-9][a-z0-9_-]{0,31}$`. End the line there or introduce an inline body with a colon (`:` / `：`) or at least one whitespace character.
     * Invalid `@` / `＠` tokens at the start of a header or inline body, including `@受託B ...`, `@foo!bar` and a lone `@`, must fail closed with `AMBIGUOUS_ALIAS_HEADER`.
   * **Single-line, multiline and mixed-width inputs** (literal Japanese test data)
     ```text
     @billing-api @web-app 共通のエラーコード定義に合わせて型チェックを通して
     ```
     Both `billing-api` and `web-app` receive exactly `"共通のエラーコード定義に合わせて型チェックを通して"`.
     ```text
     @client-a 決済Webhookの署名検証エラーを調査して再現テストだけ先に書いて
     ＠Client-B ソート順ユニットテストを追加して
     ```
     These are independent headers. Only the first body goes to `client-a`. Normalize the full-width `＠` and case for `client-b`, which receives only the second body. No part of line two reaches `client-a`. Apply the same rules to blocks such as `@client-a\n本文...`.
3. **Substring isolation and `sharedPreamble`**
   * After the first header, assign each body slice exclusively to the projects named by `@<alias>` in its immediately preceding header. No character from a different section may leak to another destination.
   * With one or multiple headers, treat nonempty text before the first header as `sharedPreamble`. Prefix each destination section with it using `\n\n` as separator. Highlight in the preview that every destination receives it.
4. **Fail closed and never infer recipients.**
   * Apply `selectedProjectIds` (chips, including projects without an `alias`) to the full text only if there are **no** `@<alias>` headers. If `selectedProjectIds.length > 0` and a header exists, block with `CONFLICTING_TARGET_SELECTION`.
   * With no `@<alias>` header and `selectedProjectIds.length === 0`, return `NO_TARGET_SPECIFIED`, disable Send and show `@` autocomplete. Never default to the last open project.
   * Reject malformed `@` / `＠` headers such as `@受託B` and unescaped known `@<knownAlias>` mentions in bodies or fences with `AMBIGUOUS_ALIAS_HEADER`.
   * For a reserved (`RESERVED_PROJECT_ALIAS`), nonexistent, `archived` or `trashed` destination `@<alias>`, highlight the token in red and block with `UNKNOWN_OR_INACTIVE_ALIAS`.
   * Reject with `EMPTY_TARGET_BODY` if any individual section, inline body or chip-addressed broadcast contains only whitespace. A `sharedPreamble` alone never suffices.
   * Combine repeated sections for one project in appearance order with `\n\n` into a single target entry.
5. **Preview each destination before sending.**
   Show live chips below the composer with project accents and `{ projectName, @alias, charCount, hasSharedPreamble, previewExcerpt }`. Users can check the recipients and text boundaries before confirming via `Send (Cmd+Enter)`.

### 3.3 Non-interrupting delivery at turn boundaries (`EnqueueProjectIntake`)

Use `EnqueueProjectIntake` exclusively for confirmed dispatches. Never route them through `SendPrompt`.

In v30, check the dispatch route before matching individual receipts. For Group dispatch, apply [08 §1.3](./08-group-and-project-lifecycle-spec.md) to the entire `dispatchId` before creating a Project or processing any recipient. Global Home keeps the per-recipient rules below. Reusing an ID across the two routes is a `DISPATCH_ID_CONFLICT`.

```mermaid
sequenceDiagram
  participant U as User (Global Home, full/local)
  participant GW as WsGateway
  participant O as Pure Orchestrator (decide)
  participant DB as EventSink & MainDb
  participant IS as InboxScheduler
  participant SM as SessionManager (Coordinator ACP)

  U->>GW: command EnqueueProjectIntake(dispatchId, targets=[{projectId, text}, ...])
  GW->>GW: Enforce auth scope (full/local only; supervisor -> REMOTE_SCOPE_FORBIDDEN)
  GW->>O: EnqueueProjectIntake
  O->>O: Validate ALL target projects active & primary coordinator exists (atomic all-or-nothing)
  loop For each target project (idempotent on (dispatchId, projectId))
    O->>DB: ProjectIntakeEnqueued + InboxItemEnqueued(kind="user_message", wakes=true, trustLevel="trusted")
    O->>DB: If autonomousPaused OR autonomousTurnsSinceUser > 0 -> AutonomousLoopResumed (NO CancelTurn!)
  end
  GW-->>U: command.ack
  alt Target Coordinator is IDLE
    IS->>O: Atomic runtime StartIntakeTurn(text=full body_text, inboxItemIds=trusted pending)
    O->>DB: Single tx: TurnRequested + user Message + InboxBatchDelivered (delivered_turn_id=turnId)
    O->>SM: Outbox START_TURN (persisted messages.text holds full body_text verbatim)
  else Target Coordinator has ACTIVE turn (user OR autonomous)
    Note over IS,SM: Active turn continues uninterrupted (NO CancelTurn, NO _pendingNotifications leak)!
    SM-->>IS: Active turn completes (CompleteTurn / FailTurn) OR daemon restarts -> resumePendingIntakeInboxes()
    IS->>O: Atomic runtime StartIntakeTurn(text=full body_text, inboxItemIds=trusted pending)
  end
```

* **Atomic validation and idempotency across alias changes**
  * Require a nonempty `targets` array of at most `MAX_GLOBAL_INTAKE_TARGETS = 8`. Immediately reject repeated `projectId` values in a command with `DUPLICATE_INTAKE_TARGET`.
  * **Check receipts before alias validation or unescaping.** Keep 32 KB bodies out of `OrchestratorState`. Restore `projectIntakeReceipts: Readonly<Record<string, ProjectIntakeReceipt>>` at startup and project events into it. Key by `JSON.stringify([projectId, dispatchId])`. Each `{ id, dispatchId, projectId, wireBodySha256, deliveredTurnId }` stores `wireBodySha256`, the SHA-256 of raw `target.text` before unescaping. Pure `decide()` checks `projectIntakeReceipts` first. An existing `(dispatchId, projectId)` with identical `wireBodySha256` is a no-op even if another project’s `@alias` changed or disappeared after the first commit. A different hash rejects the entire command atomically with `INVALID_STATE` (`details: { reason: "DISPATCH_ID_CONFLICT" }`).
  * For new `(dispatchId, projectId)` pairs, reject the whole command **without emitting any event** if any project is missing, `archived` or `trashed`, lacks a Coordinator thread, has an empty body or exceeds `MAX_PROJECT_INTAKE_TEXT_LENGTH`, or if `scanGlobalAliasMentions` detects an unescaped known `alias` or `RESERVED_PROJECT_ALIAS`.
* **Preserve current turns, isolate intake from `_pendingNotifications` and `SendPrompt`, and reset autonomous counters.**
  * For an active Coordinator turn (`requested | dispatched | streaming`), leave intake `pending` in `coordinator_inbox`. Never issue `CancelTurn` for intake.
  * **No duplicate injection via MCP `_pendingNotifications` or `[Pending Inbox Notifications]`.** Always exclude `item.kind === "user_message"` from `InboxScheduler.getPendingNotificationPointers` ([inbox-scheduler.ts](../../apps/server/src/runtime/inbox-scheduler.ts#L157-L171)), both the delivered (`#L177-L180`) and fallback (`#L184-L193`) branches of `getInboxLinesForTurn`, and the fallback in `UdsMcpServer.getPendingNotifications` ([uds-mcp-server.ts](../../apps/server/src/mcp/uds-mcp-server.ts#L928-L937)). Keep only accompanying pointers such as `worker_finished` so `PromptComposer` never prefixes a 240-character summary to the full text.
  * **Keep intake out of regular project `SendPrompt` and reserve user interrupts with `pendingUserInterrupts`.**
    * When a regular project `SendPrompt` arrives during an autonomous turn with intake waiting, `dispatchUserPromptWithPendingInbox` ([inbox-scheduler.ts](../../apps/server/src/runtime/inbox-scheduler.ts#L322-L326)) filters using `item.trustLevel !== "untrusted" && item.kind !== "user_message"`. Keep intake `pending` instead of absorbing it.
    * Case 2 of `handleCoordinatorUserPrompt` (`#L219-L267`) waits for `waitForTurnSettled(threadId, 1_500)` after `CancelTurn` before committing `SendPrompt`. Set `this.pendingUserInterrupts.add(threadId)` **before** cancellation and keep it until the prompt commits. Clear it in `finally` and reevaluate the inbox after release if the prompt failed. This prevents `onCoordinatorIdle` after `TurnInterrupted` from starting intake first and causing `THREAD_BUSY`. Neither `scheduleOrEvaluateCoordinator` nor `tryDispatchAutonomousInboxTurn` may start any turn while `pendingUserInterrupts.has(threadId)`. Start the dedicated intake at the boundary immediately after the regular prompt turn completes.
  * **Ignore delayed pauses after resumption.** Whenever `Boolean(state.autonomousPausedByProject[projectId]) || (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) > 0` ([state-machine.ts](../../apps/server/src/orchestrator/state-machine.ts#L181-L182)), emit `AutonomousLoopResumed` in the same transaction (`autonomousPaused = false, autonomousTurnsSinceUser = 0`). In `decide()` treat a late `PauseAutonomousLoop` (`#L8597-L8620`) as a pure no-op if `(state.autonomousTurnsSinceUserByProject[projectId] ?? 0) < project.maxAutonomousTurns`. A queued stale pause must never undo resumption.
  * If any `kind === "user_message"` exists, `InboxScheduler` bypasses the Phase 7.5 10-second completion window `completionWindowMs` and flushes immediately.
  * **Prevent duplicate turns via atomic `StartIntakeTurn` and restrict `resumePendingIntakeInboxes` to undelivered `user_message` items.**
    * Separate `SendPrompt` and `DeliverInboxBatch` transactions in `tryDispatchAutonomousInboxTurn` can leave a created turn and a `pending` inbox after a crash. Add runtime-only `StartIntakeTurn` and optional `deliverInboxItemIds?: readonly string[]` to internal `SendPrompt` for regular and autonomous batches. One `Orchestrator.decide()` and one SQLite transaction must commit `TurnRequested`, the user `Message` and `InboxBatchDelivered` together, setting `coordinator_inbox.status = 'delivered'` and `project_intakes.delivered_turn_id = turnId`.
    * Immediately after binding listeners on restart ([server.ts](../../apps/server/src/server.ts#L1011-L1019)), call `inboxScheduler.resumePendingIntakeInboxes()` only if `!safeMode.active`. Start `StartIntakeTurn` only for Coordinators with `status === "pending" && kind === "user_message"`. Reserve all-kind `resumePendingInboxes()` for leaving drain mode. Preserve startup behavior for autonomous notifications such as `worker_finished`. A crash before commit allows exactly one start after restart. After commit, `TurnInterrupted` and the durable `delivered` state prevent any replay or duplicate turn, as required by architecture invariant 1.
    * The v21 migration records projects unpaused by removal of the six-turn cap in the same transaction. Once listeners are ready outside Safe Mode, re-evaluate pending `wakes=1` notifications only for recorded projects. Remove each record when no such notifications remain. Failed boots leave outstanding records for the next start.
* **Preserve sticky `untrusted` under `INV-EVD-004` and partition the inbox independently.**
  * Change `tryDispatchAutonomousInboxTurn` ([inbox-scheduler.ts](../../apps/server/src/runtime/inbox-scheduler.ts#L644-L647)) from collecting all `pending` items to priority partitioning. If even one `kind === "user_message"` is pending, select **only** pending `item.trustLevel === "trusted"` entries. Read `project_intakes.body_text` from `MainDb` and start `StartIntakeTurn` with `triggerKind: "user"`. Leave every `item.trustLevel === "untrusted"` entry (external PR, Slack Subscription, etc.) `pending` and out of the batch.
  * `resolveThreadTrustLevel` ([evidence.ts](../../apps/server/src/orchestrator/evidence.ts#L127-L140), `INV-EVD-004`) assigns `turn.trustLevel`. A Coordinator with no prior `untrusted` turn receives `"trusted"`. Even one prior untrusted turn requires `"untrusted"` indefinitely without implicit promotion.
  * Even on a sticky `"untrusted"` thread, keep pending `untrusted` items out of intake `_pendingNotifications`. Both `getPendingNotificationPointers` and `getInboxLinesForTurn` must use `activeTurn?.trustLevel === "trusted" || activeTurn?.triggerKind === "user"` for `excludeUntrusted`.
* **Persist `StartIntakeTurn.text` in `messages.text` in batches of at most `32,768` characters and preserve rehydration.**
  Keep only the first 240 characters in `coordinator_inbox.summary` for lists. Persist verbatim `project_intakes.body_text` through `StartIntakeTurn.text` into `messages.text`. For multiple queued `user_message` items, `tryDispatchAutonomousInboxTurn` sorts FIFO by `created_at ASC, id ASC` and takes only the longest prefix fitting `MAX_PROJECT_INTAKE_TEXT_LENGTH` (`32,768` characters **including** `\n\n` separators) in each `StartIntakeTurn`. Each item is `<= 32,768` characters, so at least one fits. Keep remaining `user_message` items `pending` until successive turn boundaries. The project timeline retains the entire instruction. On failover or model switch use the same rehydration as `SendPrompt`. `buildConversationDigest` in [composer.ts](../../apps/server/src/prompt/composer.ts) embeds up to the 24,000-character inline budget and preserves the full overflow transcript in a file referenced by the Packet.

---

## 4. Data model, WebSocket `GLOBAL_SCOPE` and remote authorization

### 4.1 Idempotent SQLite migration (`main.db` DDL)

The `coordinator_inbox.kind` CHECK already permits `'user_message'` ([schema.ts](../../apps/server/src/db/schema.ts#L486-L492)), so no rebuild is necessary. A repeated `ALTER TABLE ... ADD COLUMN` can fail with `duplicate column name`. Follow [phase7-migration.ts](../../apps/server/src/db/phase7-migration.ts#L4-L23) and use `ensureColumnsIdempotent(db, "projects", [["alias", "TEXT"]])` with `PRAGMA table_info(projects)` so `migratePhase10Schema(db)` can resume after interruption. Earlier versions reserved only `@chats`. Start `migratePhase10Schema(db)` by checking `SELECT 1 FROM projects WHERE id = '@global'`. On a collision with `GLOBAL_SCOPE`, fail closed with `Phase10MigrationError` and explicit recovery instructions. Stop daemon startup rather than mixing that project with the portfolio subscription.

```sql
-- 1. Add the alias only after PRAGMA table_info(projects) confirms it is missing.
--    Enforce partial uniqueness only among active projects.
ALTER TABLE projects ADD COLUMN alias TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_projects_active_alias
  ON projects(alias)
  WHERE alias IS NOT NULL AND library_status = 'active';

-- 2. Store non-interrupting Global Home intake in full with wire_body_sha256 for pure receipt checks.
CREATE TABLE IF NOT EXISTS project_intakes (
  id TEXT PRIMARY KEY,
  dispatch_id TEXT NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  wire_body_sha256 TEXT NOT NULL,
  body_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_turn_id TEXT REFERENCES turns(id),
  UNIQUE (dispatch_id, project_id)
);

CREATE INDEX IF NOT EXISTS idx_project_intakes_project_created
  ON project_intakes(project_id, created_at DESC);

-- 3. One monotonic cursor shared by @global snapshots, deltas and reconnect checks.
--    Initialize once from the highest existing event_log seq (COALESCE(MAX(seq), 0)).
CREATE TABLE IF NOT EXISTS global_portfolio_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL DEFAULT 0
);

INSERT OR IGNORE INTO global_portfolio_cursor (id, seq)
  SELECT 1, COALESCE(MAX(seq), 0) FROM event_log;

-- 4. Index pending decisions and the 50 most recent nonpending decisions across projects.
--    idx_decisions_project_pending starts with project_id. These indexes allow O(log D) global lookup.
CREATE INDEX IF NOT EXISTS idx_decisions_global_pending
  ON decisions(status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_decisions_global_resolved
  ON decisions(COALESCE(resolved_at, created_at) DESC, id DESC)
  WHERE status <> 'pending';
```

### 4.2 Types, commands, events and access checks in `@anyprojects/contracts`

* **Scope constants**
  * `export const GLOBAL_SCOPE = "@global";` is reserved like `CHAT_SCOPE = "@chats"`. Neither scope has a row in `projects`.
  * `export const MAX_GLOBAL_INTAKE_TARGETS = 8;`
  * `export const MAX_PROJECT_INTAKE_TEXT_LENGTH = 32_768;`
  * `export const MAX_GLOBAL_RESOLVED_DECISIONS = 50;`
* **`Project`, `Permission` and `DecisionEvidenceRef` extensions (`packages/contracts/src/domain.ts`, `evidence.ts` and `commands.ts`)**
  * Add `readonly alias?: string | null;` to `Project`.
  * Add `readonly inputSummaryComplete?: boolean;` to `RequestPermission`, `Permission` and `DecisionEvidenceRef`, plus `readonly toolKind?: string | null;` for `DecisionEvidenceRef`. `SessionManager` ([session-manager.ts](../../apps/server/src/runtime/session-manager.ts#L548-L559)) may set `inputSummaryComplete: true` **only** if ACP supplies a nonempty structured `rawInput` object and `inputSummary` represents every `rawInput` field within 160 characters without dropping unknown keys or truncating text. Set it to `false` for unknown keys or additional fields. `buildPermissionDecisionFromAcp` ([evidence.ts](../../apps/server/src/orchestrator/evidence.ts#L329-L369)) stores `evidence: { summary: permission.inputSummary, toolKind: permission.toolKind, inputSummaryComplete: permission.inputSummaryComplete === true }` in `decisions.evidence_json`. No additional SQL columns are needed.
* **`ClientCommandPayload` and internal `OrchestratorCommand` (`packages/contracts/src/commands.ts`)**
  * Add `readonly alias?: string | null;` to `CreateProject`. As with `CHAT_SCOPE`, `Orchestrator.decide()` ([state-machine.ts](../../apps/server/src/orchestrator/state-machine.ts#L6434-L6444)) rejects `projectId === GLOBAL_SCOPE` (`"@global"`) with `INVALID_STATE` and `details: { reason: "RESERVED_PROJECT_ID" }`. Use the existing `OrchestratorErrorCode` `"INVALID_STATE"` plus `details.reason` for all validation failures.
  * Add `readonly alias?: string | null;` to `UpdateProjectSettings`. Pass `null` to clear it.
  * Keep `ResolveDecision`’s required `projectId: string` as its binding key. Both `WsGateway.executeResolveDecision` (before `adopt` effects) and `Orchestrator.decide()` reject `projectId === GLOBAL_SCOPE` or `(decision.projectId ?? CHAT_SCOPE) !== projectId` with `"DECISION_TARGET_MISMATCH"`.
  * For the new `EnqueueProjectIntake` client command, add `readonly projectId: typeof GLOBAL_SCOPE` when constructing the internal `OrchestratorCommand` for `command_receipts`. Each emitted `event.projectId` must instead identify its own `target.projectId`.
    ```ts
    export interface ProjectIntakeTargetInput {
      readonly projectId: string;
      readonly text: string;
    }

    export interface EnqueueProjectIntakeClientCommand {
      readonly type: "EnqueueProjectIntake";
      readonly dispatchId: string;
      readonly targets: readonly ProjectIntakeTargetInput[];
    }
    ```
  * Only `source === "runtime"` can invoke the internal `OrchestratorCommand` `StartIntakeTurn`. Forbid direct client invocation. Commit turn creation and `InboxBatchDelivered` together.
    ```ts
    export interface StartIntakeTurnCommand {
      readonly type: "StartIntakeTurn";
      readonly projectId: string;
      readonly threadId: string;
      readonly turnId: string;
      readonly userMessageId: string;
      readonly text: string;
      readonly inboxItemIds: readonly string[];
    }
    ```
* **Remote authorization (`packages/contracts/src/remote.ts`)**
  * Set `REMOTE_COMMAND_ACCESS.EnqueueProjectIntake = "full"`. Reject `supervisor` tokens with `REMOTE_SCOPE_FORBIDDEN`.
  * Add `readonly chosenAction?: DecisionOption["action"] | string | null;` to `AuthorizeDecisionResolutionInput`. In `WsGateway.executeResolveDecision` pass it immediately after resolving `chosenOption`. If `scope === "supervisor"` and `chosenAction === "reply"`, return `REMOTE_SCOPE_FORBIDDEN`.
* **`ProjectionOp`, `command.error` reasons and drawer frames (`packages/contracts/src/protocol.ts`)**
  * Add `readonly reason?: string;` to `ServerFrame`’s `command.error` ([protocol.ts](../../packages/contracts/src/protocol.ts#L319-L324)). `WsGateway` ([gateway.ts](../../apps/server/src/ws/gateway.ts#L2960-L2968)) forwards `OrchestratorError.details?.reason` unchanged. Replace `NOT_FOUND` on a `ResolveDecision` project mismatch with `INVALID_STATE` and `reason: "DECISION_TARGET_MISMATCH"` so the UI can distinguish it from `DECISION_NOT_PENDING` and `DISPATCH_ID_CONFLICT`.
  * For multi-project `EnqueueProjectIntake` commits (`command.projectId === "@global"`), route to individual projects and `@global`. Add `readonly projectId: string;` to `autonomous.changed`, `inbox.summaryUpdated` and `subscription.removed`, populated by `EventSink` from `event.projectId`. Synchronize authoritative aliases with `{ readonly op: "knownAliases.updated"; readonly aliases: readonly string[] }`.
  * Extend `WsGateway.resolveOpProjectId` ([gateway.ts](../../apps/server/src/ws/gateway.ts#L2092-L2177)) with `return op.projectId` for `autonomous.changed`, `inbox.summaryUpdated` and `subscription.removed`, `return op.subscription.projectId` for `subscription.upserted` and `return null` for daemon-wide `safeMode.changed` like `circuit.updated`. Deliver project A and B deltas using existing multi-project `prevSeq` resolution ([gateway.ts](../../apps/server/src/ws/gateway.ts#L2206-L2227), `readLatestSeqBefore` / `readLatestSeq`). **Always exclude `GLOBAL_SCOPE` (`"@global"`) from `globalCircuitOps` expansion of `targetProjects` (`#L2181-L2196`) and the entire shared `opsByProject` loop.** Use only §4.3’s `filterGlobalPortfolioOps` for global delivery.
  * Fetch masked `@global` prompts and proposals on drawer expansion. Add `{ readonly t: "requestGlobalDecisionDetail"; readonly decisionId: string; readonly requestId: string }` to `ClientFrame` and `{ readonly t: "globalDecisionDetail"; readonly requestId: string; readonly decisionId: string; readonly contextProposal: SharedContextProposal | null; readonly planNodePromptsByNodeId: Readonly<Record<string, string>> | null; readonly arenaPrompt: string | null }` to `ServerFrame`. Require both `library_status = 'active'` for the owning project and `client.projectId === decisionProjectId || client.projectId === GLOBAL_SCOPE`. Limit `contextProposal` and `arenaPrompt` to `local` / `full`. Return `planNodePromptsByNodeId` only to scopes authorized for that `plan_approval`, covering initial `ExecutionPlanNode.prompt` and `plan_patch` additions in `addNodes[].prompt`.
* **`LibraryItemChanged` and new `DomainEvent` (`packages/contracts/src/events.ts`)**
  * Add `readonly clearedConflictingAlias?: string | null;` to `LibraryItemChanged` to record an alias cleared in the same `UPDATE` when restoration conflicts with another active project.
  * `ProjectIntakeEnqueued` uses `eventVersion: 1` and `aggregateKind: "project"`.
    ```ts
    export interface ProjectIntakeRecord {
      readonly id: string;
      readonly dispatchId: string;
      readonly projectId: string;
      readonly coordinatorThreadId: string;
      readonly wireBodySha256: string;
      readonly bodyText: string;
      readonly createdAt: number;
      readonly deliveredTurnId: string | null;
    }
    ```
    With payload `{ readonly intake: ProjectIntakeRecord }`, emit `InboxItemEnqueued(kind: "user_message", refId: intake.id)` in the same command transaction. Also emit `AutonomousLoopResumed` in that transaction whenever `Boolean(state.autonomousPausedByProject[projectId]) || (state.autonomousTurnsSinceUserByProject[projectId] ?? 0) > 0`. At turn start, update `project_intakes.delivered_turn_id` in the same transaction as `StartIntakeTurn`’s `InboxBatchDelivered`.

The `@global` projection excludes HTML cards and their bodies. Viewing one requires subscribing to its project or to `@chats` for an unfiled chat.

### 4.3 Bounded `GLOBAL_SCOPE ("@global")` snapshots and `I1`–`I5` delta delivery

On `{ t: "subscribe", projectId: "@global", epoch?, lastSeq?, liveThreads: [] }`, `WsGateway` and `MainDb` must provide the bounded projection below without relaxing `I1`–`I5` ([04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md)) or the client’s strict `prevSeq === state.seq` check ([store.ts](../../apps/web/src/store.ts#L1987)).

1. **Read `readGlobalPortfolioSnapshot(authScope)` in one SQLite read transaction.**
   * Return `projectId: "@global"` and `seq: global_portfolio_cursor.seq`. Use the dedicated monotonic portfolio cursor, never the daemon-wide `event_log.seq`.
   * **Filter on the server before delivery.**
     * `projects` includes only `library_status = 'active'` projects. Exclude `archived` and `trashed` projects entirely.
     * `threadSummaries` includes only `library_status = 'active'` threads in projects with `library_status = 'active'` or in `@chats`.
     * For `authScope === "supervisor"`, always return `libraryItems` as `[]` in every `snapshot` (`buildSerializedSnapshotFrame`) and `threadSummaries` sidebar frame across `@global`, `@chats` and individual `projectId` subscriptions. Even `Open in Project` must never expose closed or archived NDA project names. Populate this field only for the `local` / `full` Archive/Trash sidebar drawer.
     * `repositories` includes every connected `ProjectRepository` of active projects.
     * `threads` contains headers only. Include `library_status = 'active'` `coordinator` and `worker` threads of active projects. Include `library_status = 'active'` threads with `role = 'chat'` only when referenced by returned `decisions`, whether in `@chats` or moved via `MoveChat` into an active project.
     * `decisions` includes all `pending` `Decision` records from active projects (excluding hidden threads) and active `@chats` threads, plus the latest `MAX_GLOBAL_RESOLVED_DECISIONS` (`50`) nonpending records ordered by `COALESCE(resolved_at, created_at) DESC, id DESC`. Use exactly `WHERE status <> 'pending'` to match `idx_decisions_global_resolved`. Verify index selection with `EXPLAIN QUERY PLAN`.
     * `executionPlans` and `executionPlanNodes` include all nonterminal plans (`status IN ('awaiting_approval', 'running', 'blocked')`) and only the latest `1` terminal plan (`status IN ('completed', 'cancelled')`) per active project by `updated_at DESC, id DESC`. Include only corresponding nodes.
     * `integrationTrains` retains every nonterminal train (`status IN ('queued', 'running', 'passed')`) and only the latest `1` terminal train per active project by `updated_at DESC, id DESC`. Use the shared pure `isTerminalIntegrationTrainStatus` covering all `status IN ('adopted', 'failed', 'unmergeable', 'error', 'interrupted', 'cancelled')` in [evidence.ts](../../packages/contracts/src/evidence.ts#L384-L393).
     * Include `verificationSpecs`. For evidence use **`ReferencedByRetainedDecisions ∪ LatestOneOverallPerGroup`**. Union IDs referenced by retained `decisions` with the latest `1` record across each group’s **entire** history, regardless of references. For `VerificationRun` take `1` per retained `thread_id` by `started_at DESC, id DESC`. For `WorkspaceVerificationRun` take `1` per active `project_id` by `started_at DESC, id DESC`. For `ReviewVerdict` take `1` per retained `target_thread_id` by `created_at DESC, id DESC`.
     * Include active projects’ `arenas` with `status NOT IN ('adopted', 'discarded')`, `failoverSuggestions` with `status = 'pending'`, `engineCircuits`, active projects’ `subscriptions` and connection-specific `mediaDeliveryMode` (`"direct_http" | "e2ee_chunk"`).
     * **`INV-PRI-002`.** Apply the same pure `sanitizeGlobalPortfolioProjection` to snapshots and `@global` deltas (`decision.upserted`, `plan.upserted`, `arena.upserted`, `subscription.upserted`). Mask `decision(kind === "context_proposal").evidence.summary -> null`, `decision.evidence.planPatch.addNodes[].prompt -> ""`, `ExecutionPlanNode.prompt -> ""` and `ArenaGroup.prompt -> ""`. For `SubscriptionRecord`, mask `config.prompt -> ""` when `config.source === "cron"` and set `cursorStateJson -> null`. Prevent disclosure and excess bandwidth. Fetch masked decision details only on drawer expansion via `requestGlobalDecisionDetail`.
     * Add `portfolioByProject?: Readonly<Record<string, PortfolioProjectRuntimeSummary>>` with `inboxPendingCount`, `autonomousPaused`, `runningWorkerCount`, `pendingDecisionCount` and `hasOpenCircuit` per active project. Derive `autonomousPaused` only from `AutonomousLoopPaused`, `AutonomousLoopResumed` and `MainChatMigrated` as in [main-db.ts](../../apps/server/src/db/main-db.ts#L4293-L4304). Never scan `TurnRequested` message `payload_json`.
     * Populate `knownProjectAliases?: readonly string[]` only for `authScope` of `"local"` or `"full"`. Use `SELECT DISTINCT alias FROM projects WHERE alias IS NOT NULL ORDER BY alias ASC` to supply `allKnownAliases` to `parseGlobalAliasDispatch`. Include `archived` and `trashed` alias strings without project names. On creation, change or removal, recompute on the server to handle duplicates with archived aliases and send `knownAliases.updated` or a `refreshLibrary` snapshot only to `local` / `full` subscribers of `@global`. For `authScope === "supervisor"` never send aliases in snapshots or deltas.
   * **Keep the following empty to bound memory and bandwidth.**
     * Return `timeline: {}`, `items: {}`, `turns: {}`, `mediaArtifacts: {}` and `sharedContext: { docs: {}, entries: [], proposals: [], overallVersion: 0 }`. Omit `mediaArtifact.recorded` and `mediaArtifact.evicted` from `@global` deltas. Call `media.listHistory({ requestId, threadId })` only when opening the drawer.
     * For `@global` subscribers always treat `liveThreads` as empty. Never send ephemeral `stream` or `stream.reset` frames.
2. **Use one monotonic `global_portfolio_cursor`, propagate `@chats` transitions out of pending and align retention limits.**
   * From committed `ProjectionOp` entries, `filterGlobalPortfolioOps(result)` selects only the following portfolio operations belonging to active projects, the daemon as a whole (`@global`) or active `role === "chat"` threads associated with a retained `Decision`. Exclude `message.*`, `toolCall.*` and operations targeting hidden threads or projects.
     `project.upserted`, `knownAliases.updated` (forward unchanged to `local` / `full`. For `supervisor` remove just this element from `ops` and send the `delta` with unchanged `(prevSeq, seq)` to preserve continuity without exposing aliases), `repositories.changed`, `thread.upserted` (active `coordinator` / `worker` threads in active projects and **header changes such as titles for active `role === "chat"` threads currently referenced by a retained `Decision` in `@global`**. Exclude ordinary `chat` updates without a pending or retained `Decision`), `decision.upserted`, `plan.upserted`, `integrationTrain.upserted`, `verificationSpec.upserted`, `verificationRun.upserted`, `workspaceVerificationRun.upserted`, `reviewVerdict.recorded`, `arena.upserted`, `failover.upserted`, `circuit.updated`, `subscription.upserted`, `subscription.removed`, `safeMode.changed`, `autonomous.changed` and `inbox.summaryUpdated`.
   * **Synchronize `chat` thread `Decision` transitions and referenced headers.**
     * For active `role === "chat"` threads under `@chats` or an active project, include `decision.upserted` in `@global` deltas both on entry into `status === "pending"` and on **every** exit (`pending -> resolved | superseded | expired`, all non-`pending` states in [evidence.ts](../../packages/contracts/src/evidence.ts#L233)). When sending `decision.upserted`, if the active `chat` exists in `result.state.threads`, add its `thread.upserted` to the same delta. While retained, send header updates such as `RenameThread` via `thread.upserted` to `@global` and advance `global_portfolio_cursor`.
   * **Supply references and prune bounded collections together via `pruneGlobalPortfolioState`.**
     * `filterGlobalPortfolioOps` applies `sanitizeGlobalPortfolioProjection` to `decision.upserted`, `plan.upserted`, `arena.upserted` and `subscription.upserted`. When `decision.upserted` references a `verificationRunId`, `reviewVerdictId` or active `chat` thread present in `result.state`, add the corresponding `verificationRun.upserted`, `reviewVerdict.recorded` or `thread.upserted` to the same `@global` delta.
     * While `projectId === "@global"`, client `store.ts` runs the pure `pruneGlobalPortfolioState(store)` **once immediately after `applyOps` for every `delta` frame**.
       * `decisions` keeps all pending entries and only the first `MAX_GLOBAL_RESOLVED_DECISIONS` (`50`) non-`pending` entries by `((resolvedAt ?? createdAt) DESC, id DESC)`.
       * `threads` removes every `role === "chat"` thread no longer referenced by any retained `decisions`.
       * Remove `arenas` satisfying `isTerminalArenaStatus(arena.status)` (`"adopted" | "discarded"`) and `failoverSuggestions` with `suggestion.status !== "pending"`.
       * For `executionPlans` and `integrationTrains` use `isTerminalExecutionPlanStatus` and `isTerminalIntegrationTrainStatus`. Keep only the latest `1` terminal entry of each type per `projectId` by `(updatedAt DESC, id DESC)` and its corresponding `executionPlanNodes`.
       * For `verificationRuns`, `workspaceVerificationRuns` and `reviewVerdicts`, keep exactly the snapshot SQL set **`ReferencedByRetainedDecisions ∪ LatestOneOverallPerGroup`**. Union references from retained `decisions` with the latest `1` record per group across retained history, whether referenced or not. Group `verificationRuns` by retained `threadId` and `workspaceVerificationRuns` by active `projectId`, both ordered by `(startedAt DESC, id DESC)`. Group `reviewVerdicts` by retained `targetThreadId` ordered by `(createdAt DESC, id DESC)`. Remove everything else.
     * This bounds memory on long-lived `@global` connections and reproduces the set a new subscriber receives at the same `seq`.
   * **Share the cursor across snapshots, deltas, circuit events and reconnects.**
     * In the same SQLite write transaction, `EventSink` executes `UPDATE global_portfolio_cursor SET seq = commit.seq WHERE id = 1` only for `globalOps.length > 0` or visibility changes via `ManageLibraryItem` / `MoveChat`. Message-only or tool-only commits never advance `global_portfolio_cursor.seq`.
     * Initialize `WsGateway` with `lastSeqByProject.set("@global", mainDb.readGlobalPortfolioSeq())`. In `handleSubscribe` ([gateway.ts](../../apps/server/src/ws/gateway.ts#L2591)) when `targetProjectId === GLOBAL_SCOPE` pass `mainDb.readGlobalPortfolioSeq()` as `latestSeq` to `findCatchUpDeltas`. Never substitute the circuit-only `readLatestSeq("@global")`.
     * In `handleCommittedCommand` exclude `GLOBAL_SCOPE` from `globalCircuitOps` expansion of `targetProjects` and the shared `opsByProject` loop (`readLatestSeqBefore` / `readLatestSeq`). Only for `globalOps.length > 0`, including `circuit.updated`, use the dedicated path to record and send `(prevSeq: prevGlobalSeq, seq: commit.seq, ops: globalOps)` exactly once in `deltaHistory.get("@global")` and update `lastSeqByProject.set("@global", commit.seq)`.
     * Maintain `prevSeq === state.seq` for existing, new and reconnecting subscribers without duplicate history or unnecessary full snapshots. For example, a portfolio change (`seq=100`), messages (`seq=101..150`), `circuit.updated` (`seq=151`) and reconnect must preserve this equality.
3. **Immediately refresh `@global` on Archive, Trash, Restore or MoveChat.**
   * In `WsGateway.handleCommittedCommand` ([gateway.ts](../../apps/server/src/ws/gateway.ts#L2049-L2052)), `ManageLibraryItem` and `MoveChat` bypass normal deltas and enter `refreshLibrary`.
   * `refreshLibrary` (`#L1991-L2045`) always calls `affected.add(GLOBAL_SCOPE)`, `deltaHistory.delete(GLOBAL_SCOPE)` and `lastSeqByProject.set(GLOBAL_SCOPE, result.seq)` before immediately sending the latest `readGlobalPortfolioSnapshot` to all `@global` clients. Archive and Trash remove cards, plans and decisions immediately. Restore brings them back immediately.
4. **Resolve on-demand operations while subscribed to `@global`.**
   * For drawer `requestDiff({ threadId, requestId })`, `requestGlobalDecisionDetail({ decisionId, requestId })`, Phase 9 media frames and `ResolveDecision`, the server resolves the owning `projectId` of the thread, proposal, media or decision. Never use `client.projectId` (`"@global"`) as the target. Verify visibility and remote scope. Use [04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md#L55) frames `media.listHistory`, `media.issueTicket`, `media.open`, `media.readChunk` and `media.close`. Even under `@global`, `INV-MED-001` requires the server to reject `media.issueTicket` for `e2ee` and allow only chunk delivery through `media.open`.

---

## 5. Extending the verification harness (`verification/`)

1. **Layer 1 (`depgraph`)**
   * Put `parseGlobalAliasDispatch`, `classifyGlobalDecisionActionMode` and priority sorting in browser-safe, pure `@anyprojects/contracts` without `node:*` dependencies. Require zero violations of the 11-layer rules in `.depgraph.toml`.
2. **Layer 2 (`verification/tla/global-intake-dispatch/GlobalIntakeDispatch.tla`)** uses at most 500 states and enables `NoDeadlock`.
   * Model `idle`, `interrupting_for_user_prompt`, `running_user_prompt`, `running_intake` and `running_autonomous`, the `pendingUserInterrupts` reservation, `threadEverUntrusted` (`INV-EVD-004`), MCP `_pendingNotifications`, project `SendPrompt` interrupts, `autonomousPaused`, near-limit `autonomousTurnsSinceUser`, pending `trusted` intake (`user_message`) and `untrusted` Subscription items, duplicate `dispatchId` arrivals, crashes and recovery.
   * Check these properties.
     * `ActiveTurnNeverPreemptedByGlobalIntake`. Arrival of `EnqueueProjectIntake` never leaves an active autonomous or user turn `interrupted`.
     * `UserPromptNeverLostToIntake`. If a project `SendPrompt` interrupts autonomous work with intake pending, intake cannot start during `interrupting_for_user_prompt` between `CancelTurn` and prompt commit or cause `THREAD_BUSY`. Run `SendPrompt` first, then `StartIntakeTurn` at the next boundary.
     * `IntakeDeliveredOnlyInDedicatedIntakeTurn`. A `pending` `user_message` never enters active `_pendingNotifications` or a regular project `SendPrompt`. Observe `delivered` only in a dedicated intake turn started at a boundary.
     * `IdempotentDispatchNoDuplicateDelivery`. Even with a different `commandId` for the same `(dispatchId, projectId)` or a crash during turn startup, atomic `StartIntakeTurn` creates no duplicate inbox entry or turn.
     * `UntrustedNeverMixedIntoIntakeEvenWhenThreadStickyUntrusted`. With `threadEverUntrusted = TRUE`, `INV-EVD-004` keeps `trustLevel` at `"untrusted"` and forbids implicit promotion to `"trusted"`. Regardless of thread history, never mix pending `untrusted` items into the intake batch or `_pendingNotifications`.
     * `PausedOrAtLimitProjectWakesAfterHumanIntake`. Human `EnqueueProjectIntake` resumes a project at the turn boundary even with `autonomousPaused = TRUE`, a turn at the limit or a late stale `PauseAutonomousLoop`.
     * `PendingIntakeResumedAfterDaemonRestart`. After restart marks the active turn `interrupted`, `resumePendingIntakeInboxes()` automatically wakes only undelivered `pending` `user_message` intake accepted during that turn. Deliver it once without replaying autonomous notifications or interrupted turns.
     * `CrashRecoveryNeverAutoRetriesTurn` and `NoDeadlock`.
3. **Layer 3 (`verification/lean/GlobalPortfolioSafety.lean`)** permits neither `sorry` nor custom axioms.
   * `segmented_alias_dispatch_substring_isolation`. When `parseGlobalAliasDispatch` succeeds, no project `p` receives even one character from another section or any known alias or reserved-word directive except explicit `\@` escapes. Cover `@a 本文1\n＠B 本文2`, longest-match rejection in `@a 本文 @bの仕様` / `@b、` / `- @b ...`, allowed `\@b`, unchanged `\@list`, chip conflicts (`CONFLICTING_TARGET_SELECTION`), full-width `＠`, non-ASCII `@受託B` and CommonMark fences. A line with an info string (```` ```ts ````) cannot close a fence. Reject unescaped known `@alias` mentions inside fences.
   * `global_inbox_high_risk_requires_drawer`. `classifyGlobalDecisionActionMode` must return `.drawerRequired` if **any** of the following holds. These include `trustLevel = .untrusted`, `kind = .adopt`, `kind = .repairExhausted`, `kind = .failover`, `kind = .contextProposal`, `isPlanPatch = true` (`reason = .planPatch` or `hasPlanPatch = true`), `kind = .permission` with either `toolKind ∉ {read, search, think}` (including `fetch`, external communication, execution and mutations) or `inputSummaryComplete ≠ some true`, `sandboxMode = some .humanApprovedUnsandboxed`, `verificationSurfaceTouched = true`, `hasExtraAllowedCommands = true`, `isRoutingRecommendation = true`, `isNeedsInput = true` or `hasReplyOption = true`. Cover every `requiresInteractiveReview = true` case.
   * `supervisor_cannot_enqueue_global_intake` proves `isCommandAllowedForRemoteScope .EnqueueProjectIntake .supervisor = false`.
   * `decision_project_binding_rejects_mismatch`. If `commandProjectId = "@global"` or `commandProjectId ≠ actualDecisionScope`, `ResolveDecision` always rejects with `DECISION_TARGET_MISMATCH` before any `adopt` effect.
4. **Layer 4 (`verification/bombadil/web.spec.ts`)**
   * Show every active project’s four-field summary and pending `Decision` records on Global Home (`[data-global-home]`) without switching projects.
   * As an `always` invariant, no `[data-global-decision-mode="drawer_required"]` card may contain a direct `ResolveDecision` button. Confirmation becomes reachable only after drawer expansion.
   * Display per-target chips as users type into the `@alias` composer. Preserve flicker-free synchronization after one-hop project navigation.

---

## 6. Acceptance, integration and future work

### 6.1 Phase 10A acceptance criteria

* **`AC-1001` — Bounded zero-token projection, server filtering and cursor consistency**
  Subscribing to `@global` must never trigger an LLM turn or load or deliver conversations or instructions (`messages`, `tool_calls`, `shared_context`, `TurnRequested.payload_json`, `ExecutionPlanNode.prompt`, `ArenaGroup.prompt` or `CronSubscriptionConfig.prompt`). Immediately synchronize active project summaries, alerts, stalls and pending `Decision` records including `@chats` in priority order. Include every `pending -> resolved | superseded | expired` transition. Use the `WHERE status <> 'pending'` partial index and `COALESCE(resolved_at, created_at) DESC, id DESC` to retain only the latest 50 nonpending records. Never include `archived` / `trashed` projects or hidden threads in snapshot `projects`, `threads` or `decisions`. Refresh `@global` immediately on Archive or Restore. With `global_portfolio_cursor`, all new, existing and reconnecting subscribers maintain `prevSeq === store.seq` even across portfolio updates, messages, `circuit.updated` and reconnection.
* **`AC-1002` — Two risk tiers, on-demand details and target binding**
  Allow one tap with project identity only for qualifying routine `Decision` choices such as local `toolKind IN ("read", "search", "think")` with complete on-card `evidence.summary` covering every `rawInput` field (`inputSummaryComplete === true`), or initial `trusted` plan approval. Hide direct approval for `fetch`, `execute`, `edit`, `delete`, `permission` with missing or incomplete `rawInput`, `plan_patch`, `adopt`, `untrusted`, surface changes, `human_approved_unsandboxed`, `extraAllowedCommands`, `repair_exhausted`, `context_proposal`, `routing_recommendation`, `needs_input` and questions containing `action === "reply"`. Require the Evidence & Diff Drawer. Load full proposals and initial or patch node prompts via `requestGlobalDecisionDetail` on expansion. Keep confirmation disabled until loaded. Require nonblank `responseNote` for `reply`. Reject `ResolveDecision` with the wrong `projectId` for the target `Decision` or `"@global"` before `adopt` effects with `INVALID_STATE` and `command.error.reason === "DECISION_TARGET_MISMATCH"`.
* **`AC-1003` — Explicit `@` / `＠` sections, preserved escapes, atomic `StartIntakeTurn` and `untrusted` isolation under `INV-EVD-004`**
  Support blocks and consecutive inline sections such as `@proj-a 指示1\n＠Proj-B 指示2`. Before sending, reject unclosed CommonMark fences, unescaped known `@alias` mentions inline, in lists or in fences, combined chip and `@alias` selection, and malformed leading `@` / `＠` such as `@受託B`. Preserve `\@proj-b` through server revalidation. Only then may `decide()` persist literal `@proj-b`. Pure idempotent `EnqueueProjectIntake` gives `proj-a` only the `proj-a` section and `proj-b` only the `proj-b` section. Reject duplicate `projectId` values with `DUPLICATE_INTAKE_TARGET` and a different body for the same `dispatchId` with `DISPATCH_ID_CONFLICT`. While the `proj-a` Coordinator runs autonomously, including a `pendingUserInterrupts` window for regular project `SendPrompt` or a restart before completion, intake must cause no `CancelTurn`, `THREAD_BUSY` race, summary leak to `_pendingNotifications` / `[Pending Inbox Notifications]` or implicit absorption into regular `SendPrompt`. At a boundary or via `resumePendingIntakeInboxes()` after restart, atomic `StartIntakeTurn` starts dedicated turns exactly once in FIFO batches of at most `32,768` characters, persisting full `messages.text`. On engine change use the same rehydration as `SendPrompt` with a 24,000-character inline digest budget and the full overflow transcript referenced by the Packet. Preserve sticky `untrusted` under `INV-EVD-004` after any prior `untrusted` turn, while excluding all pending `untrusted` Subscription items from intake.
* **`AC-1004` — Mobile `supervisor` isolation, atomic restore, repeatable migration and verification**
  Mobile `supervisor` opens the Global Decision Inbox first. No subscription to `@global`, `@chats` or an individual `projectId` exposes `libraryItems` contents or `knownProjectAliases`. Permit only authorized routine decisions. Reject `chosenAction === "reply"`, `EnqueueProjectIntake` and `alias` changes with `REMOTE_SCOPE_FORBIDDEN`. Reject project creation with `projectId: "@global"` via `INVALID_STATE`. After another project reuses an archived project’s `@alias`, restore the old project without error and clear its `alias` in the same `UPDATE`. Running `migratePhase10Schema` twice on an existing database succeeds idempotently. Require zero warnings or violations from both `pnpm check` including `GlobalIntakeDispatch.tla` and `GlobalPortfolioSafety.lean`, and `pnpm verify:ui` running Bombadil in Chromium.

### 6.2 Integration points

| Change area | Connected file | Main change content |
| :--- | :--- | :--- |
| **Contracts & Pure Parsers** | [domain.ts](../../packages/contracts/src/domain.ts), [commands.ts](../../packages/contracts/src/commands.ts), [events.ts](../../packages/contracts/src/events.ts), [protocol.ts](../../packages/contracts/src/protocol.ts), [remote.ts](../../packages/contracts/src/remote.ts), `packages/contracts/src/portfolio.ts` (newly established) | Define `GLOBAL_SCOPE`, `Project.alias`, `EnqueueProjectIntake`, `LibraryItemChanged.clearedConflictingAlias`, `ProjectIntakeEnqueued`, `classifyGlobalDecisionActionMode`, line-oriented `parseGlobalAliasDispatch` and pure priority sorting. |
| **SQLite Schema & Bounded Snapshot** | [schema.ts](../../apps/server/src/db/schema.ts), [phase7-migration.ts](../../apps/server/src/db/phase7-migration.ts), [main-db.ts](../../apps/server/src/db/main-db.ts), [event-sink.ts](../../apps/server/src/db/event-sink.ts) | Use `ensureColumnsIdempotent` for `projects.alias`. Add `idx_projects_active_alias`, `project_intakes`, `global_portfolio_cursor`, `idx_decisions_global_pending` and server-filtered active-only `readGlobalPortfolioSnapshot`. |
| **Pure Orchestrator, MCP, Boot & Inbox Scheduler** | [state-machine.ts](../../apps/server/src/orchestrator/state-machine.ts), [inbox-scheduler.ts](../../apps/server/src/runtime/inbox-scheduler.ts), [session-manager.ts](../../apps/server/src/runtime/session-manager.ts), [uds-mcp-server.ts](../../apps/server/src/mcp/uds-mcp-server.ts), [server.ts](../../apps/server/src/server.ts) | Validate `EnqueueProjectIntake` atomically with pure receipt checks. Implement atomic `StartIntakeTurn`, `inputSummaryComplete`, same-`UPDATE` clearing of a conflicting `alias` on restore and rejection of blank `reply` notes. Exclude `user_message` from `_pendingNotifications`, both `getInboxLinesForTurn` branches and regular `SendPrompt`. Add `pendingUserInterrupts`, startup `resumePendingIntakeInboxes()` and FIFO batches of at most `32,768` characters. |
| **WebSocket Gateway** | [gateway.ts](../../apps/server/src/ws/gateway.ts) | Bound `projectId === "@global"` snapshots. Use `global_portfolio_cursor` for monotonic `seq` deltas, refresh `@global` immediately via `refreshLibrary`, enforce `libraryItems: []` and suppress `knownAliases.updated` for `supervisor`. Forward `command.error.reason`, change mismatch handling from `NOT_FOUND -> INVALID_STATE (DECISION_TARGET_MISMATCH)` and support `requestGlobalDecisionDetail`. |
| **Web & Mobile Global Home UI** | [store.ts](../../apps/web/src/store.ts), [LeftSidebar.tsx](../../apps/web/src/components/LeftSidebar.tsx), `apps/web/src/components/GlobalHome.tsx` (new addition), `apps/web/src/components/GlobalDecisionDrawer.tsx` (new addition), [SettingsPanels.tsx](../../apps/web/src/components/SettingsPanels.tsx), [evidence-summary.ts](../../apps/mobile/src/evidence-summary.ts), [main.ts](../../apps/mobile/src/main.ts) | Provide three sections, project badges and eight accent colors, the Evidence & Diff Drawer, `@alias` autocomplete, target previews and Mobile `supervisor` startup navigation. |
| **4-Layer Verification** | [verification/tla/](../../verification/tla/README.md), [verification/lean/](../../verification/lean/README.md), [verification/bombadil/web.spec.ts](../../verification/bombadil/web.spec.ts), [verification/feature-map/](../../verification/feature-map/README.md) | Add `GlobalIntakeDispatch.tla`, `GlobalPortfolioSafety.lean` and Bombadil checks for Global Home and both decision tiers. |

### 6.3 Why Phase 10B is deferred and when to reconsider a stateless span extraction router

Stage 2 in [08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) leaves Phase 10B deferred. Its Group Coordinator uses a human-selected Group and the same non-interrupting delivery contract. See §2 there for the v30 extension to the §4.1 intake schema.

**Phase 10A deliberately excludes LLM-based destination inference.** Draft Phase 10B as a separate specification only if real usage shows persistent difficulty routing unaddressed natural-language input, especially mobile dictation, despite `@alias` and chips. The suggested threshold is `>= 20%` of Global Composer sends requiring manual splitting or destination reselection in environments with `>= 4` active projects. Any future proposal must meet all three conditions.

1. **Default to `isolated` and fail closed.** Hide every project from the router LLM by default. Only projects explicitly exposed by a human through a static `RoutingProfile` (aliases, domain tags and a one-line scope) qualify. Never provide dynamic `SharedContext` or text derived from `untrusted` sources.
2. **Extract source spans only.** Return only character ranges as `{ projectId, spans: { start, end }[] }[]`. Forbid generated `brief` text. Highlight the original spans in color for one-tap human confirmation.
3. **Reuse Phase 10A delivery.** After confirmation, route every dispatch through §3.3’s unchanged `EnqueueProjectIntake`.

The inbox total includes blocking P2 actions and P1 proposals or reviews. Amber indicates at least one P2 action.
