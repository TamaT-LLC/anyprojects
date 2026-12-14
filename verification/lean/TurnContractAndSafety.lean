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

/-! ## 5. Master Bundled Safety Contract -/

/--
ターン状態・再送・障害時の停止・権限境界をまとめた監査対象。
-/
theorem turnContractAndSafety_invariants
    (fromSt toSt : TurnStatus)
    (threshold now windowMs : Nat)
    (existing extra : List Nat)
    (role : ThreadRole)
    (trust : TrustLevel)
    (tool : ToolKind) :
    (isTerminalTurn fromSt = true → canTransitionTurn fromSt toSt = false) ∧
    (classifyOutboxEffect .startTurn = .atMostOnce ∧
      classifyOutboxEffect .startTurn ≠ .idempotent) ∧
    (isSafeModeActive threshold now windowMs existing = true →
      isSafeModeActive threshold now windowMs (existing ++ extra) = true) ∧
    (evaluateToolPolicy role .untrusted .mcpSpawnWorker ≠ .autoAllow) ∧
    (isMutatingHostTool tool = true →
      evaluateToolPolicy .coordinator trust tool = .deny) ∧
    (evaluateToolPolicy .chat trust .mcpSpawnWorker = .deny) := by
  refine ⟨?turnTerm, ?startTurnOnce, ?safeModeMono, ?untrustedSpawn, ?coordRo, ?chatRole⟩
  · intro hTerm
    exact terminal_turn_irreversible fromSt toSt hTerm
  · exact startTurn_always_atMostOnce
  · intro hActive
    exact safeMode_monotone threshold now windowMs existing extra hActive
  · exact untrusted_spawn_requires_approval role
  · intro hMut
    exact coordinator_readonly_denies_mutations trust tool hMut
  · exact chat_cannot_spawn trust

end TurnContract
