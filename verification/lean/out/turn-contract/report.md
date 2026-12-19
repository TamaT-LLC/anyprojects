# TurnContract.turnContractAndSafety_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `TurnContractAndSafety.lean` · Module: `TurnContractAndSafety` · Lean: `v4.34.1`
Lemmas: 13 drawn of 13 · Proof blocks: 12 drawn of 12.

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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ (isTerminalTurn fromSt = true → canTransitionTurn fromSt toSt = false) ∧ (classifyOutboxEffect OutboxEffectType.startTurn = IdempotencyClass.atMostOnce ∧ classifyOutboxEffect OutboxEffectType.startTurn ≠ IdempotencyClass.idempotent) ∧ (isSafeModeActive threshold now windowMs existing = true → isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧ evaluateToolPolicy role TrustLevel.untrusted ToolKind.mcpSpawnWorker ≠ PermissionOutcome.autoAllow ∧ (isMutatingHostTool tool = true → evaluateToolPolicy ThreadRole.coordinator trust tool = PermissionOutcome.deny) ∧ evaluateToolPolicy role TrustLevel.untrusted ToolKind.mcpExternal = PermissionOutcome.requireHumanApproval ∧ evaluateToolPolicy ThreadRole.chat trust ToolKind.mcpSpawnWorker = PermissionOutcome.deny ∧ (redeemPairingTicket ticket t1 = some nextTicket → redeemPairingTicket nextTicket t2 = none) ∧ (canAuthorizeE2eeGateway CompanionAuthKind.bearerToken revoked scope access = false ∧ canAuthorizeE2eeGateway auth revoked RemoteScopeLevel.local access = false ∧ canAuthorizeE2eeGateway auth revoked scope CommandAccessLevel.localOnly = false) ∧ ((registerPushOwner callerDeviceId false = some binding → binding.ownerDeviceId = callerDeviceId) ∧ (revoked = true → registerPushOwner callerDeviceId revoked = none ∧ canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false)) ∧ canLockScreenQuickApprove TrustLevel.untrusted true = false`
  Tactics: `refine ⟨?turnTerm, ?startTurnOnce, ?safeModeMono, ?untrustedSpawn, ?coordRo, ?coordExtMcp, ?chatRole, ?ticketOnce, ?e2eeBoundary, ?pushIsolation, ?untrustedLockScreen⟩`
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ isMutatingHostTool tool = true → evaluateToolPolicy ThreadRole.coordinator trust tool = PermissionOutcome.deny`
  Tactics: `intro hMut`; `exact coordinator_readonly_denies_mutations trust tool hMut`
- **root.5 (coordExtMcp)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ evaluateToolPolicy role TrustLevel.untrusted ToolKind.mcpExternal = PermissionOutcome.requireHumanApproval`
  Tactics: `exact untrusted_external_mcp_requires_approval role`
- **root.6 (chatRole)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ evaluateToolPolicy ThreadRole.chat trust ToolKind.mcpSpawnWorker = PermissionOutcome.deny`
  Tactics: `exact chat_cannot_spawn trust`
- **root.7 (ticketOnce)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ redeemPairingTicket ticket t1 = some nextTicket → redeemPairingTicket nextTicket t2 = none`
  Tactics: `intro hFirst`; `exact pairingTicket_single_consumption ticket nextTicket t1 t2 hFirst`
- **root.8 (e2eeBoundary)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ canAuthorizeE2eeGateway CompanionAuthKind.bearerToken revoked scope access = false ∧ canAuthorizeE2eeGateway auth revoked RemoteScopeLevel.local access = false ∧ canAuthorizeE2eeGateway auth revoked scope CommandAccessLevel.localOnly = false`
  Tactics: `exact e2eeGateway_rejects_bearer_and_local auth revoked scope access`
- **root.9 (pushIsolation)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ (registerPushOwner callerDeviceId false = some binding → binding.ownerDeviceId = callerDeviceId) ∧ (revoked = true → registerPushOwner callerDeviceId revoked = none ∧ canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false)`
  Tactics: `exact push_isolation_and_revocation callerDeviceId targetDeviceId revoked binding`
- **root.10 (untrustedLockScreen)** (clean, assigned, proof)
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
  `ticket : PairingTicketState`
  `nextTicket : PairingTicketState`
  `t1 : Nat`
  `t2 : Nat`
  `auth : CompanionAuthKind`
  `revoked : Bool`
  `scope : RemoteScopeLevel`
  `access : CommandAccessLevel`
  `callerDeviceId : Nat`
  `targetDeviceId : Nat`
  `binding : PushBinding`
  `⊢ canLockScreenQuickApprove TrustLevel.untrusted true = false`
  Tactics: `exact untrusted_never_lockscreen_approved`

## Lemmas
- `TurnContract.turnContractAndSafety_invariants` (theorem, TurnContractAndSafety:523) — ターン状態・再送・障害時の停止・権限境界・モバイルコンパニオンE2EE安全境界をまとめた監査対象。
  `∀ (fromSt toSt : TurnContract.TurnStatus) (threshold now windowMs : Nat) (existing extra : List Nat) (role : TurnContract.ThreadRole) (trust : TurnContract.TrustLevel) (tool : TurnContract.ToolKind) (ticket nextTicket : TurnContract.PairingTicketState) (t1 t2 : Nat) (auth : TurnContract.CompanionAuthKind) (revoked : Bool) (scope : TurnContract.RemoteScopeLevel) (access : TurnContract.CommandAccessLevel) (callerDeviceId targetDeviceId : Nat) (binding : TurnContract.PushBinding), (TurnContract.isTerminalTurn fromSt = true → TurnContract.canTransitionTurn fromSt toSt = false) ∧ (TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn = TurnContract.IdempotencyClass.atMostOnce ∧ TurnContract.classifyOutboxEffect TurnContract.OutboxEffectType.startTurn ≠ TurnContract.IdempotencyClass.idempotent) ∧ (TurnContract.isSafeModeActive threshold now windowMs existing = true → TurnContract.isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧ TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpSpawnWorker ≠ TurnContract.PermissionOutcome.autoAllow ∧ (TurnContract.isMutatingHostTool tool = true → TurnContract.evaluateToolPolicy TurnContract.ThreadRole.coordinator trust tool = TurnContract.PermissionOutcome.deny) ∧ TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpExternal = TurnContract.PermissionOutcome.requireHumanApproval ∧ TurnContract.evaluateToolPolicy TurnContract.ThreadRole.chat trust TurnContract.ToolKind.mcpSpawnWorker = TurnContract.PermissionOutcome.deny ∧ (TurnContract.redeemPairingTicket ticket t1 = some nextTicket → TurnContract.redeemPairingTicket nextTicket t2 = none) ∧ (TurnContract.canAuthorizeE2eeGateway TurnContract.CompanionAuthKind.bearerToken revoked scope access = false ∧ TurnContract.canAuthorizeE2eeGateway auth revoked TurnContract.RemoteScopeLevel.local access = false ∧ TurnContract.canAuthorizeE2eeGateway auth revoked scope TurnContract.CommandAccessLevel.localOnly = false) ∧ ((TurnContract.registerPushOwner callerDeviceId false = some binding → binding.ownerDeviceId = callerDeviceId) ∧ (revoked = true → TurnContract.registerPushOwner callerDeviceId revoked = none ∧ TurnContract.canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false)) ∧ TurnContract.canLockScreenQuickApprove TurnContract.TrustLevel.untrusted true = false`
  Library: Nat.ne_of_beq_eq_false
- `TurnContract.chat_cannot_spawn` (theorem, TurnContractAndSafety:359) — Chat から Worker の作成は実行できない。信頼済みの発話でも同じ。
  `∀ (trust : TurnContract.TrustLevel), TurnContract.evaluateToolPolicy TurnContract.ThreadRole.chat trust TurnContract.ToolKind.mcpSpawnWorker = TurnContract.PermissionOutcome.deny`
- `TurnContract.coordinator_readonly_denies_mutations` (theorem, TurnContractAndSafety:353) — Coordinator Read-Only Defense (`coordinator_readonly_denies_mutations`): Under any trust level, the Coordinator is mechanically denied `write`, `edit`, and `bash` tools.
  `∀ (trust : TurnContract.TrustLevel) (tool : TurnContract.ToolKind), TurnContract.isMutatingHostTool tool = true → TurnContract.evaluateToolPolicy TurnContract.ThreadRole.coordinator trust tool = TurnContract.PermissionOutcome.deny`
  Library: Bool.false_eq_true, Eq.symm, Nat.ne_of_beq_eq_false, eq_self, of_eq_true
- `TurnContract.e2eeGateway_rejects_bearer_and_local` (theorem, TurnContractAndSafety:454) — Invariant 5b (`e2eeGateway_rejects_bearer_and_local`): `E2eeCompanionGateway` always rejects `apd_` bearer tokens, never grants `.local` scope, and never authorizes `.localOnly` commands.
  `∀ (auth : TurnContract.CompanionAuthKind) (revoked : Bool) (scope : TurnContract.RemoteScopeLevel) (access : TurnContract.CommandAccessLevel), TurnContract.canAuthorizeE2eeGateway TurnContract.CompanionAuthKind.bearerToken revoked scope access = false ∧ TurnContract.canAuthorizeE2eeGateway auth revoked TurnContract.RemoteScopeLevel.local access = false ∧ TurnContract.canAuthorizeE2eeGateway auth revoked scope TurnContract.CommandAccessLevel.localOnly = false`
  Library: Eq.symm
- `TurnContract.pairingTicket_single_consumption` (theorem, TurnContractAndSafety:387) — Invariant 5a (`pairingTicket_single_consumption`): Once a one-time pairing ticket has been redeemed, any subsequent redemption attempt fails.
  `∀ (ticket next : TurnContract.PairingTicketState) (t1 t2 : Nat), TurnContract.redeemPairingTicket ticket t1 = some next → TurnContract.redeemPairingTicket next t2 = none`
  Library: Bool.false_and, Bool.false_eq_true, Bool.not_true, Eq.symm, Eq.trans, Option.some.injEq, congrArg, congrFun', eq_false', eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, noConfusion_of_Nat, of_eq_true
- `TurnContract.push_isolation_and_revocation` (theorem, TurnContractAndSafety:482) — Invariant 5c (`push_isolation_and_revocation`): `RegisterPushSubscription` binds only to the caller's `deviceId`, and revoking a device blocks both push registration/dispatch and WebSocket delivery.
  `∀ (callerDeviceId targetDeviceId : Nat) (revoked : Bool) (binding : TurnContract.PushBinding), (TurnContract.registerPushOwner callerDeviceId false = some binding → binding.ownerDeviceId = callerDeviceId) ∧ (revoked = true → TurnContract.registerPushOwner callerDeviceId revoked = none ∧ TurnContract.canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false)`
  Library: Bool.false_and, Bool.false_eq_true, Bool.not_true, Eq.symm, Eq.trans, Option.some.injEq, and_self, congr, congrArg, congrFun', eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, of_eq_true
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
- `TurnContract.untrusted_external_mcp_requires_approval` (theorem, TurnContractAndSafety:345) — External MCP calls from any untrusted turn always escalate to explicit human approval under `docs/03-acp-mcp-protocol-spec.md` §3.1(3), regardless of thread role.
  `∀ (role : TurnContract.ThreadRole), TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpExternal = TurnContract.PermissionOutcome.requireHumanApproval`
  Library: Eq.symm
- `TurnContract.untrusted_never_lockscreen_approved` (theorem, TurnContractAndSafety:514) — Invariant 5d (`untrusted_never_lockscreen_approved`): An `untrusted` permission request can never be approved from a lock-screen notification action.
  `TurnContract.canLockScreenQuickApprove TurnContract.TrustLevel.untrusted true = false`
- `TurnContract.untrusted_spawn_requires_approval` (theorem, TurnContractAndSafety:323) — Invariant 4 (`untrusted_spawn_requires_approval`): An `untrusted` trigger can NEVER auto-approve `spawn_worker` under any thread role (Coordinator enters human approval; Worker is denied).
  `∀ (role : TurnContract.ThreadRole), TurnContract.evaluateToolPolicy role TurnContract.TrustLevel.untrusted TurnContract.ToolKind.mcpSpawnWorker ≠ TurnContract.PermissionOutcome.autoAllow`
  Library: Eq.symm, noConfusion_of_Nat
