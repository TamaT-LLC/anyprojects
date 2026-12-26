# SpaceSafety.spaceSafety_invariants

Clean. Closed proof resting on standard axioms at most (Classical.choice, Quot.sound, propext).

File: `SpaceSafetyInvariants.lean` · Module: `SpaceSafetyInvariants` · Lean: `v4.34.1`
Lemmas: 7 drawn of 7 · Proof blocks: 7 drawn of 7.

## Axioms
- `Classical.choice` (standard)
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `⊢ (∀ (uris : List String) (offset size bound : Nat) (bones : Bool), accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true) ∧ (∀ (m : Auth), (allow m = true ↔ m = Auth.local) ∧ (serve m = true ↔ m = Auth.local)) ∧ (∀ (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat), active i = true → old i = some n → allocate old fresh active attention i = some n) ∧ (∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor = true then [] else List.filter visible waiters)) ∧ project path owner waiters visible true true = some (true, none, [])) ∧ (∀ (loaded target gen req item : Nat), guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target) ∧ ∀ (hidden visible eco camera transition busy : Bool), hidden = true ∨ visible = false ∨ camera = false ∧ transition = false ∧ (eco = true ∨ busy = false) → animate hidden visible eco camera transition busy = false`
  Tactics: `refine ⟨?binary, ?access, ?slots, ?locks, ?drawer, ?render⟩`
- **root.0 (binary)** (clean, assigned, proof)
  `⊢ ∀ (uris : List String) (offset size bound : Nat) (bones : Bool), accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true`
  Tactics: `exact glb_policy_rejects_any_uri_and_non_vrm`
- **root.1 (access)** (clean, assigned, proof)
  `⊢ ∀ (m : Auth), (allow m = true ↔ m = Auth.local) ∧ (serve m = true ↔ m = Auth.local)`
  Tactics: `exact avatar_cas_strictly_local_only`
- **root.2 (slots)** (clean, assigned, proof)
  `⊢ ∀ (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat), active i = true → old i = some n → allocate old fresh active attention i = some n`
  Tactics: `exact stable_slots_preserve_active_positions`
- **root.3 (locks)** (clean, assigned, proof)
  `⊢ ∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), project path owner waiters visible false supervisor = none ∧ (visible owner = false → project path owner waiters visible true supervisor = some (true, none, if supervisor = true then [] else List.filter visible waiters)) ∧ project path owner waiters visible true true = some (true, none, [])`
  Tactics: `exact folder_lock_projection_redacts_paths_and_hidden_threads`
- **root.4 (drawer)** (clean, assigned, proof)
  `⊢ ∀ (loaded target gen req item : Nat), guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target`
  Tactics: `exact drawer_action_guard_blocks_project_or_gen_mismatch`
- **root.5 (render)** (clean, assigned, proof)
  `⊢ ∀ (hidden visible eco camera transition busy : Bool), hidden = true ∨ visible = false ∨ camera = false ∧ transition = false ∧ (eco = true ∨ busy = false) → animate hidden visible eco camera transition busy = false`
  Tactics: `exact render_loop_zero_fps_when_hidden_or_idle`

## Lemmas
- `SpaceSafety.spaceSafety_invariants` (theorem, SpaceSafetyInvariants:51)
  `(∀ (uris : List String) (offset size bound : Nat) (bones : Bool), SpaceSafety.accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true) ∧ (∀ (m : SpaceSafety.Auth), (SpaceSafety.allow m = true ↔ m = SpaceSafety.Auth.local) ∧ (SpaceSafety.serve m = true ↔ m = SpaceSafety.Auth.local)) ∧ (∀ (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat), active i = true → old i = some n → SpaceSafety.allocate old fresh active attention i = some n) ∧ (∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), SpaceSafety.project path owner waiters visible false supervisor = none ∧ (visible owner = false → SpaceSafety.project path owner waiters visible true supervisor = some (true, none, if supervisor = true then [] else List.filter visible waiters)) ∧ SpaceSafety.project path owner waiters visible true true = some (true, none, [])) ∧ (∀ (loaded target gen req item : Nat), SpaceSafety.guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target) ∧ ∀ (hidden visible eco camera transition busy : Bool), hidden = true ∨ visible = false ∨ camera = false ∧ transition = false ∧ (eco = true ∨ busy = false) → SpaceSafety.animate hidden visible eco camera transition busy = false`
  Library: congrArg
- `SpaceSafety.avatar_cas_strictly_local_only` (theorem, SpaceSafetyInvariants:31)
  `∀ (m : SpaceSafety.Auth), (SpaceSafety.allow m = true ↔ m = SpaceSafety.Auth.local) ∧ (SpaceSafety.serve m = true ↔ m = SpaceSafety.Auth.local)`
  Library: Eq.symm, congrArg, of_decide_eq_true
