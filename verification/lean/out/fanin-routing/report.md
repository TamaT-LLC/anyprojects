# VerifiedFanIn.verifiedFanInAndRouting_invariants

Clean. Closed proof resting on standard axioms at most (Classical.choice, Quot.sound, propext).

File: `VerifiedFanInAndRouting.lean` · Module: `VerifiedFanInAndRouting` · Lean: `v4.34.1`
Lemmas: 16 drawn of 16 · Proof blocks: 5 drawn of 5.

## Axioms
- `Classical.choice` (standard)
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `planNodes : List PlanNode`
  `train : IntegrationTrain`
  `trainCtx : TrainAdoptContext`
  `proof : RedGreenProof`
  `expectedBaseSha : String`
  `expectedMergedTreeHash : String`
  `wsRun : WorkspaceVerificationRun`
  `recordedManifest : String`
  `liveManifest : String`
  `⊢ (validatePlanV2 planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧ (∀ (n : PlanNode), n ∈ planNodes → ∃ d, resolveDepthV2 planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧ (∀ (x : Nat), ¬DependsPlus planNodes x x) ∧ ∀ (n : PlanNode), n ∈ planNodes → n.dependsOn.length > 1 → n.stage = PlanNodeStage.audit ∧ ∀ (pid : Nat), pid ∈ n.dependsOn → ∃ p, p ∈ planNodes ∧ p.id = pid ∧ p.stage = PlanNodeStage.implement ∧ p.repoId = n.repoId) ∧ (canAdoptIntegrationTrain train trainCtx = true → train.members ≠ [] ∧ (∀ (m : TrainMember), m ∈ train.members → m.verificationRun.status = VerificationStatus.passed ∧ m.verificationRun.requestedScope = RequestedScope.fullAdoptable ∧ m.verificationRun.adoptable = true ∧ m.verificationRun.upstreamLockedTestsTouched = false ∧ m.verificationRun.headTreeHash = some m.headTreeHash ∧ m.headTreeHash = m.liveWorktreeTreeHash ∧ m.verificationRun.baseSha = some trainCtx.currentBaseSha ∧ m.verificationRun.specHash = trainCtx.currentSpecHash) ∧ train.baseSha = trainCtx.currentBaseSha ∧ train.specHash = trainCtx.currentSpecHash ∧ train.combinedTreeHash = some trainCtx.targetCombinedTreeHash ∧ train.combinedRun.status = VerificationStatus.passed ∧ train.combinedRun.requestedScope = RequestedScope.fullAdoptable ∧ train.combinedRun.adoptable = true ∧ train.combinedRun.upstreamLockedTestsTouched = false ∧ train.combinedRun.baseSha = some trainCtx.currentBaseSha ∧ train.combinedRun.specHash = trainCtx.currentSpecHash ∧ train.combinedRun.mergedTreeHash = some trainCtx.targetCombinedTreeHash) ∧ ((isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = true → proof.required = true ∧ proof.reproCommandIds ≠ [] ∧ proof.baseSha = some expectedBaseSha ∧ proof.redTreeHash.isSome = true ∧ proof.mergedTreeHash = some expectedMergedTreeHash ∧ (∃ rc, proof.redExitCode = some rc ∧ rc ≠ 0) ∧ proof.greenExitCode = some 0) ∧ (proof.redExitCode = some 0 → isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = false)) ∧ (wsRun.workspaceKind = WorkspaceKind.nonGit → canAdoptGitForWorkspaceRun wsRun = false) ∧ (isManifestStale recordedManifest liveManifest = true ↔ liveManifest ≠ recordedManifest)`
  Tactics: `refine ⟨?planV2, ?trainAdopt, ?redGreen, ?nonGit⟩`
