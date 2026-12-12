---------------------- MODULE CoordinatorInboxScheduler ----------------------
EXTENDS Naturals

(*
 * AnyProjects Phase 3 Coordinator Durable Inbox, Turn Scheduler,
 * Autonomous Turn Runaway Guard, and Worker Finish Nudge Protocol Model.
 *
 * Reference specifications:
 * - docs/02-backend-and-data-spec.md §5 (coordinator_inbox & Turn Scheduler)
 * - docs/03-acp-mcp-protocol-spec.md §2.3 (Worker finish & 1x finish_nudge)
 *
 * Key properties verified:
 * 1. TypeOK: All state variables remain in their finite domains.
 * 2. SingleActiveCoordinatorTurn: At most one Coordinator turn runs at a time;
 *    user messages arriving during running_user are queued rather than overlapping.
 * 3. AutonomousTurnsBounded: Consecutive inbox-driven autonomous turns never exceed
 *    MaxAutonomousTurns; hitting the bound pauses auto-launch (autonomousPaused).
 * 4. NoLostDeliveredInboxOnCancel: Cancelling a running_system turn on user arrival
 *    never drops delivered inbox items — they are requeued to pending_wake and merged
 *    into the immediate user turn, and no inbox item vanishes before turn completion.
 * 5. WorkerNudgeAtMostOnce: A Worker that ends its turn without calling finish is
 *    nudged at most once (finish_nudge); failing again escalates to needs_input.
 * 6. PausedRequiresHumanToResume (temporal PROPERTY): While autonomousPaused holds,
 *    no autonomous system turn may start, and unpausing requires resetting the
 *    autonomous turn counter via human resume or a human user turn.
 *)

CONSTANT MaxAutonomousTurns

VARIABLES
  coordTurn,            \* "idle" | "running_user" | "running_system"
  activeCoordTurns,     \* 0..2: concurrent active Coordinator turn count
  inbox,                \* "none" | "pending_wake" | "pending_nowake" | "delivered"
  inboxUnacked,         \* BOOLEAN: TRUE while any inbox item has not yet completed a turn
  pendingUserInterrupt, \* BOOLEAN: TRUE after session/cancel awaiting immediate merged user turn
  queuedUserMsg,        \* BOOLEAN: TRUE when user message arrived during running_user
  autonomousTurns,      \* 0..(MaxAutonomousTurns + 1): consecutive autonomous system turns
  autonomousPaused,     \* BOOLEAN: TRUE when MaxAutonomousTurns reached and waiting for human
  workerStatus,         \* "running" | "nudged" | "completed" | "needs_input"
  workerNudges          \* 0..2: number of finish_nudge turns issued to Worker

vars == <<
  coordTurn, activeCoordTurns, inbox, inboxUnacked, pendingUserInterrupt,
  queuedUserMsg, autonomousTurns, autonomousPaused, workerStatus, workerNudges
>>

CoordTurns == {"idle", "running_user", "running_system"}
InboxStatuses == {"none", "pending_wake", "pending_nowake", "delivered"}
WorkerStatuses == {"running", "nudged", "completed", "needs_input"}

Init ==
  /\ coordTurn = "idle"
  /\ activeCoordTurns = 0
  /\ inbox = "none"
  /\ inboxUnacked = FALSE
  /\ pendingUserInterrupt = FALSE
  /\ queuedUserMsg = FALSE
  /\ autonomousTurns = 0
  /\ autonomousPaused = FALSE
  /\ workerStatus = "running"
  /\ workerNudges = 0

\* Non-waking notification (wakes = 0, e.g. /btw spawned) stored as pending only;
\* does not launch an autonomous turn on its own.
EnqueueNoWakeInbox ==
  /\ ~pendingUserInterrupt
  /\ inbox = "none"
  /\ inbox' = "pending_nowake"
  /\ inboxUnacked' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, pendingUserInterrupt, queuedUserMsg,
       autonomousTurns, autonomousPaused, workerStatus, workerNudges
     >>

