/-!
# TurnContractAndSafety

Standalone Lean 4 formalization of:
1. Phase 1 Turn transition relation (`ALLOWED_TURN_TRANSITIONS` in
   `apps/server/src/orchestrator/state-machine.ts`)
2. Outbox idempotency classification (`START_TURN` -> `at-most-once` in
   `packages/contracts/src/events.ts`, `state-machine.ts`, and `recovery.ts`)
3. `CrashLoopDetector` Safe Mode monotonicity (`>= 3` crashes in window in
   `apps/server/src/orchestrator/recovery.ts`)
4. Coordinator Read-Only & `untrusted` `spawn_worker` human-approval gate
   (Phase 3/5 design spec in `docs/01-product-spec.md` §2.1, §3.4 and
   `docs/03-acp-mcp-protocol-spec.md` §2.2, §3.1)

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace TurnContract

/-! ## 1. Turn Lifecycle State Machine -/

/-- Turn status matching `TurnStatus` in `packages/contracts/src/domain.ts`. -/
inductive TurnStatus where
  | requested
  | dispatched
  | streaming
  | completed
  | failed
  | interrupted
  deriving DecidableEq, Repr

/-- Terminal turn statuses that admit no outgoing transitions. -/
def isTerminalTurn : TurnStatus → Bool
  | .completed => true
  | .failed => true
  | .interrupted => true
  | _ => false

/-- Active (non-terminal) turn statuses matching `isTurnActive` in `state-machine.ts`. -/
def isActiveTurn (status : TurnStatus) : Bool :=
  !isTerminalTurn status

/--
Allowed single-step Turn transitions matching `ALLOWED_TURN_TRANSITIONS` in
`apps/server/src/orchestrator/state-machine.ts`.
-/
def canTransitionTurn : TurnStatus → TurnStatus → Bool
  | .requested, .dispatched => true
  | .requested, .failed => true
  | .requested, .interrupted => true
  | .dispatched, .streaming => true
  | .dispatched, .completed => true
  | .dispatched, .failed => true
  | .dispatched, .interrupted => true
  | .streaming, .completed => true
  | .streaming, .failed => true
  | .streaming, .interrupted => true
  | _, _ => false

/-- Multi-step reachability relation over valid Turn transitions. -/
inductive TurnReach : TurnStatus → TurnStatus → Prop where
  | refl (s : TurnStatus) : TurnReach s s
  | step {s₁ s₂ s₃ : TurnStatus} :
      canTransitionTurn s₁ s₂ = true → TurnReach s₂ s₃ → TurnReach s₁ s₃

/--
Invariant 1 (`terminal_turn_irreversible`):
No valid single-step transition can ever leave `completed`, `failed`, or `interrupted`.
-/
theorem terminal_turn_irreversible (fromSt toSt : TurnStatus)
    (hTerm : isTerminalTurn fromSt = true) :
    canTransitionTurn fromSt toSt = false := by
  cases fromSt <;> cases toSt <;> simp [isTerminalTurn, canTransitionTurn] at hTerm ⊢

/--
Corollary (`terminal_turn_no_multistep`):
Any valid multi-step transition path starting from a terminal turn must remain in that exact status.
-/
theorem terminal_turn_no_multistep {fromSt toSt : TurnStatus}
    (hReach : TurnReach fromSt toSt)
    (hTerm : isTerminalTurn fromSt = true) :
    toSt = fromSt := by
  cases hReach with
  | refl => rfl
  | @step _ s₂ _ hStep _ =>
    have hFalse := terminal_turn_irreversible fromSt s₂ hTerm
    rw [hFalse] at hStep
    contradiction

/-! ## 2. Outbox Idempotency Classification -/

/-- Outbox effect types matching `OutboxEffectType` in `packages/contracts/src/domain.ts`. -/
inductive OutboxEffectType where
  | startTurn
  | createWorktree
  | removeWorktree
  | runMergeTree
  deriving DecidableEq, Repr

/-- Outbox idempotency classes matching `IdempotencyClass` in `packages/contracts/src/domain.ts`. -/
inductive IdempotencyClass where
  | idempotent
  | atMostOnce
  deriving DecidableEq, Repr

