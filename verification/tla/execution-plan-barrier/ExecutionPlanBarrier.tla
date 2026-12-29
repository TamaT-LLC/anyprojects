----------------------- MODULE ExecutionPlanBarrier -----------------------
(*
 * AnyProjects Phase 7.5 Static Execution Plan & Verified Fan-In Barrier Model
 * (docs/05-evidence-and-decision-plane-spec.md §2.2, §4.1, §5.1, §5.4, §7.2, AC-753).
 *
 * Models a 3-stage static plan:
 *   contract -> parallel (impl1, impl2) -> audit
 *
 * Key invariants verified:
 * 1. DownstreamNeverStartsBeforeUpstreamStageVerified
 * 2. NonBlockedBranchesContinueDuringDecision
 * 3. RunningOrVerifyingCrashAndRejectionTransitionToBlocked
 * 4. BlockedNodeRecoversOrCancelsViaDecision
 * 5. AuditRejectWaitsForReverification
 * 6. NoDeadlock (TLC deadlock freedom with TerminalStutter on settled states)
 *)

EXTENDS Naturals, FiniteSets

Nodes == {"contract", "impl1", "impl2", "audit"}
PlanStatuses == {"awaiting_approval", "running", "blocked", "completed", "cancelled"}
NodeStatuses == {"pending", "running", "verifying", "verified", "blocked", "cancelled"}
AdoptDecisionStatuses == {"none", "pending", "superseded", "resolved"}

VARIABLES
  baton,
  implHeadChanged,          \* BOOLEAN: impl1 head differs from the rejected headTreeHash
  planStatus,               \* PlanStatuses
  nodeStatus,               \* [Nodes -> NodeStatuses]
  auditVerdictPending,      \* BOOLEAN: TRUE while audit awaits ReviewVerdictRecorded
  adoptDecisionStatus,      \* AdoptDecisionStatuses
  decisionPending,          \* BOOLEAN: TRUE while impl1 pauses for a non-global Decision
  supersededCancelInflight  \* BOOLEAN: TRUE while superseded audit TurnInterrupted drains

manual == <<
  implHeadChanged,
  nodeStatus, auditVerdictPending, adoptDecisionStatus,
  decisionPending, supersededCancelInflight
>>

vars == <<manual, planStatus, baton>>

\* INV-PLN-003 は単親の合成監査。手動 fan-in とは別の承認経路で検査する。
Heads == {"A","B","C"}
InitialBaton == [phase |-> "off", resetsRemaining |-> 1, deferredBase |-> FALSE,
                 sameSpec |-> TRUE, fuel |-> 2, head |-> "A", rejected |-> {},
                 inbox |-> FALSE, notify |-> FALSE, decision |-> "none"]

Init ==
  /\ baton = InitialBaton
  /\ implHeadChanged = FALSE
  /\ planStatus = "awaiting_approval"
  /\ nodeStatus = [
       contract |-> "pending",
       impl1    |-> "pending",
       impl2    |-> "pending",
       audit    |-> "pending"
     ]
  /\ auditVerdictPending = FALSE
  /\ adoptDecisionStatus = "none"
  /\ decisionPending = FALSE
  /\ supersededCancelInflight = FALSE

\* Approve plan + permission envelope once -> contract starts running.
ApprovePlan ==
  /\ baton.phase = "off"
  /\ planStatus = "awaiting_approval"
  /\ planStatus' = "running"
  /\ nodeStatus' = [nodeStatus EXCEPT !["contract"] = "running"]
  /\ UNCHANGED <<baton, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Turn completion enters independent verification for a stage node.
BeginVerify(n) ==
  /\ n \in {"contract", "impl1", "impl2"}
  /\ planStatus = "running"
  /\ nodeStatus[n] = "running"
  /\ (n = "impl1" => ~decisionPending)
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "verifying"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Contract verification passes (contract_partial) -> parallel impl1 & impl2 start.
ContractPass ==
  /\ planStatus = "running"
  /\ nodeStatus["contract"] = "verifying"
  /\ nodeStatus' = [
       nodeStatus EXCEPT
         !["contract"] = "verified",
         !["impl1"]    = "running",
         !["impl2"]    = "running"
     ]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Impl1 pauses for a scoped Decision(question) while sibling impl2 continues unblocked.
