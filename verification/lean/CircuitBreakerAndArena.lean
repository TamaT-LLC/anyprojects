/-!
# CircuitBreakerAndArena

Standalone Lean 4 formalization of:
1. Engine Circuit Breaker & Quota Failover (`docs/01-product-spec.md` §2.5;
   `EngineId` / `QuotaExceededError` in `packages/contracts/src/engines.ts`,
   `autoFailoverEnabled` in `packages/contracts/src/domain.ts`):
   - `open_circuit_blocks_dispatch`: an `open` engine can never be dispatched.
   - `failover_never_selects_failed_or_open`: `selectFailoverTarget` NEVER returns the
     failed engine itself and NEVER returns an engine whose circuit is not `closed`.
   - `all_open_returns_none`: when all engines are non-`closed`, `selectFailoverTarget`
     returns `none` (forcing human escalation and preventing cascading quota burn).
2. Arena Fairness & Unique Winner Adoption (`docs/01-product-spec.md` §2.3;
   `handleForkArena` in `apps/server/src/mcp/uds-mcp-server.ts`):
   - `arena_fairness_shared_snapshot`: all workers spawned for a valid Arena share
     identical `(baseCommit, contextVersion)`.
   - `adopt_produces_unique_winner`: adopting a participating worker produces
     `status = adopted` with exactly that `winnerId`, and marks every non-winner
     worker `archived`.
   - `adopted_arena_irreversible`: once `status = adopted`, `adoptWinner` can never
     replace the winner or succeed a second time.

Standard library only (no `lakefile`, no `.lake/`, zero `sorry`, zero `native_decide`,
zero custom axioms).
-/

namespace CircuitArena

/-! ## 1. Engine Circuit Breaker & Quota Failover -/

/-- Supported coding-agent engines matching `EngineId` in `packages/contracts/src/engines.ts`. -/
inductive Engine where
  | claude
  | codex
  | antigravity
  | grok
  deriving DecidableEq, Repr

/-- Per-engine circuit breaker state (`docs/01-product-spec.md` §2.5). -/
inductive CircuitState where
  | closed
  | open
  | half_open
  deriving DecidableEq, Repr

/-- Total map from each engine to its current circuit breaker state. -/
abbrev CircuitTable := Engine → CircuitState

/-- Default engine priority list matching `ALL_ENGINE_IDS` in `packages/contracts/src/engines.ts`. -/
def defaultEnginePriority : List Engine :=
  [.claude, .codex, .antigravity, .grok]

/--
Whether a worker turn may be dispatched to `engine` under `circuits`.
An `open` circuit strictly blocks dispatch; `closed` allows normal traffic and
`half_open` allows a single cooldown probe.
-/
def canDispatch (circuits : CircuitTable) (engine : Engine) : Bool :=
  match circuits engine with
  | .closed => true
  | .open => false
  | .half_open => true

/--
Trips the circuit breaker for `failed` to `open` upon `QuotaExceededError`,
leaving all other engines untouched.
-/
def tripCircuit (circuits : CircuitTable) (failed : Engine) : CircuitTable :=
  fun e => if e = failed then .open else circuits e

/--
Eligibility predicate for failover target selection:
the candidate must differ from the failed engine and must have a strictly `closed` circuit.
-/
def isFailoverCandidate (circuits : CircuitTable) (failed candidate : Engine) : Bool :=
  decide (candidate ≠ failed) && decide (circuits candidate = .closed)

/--
Deterministic failover target selection along a priority order (`docs/01-product-spec.md` §2.5).
Selects the first engine in `priorityOrder` that is neither `failed` nor non-`closed`,
returning `none` when no eligible healthy engine exists (forcing human escalation).
-/
def selectFailoverTarget (circuits : CircuitTable) (failed : Engine)
    (priorityOrder : List Engine) : Option Engine :=
  priorityOrder.find? (isFailoverCandidate circuits failed)

