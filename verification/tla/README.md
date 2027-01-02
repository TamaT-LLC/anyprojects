English | [日本語](./README.ja.md)

# Layer 2: TLA+ & Statechart Model Checking (`verification/tla`)

TLC explores every reachable state in the bounded TLA+ models of AnyProjects orchestration, Outbox delivery, recovery, flicker-free WebSocket synchronization and the Phase 3 Coordinator Durable Inbox and Turn Scheduler. `tools/statechart/statechart` keeps the reviewable Mermaid charts (`out/chart.mmd`) and reports (`out/report.md`) exactly in sync.

---

## 1. Models Under Verification (12)

| Model | Specification | Reachable states / steps | State diagram | Coverage |
| :--------------------- | :--------------------------------------------------------------------------------------------- | :--------------------: | :------------------------------------------------------------------------: | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **TurnOutboxRecovery** | [`turn-outbox-recovery/TurnOutboxRecovery.tla`](./turn-outbox-recovery/TurnOutboxRecovery.tla) | 289 states / 690 steps  | [`out/chart.mmd`](./turn-outbox-recovery/out/chart.mmd) (16 states, 50 arrows) | Phase 1 turns (`requested -> dispatched -> streaming -> completed \| failed \| interrupted`), `at-most-once` Outbox delivery of `START_TURN`, asynchronous permissions, `CancelTurn`, crashes at any point including the pre-send window in `#15`, and seven-step recovery. |
| **PrivilegedCommandLifecycle** | [`privileged-command-lifecycle/PrivilegedCommandLifecycle.tla`](./privileged-command-lifecycle/PrivilegedCommandLifecycle.tla) | 171 states / 454 steps | [`out/chart.mmd`](./privileged-command-lifecycle/out/chart.mmd) (21 states, 80 arrows) | Individual approval, commit before spawn, single-use input and recovery without replay. |
| **ChatMembership** | [`chat-membership/ChatMembership.tla`](./chat-membership/ChatMembership.tla) | 282 states / 1082 steps | [`out/chart.mmd`](./chat-membership/out/chart.mmd) (7 states, 14 arrows) | First send, changes of membership, revocation of the old session and retention of conversation history. |
| **ProjectRepositories** | [`project-repositories/ProjectRepositories.tla`](./project-repositories/ProjectRepositories.tla) | 62 states / 222 steps | [`out/chart.mmd`](./project-repositories/out/chart.mmd) (9 states, 20 arrows) | Connect, disconnect, change the primary repository and preserve execution targets for Main chat and Workers. |
| **WsZeroFlickerSync**  | [`ws-zero-flicker-sync/WsZeroFlickerSync.tla`](./ws-zero-flicker-sync/WsZeroFlickerSync.tla)   | 312 states / 969 steps | [`out/chart.mmd`](./ws-zero-flicker-sync/out/chart.mmd) (10 states, 26 arrows) | I1–I5, resubscription on a `prevSeq` gap or `off > have`, idempotent UTF-16 appends (`computeStreamAppend`), flushing before completion and suppressing subsequent streams, `stream.reset` / `snapshot` after disconnect and `requestBody` / `body` on length mismatch. |
| **CoordinatorInboxScheduler** | [`coordinator-inbox-scheduler/CoordinatorInboxScheduler.tla`](./coordinator-inbox-scheduler/CoordinatorInboxScheduler.tla) | 110 states / 312 steps | [`out/chart.mmd`](./coordinator-inbox-scheduler/out/chart.mmd) (9 states, 23 arrows) | Phase 3 Durable Inbox (`none \| pending_wake \| pending_nowake \| delivered`) and scheduler (`idle \| running_user \| running_system`). A user interrupt during `running_system` sends `session/cancel`, requeues delivered items as `pending_wake` and immediately starts a combined user turn. During `running_user`, later messages queue. `MaxAutonomousTurns` triggers `autonomousPaused` with human reset. Nudge a Worker to call `finish` at most once before escalating to `needs_input`. |
| **VerificationAdoptGate** | [`verification-adopt-gate/VerificationAdoptGate.tla`](./verification-adopt-gate/VerificationAdoptGate.tla) | 421 states / 647 steps | [`out/chart.mmd`](./verification-adopt-gate/out/chart.mmd) (18 states, 36 arrows) | Phase 7 separates a `finish(done)` claim from `RUN_VERIFICATION` at `CompleteTurn`, and `contract_partial` from `full_adoptable` and `adoptable`. Live edits or base advances invalidate evidence and require reverification. PR operations preserve prior base advances. Repairs stop on `surface_touched`, `same_digest`, `base_advanced` or exhaustion. User turns supersede late results, which are recorded without effects. `turnSeq \in 1..3` exercises repair reachability after late results. Recovery steps 4–5 invalidate interrupted work and approvals. |
| **ExecutionPlanBarrier** | [`execution-plan-barrier/ExecutionPlanBarrier.tla`](./execution-plan-barrier/ExecutionPlanBarrier.tla) | 430 states / 1328 steps | [`out/chart.mmd`](./execution-plan-barrier/out/chart.mmd) (40 states, 116 arrows) | Generated single-parent audits (`INV-PLN-003`) and manual verified fan-in (`contract` → parallel `impl1` / `impl2` → `audit`). Reviewers can revise an approval before adoption. An audit waiting for a fix restarts only after a changed head passes reverification. Siblings continue during decisions. Crashes during `running` / `verifying` or denied verification lead to `blocked`, recovery or cancellation. For manual audits, a base advance during or after audit requires another audit, invalidates pending `adopt` and safely absorbs late `superseded_by_reverification` interruptions. |
| **MediaCasLifecycle** | [`media-cas-lifecycle/MediaCasLifecycle.tla`](./media-cas-lifecycle/MediaCasLifecycle.tla) | 27 states / 94 steps | [`out/chart.mmd`](./media-cas-lifecycle/out/chart.mmd) (11 states, 21 arrows) | Phase 9 CAS (`absent` → `staging` → `published` → `evicted`). Order in-memory leases (`leaseCount`), streams (`activeStreams`), durable references (`dbRefCount` for `availability = "available"`) and `MediaArtifactsEvicted` recording (`evictionEventRecorded`). Reimporting a duplicate SHA-256 cancels eviction. Startup collects crash orphans. |
| SpaceSubscriptionAndLockSync | [SpaceSubscriptionAndLockSync.tla](./space-subscription-and-lock-sync/SpaceSubscriptionAndLockSync.tla) | 483 states / 4,315 steps | [out/chart.mmd](./space-subscription-and-lock-sync/out/chart.mmd) | Single subscription, locks and render suspension in Space |
| GroupProjectIntake | [GroupProjectIntake.tla](./group-project-intake/GroupProjectIntake.tla) | 489 states / 2,163 steps | [out/chart.mmd](./group-project-intake/out/chart.mmd) (26 states, 79 arrows) | Non-interrupting FIFO, reservations alongside ordinary deliveries, one-way routing, closure and autonomous fuel |
| GroupStage3Baton | [GroupStage3Baton.tla](./group-stage3-baton/GroupStage3Baton.tla) | 275 states / 1,129 steps | [out/chart.mmd](./group-stage3-baton/out/chart.mmd) (13 states, 47 arrows) | Two predecessor settlements, automatic release and races between human decisions and late success |