/--
Static classification of every Outbox effect matching `OutboxEffect` in
`packages/contracts/src/events.ts`.
-/
def classifyOutboxEffect : OutboxEffectType → IdempotencyClass
  | .startTurn => .atMostOnce
  | .createWorktree => .idempotent
  | .removeWorktree => .idempotent
  | .runMergeTree => .idempotent

/--
Step 6 startup recovery filter (`recovery.ts:385-387`):
An outbox effect may only be resumed on startup if Safe Mode is inactive and
the effect is classified as `idempotent`.
-/
def isResumableOnRecovery (effect : OutboxEffectType) (safeModeActive : Bool) : Bool :=
  !safeModeActive && (classifyOutboxEffect effect == .idempotent)

/--
Invariant 2 (`startTurn_always_atMostOnce`):
`START_TURN` is always classified as `at-most-once` and is NEVER classified as `idempotent`.
-/
theorem startTurn_always_atMostOnce :
    classifyOutboxEffect .startTurn = .atMostOnce ∧
      classifyOutboxEffect .startTurn ≠ .idempotent := by
  constructor
  · rfl
  · intro h
    cases h

/--
Corollary (`startTurn_never_resumed_on_recovery`):
Regardless of whether Safe Mode is active, `START_TURN` is never resumed on daemon recovery.
-/
theorem startTurn_never_resumed_on_recovery (safeModeActive : Bool) :
    isResumableOnRecovery .startTurn safeModeActive = false := by
  cases safeModeActive <;> rfl

/-! ## 3. CrashLoopDetector & Safe Mode Monotonicity -/

/-- Default threshold matching `DEFAULT_CRASH_LOOP_THRESHOLD = 3` in `recovery.ts`. -/
def defaultCrashLoopThreshold : Nat := 3

/-- Default sliding window matching `DEFAULT_CRASH_LOOP_WINDOW_MS = 5 * 60 * 1000` in `recovery.ts`. -/
def defaultCrashLoopWindowMs : Nat := 300000

/--
Window membership predicate matching `ts >= cutoff && ts <= now` where `cutoff = now - windowMs`
(assuming non-negative timestamps and non-decreasing clock `now ≥ windowMs`).
-/
def inCrashWindow (now windowMs ts : Nat) : Bool :=
  decide (now - windowMs ≤ ts ∧ ts ≤ now)

/-- Filters recorded crash timestamps falling inside `[now - windowMs, now]`. -/
def recentCrashes (now windowMs : Nat) (timestamps : List Nat) : List Nat :=
  timestamps.filter (inCrashWindow now windowMs)

/--
Safe Mode activation check matching `recent.length >= this.threshold` in
`CrashLoopDetector.buildEvaluation` (`apps/server/src/orchestrator/recovery.ts:120`).
-/
def isSafeModeActive (threshold now windowMs : Nat) (timestamps : List Nat) : Bool :=
  decide ((recentCrashes now windowMs timestamps).length ≥ threshold)

/-- Filtering a concatenated crash list never decreases the recent crash count. -/
theorem recentCrashes_append_length_ge (now windowMs : Nat)
    (existing extra : List Nat) :
    (recentCrashes now windowMs existing).length ≤
      (recentCrashes now windowMs (existing ++ extra)).length := by
  unfold recentCrashes
  rw [List.filter_append, List.length_append]
  omega

/--
Invariant 3 (`safeMode_monotone`):
At a fixed evaluation time `now` and window `windowMs`, appending additional crash records
never turns off Safe Mode once the threshold (`>= threshold`, default `3`) has been reached.
-/
theorem safeMode_monotone (threshold now windowMs : Nat)
    (existing extra : List Nat)
    (hActive : isSafeModeActive threshold now windowMs existing = true) :
    isSafeModeActive threshold now windowMs (existing ++ extra) = true := by
  unfold isSafeModeActive at hActive ⊢
  have hGe : threshold ≤ (recentCrashes now windowMs existing).length :=
    of_decide_eq_true hActive
  have hMono : (recentCrashes now windowMs existing).length ≤
      (recentCrashes now windowMs (existing ++ extra)).length :=
    recentCrashes_append_length_ge now windowMs existing extra
  have hFinal : threshold ≤ (recentCrashes now windowMs (existing ++ extra)).length :=
    Nat.le_trans hGe hMono
  exact decide_eq_true hFinal