- **root.0 (planV2)** (clean, assigned, proof)
  `planNodes : List PlanNode`
  `train : IntegrationTrain`
  `trainCtx : TrainAdoptContext`
  `proof : RedGreenProof`
  `expectedBaseSha : String`
  `expectedMergedTreeHash : String`
  `wsRun : WorkspaceVerificationRun`
  `recordedManifest : String`
  `liveManifest : String`
  `⊢ validatePlanV2 planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ maxPlanNodes) ∧ (∀ (n : PlanNode), n ∈ planNodes → ∃ d, resolveDepthV2 planNodes maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ maxPlanDepth) ∧ (∀ (x : Nat), ¬DependsPlus planNodes x x) ∧ ∀ (n : PlanNode), n ∈ planNodes → n.dependsOn.length > 1 → n.stage = PlanNodeStage.audit ∧ ∀ (pid : Nat), pid ∈ n.dependsOn → ∃ p, p ∈ planNodes ∧ p.id = pid ∧ p.stage = PlanNodeStage.implement ∧ p.repoId = n.repoId`
  Tactics: `intro hPlan`; `exact v2_plan_acyclic_bounded_and_fanin_gated planNodes hPlan`
- **root.1 (trainAdopt)** (clean, assigned, proof)
  `planNodes : List PlanNode`
  `train : IntegrationTrain`
  `trainCtx : TrainAdoptContext`
  `proof : RedGreenProof`
  `expectedBaseSha : String`
  `expectedMergedTreeHash : String`
  `wsRun : WorkspaceVerificationRun`
  `recordedManifest : String`
  `liveManifest : String`
  `⊢ canAdoptIntegrationTrain train trainCtx = true → train.members ≠ [] ∧ (∀ (m : TrainMember), m ∈ train.members → m.verificationRun.status = VerificationStatus.passed ∧ m.verificationRun.requestedScope = RequestedScope.fullAdoptable ∧ m.verificationRun.adoptable = true ∧ m.verificationRun.upstreamLockedTestsTouched = false ∧ m.verificationRun.headTreeHash = some m.headTreeHash ∧ m.headTreeHash = m.liveWorktreeTreeHash ∧ m.verificationRun.baseSha = some trainCtx.currentBaseSha ∧ m.verificationRun.specHash = trainCtx.currentSpecHash) ∧ train.baseSha = trainCtx.currentBaseSha ∧ train.specHash = trainCtx.currentSpecHash ∧ train.combinedTreeHash = some trainCtx.targetCombinedTreeHash ∧ train.combinedRun.status = VerificationStatus.passed ∧ train.combinedRun.requestedScope = RequestedScope.fullAdoptable ∧ train.combinedRun.adoptable = true ∧ train.combinedRun.upstreamLockedTestsTouched = false ∧ train.combinedRun.baseSha = some trainCtx.currentBaseSha ∧ train.combinedRun.specHash = trainCtx.currentSpecHash ∧ train.combinedRun.mergedTreeHash = some trainCtx.targetCombinedTreeHash`
  Tactics: `intro hTrain`; `exact integration_train_adopt_requires_combined_verification_and_live_trees train trainCtx hTrain`
- **root.2 (redGreen)** (clean, assigned, proof)
  `planNodes : List PlanNode`
  `train : IntegrationTrain`
  `trainCtx : TrainAdoptContext`
  `proof : RedGreenProof`
  `expectedBaseSha : String`
  `expectedMergedTreeHash : String`
  `wsRun : WorkspaceVerificationRun`
  `recordedManifest : String`
  `liveManifest : String`
  `⊢ (isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = true → proof.required = true ∧ proof.reproCommandIds ≠ [] ∧ proof.baseSha = some expectedBaseSha ∧ proof.redTreeHash.isSome = true ∧ proof.mergedTreeHash = some expectedMergedTreeHash ∧ (∃ rc, proof.redExitCode = some rc ∧ rc ≠ 0) ∧ proof.greenExitCode = some 0) ∧ (proof.redExitCode = some 0 → isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = false)`
  Tactics: `exact red_green_requires_base_fail_and_merged_pass proof expectedBaseSha expectedMergedTreeHash`
