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
 * 5. NoDeadlock (TLC deadlock freedom with TerminalStutter on settled states)
 *)

Nodes == {"contract", "impl1", "impl2", "audit"}
PlanStatuses == {"awaiting_approval", "running", "blocked", "completed", "cancelled"}
NodeStatuses == {"pending", "running", "verifying", "verified", "blocked", "cancelled"}
AdoptDecisionStatuses == {"none", "pending", "superseded", "resolved"}

VARIABLES
  planStatus,               \* PlanStatuses
  nodeStatus,               \* [Nodes -> NodeStatuses]
  auditVerdictPending,      \* BOOLEAN: TRUE while audit awaits ReviewVerdictRecorded
  adoptDecisionStatus,      \* AdoptDecisionStatuses
  decisionPending,          \* BOOLEAN: TRUE while impl1 pauses for a non-global Decision
  supersededCancelInflight  \* BOOLEAN: TRUE while superseded audit TurnInterrupted drains

vars == <<
  planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus,
  decisionPending, supersededCancelInflight
>>

Init ==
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
  /\ planStatus = "awaiting_approval"
  /\ planStatus' = "running"
  /\ nodeStatus' = [nodeStatus EXCEPT !["contract"] = "running"]
  /\ UNCHANGED <<auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Turn completion enters independent verification for a stage node.
BeginVerify(n) ==
  /\ n \in {"contract", "impl1", "impl2"}
  /\ planStatus = "running"
  /\ nodeStatus[n] = "running"
  /\ (n = "impl1" => ~decisionPending)
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = "verifying"]
  /\ UNCHANGED <<planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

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
  /\ UNCHANGED <<planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Impl1 pauses for a scoped Decision(question) while sibling impl2 continues unblocked.
Impl1PauseForDecision ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "running"
  /\ ~decisionPending
  /\ decisionPending' = TRUE
  /\ UNCHANGED <<planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, supersededCancelInflight>>

\* Human resolves the scoped Decision for impl1 so impl1 can proceed to verification.
ResolveImpl1Decision ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "running"
  /\ decisionPending
  /\ decisionPending' = FALSE
  /\ UNCHANGED <<planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, supersededCancelInflight>>

\* Impl1 passes full_adoptable verification.
Impl1Pass ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "verifying"
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl1"] = "verified"]
  /\ UNCHANGED <<planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Impl2 passes full_adoptable verification independently (even while impl1 waits on Decision).
Impl2Pass ==
  /\ planStatus = "running"
  /\ nodeStatus["impl2"] = "verifying"
  /\ nodeStatus' = [nodeStatus EXCEPT !["impl2"] = "verified"]
  /\ UNCHANGED <<planStatus, auditVerdictPending, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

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
  /\ UNCHANGED <<adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Human recovers blocked node back to running or verifying, restoring planStatus to running.
RecoverBlockedNode(n, targetState) ==
  /\ n \in Nodes
  /\ targetState \in {"running", "verifying"}
  /\ (n = "audit" => targetState = "running")
  /\ planStatus = "blocked"
  /\ nodeStatus[n] = "blocked"
  /\ nodeStatus' = [nodeStatus EXCEPT ![n] = targetState]
  /\ planStatus' = IF \E m \in Nodes \ {n} : nodeStatus[m] = "blocked" THEN "blocked" ELSE "running"
  /\ auditVerdictPending' = IF n = "audit" THEN TRUE ELSE auditVerdictPending
  /\ UNCHANGED <<adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Human cancels a blocked plan via Decision.
CancelBlockedPlan ==
  /\ planStatus = "blocked"
  /\ planStatus' = "cancelled"
  /\ nodeStatus' = [n \in Nodes |-> "cancelled"]
  /\ auditVerdictPending' = FALSE
  /\ decisionPending' = FALSE
  /\ supersededCancelInflight' = FALSE
  /\ UNCHANGED <<adoptDecisionStatus>>

\* Audit starts ONLY after both parallel impl branches are verified.
StartAudit ==
  /\ planStatus = "running"
  /\ nodeStatus["impl1"] = "verified"
  /\ nodeStatus["impl2"] = "verified"
  /\ nodeStatus["audit"] = "pending"
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "running"]
  /\ auditVerdictPending' = TRUE
  /\ UNCHANGED <<planStatus, adoptDecisionStatus, decisionPending, supersededCancelInflight>>