Every model stays within the 500-state limit of `statechart`. TLC runs its standard `NoDeadlock` check with no nonterminal state hidden by `Done`.

---

## 2. Proven and Verified Properties (Invariants / Temporal Properties)

### 2.1 `TurnOutboxRecovery`

- **`TypeOK`** (`INVARIANT`): Every variable stays within its finite domain.
- **`AtMostOncePromptDispatch`** (`INVARIANT`): ACP `session/prompt` runs at most once (`promptDispatches <= 1`). The count is `0` through `requested` inclusive and exactly `1` in `dispatched`, `streaming` or `completed`.
- **`NoOrphanRunningAfterRecovery`** (`INVARIANT`): After seven-step startup recovery (`recovered /\ daemonState = "running"`), no orphaned `requested`, `dispatched` or `streaming` turn remains. No `at-most-once` Outbox item remains `pending` or `processing`, even after a pre-send crash (`#15`).
- **`NoPendingPermissionAfterTerminalOrRecovery`** (`INVARIANT`): No permission remains `pending` when a turn terminates with the daemon running or after recovery steps 5–7.
- **`OutboxTurnConsistent`** (`INVARIANT`): The `START_TURN` Outbox state (`none`, `pending`, `processing`, `done`, `failed` or `abandoned`) always agrees with turn and recovery state.
- **`NoDeadlock`** (TLC standard): Every nonterminal state enables a transition.
- **`TerminalTurnIrreversible`** (`PROPERTY`, `[][...]_vars`): Once a turn reaches `completed`, `failed` or `interrupted` it never changes state again. `promptDispatches` never decreases.

