/-!
# EvidenceAndDecisionSafety

Standalone Lean 4 formalization of Phase 7 / 7.5 Evidence Plane, Bounded Self-Healing,
Decision Remote Scope Authorization, and Static Execution Plan v1 invariants
(`docs/05-evidence-and-decision-plane-spec.md` §1.2, §2.2-§2.4, §3, §4.1, §5, §7):

1. `adopt_requires_full_scope_and_live_tree_match`:
   `canAdopt run ctx = true` guarantees `status = .passed`,
   `requestedScope = .fullAdoptable`, `adoptable = true`,
   `upstreamLockedTestsTouched = false`, exact live worktree tree match,
   exact current base SHA & spec hash match, non-empty `mergedTreeHash`,
   and `isStale run ctx = false`.
2. `repair_fuel_strictly_decreasing_and_race_free`:
   `stepRepair s r = some next` transitions ONLY on matching `latestCheckpointRef`
   with `hasActiveTurn = false`, strictly decreases remaining `repairFuel`, and
   immediately halts on stale/superseded checkpoint, active turn,
   `verificationSurfaceTouched`, `upstreamLockedTestsTouched`, `untrusted`,
   `lastTurnInterrupted`, `circuitOpenOrUnavailable`, `failedAfterBaseAdvance`,
   non-`commandExit` `failureKind`, repeated `logDigest`, or exhausted fuel.
3. `supervisor_cannot_escalate_via_decision`:
   `authorizeDecisionResolution .supervisor ctx` rejects
   `humanApprovedUnsandboxed` verification approval, free-text `responseNote`,
   `SharedContext` mutations, `adopt`, `repairExhausted`, `failover`,
   `contextProposal`, and `extraAllowedCommands`.
4. `static_plan_acyclic_single_parent_and_bounded`:
   `validateExecutionPlan nodes = true` guarantees `1 ≤ nodes.length ≤ 8`,
   single-parent (`dependsOn.length ≤ 1`), single-repository consistency,
   depth `≤ 3`, and strict acyclicity (`∀ x, ¬ DependsPlus nodes x x`).

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace EvidenceDecision

/-! ## 1. Tree-Bound Adopt & PR Gate (`INV-EVD-002`, `INV-EVD-003`) -/

/-- Verification execution scope (`contract_partial` vs `full_adoptable`). -/
inductive RequestedScope where
  | contractPartial
  | fullAdoptable
  deriving DecidableEq, Repr

/-- Lifecycle status of an immutable `VerificationRun` record. -/
inductive VerificationStatus where
  | queued
  | awaitingApproval
  | running
  | passed
  | failed
  | rejected
  | unmergeable
  | error
  | interrupted
  deriving DecidableEq, Repr

/-- Verification run ledger row used by `canAdopt` and `isStale`. -/
structure VerificationRun where
  status : VerificationStatus
  requestedScope : RequestedScope
  adoptable : Bool
  baseSha : Option String
  headTreeHash : Option String
  mergedTreeHash : Option String
  specHash : String
  upstreamLockedTestsTouched : Bool
  deriving DecidableEq, Repr

/-- Current repository & worktree context measured under `Semaphore(1)` at adopt time. -/
structure AdoptContext where
  liveWorktreeTreeHash : String
  currentBaseSha : String
  currentSpecHash : String
  targetTreeHash : String
  deriving DecidableEq, Repr

/-- Derives whether a recorded run qualifies as `adoptable`. -/
def computeAdoptable (status : VerificationStatus) (scope : RequestedScope)
    (mergedTreeHash : Option String) (upstreamLockedTestsTouched : Bool) : Bool :=
  (status == .passed) &&
  (scope == .fullAdoptable) &&
  mergedTreeHash.isSome &&
  !upstreamLockedTestsTouched

/-- Partial contract verification can never produce `adoptable = true`. -/
theorem contractPartial_never_adoptable (status : VerificationStatus)
    (mergedTreeHash : Option String) (lockedTouched : Bool) :
    computeAdoptable status .contractPartial mergedTreeHash lockedTouched = false := by
  simp [computeAdoptable]

/-- Live staleness check across worktree tree, target base SHA, and verification spec hash. -/
def isStale (run : VerificationRun) (ctx : AdoptContext) : Bool :=
  !(run.headTreeHash == some ctx.liveWorktreeTreeHash) ||
  !(run.baseSha == some ctx.currentBaseSha) ||
  !(run.specHash == ctx.currentSpecHash)

/-- Strict tree-bound Adopt / PR gate predicate (`docs/05` §2.4). -/
def canAdopt (run : VerificationRun) (ctx : AdoptContext) : Bool :=
  (run.status == .passed) &&
  (run.requestedScope == .fullAdoptable) &&
  run.adoptable &&
  !run.upstreamLockedTestsTouched &&
  (run.headTreeHash == some ctx.liveWorktreeTreeHash) &&
  (run.baseSha == some ctx.currentBaseSha) &&
  (run.specHash == ctx.currentSpecHash) &&
  (run.mergedTreeHash == some ctx.targetTreeHash)

