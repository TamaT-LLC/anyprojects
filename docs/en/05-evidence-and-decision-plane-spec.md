English | [日本語](../05-evidence-and-decision-plane-spec.md)

# 05. Evidence Plane & Cognitive-Compression Orchestrator Design Specification

This is the canonical design specification for Phases 7, 7.5, 8 and 9 of **AnyProjects (`anyprojects` / `anyp`)**. Phases 0–6 established local-first execution with a Pure Orchestrator, three persistence tiers, invisible Git checkpoints, ACP across four different engines and an E2EE Mobile Companion. Phases 7–9 add independent verification (Evidence Plane), orchestration that reduces human workload (Decision Queue and Static Execution Plan) and media artifacts (Media Artifact Plane).

---

## 1. Design Philosophy and Architecture Invariants

### 1.1 North Star — reduce human cognitive load from `O(N)` to `O(1)`

As the number of parallel Workers `N` increases, **human attention** becomes the limiting factor. The flat architecture from Phases 0–6, with one Coordinator and a single tier of Workers, leaves three problems.

1. **Completion claims lack independent evidence**
   `RecordWorkerFinished` ([state-machine.ts](../../apps/server/src/orchestrator/state-machine.ts#L6132-L6203)) moves work to `review` on the Worker’s `finish(done)` claim alone. Arena’s `Ran` confirms execution without reporting success. Both `adoptWorktreeBranch()` ([worktree.ts](../../apps/server/src/git/worktree.ts#L2345-L2430)) and PR creation ([pr.ts](../../apps/server/src/git/pr.ts#L705-L828)) can pick up uncommitted changes at adoption time. Without a guarantee that the adopted tree equals the verified tree, people must reconstruct quality from conversations and diffs.
2. **Interruptions force frequent context switches**
   Parallel Workers produce `Permission`, `needs_input`, `FailoverSuggestion` and `SharedContextProposal` items at different times and levels of detail. Interruptions grow in proportion to `N`.
3. **People must remember and schedule dependencies**
   Instructions such as “Start the web work once the API is confirmed” or “Share the earlier design decision with the other Workers” exist only in the Coordinator’s conversation history or in human memory.

The sole measure of success is whether human involvement approaches **`O(1)`** regardless of the number of parallel agents. **Approve the plan and permission envelope once, decide structured exceptions that require human judgment, and adopt independently verified results in one tap.**

```mermaid
flowchart LR
  H1["Human ① Enter intent and approve the static plan and permission envelope once"] --> PO["Pure Orchestrator<br/>(static Execution Plan + Verified Barrier)"]
  PO --> W["Heterogeneous Workers<br/>(Contract/Test -> parallel implementation)"]
  W -- "CompleteTurn(endCheckpointRef)" --> EG["Evidence Gate<br/>(one git merge-tree operation + independent verification in an OS sandbox)"]
  EG -- "Nonzero exit within budget<br/>(latest checkpoint, new logDigest, unchanged verification surface)" --> W
  EG -- "Pass / repair limit reached / questions aggregated" --> DQ["Decision Queue<br/>(question, options, recommendation, evidence, scope of blocking)"]
  DQ --> H2["Human ② Focused judgment / evidence-bound one-tap adoption"]
```

### 1.2 New Architectural Invariants

Keep all six requirements in [AGENTS.md](../../AGENTS.md) intact. These cover the Pure Orchestrator and `at-most-once` turns, three persistence tiers, invisible Git checkpoints with `Semaphore(1)`, physically separate `0600` Unix sockets `mcp.sock` and `control.sock`, the `_` extension sanitizer and the zero-flicker SolidJS store. The following rules also apply.

#### Evidence Plane Invariants (`INV-EVD`)
* **`INV-EVD-001` — Claims and facts.** During a turn, record `finish(done)` only as the Worker’s claim. Issue `RUN_VERIFICATION` only once `CompleteTurn` for the same `turnId` establishes a non-null `endCheckpointRef`. Only a `VerificationRecorded` event from the daemon’s own isolated run can establish a pass.
* **`INV-EVD-002` — Exact tree identity.** For a local merge or PR, use only the exact `mergedTreeHash` produced by `git merge-tree --write-tree` from the latest `baseSha` and the Worker checkpoint’s `headTreeHash`. Require `requestedScope === "full_adoptable"` and every mandatory command to pass (`adoptable === true`). Reject a `contract_partial` pass alone. Recompute the live worktree immediately before adoption and reject even a single-character difference from `headTreeHash`.
* **`INV-EVD-003` — Immediate invalidation.** A change to **any** of `liveWorktreeTreeHash` (including uncommitted edits), `baseSha` (local `baseBranch` for merges, target remote `baseBranch` for PRs) or `specHash` immediately makes prior passing evidence `stale` and closes the gate. If another thread’s adoption changes only the local base, schedule background verification against the new `baseSha` only for waiting `trusted` candidates with `adoptable === true` and an unchanged verification surface. Keep `contract` nodes fixed once successors have started.
* **`INV-EVD-004` — Execution boundary.** Resolve `verifyCommands` from trusted daemon-managed repository settings, never the Worker worktree. Use OS isolation with network restrictions and limited write targets. Any `untrusted` origin, unavailable OS sandbox or change matching `verificationSurfaceGlobs` anywhere in the workspace prohibits automatic execution and repair. Require explicit human approval.
* **`INV-EVD-005` — Bounded repair without replay.** Require explicit project opt-in (default two attempts when enabled, maximum three). Only a nonzero machine verification exit for `latestCheckpointRef` with no active turn can trigger repair. Neither a late obsolete result nor an LLM `request_changes` qualifies. Stop immediately on a repeated `logDigest`, a verification surface change, `TurnInterrupted` (restart or user interruption), or exhaustion. Never resend on restart. `INV-PLN-003` governs bounded automatic returns for independent review `request_changes` within an `ExecutionPlan` explicitly approved by a human through `Decision(kind: "plan_approval")`.
* **`INV-EVD-006` — Distinct assurance levels.** In Phases 7 and 7.5 label workspaces without Git `unverifiable`. A synthetic hash must never confer the Git `verified` badge or adoption rights.

#### Decision & Plan Invariants (`INV-DEC` / `INV-PLN`)
* **`INV-DEC-001` — One decision model.** Represent every human decision across projects and unfiled chats (`@chats`, `projectId = null`) as a structured `Decision`. Include plans, permissions, questions, repair exhaustion, adoption, engine handoff and shared information proposals. On restart, mark pending decisions tied to expired `Permission` or interrupted `VerificationRun` records `expired` in the same recovery transaction.
* **`INV-DEC-002` — No implicit privilege expansion.** Semantically equivalent questions about the specification (`question`) may share an answer. A `permission` or `untrusted` approval covers only the target operation or the approved `PermissionEnvelope`. Similarity never expands it. The remote `supervisor` must stay within [remote.ts](../../packages/contracts/src/remote.ts#L84-L129). Forbid free text equivalent to `SendPrompt`, `SharedContext` changes and merge adoption.
* **`INV-PLN-001` — Shallow static plans.** An `ExecutionPlan` is a flat, acyclic graph restricted to Git repositories with a `VerificationSpec`. Forbid dynamic graph expansion and recursive subplans. In Phase 7.5 inherit at most one predecessor checkpoint. Limit authored nodes to `MAX_PLAN_NODES = 8` and depth to `MAX_PLAN_DEPTH = 3`. The Swarm extension in §5.1 counts server-generated single-parent `audit` nodes separately, with at most 14 nodes after expansion.
* **`INV-PLN-002` — Verified fan-in.** Start a successor only when every predecessor in `dependsOn` is `verified`. A self-reported `done` cannot open the barrier. A `contract` needs at least a `contract_partial` pass and `implement` needs a `full_adoptable` pass. Completing an `audit` requires `ReviewVerdictRecorded(verdict === "approve")` for the target tree. In an ordinary audit, `request_changes` sets only the audit to `blocked` (§2.2, §5.4).
* **`INV-PLN-003` — Bounded automatic returns after independent review in an approved plan.** Only `implement` shards with `review` in an `ExecutionPlan` explicitly approved by a human through `Decision(kind: "plan_approval")` qualify. An independent `audit` from a different model family can automatically return `request_changes` to the responsible `implement` Worker. Each shard has its own `reviewRepairRemaining` (default two, maximum three), independent of `repairAttemptsSinceUser` for machine verification. Only an explicit human action may reset it. See §5.4 for stop conditions and approval reuse after a base advance.

Chat HTML is excluded from verification evidence. `MediaKind` and Media CAS retain their existing scope. HTML storage limits and execution gates are independent.

#### Media Artifact invariants (`INV-MED`)
* **`INV-MED-001` — Server enforcement.** Under [02-backend-and-data-spec.md §7](./02-backend-and-data-spec.md), `media.issueTicket` must never issue a plaintext HTTP ticket when `deliveryTransport === "e2ee"`.
* **`INV-MED-002` — Run provenance.** Compare against the pre-command manifest. Harvest only `MediaArtifact` files created or changed during verification. Exclude unchanged images and videos committed by the Worker. Neither warnings nor quota overruns may affect the verdict or `adoptable`.
* **`INV-MED-003` — No prefetch.** Derive `trustLevel` from the server’s Thread or VerificationRun. For `trustLevel === "untrusted"`, require an explicit user action before issuing tickets, transferring chunks, decoding or converting media.

#### Form Elicitation Invariants (`INV-ELC`)
* **`INV-ELC-001` — Direct interaction only.** Accept ACP `elicitation/create` (`mode: "form"`) only for `chat`, `/btw` or `/fork` Workers with `planId == null`, and `coordinator` turns with `turn.triggerKind === "user"`. Immediately reject background Coordinator turns (`triggerKind !== "user"`) with JSON-RPC `-32000`. Never advertise this capability to autonomous `spawned`, `arena` or `ExecutionPlan` Workers.
* **`INV-ELC-002` — No secret persistence or replay.** Never write plaintext `isSecret === true` answers to `event_log`, SQLite (`main.db` or `journal.db`), WebSocket frames or browser Web Storage. Use only `"[REDACTED]"` for storage and distribution. At restart, if a resolved answer still has `deliveryStatus === "pending"` because the ACP `stdin` write was unconfirmed, set `deliveryStatus = "unconfirmed"`. Never automatically resend it.
* **`INV-ELC-003` — Sticky distrust.** If the current turn or **any earlier turn** received `untrusted` input, the server must immediately reject `elicitation/create` with JSON-RPC `-32000` whenever either `hasSecretField` or `hasFreeformField` is true. Later trusted input cannot silently lift this protection against credential or free-text phishing.
* **`INV-ELC-004` — Close outstanding requests.** In the same command decision, `CompleteTurn` (before finalizing the invisible Git checkpoint), `FailTurn`, `CancelTurn` and live `InterruptTurn` mark every pending elicitation for that turn `cancelled`. Crash recovery step 5 marks all pending elicitations and their `Decision(reason: "elicitation")` records `expired`.
* **`INV-ELC-005` — Supervisor limits.** A remote `supervisor` may only decline or cancel (`decline` / `cancel`), or choose predefined values (`enum`, `oneOf`, `anyOf`, `boolean`) for `trusted` forms that are neither `dialog` nor `secret`. Reject `ResolveElicitation` with free strings or numbers using `REMOTE_SCOPE_FORBIDDEN`. Route `Decision(kind: "question", reason: "elicitation")` through `ResolveElicitation`. Only `optionId === "decline"` may delegate through `ResolveDecision`. Reject every other option there with `ELICITATION_FORM_REQUIRED`.

### 1.3 Explicit exclusions

To keep people from having to supervise and debug the orchestrator itself, reject these designs.

1. **Fully dynamic fleet scheduling.** Silent engine changes based on estimated quota or latency make abrupt changes in output or design hard to explain. Limit selection to deterministic fallback and show remaining capacity.
2. **General DAG editing or unrestricted generation.** Avoid both user-maintained workflows and complex AI-generated graphs that are difficult to debug.
3. **Independent File Scope Lease locks.** Use declarative node `scopeHints` and a single `git merge-tree` verification instead of adding lock acquisition, deadlock supervision and violation recovery.
4. **Other exclusions.** Do not turn execution into a cloud SaaS, make a fifth engine the primary strategy, merge without consent or let an LLM alone determine success.

---

## 2. Evidence Plane Detailed Specification (Phase 7, Pillar 1)

### 2.1 Repository Verification Definition (`VerificationSpec`) and `specHash`

Store each repository’s specification by `project_repositories.id` in the daemon’s `main.db`.

* **`VerificationCommandSpec`**
  * `id` is stable, for example `"typecheck"` or `"test"`.
  * `label` is the UI name, such as `"pnpm typecheck"`.
  * `executable` names a binary or absolute path. Avoid shell interpolation by using `execFile` or `spawn(executable, args, { shell: false })` without concatenating command strings.
  * `args` contains the arguments as `readonly string[]`.
  * `stages` is `readonly ("contract" | "implement")[]`, defaulting to `["implement"]`. Mark type checks and lint `["contract", "implement"]` so tests for unimplemented behavior cannot deadlock the contract stage. Still run every command for `full_adoptable` evidence during `implement`.
  * `networkMode` accepts `"none" | "loopback" | "full"` and defaults to `"loopback"`. Only the first two qualify for automation. Any specification containing `"full"` requires human approval on every run.
  * `timeoutMs` defaults to `120_000` per command and cannot exceed `600_000`.
  * `envAllowlist` names nonsecret host variables. Inherit only `PATH`, `LANG` and `LC_ALL` by default. Always replace `HOME` and `TMPDIR` with empty temporary directories dedicated to this sandbox.
* **Default verification surface across languages and monorepo levels (`DEFAULT_VERIFICATION_SURFACE_GLOBS`)**
  `**/package.json`, `pnpm-lock.yaml`, `**/package-lock.json`, `**/yarn.lock`, `pnpm-workspace.yaml`, `**/.npmrc`, `**/.pnpmfile.cjs`, `**/tsconfig*.json`, `**/biome.json*`, `**/.oxlintrc.json`, `**/vitest.config.*`, `**/vitest.workspace.*`, `**/vite.config.*`, `**/jest.config.*`, `**/test-setup.*`, `**/setupTests.*`, `**/pyproject.toml`, `**/pytest.ini`, `**/setup.cfg`, `**/tox.ini`, `**/conftest.py`, `**/Cargo.toml`, `**/Cargo.lock`, `**/.cargo/**`, `**/build.rs`, `**/go.mod`, `**/go.sum`, `**/pom.xml`, `**/build.gradle*`, `**/settings.gradle*`, `**/gradle.properties`, `**/Makefile`, `**/Justfile`, `.github/**`, `**/scripts/**`, `**/tools/**`
  Allow and recommend explicit custom `surfaceGlobs` in `UpdateRepositoryVerificationSpec` for other build or test systems.
* **Default test patterns across languages (`DEFAULT_TEST_FILE_GLOBS`)**
  `**/*.test.*`, `**/*.spec.*`, `**/*_test.*`, `**/test_*.py`, `**/*Test.java`, `**/*Tests.java`, `**/*Test.kt`, `**/test/**`, `**/tests/**`, `**/__tests__/**`
* **Optional media collection (`artifactGlobs?: readonly string[]`)**
  When absent, use `test-results/**/*.{png,jpg,jpeg,webp,gif,avif,mp4,webm,mov}`, `playwright-report/data/**/*.{png,jpg,jpeg,webp,mp4,webm}` and `artifacts/**/*.{png,jpg,jpeg,webp,mp4,webm}`. Include `artifactGlobs` in the normalized `specHash` input **only when explicitly supplied** so existing hashes remain unchanged.
* **`specHash`** is the hexadecimal SHA-256 of normalized, key-sorted JSON containing `commands`, `verificationSurfaceGlobs`, `testFileGlobs` and, only if explicit, `artifactGlobs`.

### 2.2 Independent verification with one `git merge-tree` at turn completion

The MCP `finish` call arrives during `streaming` ([uds-mcp-server.ts](../../apps/server/src/mcp/uds-mcp-server.ts#L1817)), before the turn has an end checkpoint. Always wait until **`CompleteTurn` commits** to trigger verification.

```mermaid
sequenceDiagram
  participant W as Worker (ACP)
  participant SM as SessionManager
  participant O as Pure Orchestrator
  participant R as VerificationRunner (Runtime)
  participant G as Repo Semaphore(1) & Git
  participant S as OS Sandbox + process-shim

  W->>O: MCP finish({ status: "done", summary }) [Turn streaming]
  O->>O: WorkerFinished (claim, pendingVerificationTurnId = turnId)
  W-->>SM: ACP prompt response (end_turn)
  SM->>G: Capture temporary-index endCheckpointRef
  SM->>O: CompleteTurn(turnId, endCheckpointRef)
  O->>O: TurnCompleted + VerificationQueued(requestedScope) + Outbox RUN_VERIFICATION
  O->>R: Dispatch RUN_VERIFICATION(runId, requestedScope, checkpointRef)
  R->>G: Resolve baseSha (refs/heads/baseBranch or base_remote_ref fallback) & headTreeHash -> VerificationStarted
  R->>G: git merge-tree --write-tree baseSha checkpointRef
  alt Merge Conflict (exit == 1)
    G-->>R: conflictingFiles
    R->>O: RecordVerificationResult(status="unmergeable", conflictingFiles)
  else Git / Infrastructure Error (exit > 1)
    G-->>R: stderr detail
    R->>O: RecordVerificationResult(status="error", errorKind="git_merge_tree_error")
  else Clean Merge (exit == 0)
    G-->>R: mergedTreeHash + Pin refs/anyprojects/verified/<threadId>/<runId>
    G-->>R: TestDeltaSummary + 3-way lockedTestDiff + surfaceDiff
    alt untrusted OR verificationSurfaceTouched OR !osSandboxAvailable OR networkMode == "full"
      R->>O: RequestVerificationApproval -> Decision(kind="permission")
    else Trusted & Clean Surface & OS Sandbox Enforced
      R->>S: Materialize mergedTreeHash & isolated workspace deps into <verifyRoot>/<scope>/<runId>
      R->>S: Execute target commands via process-shim + sandbox-exec (networkMode policy, isolated HOME)
      S-->>R: exitCode, output blobs, normalized logDigest
      R->>O: RecordVerificationResult(status="passed" | "failed" | "error", adoptable, ...)
    end
  end
```

* **Missing checkpoint.** If `CompleteTurn` finds `endCheckpointRef === null` (for example after a transient Git failure), `decide()` must skip `RUN_VERIFICATION` and immediately request human review with `Decision(kind: "repair_exhausted", reason: "checkpoint_unavailable")`.
* **Separate execution scope (`requestedScope`) from adoption eligibility (`adoptable`).**
  * Set `requestedScope` at `VerificationQueued` before Git I/O. Use `"contract_partial"` for `PlanNodeStage === "contract"` and `"full_adoptable"` otherwise.
  * Set `adoptable` to `true` (`1` in SQLite) only if `requestedScope === "full_adoptable"`, `status === "passed"` and `upstreamLockedTestsTouched === false`. A passing `contract_partial` leaves `adoptable = false`. It can release the next `implement` node but **never opens the Adopt / PR Gate**.
* **Terminal `VerificationRun` and turn transitions.** Resolve each outcome explicitly so plan nodes and decisions cannot deadlock.
  * `passed` advances the node to `verified` and starts successors whose dependencies are ready. If `run.baseRef` is local (`refs/heads/<baseBranch>`) and `run.baseSha !== currentLocalBaseSha` at completion, reschedule `RUN_VERIFICATION` on the new `baseSha` subject to §2.4 trust rules.
    * **When to offer adoption.** For a standalone Worker or final `implement` node without a downstream `audit`, issue `Decision(kind: "adopt")` on a pass with `adoptable === true`. For a manually authored `audit`, wait for `ReviewVerdictRecorded` on the latest `mergedTreeHash` (`combinedTreeHash` for fan-in). On `verdict === "request_changes"`, set only the audit to `blocked`. Keep the plan `running`. After `approve`, the same review Worker can still request changes while the corresponding `adopt` is pending, moving `audit` from `verified` to `blocked` and the plan from `completed` to `running`. Highlight the findings and issue `adopt` with `recommendedOptionId: null` and `Steer implement worker`. Reaudit under §5.4 only when the upstream `headTreeHash` (at least one member for fan-in) differs from the rejected head and reverification passes. If only `baseSha` advances, keep the audit `blocked` even if `mergedTreeHash` changes and retain only `steer` on any pending `adopt`. Suppress individual `adopt` decisions during automatic returns under `INV-PLN-003`.
    * **Reaudit after a base advance.** If `implement` has an ordinary downstream `audit` and automatic reverification of `implement` against the advanced local `baseSha` returns `passed` for a new `mergedTreeHash` T2, handle active and approved audits as follows. If `running`, interrupt the audit of T1 via `session/cancel` with `cancelReason: "superseded_by_reverification"` and `supersededTurnId`. If already `verified`, mark the pending T1 `Decision(kind: "adopt")` as `superseded` via `DecisionInvalidated` and return the audit to `running` in the same transaction. In either case automatically audit the new `verified_commit_sha` T2. Issue a new `adopt` decision on its `ReviewVerdictRecorded`. Identify delayed `TurnInterrupted` events from the old audit by `supersededTurnId` and `cancelReason`. Never set the replacement audit or parent plan to `blocked` for these events. The Swarm extension may carry forward independent approval only under the conditions in §5.4.
  * `failed` branches strictly by `failureKind`.
    * `failureKind === "command_exit"` requires `failedCommandId !== null && exitCode !== null && exitCode !== 0 && !upstreamLockedTestsTouched`. Start automatic repair only if all §3 requirements hold. A stop condition instead sets the node and parent plan to `blocked` and issues `Decision(kind: "repair_exhausted")`.
    * For `failureKind IN ("timeout", "signal", "locked_tests_touched")`, never start repair. A timeout, signal termination or alteration of upstream locked tests immediately sets both node and plan to `blocked` and issues `Decision(kind: "repair_exhausted", reason: failureKind)`.
  * `rejected` follows a human `Deny` on an `awaiting_approval` verification `Decision`. End with `VerificationRecorded(status: "rejected")`, set node and plan to `blocked` and keep adoption closed. Offer reverification or task/plan disposal through `Decision(kind: "repair_exhausted", reason: "verification_rejected")`.
  * `unmergeable` means `git merge-tree` returned `exit === 1`. Never repair automatically. Set node and plan to `blocked` and issue `Decision(kind: "repair_exhausted", reason: "merge_conflict")` listing conflicts. If the user asks the Worker to synchronize the base and resolve conflicts, protect uncommitted checkpoint work from `git merge` overwrite errors under `Semaphore(1)` before starting the resolution turn.
    1. Compute the live tree using `stageCleanWorktreeTree` ([worktree.ts](../../apps/server/src/git/worktree.ts#L1520)), excluding setup outputs. Capture a fresh checkpoint first if the tree differs from `latestCheckpointRef`.
    2. Advance Worker branch `HEAD` to the `latestCheckpointRef` commit SHA and synchronize the real `.git/worktrees/<wt>/index` to its tree. This promotes uncommitted work to a clean branch commit.
    3. Run `git merge --no-commit --no-ff <newBaseSha>`. Accept a clean merge (`exit === 0`) or conflict markers (`exit === 1`). Stop with `error` for any other result. Record `anyprojects-merge-parent = <newBaseSha>`.
    4. Before finalizing the resolution checkpoint or a manual `RunVerification` checkpoint (`manual-<runId>`), scan every formerly conflicting and still-unmerged path for `^<<<<<<< `, `^=======$` and `^>>>>>>> `. **Even one marker forbids both a two-parent commit and cleanup of `MERGE_HEAD`.** Return immediately to `Decision(kind: "repair_exhausted", reason: "merge_conflict_unresolved")`. Only after all paths are clear, capture an invisible checkpoint with `-p <HEAD> -p <newBaseSha>`. Remove `MERGE_HEAD` and `anyprojects-merge-parent` under `.git/worktrees/<wt>`. Advance Worker `HEAD` and `thread_worktrees.base_commit` to the new commit and synchronize the real `.git/worktrees/<wt>/index` with `git read-tree <newTwoParentTree>`. Keep setup outputs excluded and remove every unmerged stage 1/2/3 entry. The new `baseSha` is now an ancestor for later Git operations and `git merge-tree`.
  * `error` covers infrastructure failures such as Git execution or sandbox setup errors. Never start code repair. Set node and plan to `blocked` and offer diagnosis or reverification via `Decision(kind: "repair_exhausted", reason: "infrastructure_error")`.
  * `interrupted` during verification (restart step 4) blocks the node and plan. Apply the same rule when a `running` node’s Worker ends in `TurnInterrupted` with `cancelReason !== "superseded_by_reverification"` or `TurnFailed` without failover. In one transaction mark both `blocked` and offer resume or disposal through `Decision(kind: "repair_exhausted", reason: "turn_interrupted" | "turn_failed")`.

#### OS isolation, workspace dependencies and environment controls
1. **Require OS isolation and protect the local WebSocket at all times.**
   Executing Worker tests or implementations permits arbitrary code execution. Granting tokenless loopback connections `local` access to `127.0.0.1:<port>/ws` ([remote-auth.ts](../../apps/server/src/ws/remote-auth.ts#L152-L197)) would expose full daemon privileges under `networkMode: "loopback" | "full"`. Always apply the following defenses.
   * **Authenticate local connections and classify proxies first.** Even without verification configured, issue an `apl_` token in `<dataDir>/local-ws.token` (mode `0600`) at daemon startup. Direct local access to `127.0.0.1:<port>/ws` requires `X-AnyProjects-Local-Token` or `?localToken=apl_...` for browsers and Electron WebViews. Local reverse proxies such as `tailscale serve` also appear on loopback. Apply `classifyConnection` ([remote-auth.ts](../../apps/server/src/ws/remote-auth.ts#L152-L204)) in this order.
     1. **Remote indicators take priority.** Any non-loopback socket, proxy header (`X-Forwarded-*`, `Forwarded`, `Tailscale-User-*`), non-loopback `Host`, `?client=mobile` or forced-remote header makes the connection `remote` **even with a valid `localToken`**. Require `apd_` device authentication. Proxies can never elevate to `local`.
     2. **Direct loopback only.** If none of those indicators applies and an `apd_` device token is explicit (`?token=apd_...` or `Authorization: Bearer apd_...`), use device authentication. Otherwise compare `localToken` with `<dataDir>/local-ws.token` in constant time. Return `LOCAL_AUTH_CONTEXT` only on equality. Reject missing or mismatched tokens with `4401`.
   * **Separate directories and enforce `networkMode`.** To avoid exposure through `sandbox-exec` rule precedence, place `<sandboxDir>` outside `<dataDir>` in a dedicated `0700` root (`<verifyRoot>/<processScopeHash>/<runId>`). Enforce `(deny file-read* file-write* (subpath "<dataDir>"))` without exception.
     * `"none"` permits automation and blocks all networking including loopback with `(deny network*)`.
     * `"loopback"` (default) permits automation and base tracking. Block external traffic. Allow only ephemeral loopback bind/connect for tests. Explicitly deny outbound connections to every daemon listener (WS, E2EE and Arena Preview), with `local-ws.token` as a second defense.
     * `"full"` requires human approval every time. Continue to deny daemon ports, sensitive real `$HOME` paths and `<dataDir>`, and restrict writes to `<sandboxDir>`. Classify abnormal termination caused by a `sandbox-exec` violation as `status = 'error'` with `errorKind = 'sandbox_policy_violation'`, never `command_exit`. Do not start repair.
   * Set `HOME=<sandboxDir>/.home` (empty) and `TMPDIR=<sandboxDir>/.tmp`. If the default host Playwright cache (e.g. `~/Library/Caches/ms-playwright`) or `PLAYWRIGHT_BROWSERS_PATH` exists, expose the browser path via `PLAYWRIGHT_BROWSERS_PATH` with read-only SBPL access so isolated tests can find installed browsers.
   * Without an OS sandbox (`sandbox_mode = 'human_approved_unsandboxed'`), show a `riskLevel: "critical"` warning on the approval `Decision`. Neither filesystem isolation nor read protection for `local-ws.token` applies. Only `full` / `local` may approve. Forbid `supervisor` and lock-screen quick approval.
2. **Pin the merged tree against Git GC.**
   Immediately after a clean `git merge-tree --write-tree`, under `Semaphore(1)` create `verifiedCommitSha = git commit-tree <mergedTreeHash> -p <baseSha> -p <checkpointCommit>`. Pin it with `update-ref` at `refs/anyprojects/verified/<threadId>/<runId>` so `git gc` cannot remove `mergedTreeHash` before audit or adoption. Clean up when the thread or project expires from Trash or is permanently deleted.
3. **Prevent stale `workspace:*` dependencies.**
   When materializing `mergedTreeHash` in `<sandboxDir>`, never symlink the entire original `node_modules`. Relative `pnpm` links for `workspace:*` could resolve to old packages and bypass testing the merged changes.
   * Relink offline from the local store or cache, for example with `pnpm install --offline --frozen-lockfile --ignore-scripts` to prevent lifecycle script execution. Alternatively share only external binary caches. Before verification, check that every workspace package’s `realpath` resolves inside `<sandboxDir>`.
4. **Remove secrets, reap processes and harvest media.**
   Strip `ANYPROJECTS_*`, `ANTHROPIC_*`, `OPENAI_*`, `GEMINI_*`, `GOOGLE_*`, `XAI_*`, `GH_TOKEN`, `GITHUB_TOKEN`, `SLACK_*`, `AWS_*`, `SSH_AUTH_SOCK` and similar credentials. Use `process-shim` (`setsid` and lifeline pipe) to reap descendants on timeout or forced shutdown. After all processes exit, harvest once for `passed`, `failed` or `timeout`, skipping `aborted`. Use the [single-`fd` validating harvester](./02-backend-and-data-spec.md) to copy only matching media new or changed since the pre-command manifest to CAS. Record them in the same transaction as `VerificationRecorded` before deleting `<sandboxDir>`. Recovery step 3 also removes residual sandboxes and unreferenced staging files.
5. **Normalize `logDigest`.**
   Compute `logDigest` as the SHA-256 of the exit code, failed command ID and last 16 KB of output after masking ISO timestamps, durations, PIDs and `<sandboxDir>` paths.

### 2.3 Three-way detection of locked test changes and flaky results

Derive `TestDeltaSummary` deterministically from `git diff <baseSha> <mergedTreeHash>` and include it in `VerificationRecorded`.

* `verificationSurfaceTouched` is a `boolean`. Retain the affected paths in `touchedSurfacePaths`.
* `upstreamLockedTestsTouched` is a `boolean`. For `implement` with `lockUpstreamTests: true`, merge the frozen predecessor `contract` checkpoint with the **same current `baseSha`** via `git merge-tree --write-tree` to obtain `expectedContractMergedTree`. This prevents unrelated base edits from looking like tampering. Set the flag to `true` if even one path in `locked_test_paths_json` has a different `(blobOid, mode)` in the implementation `mergedTreeHash`. If the base and contract themselves conflict on a locked file, report `unmergeable`.
* `testFilesAdded`, `testFilesModified` and `testFilesDeleted` are numeric counts (`number`).
* `skipMarkersAdded` and `skipMarkersRemoved` track additions and removals of `.skip(`, `test.todo(`, `it.todo(`, `describe.skip(`, `@pytest.mark.skip`, `@pytest.mark.xfail`, `@unittest.skip`, `@Ignore`, `@Disabled`, `#[ignore]` and `t.Skip(`.
* **Flakiness.** Append every rerun of the same `(mergedTreeHash, baseSha, specHash)` to `verification_runs` without overwriting history. Show recent outcomes on the Evidence Card, e.g. `Pass (1/2 runs — flaky warning)`.

### 2.4 Tree-bound adoption, PRs and automatic reverification

For a repository with a valid `VerificationSpec` (`commands.length > 0`), local adoption and PR creation require **all five conditions** below. Without a specification, display `unconfigured` and preserve prior behavior.

1. The **latest `VerificationRun` matching the target `baseSha`** must have `status === "passed"` and `adoptable === true` (`requestedScope === "full_adoptable"`). Compare `baseSha`, `headTreeHash`, `mergedTreeHash` and `specHash` for identity, irrespective of the `baseRef` name. Equal local and remote base SHAs let one automatic run after `CompleteTurn` qualify both a local merge and initial `Create PR`. With only remote-tracking refs and no local `refs/heads/<baseBranch>`, resolve the automatic run’s base from `thread_worktrees.base_remote_ref`.
2. Immediately before adoption, under `Semaphore(1)` recompute `liveWorktreeTreeHash` with `stageCleanWorktreeTree` ([worktree.ts](../../apps/server/src/git/worktree.ts#L1520)) using the same `worktree_setup_script` exclusions as checkpoint capture. Require exact equality with `run.headTreeHash`. Reject even one changed character with `STALE_HEAD_TREE`. For manual `RunVerification` after edits, if no turn is active and the live tree differs from `thread.latestCheckpointRef`, capture `refs/anyprojects/checkpoints/<threadId>/manual-<runId>` under `Semaphore(1)`. Emit `ManualCheckpointCaptured` to update `thread.latestCheckpointRef` before verification. No extra agent turn is necessary.
3. **Match the base for the requested target.**
   * **Local merge.** Require a local `refs/heads/<baseBranch>` with `currentLocalBaseSha` exactly equal to `run.baseSha`. In remote-tracking-only configurations, disable local merging and offer only PR creation.
   * **PR creation or update.** Require the push remote’s `<baseBranch>` tip `currentRemoteBaseSha` to equal `run.baseSha`. On `STALE_REMOTE_BASE`, run `git fetch <remote> <baseBranch>` under `Semaphore(1)` and use the updated `refs/remotes/<remote>/<baseBranch>` for `baseRef` and `baseSha` in `RunVerification(baseTarget: "remote")`. This refreshes PR evidence without a manual `git pull`.
4. The specification must still match (`run.specHash === currentRepoSpecHash`).
5. Require `run.upstreamLockedTestsTouched === false`.

#### Local adoption with a write-ahead receipt and atomic `updateInstead` compare-and-swap
Never run `git update-ref` alone on a checked-out branch. It leaves reverse diffs in the worktree and index. Adapt the [adoption procedure](../../apps/server/src/git/worktree.ts#L2395-L2430) and [synchronization procedure](../../apps/server/src/git/worktree.ts#L2929-L2968) to pin `verifiedMergedTreeHash`.

```text
1. [Idempotent recovery] If an adoptionReceipt exists for adoptionId, check it with tryReadMatchingAdoptionReceipt. Return immediately if Git already reflects the adoption.
2. [Recheck] Under Semaphore(1) require liveWorktreeTreeHash === run.headTreeHash and actualBase === run.baseSha.
3. [Clean checkouts] Scan git worktree list --porcelain. Reject uncommitted changes in any checkout of baseBranch, including the main worktree.
4. [Verified Tree-Fixed Commit Generation] newCommit = git commit-tree <run.mergedTreeHash> -p <run.baseSha> -p <checkpointCommit> -m <msg>
   assert(git rev-parse <newCommit>^{tree} === run.mergedTreeHash)
5. [Write-Ahead Receipt Record] persistAdoptionReceipt(adoptionReceiptPath, { status: "pending", previousBaseCommit: run.baseSha, adoptedCommit: newCommit, ... })
6. [CAS + Atomic Worktree Update] git push --quiet --receive-pack="git -c receive.denyCurrentBranch=updateInstead receive-pack" \
     --force-with-lease=refs/heads/<baseBranch>:<run.baseSha> <checkedOutBaseWorktree ?? repoPath> <newCommit>:refs/heads/<baseBranch>
7. [Confirmed Receipt Update] persistAdoptionReceipt(..., { status: "committed" })
```

#### PR creation and updates in `apps/server/src/git/pr.ts`
With `VerificationSpec` configured, prohibit automatic inclusion of uncommitted edits via `git add -A && git commit` in [pr.ts](../../apps/server/src/git/pr.ts#L712-L762). **Never move the local `<workerBranch>` ref.** Advancing it to the `mergedTreeHash` commit while the checkout still contains the old `headTreeHash` would leave a reverse diff that could erase other contributors’ base changes on a later turn.
1. Under `Semaphore(1)` check all five conditions, including `liveWorktreeTreeHash === run.headTreeHash` and `run.baseSha === currentRemoteBaseSha`.
2. Consult `refs/anyprojects/pr-heads/<threadId>`. Create `verifiedPrCommit` with `git commit-tree <run.mergedTreeHash>` and parents `[-p <run.baseSha>, -p <checkpointCommit>]`. On updates also include the previously pushed `prevPrHeadSha` as a parent to allow fast-forward pushes. Update `refs/anyprojects/pr-heads/<threadId>` and push the commit directly with `git push <remote> <verifiedPrCommit>:refs/heads/<workerBranch>`.
3. Call `gh pr create` only on first creation when neither a registered open PR for `(threadId, repoId)` nor a remote open PR for that head/base exists. For an existing PR, push the branch update and retrieve the existing PR status without creating another PR.

#### Automatic reverification of `adoptable` candidates, including concurrent base changes
When several Workers have `adoptable === true` and one adoption advances the local `<baseBranch>`, `decide()` deduplicates and serializes `RUN_VERIFICATION` for the new `baseSha` within the same `repoId` at two points.
1. **On base update**, select waiting, unadopted threads with no active turn or running verification whose latest `VerificationRun` had `status === "passed" && adoptable === true`. Exclude `contract_partial` nodes from automatic verification and repair. Once `implement` starts, freeze the `contract` node’s `checkpointRef`, `verified_run_id` and `locked_test_paths_json`.
2. **On late completion**, if `RecordVerificationResult(status === "passed" && adoptable === true)` arrives for a local `run.baseRef` and another adoption during the run caused `run.baseSha !== currentLocalBaseSha`, verify again.
* Both paths require `trustLevel === "trusted"`, `verificationSurfaceTouched === false` and an active OS sandbox. Otherwise show `stale` without automatic execution.

### 2.5 Independent structured advice from another model family via `submit_review`

Expose the built-in MCP tool `submit_review` to read-only Workers launched with `role = "review"`.

* Input is `{ targetThreadId, targetTreeHash, verdict: "approve" | "request_changes" | "comment", summary, findingsJson? }`.
* Persist `ReviewVerdictRecorded`. Derive `independence: "independent" | "degraded"` from the reviewer’s model family and the target thread’s `usedFamilies`.
* In Phase 7, show `submit_review` separately from machine verification on the Evidence Card. A review cannot trigger automatic repair for machine verification failures under §3.

---

## 3. Bounded self-repair (Phase 7, pillar 2)

### 3.1 Configuration and pure transitions

* Configure each project in `projects`.
  * `auto_repair_enabled` is a `boolean` defaulting to `false`. Require explicit opt-in directly below `Verification Commands` in the UI.
  * `max_repair_attempts` accepts `1 | 2 | 3`, defaults to `2` and cannot exceed `3`.
* **Record superseded results without side effects.**
  A user may start a turn while verification runs. When `RecordVerificationResult` arrives, append only to `verification_runs` if **any** condition below holds. Issue **neither** a repair turn **nor** a `Decision`.
  1. `run.checkpointRef !== thread.latestCheckpointRef`.
  2. The thread has an active turn (`requested | dispatched | streaming`).
  3. The thread already has a newer `VerificationRun` by `startedAt` / `seq`.
* **Bypass the Coordinator.** For the latest checkpoint, require `RecordVerificationResult(status === "failed" && failureKind === "command_exit")` with `errorKind === null && failedCommandId !== null && exitCode !== null && exitCode !== 0 && !upstreamLockedTestsTouched`. Only if **none** of §3.2’s stops applies may `decide()` schedule `START_TURN` with `triggerKind: "verification_repair"` directly on the same Worker without waking `coordinator_inbox`. A `timeout`, `signal`, `locked_tests_touched` or infrastructure `status === "error"` goes directly to `blocked` and a `Decision`.

### 3.2 Six immediate stops and human-only reset

For a current `status === "failed"` result, if `failureKind !== "command_exit"` **or any one** of the following holds, do not issue a repair turn. Stop with a human-facing `Decision(kind: "repair_exhausted")`.

1. `!project.autoRepairEnabled || thread.repairAttemptsSinceUser >= project.maxRepairAttempts`
2. `result.verificationSurfaceTouched === true`, `result.upstreamLockedTestsTouched === true` or `trustLevel === "untrusted"` on the thread or latest turn.
3. `result.logDigest` matches the preceding failed `VerificationRun` on this thread.
4. The previous turn ended in `TurnInterrupted`. Never automatically resume after a daemon restart, crash or manual stop.
5. The assigned engine’s circuit is `open`, or either the verified turn or latest turn has an availability error (`QuotaExceededError`, `AuthExpiredError`, `ProcessCrashedError` or `TimeoutError`).
6. **Semantic conflict after a base advance.** The same `headTreeHash` previously `passed` on the old `baseSha` but automatic reverification on the new base `failed`. The Worker still has the old `baseCommit` and cannot reproduce the failure. Issue `Decision(kind: "repair_exhausted", reason: "base_advanced_failure")`. Only if a human explicitly selects synchronization and repair, merge under `Semaphore(1)` following §2.2’s `unmergeable` procedure, including `newBaseSha` as the second parent and updating `thread_worktrees.base_commit` before starting repair.

* **Only humans may reset the budget. Coordinator `steer_worker` cannot bypass it.**
  Reset `repairAttemptsSinceUser` to `0` only on a direct `SendPrompt` from an authenticated Web or Mobile user or an explicit human choice to resume via `ResolveDecision(kind: "repair_exhausted")`. A Coordinator MCP `steer_worker` turn has `triggerKind: "coordinator_steer"` and never resets `repairAttemptsSinceUser`. Reject `steer_worker` altogether while a `Decision(kind: "repair_exhausted")` remains unresolved.

---

## 4. Reducing interruptions with the Decision Queue (Phases 7–7.5)

Surface confirmation sends a user message to the same conversation. It grants no tool permission and resolves no Decision. Existing permission checks apply.

Desktop shows one priority item per host under **Other hosts**. Approvals come first, then questions, failures and Worker completions, newest first within each category. Restart interruptions count as failures. Needs input and blocked states appear only in the list. Version 1 excludes Decision, failover and Compare completion events from unsubscribed projects.
For projects that are not loaded, notifications for `untrusted` approval requests use the standard approval heading.

### 4.1 One `Decision` model and remote authorization boundary (Phase 7)

Combine requests from the Inbox, Permission Tray, failover banner, Arena selection and Context Proposal into a single `Decision` projection. Store `Permission` requests from unfiled chats (`CHAT_SCOPE = "@chats"`, `project_id IS NULL`) in the same table by `threadId`.

| `DecisionKind` | Source | Typical options | Who may use `ResolveDecision` |
| :--- | :--- | :--- | :--- |
| `plan_approval` | Coordinator `submit_plan` / `propose_plan_patch` | `Approve plan & envelope` / `Reject` | `supervisor` may approve the standard envelope. Any `extraAllowedCommands` require `full` / `local`. |
| `permission` | ACP request, `untrusted` spawn or verification approval | `Approve once` / `Deny` | Allow `supervisor` except for `human_approved_unsandboxed` verification, which requires `full` / `local`. Never aggregate or extend permissions. Disable lock-screen quick approval for `untrusted`, `verificationSurfaceTouched`, `networkMode === "full"` or `!osSandboxAvailable`. |
| `question` | Worker `finish(needs_input)`, Coordinator `escalate_decision` or ACP `elicitation/create` (`reason: "elicitation"`) | Structured A/B choice with optional note, or the thread’s `ElicitationPromptDock` and `Skip question` (`decline`) for `reason === "elicitation"` | `supervisor` may select only a predefined `optionId`. Free-text `responseNote`, automatic `SharedContext` additions and `hasSecretField` / `untrusted` / `dialog` elicitation require `full` / `local`. For `reason === "elicitation"` use `ResolveElicitation` for form answers. `ResolveDecision` may delegate only `optionId: "decline"`. |
| `adopt` | Pass with `adoptable === true` (wait for `ReviewVerdictRecorded` for an ordinary downstream `audit` or the integration pass in §5.4 for Swarm), or Arena ready for comparison | `Merge into <base>` / `Create PR` / `Steer` / `Discard` | Only `full` / `local`, consistent with `CreatePullRequest` and `AdoptArenaWinner` in [remote.ts](../../packages/contracts/src/remote.ts#L99-L109). |
| `repair_exhausted` | Repair or automatic returns under `INV-PLN-003` stop | `Steer worker` / `Escalate` / `Dismiss` | Only `full` / `local`. |
| `failover` | `QuotaExceededError` trips the circuit | `Continue with <Fallback>` / `Dismiss` | Only `full` / `local`, as for `AcceptFailover`. |
| `context_proposal` | Worker `propose_context_update` | `Accept` / `Reject` | Only `full` / `local`, as for `ReviewContextProposal`. |

> **Server-side authorization via `authorizeDecisionResolution`.** In `@anyprojects/contracts`, `REMOTE_COMMAND_ACCESS.ResolveDecision` permits `"supervisor"` to reach the command handler. This grants no blanket approval rights. **Never trust client assertions about authorization context.** At execution time the server uses the authenticated scope and deterministically derives the remaining checks from its stored `Decision` and linked `VerificationRun` / `ExecutionPlan`. Evaluate `(authContext.scope, decision.kind, serverDerivedSandboxMode, hasCustomNote, hasExtraCommands)`. For a `supervisor` token reject every operation restricted to `full` / `local` above, including `serverDerivedSandboxMode === "human_approved_unsandboxed"`, with `REMOTE_SCOPE_FORBIDDEN` (`REMOTE_SCOPE_FORBIDDEN_ERROR_CODE` in [remote.ts](../../packages/contracts/src/remote.ts#L24)). This prevents elevated approval of direct host execution, free-text injection equivalent to `SendPrompt` and unauthorized `SharedContext` changes.

Every `Decision` requires six fields.
1. **`question`** asks one clear question, ideally within 80 characters.
2. **`options`** is a `readonly DecisionOption[]` describing each outcome and risk level.
3. **`recommendedOptionId`** is `string | null` and always `null` for `untrusted` requests.
4. **`evidence`** holds immutable references to the relevant `VerificationRun`, `ReviewVerdict` and change size.
5. **`blockingScope`** has type `{ blockedThreadIds: readonly string[]; blockedNodeIds: readonly string[]; continuingCount: number; impactSummary: string }`.
6. **`defaultOnIdle`** is `"hold_blocked_continue_others"`. Unaffected Workers continue while the decision is pending.

### 4.2 Deterministic batching and question consolidation (Phase 7.5)

1. **Short aggregation window at stage boundaries.**
   Trusted questions, launch failures and completions that unblock or finish an ExecutionPlan wake the Coordinator within 500 ms of first arrival when idle. Only ordinary trusted completions wait for running implementation siblings, up to 10 seconds from the oldest receipt. Flush when the last sibling stops. A single Worker uses 500 ms. Later arrivals never extend either window. Preserve launch trust and report only the failure code, exit code and Worker ID. Never delay urgent permissions.
2. **Combine duplicate questions and propagate answers atomically.**
   The Coordinator may use MCP `escalate_decision` to combine questions into one `Decision(kind: "question", blockedThreadIds: [...])`. On `ResolveDecision`, resume every affected Worker with the chosen answer in its preamble. Append to `SharedContext.decisions` only with both `full` / `local` authorization and `recordToDecisionsDoc: true`.

---

## 5. Static Execution Plans and multi-engine Swarm guardrails

Use `WorkRequest` as the human-facing request ledger and `ExecutionPlan` as the execution unit. Do not introduce a separate `Swarm` aggregate. PR-1 implements change requests and repeat reviews for ordinary audits. The Swarm extensions below are approved specifications. PR-2 introduces automatic audits and bounded returns, PR-3 adds scope checks and automatic integration, and PR-4 adds `hold` and progress reporting.

### 5.1 Structural limits for shallow, deadlock-free plans

The Coordinator may issue only shallow static `ExecutionPlan` structures that people can read at a glance and TLC can exhaustively check. On `submit_plan` and `propose_plan_patch`, `decide()` immediately rejects any violation.

* **Verifiable repositories and contract commands.** Every node must have `repoId !== null` and target a connected Git repository with an active `VerificationSpec` (`commands.length > 0`). Reject non-Git or unconfigured targets with `PLAN_REQUIRES_VERIFIABLE_REPO`. For **every template, including `custom`**, even one `stage === "contract"` node requires at least one command in that repository’s `VerificationSpec` whose `stages` includes `"contract"`. If absent, reject registration or patching with `CONTRACT_STAGE_REQUIRES_VERIFICATION_COMMAND`.
* **Size and depth.** Require `1 <= nodes.length <= 8` (`MAX_PLAN_NODES = 8`) for nodes authored by the Coordinator. The longest dependency path must still respect `MAX_PLAN_DEPTH = 3` after expansion.
* **Swarm review authoring.** Allow up to six parallel `implement` shards. For each `implement` specifying `review?: { maxRounds?: number }`, the server deterministically generates one `audit` with that node as its sole parent. `maxRounds` defaults to two and cannot exceed three. Count manual audits against the authored limit. Allow up to six generated audits and 14 nodes overall. For example, one initial `contract` and six reviewed `implement` shards produce seven authored nodes and 13 after expansion.
* **Swarm scope checks.** Reject overlapping `scopeHints` between parallel `implement` shards at registration or patch time. At the end of each shard’s verification, compare the actual changed paths with its declaration. Stop on any out-of-scope change without automatic return or integration.
* **Flat DAG with one repository and at most one inherited checkpoint in Phase 7.5.**
  * Workers cannot recursively create subplans.
  * Until Phase 8 cross-repository coordination (`AC-802`) and tree composition (`AC-801`), all nodes in a plan or connected `dependsOn` component must share a `repoId`. Each node may specify at most one predecessor in `dependsOn`. Reject cross-repository edges with `CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1`.
* **`PlanNodeStage` completion barriers**
  1. Optional initial `contract` Workers define shared types, interfaces and tests and produce a commit or checkpoint. Require `VerificationRun(status === "passed", requestedScope IN ("contract_partial", "full_adoptable"))`.
  2. Core `implement` Workers may fan out in parallel from the verified `contract` checkpoint or, absent a predecessor, the repository’s `baseBranch`. Require `VerificationRun(status === "passed", adoptable === true)`.
  3. Optional terminal `audit` assigns a read-only `review` Worker outside all upstream `implement` author families (`authorFamilies`). Review the `mergedTreeHash` for a single parent or the passing `IntegrationTrain`’s `combinedTreeHash` for manual Phase 8 fan-in. Only `approve` on that tree sets the audit to `verified`.

### 5.2 Built-in templates and separation of duties

1. **`parallel_implement`** runs multiple `implement` nodes concurrently. Require passing evidence with `adoptable === true` for each.
2. **`contract_separated`** assigns three distinct duties.
   * Step 1 (`contract`). Engine A (e.g. Claude Fable) writes only interfaces and test cases. Require a clean single `merge-tree` and passing commands whose `stages` include `"contract"` (e.g. types and lint). Reject `contract_separated` registration without such commands. Store the immutable set of added or modified paths matching `testFileGlobs` in `base..contractCheckpoint` as `locked_test_paths_json`. **If the set is empty, keep the barrier closed and ask a human via `Decision`.** Once successors start, freeze the contract’s `checkpointRef` and `locked_test_paths_json` and exclude it from reverification and repair.
   * Step 2 (`implement`). Engine B (e.g. OpenAI Codex) branches from the frozen checkpoint. With `lockUpstreamTests: true`, any modification, deletion or rename in `locked_test_paths_json` sets `upstreamLockedTestsTouched = true` and immediately yields `failed`. Require all `verifyCommands` including new tests to pass with `adoptable === true`.
   * Step 3 (`audit`). Engine C (e.g. Gemini Carbon) independently audits the Step 2 `mergedTreeHash` and records `submit_review`.

### 5.3 Approving a `PermissionEnvelope` once

Each macOS `request_privileged_command` requires a human decision. A `PermissionEnvelope`, `extraAllowedCommands`, automatic modes, Compare and bulk approval or denial cannot resolve it. Existing bulk denial of ACP `Permission.privileged` stays unchanged. An authorized root command may affect files outside the workspace. Rechecking inputs cannot guarantee they stay unchanged until execution.

* **Envelope fields**
  * `allowedRepoIds` identifies the target repositories.
  * When `allowWorktreeMutations` is `true`, each Worker may edit files only within its assigned Worktree.
  * `allowedVerificationSpecHashes` lists each repository’s current `specHash` eligible for automatic execution.
  * `extraAllowedCommands` adds structured Worktree command rules of type `readonly { executable: string; argsPrefix: readonly string[] }[]`. Only `local` / `full` approval can set them.
* **Match complete tokens to prevent shell injection and truncation bypasses.**
  * Always match `extraAllowedCommands` against the original untruncated `rawInput` from ACP `request_permission`. Never use the 500-character display `inputSummary` ([session-manager.ts](../../apps/server/src/runtime/session-manager.ts#L435-L446)).
  * Allow automatic execution only when the input parses strictly as one command, contains none of `;`, `&`, `|`, `` ` ``, `$(`, `>`, `<`, `\n` or `\r`, matches `executable` exactly and has an argument array whose leading tokens match `argsPrefix` exactly. Unparseable input or any shell composition or expansion metacharacter falls outside the envelope and requires its own `Decision(kind: "permission")`.
* **Authorization boundaries**
  * After one human approval of `Decision(kind: "plan_approval")`, automatically allow covered operations for the plan’s `trusted` nodes. Only out-of-envelope operations require separate `Decision(kind: "permission")` requests.
  * For an `untrusted` trigger, never apply automatic `PermissionEnvelope` approval. Require individual approval.

### 5.4 Scheduling against verified barriers and displaying four summary fields

* **The Pure Orchestrator selects each starting commit.**
  As soon as §5.1’s predecessor barrier holds, `decide()` directly issues Worktree creation and the `START_TURN` Outbox effect without spending a Coordinator LLM turn. Select `fromCommit` by stage.
  * `contract` has no predecessor and uses the current `baseBranch` SHA.
  * `implement` uses the passing `checkpointRef` commit SHA from its `contract` parent, or the current `baseBranch` SHA without a parent.
  * `audit` uses the synthetic commit SHA for the `mergedTreeHash` from a single parent’s `VerificationRun` with `adoptable === true`, or for the passing `IntegrationTrain`’s `combinedTreeHash` in fan-in. Materialize the candidate tree in a detached read-only Worktree.
  * **Recovery when failure or verification denial also sets the plan to `blocked`.** When a human chooses reverification or resumed repair through the corresponding `Decision`, return the node to `verifying` or `running` and the plan to `running`. Because `execution_plans.status` has no `verifying` state, the plan stays `running` while children run or verify. Disposal ends in `cancelled`.
* **Four persistent UI fields.** Show Goal (one line), Progress (stage and `Verified X / Y`), Blockers (reason or autonomous operation) and Next Decision (highest priority only). Reveal the graph only when `Inspect plan` expands.

#### Change requests and resumption in an ordinary audit

1. On `ReviewVerdictRecorded(verdict === "request_changes")`, set the affected `audit` to `blocked` and keep it there after the review Worker finishes. Reject late verdicts from a Worker that requested changes or has been replaced. Leave parallel shards and the plan `running`. Reopen a `completed` plan only during the pending period in §2.2.
2. A human directs the upstream `implement` Worker through `Steer implement worker` (`steer` in `ResolveDecision`) or `SendPrompt`, returning the node to `running`. Choosing `steer` resolves the decision immediately. A direct `SendPrompt` leaves only the steer option on a pending decision. On `VerificationRecorded(adoptable: true)` for a corrected checkpoint with a changed `headTreeHash`, mark any pending `adopt` on the old tree `superseded`. For fan-in, wait for all parents to pass verification and rerun the `IntegrationTrain` with the corrected member.
3. Once single-parent reverification or fan-in integration passes, automatically restart `audit` from the new synthetic commit and set it to `running`. At the `maxConcurrentWorkers` limit, wait in `ready` until a slot opens. An `approve` on the new target sets `audit` to `verified`. The plan reaches `completed` once all active nodes are verified and no verification remains in flight.

Distinguish failures and interruptions from audits waiting for fixes. If the current review Worker has not requested changes on the target tree, a human can resume that Worker with `SendPrompt` or `ResolveDecision`. The `audit` returns to `running` and accepts `approve` for that tree. Once the last failure clears, the plan returns to `running` even if another `audit` is waiting for a fix.

#### Swarm automatic returns and stop conditions (`INV-PLN-003`)

On each independent `request_changes`, record the rejected `headTreeHash` in this loop’s `rejectedHeadTreeHashes[]`. Decrement `reviewRepairRemaining` by one only when reserving another return. The assigned Worker fixes the issue, machine verification runs again, and independent review follows. If any of the following conditions holds, immediately set the affected work to `blocked` and issue exactly one `Decision(kind: "repair_exhausted")`.

1. The corrected `headTreeHash` matches any entry in `rejectedHeadTreeHashes[]`, including an identical resubmission or an `A -> B -> A` cycle.
2. The thread or turn becomes `untrusted`, a change matches `verificationSurfaceGlobs` (`INV-EVD-004`), or the Worker alters a test locked by an upstream node.
3. No independent reviewer from a different model family is available (`NO_INDEPENDENT_REVIEWER` or `independence !== "independent"`).
4. Another return is needed and `reviewRepairRemaining === 0`.
5. A daemon restart or human interruption causes `TurnInterrupted`, or a `TurnFailed` is unrecoverable. Never automatically resend an interrupted turn. A plan hold does not trigger this stop condition.

Carry forward an existing independent `approve` only when the local `baseSha` alone advances, the shard’s `headTreeHash` stays unchanged, and both `git merge-tree` and all verification commands pass against the new `baseSha`. This avoids repeated LLM audits across up to six shards while requiring fresh evidence for the new merged tree at adoption.

#### Swarm integration, notifications and human control

* Record intermediate completions and returns only in the plan and evidence event history. Keep them out of `coordinator_inbox` and suppress OS/Push notifications and intermediate per-shard `adopt` decisions. Issue the terminal notification and corresponding `Decision` in the same `decide()` only when integration completes or execution stops.
* Once every shard has both an independent `approve` and a `full_adoptable` pass, pin the checkpoints and automatically run `merge-tree` and machine verification at each `IntegrationTrain` step. Do not add an integration-level LLM audit. Issue one final human `adopt` decision only after all steps pass.
* Local clients and remote clients with `full` access over E2EE or a direct connection can set a plan hold with `SetExecutionPlanHold`. Let active turns, verification runs and integration trains finish and record their results. Defer new nodes, repair turns and both manual fan-in and automatic integration queues. Completion and cancellation clear the hold.
* During a hold, save the failed run ID for an eligible machine repair even if another shard is blocked. If a person starts a fix or a newer verification runs, clear only the old reservation. Recheck the target and §3 conditions when the plan is running, the hold is clear and capacity is available. Dispatch once and charge the attempt at dispatch. If the checks fail, stop with `repair_exhausted`.
* When no stop condition applies, reserve one return even during a hold. Keep the parent `ready`, the generated audit `pending` and the plan `running`. Permission, decision and reply waits and failures take precedence. Otherwise the request stays `running` while work drains, then becomes `waiting_on_user` (`held`) if no other decision needs attention. A running plan prevents request closure. Setting `hold: false` reevaluates waiting nodes and automatic integration after all audits pass in the same `decide()`.

---

## 6. Data, events, MCP and WebSocket contracts

### 6.1 SQLite extensions and migration of existing `main.db` databases

#### Rebuilding `turns`
SQLite cannot change the existing `turns.trigger_kind` enumeration `CHECK` ([schema.ts](../../apps/server/src/db/schema.ts#L156)) via `ALTER TABLE`. At startup follow the [chat-migration.ts](../../apps/server/src/db/chat-migration.ts) pattern.
1. Set `PRAGMA foreign_keys = OFF` before starting the transaction.
2. Create `turns_v7` with `trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge', 'verification_repair', 'coordinator_steer')`. Copy every row, run `DROP TABLE turns` and `ALTER TABLE turns_v7 RENAME TO turns`, then rebuild the indexes.
3. Commit only if `PRAGMA foreign_key_check` returns zero rows, then restore `PRAGMA foreign_keys = ON`.

#### DDL for New Columns and Tables

```sql
-- Idempotent migration for additional columns on existing tables
ALTER TABLE projects ADD COLUMN auto_repair_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE projects ADD COLUMN max_repair_attempts INTEGER NOT NULL DEFAULT 2
  CHECK (max_repair_attempts BETWEEN 1 AND 3);
ALTER TABLE threads ADD COLUMN repair_attempts_since_user INTEGER NOT NULL DEFAULT 0;
ALTER TABLE threads ADD COLUMN pending_verification_turn_id TEXT;
ALTER TABLE threads ADD COLUMN plan_id TEXT;
ALTER TABLE threads ADD COLUMN plan_node_id TEXT;

-- 9. Phase 7: Repository Verification Specs & Immutable Evidence Ledger
CREATE TABLE repository_verification_specs (
  repo_id TEXT PRIMARY KEY REFERENCES project_repositories(id),
  project_id TEXT NOT NULL REFERENCES projects(id),
  commands_json TEXT NOT NULL DEFAULT '[]',
  surface_globs_json TEXT NOT NULL,
  test_globs_json TEXT NOT NULL,
  spec_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE verification_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT REFERENCES turns(id),
  checkpoint_ref TEXT NOT NULL,
  base_ref TEXT, -- 'refs/heads/<branch>' or 'refs/remotes/<remote>/<branch>'
  base_sha TEXT, -- NULL while status = 'queued' (resolved by VerificationStarted before Git merge-tree)
  head_tree_hash TEXT, -- NULL while status = 'queued'
  merged_tree_hash TEXT, -- NULL until clean merge-tree succeeds
  verified_commit_sha TEXT, -- Pinned at refs/anyprojects/verified/<threadId>/<runId> to prevent git gc
  spec_hash TEXT NOT NULL,
  requested_scope TEXT NOT NULL CHECK (requested_scope IN ('contract_partial', 'full_adoptable')),
  adoptable INTEGER NOT NULL DEFAULT 0 CHECK (adoptable IN (0, 1)),
  executed_command_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'awaiting_approval', 'running', 'passed', 'failed', 'rejected', 'unmergeable', 'error', 'interrupted'
  )),
  failure_kind TEXT CHECK (failure_kind IN ('command_exit', 'timeout', 'signal', 'locked_tests_touched')),
  exit_code INTEGER,
  failed_command_id TEXT,
  error_kind TEXT,
  log_blob_sha256 TEXT REFERENCES blobs(sha256),
  log_digest TEXT,
  surface_touched INTEGER NOT NULL DEFAULT 0,
  upstream_locked_tests_touched INTEGER NOT NULL DEFAULT 0,
  touched_surface_paths_json TEXT NOT NULL DEFAULT '[]',
  test_delta_json TEXT NOT NULL DEFAULT '{}',
  conflicting_files_json TEXT NOT NULL DEFAULT '[]',
  sandbox_mode TEXT CHECK (sandbox_mode IN ('os_sandbox', 'human_approved_unsandboxed')),
  env_fingerprint TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  CHECK (
    status NOT IN ('passed', 'failed', 'unmergeable')
    OR (base_sha IS NOT NULL AND head_tree_hash IS NOT NULL)
  ),
  CHECK (
    adoptable = 0
    OR (status = 'passed' AND requested_scope = 'full_adoptable' AND merged_tree_hash IS NOT NULL AND upstream_locked_tests_touched = 0)
  )
);
CREATE INDEX idx_verification_runs_thread ON verification_runs(thread_id, started_at DESC);
CREATE INDEX idx_verification_runs_tree ON verification_runs(repo_id, merged_tree_hash, spec_hash, adoptable);

CREATE TABLE review_verdicts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  reviewer_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_tree_hash TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approve', 'request_changes', 'comment')),
  independence TEXT NOT NULL CHECK (independence IN ('independent', 'degraded')),
  reviewer_family TEXT NOT NULL,
  summary TEXT NOT NULL,
  findings_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_review_verdicts_target ON review_verdicts(target_thread_id, target_tree_hash);

-- 10. Phases 7 and 7.5: unified decisions (NULL project_id for @chats) and static plans
CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id), -- NULL when scope is @chats (unfiled chat)
  thread_id TEXT REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'plan_approval', 'permission', 'question', 'adopt',
    'repair_exhausted', 'failover', 'context_proposal'
  )),
  status TEXT NOT NULL CHECK (status IN ('pending', 'resolved', 'superseded', 'expired')),
  trust_level TEXT NOT NULL DEFAULT 'trusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  source_ref_id TEXT NOT NULL, -- permissionId / verificationRunId / threadId / arenaId / planId / proposalId
  question TEXT NOT NULL,
  options_json TEXT NOT NULL,
  recommended_option_id TEXT,
  evidence_json TEXT,
  blocking_scope_json TEXT NOT NULL,
  default_on_idle TEXT NOT NULL DEFAULT 'hold_blocked_continue_others',
  chosen_option_id TEXT,
  response_note TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  CHECK (project_id IS NOT NULL OR (kind = 'permission' AND thread_id IS NOT NULL))
);
CREATE INDEX idx_decisions_project_pending ON decisions(project_id, status, created_at);
CREATE INDEX idx_decisions_thread_pending ON decisions(thread_id, status, created_at);

CREATE TABLE execution_plans (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  coordinator_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  template TEXT NOT NULL CHECK (template IN ('custom', 'parallel_implement', 'contract_separated')),
  status TEXT NOT NULL CHECK (status IN (
    'awaiting_approval', 'running', 'blocked', 'completed', 'cancelled'
  )),
  permission_envelope_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE execution_plan_nodes (
  plan_id TEXT NOT NULL REFERENCES execution_plans(id),
  node_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage IN ('contract', 'implement', 'audit')),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  scope_hints_json TEXT NOT NULL DEFAULT '[]',
  lock_upstream_tests INTEGER NOT NULL DEFAULT 0,
  locked_test_paths_json TEXT NOT NULL DEFAULT '[]',
  requested_slot TEXT,
  assigned_thread_id TEXT REFERENCES threads(id),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'ready', 'running', 'verifying', 'verified', 'blocked', 'failed', 'cancelled'
  )),
  verified_run_id TEXT REFERENCES verification_runs(id),
  PRIMARY KEY (plan_id, node_id)
);

-- Record outcomes only in Phase 7. Use them for recommendations in Phase 8.
CREATE TABLE routing_outcomes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  slot TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  family TEXT NOT NULL,
  first_pass_verified INTEGER,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  final_verified INTEGER,
  adopted INTEGER NOT NULL DEFAULT 0,
  arena_group_id TEXT,
  recorded_at INTEGER NOT NULL,
  -- Added in v24 (see "Routing outcomes by model" in chapter 02)
  actual_model TEXT,
  actual_effort TEXT,
  review_reject_count INTEGER NOT NULL DEFAULT 0
);
```

### 6.2 `@anyprojects/contracts` events, Outbox effects and seven-step startup recovery

* Add `"verification" | "decision" | "plan"` to `AggregateKind`.
* Add `RUN_VERIFICATION` to `OutboxEffectType` with `idempotencyClass: "at-most-once"`.
* Integrate with [recovery.ts](../../apps/server/src/orchestrator/recovery.ts).
  * **Step 3 — cleanup.** Delete leftover temporary sandboxes under `<verifyRoot>/<processScopeHash>/*` outside `<dataDir>`.
  * **Step 4 — interruptions.** Alongside `TurnInterrupted` for `turns`, emit `VerificationInterrupted` for every `verification_runs.status IN ('queued', 'awaiting_approval', 'running')`, setting it to `interrupted`. Mark `at-most-once` `RUN_VERIFICATION` effects `abandoned`. In the same transaction set affected `execution_plan_nodes` with `status IN ('running', 'verifying')` and their `execution_plans` with `status = 'running'` to `blocked`. Issue a `Decision` offering resume or reverification.
  * **Step 5 — expire approvals.** In the **same transaction** as `PermissionExpired` on `permissions`, emit `DecisionInvalidated(reason: "daemon_restart")` for every `decisions` row with `kind = 'permission'` and `status = 'pending'`. Include ACP requests and approval requests for interrupted `verification_runs`. Set `status = 'expired'` so no unresolvable approval remains in `Next Decision`.
* **Domain events** all use `eventVersion: 1`.
  * `RepositoryVerificationSpecUpdated` / `RepositoryBaseAdvanced`. The runtime observes refs after adoption, periodically or on demand and submits `ObserveRepositoryBase` internally. Pure `decide()` can then detect changes to `currentLocalBaseSha` and schedule reverification without Git I/O.
  * `ManualCheckpointCaptured`
  * `VerificationQueued` / `VerificationStarted` / `VerificationApprovalRequested` / `VerificationRecorded` / `VerificationInterrupted`
  * `ReviewVerdictRecorded`
  * `RepairTurnScheduled` / `RepairLoopHalted`
  * `DecisionUpserted` / `DecisionResolved` / `DecisionInvalidated`
  * `ExecutionPlanSubmitted` / `ExecutionPlanApproved` / `ExecutionPlanNodeUpdated` / `ExecutionPlanPatched`
  * `RoutingOutcomeRecorded`
* **Client commands**
  * `UpdateRepositoryVerificationSpec` requires `REMOTE_COMMAND_ACCESS = "full"`.
  * `RunVerification` requires `REMOTE_COMMAND_ACCESS = "full"`.
  * `ResolveDecision` permits `REMOTE_COMMAND_ACCESS = "supervisor"` at entry but **always** requires §4.1’s `authorizeDecisionResolution` payload check.

### 6.3 Built-in MCP tools with flat JSON schemas

Use the shallow JSON object convention shared by all four engines ([03-acp-mcp-protocol-spec.md §2.1](./03-acp-mcp-protocol-spec.md)). Every tool must respond without blocking within two seconds.

| Role | Tool | Main arguments | Behavior |
| :--- | :--- | :--- | :--- |
| Coordinator | `submit_plan` | `{ title, goal, template?, nodesJson, allowedRepoIds? }` | Enforce all §5.1 constraints including verifiable Git targets, `MAX_PLAN_NODES=8`, a single predecessor and acyclicity before registration. Issue `Decision(kind: "plan_approval")`. |
| Coordinator | `propose_plan_patch` | `{ planId, expectedRevision, reason, addNodesJson?, cancelNodeIds? }` | Submit a proposed change to a running plan as `Decision(kind: "plan_approval")`. |
| Coordinator | `escalate_decision` | `{ question, optionsJson, recommendedOptionId?, blockedThreadIds }` | Combine duplicate questions or policy choices across Workers into one structured `Decision(kind: "question")`. |
| Worker (`role="review"`) | `submit_review` | `{ targetThreadId, targetTreeHash, verdict, summary, findingsJson? }` | Record a structured verdict bound to both `targetThreadId` and `targetTreeHash`. |

### 6.4 WebSocket `ProjectionOp` and Web and Mobile cards

* **New `ProjectionOp` variants**
  * `{ op: "verificationSpec.upserted", spec }`
  * `{ op: "verificationRun.upserted", run }`
  * `{ op: "reviewVerdict.recorded", verdict }`
  * `{ op: "decision.upserted", decision }`
  * `{ op: "plan.upserted", plan, nodes }`
* **One Evidence and Decision Card for Web and Mobile**
  * Show status and scope (`Verified (Full)`, `Contract Verified (Partial — Not Adoptable)`, `Stale`, `Failed`, `Unmergeable` or `Unverifiable`), bound hashes (`baseSha` and `mergedTreeHash`), test warnings (`Surface Modified`, `Locked Test Touched`, `Tests Deleted`, `Skip Added`), independent review verdict, blocked scope and recommended action together.
  * Add `riskLevel` to mobile push payloads and `decision_requested` and `verification_ready` to filters. Omit lock-screen quick approval for any `Decision` involving `untrusted`, `verificationSurfaceTouched === true`, `networkMode === "full"` or `!osSandboxAvailable` (`riskLevel` of `"high"` or `"critical"`). Also block it in [push-client.ts](../../apps/mobile/src/push-client.ts#L69-L78).

---

## 7. Extending the four verification layers (`verification/`)

1. **Layer 1 (`depgraph`)**
   * Forbid imports of `VerificationRunner` (processes, OS sandbox and Git I/O) from `apps/server/src/orchestrator/`. Check that `@anyprojects/contracts` has no external runtime dependencies.
2. **Layer 2 (`verification/tla/`)** adds two models, each with at most 500 states and `NoDeadlock` enabled.
   * **`verification-adopt-gate/VerificationAdoptGate.tla`**
     * Model a `finish` claim during `streaming` followed by verification only at `CompleteTurn(endCheckpointRef)`. Distinguish `requestedScope` (`contract_partial` vs `full_adoptable`) from `adoptable`. Include user turns during verification, late results, direct uncommitted edits after verification (`liveWorktreeTree /= headTree`), base advances, bounded repair, crashes and recovery steps 4–5.
     * Check these properties.
       * `NoVerificationBeforeTurnComplete` forbids `RUN_VERIFICATION` while `turnStatus = "streaming"`.
       * `NoAdoptWithoutFullFreshMatchingEvidence` forbids merge or PR adoption unless `status = "passed" /\ adoptable = TRUE /\ headTree = liveWorktreeTree /\ base = currentBase /\ spec = currentSpec`. Later turns and reverification after PR creation preserve earlier base changes.
       * `SupersededVerificationNeverTriggersRepair` prevents a late failure for an obsolete checkpoint from starting repair against an active turn or newer checkpoint.
       * `NoGhostPermissionDecisionAfterRecovery` leaves zero `pending` decisions referencing an `expired` Permission.
   * **`execution-plan-barrier/ExecutionPlanBarrier.tla`**
     * Check `DownstreamNeverStartsBeforeUpstreamStageVerified` and `NonBlockedBranchesContinueDuringDecision`. Cover crashes while `running`, turn failures, verification denial, repeated audits after base advances during or after `audit` and invalidation of old `adopt` decisions under `RunningOrVerifyingCrashAndRejectionTransitionToBlocked`. Check `BlockedNodeRecoversOrCancelsViaDecision` for recovery from `blocked` (node `verifying` / `running`, plan `running`) or termination as `cancelled`. Check `AuditRejectWaitsForReverification` and `AuditRestartRequiresVerifiedFix` for an ordinary change request, waiting through a base-only recheck and invalidating the old decision when the verified fix starts a new audit. `CrashOrRejectTransitionValid` distinguishes a revised approval before adoption from a failure that blocks the plan. Check `NoDeadlock` with verifiable repositories so every node can terminate.
3. **Layer 3 (`verification/lean/`)** adds `EvidenceAndDecisionSafety.lean` without `sorry` or custom axioms.
   * `adopt_requires_full_scope_and_live_tree_match` derives `run.adoptable = true ∧ run.headTreeHash = some liveWorktreeTreeHash ∧ run.mergedTreeHash = some targetTree ∧ ¬isStale run current` from success of `canAdopt`.
   * `repair_fuel_strictly_decreasing_and_race_free` permits a step only for the latest checkpoint without an active turn. Each step strictly decreases fuel. Repeated `logDigest`, `surfaceTouched` or `untrusted` stops repair immediately.
   * `supervisor_cannot_escalate_via_decision` proves `authorizeDecisionResolution` never permits `scope = .supervisor` to approve `human_approved_unsandboxed` execution, inject free text, update `SharedContext`, resolve `adopt` or grant `extraAllowedCommands`.
   * `static_plan_acyclic_single_parent_and_bounded` proves plans accepted by `validateExecutionPlan` are acyclic with depth at most three, at most eight nodes and at most one predecessor each.
4. **Layer 4 (`verification/bombadil/`)**
   * In Chromium, require `Adopt` and `Create PR` to remain `disabled` for every `contract_partial`, `stale`, `failed`, `unmergeable` or `unverifiable` result. Require the four-field summary throughout plan execution.

---

## 8. Rollout, acceptance criteria and integration points

### 8.1 Acceptance criteria by phase

#### Phase 7 — Evidence Plane, bounded repair and the `Decision` model for one-tap adoption
* **`AC-701`**. `finish(done)` never starts verification. Only committed `CompleteTurn(endCheckpointRef)` does. Reject both merge and PR creation for a Worker claiming success with failing tests or a tree with only `contract_partial` evidence.
* **`AC-702`**. After a pass, even one uncommitted character change, an advance of `baseBranch` or a changed `VerificationSpec` immediately bars adoption. Use `updateInstead` to synchronize a checked-out `<baseBranch>`, worktree and index atomically without reverse diffs. Recover idempotently via `adoptionReceipt` after crashes. All eligible waiting or reverifying `trusted` candidates follow the new `baseSha` automatically. Push only the verified tree via `refs/anyprojects/pr-heads/<threadId>` without moving the local Worker ref. Preserve base changes across a base advance, PR creation, another turn and reverification.
* **`AC-703`**. Use independent workspace dependencies and `sandbox-exec` with isolated `HOME`, physical separation from `<dataDir>` and a `0600` daemon WS token. Default `networkMode: "loopback"` blocks external traffic and all daemon listeners. `networkMode: "none"` blocks even loopback. The sandbox cannot connect to daemon WS. Edits even to nested `apps/*/package.json` or `vite.config.*` stop automation with `verificationSurfaceTouched = true`. Neither Git or other infrastructure errors (`status = 'error'`) nor stale failures start repair. Coordinator `steer_worker` never resets the budget.
* **`AC-704`**. Store and resolve `@chats` permissions in `decisions` and mark them `expired` together with the corresponding `Permission` on restart. Reject `supervisor` attempts at `human_approved_unsandboxed` approval, free-text `question` answers or `adopt` with `REMOTE_SCOPE_FORBIDDEN`. Proxy headers imply `remote` even with a valid `localToken`. Never grant `local` in that case.
* **`AC-705`**. Rebuild `turns` from a Phase 6 `main.db` with zero foreign key violations. Require warning-free `pnpm check` including `VerificationAdoptGate.tla`, `EvidenceAndDecisionSafety.lean` and Bombadil.

#### Phase 7.5 — fewer interruptions through a unified inbox and static Execution Plan v1
* **`AC-751`**. When two parallel Workers report `needs_input` for the same specification question, `escalate_decision` creates one `Decision` card. One human choice resumes both while other Workers continue to completion.
* **`AC-752`**. Reject unconfigured repositories and multiple predecessors at registration for a three-node `contract_separated` plan. After one approval, covered operations proceed without interruption through `contract_partial`, `full_adoptable` with `lockUpstreamTests`, and `audit`, consuming no Coordinator turn.
* **`AC-753`**. Goal, Progress, Blockers and Next Decision suffice to track the plan on Web and Mobile. Require warning-free `pnpm check` including `ExecutionPlanBarrier.tla`.

#### Phase 8 — verified fan-in and learning from outcomes
* **`AC-801`**. In an ephemeral Integration Train, combine multiple Worker checkpoints from one repository through successive `git merge-tree` operations. Each must already have passed `full_adoptable`. Enable a combined PR, bulk merge or multi-parent `audit` only after the combined tree also passes `full_adoptable`.
* **`AC-802`**. Allow different `repoId` values across `ExecutionPlan` nodes. Wait for the API repository’s `contract` to pass, run Web and API `implement` nodes in parallel and produce linked PRs.
* **`AC-803`**. Only for slots with enough samples, adjust `routing_outcomes` scores for confounders and recommend a preset subject to human approval.
  * Project Settings shows up to 50 recent outcomes per slot, grouped by profile and by the model generation that actually ran. Each verification run counts once, including reruns after a repair. `firstPassRate`, `passRate` and `cleanReviewRate` divide by the outcomes with a settled `finalVerified`, and are `null` when there are none. Later runs have a `null` `firstPassVerified`, so they never count as first-pass successes. `cleanReviewRate` is the share with no recorded `request_changes`; it does not show that a review took place.
  * `isCurrentGeneration` marks the generation used for recommendations, shown as "Current" or "Previous gen". Outcomes older than the latest 50 also count when deciding it.
* **`AC-804`**. Add Red→Green evidence showing the same reproducer fails on `baseSha` and passes on `mergedTreeHash`. Give non-Git workspaces a distinct verification label bound to a SHA-256 manifest.

#### Phase 9 — generated media, Playwright failure recordings and remote viewing
* **`AC-901` (9A)**. The single-`fd` harvester uses `openVerifiedArtifact` and magic bytes to reject symlink swaps, hard links (`nlink > 1`), directory escapes and disguised extensions. `INV-MED-002` manifest comparison excludes unchanged precommitted images. Record Playwright failure videos atomically with `VerificationRecorded` so they remain playable after deleting `<sandboxDir>`. Above 5 GiB, evict via `MediaArtifactsEvicted` while protecting leased or streaming files.
* **`AC-902` (9A)**. Return `FORBIDDEN` for `media.issueTicket` on `deliveryTransport === "e2ee"` and reject `local` tickets on proxied connections. Local clients (including Electron `file://`) and direct remote clients can seek via HTTP `Range` on `/media/:id` with `206 Partial Content`. Immediately disconnect active streams on device revocation, Archive/Trash moves or daemon shutdown. Display media in Timeline, EvidenceCard and DiffViewer (before/after pinned by Git blob OID). For `untrusted` media, make zero requests before an explicit click.
* **`AC-903` (9B)**. Transfer `32 KiB` chunks over `ap-e2ee-v1` with a `64 KiB` backpressure threshold without disrupting conversation streams. Resume from the received `byteOffset` after switching between LAN and Tunnel. Play only after `sha256` matches. Keep media in RAM and immediately call `revokeObjectURL` for every `Blob URL` on host switch, device revocation or backgrounding.
* **`AC-904` (9C)**. On iOS WebM playback requests, convert one input to H.264 MP4 with a single-flight cache. Isolate `ffmpeg` with dedicated `sandbox-exec` and `process-shim`, denying networking and reads from `<dataDir>` or `$HOME`. Without `ffmpeg` show `transcode_unavailable` gracefully.

### 8.2 Integration points

| Change area | Connected file | Main change content |
| :--- | :--- | :--- |
| **Contracts & Remote Scope** | [domain.ts](../../packages/contracts/src/domain.ts), [commands.ts](../../packages/contracts/src/commands.ts), [events.ts](../../packages/contracts/src/events.ts), [protocol.ts](../../packages/contracts/src/protocol.ts), [remote.ts](../../packages/contracts/src/remote.ts) | Define `VerificationSpec`, `VerificationRun` (`requestedScope` and `adoptable`), `Decision` and `ExecutionPlan`. Add `REMOTE_COMMAND_ACCESS` and `authorizeDecisionResolution`. |
| **Pure Orchestrator & Recovery** | [state-machine.ts](../../apps/server/src/orchestrator/state-machine.ts), [recovery.ts](../../apps/server/src/orchestrator/recovery.ts) | Save `pendingVerificationTurnId` on `RecordWorkerFinished`, issue `RUN_VERIFICATION` on `CompleteTurn`, guard against late runs, follow the base and handle cleanup and invalidation in recovery steps 3–5. |
| **SQLite Schema & Migration** | [schema.ts](../../apps/server/src/db/schema.ts), [chat-migration.ts](../../apps/server/src/db/chat-migration.ts), [main-db.ts](../../apps/server/src/db/main-db.ts), [event-sink.ts](../../apps/server/src/db/event-sink.ts) | Rebuild the `turns` CHECK, add seven tables including `decisions` with nullable `project_id` for `@chats`, and update projections atomically. |
| **Git, PR & Sandbox Verification** | [checkpoint.ts](../../apps/server/src/git/checkpoint.ts), [worktree.ts](../../apps/server/src/git/worktree.ts), [pr.ts](../../apps/server/src/git/pr.ts), `apps/server/src/verification/runner.ts` (new) | Distinguish `exit 0/1/>1` from one `git merge-tree`, recompute live trees, adopt atomically with a write-ahead receipt and `updateInstead` CAS, exclude uncommitted changes from PRs and isolate runs with `sandbox-exec` and `process-shim`. |
| **MCP Catalog & Server** | [mcp-catalog.ts](../../apps/mcp-bridge/src/mcp-catalog.ts), [uds-mcp-server.ts](../../apps/server/src/mcp/uds-mcp-server.ts) | Add role checks and tools `submit_plan`, `propose_plan_patch`, `escalate_decision` and `submit_review`. |
| **Prompt Composer** | [composer.ts](../../apps/server/src/prompt/composer.ts) | Compose `verification_repair` and `Decision` answer preambles as pure functions. |
| **Local WS Auth & Transport** | [remote-auth.ts](../../apps/server/src/ws/remote-auth.ts), [gateway.ts](../../apps/server/src/ws/gateway.ts), [preload.ts](../../apps/desktop/src/preload.ts), [ws-client.ts](../../apps/web/src/ws-client.ts) | Issue and distribute `<dataDir>/local-ws.token` (`apl_`, `0600`) and perform constant-time local WS authentication before device-token matching. |
| **Web & Mobile UI** | [store.ts](../../apps/web/src/store.ts), [InspectorInboxPanel.tsx](../../apps/web/src/components/InspectorInboxPanel.tsx), [ArenaDecision.tsx](../../apps/web/src/components/ArenaDecision.tsx), [DiffViewer.tsx](../../apps/web/src/components/DiffViewer.tsx), [push-dispatcher.ts](../../apps/server/src/remote/push-dispatcher.ts), [push-client.ts](../../apps/mobile/src/push-client.ts) | Combine the `Decision` queue, single-screen Evidence Card distinguishing Partial and Full, four-field plan summary and `riskLevel` restrictions on lock-screen approval. |
| **4-Layer Verification** | [verification/tla/](../../verification/tla/README.md), [verification/lean/](../../verification/lean/README.md), [verification/bombadil/web.spec.ts](../../verification/bombadil/web.spec.ts) | Check `VerificationAdoptGate.tla`, `ExecutionPlanBarrier.tla` and `EvidenceAndDecisionSafety.lean`, plus Bombadil adoption gates and four-field summaries. |

Adoption takes precedence over overlapping completion and verification notices. Conflicts and individual failures are quiet. At Coordinator turn completion, a delivered block still unresolved without an active Worker turn or pending Decision becomes a question requiring a reply.
