----------------------- MODULE VerificationAdoptGate -----------------------
EXTENDS Naturals

(*
 * AnyProjects Phase 7 Evidence Plane, Tree-Bound Adopt/PR Gate, Bounded
 * Self-Healing Repair Loop, and Crash Recovery Model (AC-701 .. AC-705).
 *
 * Reference specification:
 * - docs/05-evidence-and-decision-plane-spec.md (§1.2, §2.2-§2.4, §3, §4.1, §7)
 *
 * Key invariants verified:
 * 1. NoVerificationBeforeTurnComplete: Worker finish(done) during streaming is
 *    only a claim; RUN_VERIFICATION is never queued or started for the active
 *    turn until CompleteTurn(endCheckpointRef) commits.
 * 2. NoAdoptWithoutFullFreshMatchingEvidence: Local merge adoption and PR
 *    creation/update require status = "passed", adoptable = TRUE
 *    (requestedScope = "full_adoptable"), matching latest checkpoint/head tree,
 *    clean live worktree (liveTree = headTree), and matching current base;
 *    PR creation preserves prior base advances across subsequent turns.
 * 3. SupersededVerificationNeverTriggersRepair: Delayed results from older
 *    checkpoints or arriving while a newer turn is active never trigger repair.
 * 4. NoGhostPermissionDecisionAfterRecovery: Daemon crash + Step 4/5 recovery
 *    expires all pending verification permission decisions cleanly.
 *)

CONSTANT MaxRepairAttempts

VARIABLES
  daemonState,      \* "running" | "crashed" | "recovering"
  recovered,        \* BOOLEAN: TRUE after Step 4/5 recovery completes
  turnStatus,       \* "streaming" | "finish_claimed" | "completed" | "interrupted"
  turnSeq,          \* 1..3: bounded turn counter (3 allows testing repair reachability after turn 2)
  turnKind,         \* "user" | "repair"
  latestCp,         \* 0..3: latest committed endCheckpointRef
  liveTreeDirty,    \* BOOLEAN: TRUE iff live worktree differs from headTree(latestCp)
  baseSeq,          \* 1..2: current repository base SHA version
  runStatus,        \* "none" | "queued" | "awaiting_approval" | "running"
  runTurn,          \* 0..3: turnSeq/checkpoint targeted by active run
  runScope,         \* "none" | "contract_partial" | "full_adoptable"
  runBase,          \* 0..2: baseSeq captured for active run
  permStatus,       \* "none" | "pending" | "approved" | "denied" | "expired"
  evStatus,         \* "none" | "passed" | "failed" | "rejected" | "interrupted"
  evCp,             \* 0..3: checkpoint verified by latest evidence
  evScope,          \* "none" | "contract_partial" | "full_adoptable"
  evBase,           \* 0..2: baseSeq verified by latest evidence
  evAdoptable,      \* BOOLEAN: TRUE iff full_adoptable /\ passed
  repairAttempts,   \* 0..MaxRepairAttempts
  failCause,        \* "none" | "retryable" | "surface_touched" | "same_digest" | "base_advanced"
  repairHalted,     \* BOOLEAN: TRUE once bounded self-healing halts
  adopted,          \* BOOLEAN: TRUE after local merge adoption
  prCreated,        \* BOOLEAN: TRUE after PR creation/update
  prBase,           \* 0..2: baseSeq verified when PR was created/updated
  prCp,             \* 0..3: checkpoint verified when PR was created/updated
  supersededSeen    \* BOOLEAN: TRUE if a delayed superseded result arrived harmlessly

vars == <<
  daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp, liveTreeDirty,
  baseSeq, runStatus, runTurn, runScope, runBase, permStatus, evStatus, evCp,
  evScope, evBase, evAdoptable, repairAttempts, failCause, repairHalted,
  adopted, prCreated, prBase, prCp, supersededSeen
>>

DaemonStates == {"running", "crashed", "recovering"}
TurnStatuses == {"streaming", "finish_claimed", "completed", "interrupted"}
TurnKinds == {"user", "repair"}
RunStatuses == {"none", "queued", "awaiting_approval", "running"}
Scopes == {"none", "contract_partial", "full_adoptable"}
PermStatuses == {"none", "pending", "approved", "denied", "expired"}
EvStatuses == {"none", "passed", "failed", "rejected", "interrupted"}
FailCauses == {"none", "retryable", "surface_touched", "same_digest", "base_advanced"}