/--
Corollary (`safeMode_monotone_record`):
Recording a new abnormal exit at `now` (`recordAbnormalExit(now)`) preserves Safe Mode
whenever the default threshold (`3`) was already met.
-/
theorem safeMode_monotone_record (now : Nat) (existing : List Nat)
    (hActive : isSafeModeActive defaultCrashLoopThreshold now defaultCrashLoopWindowMs existing = true) :
    isSafeModeActive defaultCrashLoopThreshold now defaultCrashLoopWindowMs (existing ++ [now]) = true := by
  exact safeMode_monotone defaultCrashLoopThreshold now defaultCrashLoopWindowMs existing [now] hActive

/-! ## 4. Coordinator Read-Only & Untrusted Spawn Approval Gate (Phase 3/5 Design Spec) -/

/-- Thread role matching `ThreadRole` in `packages/contracts/src/domain.ts`. -/
inductive ThreadRole where
  | coordinator
  | worker
  | chat
  deriving DecidableEq, Repr

/-- Turn trust level matching `TrustLevel` in `packages/contracts/src/domain.ts`. -/
inductive TrustLevel where
  | trusted
  | untrusted
  deriving DecidableEq, Repr

/-- Tool categories governed by the Coordinator Read-Only and MCP approval policies. -/
inductive ToolKind where
  | read
  | search
  | write
  | edit
  | bash
  | mcpSpawnWorker
  | mcpReadOnly
  | mcpExternal
  deriving DecidableEq, Repr

/-- Policy outcome produced by the ACP / MCP authorization layer. -/
inductive PermissionOutcome where
  | autoAllow
  | requireHumanApproval
  | deny
  deriving DecidableEq, Repr

/-- Host-side mutating tools that the Coordinator is strictly forbidden from executing. -/
def isMutatingHostTool : ToolKind → Bool
  | .write => true
  | .edit => true
  | .bash => true
  | _ => false

/--
Formal authorization policy for Coordinator Read-Only defense (`docs/03-acp-mcp-protocol-spec.md`
§3.1) and `untrusted` spawn approval gate (`docs/01-product-spec.md` §3.4, `docs/03` §2.2).
-/
def evaluateToolPolicy (role : ThreadRole) (trust : TrustLevel) (tool : ToolKind) :
    PermissionOutcome :=
  match role, tool with
  | .coordinator, .read => .autoAllow
  | .coordinator, .search => .autoAllow
  | .coordinator, .mcpReadOnly => .autoAllow
  | .coordinator, .mcpExternal =>
    match trust with
    | .trusted => .autoAllow
    | .untrusted => .requireHumanApproval
  | .coordinator, .mcpSpawnWorker =>
    match trust with
    | .trusted => .autoAllow
    | .untrusted => .requireHumanApproval
  | .coordinator, .write => .deny
  | .coordinator, .edit => .deny
  | .coordinator, .bash => .deny
  | .chat, .read | .worker, .read => .autoAllow
  | .chat, .search | .worker, .search => .autoAllow
  | .chat, .mcpReadOnly | .worker, .mcpReadOnly => .autoAllow
  | .chat, .mcpExternal | .worker, .mcpExternal =>
    match trust with
    | .trusted => .autoAllow
    | .untrusted => .requireHumanApproval
  | .chat, .mcpSpawnWorker | .worker, .mcpSpawnWorker => .deny
  | .chat, .write | .worker, .write =>
    match trust with
    | .trusted => .autoAllow
    | .untrusted => .requireHumanApproval
  | .chat, .edit | .worker, .edit =>
    match trust with
    | .trusted => .autoAllow
    | .untrusted => .requireHumanApproval
  | .chat, .bash | .worker, .bash => .requireHumanApproval

inductive PermissionMode where
  | standard
  | autoWorktree
  | autoTrusted
  deriving DecidableEq, Repr

/-- safeLocal はコマンド解析と作業領域の境界検査の両方を通った場合のみ真。 -/
def evaluateToolPolicyWithMode (role : ThreadRole) (trust : TrustLevel) (tool : ToolKind)
    (mode : PermissionMode) (safeLocal : Bool) : PermissionOutcome :=
  match role, trust, tool, mode with
  | .worker, .trusted, .bash, .autoTrusted
  | .chat, .trusted, .bash, .autoTrusted => .autoAllow
  | .worker, .trusted, .bash, .autoWorktree
  | .chat, .trusted, .bash, .autoWorktree =>
    if safeLocal then .autoAllow else .requireHumanApproval
  | _, _, _, _ => evaluateToolPolicy role trust tool