- **root.3 (nonGit)** (clean, assigned, proof)
  `planNodes : List PlanNode`
  `train : IntegrationTrain`
  `trainCtx : TrainAdoptContext`
  `proof : RedGreenProof`
  `expectedBaseSha : String`
  `expectedMergedTreeHash : String`
  `wsRun : WorkspaceVerificationRun`
  `recordedManifest : String`
  `liveManifest : String`
  `⊢ (wsRun.workspaceKind = WorkspaceKind.nonGit → canAdoptGitForWorkspaceRun wsRun = false) ∧ (isManifestStale recordedManifest liveManifest = true ↔ liveManifest ≠ recordedManifest)`
  Tactics: `exact non_git_manifest_never_enables_git_adopt wsRun recordedManifest liveManifest`

## Lemmas
- `VerifiedFanIn.verifiedFanInAndRouting_invariants` (theorem, VerifiedFanInAndRouting:697) — Phase 8 Verified Fan-In, Integration Train, Red->Green Proof, and Non-Git Manifest 統合安全契約定理。
  `∀ (planNodes : List VerifiedFanIn.PlanNode) (train : VerifiedFanIn.IntegrationTrain) (trainCtx : VerifiedFanIn.TrainAdoptContext) (proof : VerifiedFanIn.RedGreenProof) (expectedBaseSha expectedMergedTreeHash : String) (wsRun : VerifiedFanIn.WorkspaceVerificationRun) (recordedManifest liveManifest : String), (VerifiedFanIn.validatePlanV2 planNodes = true → (1 ≤ planNodes.length ∧ planNodes.length ≤ VerifiedFanIn.maxPlanNodes) ∧ (∀ (n : VerifiedFanIn.PlanNode), n ∈ planNodes → ∃ d, VerifiedFanIn.resolveDepthV2 planNodes VerifiedFanIn.maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ VerifiedFanIn.maxPlanDepth) ∧ (∀ (x : Nat), ¬VerifiedFanIn.DependsPlus planNodes x x) ∧ ∀ (n : VerifiedFanIn.PlanNode), n ∈ planNodes → n.dependsOn.length > 1 → n.stage = VerifiedFanIn.PlanNodeStage.audit ∧ ∀ (pid : Nat), pid ∈ n.dependsOn → ∃ p, p ∈ planNodes ∧ p.id = pid ∧ p.stage = VerifiedFanIn.PlanNodeStage.implement ∧ p.repoId = n.repoId) ∧ (VerifiedFanIn.canAdoptIntegrationTrain train trainCtx = true → train.members ≠ [] ∧ (∀ (m : VerifiedFanIn.TrainMember), m ∈ train.members → m.verificationRun.status = VerifiedFanIn.VerificationStatus.passed ∧ m.verificationRun.requestedScope = VerifiedFanIn.RequestedScope.fullAdoptable ∧ m.verificationRun.adoptable = true ∧ m.verificationRun.upstreamLockedTestsTouched = false ∧ m.verificationRun.headTreeHash = some m.headTreeHash ∧ m.headTreeHash = m.liveWorktreeTreeHash ∧ m.verificationRun.baseSha = some trainCtx.currentBaseSha ∧ m.verificationRun.specHash = trainCtx.currentSpecHash) ∧ train.baseSha = trainCtx.currentBaseSha ∧ train.specHash = trainCtx.currentSpecHash ∧ train.combinedTreeHash = some trainCtx.targetCombinedTreeHash ∧ train.combinedRun.status = VerifiedFanIn.VerificationStatus.passed ∧ train.combinedRun.requestedScope = VerifiedFanIn.RequestedScope.fullAdoptable ∧ train.combinedRun.adoptable = true ∧ train.combinedRun.upstreamLockedTestsTouched = false ∧ train.combinedRun.baseSha = some trainCtx.currentBaseSha ∧ train.combinedRun.specHash = trainCtx.currentSpecHash ∧ train.combinedRun.mergedTreeHash = some trainCtx.targetCombinedTreeHash) ∧ ((VerifiedFanIn.isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = true → proof.required = true ∧ proof.reproCommandIds ≠ [] ∧ proof.baseSha = some expectedBaseSha ∧ proof.redTreeHash.isSome = true ∧ proof.mergedTreeHash = some expectedMergedTreeHash ∧ (∃ rc, proof.redExitCode = some rc ∧ rc ≠ 0) ∧ proof.greenExitCode = some 0) ∧ (proof.redExitCode = some 0 → VerifiedFanIn.isRedGreenProofSatisfied proof expectedBaseSha expectedMergedTreeHash = false)) ∧ (wsRun.workspaceKind = VerifiedFanIn.WorkspaceKind.nonGit → VerifiedFanIn.canAdoptGitForWorkspaceRun wsRun = false) ∧ (VerifiedFanIn.isManifestStale recordedManifest liveManifest = true ↔ liveManifest ≠ recordedManifest)`
  Library: Nat.ne_of_beq_eq_false, congrArg