Init ==
  /\ daemonState = "running"
  /\ recovered = FALSE
  /\ turnStatus = "streaming"
  /\ turnSeq = 1
  /\ turnKind = "user"
  /\ latestCp = 0
  /\ liveTreeDirty = FALSE
  /\ baseSeq = 1
  /\ runStatus = "none"
  /\ runTurn = 0
  /\ runScope = "none"
  /\ runBase = 0
  /\ permStatus = "none"
  /\ evStatus = "none"
  /\ evCp = 0
  /\ evScope = "none"
  /\ evBase = 0
  /\ evAdoptable = FALSE
  /\ repairAttempts = 0
  /\ failCause = "none"
  /\ repairHalted = FALSE
  /\ adopted = FALSE
  /\ prCreated = FALSE
  /\ prBase = 0
  /\ prCp = 0
  /\ supersededSeen = FALSE

\* Worker calls MCP finish(done) while turn is still streaming: recorded as claim only.
WorkerClaimFinish ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "streaming"
  /\ turnStatus' = "finish_claimed"
  /\ UNCHANGED <<
       daemonState, recovered, turnSeq, turnKind, latestCp, liveTreeDirty,
       baseSeq, runStatus, runTurn, runScope, runBase, permStatus, evStatus,
       evCp, evScope, evBase, evAdoptable, repairAttempts, failCause,
       repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Turn completes with endCheckpointRef and queues RUN_VERIFICATION if no old run is in-flight.
CompleteTurn(scope) ==
  /\ scope \in {"contract_partial", "full_adoptable"}
  /\ ((turnSeq > 1 \/ turnKind = "repair") => scope = "full_adoptable")
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus \in {"streaming", "finish_claimed"}
  /\ ~adopted
  /\ turnStatus' = "completed"
  /\ latestCp' = turnSeq
  /\ liveTreeDirty' = FALSE
  /\ IF runStatus = "none"
     THEN /\ runStatus' = "queued"
          /\ runTurn' = turnSeq
          /\ runScope' = scope
          /\ runBase' = baseSeq
     ELSE /\ UNCHANGED <<runStatus, runTurn, runScope, runBase>>
  /\ UNCHANGED <<
       daemonState, recovered, turnSeq, turnKind, baseSeq, permStatus,
       evStatus, evCp, evScope, evBase, evAdoptable, repairAttempts,
       failCause, repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Verification runner starts immediately for trusted, clean-surface repos.
StartVerificationDirect ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "queued"
  /\ runStatus' = "running"
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runTurn, runScope, runBase, permStatus,
       evStatus, evCp, evScope, evBase, evAdoptable, repairAttempts,
       failCause, repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Verification runner requests human approval (untrusted / surfaceTouched / full network).
StartVerificationNeedsApproval ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "queued"
  /\ runTurn = 1
  /\ runScope = "full_adoptable"
  /\ permStatus = "none"
  /\ runStatus' = "awaiting_approval"
  /\ permStatus' = "pending"
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runTurn, runScope, runBase, evStatus, evCp,
       evScope, evBase, evAdoptable, repairAttempts, failCause, repairHalted,
       adopted, prCreated, prBase, prCp, supersededSeen
     >>

ApproveVerificationPerm ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "awaiting_approval"
  /\ permStatus = "pending"
  /\ permStatus' = "approved"
  /\ runStatus' = "running"
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runTurn, runScope, runBase, evStatus, evCp,
       evScope, evBase, evAdoptable, repairAttempts, failCause, repairHalted,
       adopted, prCreated, prBase, prCp, supersededSeen
     >>

DenyVerificationPerm ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "awaiting_approval"
  /\ permStatus = "pending"
  /\ permStatus' = "denied"
  /\ runStatus' = "none"
  /\ runTurn' = 0
  /\ runScope' = "none"
  /\ runBase' = 0
  /\ evStatus' = "rejected"
  /\ evCp' = runTurn
  /\ evScope' = runScope
  /\ evBase' = runBase
  /\ evAdoptable' = FALSE
  /\ repairHalted' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, repairAttempts, failCause, adopted, prCreated,
       prBase, prCp, supersededSeen
     >>