/-- Helper lemma: if `selectFailoverTarget` returns `some target`, the candidate predicate holds. -/
theorem selectFailoverTarget_satisfies_candidate
    (circuits : CircuitTable) (failed target : Engine) (priorityOrder : List Engine)
    (hSel : selectFailoverTarget circuits failed priorityOrder = some target) :
    isFailoverCandidate circuits failed target = true := by
  induction priorityOrder with
  | nil =>
    simp [selectFailoverTarget] at hSel
  | cons hd tl ih =>
    simp only [selectFailoverTarget, List.find?] at hSel
    cases hPred : isFailoverCandidate circuits failed hd with
    | true =>
      rw [hPred] at hSel
      injection hSel with hEq
      rw [← hEq]
      exact hPred
    | false =>
      rw [hPred] at hSel
      exact ih hSel

/--
Invariant 1 (`open_circuit_blocks_dispatch`):
An engine whose circuit breaker is `open` can NEVER be dispatched.
-/
theorem open_circuit_blocks_dispatch (circuits : CircuitTable) (engine : Engine)
    (hOpen : circuits engine = .open) :
    canDispatch circuits engine = false := by
  simp [canDispatch, hOpen]

/--
Invariant 2 (`failover_never_selects_failed_or_open`):
`selectFailoverTarget` NEVER returns the failed engine itself and NEVER returns an engine
whose circuit is not `closed` (excluding both `open` and `half_open` engines).
-/
theorem failover_never_selects_failed_or_open
    (circuits : CircuitTable) (failed target : Engine) (priorityOrder : List Engine)
    (hSel : selectFailoverTarget circuits failed priorityOrder = some target) :
    target ≠ failed ∧ circuits target = .closed := by
  have hCand : isFailoverCandidate circuits failed target = true :=
    selectFailoverTarget_satisfies_candidate circuits failed target priorityOrder hSel
  unfold isFailoverCandidate at hCand
  have hAnd := Bool.and_eq_true_iff.mp hCand
  exact ⟨of_decide_eq_true hAnd.1, of_decide_eq_true hAnd.2⟩

/--
Invariant 3 (`all_open_returns_none`):
When all engines have non-`closed` circuits (e.g. all `open` or `half_open`),
`selectFailoverTarget` returns `none`, forcing human escalation and preventing
cascading quota burn.
-/
theorem all_open_returns_none
    (circuits : CircuitTable) (failed : Engine) (priorityOrder : List Engine)
    (hAllNonClosed : ∀ e : Engine, circuits e ≠ .closed) :
    selectFailoverTarget circuits failed priorityOrder = none := by
  induction priorityOrder with
  | nil =>
    rfl
  | cons hd tl ih =>
    have hClosedFalse : decide (circuits hd = .closed) = false :=
      decide_eq_false (hAllNonClosed hd)
    have hCandFalse : isFailoverCandidate circuits failed hd = false := by
      simp [isFailoverCandidate, hClosedFalse]
    simp only [selectFailoverTarget, List.find?, hCandFalse]
    exact ih

/--
Corollary (`tripCircuit_blocks_and_excludes_failed`):
After `QuotaExceededError` trips `failed` via `tripCircuit`, `failed` is blocked from dispatch
and any selected failover target is distinct from `failed` and already `closed` in `circuits`.
-/
theorem tripCircuit_blocks_and_excludes_failed
    (circuits : CircuitTable) (failed : Engine) (priorityOrder : List Engine) :
    canDispatch (tripCircuit circuits failed) failed = false ∧
      (∀ target : Engine,
        selectFailoverTarget (tripCircuit circuits failed) failed priorityOrder = some target →
        target ≠ failed ∧ circuits target = .closed) := by
  constructor
  · apply open_circuit_blocks_dispatch
    simp [tripCircuit]
  · intro target hSel
    have hSafe :=
      failover_never_selects_failed_or_open (tripCircuit circuits failed) failed target
        priorityOrder hSel
    have hNe : target ≠ failed := hSafe.1
    have hClosedTripped : tripCircuit circuits failed target = .closed := hSafe.2
    simp [tripCircuit, hNe] at hClosedTripped
    exact ⟨hNe, hClosedTripped⟩

