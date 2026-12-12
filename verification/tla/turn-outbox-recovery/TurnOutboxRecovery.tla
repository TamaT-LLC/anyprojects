------------------------- MODULE TurnOutboxRecovery -------------------------
EXTENDS Naturals

(*
 * AnyProjects Phase 1 Turn + At-Most-Once START_TURN Outbox + Async Permission
 * + Arbitrary Daemon Crash & 7-Step Startup Recovery Model.
 *
 * Reference implementation:
 * - apps/server/src/orchestrator/state-machine.ts
 * - apps/server/src/orchestrator/recovery.ts
 * - apps/server/src/db/main-db.ts (listInflightTurns / abandonProcessingAtMostOnceOutbox)
 * - apps/server/src/runtime/session-manager.ts
 *
 * Key properties verified:
 * 1. AtMostOncePromptDispatch: ACP session/prompt is invoked at most once per turn.
 * 2. NoOrphanRunningAfterRecovery: After 7-step recovery completes (including crash
 *    between requested and dispatched — issue #15), no active turn or unprocessed
 *    at-most-once outbox row survives.
 * 3. NoPendingPermissionAfterTerminalOrRecovery: No pending permission remains once
 *    a turn reaches a terminal state or after recovery Step 5-7 completes.
 * 4. OutboxTurnConsistent: START_TURN outbox status always matches turn lifecycle.
 * 5. TerminalTurnIrreversible (temporal PROPERTY): completed / failed / interrupted
 *    turns never transition again and prompt dispatch count is monotonic.
 *)

VARIABLES
  turnStatus,        \* "none" | "requested" | "dispatched" | "streaming" | "completed" | "failed" | "interrupted"
  outboxStatus,      \* "none" | "pending" | "processing" | "done" | "failed" | "abandoned"
  promptDispatches,  \* 0..2: number of ACP session/prompt invocations for this turn
  permStatus,        \* "none" | "pending" | "approved" | "denied" | "cancelled" | "expired"
  daemonState,       \* "running" | "crashed" | "recovering"
  recovered          \* BOOLEAN: TRUE once 7-step startup recovery has completed

vars == <<turnStatus, outboxStatus, promptDispatches, permStatus, daemonState, recovered>>

ActiveTurns == {"requested", "dispatched", "streaming"}
TerminalTurns == {"completed", "failed", "interrupted"}
TurnStatuses == {"none"} \cup ActiveTurns \cup TerminalTurns
OutboxStatuses == {"none", "pending", "processing", "done", "failed", "abandoned"}
PermStatuses == {"none", "pending", "approved", "denied", "cancelled", "expired"}
DaemonStates == {"running", "crashed", "recovering"}

Init ==
  /\ turnStatus = "none"
  /\ outboxStatus = "none"
  /\ promptDispatches = 0
  /\ permStatus = "none"
  /\ daemonState = "running"
  /\ recovered = FALSE

\* User sends prompt: Pure Orchestrator atomically records TurnRequested and
\* enqueues strictly at-most-once START_TURN outbox row in status "pending".
SendPrompt ==
  /\ daemonState = "running"
  /\ turnStatus = "none"
  /\ outboxStatus = "none"
  /\ turnStatus' = "requested"
  /\ outboxStatus' = "pending"
  /\ UNCHANGED <<promptDispatches, permStatus, daemonState, recovered>>

\* SessionManager claims the at-most-once START_TURN outbox row ("processing")
\* and prepares pre-turn checkpoint / ACP session prior to DispatchTurn.
ClaimStartTurnOutbox ==
  /\ daemonState = "running"
  /\ turnStatus = "requested"
  /\ outboxStatus = "pending"
  /\ outboxStatus' = "processing"
  /\ UNCHANGED <<turnStatus, promptDispatches, permStatus, daemonState, recovered>>

\* SessionManager commits DispatchTurn (requested -> dispatched) and invokes
\* ACP session/prompt once.
DispatchTurn ==
  /\ daemonState = "running"
  /\ turnStatus = "requested"
  /\ outboxStatus = "processing"
  /\ turnStatus' = "dispatched"
  /\ promptDispatches' = promptDispatches + 1
  /\ UNCHANGED <<outboxStatus, permStatus, daemonState, recovered>>

\* First ACP TextDelta / ToolCallStarted commits TurnStreaming.
StartStreaming ==
  /\ daemonState = "running"
  /\ turnStatus = "dispatched"
  /\ outboxStatus = "processing"
  /\ turnStatus' = "streaming"
  /\ UNCHANGED <<outboxStatus, promptDispatches, permStatus, daemonState, recovered>>

\* ACP agent emits an async request_permission during an active dispatched/streaming turn.
RequestPermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ permStatus = "none"
  /\ permStatus' = "pending"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, daemonState, recovered>>

\* User approves pending permission; turn resumes.
ApprovePermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ permStatus = "pending"
  /\ permStatus' = "approved"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, daemonState, recovered>>

\* User denies pending permission; turn continues with denial result.
DenyPermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ permStatus = "pending"
  /\ permStatus' = "denied"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, daemonState, recovered>>

\* ACP prompt completes cleanly (precondition: no pending permission remains).
CompleteTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ outboxStatus = "processing"
  /\ permStatus /= "pending"
  /\ turnStatus' = "completed"
  /\ outboxStatus' = "done"
  /\ UNCHANGED <<promptDispatches, permStatus, daemonState, recovered>>

\* Engine spawn/init/prompt failure commits FailTurn, cancels any pending permission,
\* and marks outbox "failed".
FailTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ outboxStatus = "processing"
  /\ turnStatus' = "failed"
  /\ outboxStatus' = "failed"
  /\ permStatus' = IF permStatus = "pending" THEN "cancelled" ELSE permStatus
  /\ UNCHANGED <<promptDispatches, daemonState, recovered>>

\* Explicit user CancelTurn interrupts active turn, cancels pending permission,
\* and marks outbox "abandoned" (if before DispatchTurn) or "done" (if after DispatchTurn).
CancelTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ turnStatus' = "interrupted"
  /\ outboxStatus' = IF turnStatus = "requested" THEN "abandoned" ELSE "done"
  /\ permStatus' = IF permStatus = "pending" THEN "cancelled" ELSE permStatus
  /\ UNCHANGED <<promptDispatches, daemonState, recovered>>

\* Arbitrary SIGKILL / daemon crash at any active turn phase, including the
\* issue #15 window between requested (pending/processing outbox) and dispatched.
DaemonCrash ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ daemonState' = "crashed"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, permStatus, recovered>>

\* Startup Recovery Steps 1-4:
\* Acquire flock, reap orphan process groups, prune git locks, interrupt ALL
\* requested/dispatched/streaming turns (never re-sent), and abandon pending/processing
\* at-most-once START_TURN outbox rows.
RecoveryStep4InterruptAndAbandon ==
  /\ daemonState = "crashed"
  /\ turnStatus' = IF turnStatus \in ActiveTurns THEN "interrupted" ELSE turnStatus
  /\ outboxStatus' = IF outboxStatus \in {"pending", "processing"} THEN "abandoned" ELSE outboxStatus
  /\ daemonState' = "recovering"
  /\ UNCHANGED <<promptDispatches, permStatus, recovered>>

\* Startup Recovery Steps 5-7:
\* Expire all pending permissions (PermissionExpired), evaluate Crash-Loop Safe Mode
\* & idempotent-only outbox resume, and start control.sock / WS listeners.
RecoveryStep5to7ExpireAndListen ==
  /\ daemonState = "recovering"
  /\ permStatus' = IF permStatus = "pending" THEN "expired" ELSE permStatus
  /\ daemonState' = "running"
  /\ recovered' = TRUE
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches>>

\* Terminal stuttering action (ONLY truly terminal states when daemon is running).
Done ==
  /\ daemonState = "running"
  /\ turnStatus \in TerminalTurns
  /\ UNCHANGED vars

Next ==
  \/ SendPrompt
  \/ ClaimStartTurnOutbox
  \/ DispatchTurn
  \/ StartStreaming
  \/ RequestPermission
  \/ ApprovePermission
  \/ DenyPermission
  \/ CompleteTurn
  \/ FailTurn
  \/ CancelTurn
  \/ DaemonCrash
  \/ RecoveryStep4InterruptAndAbandon
  \/ RecoveryStep5to7ExpireAndListen
  \/ Done

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ turnStatus \in TurnStatuses
  /\ outboxStatus \in OutboxStatuses
  /\ promptDispatches \in 0..2
  /\ permStatus \in PermStatuses
  /\ daemonState \in DaemonStates
  /\ recovered \in BOOLEAN

AtMostOncePromptDispatch ==
  /\ promptDispatches <= 1
  /\ (turnStatus \in {"none", "requested"} => promptDispatches = 0)
  /\ (turnStatus \in {"dispatched", "streaming", "completed"} => promptDispatches = 1)

NoOrphanRunningAfterRecovery ==
  (recovered /\ daemonState = "running") =>
    /\ turnStatus \notin ActiveTurns
    /\ outboxStatus \notin {"pending", "processing"}

NoPendingPermissionAfterTerminalOrRecovery ==
  (daemonState = "running" /\ (turnStatus \in TerminalTurns \/ recovered)) =>
    permStatus /= "pending"

OutboxTurnConsistent ==
  /\ (turnStatus = "none" <=> outboxStatus = "none")
  /\ (turnStatus = "requested" => outboxStatus \in {"pending", "processing"})
  /\ (turnStatus \in {"dispatched", "streaming"} => outboxStatus = "processing")
  /\ (turnStatus = "completed" => outboxStatus = "done")
  /\ (turnStatus = "failed" => outboxStatus = "failed")
  /\ (turnStatus = "interrupted" => outboxStatus \in {"abandoned", "done"})
  /\ ((recovered /\ daemonState = "running") => outboxStatus = "abandoned")

(* ==================== Temporal Action Property ==================== *)

TerminalTurnIrreversible ==
  [][
    /\ (turnStatus \in TerminalTurns => turnStatus' = turnStatus)
    /\ (promptDispatches' >= promptDispatches)
  ]_vars

=============================================================================