\* Waking system/external notification (wakes = 1, e.g. subscription / reminder / another worker)
\* stored as pending_wake (batches with any pending_nowake item).
EnqueueWakeInbox ==
  /\ ~pendingUserInterrupt
  /\ inbox \in {"none", "pending_nowake"}
  /\ inbox' = "pending_wake"
  /\ inboxUnacked' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, pendingUserInterrupt, queuedUserMsg,
       autonomousTurns, autonomousPaused, workerStatus, workerNudges
     >>

\* Worker invokes required finish tool cleanly (either on initial turn or after 1x nudge),
\* recording terminal completion and posting a wakes = 1 inbox notification.
WorkerCallFinish ==
  /\ ~pendingUserInterrupt
  /\ workerStatus \in {"running", "nudged"}
  /\ inbox /= "delivered"
  /\ workerStatus' = "completed"
  /\ inbox' = "pending_wake"
  /\ inboxUnacked' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, pendingUserInterrupt, queuedUserMsg,
       autonomousTurns, autonomousPaused, workerNudges
     >>

\* Worker ends its initial turn without calling finish: server sends at most 1 finish_nudge turn.
WorkerNudgeForFinish ==
  /\ ~pendingUserInterrupt
  /\ workerStatus = "running"
  /\ workerNudges = 0
  /\ workerStatus' = "nudged"
  /\ workerNudges' = workerNudges + 1
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, inbox, inboxUnacked, pendingUserInterrupt,
       queuedUserMsg, autonomousTurns, autonomousPaused
     >>

\* Worker ends its finish_nudge turn still without calling finish: server does NOT nudge again
\* and escalates to needs_input, posting a wakes = 1 notification to Coordinator inbox.
WorkerEscalateNeedsInput ==
  /\ ~pendingUserInterrupt
  /\ workerStatus = "nudged"
  /\ workerNudges = 1
  /\ inbox /= "delivered"
  /\ workerStatus' = "needs_input"
  /\ inbox' = "pending_wake"
  /\ inboxUnacked' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, pendingUserInterrupt, queuedUserMsg,
       autonomousTurns, autonomousPaused, workerNudges
     >>

\* Scheduler debounces pending_wake inbox items and launches an autonomous system turn
\* while under MaxAutonomousTurns and not paused.
StartSystemTurn ==
  /\ coordTurn = "idle"
  /\ ~pendingUserInterrupt
  /\ ~autonomousPaused
  /\ inbox = "pending_wake"
  /\ autonomousTurns < MaxAutonomousTurns
  /\ coordTurn' = "running_system"
  /\ activeCoordTurns' = activeCoordTurns + 1
  /\ inbox' = "delivered"
  /\ autonomousTurns' = autonomousTurns + 1
  /\ UNCHANGED <<
       inboxUnacked, pendingUserInterrupt, queuedUserMsg,
       autonomousPaused, workerStatus, workerNudges
     >>

\* Runaway guard: when consecutive autonomous turns hit MaxAutonomousTurns and a
\* pending_wake notification awaits launch, pause autonomous scheduling and ask human.
PauseOnAutonomousLimit ==
  /\ coordTurn = "idle"
  /\ ~pendingUserInterrupt
  /\ ~autonomousPaused
  /\ inbox = "pending_wake"
  /\ autonomousTurns = MaxAutonomousTurns
  /\ autonomousPaused' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, inbox, inboxUnacked, pendingUserInterrupt,
       queuedUserMsg, autonomousTurns, workerStatus, workerNudges
     >>

\* Human approves continuing autonomous turns from UI confirmation prompt,
\* resetting consecutive autonomous turn counter and clearing pause.
HumanResumeAutonomous ==
  /\ coordTurn = "idle"
  /\ ~pendingUserInterrupt
  /\ autonomousPaused
  /\ autonomousTurns' = 0
  /\ autonomousPaused' = FALSE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, inbox, inboxUnacked, pendingUserInterrupt,
       queuedUserMsg, workerStatus, workerNudges
     >>