/-! ## 2. Arena Fairness & Unique Winner Adoption -/

/-- Arena lifecycle status (`docs/01-product-spec.md` §2.3). -/
inductive ArenaStatus where
  | running
  | comparing
  | adopted
  | cancelled
  deriving DecidableEq, Repr

/-- Per-worker status inside an Arena comparison group. -/
inductive ArenaWorkerStatus where
  | active
  | completed
  | winner
  | archived
  deriving DecidableEq, Repr

/-- A single worker spawned as part of an Arena (`fork_arena`). -/
structure ArenaWorker where
  workerId : Nat
  engine : Engine
  baseCommit : String
  contextVersion : Nat
  taskPrompt : String
  status : ArenaWorkerStatus
  deriving DecidableEq, Repr

/-- Aggregate state of a Best-of-N Arena group (`docs/01-product-spec.md` §2.3). -/
structure Arena where
  arenaGroupId : Nat
  baseCommit : String
  contextVersion : Nat
  taskPrompt : String
  status : ArenaStatus
  workers : List ArenaWorker
  winnerId : Option Nat
  deriving DecidableEq, Repr

/--
Fairness validity predicate for an Arena (`docs/01-product-spec.md` §2.3):
participant worker IDs are pairwise distinct, and every participating worker was spawned
from the exact same pinned `(baseCommit, contextVersion)` snapshot and identical `taskPrompt`.
-/
def ValidArena (arena : Arena) : Prop :=
  (arena.workers.map ArenaWorker.workerId).Pairwise (· ≠ ·) ∧
  ∀ w ∈ arena.workers,
    w.baseCommit = arena.baseCommit ∧
    w.contextVersion = arena.contextVersion ∧
    w.taskPrompt = arena.taskPrompt

/--
Constructive Arena spawner (`fork_arena`) that pins a single `(baseCommit, contextVersion, taskPrompt)`
snapshot across every spawned worker.
-/
def spawnArena (arenaGroupId : Nat) (baseCommit : String) (contextVersion : Nat)
    (taskPrompt : String) (participants : List (Nat × Engine)) : Arena :=
  { arenaGroupId := arenaGroupId
    baseCommit := baseCommit
    contextVersion := contextVersion
    taskPrompt := taskPrompt
    status := .running
    workers := participants.map (fun p =>
      { workerId := p.1
        engine := p.2
        baseCommit := baseCommit
        contextVersion := contextVersion
        taskPrompt := taskPrompt
        status := .active })
    winnerId := none }

/-- Checks whether `workerId` participates in `arena`. -/
def isParticipant (arena : Arena) (workerId : Nat) : Bool :=
  arena.workers.any (fun w => decide (w.workerId = workerId))

/-- Updates a worker's status on winner adoption: the chosen winner becomes `winner`, all others `archived`. -/
def finalizeArenaWorker (chosenId : Nat) (w : ArenaWorker) : ArenaWorker :=
  if w.workerId = chosenId then
    { w with status := .winner }
  else
    { w with status := .archived }

private theorem filter_finalize_winner_eq_nil
    (xs : List ArenaWorker) (chosenId : Nat)
    (hNo : ∀ w ∈ xs, w.workerId ≠ chosenId) :
    ((xs.map (finalizeArenaWorker chosenId)).filter (fun w => decide (w.status = .winner))) = [] := by
  induction xs with
  | nil => simp
  | cons hd tl ih =>
    have hHdNe : hd.workerId ≠ chosenId := hNo hd (by simp)
    have hTl : ∀ w ∈ tl, w.workerId ≠ chosenId := fun w hw => hNo w (by simp [hw])
    have hIh := ih hTl
    simp only [List.map_cons, List.filter_cons]
    have hNotWin : ¬ ((finalizeArenaWorker chosenId hd).status = .winner) := by
      simp [finalizeArenaWorker, hHdNe]
    simp [hNotWin, hIh]

