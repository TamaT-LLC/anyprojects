# GroupIsolation.groupIsolationAndDispatch_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `GroupIsolationAndDispatch.lean` · Module: `GroupIsolationAndDispatch` · Lean: `v4.34.1`
Lemmas: 6 drawn of 6 · Proof blocks: 6 drawn of 6.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `⊢ DispatchIsolation ∧ SupervisorIsolation ∧ LedgerTitleIsolation ∧ InheritanceSafety ∧ WorkerSafety`
  Tactics: `refine ⟨?dispatch, ?scope, ?titles, ?inheritance, ?workers⟩`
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

## Lemmas
- `GroupIsolation.groupIsolationAndDispatch_invariants` (theorem, GroupIsolationAndDispatch:158)
  `GroupIsolation.DispatchIsolation ∧ GroupIsolation.SupervisorIsolation ∧ GroupIsolation.LedgerTitleIsolation ∧ GroupIsolation.InheritanceSafety ∧ GroupIsolation.WorkerSafety`
  Library: Nat.ne_of_beq_eq_false, congrArg, instLawfulBEqString
- `GroupIsolation.coordinator_redacts_untrusted_titles` (theorem, GroupIsolationAndDispatch:75)
  `GroupIsolation.LedgerTitleIsolation`
  Library: Eq.trans, Option.ite_none_right_eq_some._simp_1, Option.some.injEq, and_assoc, and_false, congrArg, congrFun', eq_false', eq_self, iff_self, ite_eq_right_of_eq_false, noConfusion_of_Nat, of_eq_true
- `GroupIsolation.group_worker_budget_and_sibling_conflict_safety` (theorem, GroupIsolationAndDispatch:145)
  `GroupIsolation.WorkerSafety`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.coordinate_eval_4, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.any_eq_true._simp_1, List.sum_append, Nat.instAssociativeHAdd, Nat.instLawfulIdentityHAddOfNat, Nat.lt_of_not_le, Std.LawfulIdentity.toLawfulLeftIdentity, and_self, congr, congrArg, congrFun', decide_eq_true_eq, eq_false, eq_of_heq, eq_self, eq_true, funext, instLawfulBEqString, ite_eq_left, ite_eq_left_of_eq_true, ite_eq_right, le_of_le_of_eq, noConfusion_of_Nat, not_false_eq_true, of_decide_eq_true, of_eq_true
- `GroupIsolation.inherited_permissions_never_exceed_group_or_grant_privilege` (theorem, GroupIsolationAndDispatch:108)
  `GroupIsolation.InheritanceSafety`
  Library: Bool.and_eq_true, Eq.trans, and_assoc, congrArg, congrFun', eq_self, eq_true, imp_self._simp_1, implies_congr, ite_eq_left_of_eq_true, of_eq_true
- `GroupIsolation.supervisor_cannot_mutate_or_dispatch_group` (theorem, GroupIsolationAndDispatch:54)
  `GroupIsolation.SupervisorIsolation`
  Library: And.right, Bool.and_eq_true, Bool.decide_and, Eq.trans, List.mem_filter._simp_1, Nat.ne_of_beq_eq_false, congr, congrArg, congrFun', decide_eq_true_eq, funext
- `GroupIsolation.untrusted_never_dispatches_across_projects` (theorem, GroupIsolationAndDispatch:28)
  `GroupIsolation.DispatchIsolation`
  Library: Eq.trans, and_self, congr, congrArg, congrFun', eq_self, eq_true, ite_congr, ite_eq_left_of_eq_true, ite_self, of_eq_true