\* User sends a message while Coordinator is idle: immediately launches a user turn
\* without debounce, merging any pending inbox items and resetting autonomous counter/pause.
StartUserTurn ==
  /\ coordTurn = "idle"
  /\ ~pendingUserInterrupt
  /\ coordTurn' = "running_user"
  /\ activeCoordTurns' = activeCoordTurns + 1
  /\ inbox' = IF inbox \in {"pending_wake", "pending_nowake"} THEN "delivered" ELSE inbox
  /\ autonomousTurns' = 0
  /\ autonomousPaused' = FALSE
  /\ UNCHANGED <<
       inboxUnacked, pendingUserInterrupt, queuedUserMsg, workerStatus, workerNudges
     >>

\* User sends a message during running_system: issues session/cancel on the system turn
\* and requeues all delivered inbox items back to pending_wake for immediate merged launch.
CancelSystemTurnForUser ==
  /\ coordTurn = "running_system"
  /\ coordTurn' = "idle"
  /\ activeCoordTurns' = activeCoordTurns - 1
  /\ inbox' = IF inbox = "delivered" THEN "pending_wake" ELSE inbox
  /\ pendingUserInterrupt' = TRUE
  /\ UNCHANGED <<
       inboxUnacked, queuedUserMsg, autonomousTurns, autonomousPaused,
       workerStatus, workerNudges
     >>

\* Immediately after CancelSystemTurnForUser, Scheduler launches the merged user turn
\* with the requeued inbox items attached and resets the autonomous turn counter.
StartMergedUserTurn ==
  /\ coordTurn = "idle"
  /\ pendingUserInterrupt
  /\ coordTurn' = "running_user"
  /\ activeCoordTurns' = activeCoordTurns + 1
  /\ inbox' = IF inbox \in {"pending_wake", "pending_nowake"} THEN "delivered" ELSE inbox
  /\ pendingUserInterrupt' = FALSE
  /\ autonomousTurns' = 0
  /\ autonomousPaused' = FALSE
  /\ UNCHANGED <<
       inboxUnacked, queuedUserMsg, workerStatus, workerNudges
     >>

\* User sends another message while a user turn is already running: queued without
\* starting a second overlapping Coordinator turn.
QueueUserDuringUserTurn ==
  /\ coordTurn = "running_user"
  /\ ~queuedUserMsg
  /\ queuedUserMsg' = TRUE
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, inbox, inboxUnacked, pendingUserInterrupt,
       autonomousTurns, autonomousPaused, workerStatus, workerNudges
     >>

\* Active user turn finishes with a queued user message waiting: acknowledges any delivered
\* inbox items from the finished turn and immediately transitions into the queued user turn,
\* merging any newly pending inbox items.
CompleteAndStartQueuedUserTurn ==
  /\ coordTurn = "running_user"
  /\ queuedUserMsg
  /\ queuedUserMsg' = FALSE
  /\ inbox' =
       IF inbox = "delivered" THEN "none"
       ELSE IF inbox \in {"pending_wake", "pending_nowake"} THEN "delivered"
       ELSE "none"
  /\ inboxUnacked' = (inbox \in {"pending_wake", "pending_nowake"})
  /\ UNCHANGED <<
       coordTurn, activeCoordTurns, pendingUserInterrupt,
       autonomousTurns, autonomousPaused, workerStatus, workerNudges
     >>

\* Active Coordinator turn (user without queued follow-up, or system) completes cleanly:
\* clears delivered inbox items as acknowledged while preserving any newly queued pending items.
CompleteCoordTurn ==
  /\ coordTurn \in {"running_user", "running_system"}
  /\ ~queuedUserMsg
  /\ coordTurn' = "idle"
  /\ activeCoordTurns' = activeCoordTurns - 1
  /\ inbox' = IF inbox = "delivered" THEN "none" ELSE inbox
  /\ inboxUnacked' = IF inbox = "delivered" THEN FALSE ELSE inboxUnacked
  /\ UNCHANGED <<
       pendingUserInterrupt, queuedUserMsg, autonomousTurns, autonomousPaused,
       workerStatus, workerNudges
     >>