private theorem length_filter_finalize_winner_eq_one
    (xs : List ArenaWorker) (chosenId : Nat)
    (hPair : (xs.map ArenaWorker.workerId).Pairwise (· ≠ ·))
    (hAny : xs.any (fun w => decide (w.workerId = chosenId)) = true) :
    ((xs.map (finalizeArenaWorker chosenId)).filter (fun w => decide (w.status = .winner))).length = 1 := by
  induction xs with
  | nil => simp at hAny
  | cons hd tl ih =>
    simp only [List.map_cons, List.pairwise_cons] at hPair
    rcases hPair with ⟨hHeadNe, hTailPair⟩
    by_cases hEq : hd.workerId = chosenId
    · have hTlNo : ∀ w ∈ tl, w.workerId ≠ chosenId := by
        intro w hw hWEq
        exact hHeadNe w.workerId (List.mem_map.mpr ⟨w, hw, rfl⟩) (hEq.trans hWEq.symm)
      have hNil := filter_finalize_winner_eq_nil tl chosenId hTlNo
      have hFin : (finalizeArenaWorker chosenId hd).status = .winner := by
        simp [finalizeArenaWorker, hEq]
      simp [List.map_cons, List.filter_cons, hFin, hNil]
    · have hAnyTl : tl.any (fun w => decide (w.workerId = chosenId)) = true := by
        simp only [List.any_cons, Bool.or_eq_true, decide_eq_true_eq] at hAny ⊢
        rcases hAny with hHd | hTl
        · contradiction
        · exact hTl
      have hIh := ih hTailPair hAnyTl
      have hNotWin : ¬ ((finalizeArenaWorker chosenId hd).status = .winner) := by
        simp [finalizeArenaWorker, hEq]
      simp [List.map_cons, List.filter_cons, hNotWin, hIh]

/--
Adopts a participating worker as the unique Arena winner (`docs/01-product-spec.md` §2.3).
Succeeds only while the Arena is `running` or `comparing` and `chosenId` is a participant;
once `adopted` or `cancelled`, any call returns `none`.
-/
def adoptWinner (arena : Arena) (chosenId : Nat) : Option Arena :=
  match arena.status with
  | .adopted => none
  | .cancelled => none
  | .running | .comparing =>
    if isParticipant arena chosenId then
      some { arena with
        status := .adopted
        winnerId := some chosenId
        workers := arena.workers.map (finalizeArenaWorker chosenId) }
    else
      none

/--
Invariant 4 (`arena_fairness_shared_snapshot`):
All workers spawned for a valid Arena share identical `(baseCommit, contextVersion)`.
-/
theorem arena_fairness_shared_snapshot
    (arena : Arena) (w₁ w₂ : ArenaWorker)
    (hValid : ValidArena arena)
    (h₁ : w₁ ∈ arena.workers)
    (h₂ : w₂ ∈ arena.workers) :
    w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion := by
  have hW1 := hValid.2 w₁ h₁
  have hW2 := hValid.2 w₂ h₂
  exact ⟨hW1.1.trans hW2.1.symm, hW1.2.1.trans hW2.2.1.symm⟩

