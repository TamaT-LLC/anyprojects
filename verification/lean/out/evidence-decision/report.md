# EvidenceDecision.evidenceAndDecisionSafety_invariants

Clean. Closed proof resting on standard axioms at most (Classical.choice, Quot.sound, propext).

File: `EvidenceAndDecisionSafety.lean` · Module: `EvidenceAndDecisionSafety` · Lean: `v4.34.1`
Lemmas: 19 drawn of 19 · 2 transitive edges reduced · Proof blocks: 10 drawn of 10.

## Axioms
- `Classical.choice` (standard)
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ (repairState.autoRepairEnabled = false → (repairState.inFlightGoalActive = true → effectiveMaxRepairAttempts repairState = 1) ∧ (repairState.inFlightGoalActive = false → effectiveMaxRepairAttempts repairState = 0)) ∧ (decisionCtx.requiresOwner = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (canAdopt run adoptCtx = true → run.status = VerificationStatus.passed ∧ run.requestedScope = RequestedScope.fullAdoptable ∧ run.adoptable = true ∧ run.upstreamLockedTestsTouched = false ∧ run.headTreeHash = some adoptCtx.liveWorktreeTreeHash ∧ run.baseSha = some adoptCtx.currentBaseSha ∧ run.specHash = adoptCtx.currentSpecHash ∧ run.mergedTreeHash = some adoptCtx.targetTreeHash ∧ isStale run adoptCtx = false) ∧ ((stepRepair repairState repairResult = some nextRepair → repairResult.checkpointRef = repairState.latestCheckpointRef ∧ repairState.hasActiveTurn = false ∧ repairFuel nextRepair < repairFuel repairState) ∧ (repairResult.checkpointRef ≠ repairState.latestCheckpointRef → stepRepair repairState repairResult = none) ∧ (repairState.hasActiveTurn = true → stepRepair repairState repairResult = none) ∧ (repairResult.verificationSurfaceTouched = true → stepRepair repairState repairResult = none) ∧ (repairResult.upstreamLockedTestsTouched = true → stepRepair repairState repairResult = none) ∧ (repairResult.trustLevel = TrustLevel.untrusted → stepRepair repairState repairResult = none) ∧ (repairState.lastTurnInterrupted = true → stepRepair repairState repairResult = none) ∧ (repairState.circuitOpenOrUnavailable = true → stepRepair repairState repairResult = none) ∧ (repairResult.failedAfterBaseAdvance = true → stepRepair repairState repairResult = none) ∧ (repairResult.failureKind ≠ some FailureKind.commandExit → stepRepair repairState repairResult = none) ∧ (∀ (d : String), repairState.lastFailedLogDigest = some d → repairResult.logDigest = some d → stepRepair repairState repairResult = none) ∧ (effectiveMaxRepairAttempts repairState ≤ repairState.repairAttemptsSinceUser → stepRepair repairState repairResult = none)) ∧ ((decisionCtx.serverDerivedSandboxMode = some SandboxMode.humanApprovedUnsandboxed → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasCustomNote = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.recordsToSharedContext = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasExtraCommands = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.adopt → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.repairExhausted → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.failover → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.contextProposal → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false)) ∧ (stepReview review r = some next → next.reviewRepairRemaining < review.reviewRepairRemaining ∧ next.rejectedHeadTreeHashes = r.headTree :: review.rejectedHeadTreeHashes) ∧ (reviewBlocked review r → stepReview review r = none) ∧ ((∀ (n : Nat), ¬ReviewAction.humanSteerReset RemoteScope.full n ∈ actions) → (runReviewTrace review actions).snd.length ≤ review.reviewRepairRemaining ∧ (runReviewTrace review actions).snd.Nodup) ∧ ((runReviewTrace review actions).fst.reviewRepairRemaining > review.reviewRepairRemaining → ∃ n, ReviewAction.humanSteerReset RemoteScope.full n ∈ actions) ∧ (carryApproval r prevHeadTree prevSpec newSpec = true → r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = ReviewVerdict.approve ∧ r.independence = Independence.independent ∧ prevSpec = newSpec ∧ r.trust = TrustLevel.trusted ∧ r.surfaceTouched = false ∧ r.lockedTestsTouched = false) ∧ (validateExecutionPlan planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧ (∀ (n : PlanNode), n ∈ planNodes → n.dependsOn.length ≤ 1) ∧ (∀ (first : PlanNode) (rest : List PlanNode), planNodes = first :: rest → ∀ (n : PlanNode), n ∈ planNodes → n.repoId = first.repoId) ∧ (∀ (n : PlanNode), n ∈ planNodes → ∃ d, resolveDepth planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧ ∀ (x : Nat), ¬DependsPlus planNodes x x)`
  Tactics: `refine ⟨implicit_repair_bound repairState, supervisor_cannot_approve_owner_proposal decisionCtx, ?adoptGate, ?repairLoop, ?supervisorScope, ?fuel, ?guards, ?trace, ?increase, ?carry, ?staticPlan⟩`
- **root.0 (adoptGate)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ canAdopt run adoptCtx = true → run.status = VerificationStatus.passed ∧ run.requestedScope = RequestedScope.fullAdoptable ∧ run.adoptable = true ∧ run.upstreamLockedTestsTouched = false ∧ run.headTreeHash = some adoptCtx.liveWorktreeTreeHash ∧ run.baseSha = some adoptCtx.currentBaseSha ∧ run.specHash = adoptCtx.currentSpecHash ∧ run.mergedTreeHash = some adoptCtx.targetTreeHash ∧ isStale run adoptCtx = false`
  Tactics: `intro hCan`; `exact adopt_requires_full_scope_and_live_tree_match run adoptCtx hCan`
- **root.1 (repairLoop)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ (stepRepair repairState repairResult = some nextRepair → repairResult.checkpointRef = repairState.latestCheckpointRef ∧ repairState.hasActiveTurn = false ∧ repairFuel nextRepair < repairFuel repairState) ∧ (repairResult.checkpointRef ≠ repairState.latestCheckpointRef → stepRepair repairState repairResult = none) ∧ (repairState.hasActiveTurn = true → stepRepair repairState repairResult = none) ∧ (repairResult.verificationSurfaceTouched = true → stepRepair repairState repairResult = none) ∧ (repairResult.upstreamLockedTestsTouched = true → stepRepair repairState repairResult = none) ∧ (repairResult.trustLevel = TrustLevel.untrusted → stepRepair repairState repairResult = none) ∧ (repairState.lastTurnInterrupted = true → stepRepair repairState repairResult = none) ∧ (repairState.circuitOpenOrUnavailable = true → stepRepair repairState repairResult = none) ∧ (repairResult.failedAfterBaseAdvance = true → stepRepair repairState repairResult = none) ∧ (repairResult.failureKind ≠ some FailureKind.commandExit → stepRepair repairState repairResult = none) ∧ (∀ (d : String), repairState.lastFailedLogDigest = some d → repairResult.logDigest = some d → stepRepair repairState repairResult = none) ∧ (effectiveMaxRepairAttempts repairState ≤ repairState.repairAttemptsSinceUser → stepRepair repairState repairResult = none)`
  Tactics: `exact repair_fuel_strictly_decreasing_and_race_free repairState nextRepair repairResult`
- **root.2 (supervisorScope)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ (decisionCtx.serverDerivedSandboxMode = some SandboxMode.humanApprovedUnsandboxed → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasCustomNote = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.recordsToSharedContext = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasExtraCommands = true → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.adopt → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.repairExhausted → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.failover → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = DecisionKind.contextProposal → authorizeDecisionResolution RemoteScope.supervisor decisionCtx = false)`
  Tactics: `exact supervisor_cannot_escalate_via_decision decisionCtx`
- **root.3 (fuel)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ stepReview review r = some next → next.reviewRepairRemaining < review.reviewRepairRemaining ∧ next.rejectedHeadTreeHashes = r.headTree :: review.rejectedHeadTreeHashes`
  Tactics: `exact review_fuel_decreases review next r`
- **root.4 (guards)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ reviewBlocked review r → stepReview review r = none`
  Tactics: `exact review_stops_on_guard review r`
- **root.5 (trace)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ (∀ (n : Nat), ¬ReviewAction.humanSteerReset RemoteScope.full n ∈ actions) → (runReviewTrace review actions).snd.length ≤ review.reviewRepairRemaining ∧ (runReviewTrace review actions).snd.Nodup`
  Tactics: `intro noReset`; `have bounded := review_trace_bounded review actions noReset`; `cases result : runReviewTrace review actions with`; `rw [result] at bounded`; `exact ⟨bounded.2.1, bounded.2.2.1⟩`
- **root.6 (increase)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ (runReviewTrace review actions).fst.reviewRepairRemaining > review.reviewRepairRemaining → ∃ n, ReviewAction.humanSteerReset RemoteScope.full n ∈ actions`
  Tactics: `exact review_increase_requires_human review actions`
- **root.7 (carry)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ carryApproval r prevHeadTree prevSpec newSpec = true → r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = ReviewVerdict.approve ∧ r.independence = Independence.independent ∧ prevSpec = newSpec ∧ r.trust = TrustLevel.trusted ∧ r.surfaceTouched = false ∧ r.lockedTestsTouched = false`
  Tactics: `exact carry_requires_independent_approval r prevHeadTree prevSpec newSpec`
- **root.8 (staticPlan)** (clean, assigned, proof)
  `run : VerificationRun`
  `adoptCtx : AdoptContext`
  `repairState : RepairState`
  `nextRepair : RepairState`
  `repairResult : RepairTriggerResult`
  `decisionCtx : DecisionResolutionContext`
  `review : ReviewState`
  `next : ReviewState`
  `r : ReviewInput`
  `actions : List ReviewAction`
  `prevHeadTree : String`
  `prevSpec : String`
  `newSpec : String`
  `planNodes : List PlanNode`
  `⊢ validateExecutionPlan planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧ (∀ (n : PlanNode), n ∈ planNodes → n.dependsOn.length ≤ 1) ∧ (∀ (first : PlanNode) (rest : List PlanNode), planNodes = first :: rest → ∀ (n : PlanNode), n ∈ planNodes → n.repoId = first.repoId) ∧ (∀ (n : PlanNode), n ∈ planNodes → ∃ d, resolveDepth planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧ ∀ (x : Nat), ¬DependsPlus planNodes x x`
  Tactics: `intro hValid`; `exact static_plan_acyclic_single_parent_and_bounded planNodes hValid`

## Lemmas
- `EvidenceDecision.evidenceAndDecisionSafety_invariants` (theorem, EvidenceAndDecisionSafety:880) — Phase 7 / 7.5 Evidence Plane, Bounded Self-Healing, Decision Remote Scope, and Static Execution Plan v1 統合安全契約定理。
  `∀ (run : EvidenceDecision.VerificationRun) (adoptCtx : EvidenceDecision.AdoptContext) (repairState nextRepair : EvidenceDecision.RepairState) (repairResult : EvidenceDecision.RepairTriggerResult) (decisionCtx : EvidenceDecision.DecisionResolutionContext) (review next : EvidenceDecision.ReviewState) (r : EvidenceDecision.ReviewInput) (actions : List EvidenceDecision.ReviewAction) (prevHeadTree prevSpec newSpec : String) (planNodes : List EvidenceDecision.PlanNode), (repairState.autoRepairEnabled = false → (repairState.inFlightGoalActive = true → EvidenceDecision.effectiveMaxRepairAttempts repairState = 1) ∧ (repairState.inFlightGoalActive = false → EvidenceDecision.effectiveMaxRepairAttempts repairState = 0)) ∧ (decisionCtx.requiresOwner = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (EvidenceDecision.canAdopt run adoptCtx = true → run.status = EvidenceDecision.VerificationStatus.passed ∧ run.requestedScope = EvidenceDecision.RequestedScope.fullAdoptable ∧ run.adoptable = true ∧ run.upstreamLockedTestsTouched = false ∧ run.headTreeHash = some adoptCtx.liveWorktreeTreeHash ∧ run.baseSha = some adoptCtx.currentBaseSha ∧ run.specHash = adoptCtx.currentSpecHash ∧ run.mergedTreeHash = some adoptCtx.targetTreeHash ∧ EvidenceDecision.isStale run adoptCtx = false) ∧ ((EvidenceDecision.stepRepair repairState repairResult = some nextRepair → repairResult.checkpointRef = repairState.latestCheckpointRef ∧ repairState.hasActiveTurn = false ∧ EvidenceDecision.repairFuel nextRepair < EvidenceDecision.repairFuel repairState) ∧ (repairResult.checkpointRef ≠ repairState.latestCheckpointRef → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairState.hasActiveTurn = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairResult.verificationSurfaceTouched = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairResult.upstreamLockedTestsTouched = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairResult.trustLevel = EvidenceDecision.TrustLevel.untrusted → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairState.lastTurnInterrupted = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairState.circuitOpenOrUnavailable = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairResult.failedAfterBaseAdvance = true → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (repairResult.failureKind ≠ some EvidenceDecision.FailureKind.commandExit → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (∀ (d : String), repairState.lastFailedLogDigest = some d → repairResult.logDigest = some d → EvidenceDecision.stepRepair repairState repairResult = none) ∧ (EvidenceDecision.effectiveMaxRepairAttempts repairState ≤ repairState.repairAttemptsSinceUser → EvidenceDecision.stepRepair repairState repairResult = none)) ∧ ((decisionCtx.serverDerivedSandboxMode = some EvidenceDecision.SandboxMode.humanApprovedUnsandboxed → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasCustomNote = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.recordsToSharedContext = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.hasExtraCommands = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = EvidenceDecision.DecisionKind.adopt → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = EvidenceDecision.DecisionKind.repairExhausted → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = EvidenceDecision.DecisionKind.failover → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false) ∧ (decisionCtx.kind = EvidenceDecision.DecisionKind.contextProposal → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor decisionCtx = false)) ∧ (EvidenceDecision.stepReview review r = some next → next.reviewRepairRemaining < review.reviewRepairRemaining ∧ next.rejectedHeadTreeHashes = r.headTree :: review.rejectedHeadTreeHashes) ∧ (EvidenceDecision.reviewBlocked review r → EvidenceDecision.stepReview review r = none) ∧ ((∀ (n : Nat), ¬EvidenceDecision.ReviewAction.humanSteerReset EvidenceDecision.RemoteScope.full n ∈ actions) → (EvidenceDecision.runReviewTrace review actions).snd.length ≤ review.reviewRepairRemaining ∧ (EvidenceDecision.runReviewTrace review actions).snd.Nodup) ∧ ((EvidenceDecision.runReviewTrace review actions).fst.reviewRepairRemaining > review.reviewRepairRemaining → ∃ n, EvidenceDecision.ReviewAction.humanSteerReset EvidenceDecision.RemoteScope.full n ∈ actions) ∧ (EvidenceDecision.carryApproval r prevHeadTree prevSpec newSpec = true → r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = EvidenceDecision.ReviewVerdict.approve ∧ r.independence = EvidenceDecision.Independence.independent ∧ prevSpec = newSpec ∧ r.trust = EvidenceDecision.TrustLevel.trusted ∧ r.surfaceTouched = false ∧ r.lockedTestsTouched = false) ∧ (EvidenceDecision.validateExecutionPlan planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ EvidenceDecision.maxPlanNodes) ∧ (∀ (n : EvidenceDecision.PlanNode), n ∈ planNodes → n.dependsOn.length ≤ 1) ∧ (∀ (first : EvidenceDecision.PlanNode) (rest : List EvidenceDecision.PlanNode), planNodes = first :: rest → ∀ (n : EvidenceDecision.PlanNode), n ∈ planNodes → n.repoId = first.repoId) ∧ (∀ (n : EvidenceDecision.PlanNode), n ∈ planNodes → ∃ d, EvidenceDecision.resolveDepth planNodes EvidenceDecision.maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ EvidenceDecision.maxPlanDepth) ∧ ∀ (x : Nat), ¬EvidenceDecision.DependsPlus planNodes x x)`
  Library: And.left, And.right, Eq.symm, Nat.ne_of_beq_eq_false, congrArg, instLawfulBEqString
- `EvidenceDecision.adopt_requires_full_scope_and_live_tree_match` (theorem, EvidenceAndDecisionSafety:115) — Invariant 1 (`adopt_requires_full_scope_and_live_tree_match`): Passing `canAdopt` guarantees full adoptable scope, `adoptable = true`, exact live worktree / base / spec match, `mergedTreeHash = some ctx.targetTreeHash`, and `isStale = false`.
  `∀ (run : EvidenceDecision.VerificationRun) (ctx : EvidenceDecision.AdoptContext), EvidenceDecision.canAdopt run ctx = true → run.status = EvidenceDecision.VerificationStatus.passed ∧ run.requestedScope = EvidenceDecision.RequestedScope.fullAdoptable ∧ run.adoptable = true ∧ run.upstreamLockedTestsTouched = false ∧ run.headTreeHash = some ctx.liveWorktreeTreeHash ∧ run.baseSha = some ctx.currentBaseSha ∧ run.specHash = ctx.currentSpecHash ∧ run.mergedTreeHash = some ctx.targetTreeHash ∧ EvidenceDecision.isStale run ctx = false`
  Library: BEq.rfl, Bool.and_eq_true, Bool.not_eq_true', Bool.not_true, Bool.or_self, Eq.trans, EquivBEq.toReflBEq, Option.instLawfulBEq, Option.instReflBEq, Std.LawfulBEqOrd.equivBEq, Std.instLawfulBEqCmpOfLawfulEqCmpOfLawfulBEq, String.instLawfulEqOrd, String.instTransOrd, beq_iff_eq, congr, congrArg, congrFun', eq_self, instLawfulBEq, instLawfulBEqString, of_eq_true
- `EvidenceDecision.carry_requires_independent_approval` (theorem, EvidenceAndDecisionSafety:867)
  `∀ (r : EvidenceDecision.ReviewInput) (prevHeadTree prevSpec newSpec : String), EvidenceDecision.carryApproval r prevHeadTree prevSpec newSpec = true → r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = EvidenceDecision.ReviewVerdict.approve ∧ r.independence = EvidenceDecision.Independence.independent ∧ prevSpec = newSpec ∧ r.trust = EvidenceDecision.TrustLevel.trusted ∧ r.surfaceTouched = false ∧ r.lockedTestsTouched = false`
  Library: congrArg, of_decide_eq_true
- `EvidenceDecision.dependsPlus_depth_lt` (theorem, EvidenceAndDecisionSafety:650)
  `∀ {nodes : List EvidenceDecision.PlanNode}, EvidenceDecision.hasUniqueIds nodes = true → ∀ {x y dx : Nat}, EvidenceDecision.DependsPlus nodes x y → EvidenceDecision.resolveDepth nodes EvidenceDecision.maxPlanDepth x = some dx → ∃ dy, EvidenceDecision.resolveDepth nodes EvidenceDecision.maxPlanDepth y = some dy ∧ dy < dx`
  Library: Nat.le_refl, Nat.lt_trans, Nat.ne_of_beq_eq_false
- `EvidenceDecision.findPlanNode_of_mem` (theorem, EvidenceAndDecisionSafety:503)
  `∀ {nodes : List EvidenceDecision.PlanNode}, EvidenceDecision.hasUniqueIds nodes = true → ∀ {n : EvidenceDecision.PlanNode}, n ∈ nodes → EvidenceDecision.findPlanNode nodes n.id = some n`
  Library: And.left, And.right, BEq.rfl, Bool.and_eq_true, Bool.true_eq_false, Eq.symm, Eq.trans, EquivBEq.toReflBEq, Iff.mp, List.mem_cons, Nat.instLawfulBEq, Nat.instLawfulEqOrd, Nat.instTransOrd, Std.LawfulBEqOrd.equivBEq, Std.instLawfulBEqCmpOfLawfulEqCmpOfLawfulBEq, beq_iff_eq, congrArg, congrFun', noConfusion_of_Nat
- `EvidenceDecision.implicit_repair_bound` (theorem, EvidenceAndDecisionSafety:178)
  `∀ (s : EvidenceDecision.RepairState), s.autoRepairEnabled = false → (s.inFlightGoalActive = true → EvidenceDecision.effectiveMaxRepairAttempts s = 1) ∧ (s.inFlightGoalActive = false → EvidenceDecision.effectiveMaxRepairAttempts s = 0)`
  Library: Bool.false_eq_true, Bool.not_eq_false, Bool.not_eq_true, Eq.trans, Nat.succ_ne_self._simp_1, Nat.zero_ne_one._simp_1, and_self, congr, congrArg, congrFun', imp_false._simp_1, imp_self._simp_1, implies_congr, ite_eq_left_iff._simp_1, ite_eq_right_iff._simp_1, ite_eq_right_of_eq_false, of_eq_true
- `EvidenceDecision.repair_fuel_strictly_decreasing_and_race_free` (theorem, EvidenceAndDecisionSafety:226) — Invariant 2 (`repair_fuel_strictly_decreasing_and_race_free`): Repair only schedules for the latest checkpoint when no turn is active, strictly decreases remaining `repairFuel`, and halts immediately on superseded checkpoints, active turns, surface or locked-test modifications, untrusted runs, interrupted turns, open/unavailable circuits, failures after base advance, non-`commandExit` failures, repeated `logDigest`, or exhausted fuel.
  `∀ (s next : EvidenceDecision.RepairState) (r : EvidenceDecision.RepairTriggerResult), (EvidenceDecision.stepRepair s r = some next → r.checkpointRef = s.latestCheckpointRef ∧ s.hasActiveTurn = false ∧ EvidenceDecision.repairFuel next < EvidenceDecision.repairFuel s) ∧ (r.checkpointRef ≠ s.latestCheckpointRef → EvidenceDecision.stepRepair s r = none) ∧ (s.hasActiveTurn = true → EvidenceDecision.stepRepair s r = none) ∧ (r.verificationSurfaceTouched = true → EvidenceDecision.stepRepair s r = none) ∧ (r.upstreamLockedTestsTouched = true → EvidenceDecision.stepRepair s r = none) ∧ (r.trustLevel = EvidenceDecision.TrustLevel.untrusted → EvidenceDecision.stepRepair s r = none) ∧ (s.lastTurnInterrupted = true → EvidenceDecision.stepRepair s r = none) ∧ (s.circuitOpenOrUnavailable = true → EvidenceDecision.stepRepair s r = none) ∧ (r.failedAfterBaseAdvance = true → EvidenceDecision.stepRepair s r = none) ∧ (r.failureKind ≠ some EvidenceDecision.FailureKind.commandExit → EvidenceDecision.stepRepair s r = none) ∧ (∀ (d : String), s.lastFailedLogDigest = some d → r.logDigest = some d → EvidenceDecision.stepRepair s r = none) ∧ (EvidenceDecision.effectiveMaxRepairAttempts s ≤ s.repairAttemptsSinceUser → EvidenceDecision.stepRepair s r = none)`
  Library: And.left, And.right, Bool.and_eq_true, Bool.and_false, Bool.false_and, Bool.false_eq_true, Bool.not_eq_eq_eq_not._simp_1, Bool.not_eq_true', Bool.not_true, Bool.or_eq_true, Decidable.byContradiction, Decidable.decide.congr_simp, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.ofNat_sub_dichotomy, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.coordinate_eval_4, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, Nat.le_of_not_lt, Nat.ne_of_beq_eq_false, Nat.not_lt_of_ge, Option.instLawfulBEq, Option.some.injEq, Or.elim, and_false, beq_false_of_ne, beq_iff_eq._simp_1, congr, congrArg, congrFun', decide_eq_false, decide_eq_true_eq, decide_false, eq_false', eq_self, false_and, instLawfulBEq, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, le_of_le_of_eq, noConfusion_of_Nat, not_true_eq_false, of_decide_eq_true, of_eq_true
- `EvidenceDecision.resolveDepth_le_fuel` (theorem, EvidenceAndDecisionSafety:526)
  `∀ (nodes : List EvidenceDecision.PlanNode) (fuel id d : Nat), EvidenceDecision.resolveDepth nodes fuel id = some d → 1 ≤ d ∧ d ≤ fuel`
  Library: And.left, And.right, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Decidable.or_not_not_of_not_and, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, Or.elim, congrArg, congrFun', eq_false', eq_of_heq, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `EvidenceDecision.resolveDepth_mono` (theorem, EvidenceAndDecisionSafety:562)
  `∀ {nodes : List EvidenceDecision.PlanNode} {f1 f2 id d : Nat}, f1 ≤ f2 → EvidenceDecision.resolveDepth nodes f1 id = some d → EvidenceDecision.resolveDepth nodes f2 id = some d`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, congrArg, congrFun', eq_false', le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `EvidenceDecision.resolveDepth_step_lt` (theorem, EvidenceAndDecisionSafety:609)
  `∀ {nodes : List EvidenceDecision.PlanNode}, EvidenceDecision.hasUniqueIds nodes = true → ∀ {child parent fuel dc : Nat}, fuel ≤ EvidenceDecision.maxPlanDepth → EvidenceDecision.DependsOn nodes child parent → EvidenceDecision.resolveDepth nodes fuel child = some dc → ∃ dp, EvidenceDecision.resolveDepth nodes EvidenceDecision.maxPlanDepth parent = some dp ∧ dp < dc`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.coordinate_eval_4, Lean.Omega.LinearCombo.coordinate_eval_5, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, List.mem_singleton, Nat.le_of_not_lt, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, congrArg, congrFun', eq_false', eq_of_heq, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `EvidenceDecision.resolveDepth_unique` (theorem, EvidenceAndDecisionSafety:600)
  `∀ (nodes : List EvidenceDecision.PlanNode) (f1 f2 id d1 d2 : Nat), EvidenceDecision.resolveDepth nodes f1 id = some d1 → EvidenceDecision.resolveDepth nodes f2 id = some d2 → d1 = d2`
  Library: Nat.le_max_left, Nat.le_max_right, Nat.ne_of_beq_eq_false, congrArg, eq_of_heq
- `EvidenceDecision.review_fuel_decreases` (theorem, EvidenceAndDecisionSafety:750)
  `∀ (s next : EvidenceDecision.ReviewState) (r : EvidenceDecision.ReviewInput), EvidenceDecision.stepReview s r = some next → next.reviewRepairRemaining < s.reviewRepairRemaining ∧ next.rejectedHeadTreeHashes = r.headTree :: s.rejectedHeadTreeHashes`
  Library: Eq.symm, Eq.trans, Nat.pos_of_ne_zero, Nat.sub_lt, congrArg, congrFun', eq_of_heq, eq_self, instLawfulBEqString, ite_eq_left, ite_eq_right, noConfusion_of_Nat, of_decide_eq_true, of_eq_true, or_true, true_or
- `EvidenceDecision.review_increase_requires_human` (theorem, EvidenceAndDecisionSafety:841) — 途中で回数が増えた区間には必ず full の人間による再開が含まれる。 1 ステップの区間にも適用でき、supervisor は増加させられない。
  `∀ (s : EvidenceDecision.ReviewState) (actions : List EvidenceDecision.ReviewAction), (EvidenceDecision.runReviewTrace s actions).fst.reviewRepairRemaining > s.reviewRepairRemaining → ∃ n, EvidenceDecision.ReviewAction.humanSteerReset EvidenceDecision.RemoteScope.full n ∈ actions`
  Library: And.left, Eq.symm, Eq.trans, List.mem_cons._simp_1, List.mem_cons_of_mem, Nat.lt_irrefl._simp_1, Nat.lt_trans, Nat.ne_of_beq_eq_false, congrArg, congrFun', eq_self, gt_iff_lt._simp_1, instLawfulBEqString, of_eq_true, true_or
- `EvidenceDecision.review_stops_on_guard` (theorem, EvidenceAndDecisionSafety:769)
  `∀ (s : EvidenceDecision.ReviewState) (r : EvidenceDecision.ReviewInput), EvidenceDecision.reviewBlocked s r → EvidenceDecision.stepReview s r = none`
  Library: Eq.trans, congrArg, congrFun', eq_self, eq_true, instLawfulBEqString, ite_eq_left_of_eq_true, of_eq_true, or_true, true_or
- `EvidenceDecision.review_trace_bounded` (theorem, EvidenceAndDecisionSafety:799) — 先頭の成功で消費した回数と却下済み head を帰納仮定に渡す。 どの長さの周期も許さず、開始前の却下履歴とも重ならない。
  `∀ (s : EvidenceDecision.ReviewState) (actions : List EvidenceDecision.ReviewAction), (∀ (n : Nat), ¬EvidenceDecision.ReviewAction.humanSteerReset EvidenceDecision.RemoteScope.full n ∈ actions) → match EvidenceDecision.runReviewTrace s actions with | (last, heads) => heads.length + last.reviewRepairRemaining ≤ s.reviewRepairRemaining ∧ heads.length ≤ s.reviewRepairRemaining ∧ heads.Nodup ∧ ∀ (h : String), h ∈ heads → ¬h ∈ s.rejectedHeadTreeHashes`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Iff.mp, Iff.mpr, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Grind.instIsPreorderNat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, List.mem_cons, List.mem_cons._simp_1, List.mem_cons_of_mem, List.nodup_cons, List.nodup_nil._simp_1, List.not_mem_nil._simp_1, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, Nat.zero_add, Nat.zero_le._simp_1, Std.instReflLeOfIsPreorder, Std.le_refl._simp_1, and_self, congr, congrArg, congrFun', eq_false', eq_self, eq_true, false_implies, forall_congr, implies_congr, implies_true, instLawfulBEqString, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true, of_eq_true, or_true, true_or
- `EvidenceDecision.static_plan_acyclic_single_parent_and_bounded` (theorem, EvidenceAndDecisionSafety:670) — Invariant 4 (`static_plan_acyclic_single_parent_and_bounded`): Any plan passing `validateExecutionPlan` has `1 ≤ nodes.length ≤ 8`, every node has at most one parent (`dependsOn.length ≤ 1`), single-repository consistency, dependency depth `≤ 3`, and no dependency cycle (`¬ DependsPlus nodes x x`).
  `∀ (nodes : List EvidenceDecision.PlanNode), EvidenceDecision.validateExecutionPlan nodes = true → (1 ≤ nodes.length ∧ nodes.length ≤ EvidenceDecision.maxPlanNodes) ∧ (∀ (n : EvidenceDecision.PlanNode), n ∈ nodes → n.dependsOn.length ≤ 1) ∧ (∀ (first : EvidenceDecision.PlanNode) (rest : List EvidenceDecision.PlanNode), nodes = first :: rest → ∀ (n : EvidenceDecision.PlanNode), n ∈ nodes → n.repoId = first.repoId) ∧ (∀ (n : EvidenceDecision.PlanNode), n ∈ nodes → ∃ d, EvidenceDecision.resolveDepth nodes EvidenceDecision.maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ EvidenceDecision.maxPlanDepth) ∧ ∀ (x : Nat), ¬EvidenceDecision.DependsPlus nodes x x`
  Library: And.left, And.right, Bool.and_eq_true, Bool.false_eq_true, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_5, Lean.Omega.LinearCombo.coordinate_eval_6, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.all_eq_true, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, Option.isSome_iff_exists, congr, congrArg, congrFun', decide_eq_true_eq, eq_of_heq, forall_congr, implies_congr, le_of_le_of_eq, of_decide_eq_true
- `EvidenceDecision.supervisor_cannot_approve_owner_proposal` (theorem, EvidenceAndDecisionSafety:354)
  `∀ (ctx : EvidenceDecision.DecisionResolutionContext), ctx.requiresOwner = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false`
  Library: Bool.or_eq_true, Eq.trans, congrArg, congrFun', eq_self, ite_congr, ite_eq_left_of_eq_true, ite_self, of_eq_true
- `EvidenceDecision.supervisor_cannot_escalate_via_decision` (theorem, EvidenceAndDecisionSafety:364) — Invariant 3 (`supervisor_cannot_escalate_via_decision`): A `supervisor` caller can never pass `authorizeDecisionResolution` for `human_approved_unsandboxed`, free-text `responseNote`, `SharedContext` mutations, `adopt`, `repairExhausted`, `failover`, `contextProposal`, or `extraAllowedCommands`.
  `∀ (ctx : EvidenceDecision.DecisionResolutionContext), (ctx.serverDerivedSandboxMode = some EvidenceDecision.SandboxMode.humanApprovedUnsandboxed → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.hasCustomNote = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.recordsToSharedContext = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.hasExtraCommands = true → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.kind = EvidenceDecision.DecisionKind.adopt → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.kind = EvidenceDecision.DecisionKind.repairExhausted → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.kind = EvidenceDecision.DecisionKind.failover → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false) ∧ (ctx.kind = EvidenceDecision.DecisionKind.contextProposal → EvidenceDecision.authorizeDecisionResolution EvidenceDecision.RemoteScope.supervisor ctx = false)`
  Library: BEq.rfl, Bool.false_eq_true, Bool.or_false, Bool.or_self, Bool.or_true, Bool.true_or, Eq.symm, Eq.trans, EquivBEq.toReflBEq, Option.instReflBEq, beq_iff_eq._simp_1, congr, congrArg, congrFun', eq_self, instEquivBEqOfLawfulBEq, instLawfulBEq, ite_congr, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, ite_self, of_eq_true
- `EvidenceDecision.idNotIn_spec` (theorem, EvidenceAndDecisionSafety:491)
  `∀ {id : Nat} {nodes : List EvidenceDecision.PlanNode}, EvidenceDecision.idNotIn id nodes = true → ∀ {n : EvidenceDecision.PlanNode}, n ∈ nodes → n.id ≠ id`
  Library: And.left, And.right, Bool.and_eq_true, Eq.trans, List.mem_cons, congrArg, congrFun', decide_eq_true_eq, noConfusion_of_Nat