### 2.2 `WsZeroFlickerSync`

- **`TypeOK`** (`INVARIANT`): Server, connection and client states and text sequences stay within their declared types.
- **`NoStreamBeforeStarted`** (`INVARIANT`, I1): No `stream` frame precedes commitment of `message.started`.
- **`NoStreamAfterCompleted`** (`INVARIANT`, I3): No `stream` frame follows commitment of `message.completed`.
- **`ClientPrefixMatchesServer`** (`INVARIANT`, I2/I4/I5): `cliText` always matches the beginning of the accumulated server text exactly, even after duplicate or overlapping chunks, during a gap or while disconnected.
- **`CompletedTextExactMatch`** (`INVARIANT`, I3/I5): Once the client is `completed` and no body repair is pending, the client text equals the durable server text character for character.
- **`NoDeadlock`** (TLC standard): Progress toward synchronization remains possible from every nonterminal state, including disconnects, gaps and pending repairs.
- **`ServerMonotonicProgress`** (`PROPERTY`, `[][...]_vars`): Neither `srvSeq` nor `srvLen` decreases. After `completed`, both status and text length remain fixed.

### 2.3 `CoordinatorInboxScheduler`

- **`TypeOK`** (`INVARIANT`): Finite domains bound the Coordinator turn, inbox, interrupts, queue, consecutive autonomous turn count, pause flag, Worker state and nudge count.
- **`SingleActiveCoordinatorTurn`** (`INVARIANT`): The active count is `<= 1`, exactly `0` in `idle` and `1` in `running_user` or `running_system`. During `running_user`, subsequent user messages queue without starting another turn.
- **`AutonomousTurnsBounded`** (`INVARIANT`): Between user messages the consecutive system turn count stays `<= MaxAutonomousTurns`. `autonomousPaused` requires the limit to have been reached, an `idle` Coordinator and a waiting `pending_wake`. During `running_user` the count is always `0` and the pause flag is clear.
- **`NoLostDeliveredInboxOnCancel`** (`INVARIANT`): An outstanding item cannot disappear before successful completion. A user cancellation of `running_system` requeues in-flight items as `pending_wake` for the immediately following combined user turn.
- **`WorkerNudgeAtMostOnce`** (`INVARIANT`): If a Worker omits `finish`, send at most one `finish_nudge` (`workerNudges <= 1`). A second omission escalates to `needs_input` without another nudge.
- **`NoDeadlock`** (TLC standard): `Done` excludes `autonomousPaused`, pending interrupt requeues, active turns and unfinished Workers. Every nonterminal state enables a transition.
- **`PausedRequiresHumanToResume`** (`PROPERTY`, `[][...]_vars`): `autonomousPaused` cannot lead directly to an autonomous turn. A human must resume or start a user turn, resetting the count to `0`. Interrupted system turns requeue items as `pending_wake` and the Worker nudge count never decreases.

### 2.4 `VerificationAdoptGate`