/-- 秘密保護・内蔵 MCP の判定後、ホスト側での特権要求を既存の許可規則より先に扱う。 -/
def evaluateHostToolPolicy (role : ThreadRole) (trust : TrustLevel) (tool : ToolKind)
    (mode : PermissionMode) (safeLocal readOnly privileged : Bool) : PermissionOutcome :=
  if privileged then
    if role = .coordinator ∨ readOnly then .deny else .requireHumanApproval
  else evaluateToolPolicyWithMode role trust tool mode safeLocal

theorem privileged_never_auto_allows (role : ThreadRole) (trust : TrustLevel) (tool : ToolKind)
    (mode : PermissionMode) (safeLocal readOnly : Bool) :
    evaluateHostToolPolicy role trust tool mode safeLocal readOnly true ≠ .autoAllow := by
  simp [evaluateHostToolPolicy]
  split <;> simp

theorem privileged_coordinator_or_readonly_denied (role : ThreadRole) (trust : TrustLevel)
    (tool : ToolKind) (mode : PermissionMode) (safeLocal readOnly : Bool)
    (h : role = .coordinator ∨ readOnly = true) :
    evaluateHostToolPolicy role trust tool mode safeLocal readOnly true = .deny := by
  simp [evaluateHostToolPolicy, h]

theorem privileged_worker_requires_human (role : ThreadRole) (trust : TrustLevel)
    (tool : ToolKind) (mode : PermissionMode) (safeLocal : Bool) (h : role ≠ .coordinator) :
    evaluateHostToolPolicy role trust tool mode safeLocal false true = .requireHumanApproval := by
  simp [evaluateHostToolPolicy, h]

theorem nonprivileged_policy_preserved (role : ThreadRole) (trust : TrustLevel) (tool : ToolKind)
    (mode : PermissionMode) (safeLocal readOnly : Bool) :
    evaluateHostToolPolicy role trust tool mode safeLocal readOnly false =
      evaluateToolPolicyWithMode role trust tool mode safeLocal := by
  rfl

/-- 承認経路の制限。拒否はこの条件にかかわらず許す。 -/
def canApprovePermission (trust : TrustLevel) (privileged supervisor batch : Bool) : Bool :=
  !(privileged && (supervisor || batch)) && !(batch && decide (trust = .untrusted))

theorem supervisor_cannot_approve_privileged (trust : TrustLevel) (batch : Bool) :
    canApprovePermission trust true true batch = false := by
  simp [canApprovePermission]

theorem batch_cannot_approve_privileged (trust : TrustLevel) (supervisor : Bool) :
    canApprovePermission trust true supervisor true = false := by
  simp [canApprovePermission]

theorem coordinator_mode_denies_mutations (mode : PermissionMode) (safeLocal : Bool)
    (trust : TrustLevel) (tool : ToolKind) (h : isMutatingHostTool tool = true) :
    evaluateToolPolicyWithMode .coordinator trust tool mode safeLocal = .deny := by
  cases tool <;> simp [isMutatingHostTool, evaluateToolPolicyWithMode, evaluateToolPolicy] at h ⊢

theorem untrusted_mode_never_allows (mode : PermissionMode) (safeLocal : Bool)
    (role : ThreadRole) (tool : ToolKind)
    (h : isMutatingHostTool tool = true ∨ tool = .mcpSpawnWorker ∨ tool = .mcpExternal) :
    evaluateToolPolicyWithMode role .untrusted tool mode safeLocal ≠ .autoAllow := by
  cases role <;> cases tool <;>
    simp [isMutatingHostTool, evaluateToolPolicyWithMode, evaluateToolPolicy] at h ⊢