- `VerifiedFanIn.dependsPlusV2_depth_lt` (theorem, VerifiedFanInAndRouting:364)
  `∀ {nodes : List VerifiedFanIn.PlanNode}, VerifiedFanIn.hasUniqueIds nodes = true → ∀ {x y dx : Nat}, VerifiedFanIn.DependsPlus nodes x y → VerifiedFanIn.resolveDepthV2 nodes VerifiedFanIn.maxPlanDepth x = some dx → ∃ dy, VerifiedFanIn.resolveDepthV2 nodes VerifiedFanIn.maxPlanDepth y = some dy ∧ dy < dx`
  Library: Nat.le_refl, Nat.lt_trans, Nat.ne_of_beq_eq_false
- `VerifiedFanIn.findPlanNode_of_mem` (theorem, VerifiedFanInAndRouting:132)
  `∀ {nodes : List VerifiedFanIn.PlanNode}, VerifiedFanIn.hasUniqueIds nodes = true → ∀ {n : VerifiedFanIn.PlanNode}, n ∈ nodes → VerifiedFanIn.findPlanNode nodes n.id = some n`
  Library: And.left, And.right, BEq.rfl, Bool.and_eq_true, Bool.true_eq_false, Eq.symm, Eq.trans, EquivBEq.toReflBEq, Iff.mp, List.mem_cons, Nat.instLawfulBEq, Nat.instLawfulEqOrd, Nat.instTransOrd, Std.LawfulBEqOrd.equivBEq, Std.instLawfulBEqCmpOfLawfulEqCmpOfLawfulBEq, beq_iff_eq, congrArg, congrFun', noConfusion_of_Nat
- `VerifiedFanIn.findPlanNode_some_mem` (theorem, VerifiedFanInAndRouting:155)
  `∀ {nodes : List VerifiedFanIn.PlanNode} {id : Nat} {p : VerifiedFanIn.PlanNode}, VerifiedFanIn.findPlanNode nodes id = some p → p ∈ nodes ∧ p.id = id`
  Library: Eq.symm, Iff.mp, Nat.instLawfulBEq, beq_iff_eq, congrArg, congrFun', eq_false', eq_of_heq, noConfusion_of_Nat
