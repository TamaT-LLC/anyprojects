# StreamSync.streamSync_invariants

Clean. Closed proof resting on standard axioms at most (Classical.choice, Quot.sound, propext).

File: `StreamSyncInvariants.lean` · Module: `StreamSyncInvariants` · Lean: `v4.34.1`
Lemmas: 8 drawn of 8 · Proof blocks: 5 drawn of 5.

## Axioms
- `Classical.choice` (standard)
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `α : Type`
  `msg : MessageState α`
  `server : List α`
  `off : Nat`
  `chunk : List α`
  `⊢ (IsPrefix msg.text server → ValidServerChunk server off chunk → IsPrefix (applyStream msg off chunk).text server) ∧ (off + chunk.length ≤ msg.text.length → (applyStream msg off chunk).text = msg.text) ∧ (msg.status = MessageStatus.complete → (applyStream msg off chunk).text = msg.text) ∧ (IsPrefix msg.text server → msg.text.length = server.length → msg.text = server)`
  Tactics: `refine ⟨?preserves, ?idempotent, ?completeNoop, ?exactMatch⟩`
- **root.0 (preserves)** (clean, assigned, proof)
  `α : Type`
  `msg : MessageState α`
  `server : List α`
  `off : Nat`
  `chunk : List α`
  `⊢ IsPrefix msg.text server → ValidServerChunk server off chunk → IsPrefix (applyStream msg off chunk).text server`
  Tactics: `intro hPref hChunk`; `exact applyStream_preserves_prefix msg server off chunk hPref hChunk`
- **root.1 (idempotent)** (clean, assigned, proof)
  `α : Type`
  `msg : MessageState α`
  `server : List α`
  `off : Nat`
  `chunk : List α`
  `⊢ off + chunk.length ≤ msg.text.length → (applyStream msg off chunk).text = msg.text`
  Tactics: `intro hCovered`; `exact applyStream_idempotent msg off chunk hCovered`
- **root.2 (completeNoop)** (clean, assigned, proof)
  `α : Type`
  `msg : MessageState α`
  `server : List α`
  `off : Nat`
  `chunk : List α`
  `⊢ msg.status = MessageStatus.complete → (applyStream msg off chunk).text = msg.text`
  Tactics: `intro hComplete`; `exact applyStream_noop_when_complete msg off chunk hComplete`
- **root.3 (exactMatch)** (clean, assigned, proof)
  `α : Type`
  `msg : MessageState α`
  `server : List α`
  `off : Nat`
  `chunk : List α`
  `⊢ IsPrefix msg.text server → msg.text.length = server.length → msg.text = server`
  Tactics: `intro hPref hLen`; `exact completed_exact_match msg.text server hPref hLen`

## Lemmas
- `StreamSync.streamSync_invariants` (theorem, StreamSyncInvariants:249) — Master theorem bundling all four Stream Sync safety invariants for visual proof auditing.
  `∀ {α : Type} (msg : StreamSync.MessageState α) (server : List α) (off : Nat) (chunk : List α), (StreamSync.IsPrefix msg.text server → StreamSync.ValidServerChunk server off chunk → StreamSync.IsPrefix (StreamSync.applyStream msg off chunk).text server) ∧ (off + chunk.length ≤ msg.text.length → (StreamSync.applyStream msg off chunk).text = msg.text) ∧ (msg.status = StreamSync.MessageStatus.complete → (StreamSync.applyStream msg off chunk).text = msg.text) ∧ (StreamSync.IsPrefix msg.text server → msg.text.length = server.length → msg.text = server)`
  Library: congrArg
- `StreamSync.applyStream_idempotent` (theorem, StreamSyncInvariants:153) — Invariant 2 (`applyStream_idempotent`): Re-applying an already-covered chunk (`off + chunk.length ≤ msg.text.length`) leaves `clientBuffer` completely unchanged.
  `∀ {α : Type} (msg : StreamSync.MessageState α) (off : Nat) (chunk : List α), off + chunk.length ≤ msg.text.length → (StreamSync.applyStream msg off chunk).text = msg.text`
  Library: And.left, And.right, Bool.false_eq_true, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.ofNat_sub_dichotomy, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.coordinate_eval_3, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, List.drop_eq_nil_of_le, Nat.le_of_not_lt, Nat.lt_of_not_le, Or.elim, bne_iff_ne._simp_1, bne_self_eq_false, congrArg, congrFun', eq_false, eq_false', eq_self, instLawfulBEq, ite_congr, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, le_of_le_of_eq, noConfusion_of_Nat, not_false_eq_true, of_decide_eq_true, of_eq_true