Impl1PauseForDecision ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "running"
  /\ ~decisionPending
  /\ decisionPending' = TRUE
  /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, supersededCancelInflight, implHeadChanged>>

\* Human resolves the scoped Decision for impl1 so impl1 can proceed to verification.
ResolveImpl1Decision ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "running"
  /\ decisionPending
  /\ decisionPending' = FALSE
  /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, supersededCancelInflight, implHeadChanged>>

\* A review request pauses the audit only. A failed repair can still block the plan.
AuditAwaitingFix ==
  /\ nodeStatus["audit"] = "blocked"
  /\ adoptDecisionStatus = "pending"

PlanBlockers ==
  {n \in Nodes : nodeStatus[n] = "blocked" /\ ~(n = "audit" /\ AuditAwaitingFix)}

\* First full_adoptable pass. The pass after a review request also restarts audit.
Impl1Pass ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "verifying"
  /\ ~AuditAwaitingFix
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "verified"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Impl2 passes full_adoptable verification independently (even while impl1 waits on Decision).
Impl2Pass ==
  /\ planStatus = "running"
  /\ nodeStatus["impl2"] = "verifying"
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl2"] = "verified"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Unexpected crash, TurnInterrupted, or verification approval rejection transitions node & plan to blocked.
NodeCrashOrReject(n) ==
  /\ n \in Nodes
  /\ planStatus = "running"
  /\ nodeStatus[n] \in {"running", "verifying"}
  /\ (n = "impl1" => ~decisionPending)
  /\ (n = "audit" => ~supersededCancelInflight)
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "blocked"]
  /\ planStatus' = "blocked"
  /\ auditVerdictPending' = IF n = "audit" THEN FALSE ELSE auditVerdictPending
  /\ UNCHANGED <<baton, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Human recovers blocked node back to running or verifying, restoring planStatus to running.
RecoverBlockedNode(n, targetState) ==
  /\ n \in Nodes
  /\ targetState \in {"running", "verifying"}
  /\ (n = "audit" => targetState = "running")
  /\ planStatus = "blocked"
  /\ n \in PlanBlockers
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = targetState]
  /\ planStatus' = IF PlanBlockers \ {n} # {} THEN "blocked" ELSE "running"
  /\ auditVerdictPending' = IF n = "audit" THEN TRUE ELSE auditVerdictPending
  /\ UNCHANGED <<baton, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Human cancels a blocked plan via Decision.
CancelBlockedPlan ==
  /\ baton.phase = "off"
  /\ planStatus = "blocked"
  /\ planStatus' = "cancelled"
  /\ nodeStatus' = [n \in Nodes |-> "cancelled"]
  /\ auditVerdictPending' = FALSE
  /\ decisionPending' = FALSE
  /\ supersededCancelInflight' = FALSE
  /\ implHeadChanged' = FALSE
  /\ UNCHANGED <<baton, adoptDecisionStatus>>

\* Audit starts ONLY after both parallel impl branches are verified.
StartAudit ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "verified"
  /\ nodeStatus["impl2"] = "verified"
  /\ nodeStatus["audit"] = "pending"
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "running"]
  /\ auditVerdictPending' = TRUE
  /\ UNCHANGED <<baton, planStatus, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* request_changes keeps the manual plan running and offers Steer implement worker.
AuditRequestChanges ==
  /\ planStatus = "running"
  /\ nodeStatus["audit"] = "running"
  /\ auditVerdictPending
  /\ ~supersededCancelInflight
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "blocked"]
  /\ auditVerdictPending' = FALSE
  /\ adoptDecisionStatus' = "pending"
  /\ UNCHANGED <<baton, planStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* The current reviewer can amend an approval until the adoption is settled.
AuditRequestChangesAfterApproval ==
  /\ planStatus = "completed"
  /\ nodeStatus["audit"] = "verified"
  /\ adoptDecisionStatus = "pending"
  /\ planStatus' = "running"
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "blocked"]
  /\ UNCHANGED <<baton, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* A human prompts impl1. BeginVerify("impl1") must run before the next audit.