/--
Invariant 4 (`untrusted_spawn_requires_approval`):
An `untrusted` trigger can NEVER auto-approve `spawn_worker` under any thread role
(Coordinator enters human approval; Worker is denied).
-/
theorem untrusted_spawn_requires_approval (role : ThreadRole) :
    evaluateToolPolicy role .untrusted .mcpSpawnWorker ≠ .autoAllow := by
  cases role with
  | coordinator =>
    intro h
    cases h
  | worker | chat =>
    intro h
    cases h

/--
Coordinator-specific consequence (`coordinator_untrusted_spawn_waits_human`):
An `untrusted` Coordinator turn invoking `spawn_worker` strictly requires explicit human approval.
-/
theorem coordinator_untrusted_spawn_waits_human :
    evaluateToolPolicy .coordinator .untrusted .mcpSpawnWorker = .requireHumanApproval := by
  rfl

/--
External MCP calls from any untrusted turn always escalate to explicit human approval
under `docs/03-acp-mcp-protocol-spec.md` §3.1(3), regardless of thread role.
-/
theorem untrusted_external_mcp_requires_approval (role : ThreadRole) :
    evaluateToolPolicy role .untrusted .mcpExternal = .requireHumanApproval := by
  cases role <;> rfl

/--
Coordinator Read-Only Defense (`coordinator_readonly_denies_mutations`):
Under any trust level, the Coordinator is mechanically denied `write`, `edit`, and `bash` tools.
-/
theorem coordinator_readonly_denies_mutations (trust : TrustLevel) (tool : ToolKind)
    (hMut : isMutatingHostTool tool = true) :
    evaluateToolPolicy .coordinator trust tool = .deny := by
  cases tool <;> simp [isMutatingHostTool, evaluateToolPolicy] at hMut ⊢

/-- Chat から Worker の作成は実行できない。信頼済みの発話でも同じ。 -/
theorem chat_cannot_spawn (trust : TrustLevel) :
    evaluateToolPolicy .chat trust .mcpSpawnWorker = .deny := by
  rfl

/-! ## 5. Mobile Companion & E2EE Security Invariants (Phase 6) -/

/-- One-time mobile pairing ticket state. -/
structure PairingTicketState where
  consumed : Bool
  expiresAt : Nat
  deriving DecidableEq, Repr

/-- A pairing ticket can be redeemed only while unconsumed and strictly before `expiresAt`. -/
def canRedeemPairingTicket (ticket : PairingTicketState) (nowMs : Nat) : Bool :=
  !ticket.consumed && decide (nowMs < ticket.expiresAt)

/-- Atomically consumes a pairing ticket on redemption. -/
def redeemPairingTicket (ticket : PairingTicketState) (nowMs : Nat) :
    Option PairingTicketState :=
  if canRedeemPairingTicket ticket nowMs then
    some { ticket with consumed := true }
  else
    none

/--
Invariant 5a (`pairingTicket_single_consumption`):
Once a one-time pairing ticket has been redeemed, any subsequent redemption attempt fails.
-/
theorem pairingTicket_single_consumption (ticket next : PairingTicketState) (t1 t2 : Nat)
    (hFirst : redeemPairingTicket ticket t1 = some next) :
    redeemPairingTicket next t2 = none := by
  unfold redeemPairingTicket at hFirst ⊢
  cases hCan : canRedeemPairingTicket ticket t1
  · simp [hCan] at hFirst
  · simp [hCan] at hFirst
    subst hFirst
    simp [canRedeemPairingTicket]

/--
Corollary (`pairingTicket_expired_rejected`):
An expired pairing ticket (`expiresAt ≤ nowMs`) cannot be redeemed to register a device key.
-/
theorem pairingTicket_expired_rejected (ticket : PairingTicketState) (nowMs : Nat)
    (hExp : ticket.expiresAt ≤ nowMs) :
    redeemPairingTicket ticket nowMs = none := by
  have hNotLt : ¬ (nowMs < ticket.expiresAt) := Nat.not_lt_of_ge hExp
  simp [redeemPairingTicket, canRedeemPairingTicket, hNotLt]

/-- Authentication mechanism presented on a transport connection. -/
inductive CompanionAuthKind where
  | e2eeKey
  | bearerToken
  deriving DecidableEq, Repr

/-- Privilege scope level on `E2eeCompanionGateway`. -/
inductive RemoteScopeLevel where
  | local
  | full
  | supervisor
  deriving DecidableEq, Repr