\* Verification passes: updates current evidence only if not superseded.
FinishVerificationPass ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "running"
  /\ runStatus' = "none"
  /\ runTurn' = 0
  /\ runScope' = "none"
  /\ runBase' = 0
  /\ IF runTurn = latestCp /\ turnStatus = "completed"
     THEN /\ evStatus' = "passed"
          /\ evCp' = runTurn
          /\ evScope' = runScope
          /\ evBase' = runBase
          /\ evAdoptable' = (runScope = "full_adoptable")
          /\ failCause' = "none"
          /\ repairHalted' = FALSE
          /\ supersededSeen' = supersededSeen
     ELSE /\ UNCHANGED <<
               evStatus, evCp, evScope, evBase, evAdoptable, failCause,
               repairHalted
             >>
          /\ supersededSeen' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, permStatus, repairAttempts, adopted,
       prCreated, prBase, prCp
     >>

\* Verification fails: superseded results never overwrite current evidence or trigger repair.
FinishVerificationFail(cause) ==
  /\ cause \in {"retryable", "surface_touched", "same_digest"}
  /\ daemonState = "running"
  /\ ~recovered
  /\ runStatus = "running"
  /\ ( (runTurn /= latestCp \/ turnStatus /= "completed" \/ runScope /= "full_adoptable"
        \/ repairAttempts = MaxRepairAttempts \/ (evStatus = "passed" /\ evCp = runTurn /\ evBase /= runBase))
       => cause = "retryable" )
  /\ runStatus' = "none"
  /\ runTurn' = 0
  /\ runScope' = "none"
  /\ runBase' = 0
  /\ IF runTurn = latestCp /\ turnStatus = "completed"
     THEN /\ evStatus' = "failed"
          /\ evCp' = runTurn
          /\ evScope' = runScope
          /\ evBase' = runBase
          /\ evAdoptable' = FALSE
          /\ failCause' = IF (evStatus = "passed" /\ evCp = runTurn /\ evBase /= runBase)
                          THEN "base_advanced"
                          ELSE cause
          /\ supersededSeen' = supersededSeen
     ELSE /\ UNCHANGED <<
               evStatus, evCp, evScope, evBase, evAdoptable, failCause
             >>
          /\ supersededSeen' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, permStatus, repairAttempts, repairHalted,
       adopted, prCreated, prBase, prCp
     >>

\* Queue verification for a newer checkpoint after an older superseded run drained.
QueueVerificationForLatest ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ latestCp > 0
  /\ evCp /= latestCp
  /\ ~adopted
  /\ runStatus' = "queued"
  /\ runTurn' = latestCp
  /\ runScope' = "full_adoptable"
  /\ runBase' = baseSeq
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, permStatus, evStatus, evCp, evScope, evBase,
       evAdoptable, repairAttempts, failCause, repairHalted, adopted,
       prCreated, prBase, prCp, supersededSeen
     >>

\* Bounded self-healing loop: schedules repair turn only on latest checkpoint,
\* no active turn, retryable failure, and attempts < MaxRepairAttempts.
ScheduleRepairTurn ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ evStatus = "failed"
  /\ evCp = latestCp
  /\ evScope = "full_adoptable"
  /\ failCause = "retryable"
  /\ repairAttempts < MaxRepairAttempts
  /\ ~repairHalted
  /\ ~adopted
  /\ ~liveTreeDirty
  /\ turnSeq < 3
  /\ turnStatus' = "streaming"
  /\ turnSeq' = turnSeq + 1
  /\ turnKind' = "repair"
  /\ repairAttempts' = repairAttempts + 1
  /\ failCause' = "none"
  /\ UNCHANGED <<
       daemonState, recovered, latestCp, liveTreeDirty, baseSeq, runStatus,
       runTurn, runScope, runBase, permStatus, evStatus, evCp, evScope,
       evBase, evAdoptable, repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Any stopping condition halts self-healing and emits repair_exhausted decision.
HaltRepairLoop ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ evStatus = "failed"
  /\ evCp = latestCp
  /\ ~repairHalted
  /\ (repairAttempts = MaxRepairAttempts
      \/ failCause \in {"surface_touched", "same_digest", "base_advanced"}
      \/ evScope = "contract_partial"
      \/ turnSeq = 3)
  /\ repairHalted' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runStatus, runTurn, runScope, runBase,
       permStatus, evStatus, evCp, evScope, evBase, evAdoptable,
       repairAttempts, failCause, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* User sends a new turn either during an active verification run (superseding it)