/--
Invariant 1 (`adopt_requires_full_scope_and_live_tree_match`):
Passing `canAdopt` guarantees full adoptable scope, `adoptable = true`,
exact live worktree / base / spec match, `mergedTreeHash = some ctx.targetTreeHash`,
and `isStale = false`.
-/
theorem adopt_requires_full_scope_and_live_tree_match
    (run : VerificationRun) (ctx : AdoptContext)
    (hCan : canAdopt run ctx = true) :
    run.status = .passed ∧
    run.requestedScope = .fullAdoptable ∧
    run.adoptable = true ∧
    run.upstreamLockedTestsTouched = false ∧
    run.headTreeHash = some ctx.liveWorktreeTreeHash ∧
    run.baseSha = some ctx.currentBaseSha ∧
    run.specHash = ctx.currentSpecHash ∧
    run.mergedTreeHash = some ctx.targetTreeHash ∧
    isStale run ctx = false := by
  unfold canAdopt at hCan
  simp only [Bool.and_eq_true, beq_iff_eq, Bool.not_eq_true'] at hCan
  rcases hCan with ⟨⟨⟨⟨⟨⟨⟨hSt, hSc⟩, hAd⟩, hLk⟩, hHead⟩, hBase⟩, hSpec⟩, hMerged⟩
  refine ⟨hSt, hSc, hAd, hLk, hHead, hBase, hSpec, hMerged, ?_⟩
  simp [isStale, hHead, hBase, hSpec]

/-! ## 2. Bounded Self-Healing Loop & Race Isolation (`INV-EVD-005`) -/

/-- Classification of failed verification runs (`docs/05` §2.2 / §3.1). -/
inductive FailureKind where
  | commandExit
  | timeout
  | signal
  | lockedTestsTouched
  deriving DecidableEq, Repr

/-- Turn / thread trust level. -/
inductive TrustLevel where
  | trusted
  | untrusted
  deriving DecidableEq, Repr

/-- Orchestrator state relevant to bounded self-healing decisions. -/
structure RepairState where
  autoRepairEnabled : Bool
  inFlightGoalActive : Bool
  maxRepairAttempts : Nat
  repairAttemptsSinceUser : Nat
  latestCheckpointRef : String
  hasActiveTurn : Bool
  lastTurnInterrupted : Bool
  circuitOpenOrUnavailable : Bool
  lastFailedLogDigest : Option String
  deriving DecidableEq, Repr

/-- Arriving verification result evaluated for possible repair scheduling. -/
structure RepairTriggerResult where
  checkpointRef : String
  status : VerificationStatus
  failureKind : Option FailureKind
  logDigest : Option String
  verificationSurfaceTouched : Bool
  upstreamLockedTestsTouched : Bool
  trustLevel : TrustLevel
  failedAfterBaseAdvance : Bool
  deriving DecidableEq, Repr

/-- Remaining autonomous repair budget before human intervention is required. -/
def effectiveMaxRepairAttempts (s : RepairState) : Nat :=
  if s.autoRepairEnabled then s.maxRepairAttempts else if s.inFlightGoalActive then 1 else 0

theorem implicit_repair_bound (s : RepairState) (h : s.autoRepairEnabled = false) :
    (s.inFlightGoalActive = true → effectiveMaxRepairAttempts s = 1) ∧
    (s.inFlightGoalActive = false → effectiveMaxRepairAttempts s = 0) := by
  simp [effectiveMaxRepairAttempts, h]

def repairFuel (s : RepairState) : Nat :=
  effectiveMaxRepairAttempts s - s.repairAttemptsSinceUser

/-- Checks whether a new failure digest differs from the previous failed run's digest. -/
def digestDiffersFromLast (lastDigest newDigest : Option String) : Bool :=
  match lastDigest, newDigest with
  | some prev, some curr => decide (prev ≠ curr)
  | _, _ => true

/-- All 6 immediate-stop guards plus latest-checkpoint & active-turn race isolation (§3.1–§3.2). -/
def canScheduleRepair (s : RepairState) (r : RepairTriggerResult) : Bool :=
  (s.autoRepairEnabled || s.inFlightGoalActive) &&
  decide (s.repairAttemptsSinceUser < effectiveMaxRepairAttempts s) &&
  decide (r.checkpointRef = s.latestCheckpointRef) &&
  !s.hasActiveTurn &&
  (r.status == .failed) &&
  (r.failureKind == some .commandExit) &&
  !r.verificationSurfaceTouched &&
  !r.upstreamLockedTestsTouched &&
  (r.trustLevel == .trusted) &&
  !s.lastTurnInterrupted &&
  !s.circuitOpenOrUnavailable &&
  !r.failedAfterBaseAdvance &&
  digestDiffersFromLast s.lastFailedLogDigest r.logDigest

/-- Pure repair scheduler transition: consumes 1 attempt and records latest failure digest. -/
def stepRepair (s : RepairState) (r : RepairTriggerResult) : Option RepairState :=
  if canScheduleRepair s r then
    some
      { s with
        repairAttemptsSinceUser := s.repairAttemptsSinceUser + 1
        lastFailedLogDigest := r.logDigest }
  else
    none

/--
Invariant 2 (`repair_fuel_strictly_decreasing_and_race_free`):
Repair only schedules for the latest checkpoint when no turn is active, strictly decreases
remaining `repairFuel`, and halts immediately on superseded checkpoints, active turns,
surface or locked-test modifications, untrusted runs, interrupted turns, open/unavailable
circuits, failures after base advance, non-`commandExit` failures, repeated `logDigest`,
or exhausted fuel.
-/
theorem repair_fuel_strictly_decreasing_and_race_free
    (s next : RepairState) (r : RepairTriggerResult) :
    (stepRepair s r = some next →
      r.checkpointRef = s.latestCheckpointRef ∧
      s.hasActiveTurn = false ∧
      repairFuel next < repairFuel s) ∧
    (r.checkpointRef ≠ s.latestCheckpointRef → stepRepair s r = none) ∧
    (s.hasActiveTurn = true → stepRepair s r = none) ∧
    (r.verificationSurfaceTouched = true → stepRepair s r = none) ∧
    (r.upstreamLockedTestsTouched = true → stepRepair s r = none) ∧
    (r.trustLevel = .untrusted → stepRepair s r = none) ∧
    (s.lastTurnInterrupted = true → stepRepair s r = none) ∧
    (s.circuitOpenOrUnavailable = true → stepRepair s r = none) ∧
    (r.failedAfterBaseAdvance = true → stepRepair s r = none) ∧
    (r.failureKind ≠ some .commandExit → stepRepair s r = none) ∧
    (∀ d : String,
      s.lastFailedLogDigest = some d → r.logDigest = some d → stepRepair s r = none) ∧
    (effectiveMaxRepairAttempts s ≤ s.repairAttemptsSinceUser → stepRepair s r = none) := by
  refine ⟨?stepOk, ?staleCp, ?activeTurn, ?surface, ?lockedTests, ?untrusted,
          ?interrupted, ?circuitOpen, ?baseAdv, ?failureKind, ?sameDigest, ?exhausted⟩
  · intro hStep
    unfold stepRepair at hStep
    cases hCan : canScheduleRepair s r with
    | false =>
      simp [hCan] at hStep
    | true =>
      simp [hCan] at hStep
      subst hStep
      unfold canScheduleRepair at hCan
      simp only [Bool.and_eq_true, decide_eq_true_eq, Bool.not_eq_true'] at hCan
      rcases hCan with ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨_, hLt⟩, hCp⟩, hIdle⟩, _⟩, _⟩, _⟩, _⟩, _⟩, _⟩, _⟩, _⟩, _⟩
      refine ⟨hCp, hIdle, ?_⟩
      unfold repairFuel
      generalize h : effectiveMaxRepairAttempts s = n at hLt
      unfold effectiveMaxRepairAttempts at h ⊢
      dsimp only
      omega
  · intro hNe
    have hDec : decide (r.checkpointRef = s.latestCheckpointRef) = false := decide_eq_false hNe
    simp [stepRepair, canScheduleRepair, hDec]
  · intro hAct
    simp [stepRepair, canScheduleRepair, hAct]
  · intro hSurf
    simp [stepRepair, canScheduleRepair, hSurf]
  · intro hLocked
    simp [stepRepair, canScheduleRepair, hLocked]
  · intro hUntr
    simp [stepRepair, canScheduleRepair, hUntr]
  · intro hInt
    simp [stepRepair, canScheduleRepair, hInt]
  · intro hCirc
    simp [stepRepair, canScheduleRepair, hCirc]
  · intro hBase
    simp [stepRepair, canScheduleRepair, hBase]
  · intro hFk
    have hBeq : (r.failureKind == some .commandExit) = false := beq_false_of_ne hFk
    simp [stepRepair, canScheduleRepair, hBeq]
  · intro d hPrev hCurr
    simp [stepRepair, canScheduleRepair, digestDiffersFromLast, hPrev, hCurr]
  · intro hGe
    have hNotLt : ¬ (s.repairAttemptsSinceUser < effectiveMaxRepairAttempts s) := Nat.not_lt_of_ge hGe
    have hDec : decide (s.repairAttemptsSinceUser < effectiveMaxRepairAttempts s) = false :=
      decide_eq_false hNotLt
    simp [stepRepair, canScheduleRepair, hDec]

/-! ## 3. Decision Remote Scope Authorization (`INV-DEC-002`) -/

/-- Authentication scope (`local`, `full` remote, `supervisor` remote). -/
inductive RemoteScope where
  | local
  | full
  | supervisor
  deriving DecidableEq, Repr

/-- Unified `Decision` kinds (`docs/05` §4.1). -/
inductive DecisionKind where
  | planApproval
  | permission
  | question
  | adopt
  | repairExhausted
  | failover
  | contextProposal
  deriving DecidableEq, Repr

/-- Server-derived sandbox execution mode for verification approval decisions. -/
inductive SandboxMode where
  | osSandbox
  | humanApprovedUnsandboxed
  deriving DecidableEq, Repr

/-- Server-derived context checked by `authorizeDecisionResolution`. -/
structure DecisionResolutionContext where
  kind : DecisionKind
  serverDerivedSandboxMode : Option SandboxMode
  hasCustomNote : Bool
  hasExtraCommands : Bool
  recordsToSharedContext : Bool
  requiresOwner : Bool
  deriving DecidableEq, Repr

/--
Server-side payload authorization (`authorizeDecisionResolution`, §4.1):
prevents `supervisor` remote tokens from approving unsandboxed verification,
injecting custom free-text notes, writing `SharedContext`, adopting/PRing,
handling failover/repair exhaustion, or approving `extraAllowedCommands`.
-/
def authorizeDecisionResolution (scope : RemoteScope)
    (ctx : DecisionResolutionContext) : Bool :=
  match scope with
  | .local => true
  | .full => true
  | .supervisor =>
    if ctx.hasCustomNote || ctx.hasExtraCommands || ctx.recordsToSharedContext then
      false
    else if ctx.requiresOwner then false
    else if ctx.serverDerivedSandboxMode == some .humanApprovedUnsandboxed then
      false
    else
      match ctx.kind with
      | .planApproval => true
      | .permission => true
      | .question => true
      | .adopt => false
      | .repairExhausted => false
      | .failover => false
      | .contextProposal => false

theorem supervisor_cannot_approve_owner_proposal (ctx : DecisionResolutionContext)
    (h : ctx.requiresOwner = true) : authorizeDecisionResolution .supervisor ctx = false := by
  simp [authorizeDecisionResolution, h]

/--
Invariant 3 (`supervisor_cannot_escalate_via_decision`):
A `supervisor` caller can never pass `authorizeDecisionResolution` for
`human_approved_unsandboxed`, free-text `responseNote`, `SharedContext` mutations,
`adopt`, `repairExhausted`, `failover`, `contextProposal`, or `extraAllowedCommands`.
-/
theorem supervisor_cannot_escalate_via_decision (ctx : DecisionResolutionContext) :
    (ctx.serverDerivedSandboxMode = some .humanApprovedUnsandboxed →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.hasCustomNote = true →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.recordsToSharedContext = true →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.hasExtraCommands = true →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.kind = .adopt →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.kind = .repairExhausted →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.kind = .failover →
      authorizeDecisionResolution .supervisor ctx = false) ∧
    (ctx.kind = .contextProposal →
      authorizeDecisionResolution .supervisor ctx = false) := by
  refine ⟨?unsandboxed, ?note, ?sharedCtx, ?extraCmds, ?adopt, ?repairExh, ?failover, ?ctxProp⟩
  · intro h
    cases hNote : ctx.hasCustomNote <;>
      cases hExtra : ctx.hasExtraCommands <;>
      cases hShared : ctx.recordsToSharedContext <;>
      simp [authorizeDecisionResolution, h, hNote, hExtra, hShared]
  · intro h
    simp [authorizeDecisionResolution, h]
  · intro h
    simp [authorizeDecisionResolution, h]
  · intro h
    simp [authorizeDecisionResolution, h]
  · intro h
    cases hNote : ctx.hasCustomNote <;>
      cases hExtra : ctx.hasExtraCommands <;>
      cases hShared : ctx.recordsToSharedContext <;>
      cases hSb : ctx.serverDerivedSandboxMode <;>
      simp [authorizeDecisionResolution, h, hNote, hExtra, hShared, hSb]
  · intro h
    cases hNote : ctx.hasCustomNote <;>
      cases hExtra : ctx.hasExtraCommands <;>
      cases hShared : ctx.recordsToSharedContext <;>
      cases hSb : ctx.serverDerivedSandboxMode <;>
      simp [authorizeDecisionResolution, h, hNote, hExtra, hShared, hSb]
  · intro h
    cases hNote : ctx.hasCustomNote <;>
      cases hExtra : ctx.hasExtraCommands <;>
      cases hShared : ctx.recordsToSharedContext <;>
      cases hSb : ctx.serverDerivedSandboxMode <;>
      simp [authorizeDecisionResolution, h, hNote, hExtra, hShared, hSb]
  · intro h
    cases hNote : ctx.hasCustomNote <;>
      cases hExtra : ctx.hasExtraCommands <;>
      cases hShared : ctx.recordsToSharedContext <;>
      cases hSb : ctx.serverDerivedSandboxMode <;>
      simp [authorizeDecisionResolution, h, hNote, hExtra, hShared, hSb]

/-! ## 4. Static Execution Plan v1 Validation (`INV-PLN-001`) -/

/-- `MAX_PLAN_NODES = 8` (`docs/05` §5.1). -/
def maxPlanNodes : Nat := 8

/-- `MAX_PLAN_DEPTH = 3` (`docs/05` §5.1). -/
def maxPlanDepth : Nat := 3

/-- Static Execution Plan node stage. -/
inductive PlanNodeStage where
  | contract
  | implement
  | audit
  deriving DecidableEq, Repr

/-- Validated node definition in a Static Execution Plan v1. -/
structure PlanNode where
  id : Nat
  stage : PlanNodeStage
  repoId : Nat
  dependsOn : List Nat
  deriving DecidableEq, Repr

/-- Checks that `id` does not appear in `nodes`. -/
def idNotIn (id : Nat) : List PlanNode → Bool
  | [] => true
  | n :: rest => decide (n.id ≠ id) && idNotIn id rest

/-- Checks that all node IDs in `nodes` are pairwise distinct. -/
def hasUniqueIds : List PlanNode → Bool
  | [] => true
  | n :: rest => idNotIn n.id rest && hasUniqueIds rest

/-- Looks up a node by `id`. -/
def findPlanNode (nodes : List PlanNode) (id : Nat) : Option PlanNode :=
  nodes.find? (fun n => n.id == id)

/-- Computes bounded dependency depth (`1..fuel`) while enforcing single-parent (`dependsOn.length ≤ 1`). -/
def resolveDepth (nodes : List PlanNode) : Nat → Nat → Option Nat
  | 0, _ => none
  | fuel + 1, id =>
    match findPlanNode nodes id with
    | none => none
    | some n =>
      match n.dependsOn with
      | [] => some 1
      | [parentId] =>
        match resolveDepth nodes fuel parentId with
        | none => none
        | some d => some (d + 1)
      | _ => none

/-- Static Plan validator matching §5.1 (`MAX_PLAN_NODES = 8`, `MAX_PLAN_DEPTH = 3`, single-parent, single-repo). -/
def validateExecutionPlan (nodes : List PlanNode) : Bool :=
  match nodes with
  | [] => false
  | first :: _ =>
    decide (nodes.length ≤ maxPlanNodes) &&
    hasUniqueIds nodes &&
    nodes.all (fun n =>
      decide (n.repoId = first.repoId) &&
      decide (n.dependsOn.length ≤ 1) &&
      (resolveDepth nodes maxPlanDepth n.id).isSome)

/-- Direct dependency relation `DependsOn nodes childId parentId`. -/
def DependsOn (nodes : List PlanNode) (childId parentId : Nat) : Prop :=
  ∃ n ∈ nodes, n.id = childId ∧ parentId ∈ n.dependsOn

/-- Non-empty transitive dependency reachability `DependsPlus nodes x y` (1 or more steps). -/
inductive DependsPlus (nodes : List PlanNode) : Nat → Nat → Prop where
  | single {x y : Nat} : DependsOn nodes x y → DependsPlus nodes x y
  | step {x y z : Nat} : DependsOn nodes x y → DependsPlus nodes y z → DependsPlus nodes x z

private theorem idNotIn_spec {id : Nat} {nodes : List PlanNode}
    (h : idNotIn id nodes = true) {n : PlanNode} (hMem : n ∈ nodes) :
    n.id ≠ id := by
  induction nodes with
  | nil => cases hMem
  | cons hd tl ih =>
    simp only [idNotIn, Bool.and_eq_true, decide_eq_true_eq] at h
    rw [List.mem_cons] at hMem
    rcases hMem with rfl | hTl
    · exact h.1
    · exact ih h.2 hTl

theorem findPlanNode_of_mem {nodes : List PlanNode}
    (hUniq : hasUniqueIds nodes = true) {n : PlanNode} (hMem : n ∈ nodes) :
    findPlanNode nodes n.id = some n := by
  induction nodes with
  | nil => cases hMem
  | cons hd tl ih =>
    simp only [hasUniqueIds, Bool.and_eq_true] at hUniq
    unfold findPlanNode
    simp only [List.find?]
    rw [List.mem_cons] at hMem
    cases hEq : (hd.id == n.id) with
    | true =>
      have hId : hd.id = n.id := beq_iff_eq.mp hEq
      rcases hMem with rfl | hTl
      · rfl
      · exfalso
        exact idNotIn_spec hUniq.1 hTl hId.symm
    | false =>
      have hNe : hd.id ≠ n.id := fun h => by simp [h] at hEq
      rcases hMem with rfl | hTl
      · contradiction
      · exact ih hUniq.2 hTl

theorem resolveDepth_le_fuel (nodes : List PlanNode) (fuel id d : Nat)
    (hRes : resolveDepth nodes fuel id = some d) :
    1 ≤ d ∧ d ≤ fuel := by
  induction fuel generalizing id d with
  | zero =>
    simp [resolveDepth] at hRes
  | succ k ih =>
    simp only [resolveDepth] at hRes
    cases hFind : findPlanNode nodes id with
    | none =>
      simp only [hFind] at hRes
      cases hRes
    | some n =>
      simp only [hFind] at hRes
      cases hDep : n.dependsOn with
      | nil =>
        simp only [hDep] at hRes
        injection hRes with hEq
        subst hEq
        omega
      | cons p rest =>
        simp only [hDep] at hRes
        cases rest with
        | nil =>
          cases hRec : resolveDepth nodes k p with
          | none =>
            simp only [hRec] at hRes
            cases hRes
          | some dp =>
            simp only [hRec] at hRes
            injection hRes with hEq
            have hBounds := ih p dp hRec
            omega
        | cons _ _ =>
          cases hRes

theorem resolveDepth_mono {nodes : List PlanNode} {f1 f2 id d : Nat}
    (hLe : f1 ≤ f2) (hRes : resolveDepth nodes f1 id = some d) :
    resolveDepth nodes f2 id = some d := by
  induction f1 generalizing f2 id d with
  | zero =>
    simp [resolveDepth] at hRes
  | succ k ih =>
    cases f2 with
    | zero => omega
    | succ k2 =>
      have hK : k ≤ k2 := by omega
      simp only [resolveDepth] at hRes ⊢
      cases hFind : findPlanNode nodes id with
      | none =>
        simp only [hFind] at hRes
        cases hRes
      | some n =>
        simp only [hFind] at hRes ⊢
        cases hDep : n.dependsOn with
        | nil =>
          simp only [hDep] at hRes ⊢
          exact hRes
        | cons p rest =>
          simp only [hDep] at hRes ⊢
          cases rest with
          | nil =>
            cases hRec : resolveDepth nodes k p with
            | none =>
              simp only [hRec] at hRes
              cases hRes
            | some dp =>
              simp only [hRec] at hRes
              have hRec2 := ih hK hRec
              simp only [hRec2]
              exact hRes
          | cons _ _ =>
            cases hRes

theorem resolveDepth_unique (nodes : List PlanNode) (f1 f2 id d1 d2 : Nat)
    (h1 : resolveDepth nodes f1 id = some d1)
    (h2 : resolveDepth nodes f2 id = some d2) :
    d1 = d2 := by
  have hM1 := resolveDepth_mono (Nat.le_max_left f1 f2) h1
  have hM2 := resolveDepth_mono (Nat.le_max_right f1 f2) h2
  rw [hM1] at hM2
  injection hM2

theorem resolveDepth_step_lt {nodes : List PlanNode}
    (hUniq : hasUniqueIds nodes = true)
    {child parent fuel dc : Nat}
    (hFuel : fuel ≤ maxPlanDepth)
    (hDep : DependsOn nodes child parent)
    (hChild : resolveDepth nodes fuel child = some dc) :
    ∃ dp, resolveDepth nodes maxPlanDepth parent = some dp ∧ dp < dc := by
  rcases hDep with ⟨n, hMem, hId, hParentMem⟩
  cases fuel with
  | zero =>
    simp [resolveDepth] at hChild
  | succ k =>
    have hFind : findPlanNode nodes child = some n := by
      rw [← hId]
      exact findPlanNode_of_mem hUniq hMem
    simp only [resolveDepth, hFind] at hChild
    cases hDeps : n.dependsOn with
    | nil =>
      rw [hDeps] at hParentMem
      cases hParentMem
    | cons p rest =>
      simp only [hDeps] at hChild
      rw [hDeps] at hParentMem
      cases rest with
      | nil =>
        have hP : parent = p := by
          simp only [List.mem_singleton] at hParentMem
          exact hParentMem
        subst hP
        cases hRec : resolveDepth nodes k parent with
        | none =>
          simp only [hRec] at hChild
          cases hChild
        | some dp =>
          simp only [hRec] at hChild
          injection hChild with hEq
          have hKLe : k ≤ maxPlanDepth := by omega
          exact ⟨dp, resolveDepth_mono hKLe hRec, by omega⟩
      | cons _ _ =>
        cases hChild

theorem dependsPlus_depth_lt {nodes : List PlanNode}
    (hUniq : hasUniqueIds nodes = true)
    {x y dx : Nat}
    (hPlus : DependsPlus nodes x y)
    (hDx : resolveDepth nodes maxPlanDepth x = some dx) :
    ∃ dy, resolveDepth nodes maxPlanDepth y = some dy ∧ dy < dx := by
  induction hPlus generalizing dx with
  | single hDep =>
    exact resolveDepth_step_lt hUniq (Nat.le_refl _) hDep hDx
  | step hDep _ ih =>
    obtain ⟨dy, hDy, hLt1⟩ := resolveDepth_step_lt hUniq (Nat.le_refl _) hDep hDx
    obtain ⟨dz, hDz, hLt2⟩ := ih hDy
    exact ⟨dz, hDz, Nat.lt_trans hLt2 hLt1⟩

/--
Invariant 4 (`static_plan_acyclic_single_parent_and_bounded`):
Any plan passing `validateExecutionPlan` has `1 ≤ nodes.length ≤ 8`,
every node has at most one parent (`dependsOn.length ≤ 1`), single-repository
consistency, dependency depth `≤ 3`, and no dependency cycle (`¬ DependsPlus nodes x x`).
-/
theorem static_plan_acyclic_single_parent_and_bounded
    (nodes : List PlanNode)
    (hValid : validateExecutionPlan nodes = true) :
    (1 ≤ nodes.length ∧ nodes.length ≤ maxPlanNodes) ∧
    (∀ n ∈ nodes, n.dependsOn.length ≤ 1) ∧
    (∀ first rest, nodes = first :: rest → ∀ n ∈ nodes, n.repoId = first.repoId) ∧
    (∀ n ∈ nodes, ∃ d, resolveDepth nodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧
    (∀ x : Nat, ¬ DependsPlus nodes x x) := by
  cases nodes with
  | nil =>
    simp [validateExecutionPlan] at hValid
  | cons first rest =>
    unfold validateExecutionPlan at hValid
    simp only [Bool.and_eq_true, decide_eq_true_eq, List.all_eq_true] at hValid
    rcases hValid with ⟨⟨hLen, hUniq⟩, hAll⟩
    refine ⟨⟨by simp only [List.length_cons]; omega, hLen⟩, ?singleParent, ?singleRepo, ?boundedDepth, ?acyclic⟩
    · intro n hMem
      have hN := hAll n hMem
      exact hN.1.2
    · intro f r hEq n hMem
      injection hEq with hF _
      subst hF
      have hN := hAll n hMem
      exact hN.1.1
    · intro n hMem
      have hN := hAll n hMem
      simp only [Option.isSome_iff_exists] at hN
      obtain ⟨d, hDepth⟩ := hN.2
      have hBounds := resolveDepth_le_fuel (first :: rest) maxPlanDepth n.id d hDepth
      exact ⟨d, hDepth, hBounds.1, hBounds.2⟩
    · intro x hCycle
      have hStart : ∃ n ∈ (first :: rest), n.id = x := by
        cases hCycle with
        | single hDep =>
          rcases hDep with ⟨n, hMem, hId, _⟩
          exact ⟨n, hMem, hId⟩
        | step hDep _ =>
          rcases hDep with ⟨n, hMem, hId, _⟩
          exact ⟨n, hMem, hId⟩
      obtain ⟨n, hMem, rfl⟩ := hStart
      have hN := hAll n hMem
      simp only [Option.isSome_iff_exists] at hN
      obtain ⟨dx, hDx⟩ := hN.2
      obtain ⟨dx', hDx', hLt⟩ := dependsPlus_depth_lt hUniq hCycle hDx
      have hEq := resolveDepth_unique (first :: rest) maxPlanDepth maxPlanDepth n.id dx dx' hDx hDx'
      omega

/-! ## 5. 承認済み Plan の単親監査と Base 再検証 (INV-PLN-003) -/

inductive ReviewVerdict where
  | approve | requestChanges | comment
  deriving DecidableEq

inductive Independence where
  | independent | degraded
  deriving DecidableEq

structure ReviewState where
  reviewRepairRemaining : Nat
  rejectedHeadTreeHashes : List String

structure ReviewInput where
  headTree : String
  verdict : ReviewVerdict
  independence : Independence
  trust : TrustLevel
  surfaceTouched : Bool
  lockedTestsTouched : Bool
  interrupted : Bool
  activeTurn : Bool
  adoptable : Bool

/-- trust は実装・監査スレッドと対象ターンの信頼度を合わせたもの。 -/
def stepReview (s : ReviewState) (r : ReviewInput) : Option ReviewState :=
  if r.trust = .untrusted ∨ r.independence = .degraded ∨ r.surfaceTouched = true ∨
     r.lockedTestsTouched = true ∨ r.interrupted = true ∨ r.activeTurn = true ∨
     r.headTree ∈ s.rejectedHeadTreeHashes ∨ s.reviewRepairRemaining = 0 ∨
     r.verdict ≠ .requestChanges ∨ r.adoptable = false then none
  else some ⟨s.reviewRepairRemaining - 1, r.headTree :: s.rejectedHeadTreeHashes⟩

theorem review_fuel_decreases (s next : ReviewState) (r : ReviewInput)
    (h : stepReview s r = some next) :
    next.reviewRepairRemaining < s.reviewRepairRemaining ∧
    next.rejectedHeadTreeHashes = r.headTree :: s.rejectedHeadTreeHashes := by
  unfold stepReview at h
  split at h
  · contradiction
  · rename_i safe
    have pos : s.reviewRepairRemaining ≠ 0 := by
      intro hz
      exact safe (by simp [hz])
    cases h
    exact ⟨Nat.sub_lt (Nat.pos_of_ne_zero pos) (by decide), rfl⟩

def reviewBlocked (s : ReviewState) (r : ReviewInput) : Prop :=
  r.trust = .untrusted ∨ r.independence = .degraded ∨ r.surfaceTouched = true ∨
  r.lockedTestsTouched = true ∨ r.interrupted = true ∨ r.activeTurn = true ∨
  r.headTree ∈ s.rejectedHeadTreeHashes ∨ s.reviewRepairRemaining = 0

theorem review_stops_on_guard (s : ReviewState) (r : ReviewInput)
    (h : reviewBlocked s r) : stepReview s r = none := by
  unfold stepReview
  unfold reviewBlocked at h
  rcases h with h|h|h|h|h|h|h|h <;> simp [h]

inductive ReviewAction where
  | autoStep (r : ReviewInput)
  | humanSteerReset (scope : RemoteScope) (maxRounds : Nat)

/-- 監査再開の権限はローカル所有者も full として表す。却下履歴はリセットしない。 -/
def applyReviewAction (s : ReviewState) : ReviewAction → Option ReviewState
  | .autoStep r => stepReview s r
  | .humanSteerReset .full n => some { s with reviewRepairRemaining := n }
  | .humanSteerReset _ _ => none

/-- 最初の停止で打ち切り、終了状態と実際に自動差し戻しした head の列を返す。 -/
def runReviewTrace (s : ReviewState) : List ReviewAction → ReviewState × List String
  | [] => (s, [])
  | a :: rest =>
    match applyReviewAction s a with
    | none => (s, [])
    | some next =>
      let (last, heads) := runReviewTrace next rest
      match a with
      | .autoStep r => (last, r.headTree :: heads)
      | .humanSteerReset _ _ => (last, heads)

/-- 先頭の成功で消費した回数と却下済み head を帰納仮定に渡す。
    どの長さの周期も許さず、開始前の却下履歴とも重ならない。 -/
theorem review_trace_bounded (s : ReviewState) (actions : List ReviewAction)
    (noReset : ∀ n, ReviewAction.humanSteerReset .full n ∉ actions) :
    let (last, heads) := runReviewTrace s actions
    heads.length + last.reviewRepairRemaining ≤ s.reviewRepairRemaining ∧
    heads.length ≤ s.reviewRepairRemaining ∧ heads.Nodup ∧
    ∀ h ∈ heads, h ∉ s.rejectedHeadTreeHashes := by
  induction actions generalizing s with
  | nil => simp [runReviewTrace]
  | cons a rest ih =>
    have tail := fun n => fun h => noReset n (List.mem_cons_of_mem a h)
    cases a with
    | humanSteerReset scope n =>
      cases scope with
      | full => exact False.elim (noReset n (by simp))
      | «local» | supervisor => simp [runReviewTrace, applyReviewAction]
    | autoStep r =>
      cases step : stepReview s r with
      | none => simp [runReviewTrace, applyReviewAction, step]
      | some next =>
        obtain ⟨decreased, history⟩ := review_fuel_decreases s next r step
        have fresh : r.headTree ∉ s.rejectedHeadTreeHashes := by
          intro dup
          have stop := review_stops_on_guard s r (by unfold reviewBlocked; simp [dup])
          simp [step] at stop
        have inductionResult := ih next tail
        simp only [runReviewTrace, applyReviewAction, step]
        cases result : runReviewTrace next rest with
        | mk last heads =>
          rw [result] at inductionResult
          obtain ⟨bound, _, unique, disjoint⟩ := inductionResult
          rw [history] at disjoint
          refine ⟨?_, ?_, List.nodup_cons.mpr ⟨?_, unique⟩, ?_⟩
          · simp only [List.length_cons]; omega
          · simp only [List.length_cons]; omega
          · exact fun dup => disjoint _ dup (by simp)
          · intro h mem
            rcases List.mem_cons.mp mem with eq | old
            · exact eq ▸ fresh
            · exact fun dup => disjoint _ old (List.mem_cons_of_mem _ dup)

/-- 途中で回数が増えた区間には必ず full の人間による再開が含まれる。
    1 ステップの区間にも適用でき、supervisor は増加させられない。 -/
theorem review_increase_requires_human (s : ReviewState) (actions : List ReviewAction)
    (increased : (runReviewTrace s actions).1.reviewRepairRemaining > s.reviewRepairRemaining) :
    ∃ n, ReviewAction.humanSteerReset .full n ∈ actions := by
  induction actions generalizing s with
  | nil => simp [runReviewTrace] at increased
  | cons a rest ih =>
    cases a with
    | humanSteerReset scope n =>
      cases scope with
      | full => exact ⟨n, by simp⟩
      | «local» | supervisor => simp [runReviewTrace, applyReviewAction] at increased
    | autoStep r =>
      cases step : stepReview s r with
      | none => simp [runReviewTrace, applyReviewAction, step] at increased
      | some next =>
        have decreased := (review_fuel_decreases s next r step).1
        simp only [runReviewTrace, applyReviewAction, step] at increased
        obtain ⟨n, mem⟩ := ih next (Nat.lt_trans decreased increased)
        exact ⟨n, List.mem_cons_of_mem _ mem⟩

/-- ローカル Base 進行時、監査済みの head と同じ候補に限り承認を継承する。 -/
def carryApproval (r : ReviewInput) (prevHeadTree prevSpec newSpec : String) : Bool :=
  decide (r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = .approve ∧
    r.independence = .independent ∧ prevSpec = newSpec ∧ r.trust = .trusted ∧
    r.surfaceTouched = false ∧ r.lockedTestsTouched = false)

theorem carry_requires_independent_approval (r : ReviewInput) (prevHeadTree prevSpec newSpec : String)
    (h : carryApproval r prevHeadTree prevSpec newSpec = true) :
    r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = .approve ∧
    r.independence = .independent ∧ prevSpec = newSpec ∧ r.trust = .trusted ∧
    r.surfaceTouched = false ∧ r.lockedTestsTouched = false := by
  exact of_decide_eq_true h

/-! ## 6. Composite Evidence & Decision Safety Contract -/

/--
Phase 7 / 7.5 Evidence Plane, Bounded Self-Healing, Decision Remote Scope, and
Static Execution Plan v1 統合安全契約定理。
-/
theorem evidenceAndDecisionSafety_invariants
    (run : VerificationRun)
    (adoptCtx : AdoptContext)
    (repairState nextRepair : RepairState)
    (repairResult : RepairTriggerResult)
    (decisionCtx : DecisionResolutionContext)
    (review next : ReviewState) (r : ReviewInput) (actions : List ReviewAction)
    (prevHeadTree prevSpec newSpec : String)
    (planNodes : List PlanNode) :
    (repairState.autoRepairEnabled = false →
      (repairState.inFlightGoalActive = true → effectiveMaxRepairAttempts repairState = 1) ∧
      (repairState.inFlightGoalActive = false → effectiveMaxRepairAttempts repairState = 0)) ∧
    (decisionCtx.requiresOwner = true → authorizeDecisionResolution .supervisor decisionCtx = false) ∧
    (canAdopt run adoptCtx = true →
      run.status = .passed ∧
      run.requestedScope = .fullAdoptable ∧
      run.adoptable = true ∧
      run.upstreamLockedTestsTouched = false ∧
      run.headTreeHash = some adoptCtx.liveWorktreeTreeHash ∧
      run.baseSha = some adoptCtx.currentBaseSha ∧
      run.specHash = adoptCtx.currentSpecHash ∧
      run.mergedTreeHash = some adoptCtx.targetTreeHash ∧
      isStale run adoptCtx = false) ∧
    ((stepRepair repairState repairResult = some nextRepair →
        repairResult.checkpointRef = repairState.latestCheckpointRef ∧
        repairState.hasActiveTurn = false ∧
        repairFuel nextRepair < repairFuel repairState) ∧
      (repairResult.checkpointRef ≠ repairState.latestCheckpointRef →
        stepRepair repairState repairResult = none) ∧
      (repairState.hasActiveTurn = true →
        stepRepair repairState repairResult = none) ∧
      (repairResult.verificationSurfaceTouched = true →
        stepRepair repairState repairResult = none) ∧
      (repairResult.upstreamLockedTestsTouched = true →
        stepRepair repairState repairResult = none) ∧
      (repairResult.trustLevel = .untrusted →
        stepRepair repairState repairResult = none) ∧
      (repairState.lastTurnInterrupted = true →
        stepRepair repairState repairResult = none) ∧
      (repairState.circuitOpenOrUnavailable = true →
        stepRepair repairState repairResult = none) ∧
      (repairResult.failedAfterBaseAdvance = true →
        stepRepair repairState repairResult = none) ∧
      (repairResult.failureKind ≠ some .commandExit →
        stepRepair repairState repairResult = none) ∧
      (∀ d : String,
        repairState.lastFailedLogDigest = some d →
        repairResult.logDigest = some d →
        stepRepair repairState repairResult = none) ∧
      (effectiveMaxRepairAttempts repairState ≤ repairState.repairAttemptsSinceUser →
        stepRepair repairState repairResult = none)) ∧
    ((decisionCtx.serverDerivedSandboxMode = some .humanApprovedUnsandboxed →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.hasCustomNote = true →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.recordsToSharedContext = true →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.hasExtraCommands = true →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.kind = .adopt →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.kind = .repairExhausted →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.kind = .failover →
        authorizeDecisionResolution .supervisor decisionCtx = false) ∧
      (decisionCtx.kind = .contextProposal →
        authorizeDecisionResolution .supervisor decisionCtx = false)) ∧
    (stepReview review r = some next →
      next.reviewRepairRemaining < review.reviewRepairRemaining ∧
      next.rejectedHeadTreeHashes = r.headTree :: review.rejectedHeadTreeHashes) ∧
    (reviewBlocked review r → stepReview review r = none) ∧
    ((∀ n, ReviewAction.humanSteerReset .full n ∉ actions) →
      (runReviewTrace review actions).2.length ≤ review.reviewRepairRemaining ∧
      (runReviewTrace review actions).2.Nodup) ∧
    ((runReviewTrace review actions).1.reviewRepairRemaining > review.reviewRepairRemaining →
      ∃ n, ReviewAction.humanSteerReset .full n ∈ actions) ∧
    (carryApproval r prevHeadTree prevSpec newSpec = true →
      r.headTree = prevHeadTree ∧ r.adoptable = true ∧ r.verdict = .approve ∧
      r.independence = .independent ∧ prevSpec = newSpec ∧ r.trust = .trusted ∧
      r.surfaceTouched = false ∧ r.lockedTestsTouched = false) ∧
    (validateExecutionPlan planNodes = true →
      (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧
      (∀ n ∈ planNodes, n.dependsOn.length ≤ 1) ∧
      (∀ first rest, planNodes = first :: rest → ∀ n ∈ planNodes, n.repoId = first.repoId) ∧
      (∀ n ∈ planNodes, ∃ d, resolveDepth planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧
      (∀ x : Nat, ¬ DependsPlus planNodes x x)) := by
  refine ⟨implicit_repair_bound repairState, supervisor_cannot_approve_owner_proposal decisionCtx, ?adoptGate, ?repairLoop, ?supervisorScope, ?fuel, ?guards, ?trace, ?increase, ?carry, ?staticPlan⟩
  · intro hCan
    exact adopt_requires_full_scope_and_live_tree_match run adoptCtx hCan
  · exact repair_fuel_strictly_decreasing_and_race_free repairState nextRepair repairResult
  · exact supervisor_cannot_escalate_via_decision decisionCtx
  · exact review_fuel_decreases review next r
  · exact review_stops_on_guard review r
  · intro noReset
    have bounded := review_trace_bounded review actions noReset
    cases result : runReviewTrace review actions with
    | mk last heads =>
      rw [result] at bounded
      exact ⟨bounded.2.1, bounded.2.2.1⟩
  · exact review_increase_requires_human review actions
  · exact carry_requires_independent_approval r prevHeadTree prevSpec newSpec
  · intro hValid
    exact static_plan_acyclic_single_parent_and_bounded planNodes hValid

end EvidenceDecision