/-- Minimum command access classification matching `RemoteCommandAccess`. -/
inductive CommandAccessLevel where
  | localOnly
  | fullOnly
  | supervisorOrAbove
  deriving DecidableEq, Repr

/--
Authorization gate for `E2eeCompanionGateway`:
rejects bearer (`apd_`) tokens, rejects `.local` privilege escalation, and rejects `.localOnly`
commands for every remote scope.
-/
def canAuthorizeE2eeGateway (auth : CompanionAuthKind) (deviceRevoked : Bool)
    (claimedScope : RemoteScopeLevel) (access : CommandAccessLevel) : Bool :=
  match auth with
  | .bearerToken => false
  | .e2eeKey =>
    if deviceRevoked then
      false
    else
      match claimedScope, access with
      | .local, _ => false
      | .full, .localOnly => false
      | .full, .fullOnly => true
      | .full, .supervisorOrAbove => true
      | .supervisor, .localOnly => false
      | .supervisor, .fullOnly => false
      | .supervisor, .supervisorOrAbove => true

/--
Invariant 5b (`e2eeGateway_rejects_bearer_and_local`):
`E2eeCompanionGateway` always rejects `apd_` bearer tokens, never grants `.local` scope,
and never authorizes `.localOnly` commands.
-/
theorem e2eeGateway_rejects_bearer_and_local (auth : CompanionAuthKind) (revoked : Bool)
    (scope : RemoteScopeLevel) (access : CommandAccessLevel) :
    canAuthorizeE2eeGateway .bearerToken revoked scope access = false ∧
    canAuthorizeE2eeGateway auth revoked .local access = false ∧
    canAuthorizeE2eeGateway auth revoked scope .localOnly = false := by
  refine ⟨rfl, ?localScope, ?localCmd⟩
  · cases auth <;> cases revoked <;> rfl
  · cases auth <;> cases revoked <;> cases scope <;> rfl

/-- Per-device push notification registration binding. -/
structure PushBinding where
  ownerDeviceId : Nat
  active : Bool
  deriving DecidableEq, Repr

/-- `RegisterPushSubscription` binds the push registration strictly to the caller's `deviceId`. -/
def registerPushOwner (callerDeviceId : Nat) (revoked : Bool) : Option PushBinding :=
  if revoked then none else some { ownerDeviceId := callerDeviceId, active := true }

/-- Both WebSocket delivery and Push dispatch require the target device to be active (not revoked). -/
def canDeliverWsAndPush (deviceId targetDeviceId : Nat) (revoked : Bool) : Bool :=
  !revoked && decide (deviceId = targetDeviceId)

/--
Invariant 5c (`push_isolation_and_revocation`):
`RegisterPushSubscription` binds only to the caller's `deviceId`, and revoking a device blocks
both push registration/dispatch and WebSocket delivery.
-/
theorem push_isolation_and_revocation (callerDeviceId targetDeviceId : Nat)
    (revoked : Bool) (binding : PushBinding) :
    (registerPushOwner callerDeviceId false = some binding →
      binding.ownerDeviceId = callerDeviceId) ∧
    (revoked = true →
      registerPushOwner callerDeviceId revoked = none ∧
      canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false) := by
  constructor
  · intro hReg
    simp [registerPushOwner] at hReg
    subst hReg
    rfl
  · intro hRev
    subst hRev
    simp [registerPushOwner, canDeliverWsAndPush]

/--
Lock-screen notification quick-approve policy:
`untrusted` permissions must never be auto-approved or approved directly from a lock-screen
notification action (`isNotificationAction = true`).
-/
def canLockScreenQuickApprove (trust : TrustLevel) (isNotificationAction : Bool) : Bool :=
  match trust, isNotificationAction with
  | .trusted, true => true
  | .trusted, false => true
  | .untrusted, true => false
  | .untrusted, false => true

/--
Invariant 5d (`untrusted_never_lockscreen_approved`):
An `untrusted` permission request can never be approved from a lock-screen notification action.
-/
theorem untrusted_never_lockscreen_approved :
    canLockScreenQuickApprove .untrusted true = false := by
  rfl

/-! ## 6. Master Bundled Safety Contract -/