/--
Invariant 5 (`adopt_produces_unique_winner`):
Adopting a participating worker in a `ValidArena` produces `status = adopted` with
`winnerId = some chosenId`, exactly one `.winner` worker record, every non-winner worker
`archived`, and the chosen winner worker `winner`.
-/
theorem adopt_produces_unique_winner
    (arena next : Arena) (chosenId : Nat)
    (hValid : ValidArena arena)
    (hAdopt : adoptWinner arena chosenId = some next) :
    next.status = .adopted ∧
    next.winnerId = some chosenId ∧
    (next.workers.filter (fun w => decide (w.status = .winner))).length = 1 ∧
    (∀ w ∈ next.workers, w.workerId ≠ chosenId → w.status = .archived) ∧
    (∀ w ∈ next.workers, w.workerId = chosenId → w.status = .winner) := by
  unfold adoptWinner at hAdopt
  cases hSt : arena.status with
  | adopted =>
    rw [hSt] at hAdopt
    cases hAdopt
  | cancelled =>
    rw [hSt] at hAdopt
    cases hAdopt
  | running =>
    rw [hSt] at hAdopt
    cases hPart : isParticipant arena chosenId with
    | false =>
      rw [hPart] at hAdopt
      simp at hAdopt
    | true =>
      rw [hPart] at hAdopt
      simp at hAdopt
      subst hAdopt
      refine ⟨rfl, rfl, ?_, ?_, ?_⟩
      · exact length_filter_finalize_winner_eq_one arena.workers chosenId hValid.1 hPart
      · intro w hMem hNe
        rcases List.mem_map.mp hMem with ⟨orig, _, rfl⟩
        unfold finalizeArenaWorker at hNe ⊢
        by_cases hEq : orig.workerId = chosenId
        · simp [hEq] at hNe
        · simp [hEq]
      · intro w hMem hEqW
        rcases List.mem_map.mp hMem with ⟨orig, _, rfl⟩
        unfold finalizeArenaWorker at hEqW ⊢
        by_cases hEq : orig.workerId = chosenId
        · simp [hEq]
        · simp [hEq] at hEqW
  | comparing =>
    rw [hSt] at hAdopt
    cases hPart : isParticipant arena chosenId with
    | false =>
      rw [hPart] at hAdopt
      simp at hAdopt
    | true =>
      rw [hPart] at hAdopt
      simp at hAdopt
      subst hAdopt
      refine ⟨rfl, rfl, ?_, ?_, ?_⟩
      · exact length_filter_finalize_winner_eq_one arena.workers chosenId hValid.1 hPart
      · intro w hMem hNe
        rcases List.mem_map.mp hMem with ⟨orig, _, rfl⟩
        unfold finalizeArenaWorker at hNe ⊢
        by_cases hEq : orig.workerId = chosenId
        · simp [hEq] at hNe
        · simp [hEq]
      · intro w hMem hEqW
        rcases List.mem_map.mp hMem with ⟨orig, _, rfl⟩
        unfold finalizeArenaWorker at hEqW ⊢
        by_cases hEq : orig.workerId = chosenId
        · simp [hEq]
        · simp [hEq] at hEqW

/--
Invariant 6 (`adopted_arena_irreversible`):
Once `arena.status = adopted`, `adoptWinner` can NEVER replace the winner or succeed a second time.
-/
theorem adopted_arena_irreversible
    (arena : Arena) (newWinnerId : Nat)
    (hAdopted : arena.status = .adopted) :
    adoptWinner arena newWinnerId = none := by
  simp [adoptWinner, hAdopted]

/--
Constructive fairness witness (`spawnArena_valid`):
Any Arena constructed by `spawnArena` from unique participant IDs satisfies `ValidArena`,
guaranteeing distinct worker IDs and identical `(baseCommit, contextVersion, taskPrompt)` snapshots.
-/
theorem spawnArena_valid
    (arenaGroupId : Nat) (baseCommit : String) (contextVersion : Nat)
    (taskPrompt : String) (participants : List (Nat × Engine))
    (hUnique : (participants.map Prod.fst).Pairwise (· ≠ ·)) :
    ValidArena (spawnArena arenaGroupId baseCommit contextVersion taskPrompt participants) := by
  refine ⟨?_, ?_⟩
  · simp only [spawnArena, List.map_map]
    exact hUnique
  · intro w hMem
    simp only [spawnArena] at hMem ⊢
    rcases List.mem_map.mp hMem with ⟨p, _, rfl⟩
    exact ⟨rfl, rfl, rfl⟩

