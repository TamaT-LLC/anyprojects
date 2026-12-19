------------------------- MODULE TurnOutboxRecovery -------------------------
EXTENDS Naturals

(*
 * AnyProjects Turn + At-Most-Once START_TURN Outbox + Async Permission & Form Elicitation
 * + Prompt-Settlement Checkpoint Window + Live RuntimeInterruptTurn
 * + Arbitrary Daemon Crash & 7-Step Startup Recovery Model.
 *
 * Reference implementation:
 * - packages/acp-adapters/src/session-client.ts (closePendingElicitationsForPrompt)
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
 * 3. NoPendingPermissionAfterTerminalOrRecovery: No pending permission or form
 *    elicitation remains once a turn reaches a terminal state (including live
 *    RuntimeInterruptTurn) or after recovery Step 5-7 completes.
 * 4. NoPendingElicitationDuringCheckpoint: Once ACP session/prompt settles
 *    (checkpoint creation window prior to CompleteTurn), all pending sync/async
 *    elicitations are already closed.
 * 5. OutboxTurnConsistent: START_TURN outbox status always matches turn lifecycle.
 * 6. TerminalTurnIrreversible (temporal PROPERTY): completed / failed / interrupted
 *    turns never transition again, prompt dispatch count is monotonic, and no
 *    elicitation can transition to "accepted" after session/prompt settles.
 *)

VARIABLES
  turnStatus,        \* "none" | "requested" | "dispatched" | "streaming" | "completed" | "failed" | "interrupted"
  outboxStatus,      \* "none" | "pending" | "processing" | "done" | "failed" | "abandoned"
  promptDispatches,  \* 0..2: number of ACP session/prompt invocations for this turn
  promptSettled,     \* BOOLEAN: TRUE once ACP session/prompt RPC response arrives (checkpoint window)
  permStatus,        \* "none" | "pending" | "approved" | "denied" | "cancelled" | "expired"
  elicitStatus,      \* "none" | "pending_sync" | "pending_async" | "accepted" | "declined" | "cancelled" | "expired"
  daemonState,       \* "running" | "crashed" | "recovering"
  recovered          \* BOOLEAN: TRUE once 7-step startup recovery has completed

vars == <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, elicitStatus, daemonState, recovered>>

ActiveTurns == {"requested", "dispatched", "streaming"}
TerminalTurns == {"completed", "failed", "interrupted"}
TurnStatuses == {"none"} \cup ActiveTurns \cup TerminalTurns
OutboxStatuses == {"none", "pending", "processing", "done", "failed", "abandoned"}
PermStatuses == {"none", "pending", "approved", "denied", "cancelled", "expired"}
PendingElicitations == {"pending_sync", "pending_async"}
ElicitStatuses == {"none", "accepted", "declined", "cancelled", "expired"} \cup PendingElicitations
DaemonStates == {"running", "crashed", "recovering"}

Init ==
  /\ turnStatus = "none"
  /\ outboxStatus = "none"
  /\ promptDispatches = 0
  /\ promptSettled = FALSE
  /\ permStatus = "none"
  /\ elicitStatus = "none"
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
  /\ UNCHANGED <<promptDispatches, promptSettled, permStatus, elicitStatus, daemonState, recovered>>

\* SessionManager claims the at-most-once START_TURN outbox row ("processing")
\* and prepares pre-turn checkpoint / ACP session prior to DispatchTurn.
ClaimStartTurnOutbox ==
  /\ daemonState = "running"
  /\ turnStatus = "requested"
  /\ outboxStatus = "pending"
  /\ outboxStatus' = "processing"
  /\ UNCHANGED <<turnStatus, promptDispatches, promptSettled, permStatus, elicitStatus, daemonState, recovered>>