- `VerifiedFanIn.integration_train_adopt_requires_combined_verification_and_live_trees` (theorem, VerifiedFanInAndRouting:535) — Theorem 2 (`integration_train_adopt_requires_combined_verification_and_live_trees`): Adoption of an ephemeral integration train requires every member to hold `full_adoptable` passed verification matching its live worktree tree, current base SHA, and current spec hash, AND requires the combined merged tree itself to have passed `full_adoptable` verification on the current base and spec.
  `∀ (train : VerifiedFanIn.IntegrationTrain) (ctx : VerifiedFanIn.TrainAdoptContext), VerifiedFanIn.canAdoptIntegrationTrain train ctx = true → train.members ≠ [] ∧ (∀ (m : VerifiedFanIn.TrainMember), m ∈ train.members → m.verificationRun.status = VerifiedFanIn.VerificationStatus.passed ∧ m.verificationRun.requestedScope = VerifiedFanIn.RequestedScope.fullAdoptable ∧ m.verificationRun.adoptable = true ∧ m.verificationRun.upstreamLockedTestsTouched = false ∧ m.verificationRun.headTreeHash = some m.headTreeHash ∧ m.headTreeHash = m.liveWorktreeTreeHash ∧ m.verificationRun.baseSha = some ctx.currentBaseSha ∧ m.verificationRun.specHash = ctx.currentSpecHash) ∧ train.baseSha = ctx.currentBaseSha ∧ train.specHash = ctx.currentSpecHash ∧ train.combinedTreeHash = some ctx.targetCombinedTreeHash ∧ train.combinedRun.status = VerifiedFanIn.VerificationStatus.passed ∧ train.combinedRun.requestedScope = VerifiedFanIn.RequestedScope.fullAdoptable ∧ train.combinedRun.adoptable = true ∧ train.combinedRun.upstreamLockedTestsTouched = false ∧ train.combinedRun.baseSha = some ctx.currentBaseSha ∧ train.combinedRun.specHash = ctx.currentSpecHash ∧ train.combinedRun.mergedTreeHash = some ctx.targetCombinedTreeHash`
  Library: Bool.and_eq_true, Bool.not_eq_true', Eq.trans, List.all_eq_true, List.isEmpty_eq_false_iff_exists_mem, Option.instLawfulBEq, beq_iff_eq, congr, congrArg, congrFun', instLawfulBEq, instLawfulBEqString, noConfusion_of_Nat
- `VerifiedFanIn.maxDepthWith_le_fuel` (theorem, VerifiedFanInAndRouting:201)
  `∀ {f : Nat → Option Nat} {ps : List Nat} {k maxD : Nat}, (∀ (p d : Nat), f p = some d → d ≤ k) → VerifiedFanIn.maxDepthWith f ps = some maxD → maxD ≤ k`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Iff.mpr, Int.add_one_le_of_lt, Int.natCast_nonneg, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, List.brecOn.eq, Nat.lt_of_not_le, Nat.max_le, Nat.ne_of_beq_eq_false, congr, congrArg, congrFun', eq_of_heq, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `VerifiedFanIn.maxDepthWith_mem` (theorem, VerifiedFanInAndRouting:175)
  `∀ {f : Nat → Option Nat} {ps : List Nat} {maxD p : Nat}, VerifiedFanIn.maxDepthWith f ps = some maxD → p ∈ ps → ∃ d, f p = some d ∧ d ≤ maxD`
  Library: Eq.symm, List.brecOn.eq, List.mem_cons, Nat.le_max_left, Nat.le_max_right, Nat.le_trans, Nat.ne_of_beq_eq_false, congr, congrArg, congrFun', eq_of_heq, noConfusion_of_Nat
- `VerifiedFanIn.maxDepthWith_mono` (theorem, VerifiedFanInAndRouting:229)
  `∀ {f1 f2 : Nat → Option Nat} {ps : List Nat} {maxD : Nat}, (∀ (p d : Nat), f1 p = some d → f2 p = some d) → VerifiedFanIn.maxDepthWith f1 ps = some maxD → VerifiedFanIn.maxDepthWith f2 ps = some maxD`
  Library: Eq.symm, List.brecOn.eq, Nat.ne_of_beq_eq_false, congr, congrArg, congrFun', noConfusion_of_Nat