/--
Liveness witness (`adoptWinner_succeeds_for_participant`):
When an Arena is `running` or `comparing` and `chosenId` belongs to a participating worker,
`adoptWinner` succeeds and returns `some next`.
-/
theorem adoptWinner_succeeds_for_participant
    (arena : Arena) (w : ArenaWorker) (chosenId : Nat)
    (hActive : arena.status = .running ∨ arena.status = .comparing)
    (hMem : w ∈ arena.workers)
    (hId : w.workerId = chosenId) :
    ∃ next : Arena, adoptWinner arena chosenId = some next := by
  have hPart : isParticipant arena chosenId = true := by
    unfold isParticipant
    exact List.any_eq_true.mpr ⟨w, hMem, decide_eq_true hId⟩
  rcases hActive with hRun | hComp
  · exact ⟨{ arena with
      status := .adopted
      winnerId := some chosenId
      workers := arena.workers.map (finalizeArenaWorker chosenId) }, by
      simp [adoptWinner, hRun, hPart]⟩
  · exact ⟨{ arena with
      status := .adopted
      winnerId := some chosenId
      workers := arena.workers.map (finalizeArenaWorker chosenId) }, by
      simp [adoptWinner, hComp, hPart]⟩

/--
Snapshot preservation (`adoptWinner_preserves_validArena`):
Adopting a winner only updates worker statuses and never mutates any worker's
worker ID or pinned `(baseCommit, contextVersion, taskPrompt)` snapshot.
-/
theorem adoptWinner_preserves_validArena
    (arena next : Arena) (chosenId : Nat)
    (hValid : ValidArena arena)
    (hAdopt : adoptWinner arena chosenId = some next) :
    ValidArena next := by
  have hPairNext :
      ∀ origs : List ArenaWorker,
        (origs.map ArenaWorker.workerId).Pairwise (· ≠ ·) →
        ((origs.map (finalizeArenaWorker chosenId)).map ArenaWorker.workerId).Pairwise (· ≠ ·) := by
    intro origs hP
    have hEq : (origs.map (finalizeArenaWorker chosenId)).map ArenaWorker.workerId =
        origs.map ArenaWorker.workerId := by
      rw [List.map_map]
      apply List.map_congr_left
      intro x _
      by_cases h : x.workerId = chosenId <;> simp [finalizeArenaWorker, h]
    rw [hEq]
    exact hP
  unfold adoptWinner at hAdopt
  cases hSt : arena.status with
  | adopted =>
    rw [hSt] at hAdopt
    cases hAdopt
  | cancelled =>
    rw [hSt] at hAdopt
    cases hAdopt
  | running =>
    rw [hSt] at hAdopt
    cases hPart : isParticipant arena chosenId with
    | false =>
      rw [hPart] at hAdopt
      simp at hAdopt
    | true =>
      rw [hPart] at hAdopt
      simp at hAdopt
      subst hAdopt
      refine ⟨hPairNext arena.workers hValid.1, ?_⟩
      intro w hMem
      rcases List.mem_map.mp hMem with ⟨orig, hOrigMem, rfl⟩
      have hOrig := hValid.2 orig hOrigMem
      unfold finalizeArenaWorker
      by_cases hEq : orig.workerId = chosenId
      · simp [hEq, hOrig]
      · simp [hEq, hOrig]
  | comparing =>
    rw [hSt] at hAdopt
    cases hPart : isParticipant arena chosenId with
    | false =>
      rw [hPart] at hAdopt
      simp at hAdopt
    | true =>
      rw [hPart] at hAdopt
      simp at hAdopt
      subst hAdopt
      refine ⟨hPairNext arena.workers hValid.1, ?_⟩
      intro w hMem
      rcases List.mem_map.mp hMem with ⟨orig, hOrigMem, rfl⟩
      have hOrig := hValid.2 orig hOrigMem
      unfold finalizeArenaWorker
      by_cases hEq : orig.workerId = chosenId
      · simp [hEq, hOrig]
      · simp [hEq, hOrig]