- **`TypeOK`** (`INVARIANT`): Turn, checkpoint, verification, approval, evidence, repair, PR, adoption and recovery variables remain within finite domains.
- **`NoVerificationBeforeTurnComplete`** (`INVARIANT`): Even after `finish(done)`, `RUN_VERIFICATION` can neither start nor finish while the turn is `streaming` or `finish_claimed`. Issue it only after `CompleteTurn` commits.
- **`NoAdoptWithoutFullFreshMatchingEvidence`** (`INVARIANT`): Local adoption and PR creation or update require **all** of `status = "passed"`, `adoptable = TRUE` (`requestedScope = "full_adoptable"`), the latest checkpoint, `~liveTreeDirty` and `evBase = baseSeq`. Later turns and reverification after PR creation preserve earlier base advances.
- **`SupersededVerificationNeverTriggersRepair`** (`INVARIANT`), **`SupersededResultNeverStartsRepair`** (`PROPERTY`), & **`RepairStartsOnlyFromLatestFailure`** (`PROPERTY`): Neither a delayed failure for an obsolete checkpoint nor a result received during an active turn may start repair or increment its counter. With `turnSeq \in 1..3`, TLC reaches states where a late superseded result could trigger repair without the guard. Failed reverification after a base advance (`base_advanced`) also stops immediately.
- **`PrUpdateRequiresFreshEvidence`** (`PROPERTY`, `[][...]_vars`): Every PR creation or change to `prBase` or `prCp` must satisfy `FreshFullMatchingEvidence /\ ~adopted /\ prBase' = evBase /\ prCp' = evCp`. Check the transition directly without a ghost flag `prEvidenceValid`.
- **`NoGhostPermissionDecisionAfterRecovery`** (`INVARIANT`): After crash recovery steps 4–5, no verification approval Decision remains `pending`. It expires to `expired`.
- **`NoDeadlock`** (TLC standard): Every nonterminal state enables a transition.
- **Scope of the 500-state model.** Mid-run `specHash` changes (`specFresh`) and mid-run `AdvanceBase` are outside this model. Coverage comes from `RecordVerificationResult` and `adoptWorktreeBranch`, Lean 4 (`isStale` and `canAdopt` in `EvidenceAndDecisionSafety.lean`), and server unit and end-to-end tests.

### 2.5 `ExecutionPlanBarrier`

- `ReviewBatonSafety` and `ReviewBatonTransitions` check one approved shard with two repairs and three possible heads (A, B, C). Each repair spends one round. Repeating a rejected head, including A → B → A, stops immediately. Intermediate steps keep the Inbox and OS notifications silent. Only an approved `adopt` or a blocked `repair_exhausted` notifies the user.
- A generated audit sets `planStatus` to `running` after plan approval, `blocked` on a stop, and `completed` once approval and verification finish. Only `HumanSteerResetBaton` can refill the budget. The model permits one human reset and retains rejected heads. A stop creates an Inbox entry alongside the decision. InboxScheduler prevents untrusted entries from waking the Coordinator.
- `DeferBaseDuringAudit` waits for the current verdict. Approval defers adoption and completion notification until the new base passes verification. A change request proceeds to repair and verification.
- `BasePassed` represents successful verification on the new base. Approval carries over only when both head and spec match. `UnsafeOrInterrupted` abstracts trust failures, loss of independence, verification failure and interruption. Generated audits branch from manual audits at approval and can settle only after approval or a stop.

- **`TypeOK`** (`INVARIANT`): Finite domains constrain `planStatus`, `contract`, `impl1`, `impl2`, `audit`, `implHeadChanged`, `auditVerdictPending`, `adoptDecisionStatus`, `decisionPending` and `supersededCancelInflight`.
- **`DownstreamNeverStartsBeforeUpstreamStageVerified`** (`INVARIANT`): Neither implementation starts before `contract` is `verified`. The `audit` must wait until **both** `impl1` and `impl2` are `verified`.
- **`NonBlockedBranchesContinueDuringDecision`** (`INVARIANT`): When `impl1` awaits a decision (`decisionPending`), the plan remains active and `impl2` can independently advance from `running` through `verifying` to `verified`.
- **`RunningOrVerifyingCrashAndRejectionTransitionToBlocked`** (`INVARIANT`) & **`CrashOrRejectTransitionValid`** (`PROPERTY`): Only node failure while `running` or `verifying`, or denial of verification approval, sets the affected node and parent plan to `blocked`. A delayed `TurnInterrupted` for `superseded_by_reverification` must never set either to `blocked`. `AuditRequestChangesAfterApproval` takes a `verified` audit to `blocked` and a `completed` plan back to `running` only while `adopt` is pending.
- **`BlockedNodeRecoversOrCancelsViaDecision`** (`INVARIANT`) & **`BlockedExitsOnlyViaRecoveryOrCancel`** (`PROPERTY`) check that a human resumes a failed node with `SendPrompt` or `ResolveDecision`, or cancels the plan. `PlanBlockers` excludes audits awaiting fixes. The plan returns to `running` when the last failure clears.
- **`AuditRejectWaitsForReverification`** (`INVARIANT`) and **`AuditRestartRequiresVerifiedFix`** (`PROPERTY`) check that `AuditRequestChanges` sets only `audit` to `blocked` with the plan `running` and `adopt` pending. A human steers `impl1` through `SteerImplAfterAuditReject`. `EditRejectedImpl` represents a change in `headTreeHash` since rejection. After `BeginVerify`, only `ReverifyImplAfterAuditReject` on successful verification and integration of the changed head supersedes the old decision and restarts audit. `BaseAdvanceWhileAwaitingFix` followed by `ReverifyUnchangedImpl` leaves the audit blocked.
- **`NoDeadlock`** (`CHECK_DEADLOCK TRUE`): Allow `TerminalStutter` only in `cancelled` or when both `completed` and `adoptDecisionStatus = "resolved"` hold. No nonterminal state may deadlock.

