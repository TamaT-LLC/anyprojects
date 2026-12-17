/-!
# VerifiedFanInAndRouting

Standalone Lean 4 formalization of Phase 8 Verified Fan-In & Routing invariants
(`docs/05-evidence-and-decision-plane-spec.md` §5, §7, `AC-801`–`AC-804`):

1. `v2_plan_acyclic_bounded_and_fanin_gated`:
   `validatePlanV2 nodes = true` guarantees `1 ≤ nodes.length ≤ 8`,
   depth `≤ 3`, strict acyclicity (`∀ x, ¬ DependsPlus nodes x x`), and that
   multi-parent fan-in (`dependsOn.length > 1`) is permitted ONLY for `audit`
   nodes whose every parent resolves to a same-repo `implement` node.
2. `integration_train_adopt_requires_combined_verification_and_live_trees`:
   `canAdoptIntegrationTrain train ctx = true` guarantees a non-empty member list
   where every member has `full_adoptable` passed verification matching its live
   worktree tree hash, current `baseSha`, and current `specHash`, AND the
   combined merged tree passed `full_adoptable` verification on current base & spec.
3. `red_green_requires_base_fail_and_merged_pass`:
   `isRedGreenProofSatisfied proof expectedBase expectedMerged = true` guarantees
   non-empty repro commands, matching `baseSha` and `mergedTreeHash`,
   `redExitCode = some r` with `r ≠ 0`, and `greenExitCode = some 0`
   (and `redExitCode = some 0` never satisfies Red->Green).
4. `non_git_manifest_never_enables_git_adopt`:
   `canAdoptGitForWorkspaceRun run` is ALWAYS `false` for non-Git manifest runs,
   and `isManifestStale recorded live = true ↔ live ≠ recorded`.

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace VerifiedFanIn

/-! ## 1. Phase 8 Execution Plan v2 (Bounded, Acyclic, Fan-In Gated) -/

/-- `MAX_PLAN_NODES = 8` (`docs/05` §5.1). -/
def maxPlanNodes : Nat := 8

/-- `MAX_PLAN_DEPTH = 3` (`docs/05` §5.1). -/
def maxPlanDepth : Nat := 3

/-- Execution Plan node stage. -/
inductive PlanNodeStage where
  | contract
  | implement
  | audit
  deriving DecidableEq, Repr

/-- Execution Plan v2 node definition (allows multi-repo and `audit` fan-in). -/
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

/-- Computes the maximum optional depth over a list of parent IDs. -/
def maxDepthWith (f : Nat → Option Nat) : List Nat → Option Nat
  | [] => some 0
  | p :: ps =>
    match f p, maxDepthWith f ps with
    | some d1, some d2 => some (Nat.max d1 d2)
    | _, _ => none

/-- Computes bounded dependency depth (`1..fuel`) across arbitrary parent lists. -/
def resolveDepthV2 (nodes : List PlanNode) : Nat → Nat → Option Nat
  | 0, _ => none
  | fuel + 1, id =>
    match findPlanNode nodes id with
    | none => none
    | some n =>
      match n.dependsOn with
      | [] => some 1
      | _ :: _ =>
        match maxDepthWith (resolveDepthV2 nodes fuel) n.dependsOn with
        | none => none
        | some maxD => some (maxD + 1)

/-- Enforces that `dependsOn.length > 1` is only allowed for `audit` over same-repo `implement` parents. -/
def isValidFanInParents (nodes : List PlanNode) (child : PlanNode) : Bool :=
  if decide (child.dependsOn.length ≤ 1) then
    true
  else
    (child.stage == .audit) &&
    child.dependsOn.all (fun pid =>
      match findPlanNode nodes pid with
      | none => false
      | some parent => (parent.stage == .implement) && (parent.repoId == child.repoId))

/-- Phase 8 v2 static execution plan validator (`AC-801`, `AC-802`). -/
def validatePlanV2 (nodes : List PlanNode) : Bool :=
  !nodes.isEmpty &&
  decide (nodes.length ≤ maxPlanNodes) &&
  hasUniqueIds nodes &&
  nodes.all (fun n =>
    (resolveDepthV2 nodes maxPlanDepth n.id).isSome &&
    isValidFanInParents nodes n)