\* SessionManager commits DispatchTurn (requested -> dispatched) and invokes
\* ACP session/prompt once.
DispatchTurn ==
  /\ daemonState = "running"
  /\ turnStatus = "requested"
  /\ outboxStatus = "processing"
  /\ turnStatus' = "dispatched"
  /\ promptDispatches' = promptDispatches + 1
  /\ promptSettled' = FALSE
  /\ UNCHANGED <<outboxStatus, permStatus, elicitStatus, daemonState, recovered>>

\* First ACP TextDelta / ToolCallStarted commits TurnStreaming.
StartStreaming ==
  /\ daemonState = "running"
  /\ turnStatus = "dispatched"
  /\ outboxStatus = "processing"
  /\ \neg promptSettled
  /\ turnStatus' = "streaming"
  /\ UNCHANGED <<outboxStatus, promptDispatches, promptSettled, permStatus, elicitStatus, daemonState, recovered>>

\* ACP agent emits an async request_permission during an active dispatched/streaming turn.
RequestPermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ permStatus = "none"
  /\ permStatus' = "pending"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, elicitStatus, daemonState, recovered>>

\* User approves pending permission; turn resumes.
ApprovePermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ permStatus = "pending"
  /\ permStatus' = "approved"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, elicitStatus, daemonState, recovered>>

\* User denies pending permission; turn continues with denial result.
DenyPermission ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ permStatus = "pending"
  /\ permStatus' = "denied"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, elicitStatus, daemonState, recovered>>

\* ACP agent emits synchronous elicitation/create (e.g. Claude AskUserQuestion / Codex request_user_input).
RequestSyncElicitation ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ elicitStatus = "none"
  /\ elicitStatus' = "pending_sync"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* ACP agent emits asynchronous elicitation/create (e.g. Codex request_user_input_async).
RequestAsyncElicitation ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ elicitStatus = "none"
  /\ elicitStatus' = "pending_async"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* User submits valid form answers while prompt is still open on ACP session.
AcceptElicitation ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ elicitStatus \in PendingElicitations
  /\ elicitStatus' = "accepted"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* User skips/declines pending form elicitation.
DeclineElicitation ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ elicitStatus \in PendingElicitations
  /\ elicitStatus' = "declined"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* Agent sends $/cancel_request or autoResolutionMs expires before prompt settles.
CancelPendingElicitation ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ \neg promptSettled
  /\ elicitStatus \in PendingElicitations
  /\ elicitStatus' = "cancelled"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* ACP session/prompt JSON-RPC response arrives (entering server Git checkpoint window).
\* Preconditions: no pending permission and no pending_sync elicitation remain.
\* Synchronously closes any lingering pending_async elicitation to "cancelled".
SettlePromptRpc ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ outboxStatus = "processing"
  /\ \neg promptSettled
  /\ permStatus /= "pending"
  /\ elicitStatus /= "pending_sync"
  /\ promptSettled' = TRUE
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "cancelled" ELSE elicitStatus
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, permStatus, daemonState, recovered>>

\* Server finishes post-turn checkpointing and commits CompleteTurn.
CompleteTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in {"dispatched", "streaming"}
  /\ outboxStatus = "processing"
  /\ promptSettled = TRUE
  /\ permStatus /= "pending"
  /\ turnStatus' = "completed"
  /\ outboxStatus' = "done"
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "cancelled" ELSE elicitStatus
  /\ UNCHANGED <<promptDispatches, promptSettled, permStatus, daemonState, recovered>>

\* Engine spawn/init/prompt failure commits FailTurn, cancels any pending permission
\* or elicitation, and marks outbox "failed".
FailTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ outboxStatus = "processing"
  /\ turnStatus' = "failed"
  /\ outboxStatus' = "failed"
  /\ permStatus' = IF permStatus = "pending" THEN "cancelled" ELSE permStatus
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "cancelled" ELSE elicitStatus
  /\ UNCHANGED <<promptDispatches, promptSettled, daemonState, recovered>>