- `StreamSync.applyStream_noop_when_complete` (theorem, StreamSyncInvariants:204) — Invariant 3 (`applyStream_noop_when_complete`): Once `msg.status = .complete`, any incoming `stream` frame is a strict no-op and leaves `msg.text` untouched.
  `∀ {α : Type} (msg : StreamSync.MessageState α) (off : Nat) (chunk : List α), msg.status = StreamSync.MessageStatus.complete → (StreamSync.applyStream msg off chunk).text = msg.text`
  Library: Eq.trans, bne_iff_ne._simp_1, congrArg, congrFun', eq_false', eq_self, instLawfulBEq, ite_eq_left_of_eq_true, noConfusion_of_Nat, not_false_eq_true, of_eq_true
- `StreamSync.applyStream_preserves_prefix` (theorem, StreamSyncInvariants:121) — Invariant 1 (`applyStream_preserves_prefix`): Applying any valid server chunk preserves `clientBuffer` as a prefix of `serverBuffer` across all branches (`status ≠ streaming`, forward gap `resubscribe`, covered `noop`, and overlapping `append`).
  `∀ {α : Type} (msg : StreamSync.MessageState α) (server : List α) (off : Nat) (chunk : List α), StreamSync.IsPrefix msg.text server → StreamSync.ValidServerChunk server off chunk → StreamSync.IsPrefix (StreamSync.applyStream msg off chunk).text server`
  Library: Bool.false_eq_true, Bool.of_not_eq_true, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.append_assoc, List.take_append_drop, Nat.le_of_not_lt, Nat.lt_of_not_le, bne_iff_ne._simp_1, bne_self_eq_false, congrArg, congrFun', eq_false, eq_false', eq_self, eq_true, instLawfulBEq, ite_congr, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, le_of_le_of_eq, noConfusion_of_Nat, not_false_eq_true, of_decide_eq_true
- `StreamSync.completed_exact_match` (theorem, StreamSyncInvariants:232) — Invariant 4 (`completed_exact_match`): Mathematical foundation of zero-replace `message.completed { id, len }`: if `client` is a prefix of `server` and `client.length = server.length`, then `client = server` identically, so flipping `status` to `complete` without touching `text` is guaranteed to preserve exact content equality.
  `∀ {α : Type} (client server : List α), StreamSync.IsPrefix client server → client.length = server.length → client = server`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.combo_sat', Lean.Omega.tidy_sat, List.append_nil, List.eq_nil_of_length_eq_zero, List.length_append, Nat.lt_or_gt_of_ne, Or.elim, congrArg, congrFun', le_of_le_of_eq, of_decide_eq_true
- `StreamSync.isPrefix_split` (theorem, StreamSyncInvariants:87) — If `xs` is a prefix of `ys`, then `ys` decomposes as `xs ++ ys.drop xs.length`.
  `∀ {α : Type} {xs ys : List α}, StreamSync.IsPrefix xs ys → xs ++ List.drop xs.length ys = ys`
  Library: List.take_append_drop, congrArg
- `StreamSync.isPrefix_take_eq` (theorem, StreamSyncInvariants:81) — Extracting the prefix of `ys` of length `xs.length` recovers `xs` whenever `IsPrefix xs ys`.
  `∀ {α : Type} {xs ys : List α}, StreamSync.IsPrefix xs ys → List.take xs.length ys = xs`
  Library: Eq.trans, List.take_left', congrArg, congrFun', eq_self, of_eq_true
- `StreamSync.validChunk_suffix_eq` (theorem, StreamSyncInvariants:98) — Slicing the non-overlapping suffix `chunk.drop (haveLen - off)` from a valid server chunk with `off ≤ haveLen` yields an exact prefix of `server.drop haveLen`.
  `∀ {α : Type} {server chunk : List α} {off haveLen : Nat}, StreamSync.ValidServerChunk server off chunk → off ≤ haveLen → List.drop (haveLen - off) chunk = List.take (chunk.length - (haveLen - off)) (List.drop haveLen server)`
  Library: And.left, And.right, Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.sub_eq_zero_of_eq, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addEquality_sat, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_le_of_le, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.ofNat_sub_dichotomy, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.coordinate_eval_2, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.drop_drop, List.drop_take, Nat.lt_or_gt_of_ne, Or.elim, congrArg, le_of_le_of_eq, of_decide_eq_true