- `VerifiedFanIn.non_git_manifest_never_enables_git_adopt` (theorem, VerifiedFanInAndRouting:682) — Theorem 4 (`non_git_manifest_never_enables_git_adopt`): Non-Git manifest verification runs never enable `canAdoptGitForWorkspaceRun`, and `isManifestStale recorded live = true` holds if and only if `live ≠ recorded`.
  `∀ (run : VerifiedFanIn.WorkspaceVerificationRun) (recordedManifest liveManifest : String), (run.workspaceKind = VerifiedFanIn.WorkspaceKind.nonGit → VerifiedFanIn.canAdoptGitForWorkspaceRun run = false) ∧ (VerifiedFanIn.isManifestStale recordedManifest liveManifest = true ↔ liveManifest ≠ recordedManifest)`
  Library: Bool.not_eq_eq_eq_not._simp_1, Bool.not_true, Eq.trans, congrArg, congrFun', decide_eq_false_iff_not._simp_1, decide_not, eq_self, iff_self, of_eq_true
- `VerifiedFanIn.red_green_requires_base_fail_and_merged_pass` (theorem, VerifiedFanInAndRouting:607) — Theorem 3 (`red_green_requires_base_fail_and_merged_pass`): A satisfied Red->Green proof guarantees `reproCommandIds ≠ []`, exact `baseSha` and `mergedTreeHash` binding, a non-zero `redExitCode` on `baseSha`, and a zero `greenExitCode` on `mergedTreeHash`; conversely `redExitCode = some 0` never passes.
  `∀ (p : VerifiedFanIn.RedGreenProof) (expectedBaseSha expectedMergedTreeHash : String), (VerifiedFanIn.isRedGreenProofSatisfied p expectedBaseSha expectedMergedTreeHash = true → p.required = true ∧ p.reproCommandIds ≠ [] ∧ p.baseSha = some expectedBaseSha ∧ p.redTreeHash.isSome = true ∧ p.mergedTreeHash = some expectedMergedTreeHash ∧ (∃ rc, p.redExitCode = some rc ∧ rc ≠ 0) ∧ p.greenExitCode = some 0) ∧ (p.redExitCode = some 0 → VerifiedFanIn.isRedGreenProofSatisfied p expectedBaseSha expectedMergedTreeHash = false)`
  Library: Bool.and_eq_true, Bool.and_false, Bool.false_and, Bool.not_eq_true', Decidable.decide.congr_simp, Eq.symm, Eq.trans, List.isEmpty_eq_false_iff_exists_mem, Nat.ne_of_beq_eq_false, Option.instLawfulBEq, beq_iff_eq, congr, congrArg, congrFun', decide_eq_true_eq, decide_false, eq_self, instLawfulBEqString, noConfusion_of_Nat, not_true_eq_false, of_eq_true
- `VerifiedFanIn.resolveDepthV2_le_fuel` (theorem, VerifiedFanInAndRouting:253)
  `∀ (nodes : List VerifiedFanIn.PlanNode) (fuel id d : Nat), VerifiedFanIn.resolveDepthV2 nodes fuel id = some d → 1 ≤ d ∧ d ≤ fuel`
  Library: And.right, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Decidable.or_not_not_of_not_and, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, Or.elim, congrArg, congrFun', eq_false', eq_of_heq, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `VerifiedFanIn.resolveDepthV2_mono` (theorem, VerifiedFanInAndRouting:287)
  `∀ {nodes : List VerifiedFanIn.PlanNode} {f1 f2 id d : Nat}, f1 ≤ f2 → VerifiedFanIn.resolveDepthV2 nodes f1 id = some d → VerifiedFanIn.resolveDepthV2 nodes f2 id = some d`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, congrArg, congrFun', eq_false', le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `VerifiedFanIn.resolveDepthV2_step_lt` (theorem, VerifiedFanInAndRouting:330)
  `∀ {nodes : List VerifiedFanIn.PlanNode}, VerifiedFanIn.hasUniqueIds nodes = true → ∀ {child parent fuel dc : Nat}, fuel ≤ VerifiedFanIn.maxPlanDepth → VerifiedFanIn.DependsOn nodes child parent → VerifiedFanIn.resolveDepthV2 nodes fuel child = some dc → ∃ dp, VerifiedFanIn.resolveDepthV2 nodes VerifiedFanIn.maxPlanDepth parent = some dp ∧ dp < dc`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.coordinate_eval_4, Lean.Omega.LinearCombo.coordinate_eval_5, Lean.Omega.LinearCombo.coordinate_eval_6, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, Nat.le_of_not_lt, Nat.lt_of_not_le, Nat.ne_of_beq_eq_false, congrArg, congrFun', eq_false', eq_of_heq, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `VerifiedFanIn.resolveDepthV2_unique` (theorem, VerifiedFanInAndRouting:321)
  `∀ (nodes : List VerifiedFanIn.PlanNode) (f1 f2 id d1 d2 : Nat), VerifiedFanIn.resolveDepthV2 nodes f1 id = some d1 → VerifiedFanIn.resolveDepthV2 nodes f2 id = some d2 → d1 = d2`
  Library: Nat.le_max_left, Nat.le_max_right, Nat.ne_of_beq_eq_false, congrArg, eq_of_heq