/--
ターン状態・再送・障害時の停止・権限境界・モバイルコンパニオンE2EE安全境界をまとめた監査対象。
-/
theorem turnContractAndSafety_invariants
    (fromSt toSt : TurnStatus)
    (threshold now windowMs : Nat)
    (existing extra : List Nat)
    (role : ThreadRole)
    (trust : TrustLevel)
    (tool : ToolKind)
    (ticket nextTicket : PairingTicketState)
    (t1 t2 : Nat)
    (auth : CompanionAuthKind)
    (revoked : Bool)
    (scope : RemoteScopeLevel)
    (access : CommandAccessLevel)
    (callerDeviceId targetDeviceId : Nat)
    (binding : PushBinding) :
    (isTerminalTurn fromSt = true → canTransitionTurn fromSt toSt = false) ∧
    (classifyOutboxEffect .startTurn = .atMostOnce ∧
      classifyOutboxEffect .startTurn ≠ .idempotent) ∧
    (isSafeModeActive threshold now windowMs existing = true →
      isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧
    (evaluateToolPolicy role .untrusted .mcpSpawnWorker ≠ .autoAllow) ∧
    (isMutatingHostTool tool = true →
      evaluateToolPolicy .coordinator trust tool = .deny) ∧
    (evaluateToolPolicy role .untrusted .mcpExternal = .requireHumanApproval) ∧
    (evaluateToolPolicy .chat trust .mcpSpawnWorker = .deny) ∧
    (redeemPairingTicket ticket t1 = some nextTicket →
      redeemPairingTicket nextTicket t2 = none) ∧
    (canAuthorizeE2eeGateway .bearerToken revoked scope access = false ∧
      canAuthorizeE2eeGateway auth revoked .local access = false ∧
      canAuthorizeE2eeGateway auth revoked scope .localOnly = false) ∧
    ((registerPushOwner callerDeviceId false = some binding →
        binding.ownerDeviceId = callerDeviceId) ∧
      (revoked = true →
        registerPushOwner callerDeviceId revoked = none ∧
        canDeliverWsAndPush callerDeviceId targetDeviceId revoked = false)) ∧
    (canLockScreenQuickApprove .untrusted true = false) := by
  refine ⟨?turnTerm, ?startTurnOnce, ?safeModeMono, ?untrustedSpawn, ?coordRo, ?coordExtMcp,
    ?chatRole, ?ticketOnce, ?e2eeBoundary, ?pushIsolation, ?untrustedLockScreen⟩
  · intro hTerm
    exact terminal_turn_irreversible fromSt toSt hTerm
  · exact startTurn_always_atMostOnce
  · intro hActive
    exact safeMode_monotone threshold now windowMs existing extra hActive
  · exact untrusted_spawn_requires_approval role
  · intro hMut
    exact coordinator_readonly_denies_mutations trust tool hMut
  · exact untrusted_external_mcp_requires_approval role
  · exact chat_cannot_spawn trust
  · intro hFirst
    exact pairingTicket_single_consumption ticket nextTicket t1 t2 hFirst
  · exact e2eeGateway_rejects_bearer_and_local auth revoked scope access
  · exact push_isolation_and_revocation callerDeviceId targetDeviceId revoked binding
  · exact untrusted_never_lockscreen_approved

-- 0 = silent, 1 = briefing, 2 = interrupt. 人間の入力には分類を付けない。
def backgroundFloor (pending untrusted incomplete advisory : Bool) : Nat :=
  if pending then 2 else if untrusted || incomplete || advisory then 1 else 0

def finalDisposition (user pending untrusted incomplete advisory : Bool)
    (declaredSilent : Bool) : Option Nat :=
  if user then none else some (max (if declaredSilent then 0 else 1)
    (backgroundFloor pending untrusted incomplete advisory))

theorem disposition_safety (u p t f a d : Bool) :
    finalDisposition true p t f a d = none ∧
    finalDisposition false true t f a d = some 2 ∧
    finalDisposition u p true f a d ≠ some 0 ∧
    backgroundFloor p t f a ≤ (finalDisposition false p t f a d).getD 0 := by
  constructor
  · rfl
  constructor
  · cases d <;> rfl
  constructor
  · cases u <;> cases p <;> cases d <;> simp [finalDisposition, backgroundFloor]
  · exact Nat.le_max_right _ _

end TurnContract
