# GroupIsolation.groupIsolationAndDispatch_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `GroupIsolationAndDispatch.lean` · Module: `GroupIsolationAndDispatch` · Lean: `v4.34.1`
Lemmas: 11 drawn of 11 · 1 transitive edge reduced · Proof blocks: 11 drawn of 11.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `⊢ DispatchIsolation ∧ SupervisorIsolation ∧ LedgerTitleIsolation ∧ InheritanceSafety ∧ WorkerSafety ∧ AutomaticReleaseSafety ∧ ManualConfirmation ∧ ReleaseProvenance ∧ NonBlockingFIFO ∧ HeldClosureSafety`
  Tactics: `refine ⟨?dispatch, ?scope, ?titles, ?inheritance, ?workers, ?gates, ?manual, ?body, ?fifo, ?close⟩`
- **root.0 (dispatch)** (clean, assigned, proof)
  `⊢ DispatchIsolation`
  Tactics: `exact untrusted_never_dispatches_across_projects`
- **root.1 (scope)** (clean, assigned, proof)
  `⊢ SupervisorIsolation`
  Tactics: `exact supervisor_cannot_mutate_or_dispatch_group`
- **root.2 (titles)** (clean, assigned, proof)
  `⊢ LedgerTitleIsolation`
  Tactics: `exact coordinator_redacts_untrusted_titles`
- **root.3 (inheritance)** (clean, assigned, proof)
  `⊢ InheritanceSafety`
  Tactics: `exact inherited_permissions_never_exceed_group_or_grant_privilege`
- **root.4 (workers)** (clean, assigned, proof)
  `⊢ WorkerSafety`
  Tactics: `exact group_worker_budget_and_sibling_conflict_safety`
- **root.5 (gates)** (clean, assigned, proof)
  `⊢ AutomaticReleaseSafety`
  Tactics: `exact automatic_release_requires_all_gates`
- **root.6 (manual)** (clean, assigned, proof)
  `⊢ ManualConfirmation`
  Tactics: `exact untrusted_release_requires_owner_confirmation`
- **root.7 (body)** (clean, assigned, proof)
  `⊢ ReleaseProvenance`
  Tactics: `exact release_preserves_human_slice_and_ignores_outputs`
- **root.8 (fifo)** (clean, assigned, proof)
  `⊢ NonBlockingFIFO`
  Tactics: `exact held_intakes_do_not_block_fifo`
- **root.9 (close)** (clean, assigned, proof)
  `⊢ HeldClosureSafety`
  Tactics: `exact held_blocks_target_and_unsettled_predecessor_close`

## Lemmas
- `GroupIsolation.groupIsolationAndDispatch_invariants` (theorem, GroupIsolationAndDispatch:300)
  `GroupIsolation.DispatchIsolation ∧ GroupIsolation.SupervisorIsolation ∧ GroupIsolation.LedgerTitleIsolation ∧ GroupIsolation.InheritanceSafety ∧ GroupIsolation.WorkerSafety ∧ GroupIsolation.AutomaticReleaseSafety ∧ GroupIsolation.ManualConfirmation ∧ GroupIsolation.ReleaseProvenance ∧ GroupIsolation.NonBlockingFIFO ∧ GroupIsolation.HeldClosureSafety`
  Library: Nat.ne_of_beq_eq_false, congrArg, instLawfulBEqString
- `GroupIsolation.automatic_release_requires_all_gates` (theorem, GroupIsolationAndDispatch:202)
  `GroupIsolation.AutomaticReleaseSafety`
  Library: Bool.and_eq_true, Bool.decide_and, Bool.decide_eq_false, Bool.decide_eq_true, Bool.decide_or, Bool.not_eq_eq_eq_not._simp_1, Bool.not_true, Bool.or_eq_true, Eq.trans, List.all_eq_true._simp_1, List.isEmpty_eq_false_iff._simp_1, and_assoc, congr, congrArg, congrFun', decide_eq_true_eq, forall_congr, iff_self, implies_congr, of_eq_true
- `GroupIsolation.coordinator_redacts_untrusted_titles` (theorem, GroupIsolationAndDispatch:75)
  `GroupIsolation.LedgerTitleIsolation`
  Library: Eq.trans, Option.ite_none_right_eq_some._simp_1, Option.some.injEq, and_assoc, and_false, congrArg, congrFun', eq_false', eq_self, iff_self, ite_eq_right_of_eq_false, noConfusion_of_Nat, of_eq_true
