# TurnContract.turnContractAndSafety_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `TurnContractAndSafety.lean` · Module: `TurnContractAndSafety` · Lean: `v4.34.1`
Lemmas: 8 drawn of 8 · Proof blocks: 7 drawn of 7.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ (isTerminalTurn fromSt = true → canTransitionTurn fromSt toSt = false) ∧ (classifyOutboxEffect OutboxEffectType.startTurn = IdempotencyClass.atMostOnce ∧ classifyOutboxEffect OutboxEffectType.startTurn ≠ IdempotencyClass.idempotent) ∧ (isSafeModeActive threshold now windowMs existing = true → isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧ evaluateToolPolicy role TrustLevel.untrusted ToolKind.mcpSpawnWorker ≠ PermissionOutcome.autoAllow ∧ (isMutatingHostTool tool = true → evaluateToolPolicy ThreadRole.coordinator trust tool = PermissionOutcome.deny) ∧ evaluateToolPolicy ThreadRole.chat trust ToolKind.mcpSpawnWorker = PermissionOutcome.deny`
  Tactics: `refine ⟨?turnTerm, ?startTurnOnce, ?safeModeMono, ?untrustedSpawn, ?coordRo, ?chatRole⟩`
- **root.0 (turnTerm)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ isTerminalTurn fromSt = true → canTransitionTurn fromSt toSt = false`
  Tactics: `intro hTerm`; `exact terminal_turn_irreversible fromSt toSt hTerm`
- **root.1 (startTurnOnce)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ classifyOutboxEffect OutboxEffectType.startTurn = IdempotencyClass.atMostOnce ∧ classifyOutboxEffect OutboxEffectType.startTurn ≠ IdempotencyClass.idempotent`
  Tactics: `exact startTurn_always_atMostOnce`
- **root.2 (safeModeMono)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ isSafeModeActive threshold now windowMs existing = true → isSafeModeActive threshold now windowMs (existing ++ extra) = true`
  Tactics: `intro hActive`; `exact safeMode_monotone threshold now windowMs existing extra hActive`
- **root.3 (untrustedSpawn)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ evaluateToolPolicy role TrustLevel.untrusted ToolKind.mcpSpawnWorker ≠ PermissionOutcome.autoAllow`
  Tactics: `exact untrusted_spawn_requires_approval role`
- **root.4 (coordRo)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ isMutatingHostTool tool = true → evaluateToolPolicy ThreadRole.coordinator trust tool = PermissionOutcome.deny`
  Tactics: `intro hMut`; `exact coordinator_readonly_denies_mutations trust tool hMut`
- **root.5 (chatRole)** (clean, assigned, proof)
  `fromSt : TurnStatus`
  `toSt : TurnStatus`
  `threshold : Nat`
  `now : Nat`
  `windowMs : Nat`
  `existing : List Nat`
  `extra : List Nat`
  `role : ThreadRole`
  `trust : TrustLevel`
  `tool : ToolKind`
  `⊢ evaluateToolPolicy ThreadRole.chat trust ToolKind.mcpSpawnWorker = PermissionOutcome.deny`
  Tactics: `exact chat_cannot_spawn trust`

## Lemmas
- `TurnContract.turnContractAndSafety_invariants` (theorem, TurnContractAndSafety:322) — ターン状態・再送・障害時の停止・権限境界をまとめた監査対象。
  `∀ (fromSt toSt : TurnContract.TurnStatus) (threshold now windowMs : Nat) (existing extra : List Nat) (role : TurnContract.ThreadRole) (trust : TurnContract.TrustLevel) (tool : TurnContract.ToolKind), (TurnContract.isTerminalTurn fromSt = true → TurnContract.canTransitionTurn fromSt toSt = false) ∧ (TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn = TurnContract.IdempotencyClass.atMostOnce ∧ TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn ≠ TurnContract.IdempotencyClass.idempotent) ∧ (TurnContract.isSafeModeActive threshold now windowMs existing = true → TurnContract.isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧ TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpSpawnWorker ≠ TurnContract.PermissionOutcome.autoAllow ∧ (TurnContract.isMutatingHostTool tool = true → TurnContract.evaluateToolPolicy TurnContract.ThreadRole.coordinator trust tool = TurnContract.PermissionOutcome.deny) ∧ TurnContract.evaluateToolPolicy TurnContract.ThreadRole.chat trust TurnContract.ToolKind.mcpSpawnWorker = TurnContract.PermissionOutcome.deny`
  Library: Nat.ne_of_beq_eq_false
- `TurnContract.chat_cannot_spawn` (theorem, TurnContractAndSafety:313) — Chat から Worker の作成は実行できない。信頼済みの発話でも同じ。
  `∀ (trust : TurnContract.TrustLevel), TurnContract.evaluateToolPolicy TurnContract.ThreadRole.chat trust TurnContract.ToolKind.mcpSpawnWorker = TurnContract.PermissionOutcome.deny`
- `TurnContract.coordinator_readonly_denies_mutations` (theorem, TurnContractAndSafety:307) — Coordinator Read-Only Defense (`coordinator_readonly_denies_mutations`): Under any trust level, the Coordinator is mechanically denied `write`, `edit`, and `bash` tools.
  `∀ (trust : TurnContract.TrustLevel) (tool : TurnContract.ToolKind), TurnContract.isMutatingHostTool tool = true → TurnContract.evaluateToolPolicy TurnContract.ThreadRole.coordinator trust tool = TurnContract.PermissionOutcome.deny`
  Library: Bool.false_eq_true, Eq.symm, Nat.ne_of_beq_eq_false, eq_self, of_eq_true
- `TurnContract.recentCrashes_append_length_ge` (theorem, TurnContractAndSafety:172) — Filtering a concatenated crash list never decreases the recent crash count.
  `∀ (now windowMs : Nat) (existing extra : List Nat), (TurnContract.recentCrashes now windowMs existing).length ≤ (TurnContract.recentCrashes now windowMs (existing ++ extra)).length`
  Library: Decidable.byContradiction, Eq.symm, Eq.trans, Int.add_one_le_of_lt, Int.natCast_add, Int.natCast_nonneg, Int.sub_nonneg_of_le, Lean.Omega.Constraint.addInequality_sat, Lean.Omega.Constraint.combine_sat', Lean.Omega.Constraint.not_sat'_of_isImpossible, Lean.Omega.Int.add_congr, Lean.Omega.Int.ofNat_lt_of_lt, Lean.Omega.Int.sub_congr, Lean.Omega.LinearCombo.add_eval, Lean.Omega.LinearCombo.coordinate_eval_0, Lean.Omega.LinearCombo.coordinate_eval_1, Lean.Omega.LinearCombo.sub_eval, Lean.Omega.tidy_sat, List.filter_append, List.length_append, Nat.lt_of_not_le, congrArg, le_of_le_of_eq, of_decide_eq_true
- `TurnContract.safeMode_monotone` (theorem, TurnContractAndSafety:185) — Invariant 3 (`safeMode_monotone`): At a fixed evaluation time `now` and window `windowMs`, appending additional crash records never turns off Safe Mode once the threshold (`>= threshold`, default `3`) has been reached.
  `∀ (threshold now windowMs : Nat) (existing extra : List Nat), TurnContract.isSafeModeActive threshold now windowMs existing = true → TurnContract.isSafeModeActive threshold now windowMs (existing ++ extra) = true`
  Library: Nat.le_trans, decide_eq_true, of_decide_eq_true
- `TurnContract.startTurn_always_atMostOnce` (theorem, TurnContractAndSafety:129) — Invariant 2 (`startTurn_always_atMostOnce`): `START_TURN` is always classified as `at-most-once` and is NEVER classified as `idempotent`.
  `TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn = TurnContract.IdempotencyClass.atMostOnce ∧ TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn ≠ TurnContract.IdempotencyClass.idempotent`
  Library: noConfusion_of_Nat
- `TurnContract.terminal_turn_irreversible` (theorem, TurnContractAndSafety:71) — Invariant 1 (`terminal_turn_irreversible`): No valid single-step transition can ever leave `completed`, `failed`, or `interrupted`.
  `∀ (fromSt toSt : TurnContract.TurnStatus), TurnContract.isTerminalTurn fromSt = true → TurnContract.canTransitionTurn fromSt toSt = false`
  Library: Bool.false_eq_true, Eq.symm, Nat.ne_of_beq_eq_false, eq_self, of_eq_true
- `TurnContract.untrusted_spawn_requires_approval` (theorem, TurnContractAndSafety:285) — Invariant 4 (`untrusted_spawn_requires_approval`): An `untrusted` trigger can NEVER auto-approve `spawn_worker` under any thread role (Coordinator enters human approval; Worker is denied).
  `∀ (role : TurnContract.ThreadRole), TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpSpawnWorker ≠ TurnContract.PermissionOutcome.autoAllow`
  Library: Eq.symm, noConfusion_of_Nat