### 2.6 `MediaCasLifecycle`

- **`TypeOK`** (`INVARIANT`): `casState` ranges over `"absent" | "staging" | "published" | "evicted"`. Finite domains bound `leaseCount`, `activeStreams`, `dbRefCount` (`0..MaxRefs` with `MaxRefs = 2`) and `evictionEventRecorded`.
- **`ReferencedBlobNeverMissingOnDisk`** (`INVARIANT`): Even one durable reference with `availability = "available"` (`dbRefCount > 0`) requires the blob to remain `"published"` on disk.
- **`LeasedOrStreamingBlobNeverUnlinked`** (`INVARIANT`): Either `leaseCount > 0` or `activeStreams > 0` prevents transition to `"absent"` or `"evicted"`. Streaming also requires `"published"` throughout.
- **`EvictionRequiresZeroActiveStreamsAndDurableEvent`** (`INVARIANT`): Both `evictionEventRecorded = TRUE` and completion of `unlink` into `"evicted"` require `activeStreams = 0`, `leaseCount = 0`, `dbRefCount = 0` and a durable `MediaArtifactsEvicted` event.
- **`NoDeadlock`** (TLC standard): Every nonterminal state can progress to `"evicted"` without deadlock, including orphaned `staging` and unreferenced `published` blobs after a crash.
- **`EvictedBlobNeverResurrected`** (`PROPERTY`, `[][...]_vars`): Once `unlink` leaves a blob `"evicted"`, its state never changes again.

---

### 2.7 `ProjectRepositories`

With two candidate repositories and one Worker, any nonempty set of connected repositories has exactly one primary among its members. Main chat keeps its target throughout execution. A Worker keeps its creation target and cannot run after disconnection until that same target reconnects. Changing the primary never affects a Worker without Git.

### 2.8 `ChatMembership`

The model has one conversation, two projects and one Worker. `FirstMessageCreatesChat` distinguishes a draft from the first send. `NoForeignSession` and `NoForeignContext` check session and resume-data ownership. `MoveIsAtomic` permits a move only while idle and with the original project's Worker stopped. The move preserves history, discards the session and clears context on departure.

History is a set of message origins. Server and Web tests cover the actual event order, file contents, MCP tokens and subscriptions after reconnection, all outside this model.

### 2.9 `PrivilegedCommandLifecycle`

The model follows a single request through approval, commit, launch, askpass authentication, submission and termination. Nine of the ten invariants rule out early or repeated launches, reused or premature input, delivery to a different owner, execution after cancellation, replay or pending work after restart and secrets in events. `TerminalIrreversible` forbids leaving a terminal state. Server tests cover the actual socket and process identity checks.

Both the owner and another sender can attempt submission. The model tracks a secret marker in memory and excludes it from events. NOPASSWD execution can begin before or after the socket closes. Without an authenticated helper, cancellation requires evidence that the token was removed before its first read. If the outcome is uncertain, the operation can end as interrupted.

`LockUntilExit` checks that the host and workspace stay reserved while the process is alive, including after a forced drain records an interruption. After a rollback, `RetryOnlyTerminal` permits retrying the terminal record or recovering on restart. It rules out another launch or input submission.

### 2.10 `SpaceSubscriptionAndLockSync`

Checks late P1 → P2 → P1 snapshots, one subscription, catalog retention, decisions, lock epochs and render suspension across 483 states and 4,315 steps.