\* Audit records ReviewVerdictRecorded and emits pending adopt Decision.
AuditComplete ==
  /\ planStatus = "running"
  /\ nodeStatus["audit"] = "running"
  /\ auditVerdictPending
  /\ ~supersededCancelInflight
  /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "verified"]
  /\ auditVerdictPending' = FALSE
  /\ adoptDecisionStatus' = "pending"
  /\ planStatus' = "completed"
  /\ UNCHANGED <<decisionPending, supersededCancelInflight>>

\* Local base advances and impl1 auto-reverifies:
\* - If audit is running, cancel old audit turn with superseded_by_reverification & restart.
\* - If audit is verified with pending adopt Decision, supersede adopt & re-audit impl1.
BaseAdvanceReverifyImpl1 ==
  \/ /\ planStatus = "running"
     /\ nodeStatus["audit"] = "running"
     /\ ~supersededCancelInflight
     /\ supersededCancelInflight' = TRUE
     /\ UNCHANGED <<planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, decisionPending>>
  \/ /\ planStatus = "completed"
     /\ nodeStatus["audit"] = "verified"
     /\ adoptDecisionStatus = "pending"
     /\ ~supersededCancelInflight
     /\ adoptDecisionStatus' = "superseded"
     /\ nodeStatus' = [nodeStatus EXCEPT !["audit"] = "running"]
     /\ auditVerdictPending' = TRUE
     /\ planStatus' = "running"
     /\ UNCHANGED <<decisionPending, supersededCancelInflight>>

\* Delayed TurnInterrupted from superseded audit turn drains harmlessly without blocking.
SupersededAuditTurnInterrupted ==
  /\ supersededCancelInflight
  /\ supersededCancelInflight' = FALSE
  /\ UNCHANGED <<planStatus, nodeStatus, auditVerdictPending, adoptDecisionStatus, decisionPending>>

\* Human resolves the pending adopt Decision on the completed plan.
ResolveAdopt ==
  /\ planStatus = "completed"
  /\ adoptDecisionStatus = "pending"
  /\ ~supersededCancelInflight
  /\ adoptDecisionStatus' = "resolved"
  /\ UNCHANGED <<planStatus, nodeStatus, auditVerdictPending, decisionPending, supersededCancelInflight>>

\* Terminal stuttering ONLY on settled completed or cancelled states.
TerminalStutter ==
  /\ planStatus \in {"completed", "cancelled"}
  /\ ~supersededCancelInflight
  /\ ~auditVerdictPending
  /\ ~decisionPending
  /\ (planStatus = "completed" => adoptDecisionStatus = "resolved")
  /\ UNCHANGED vars

Next ==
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
  \/ AuditComplete
  \/ BaseAdvanceReverifyImpl1
  \/ SupersededAuditTurnInterrupted
  \/ ResolveAdopt
  \/ TerminalStutter

Spec == Init /\ [][Next]_vars

(* ==================== Invariants ==================== *)

TypeOK ==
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
        nodeStatus["audit"] \in {"pending", "cancelled"})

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
  (\E n \in Nodes : nodeStatus[n] = "blocked") <=> (planStatus = "blocked")

\* §7.2 Invariant 4: Blocked plan recovers to running or cancels cleanly via Decision.
BlockedNodeRecoversOrCancelsViaDecision ==
  /\ (planStatus = "running" =>
        \A n \in Nodes : nodeStatus[n] \notin {"blocked", "cancelled"})
  /\ (planStatus = "cancelled" =>
        /\ \A n \in Nodes : nodeStatus[n] = "cancelled"
        /\ ~auditVerdictPending
        /\ ~decisionPending
        /\ ~supersededCancelInflight)
  /\ (planStatus = "completed" =>
        /\ \A n \in Nodes : nodeStatus[n] = "verified"
        /\ ~auditVerdictPending
        /\ ~decisionPending
        /\ ~supersededCancelInflight)

(* ==================== Temporal Transition Properties ==================== *)

CrashOrRejectTransitionValid ==
  [][
    (\E n \in Nodes : nodeStatus[n] /= "blocked" /\ nodeStatus'[n] = "blocked") =>
      /\ planStatus = "running"
      /\ planStatus' = "blocked"
      /\ \E n \in Nodes : nodeStatus[n] \in {"running", "verifying"} /\ nodeStatus'[n] = "blocked"
  ]_vars

BlockedExitsOnlyViaRecoveryOrCancel ==
  [][
    (planStatus = "blocked" /\ planStatus' /= "blocked") =>
      \/ (planStatus' = "running" /\
            \E n \in Nodes : nodeStatus[n] = "blocked" /\ nodeStatus'[n] \in {"running", "verifying"})
      \/ (planStatus' = "cancelled" /\ \A n \in Nodes : nodeStatus'[n] = "cancelled")
  ]_vars

=============================================================================