/-- Direct dependency relation `DependsOn nodes childId parentId`. -/
def DependsOn (nodes : List PlanNode) (childId parentId : Nat) : Prop :=
  ∃ n ∈ nodes, n.id = childId ∧ parentId ∈ n.dependsOn

/-- Non-empty transitive dependency reachability `DependsPlus nodes x y`. -/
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

theorem findPlanNode_some_mem {nodes : List PlanNode} {id : Nat} {p : PlanNode}
    (hFind : findPlanNode nodes id = some p) :
    p ∈ nodes ∧ p.id = id := by
  induction nodes with
  | nil =>
    simp [findPlanNode] at hFind
  | cons hd tl ih =>
    unfold findPlanNode at hFind
    simp only [List.find?] at hFind
    cases hEq : (hd.id == id) with
    | true =>
      simp only [hEq] at hFind
      injection hFind with hP
      subst hP
      exact ⟨List.Mem.head _, beq_iff_eq.mp hEq⟩
    | false =>
      simp only [hEq] at hFind
      obtain ⟨hMem, hId⟩ := ih hFind
      exact ⟨List.Mem.tail _ hMem, hId⟩

theorem maxDepthWith_mem {f : Nat → Option Nat} {ps : List Nat} {maxD p : Nat}
    (hRes : maxDepthWith f ps = some maxD) (hMem : p ∈ ps) :
    ∃ d, f p = some d ∧ d ≤ maxD := by
  induction ps generalizing maxD with
  | nil => cases hMem
  | cons hd tl ih =>
    unfold maxDepthWith at hRes
    cases hHd : f hd with
    | none =>
      simp only [hHd] at hRes
      cases hRes
    | some d1 =>
      cases hTl : maxDepthWith f tl with
      | none =>
        simp only [hHd, hTl] at hRes
        cases hRes
      | some d2 =>
        simp only [hHd, hTl] at hRes
        injection hRes with hEq
        subst hEq
        rw [List.mem_cons] at hMem
        rcases hMem with rfl | hMemTl
        · exact ⟨d1, hHd, Nat.le_max_left d1 d2⟩
        · obtain ⟨d, hFp, hLe⟩ := ih hTl hMemTl
          exact ⟨d, hFp, Nat.le_trans hLe (Nat.le_max_right d1 d2)⟩

theorem maxDepthWith_le_fuel {f : Nat → Option Nat} {ps : List Nat} {k maxD : Nat}
    (hBound : ∀ p d, f p = some d → d ≤ k)
    (hRes : maxDepthWith f ps = some maxD) :
    maxD ≤ k := by
  induction ps generalizing maxD with
  | nil =>
    simp only [maxDepthWith] at hRes
    injection hRes with hEq
    omega
  | cons hd tl ih =>
    unfold maxDepthWith at hRes
    cases hHd : f hd with
    | none =>
      simp only [hHd] at hRes
      cases hRes
    | some d1 =>
      cases hTl : maxDepthWith f tl with
      | none =>
        simp only [hHd, hTl] at hRes
        cases hRes
      | some d2 =>
        simp only [hHd, hTl] at hRes
        injection hRes with hEq
        subst hEq
        have h1 := hBound hd d1 hHd
        have h2 := ih hTl
        exact Nat.max_le.mpr ⟨h1, h2⟩

theorem maxDepthWith_mono {f1 f2 : Nat → Option Nat} {ps : List Nat} {maxD : Nat}
    (hMono : ∀ p d, f1 p = some d → f2 p = some d)
    (hRes : maxDepthWith f1 ps = some maxD) :
    maxDepthWith f2 ps = some maxD := by
  induction ps generalizing maxD with
  | nil => exact hRes
  | cons hd tl ih =>
    unfold maxDepthWith at hRes ⊢
    cases hHd : f1 hd with
    | none =>
      simp only [hHd] at hRes
      cases hRes
    | some d1 =>
      cases hTl : maxDepthWith f1 tl with
      | none =>
        simp only [hHd, hTl] at hRes
        cases hRes
      | some d2 =>
        simp only [hHd, hTl] at hRes
        have hHd2 := hMono hd d1 hHd
        have hTl2 := ih hTl
        simp only [hHd2, hTl2]
        exact hRes