`TypeOK`, `SingleProjectSubscription`, `CrossProjectCatalogPreservedOnProjectSnapshot`, `NoStaleCrossProjectDrawerAction`, `MonotoneLockRevisionAndEpochReset`, `ZeroFpsWhenHiddenOrStationary`, `NoDeadlock`, `NoStaleEpochLockAccepted`

### 2.11 `GroupProjectIntake`

In [spec 08](../../docs/en/08-group-and-project-lifecycle-spec.md), the model uses two reusable intake IDs shared by P1 and P2 and one autonomous turn of fuel per Project. The chart focuses on P1. TLC checks both, including direct input and human-triggered single and split dispatch.

`ASSUME Cardinality(Ids) = 2` fixes the two slots for split delivery. The value 0 denotes no active intake. `SYMMETRY IdSymmetry` merges only states that differ by renaming the two intake IDs. It preserves FIFO order and distinguishes P1 from P2.

- `OpenDecisionAllowsIntake` checks that an idle Coordinator can take a queued reply with a Decision open. The Decision still blocks `BackgroundWake` and `CommitClose`.
- `NoAutoWakeDuringOpenDecisionOrPendingIntake` checks entry into an autonomous turn against the prior state. The Coordinator must have been idle with no open Decision or pending intake. An arrival during a running turn leaves it uninterrupted.
- `IntakePreservesOpenDecision` checks that starting delivery preserves `workOpen`. Receiving a reply cannot itself resolve a Decision.
- `NoAutoTurnPreemption` checks that appends preserve turns and only an idle recipient can take the head ID.
- `OneWayNoCoordinatorPingPong` limits Group Coordinator wakeups to `HumanGroupPrompt`. `AutonomousFuelResetOnlyOnHumanOrigin` requires a fresh human-origin intake for a fuel increase.
- `CloseRequiresQuiescenceAndDrainedIntakes` and `CloseCommitGuard` check idle, empty and unblocked states before and after commit and prohibit reopening. Only two closed Projects with an idle parent allow `Done`.

Stage 3 reserves a separate fixed ID `Reserved` for P1 in the same batch as one predecessor intake for P2. After solo delivery and turn completion at P2, the model distinguishes success from a result that blocks automatic release.

- `HeldNeverBlocksFIFO` excludes held and cancelled IDs from queues and running work. It checks that an idle recipient can take the eligible head through `Next`.
- `ReservationChoices` checks that manual release and cancellation remain available during predecessor work and while P1 has running or queued intakes. It also checks that both success and a blocking settlement are possible after P2 finishes delivery.
- `decision` records the last actor (`gate` or `human`) and result. `ReservationDelivery` checks that a blocking settlement preserves `held` and the queue, while success releases in the same step. Both manual and automatic release put the older reservation ahead of newer undelivered items and preserve fuel. Swapping the success and blocking branches produces a counterexample.
- `HeldBlocksClose` blocks closure of P1 while held and P2 while the dependency is unresolved (`pendingGate`). `ZeroReverseWakes` counts parent wakeups outside human prompts and requires zero.

`workOpen` represents blockers such as open Decisions. Delivery is one item at a time. Fairness, database locking, restarts and batching are outside the model.

### 2.12 `GroupStage3Baton`

The model starts with two predecessors delivered separately and one held successor from the same human message. It covers the default `landed` gate for Git changes. Lean covers arbitrary predecessor lists and explicit `work_completed` gates. `SYMMETRY PredecessorSymmetry` merges only states that differ by swapping predecessor IDs, preserving differences in trust, outcomes and authorization.

- `ManualChoiceAvailable` checks actual `Next` successors in every `held` state. Both `local` and `full` must allow manual release and cancellation without changing predecessor settlements. Cases include running, unmerged, failed, cancelled and `blocked_untrusted` predecessors.
- `SettlementMatchesEvidence` and `AtomicTrustedRelease` check automatic release in the same step that both trusted predecessors have completed, landed and settled as `succeeded`, and only then. `AuthorizedOnce` excludes `supervisor` actions and duplicate Inbox insertion.
- `ObservationsAvailable` checks that observations remain possible after manual actions and that both failure and cancellation are reachable from `Tainted`. Every untrusted terminal outcome settles as `blocked_untrusted`. Only trusted failures and cancellations settle as `failed` or `cancelled`.
- `Finality` checks that later success of both predecessors cannot revive a cancelled reservation or requeue a manual release. Mutation tests remove a manual action from `Next` during predecessor work or allow automatic release after cancellation to expose counterexamples.