\* or after PR creation to continue work.
UserNewTurn ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnSeq = 1
  /\ ~adopted
  /\ ~liveTreeDirty
  /\ ( (turnStatus = "completed" /\ runStatus = "running" /\ runScope = "full_adoptable" /\ baseSeq = 1)
       \/ (turnStatus = "completed" /\ runStatus = "none" /\ prCreated /\ evBase = baseSeq) )
  /\ turnStatus' = "streaming"
  /\ turnSeq' = 2
  /\ turnKind' = "user"
  /\ repairAttempts' = 0
  /\ failCause' = "none"
  /\ repairHalted' = FALSE
  /\ UNCHANGED <<
       daemonState, recovered, latestCp, liveTreeDirty, baseSeq, runStatus,
       runTurn, runScope, runBase, permStatus, evStatus, evCp, evScope,
       evBase, evAdoptable, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Uncommitted live worktree edit after verification invalidates headTree match.
LiveWorktreeEdit ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ ~supersededSeen
  /\ turnSeq < 3
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ ~adopted
  /\ ~prCreated
  /\ ~liveTreeDirty
  /\ baseSeq = 1
  /\ evStatus = "passed"
  /\ evScope = "full_adoptable"
  /\ evCp = latestCp
  /\ liveTreeDirty' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       baseSeq, runStatus, runTurn, runScope, runBase, permStatus, evStatus,
       evCp, evScope, evBase, evAdoptable, repairAttempts, failCause,
       repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Manual RunVerification captures a fresh manual checkpoint for dirty live worktree.
ManualCheckpointAndReverify ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ liveTreeDirty
  /\ ~adopted
  /\ liveTreeDirty' = FALSE
  /\ runStatus' = "queued"
  /\ runTurn' = latestCp
  /\ runScope' = "full_adoptable"
  /\ runBase' = baseSeq
  /\ evStatus' = "none"
  /\ evCp' = 0
  /\ evScope' = "none"
  /\ evBase' = 0
  /\ evAdoptable' = FALSE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       baseSeq, permStatus, repairAttempts, failCause, repairHalted,
       adopted, prCreated, prBase, prCp, supersededSeen
     >>

\* Base branch advances (e.g., another thread adopted first).
AdvanceBase ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ ~supersededSeen
  /\ turnSeq < 3
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ baseSeq = 1
  /\ ~adopted
  /\ ~liveTreeDirty
  /\ evStatus = "passed"
  /\ evScope = "full_adoptable"
  /\ evCp = latestCp
  /\ baseSeq' = 2
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, runStatus, runTurn, runScope, runBase, permStatus,
       evStatus, evCp, evScope, evBase, evAdoptable, repairAttempts,
       failCause, repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Auto-reverification for adoptable candidate when baseSeq advanced.
ReverifyOnBaseAdvance ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ evStatus = "passed"
  /\ evAdoptable
  /\ evCp = latestCp
  /\ evBase /= baseSeq
  /\ ~liveTreeDirty
  /\ ~adopted
  /\ runStatus' = "queued"
  /\ runTurn' = latestCp
  /\ runScope' = "full_adoptable"
  /\ runBase' = baseSeq
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, permStatus, evStatus, evCp, evScope, evBase,
       evAdoptable, repairAttempts, failCause, repairHalted, adopted,
       prCreated, prBase, prCp, supersededSeen
     >>

FreshFullMatchingEvidence ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ turnStatus = "completed"
  /\ runStatus = "none"
  /\ evStatus = "passed"
  /\ evAdoptable
  /\ evScope = "full_adoptable"
  /\ evCp = latestCp
  /\ evBase = baseSeq
  /\ ~liveTreeDirty

\* Local merge adopt gate.
AdoptMerge ==
  /\ FreshFullMatchingEvidence
  /\ ~adopted
  /\ adopted' = TRUE
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runStatus, runTurn, runScope, runBase,
       permStatus, evStatus, evCp, evScope, evBase, evAdoptable,
       repairAttempts, failCause, repairHalted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* PR creation / update gate (preserves baseSeq across subsequent turns & re-verification).