SteerImplAfterAuditReject ==
  /\ planStatus = "running"
  /\ AuditAwaitingFix
  /\ nodeStatus["impl1"] = "verified"
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "running"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Steer alone does not imply a new head. Capture a change before BeginVerify.
EditRejectedImpl ==
  /\ planStatus = "running"
  /\ AuditAwaitingFix
  /\ nodeStatus["impl1"] = "running"
  /\ ~decisionPending
  /\ ~implHeadChanged
  /\ implHeadChanged' = TRUE
  /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* A base-only recheck can change mergedTreeHash but leaves headTreeHash intact.
BaseAdvanceWhileAwaitingFix ==
  /\ planStatus = "running"
  /\ AuditAwaitingFix
  /\ nodeStatus["impl1"] = "verified"
  /\ ~implHeadChanged
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "verifying"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

ReverifyUnchangedImpl ==
  /\ planStatus = "running"
  /\ AuditAwaitingFix
  /\ nodeStatus["impl1"] = "verifying"
  /\ ~implHeadChanged
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "verified"]
  /\ UNCHANGED <<baton, planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Abstract the new full_adoptable pass and successful fan-in into one step.
ReverifyImplAfterAuditReject ==
  /\ planStatus = "running"
  /\ AuditAwaitingFix
  /\ nodeStatus["impl1"] = "verifying"
  /\ nodeStatus["impl2"] = "verified"
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "verified", !["audit"] = "running"]
  /\ adoptDecisionStatus' = "superseded"
  /\ auditVerdictPending' = TRUE
  /\ implHeadChanged
  /\ implHeadChanged' = FALSE
  /\ UNCHANGED <<baton, planStatus, decisionPending, supersededCancelInflight>>

\* approve completes the plan and emits a pending adopt Decision.
AuditComplete ==
  /\ planStatus = "running"
  /\ nodeStatus["audit"] = "running"
  /\ auditVerdictPending
  /\ ~supersededCancelInflight
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "verified"]
  /\ auditVerdictPending' = FALSE
  /\ adoptDecisionStatus' = "pending"
  /\ planStatus' = "completed"
  /\ UNCHANGED <<baton, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Local base advances and impl1 auto-reverifies:
\* - If audit is running, cancel old audit turn with superseded_by_reverification & restart.
\* - If audit is verified with pending adopt Decision, supersede adopt & re-audit impl1.
BaseAdvanceReverifyImpl1 ==
  \/ /\ planStatus = "running"
     /\ nodeStatus["audit"] = "running"
     /\ ~supersededCancelInflight
     /\ supersededCancelInflight' = TRUE
     /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, implHeadChanged>>
  \/ /\ planStatus = "completed"
     /\ nodeStatus["audit"] = "verified"
     /\ adoptDecisionStatus = "pending"
     /\ ~supersededCancelInflight
     /\ adoptDecisionStatus' = "superseded"
     /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "running"]
     /\ auditVerdictPending' = TRUE
     /\ planStatus' = "running"
     /\ UNCHANGED <<baton, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Delayed TurnInterrupted from superseded audit turn drains harmlessly without blocking.
SupersededAuditTurnInterrupted ==
  /\ supersededCancelInflight
  /\ supersededCancelInflight' = FALSE
  /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, implHeadChanged>>

\* Human resolves the pending adopt Decision on the completed plan.
ResolveAdopt ==
  /\ planStatus = "completed"
  /\ adoptDecisionStatus = "pending"
  /\ ~supersededCancelInflight
  /\ adoptDecisionStatus' = "resolved"
  /\ UNCHANGED <<baton, planStatus, nodeStatus, auditVerdictPending, decisionPending, supersededCancelInflight, implHeadChanged>>

\* Terminal stuttering ONLY on settled completed or cancelled states.
TerminalStutter ==
  /\ planStatus \in {"completed", "cancelled"}
  /\ ~supersededCancelInflight
  /\ ~auditVerdictPending
  /\ ~decisionPending
  /\ (planStatus = "completed" => adoptDecisionStatus = "resolved")
  /\ UNCHANGED vars

ApproveReviewedPlan ==
  /\ planStatus = "awaiting_approval" /\ baton.phase = "off"
  /\ baton' = [baton EXCEPT !.phase = "audit"]
  /\ planStatus' = "running"
  /\ UNCHANGED manual

\* inbox は登録を表す。untrusted の自動起床は InboxScheduler が遮断する。
StopBaton(b) == [b EXCEPT !.phase = "blocked", !.sameSpec = TRUE,
                          !.decision = "repair_exhausted", !.notify = TRUE, !.inbox = TRUE,
                          !.deferredBase = FALSE]