- `GroupIsolation.group_worker_budget_and_sibling_conflict_safety` (theorem, GroupIsolationAndDispatch:145)
  `GroupIsolation.WorkerSafety`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.coordinate_eval_4, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.any_eq_true._simp_1, List.sum_append, Nat.instAssociativeHAdd, Nat.instLawfulIdentityHAddOfNat, Nat.lt_of_not_le, Std.LawfulIdentity.toLawfulLeftIdentity, and_self, congr, congrArg, congrFun', decide_eq_true_eq, eq_false, eq_of_heq, eq_self, eq_true, funext, instLawfulBEqString, ite_eq_left, ite_eq_left_of_eq_true, ite_eq_right, le_of_le_of_eq, noConfusion_of_Nat, not_false_eq_true, of_decide_eq_true, of_eq_true
- `GroupIsolation.held_blocks_target_and_unsettled_predecessor_close` (theorem, GroupIsolationAndDispatch:296)
  `GroupIsolation.HeldClosureSafety`
  Library: Bool.and_eq_true, Bool.or_eq_true, Eq.trans, List.any_eq_true, congr, congrArg, congrFun', decide_eq_true_eq, funext, iff_self, of_eq_true
- `GroupIsolation.held_intakes_do_not_block_fifo` (theorem, GroupIsolationAndDispatch:275)
  `GroupIsolation.NonBlockingFIFO`
  Library: Bool.and_eq_true, Bool.and_false, Bool.decide_and, Bool.decide_or, Bool.false_and, Bool.false_eq_true, Bool.not_eq_eq_eq_not._simp_1, Bool.not_or, Bool.not_true, Bool.or_eq_true, Bool.or_self, Bool.true_and, Decidable.decide.congr_simp, Eq.trans, List.find?_append, List.find?_cons_eq_some._simp_1, List.find?_cons_of_neg, List.find?_cons_of_pos, List.find?_eq_none._simp_1, List.mem_cons._simp_1, Option.or_eq_some_iff._simp_1, and_true, congr, congrArg, congrFun', decide_eq_false_iff_not._simp_1, decide_eq_true_eq, decide_false, decide_true, eq_false, eq_false', eq_self, eq_true, forall_congr, funext, implies_congr, noConfusion_of_Nat, not_and._simp_1, not_false_eq_true, not_or._simp_1, of_eq_true, or_true, true_or
- `GroupIsolation.inherited_permissions_never_exceed_group_or_grant_privilege` (theorem, GroupIsolationAndDispatch:108)
  `GroupIsolation.InheritanceSafety`
  Library: Bool.and_eq_true, Eq.trans, and_assoc, congrArg, congrFun', eq_self, eq_true, imp_self._simp_1, implies_congr, ite_eq_left_of_eq_true, of_eq_true
- `GroupIsolation.release_preserves_human_slice_and_ignores_outputs` (theorem, GroupIsolationAndDispatch:253)
  `GroupIsolation.ReleaseProvenance`
  Library: Bool.and_eq_true, Bool.decide_and, Bool.decide_eq_false, Bool.decide_eq_true, Bool.decide_or, Bool.not_eq_eq_eq_not._simp_1, Bool.not_true, Bool.or_eq_true, Eq.symm, Eq.trans, List.all_eq_true._simp_1, List.all_map, List.isEmpty_eq_false_iff._simp_1, List.isEmpty_map, Option.ite_none_right_eq_some._simp_1, Option.some.injEq, congr, congrArg, congrFun', decide_eq_true_eq, eq_self, forall_congr, funext, iff_self, implies_congr, implies_true, ite.congr_simp, ite_congr, of_eq_true
- `GroupIsolation.supervisor_cannot_mutate_or_dispatch_group` (theorem, GroupIsolationAndDispatch:54)
  `GroupIsolation.SupervisorIsolation`
  Library: And.right, Bool.and_eq_true, Bool.decide_and, Eq.trans, List.mem_filter._simp_1, Nat.ne_of_beq_eq_false, congr, congrArg, congrFun', decide_eq_true_eq, funext
- `GroupIsolation.untrusted_never_dispatches_across_projects` (theorem, GroupIsolationAndDispatch:28)
  `GroupIsolation.DispatchIsolation`
  Library: Eq.trans, and_self, congr, congrArg, congrFun', eq_self, eq_true, ite_congr, ite_eq_left_of_eq_true, ite_self, of_eq_true
- `GroupIsolation.untrusted_release_requires_owner_confirmation` (theorem, GroupIsolationAndDispatch:211)
  `GroupIsolation.ManualConfirmation`
  Library: And.right, Bool.and_eq_true, Bool.decide_or, Bool.not_eq_eq_eq_not._simp_1, Bool.not_true, Bool.or_eq_true, Eq.symm, Eq.trans, Iff.mp, List.isEmpty_eq_false_iff._simp_1, Option.some.injEq, and_false, congr, congrArg, congrFun', decide_eq_true_eq, eq_false', false_and, noConfusion_of_Nat