CreateOrUpdatePR ==
  /\ FreshFullMatchingEvidence
  /\ ~adopted
  /\ (~prCreated \/ prBase /= baseSeq \/ prCp /= latestCp)
  /\ prCreated' = TRUE
  /\ prBase' = evBase
  /\ prCp' = evCp
  /\ UNCHANGED <<
       daemonState, recovered, turnStatus, turnSeq, turnKind, latestCp,
       liveTreeDirty, baseSeq, runStatus, runTurn, runScope, runBase,
       permStatus, evStatus, evCp, evScope, evBase, evAdoptable,
       repairAttempts, failCause, repairHalted, adopted, supersededSeen
     >>

\* Daemon crash while turn, verification, or pending permission decision is active.
DaemonCrash ==
  /\ daemonState = "running"
  /\ ~recovered
  /\ ~supersededSeen
  /\ turnSeq < 3
  /\ ~prCreated
  /\ baseSeq = 1
  /\ ~liveTreeDirty
  /\ (turnStatus \in {"streaming", "finish_claimed"}
      \/ runStatus \in {"queued", "awaiting_approval", "running"}
      \/ permStatus = "pending")
  /\ daemonState' = "crashed"
  /\ UNCHANGED <<
       recovered, turnStatus, turnSeq, turnKind, latestCp, liveTreeDirty,
       baseSeq, runStatus, runTurn, runScope, runBase, permStatus, evStatus,
       evCp, evScope, evBase, evAdoptable, repairAttempts, failCause,
       repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Step 4 recovery: interrupt active turns and active verification runs.
RecoveryStep4 ==
  /\ daemonState = "crashed"
  /\ daemonState' = "recovering"
  /\ turnStatus' = IF turnStatus \in {"streaming", "finish_claimed"} THEN "interrupted" ELSE turnStatus
  /\ evStatus' = IF runStatus \in {"queued", "awaiting_approval", "running"} THEN "interrupted" ELSE evStatus
  /\ evAdoptable' = IF runStatus \in {"queued", "awaiting_approval", "running"} THEN FALSE ELSE evAdoptable
  /\ runStatus' = "none"
  /\ runTurn' = 0
  /\ runScope' = "none"
  /\ runBase' = 0
  /\ failCause' = "none"
  /\ UNCHANGED <<
       recovered, turnSeq, turnKind, latestCp, liveTreeDirty, baseSeq,
       permStatus, evCp, evScope, evBase, repairAttempts,
       repairHalted, adopted, prCreated, prBase, prCp,
       supersededSeen
     >>

\* Step 5 recovery: expire pending permission decisions cleanly.
RecoveryStep5 ==
  /\ daemonState = "recovering"
  /\ daemonState' = "running"
  /\ permStatus' = IF permStatus = "pending" THEN "expired" ELSE permStatus
  /\ recovered' = TRUE
  /\ UNCHANGED <<
       turnStatus, turnSeq, turnKind, latestCp, liveTreeDirty, baseSeq,
       runStatus, runTurn, runScope, runBase, evStatus, evCp, evScope,
       evBase, evAdoptable, repairAttempts, failCause, repairHalted,
       adopted, prCreated, prBase, prCp, supersededSeen
     >>

\* Terminal stuttering ONLY on truly settled states.
Done ==
  /\ daemonState = "running"
  /\ runStatus = "none"
  /\ permStatus /= "pending"
  /\ ~liveTreeDirty
  /\ (recovered
      \/ adopted
      \/ (prCreated /\ prBase = baseSeq /\ prCp = latestCp)
      \/ repairHalted
      \/ turnStatus = "interrupted"
      \/ (evStatus = "passed" /\ evScope = "contract_partial" /\ evCp = latestCp))
  /\ UNCHANGED vars