theorem resolveDepthV2_le_fuel (nodes : List PlanNode) (fuel id d : Nat)
    (hRes : resolveDepthV2 nodes fuel id = some d) :
    1 ≤ d ∧ d ≤ fuel := by
  induction fuel generalizing id d with
  | zero =>
    simp [resolveDepthV2] at hRes
  | succ k ih =>
    simp only [resolveDepthV2] at hRes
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
        cases hMax : maxDepthWith (resolveDepthV2 nodes k) (p :: rest) with
        | none =>
          simp only [hMax] at hRes
          cases hRes
        | some maxD =>
          simp only [hMax] at hRes
          injection hRes with hEq
          subst hEq
          have hLe : maxD ≤ k :=
            maxDepthWith_le_fuel (fun x dx h => (ih x dx h).2) hMax
          omega

theorem resolveDepthV2_mono {nodes : List PlanNode} {f1 f2 id d : Nat}
    (hLe : f1 ≤ f2) (hRes : resolveDepthV2 nodes f1 id = some d) :
    resolveDepthV2 nodes f2 id = some d := by
  induction f1 generalizing f2 id d with
  | zero =>
    simp [resolveDepthV2] at hRes
  | succ k ih =>
    cases f2 with
    | zero => omega
    | succ k2 =>
      have hK : k ≤ k2 := by omega
      simp only [resolveDepthV2] at hRes ⊢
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
          cases hMax : maxDepthWith (resolveDepthV2 nodes k) (p :: rest) with
          | none =>
            simp only [hMax] at hRes
            cases hRes
          | some maxD =>
            simp only [hMax] at hRes
            have hMax2 := maxDepthWith_mono (fun x dx h => ih hK h) hMax
            simp only [hMax2]
            exact hRes

theorem resolveDepthV2_unique (nodes : List PlanNode) (f1 f2 id d1 d2 : Nat)
    (h1 : resolveDepthV2 nodes f1 id = some d1)
    (h2 : resolveDepthV2 nodes f2 id = some d2) :
    d1 = d2 := by
  have hM1 := resolveDepthV2_mono (Nat.le_max_left f1 f2) h1
  have hM2 := resolveDepthV2_mono (Nat.le_max_right f1 f2) h2
  rw [hM1] at hM2
  injection hM2

theorem resolveDepthV2_step_lt {nodes : List PlanNode}
    (hUniq : hasUniqueIds nodes = true)
    {child parent fuel dc : Nat}
    (hFuel : fuel ≤ maxPlanDepth)
    (hDep : DependsOn nodes child parent)
    (hChild : resolveDepthV2 nodes fuel child = some dc) :
    ∃ dp, resolveDepthV2 nodes maxPlanDepth parent = some dp ∧ dp < dc := by
  rcases hDep with ⟨n, hMem, hId, hParentMem⟩
  cases fuel with
  | zero =>
    simp [resolveDepthV2] at hChild
  | succ k =>
    have hFind : findPlanNode nodes child = some n := by
      rw [← hId]
      exact findPlanNode_of_mem hUniq hMem
    simp only [resolveDepthV2, hFind] at hChild
    cases hDeps : n.dependsOn with
    | nil =>
      rw [hDeps] at hParentMem
      cases hParentMem
    | cons p rest =>
      simp only [hDeps] at hChild
      rw [hDeps] at hParentMem
      cases hMax : maxDepthWith (resolveDepthV2 nodes k) (p :: rest) with
      | none =>
        simp only [hMax] at hChild
        cases hChild
      | some maxD =>
        simp only [hMax] at hChild
        injection hChild with hEq
        obtain ⟨dp, hDp, hDpLe⟩ := maxDepthWith_mem hMax hParentMem
        have hKLe : k ≤ maxPlanDepth := by omega
        exact ⟨dp, resolveDepthV2_mono hKLe hDp, by omega⟩