AcceptBaton(b) == [b EXCEPT !.phase = "verified", !.decision = "adopt", !.notify = TRUE, !.inbox = TRUE]

IndependentReject ==
  /\ baton.phase = "audit"
  /\ LET rejected == [baton EXCEPT !.rejected = @ \cup {baton.head}, !.deferredBase = FALSE]
     IN baton' = IF baton.fuel = 0 THEN StopBaton(rejected)
                 ELSE [rejected EXCEPT !.fuel = @ - 1, !.phase = "repair"]
  /\ planStatus' = IF baton.fuel = 0 THEN "blocked" ELSE "running"
  /\ UNCHANGED manual

\* 人間が停止判断を解決しても却下済みの head は保持する。
HumanSteerResetBaton ==
  /\ planStatus = "blocked" /\ baton.decision = "repair_exhausted"
  /\ baton.resetsRemaining > 0
  /\ baton' = [baton EXCEPT !.phase = "steer", !.resetsRemaining = @ - 1, !.fuel = 2,
                            !.decision = "none", !.notify = FALSE, !.inbox = FALSE]
  /\ planStatus' = "running"
  /\ UNCHANGED manual

RepairVerified(h) ==
  /\ baton.phase \in {"repair","steer"}
  /\ LET passed == [baton EXCEPT !.head = h]
     IN baton' = IF h \in baton.rejected THEN StopBaton(passed)
                 ELSE [passed EXCEPT !.phase = "audit"]
  /\ planStatus' = IF h \in baton.rejected THEN "blocked" ELSE "running"
  /\ UNCHANGED manual

DeferBaseDuringAudit ==
  /\ baton.phase = "audit" /\ ~baton.deferredBase
  /\ baton' = [baton EXCEPT !.deferredBase = TRUE]
  /\ UNCHANGED <<manual, planStatus>>

IndependentApprove ==
  /\ baton.phase = "audit"
  /\ baton' = IF baton.deferredBase THEN [baton EXCEPT !.phase = "base", !.deferredBase = FALSE]
              ELSE AcceptBaton(baton)
  /\ planStatus' = IF baton.deferredBase THEN "running" ELSE "completed"
  /\ UNCHANGED manual

UnsafeOrInterrupted ==
  /\ baton.phase \in {"audit","repair","steer","base"}
  /\ baton' = StopBaton(baton)
  /\ planStatus' = "blocked"
  /\ UNCHANGED manual

AdvanceLocalBase(sameSpec) ==
  /\ baton.phase = "verified"
  /\ baton' = [baton EXCEPT !.phase = "base", !.sameSpec = sameSpec,
                            !.inbox = FALSE, !.notify = FALSE, !.decision = "none"]
  /\ UNCHANGED <<manual, planStatus>>

\* 初回承認直後の再検証では、完了通知をまだ送っていない。
BasePassed(h) ==
  /\ baton.phase = "base"
  /\ LET passed == [baton EXCEPT !.head = h, !.sameSpec = TRUE]
     IN baton' = IF h \in baton.rejected THEN StopBaton(passed)
                 ELSE IF h = baton.head /\ baton.sameSpec THEN [AcceptBaton(passed) EXCEPT !.inbox = (planStatus = "running")]
                 ELSE [passed EXCEPT !.phase = "audit"]
  /\ planStatus' = IF h \in baton.rejected THEN "blocked"
                   ELSE IF h = baton.head /\ baton.sameSpec THEN "completed" ELSE "running"
  /\ UNCHANGED manual

BatonSettled ==
  /\ baton.phase \in {"blocked","verified"}
  /\ UNCHANGED vars