/--
Two-step irreversibility (`adoptWinner_twice_fails`):
After any successful `adoptWinner` transition, a subsequent `adoptWinner` call with
any candidate ID always fails (`none`).
-/
theorem adoptWinner_twice_fails
    (arena first : Arena) (firstWinner secondWinner : Nat)
    (hFirst : adoptWinner arena firstWinner = some first) :
    adoptWinner first secondWinner = none := by
  have hAdopted : first.status = .adopted := by
    unfold adoptWinner at hFirst
    cases hSt : arena.status with
    | adopted => rw [hSt] at hFirst; cases hFirst
    | cancelled => rw [hSt] at hFirst; cases hFirst
    | running =>
      rw [hSt] at hFirst
      cases hPart : isParticipant arena firstWinner with
      | false => rw [hPart] at hFirst; simp at hFirst
      | true => rw [hPart] at hFirst; simp at hFirst; subst hFirst; rfl
    | comparing =>
      rw [hSt] at hFirst
      cases hPart : isParticipant arena firstWinner with
      | false => rw [hPart] at hFirst; simp at hFirst
      | true => rw [hPart] at hFirst; simp at hFirst; subst hFirst; rfl
  exact adopted_arena_irreversible first secondWinner hAdopted

/-! ## 3. Master Bundled Safety Contract -/

/--
Master theorem bundling all six Circuit Breaker, Quota Failover, and Arena Fairness/Adoption
invariants for visual proof auditing.
-/
theorem circuitBreakerAndArena_invariants
    (circuits : CircuitTable)
    (engine failed target : Engine)
    (priorityOrder : List Engine)
    (arena next : Arena)
    (w₁ w₂ : ArenaWorker)
    (chosenId secondWinner : Nat) :
    (circuits engine = .open → canDispatch circuits engine = false) ∧
    (selectFailoverTarget circuits failed priorityOrder = some target →
      target ≠ failed ∧ circuits target = .closed) ∧
    ((∀ e : Engine, circuits e ≠ .closed) →
      selectFailoverTarget circuits failed priorityOrder = none) ∧
    (ValidArena arena → w₁ ∈ arena.workers → w₂ ∈ arena.workers →
      w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion) ∧
    (ValidArena arena → adoptWinner arena chosenId = some next →
      next.status = .adopted ∧
      next.winnerId = some chosenId ∧
      (next.workers.filter (fun w => decide (w.status = .winner))).length = 1 ∧
      (∀ w ∈ next.workers, w.workerId ≠ chosenId → w.status = .archived) ∧
      (∀ w ∈ next.workers, w.workerId = chosenId → w.status = .winner)) ∧
    (arena.status = .adopted → adoptWinner arena secondWinner = none) := by
  refine ⟨?openBlocks, ?failoverSafe, ?allOpenNone, ?arenaFair, ?adoptUnique, ?adoptIrrev⟩
  · intro hOpen
    exact open_circuit_blocks_dispatch circuits engine hOpen
  · intro hSel
    exact failover_never_selects_failed_or_open circuits failed target priorityOrder hSel
  · intro hAllNonClosed
    exact all_open_returns_none circuits failed priorityOrder hAllNonClosed
  · intro hValid h₁ h₂
    exact arena_fairness_shared_snapshot arena w₁ w₂ hValid h₁ h₂
  · intro hValid hAdopt
    exact adopt_produces_unique_winner arena next chosenId hValid hAdopt
  · intro hAdopted
    exact adopted_arena_irreversible arena secondWinner hAdopted

end CircuitArena