\* Terminal stuttering action: ONLY truly quiescent terminal states.
\* Never includes running turns, pending/delivered inbox, interrupt handoff,
\* autonomousPaused, or unfinished Worker states.
Done ==
  /\ coordTurn = "idle"
  /\ ~pendingUserInterrupt
  /\ ~queuedUserMsg
  /\ ~autonomousPaused
  /\ inbox = "none"
  /\ workerStatus \in {"completed", "needs_input"}
  /\ UNCHANGED vars

Next ==
  \/ EnqueueNoWakeInbox
  \/ EnqueueWakeInbox
  \/ WorkerCallFinish
  \/ WorkerNudgeForFinish
  \/ WorkerEscalateNeedsInput
  \/ StartSystemTurn
  \/ PauseOnAutonomousLimit
  \/ HumanResumeAutonomous
  \/ StartUserTurn
  \/ CancelSystemTurnForUser
  \/ StartMergedUserTurn
  \/ QueueUserDuringUserTurn
  \/ CompleteAndStartQueuedUserTurn
  \/ CompleteCoordTurn
  \/ Done

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ coordTurn \in CoordTurns
  /\ activeCoordTurns \in 0..2
  /\ inbox \in InboxStatuses
  /\ inboxUnacked \in BOOLEAN
  /\ pendingUserInterrupt \in BOOLEAN
  /\ queuedUserMsg \in BOOLEAN
  /\ autonomousTurns \in 0..(MaxAutonomousTurns + 1)
  /\ autonomousPaused \in BOOLEAN
  /\ workerStatus \in WorkerStatuses
  /\ workerNudges \in 0..2

SingleActiveCoordinatorTurn ==
  /\ activeCoordTurns <= 1
  /\ (coordTurn = "idle" <=> activeCoordTurns = 0)
  /\ (coordTurn \in {"running_user", "running_system"} <=> activeCoordTurns = 1)
  /\ (queuedUserMsg => coordTurn = "running_user")

AutonomousTurnsBounded ==
  /\ autonomousTurns <= MaxAutonomousTurns
  /\ (autonomousPaused =>
        /\ autonomousTurns = MaxAutonomousTurns
        /\ coordTurn = "idle"
        /\ inbox = "pending_wake"
        /\ ~pendingUserInterrupt)
  /\ (coordTurn = "running_system" => autonomousTurns >= 1 /\ ~autonomousPaused)
  /\ (coordTurn = "running_user" => autonomousTurns = 0 /\ ~autonomousPaused)

NoLostDeliveredInboxOnCancel ==
  /\ (inboxUnacked <=> inbox /= "none")
  /\ (inbox = "delivered" => coordTurn \in {"running_user", "running_system"})
  /\ (coordTurn = "running_system" => inbox = "delivered")
  /\ (pendingUserInterrupt => coordTurn = "idle" /\ inbox = "pending_wake")

WorkerNudgeAtMostOnce ==
  /\ workerNudges <= 1
  /\ (workerStatus = "running" => workerNudges = 0)
  /\ (workerStatus \in {"nudged", "needs_input"} => workerNudges = 1)

(* ==================== Temporal Action Property ==================== *)

PausedRequiresHumanToResume ==
  [][
    /\ (autonomousPaused => coordTurn' /= "running_system")
    /\ ((autonomousPaused /\ ~autonomousPaused') =>
          /\ autonomousTurns' = 0
          /\ coordTurn' /= "running_system")
    /\ ((coordTurn = "running_system" /\ coordTurn' = "idle" /\ pendingUserInterrupt') =>
          inbox' = "pending_wake")
    /\ (workerNudges' >= workerNudges)
  ]_vars

=============================================================================