## 3. Running the Checks

```bash
# Zero-drift test (default/read-only. Run this in CI)
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/tla" pnpm verify:tla

# Regenerate out/{chart.mmd,report.md} during model change
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/tla" pnpm verify:tla:write
```

### Runner (`verification/tla/verify-tla.mjs`) specification

- **Arguments.** Accept only `--check` (default) or `--write`. Both together or invalid arguments immediately exit with code **2**.
- **Isolation.** Run `tools/statechart/statechart` in a temporary directory under `os.tmpdir()` and always remove it in `finally`.
- **Toolchain.** With `STATECHART_MISE_DATA_DIR` set, configure child `MISE_DATA_DIR`, `MISE_CACHE_DIR` and `MISE_STATE_DIR` separately from Layer 3 to avoid concurrent `mise install` conflicts in CI. Prepend `path.dirname(process.execPath)` to `PATH` so children find the parent’s `node`.
- **Exact artifact set.** Commit only `chart.mmd` and `report.md` in each model’s `out/`. Under `--check`, an extra file, missing file or single differing byte causes exit code **1**.

---

## 4. Phase 1 Implementation Assumptions and Observed Gaps

The following observations compare the models with the Phase 1 code, which this verification leaves unchanged.

1. **Pending permissions at `CompleteTurn` (`apps/server/src/orchestrator/state-machine.ts` L1218–L1245)**
   - `TurnOutboxRecovery` requires `permStatus /= "pending"` before `CompleteTurn` to establish `NoPendingPermissionAfterTerminalOrRecovery`.
   - In `decide()`, `CancelTurn` (L1166–L1188) and `FailTurn` (L1253–L1273) emit `PermissionCancelled` for pending permissions. `CompleteTurn` neither checks nor cancels them. Phase 1 assumes the ACP agent never successfully ends `session/prompt` with an unresolved `request_permission`.
2. **Pending permissions in `gracefulShutdown` (`apps/server/src/runtime/session-manager.ts` L210–L220)**
   - `gracefulShutdown()` sends `session/cancel` to release ACP waiters, then submits `InterruptTurn` instead of `CancelTurn`. By design (`state-machine.ts` L1164–L1166), `InterruptTurn` leaves `permissions` uncancelled. A clean shutdown can therefore leave `status = 'pending'` in `main.db` until step 5 (`ExpirePendingPermissions`) of the next startup marks them `expired`.
3. **Recovery step 4 in `docs/02-backend-and-data-spec.md` §1.3 and the `#15` fix in `main-db.ts`**
   - `docs/02-backend-and-data-spec.md` §1.3 step 4 lists `turns.status IN ('dispatched', 'streaming')`. In `apps/server/src/db/main-db.ts`, `listInflightTurns` (L708) also includes `requested` and `abandonProcessingAtMostOnceOutbox` (L759) includes `pending`. Both additions close the `#15` crash window and are necessary for `NoOrphanRunningAfterRecovery`.
4. **Same-socket resubscription and `stream.reset` (`apps/server/src/ws/gateway.ts` L633–L651)**
   - In `WsZeroFlickerSync`, `ServerHandleResubscribe` assumes every transition to `resubscribing` receives `stream.reset`.
   - `WsGateway.handleSubscribe` sends `stream.reset` only if `newlyAddedThread || catchUpDeltas.length > 0 || !prevProjectId`. A new TCP/WS connection satisfies `prevProjectId === ""` and thus `!prevProjectId === true`. On the same socket, however, an `off > have` gap can trigger `resubscribe()` (`apps/web/src/store.ts` L95, L570) with no new durable delta. If `lastSeq === latestSeq` and `catchUpDeltas.length === 0` for the existing subscription, no reset follows. A length mismatch at `message.completed { id, len }` then triggers `requestBody` and `body` to restore consistency.
5. **One event loop and ordered delivery (`apps/server/src/ws/gateway.ts` L505–L549)**
   - I1 requires `message.started` before `stream`. This depends on synchronous completion of `sendFrame(deltaFrame)` in `handleCommittedCommand`, a later asynchronous `setTimeout` flush of `appendStreamDelta` and ordered frames on a single WebSocket.