- `SpaceSafety.drawer_action_guard_blocks_project_or_gen_mismatch` (theorem, SpaceSafetyInvariants:43)
  `∀ (loaded target gen req item : Nat), SpaceSafety.guardAction loaded target gen req item = true → loaded = target ∧ gen = req ∧ item = target`
  Library: Bool.and_eq_true, Classical.byContradiction, Eq.symm, Eq.trans, Lean.Grind.eq_congr', Lean.Grind.eq_false_of_not_eq_true, Lean.Grind.not_and, Lean.Grind.not_eq_of_eq_true, Lean.Grind.or_eq_of_eq_false_left, Lean.Grind.or_eq_of_eq_false_right, Nat.instLawfulBEq, and_imp._simp_1, beq_iff_eq._simp_1, congr, congrArg, eq_true, implies_congr
- `SpaceSafety.folder_lock_projection_redacts_paths_and_hidden_threads` (theorem, SpaceSafetyInvariants:39)
  `∀ (path owner : Nat) (waiters : List Nat) (visible : Nat → Bool) (supervisor : Bool), SpaceSafety.project path owner waiters visible false supervisor = none ∧ (visible owner = false → SpaceSafety.project path owner waiters visible true supervisor = some (true, none, if supervisor = true then [] else List.filter visible waiters)) ∧ SpaceSafety.project path owner waiters visible true true = some (true, none, [])`
  Library: Bool.and_eq_true, Bool.false_and, Bool.false_eq_true, Bool.not_eq_eq_eq_not._simp_1, Bool.not_eq_true, Bool.not_true, Eq.trans, Option.some.injEq, Prod.mk.injEq, and_true, congr, congrArg, congrFun', eq_false', eq_self, imp_false._simp_1, implies_congr, implies_true, ite_congr, ite_eq_left_of_eq_true, ite_eq_right_iff._simp_1, ite_eq_right_of_eq_false, noConfusion_of_Nat, not_and._simp_1, of_eq_true, true_and
- `SpaceSafety.glb_policy_rejects_any_uri_and_non_vrm` (theorem, SpaceSafetyInvariants:27)
  `∀ (uris : List String) (offset size bound : Nat) (bones : Bool), SpaceSafety.accept uris offset size bound bones = true → uris = [] ∧ offset + size ≤ bound ∧ bones = true`
  Library: Bool.and_eq_true, Bool.not_eq_true, Classical.byContradiction, Eq.symm, Eq.trans, Lean.Grind.Bool.ne_of_eq_true_of_eq_false, Lean.Grind.CommRing.le_norm_expr, Lean.Grind.Order.eq_mp, Lean.Grind.Order.eq_trans_false, Lean.Grind.Order.eq_trans_true', Lean.Grind.Order.le_eq_false_of_le_k, Lean.Grind.eq_false_of_not_eq_true, Lean.Grind.instIsLinearOrderInt, Lean.Grind.instLawfulOrderLTInt, Lean.Grind.instOrderedRingInt, Lean.Grind.not_and, Lean.Grind.or_eq_of_eq_false_right, List.isEmpty_iff._simp_1, Nat.ToInt.add_congr, Nat.ToInt.le_eq, Nat.ToInt.natCast_ofNat, Nat.not_le_eq, Std.IsLinearOrder.toIsLinearPreorder, Std.IsLinearPreorder.toIsPreorder, and_imp._simp_1, congr, congrArg, congrFun', decide_eq_true_eq, eq_true, implies_congr, of_eq_true
- `SpaceSafety.render_loop_zero_fps_when_hidden_or_idle` (theorem, SpaceSafetyInvariants:47)
  `∀ (hidden visible eco camera transition busy : Bool), hidden = true ∨ visible = false ∨ camera = false ∧ transition = false ∧ (eco = true ∨ busy = false) → SpaceSafety.animate hidden visible eco camera transition busy = false`
  Library: Bool.and_eq_false_imp._simp_1, Bool.and_eq_true, Bool.not_eq_eq_eq_not._simp_1, Bool.not_eq_false, Bool.not_true, Bool.or_eq_false_iff._simp_1, Classical.byContradiction, Eq.symm, Eq.trans, Lean.Grind.Bool.ne_of_eq_false_of_eq_true, Lean.Grind.Bool.ne_of_eq_true_of_eq_false, Lean.Grind.and_eq_of_eq_true_right, Lean.Grind.eq_false_of_imp_eq_false, Lean.Grind.eq_false_of_not_eq_true, Lean.Grind.eq_true_of_and_eq_true_right, Lean.Grind.imp_eq_of_eq_false_left, Lean.Grind.not_and, Lean.Grind.or_assoc, Lean.Grind.or_eq_of_eq_false_left, Lean.Grind.or_eq_of_eq_false_right, and_imp._simp_1, congr, congrArg, congrFun', eq_true, implies_congr, of_eq_true
- `SpaceSafety.stable_slots_preserve_active_positions` (theorem, SpaceSafetyInvariants:35)
  `∀ (old fresh : Nat → Option Nat) (active attention : Nat → Bool) (i n : Nat), active i = true → old i = some n → SpaceSafety.allocate old fresh active attention i = some n`
  Library: Eq.trans, Option.orElse_eq_or, congrArg, congrFun', eq_self, ite_eq_left_of_eq_true, of_eq_true