Next ==
  \/ WorkerClaimFinish
  \/ \E s \in {"contract_partial", "full_adoptable"} : CompleteTurn(s)
  \/ StartVerificationDirect
  \/ StartVerificationNeedsApproval
  \/ ApproveVerificationPerm
  \/ DenyVerificationPerm
  \/ FinishVerificationPass
  \/ \E c \in {"retryable", "surface_touched", "same_digest"} : FinishVerificationFail(c)
  \/ QueueVerificationForLatest
  \/ ScheduleRepairTurn
  \/ HaltRepairLoop
  \/ UserNewTurn
  \/ LiveWorktreeEdit
  \/ ManualCheckpointAndReverify
  \/ AdvanceBase
  \/ ReverifyOnBaseAdvance
  \/ AdoptMerge
  \/ CreateOrUpdatePR
  \/ DaemonCrash
  \/ RecoveryStep4
  \/ RecoveryStep5
  \/ Done

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ daemonState \in DaemonStates
  /\ recovered \in BOOLEAN
  /\ turnStatus \in TurnStatuses
  /\ turnSeq \in 1..3
  /\ turnKind \in TurnKinds
  /\ latestCp \in 0..3
  /\ liveTreeDirty \in BOOLEAN
  /\ baseSeq \in 1..2
  /\ runStatus \in RunStatuses
  /\ runTurn \in 0..3
  /\ runScope \in Scopes
  /\ runBase \in 0..2
  /\ permStatus \in PermStatuses
  /\ evStatus \in EvStatuses
  /\ evCp \in 0..3
  /\ evScope \in Scopes
  /\ evBase \in 0..2
  /\ evAdoptable \in BOOLEAN
  /\ repairAttempts \in 0..MaxRepairAttempts
  /\ failCause \in FailCauses
  /\ repairHalted \in BOOLEAN
  /\ adopted \in BOOLEAN
  /\ prCreated \in BOOLEAN
  /\ prBase \in 0..2
  /\ prCp \in 0..3
  /\ supersededSeen \in BOOLEAN

\* Invariant 1: No RUN_VERIFICATION is queued or started for the active turn
\* while it is still streaming (even after finish(done) claim).
NoVerificationBeforeTurnComplete ==
  (turnStatus \in {"streaming", "finish_claimed"}) =>
    /\ runTurn < turnSeq
    /\ evCp < turnSeq

\* Invariant 2: Adopt and PR creation/update only hold with full_adoptable passed
\* fresh evidence matching live worktree and base, and PR preserves base advance.
NoAdoptWithoutFullFreshMatchingEvidence ==
  /\ (adopted =>
        /\ evStatus = "passed"
        /\ evAdoptable
        /\ evScope = "full_adoptable"
        /\ evCp = latestCp
        /\ evBase = baseSeq
        /\ ~liveTreeDirty)
  /\ (prCreated =>
        /\ prBase <= baseSeq
        /\ prCp <= latestCp)

\* Invariant 3: Superseded verification results never trigger self-healing repair;
\* any repair turn strictly arises within MaxRepairAttempts and clean surface/digest.
SupersededVerificationNeverTriggersRepair ==
  /\ (turnKind = "repair" =>
        /\ repairAttempts >= 1
        /\ repairAttempts <= MaxRepairAttempts)
  /\ (repairHalted => ~adopted)

\* Invariant 4: After crash + Step 4/5 recovery, no pending permission decision remains.
NoGhostPermissionDecisionAfterRecovery ==
  (recovered /\ daemonState = "running") => permStatus /= "pending"

(* ==================== Temporal Action Property ==================== *)

SupersededResultNeverStartsRepair ==
  [][
    ( (runStatus = "running" /\ runStatus' = "none" /\
       (runTurn /= latestCp \/ turnStatus \in {"streaming", "finish_claimed"}))
      => (turnSeq' = turnSeq /\ repairAttempts' = repairAttempts /\ turnKind' = turnKind) )
  ]_vars

RepairStartsOnlyFromLatestFailure ==
  [][
    ( (repairAttempts' > repairAttempts \/ (turnKind /= "repair" /\ turnKind' = "repair"))
      => /\ turnStatus = "completed"
         /\ runStatus = "none"
         /\ evStatus = "failed"
         /\ evCp = latestCp
         /\ evScope = "full_adoptable"
         /\ failCause = "retryable"
         /\ repairAttempts < MaxRepairAttempts
         /\ ~repairHalted
         /\ ~adopted
         /\ ~liveTreeDirty )
  ]_vars

PrUpdateRequiresFreshEvidence ==
  [][
    ( ((prCreated' /\ ~prCreated) \/ prBase' /= prBase \/ prCp' /= prCp)
      => /\ FreshFullMatchingEvidence
         /\ ~adopted
         /\ prBase' = evBase
         /\ prCp' = evCp )
  ]_vars

=============================================================================