Next ==
  \/ ApproveReviewedPlan
  \/ IndependentReject
  \/ HumanSteerResetBaton
  \/ \E h \in Heads : RepairVerified(h)
  \/ DeferBaseDuringAudit
  \/ IndependentApprove
  \/ UnsafeOrInterrupted
  \/ \E fresh \in BOOLEAN : AdvanceLocalBase(fresh)
  \/ \E h \in Heads : BasePassed(h)
  \/ BatonSettled
  \/ ApprovePlan
  \/ \E n \in {"contract", "impl1", "impl2"} : BeginVerify(n)
  \/ ContractPass
  \/ Impl1PauseForDecision
  \/ ResolveImpl1Decision
  \/ Impl1Pass
  \/ Impl2Pass
  \/ \E n \in Nodes : NodeCrashOrReject(n)
  \/ \E n \in Nodes, s \in {"running", "verifying"} : RecoverBlockedNode(n, s)
  \/ CancelBlockedPlan
  \/ StartAudit
  \/ AuditRequestChanges
  \/ AuditRequestChangesAfterApproval
  \/ SteerImplAfterAuditReject
  \/ EditRejectedImpl
  \/ BaseAdvanceWhileAwaitingFix
  \/ ReverifyUnchangedImpl
  \/ ReverifyImplAfterAuditReject
  \/ AuditComplete
  \/ BaseAdvanceReverifyImpl1
  \/ SupersededAuditTurnInterrupted
  \/ ResolveAdopt
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
  /\ implHeadChanged \in BOOLEAN
  /\ planStatus \in PlanStatuses
  /\ nodeStatus \in [Nodes -> NodeStatuses]
  /\ auditVerdictPending \in BOOLEAN
  /\ adoptDecisionStatus \in AdoptDecisionStatuses
  /\ decisionPending \in BOOLEAN
  /\ supersededCancelInflight \in BOOLEAN

\* §7.2 Invariant 1: Downstream nodes never start before upstream stage is verified.
DownstreamNeverStartsBeforeUpstreamStageVerified ==
  /\ (planStatus = "awaiting_approval" =>
        \A n \in Nodes : nodeStatus[n] = "pending")
  /\ (nodeStatus["contract"] /= "verified" =>
        /\ nodeStatus["impl1"] \in {"pending", "cancelled"}
        /\ nodeStatus["impl2"] \in {"pending", "cancelled"})
  /\ ((nodeStatus["impl1"] /= "verified" \/ nodeStatus["impl2"] /= "verified") =>
        nodeStatus["audit"] \in {"pending", "cancelled"} \/ AuditAwaitingFix)

\* §7.2 Invariant 2: Non-blocked sibling branch continues running/verifying/verified
\* during a scoped Decision on impl1.
NonBlockedBranchesContinueDuringDecision ==
  decisionPending =>
    /\ nodeStatus["impl1"] = "running"
    /\ (nodeStatus["impl2"] /= "blocked" =>
          /\ planStatus = "running"
          /\ nodeStatus["impl2"] \in {"running", "verifying", "verified"})