- `VerifiedFanIn.v2_plan_acyclic_bounded_and_fanin_gated` (theorem, VerifiedFanInAndRouting:385) — Theorem 1 (`v2_plan_acyclic_bounded_and_fanin_gated`): Any plan passing `validatePlanV2` satisfies `1 ≤ nodes.length ≤ 8`, depth `≤ 3`, strict acyclicity (`¬ DependsPlus nodes x x`), and restricts multi-parent fan-in (`dependsOn.length > 1`) strictly to `audit` nodes whose every parent is a same-repo `implement` node.
  `∀ (nodes : List VerifiedFanIn.PlanNode), VerifiedFanIn.validatePlanV2 nodes = true → (1 ≤ nodes.length ∧ nodes.length ≤ VerifiedFanIn.maxPlanNodes) ∧ (∀ (n : VerifiedFanIn.PlanNode), n ∈ nodes → ∃ d, VerifiedFanIn.resolveDepthV2 nodes VerifiedFanIn.maxPlanDepth n.id = some d ∧ 1 ≤ d ∧ d ≤ VerifiedFanIn.maxPlanDepth) ∧ (∀ (x : Nat), ¬VerifiedFanIn.DependsPlus nodes x x) ∧ ∀ (n : VerifiedFanIn.PlanNode), n ∈ nodes → n.dependsOn.length > 1 → n.stage = VerifiedFanIn.PlanNodeStage.audit ∧ ∀ (pid : Nat), pid ∈ n.dependsOn → ∃ p, p ∈ nodes ∧ p.id = pid ∧ p.stage = VerifiedFanIn.PlanNodeStage.implement ∧ p.repoId = n.repoId`
  Library: And.left, And.right, Bool.and_eq_true, Bool.false_eq_true, Bool.not_eq_true', Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.all_eq_true, List.isEmpty_eq_false_iff_exists_mem, List.length_pos_of_mem, Nat.instLawfulBEq, Nat.ne_of_beq_eq_false, Option.isSome_iff_exists, beq_iff_eq, congr, congrArg, congrFun', decide_eq_false, decide_eq_true_eq, forall_congr, implies_congr, instLawfulBEq, ite_eq_right_of_eq_false, le_of_le_of_eq, noConfusion_of_Nat, of_decide_eq_true
- `VerifiedFanIn.idNotIn_spec` (theorem, VerifiedFanInAndRouting:120)
  `∀ {id : Nat} {nodes : List VerifiedFanIn.PlanNode}, VerifiedFanIn.idNotIn id nodes = true → ∀ {n : VerifiedFanIn.PlanNode}, n ∈ nodes → n.id ≠ id`
  Library: And.left, And.right, Bool.and_eq_true, Eq.trans, List.mem_cons, congrArg, congrFun', decide_eq_true_eq, noConfusion_of_Nat