\* Explicit user CancelTurn interrupts active turn, cancels pending permission & elicitation,
\* and marks outbox "abandoned" (if before DispatchTurn) or "done" (if after DispatchTurn).
CancelTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ turnStatus' = "interrupted"
  /\ outboxStatus' = IF turnStatus = "requested" THEN "abandoned" ELSE "done"
  /\ permStatus' = IF permStatus = "pending" THEN "cancelled" ELSE permStatus
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "cancelled" ELSE elicitStatus
  /\ UNCHANGED <<promptDispatches, promptSettled, daemonState, recovered>>

\* Live runtime InterruptTurn (reason /= "daemon_restarted", e.g. graceful_shutdown / worktree_removed)
\* cancels pending permissions & elicitations in the same transaction without waiting for Crash Recovery Step 5.
RuntimeInterruptTurn ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ turnStatus' = "interrupted"
  /\ outboxStatus' = IF turnStatus = "requested" THEN "abandoned" ELSE "done"
  /\ permStatus' = IF permStatus = "pending" THEN "cancelled" ELSE permStatus
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "cancelled" ELSE elicitStatus
  /\ UNCHANGED <<promptDispatches, promptSettled, daemonState, recovered>>

\* Arbitrary SIGKILL / daemon crash at any active turn phase, including the
\* issue #15 window between requested (pending/processing outbox) and dispatched,
\* or during the post-prompt checkpoint window.
DaemonCrash ==
  /\ daemonState = "running"
  /\ turnStatus \in ActiveTurns
  /\ daemonState' = "crashed"
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled, permStatus, elicitStatus, recovered>>

\* Startup Recovery Steps 1-4:
\* Acquire flock, reap orphan process groups, prune git locks, interrupt ALL
\* requested/dispatched/streaming turns with reason = "daemon_restarted" (never re-sent),
\* and abandon pending/processing at-most-once START_TURN outbox rows.
RecoveryStep4InterruptAndAbandon ==
  /\ daemonState = "crashed"
  /\ turnStatus' = IF turnStatus \in ActiveTurns THEN "interrupted" ELSE turnStatus
  /\ outboxStatus' = IF outboxStatus \in {"pending", "processing"} THEN "abandoned" ELSE outboxStatus
  /\ daemonState' = "recovering"
  /\ UNCHANGED <<promptDispatches, promptSettled, permStatus, elicitStatus, recovered>>

\* Startup Recovery Steps 5-7:
\* Expire all pending permissions (PermissionExpired) and pending elicitations (ElicitationExpired),
\* evaluate Crash-Loop Safe Mode & idempotent-only outbox resume, and start listeners.
RecoveryStep5to7ExpireAndListen ==
  /\ daemonState = "recovering"
  /\ permStatus' = IF permStatus = "pending" THEN "expired" ELSE permStatus
  /\ elicitStatus' = IF elicitStatus \in PendingElicitations THEN "expired" ELSE elicitStatus
  /\ daemonState' = "running"
  /\ recovered' = TRUE
  /\ UNCHANGED <<turnStatus, outboxStatus, promptDispatches, promptSettled>>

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
  \/ RequestSyncElicitation
  \/ RequestAsyncElicitation
  \/ AcceptElicitation
  \/ DeclineElicitation
  \/ CancelPendingElicitation
  \/ SettlePromptRpc
  \/ CompleteTurn
  \/ FailTurn
  \/ CancelTurn
  \/ RuntimeInterruptTurn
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
  /\ promptSettled \in BOOLEAN
  /\ permStatus \in PermStatuses
  /\ elicitStatus \in ElicitStatuses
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
    /\ permStatus /= "pending"
    /\ elicitStatus \notin PendingElicitations

NoPendingElicitationDuringCheckpoint ==
  (daemonState = "running" /\ promptSettled) =>
    elicitStatus \notin PendingElicitations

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
    /\ ((promptSettled /\ elicitStatus /= "accepted") => elicitStatus' /= "accepted")
  ]_vars

=============================================================================