\* §7.2 Invariant 3: Node crash or verification rejection transitions node & plan to blocked.
RunningOrVerifyingCrashAndRejectionTransitionToBlocked ==
  (PlanBlockers # {} \/ baton.phase = "blocked") <=> (planStatus = "blocked")

\* §7.2 Invariant 4: Blocked plan recovers to running or cancels cleanly via Decision.
BlockedNodeRecoversOrCancelsViaDecision ==
  /\ (planStatus = "running" =>
        /\ PlanBlockers = {}
        /\ \A n \in Nodes : nodeStatus[n] /= "cancelled")
  /\ (planStatus = "cancelled" =>
        /\ \A n \in Nodes : nodeStatus[n] = "cancelled"
        /\ ~auditVerdictPending
        /\ ~decisionPending
        /\ ~supersededCancelInflight)
  /\ (planStatus = "completed" /\ baton.phase = "off" =>
        /\ \A n \in Nodes : nodeStatus[n] = "verified"
        /\ ~auditVerdictPending
        /\ ~decisionPending
        /\ ~supersededCancelInflight)

\* Only a rejected audit may wait for a fix while the plan keeps running.
AuditRejectWaitsForReverification ==
  /\ (implHeadChanged => AuditAwaitingFix /\ nodeStatus["impl1"] /= "verified")
  /\ (planStatus = "running" /\ adoptDecisionStatus = "pending" => AuditAwaitingFix)
  /\ (AuditAwaitingFix =>
        /\ nodeStatus["impl2"] = "verified"
        /\ ~auditVerdictPending
        /\ ~supersededCancelInflight)
  /\ (auditVerdictPending <=> nodeStatus["audit"] = "running")

ReviewBatonSafety ==
  /\ (baton.phase # "off" => \A n \in Nodes : nodeStatus[n] = "pending")
  /\ baton.fuel \in 0..2 /\ baton.rejected \subseteq Heads /\ baton.head \in Heads
  /\ (baton.phase \in {"audit","verified"} => baton.head \notin baton.rejected)
  /\ (baton.phase = "repair" => baton.head \in baton.rejected)
  /\ baton.resetsRemaining \in 0..1
  /\ (baton.resetsRemaining = 1 /\ baton.phase # "blocked" => baton.fuel + Cardinality(baton.rejected) = 2)
  /\ (baton.phase \in {"audit","repair","steer"} => planStatus = "running")
  /\ (baton.phase = "base" => planStatus \in {"running","completed"})
  /\ (baton.phase = "verified" => planStatus = "completed")
  /\ (baton.phase = "blocked" => planStatus = "blocked" /\ baton.inbox)
  /\ (baton.inbox => baton.notify)
  /\ (baton.deferredBase => baton.phase = "audit")
  /\ (baton.notify <=> baton.phase \in {"verified","blocked"})
  /\ (baton.decision = "adopt" <=> baton.phase = "verified")
  /\ (baton.decision = "repair_exhausted" <=> baton.phase = "blocked")
  /\ baton.decision \in {"none","adopt","repair_exhausted"}

ReviewBatonTransitions ==
  [][
    /\ (baton'.phase = "repair" => baton.phase = "audit" /\ baton'.fuel + 1 = baton.fuel)
    /\ (baton'.fuel > baton.fuel => HumanSteerResetBaton)
    /\ (baton'.phase \notin {"repair","steer"} => baton'.fuel = baton.fuel)
    /\ (baton'.phase = "steer" => HumanSteerResetBaton)
    /\ (baton'.resetsRemaining # baton.resetsRemaining => HumanSteerResetBaton)
    /\ baton.rejected \subseteq baton'.rejected
    /\ (baton.phase \in {"repair","steer"} /\ baton'.head \in baton.rejected => baton'.phase = "blocked")
    /\ (baton.phase = "base" /\ baton'.phase # "blocked" =>
          /\ baton'.head \notin baton.rejected
          /\ (baton'.phase = "verified" <=> (baton'.head = baton.head /\ baton.sameSpec)))
    /\ (baton.phase = "audit" /\ baton.fuel = 0 => baton'.phase # "repair")
    /\ (baton.deferredBase => baton'.phase \in {"base","repair","blocked"})
    /\ (baton.phase = "base" /\ baton'.phase = "verified" => baton'.inbox = (planStatus = "running"))
  ]_vars

(* ==================== Temporal Transition Properties ==================== *)

CrashOrRejectTransitionValid ==
  [][
    \A n \in Nodes :
      (nodeStatus[n] /= "blocked" /\ nodeStatus'[n] = "blocked") =>
        \/ /\ planStatus = "running"
           /\ nodeStatus[n] \in {"running", "verifying"}
           /\ planStatus' = "blocked"
        \/ /\ n = "audit"
           /\ planStatus' = "running"
           /\ AuditAwaitingFix'
           /\ \/ (planStatus = "running" /\ nodeStatus[n] = "running" /\ auditVerdictPending)
              \/ (planStatus = "completed" /\ nodeStatus[n] = "verified" /\ adoptDecisionStatus = "pending")
  ]_vars

AuditRestartRequiresVerifiedFix ==
  [][
    (AuditAwaitingFix /\ ~AuditAwaitingFix') =>
      \/ /\ planStatus = "running"
         /\ nodeStatus["impl1"] = "verifying"
         /\ implHeadChanged
         /\ nodeStatus'["impl1"] = "verified"
         /\ nodeStatus'["audit"] = "running"
         /\ adoptDecisionStatus' = "superseded"
      \/ (planStatus = "blocked" /\ planStatus' = "cancelled")
  ]_vars

BlockedExitsOnlyViaRecoveryOrCancel ==
  [][
    (planStatus = "blocked" /\ planStatus' /= "blocked") =>
      \/ HumanSteerResetBaton
      \/ (planStatus' = "running" /\
            \E n \in Nodes : nodeStatus[n] = "blocked" /\ nodeStatus'[n] \in {"running", "verifying"})
      \/ (planStatus' = "cancelled" /\ \A n \in Nodes : nodeStatus'[n] = "cancelled")
  ]_vars

=============================================================================