theorem dependsPlusV2_depth_lt {nodes : List PlanNode}
    (hUniq : hasUniqueIds nodes = true)
    {x y dx : Nat}
    (hPlus : DependsPlus nodes x y)
    (hDx : resolveDepthV2 nodes maxPlanDepth x = some dx) :
    ∃ dy, resolveDepthV2 nodes maxPlanDepth y = some dy ∧ dy < dx := by
  induction hPlus generalizing dx with
  | single hDep =>
    exact resolveDepthV2_step_lt hUniq (Nat.le_refl _) hDep hDx
  | step hDep _ ih =>
    obtain ⟨dy, hDy, hLt1⟩ := resolveDepthV2_step_lt hUniq (Nat.le_refl _) hDep hDx
    obtain ⟨dz, hDz, hLt2⟩ := ih hDy
    exact ⟨dz, hDz, Nat.lt_trans hLt2 hLt1⟩

/--
Theorem 1 (`v2_plan_acyclic_bounded_and_fanin_gated`):
Any plan passing `validatePlanV2` satisfies `1 ≤ nodes.length ≤ 8`,
depth `≤ 3`, strict acyclicity (`¬ DependsPlus nodes x x`), and restricts
multi-parent fan-in (`dependsOn.length > 1`) strictly to `audit` nodes whose
every parent is a same-repo `implement` node.
-/
theorem v2_plan_acyclic_bounded_and_fanin_gated
    (nodes : List PlanNode)
    (hValid : validatePlanV2 nodes = true) :
    (1 ≤ nodes.length ∧ nodes.length ≤ maxPlanNodes) ∧
    (∀ n ∈ nodes, ∃ d, resolveDepthV2 nodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧
    (∀ x : Nat, ¬ DependsPlus nodes x x) ∧
    (∀ n ∈ nodes, n.dependsOn.length > 1 →
      n.stage = .audit ∧
      ∀ pid ∈ n.dependsOn,
        ∃ p ∈ nodes, p.id = pid ∧ p.stage = .implement ∧ p.repoId = n.repoId) := by
  unfold validatePlanV2 at hValid
  simp only [Bool.and_eq_true, Bool.not_eq_true', List.isEmpty_eq_false_iff_exists_mem,
    decide_eq_true_eq, List.all_eq_true] at hValid
  rcases hValid with ⟨⟨⟨hNonEmpty, hLen⟩, hUniq⟩, hAll⟩
  refine ⟨?bounds, ?depth, ?acyclic, ?fanin⟩
  · obtain ⟨head, hHeadMem⟩ := hNonEmpty
    have hPos : 1 ≤ nodes.length := List.length_pos_of_mem hHeadMem
    exact ⟨hPos, hLen⟩
  · intro n hMem
    have hN := hAll n hMem
    simp only [Bool.and_eq_true, Option.isSome_iff_exists] at hN
    obtain ⟨d, hDepth⟩ := hN.1
    have hBounds := resolveDepthV2_le_fuel nodes maxPlanDepth n.id d hDepth
    exact ⟨d, hDepth, hBounds.1, hBounds.2⟩
  · intro x hCycle
    have hStart : ∃ n ∈ nodes, n.id = x := by
      cases hCycle with
      | single hDep =>
        rcases hDep with ⟨n, hMem, hId, _⟩
        exact ⟨n, hMem, hId⟩
      | step hDep _ =>
        rcases hDep with ⟨n, hMem, hId, _⟩
        exact ⟨n, hMem, hId⟩
    obtain ⟨n, hMem, rfl⟩ := hStart
    have hN := hAll n hMem
    simp only [Bool.and_eq_true, Option.isSome_iff_exists] at hN
    obtain ⟨dx, hDx⟩ := hN.1
    obtain ⟨dx', hDx', hLt⟩ := dependsPlusV2_depth_lt hUniq hCycle hDx
    have hEq := resolveDepthV2_unique nodes maxPlanDepth maxPlanDepth n.id dx dx' hDx hDx'
    omega
  · intro n hMem hMulti
    have hFan := (hAll n hMem).2
    unfold isValidFanInParents at hFan
    have hNotLe : ¬ (n.dependsOn.length ≤ 1) := by omega
    have hDecFalse : decide (n.dependsOn.length ≤ 1) = false := decide_eq_false hNotLe
    simp only [hDecFalse, Bool.false_eq_true, ↓reduceIte, Bool.and_eq_true, beq_iff_eq,
      List.all_eq_true] at hFan
    refine ⟨hFan.1, ?_⟩
    intro pid hPidMem
    have hParentCheck := hFan.2 pid hPidMem
    cases hFind : findPlanNode nodes pid with
    | none =>
      simp only [hFind] at hParentCheck
      contradiction
    | some p =>
      simp only [hFind, Bool.and_eq_true, beq_iff_eq] at hParentCheck
      obtain ⟨pMem, pId⟩ := findPlanNode_some_mem hFind
      exact ⟨p, pMem, pId, hParentCheck.1, hParentCheck.2⟩

/-! ## 2. Ephemeral Integration Train Adoption Gate (`AC-801`) -/

/-- Verification scope (`contract_partial` vs `full_adoptable`). -/
inductive RequestedScope where
  | contractPartial
  | fullAdoptable
  deriving DecidableEq, Repr

/-- Verification run status. -/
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

/-- Verification run record evaluated by the integration train gate. -/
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

/-- Single member participating in an ephemeral integration train. -/
structure TrainMember where
  threadId : String
  headTreeHash : String
  liveWorktreeTreeHash : String
  verificationRun : VerificationRun
  deriving DecidableEq, Repr

/-- Ephemeral multi-worker integration train state (`AC-801`). -/
structure IntegrationTrain where
  repoId : String
  members : List TrainMember
  baseSha : String
  specHash : String
  combinedTreeHash : Option String
  combinedRun : VerificationRun
  deriving DecidableEq, Repr

/-- Live repository context checked under `Semaphore(1)` before train adopt. -/
structure TrainAdoptContext where
  currentBaseSha : String
  currentSpecHash : String
  targetCombinedTreeHash : String
  deriving DecidableEq, Repr

/-- Checks that a single train member has fresh `full_adoptable` evidence matching its live tree. -/
def memberReadyForTrain (m : TrainMember) (ctx : TrainAdoptContext) : Bool :=
  (m.verificationRun.status == .passed) &&
  (m.verificationRun.requestedScope == .fullAdoptable) &&
  m.verificationRun.adoptable &&
  !m.verificationRun.upstreamLockedTestsTouched &&
  (m.verificationRun.headTreeHash == some m.headTreeHash) &&
  (m.headTreeHash == m.liveWorktreeTreeHash) &&
  (m.verificationRun.baseSha == some ctx.currentBaseSha) &&
  (m.verificationRun.specHash == ctx.currentSpecHash)

/-- Checks that an integration train can be merged/opened as a combined PR (`AC-801`). -/
def canAdoptIntegrationTrain (train : IntegrationTrain) (ctx : TrainAdoptContext) : Bool :=
  !train.members.isEmpty &&
  train.members.all (fun m => memberReadyForTrain m ctx) &&
  (train.baseSha == ctx.currentBaseSha) &&
  (train.specHash == ctx.currentSpecHash) &&
  (train.combinedTreeHash == some ctx.targetCombinedTreeHash) &&
  (train.combinedRun.status == .passed) &&
  (train.combinedRun.requestedScope == .fullAdoptable) &&
  train.combinedRun.adoptable &&
  !train.combinedRun.upstreamLockedTestsTouched &&
  (train.combinedRun.baseSha == some ctx.currentBaseSha) &&
  (train.combinedRun.specHash == ctx.currentSpecHash) &&
  (train.combinedRun.mergedTreeHash == some ctx.targetCombinedTreeHash)

/--
Theorem 2 (`integration_train_adopt_requires_combined_verification_and_live_trees`):
Adoption of an ephemeral integration train requires every member to hold
`full_adoptable` passed verification matching its live worktree tree, current
base SHA, and current spec hash, AND requires the combined merged tree itself
to have passed `full_adoptable` verification on the current base and spec.
-/
theorem integration_train_adopt_requires_combined_verification_and_live_trees
    (train : IntegrationTrain) (ctx : TrainAdoptContext)
    (hAdopt : canAdoptIntegrationTrain train ctx = true) :
    train.members ≠ [] ∧
    (∀ m ∈ train.members,
      m.verificationRun.status = .passed ∧
      m.verificationRun.requestedScope = .fullAdoptable ∧
      m.verificationRun.adoptable = true ∧
      m.verificationRun.upstreamLockedTestsTouched = false ∧
      m.verificationRun.headTreeHash = some m.headTreeHash ∧
      m.headTreeHash = m.liveWorktreeTreeHash ∧
      m.verificationRun.baseSha = some ctx.currentBaseSha ∧
      m.verificationRun.specHash = ctx.currentSpecHash) ∧
    (train.baseSha = ctx.currentBaseSha ∧
     train.specHash = ctx.currentSpecHash ∧
     train.combinedTreeHash = some ctx.targetCombinedTreeHash ∧
     train.combinedRun.status = .passed ∧
     train.combinedRun.requestedScope = .fullAdoptable ∧
     train.combinedRun.adoptable = true ∧
     train.combinedRun.upstreamLockedTestsTouched = false ∧
     train.combinedRun.baseSha = some ctx.currentBaseSha ∧
     train.combinedRun.specHash = ctx.currentSpecHash ∧
     train.combinedRun.mergedTreeHash = some ctx.targetCombinedTreeHash) := by
  unfold canAdoptIntegrationTrain at hAdopt
  simp only [Bool.and_eq_true, Bool.not_eq_true', List.isEmpty_eq_false_iff_exists_mem,
    List.all_eq_true, beq_iff_eq] at hAdopt
  rcases hAdopt with ⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨⟨hMembers, hAllM⟩, hTrBase⟩, hTrSpec⟩, hTrTree⟩,
    hCSt⟩, hCSc⟩, hCAd⟩, hCLk⟩, hCBase⟩, hCSpec⟩, hCMerged⟩
  refine ⟨?nonEmpty, ?eachMember, ?combined⟩
  · intro hNil
    obtain ⟨m, hm⟩ := hMembers
    rw [hNil] at hm
    cases hm
  · intro m hMem
    have hm := hAllM m hMem
    unfold memberReadyForTrain at hm
    simp only [Bool.and_eq_true, Bool.not_eq_true', beq_iff_eq] at hm
    rcases hm with ⟨⟨⟨⟨⟨⟨⟨hMSt, hMSc⟩, hMAd⟩, hMLk⟩, hMHead⟩, hMLive⟩, hMBase⟩, hMSpec⟩
    exact ⟨hMSt, hMSc, hMAd, hMLk, hMHead, hMLive, hMBase, hMSpec⟩
  · exact ⟨hTrBase, hTrSpec, hTrTree, hCSt, hCSc, hCAd, hCLk, hCBase, hCSpec, hCMerged⟩

/-! ## 3. Red-to-Green Bug Reproduction Proof (`AC-804`) -/

/-- Red-to-Green reproduction proof record (`packages/contracts/src/evidence.ts`). -/
structure RedGreenProof where
  required : Bool
  reproCommandIds : List String
  baseSha : Option String
  redTreeHash : Option String
  mergedTreeHash : Option String
  redExitCode : Option Nat
  greenExitCode : Option Nat
  deriving DecidableEq, Repr

/-- Evaluates whether a Red->Green proof satisfies `redExitCode ≠ 0` on `baseSha` and `greenExitCode = 0` on `mergedTreeHash`. -/
def isRedGreenProofSatisfied (p : RedGreenProof)
    (expectedBaseSha expectedMergedTreeHash : String) : Bool :=
  p.required &&
  !p.reproCommandIds.isEmpty &&
  (p.baseSha == some expectedBaseSha) &&
  p.redTreeHash.isSome &&
  (p.mergedTreeHash == some expectedMergedTreeHash) &&
  match p.redExitCode, p.greenExitCode with
  | some r, some g => decide (r ≠ 0) && decide (g = 0)
  | _, _ => false

/--
Theorem 3 (`red_green_requires_base_fail_and_merged_pass`):
A satisfied Red->Green proof guarantees `reproCommandIds ≠ []`, exact `baseSha`
and `mergedTreeHash` binding, a non-zero `redExitCode` on `baseSha`, and a zero
`greenExitCode` on `mergedTreeHash`; conversely `redExitCode = some 0` never passes.
-/
theorem red_green_requires_base_fail_and_merged_pass
    (p : RedGreenProof) (expectedBaseSha expectedMergedTreeHash : String) :
    (isRedGreenProofSatisfied p expectedBaseSha expectedMergedTreeHash = true →
      p.required = true ∧
      p.reproCommandIds ≠ [] ∧
      p.baseSha = some expectedBaseSha ∧
      p.redTreeHash.isSome = true ∧
      p.mergedTreeHash = some expectedMergedTreeHash ∧
      (∃ rc, p.redExitCode = some rc ∧ rc ≠ 0) ∧
      p.greenExitCode = some 0) ∧
    (p.redExitCode = some 0 →
      isRedGreenProofSatisfied p expectedBaseSha expectedMergedTreeHash = false) := by
  constructor
  · intro hSat
    unfold isRedGreenProofSatisfied at hSat
    simp only [Bool.and_eq_true, Bool.not_eq_true', List.isEmpty_eq_false_iff_exists_mem,
      beq_iff_eq] at hSat
    rcases hSat with ⟨⟨⟨⟨⟨hReq, hCmds⟩, hBase⟩, hRedTree⟩, hMerged⟩, hCodes⟩
    cases hR : p.redExitCode with
    | none =>
      simp only [hR] at hCodes
      cases hCodes
    | some rc =>
      cases hG : p.greenExitCode with
      | none =>
        simp only [hR, hG] at hCodes
        cases hCodes
      | some gc =>
        simp only [hR, hG, Bool.and_eq_true, decide_eq_true_eq] at hCodes
        rcases hCodes with ⟨hNe, hZero⟩
        subst hZero
        refine ⟨hReq, ?_, hBase, hRedTree, hMerged, ⟨rc, rfl, hNe⟩, rfl⟩
        intro hNil
        obtain ⟨c, hc⟩ := hCmds
        rw [hNil] at hc
        cases hc
  · intro hRedZero
    unfold isRedGreenProofSatisfied
    cases hG : p.greenExitCode with
    | none =>
      simp [hRedZero, hG]
    | some gc =>
      simp [hRedZero, hG]

/-! ## 4. Non-Git Manifest Verification & Git Adopt Isolation (`AC-804`, `INV-EVD-006`) -/

/-- Workspace backing kind. -/
inductive WorkspaceKind where
  | git
  | nonGit
  deriving DecidableEq, Repr

/-- Workspace verification ledger entry binding either Git tree or Non-Git SHA-256 manifest. -/
structure WorkspaceVerificationRun where
  workspaceKind : WorkspaceKind
  recordedManifestSha256 : String
  passed : Bool
  deriving DecidableEq, Repr

/-- Non-Git manifest verification runs can NEVER enable Git merge/PR adoption. -/
def canAdoptGitForWorkspaceRun (run : WorkspaceVerificationRun) : Bool :=
  match run.workspaceKind with
  | .nonGit => false
  | .git => run.passed

/-- Non-Git manifest staleness predicate comparing live manifest SHA-256 with recorded digest. -/
def isManifestStale (recordedManifest liveManifest : String) : Bool :=
  decide (liveManifest ≠ recordedManifest)

/--
Theorem 4 (`non_git_manifest_never_enables_git_adopt`):
Non-Git manifest verification runs never enable `canAdoptGitForWorkspaceRun`,
and `isManifestStale recorded live = true` holds if and only if
`live ≠ recorded`.
-/
theorem non_git_manifest_never_enables_git_adopt
    (run : WorkspaceVerificationRun) (recordedManifest liveManifest : String) :
    (run.workspaceKind = .nonGit → canAdoptGitForWorkspaceRun run = false) ∧
    (isManifestStale recordedManifest liveManifest = true ↔ liveManifest ≠ recordedManifest) := by
  constructor
  · intro hNonGit
    simp [canAdoptGitForWorkspaceRun, hNonGit]
  · simp [isManifestStale]

/-! ## 5. Composite Phase 8 Verified Fan-In & Routing Safety Contract -/

/--
Phase 8 Verified Fan-In, Integration Train, Red->Green Proof, and Non-Git Manifest
統合安全契約定理。
-/
theorem verifiedFanInAndRouting_invariants
    (planNodes : List PlanNode)
    (train : IntegrationTrain)
    (trainCtx : TrainAdoptContext)
    (proof : RedGreenProof)
    (expectedBaseSha expectedMergedTreeHash : String)
    (wsRun : WorkspaceVerificationRun)
    (recordedManifest liveManifest : String) :
    (validatePlanV2 planNodes = true →
      (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧
      (∀ n ∈ planNodes, ∃ d, resolveDepthV2 planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧
      (∀ x : Nat, ¬ DependsPlus planNodes x x) ∧
      (∀ n ∈ planNodes, n.dependsOn.length > 1 →
        n.stage = .audit ∧
        ∀ pid ∈ n.dependsOn,
          ∃ p ∈ planNodes, p.id = pid ∧ p.stage = .implement ∧ p.repoId = n.repoId)) ∧
    (canAdoptIntegrationTrain train trainCtx = true →
      train.members ≠ [] ∧
      (∀ m ∈ train.members,
        m.verificationRun.status = .passed ∧
        m.verificationRun.requestedScope = .fullAdoptable ∧
        m.verificationRun.adoptable = true ∧
        m.verificationRun.upstreamLockedTestsTouched = false ∧
        m.verificationRun.headTreeHash = some m.headTreeHash ∧
        m.headTreeHash = m.liveWorktreeTreeHash ∧
        m.verificationRun.baseSha = some trainCtx.currentBaseSha ∧
        m.verificationRun.specHash = trainCtx.currentSpecHash) ∧
      (train.baseSha = trainCtx.currentBaseSha ∧
       train.specHash = trainCtx.currentSpecHash ∧
       train.combinedTreeHash = some trainCtx.targetCombinedTreeHash ∧
       train.combinedRun.status = .passed ∧
       train.combinedRun.requestedScope = .fullAdoptable ∧
       train.combinedRun.adoptable = true ∧
       train.combinedRun.upstreamLockedTestsTouched = false ∧
       train.combinedRun.baseSha = some trainCtx.currentBaseSha ∧
       train.combinedRun.specHash = trainCtx.currentSpecHash ∧
       train.combinedRun.mergedTreeHash = some trainCtx.targetCombinedTreeHash)) ∧
    ((isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = true →
        proof.required = true ∧
        proof.reproCommandIds ≠ [] ∧
        proof.baseSha = some expectedBaseSha ∧
        proof.redTreeHash.isSome = true ∧
        proof.mergedTreeHash = some expectedMergedTreeHash ∧
        (∃ rc, proof.redExitCode = some rc ∧ rc ≠ 0) ∧
        proof.greenExitCode = some 0) ∧
      (proof.redExitCode = some 0 →
        isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = false)) ∧
    ((wsRun.workspaceKind = .nonGit → canAdoptGitForWorkspaceRun wsRun = false) ∧
      (isManifestStale recordedManifest liveManifest = true ↔
        liveManifest ≠ recordedManifest)) := by
  refine ⟨?planV2, ?trainAdopt, ?redGreen, ?nonGit⟩
  · intro hPlan
    exact v2_plan_acyclic_bounded_and_fanin_gated planNodes hPlan
  · intro hTrain
    exact integration_train_adopt_requires_combined_verification_and_live_trees train trainCtx hTrain
  · exact red_green_requires_base_fail_and_merged_pass proof expectedBaseSha expectedMergedTreeHash
  · exact non_git_manifest_never_enables_git_adopt wsRun recordedManifest liveManifest

end VerifiedFanIn
