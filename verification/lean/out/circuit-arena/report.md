# CircuitArena.circuitBreakerAndArena_invariants

Clean. Closed proof resting on standard axioms at most (Quot.sound, propext).

File: `CircuitBreakerAndArena.lean` · Module: `CircuitBreakerAndArena` · Lean: `v4.34.1`
Lemmas: 11 drawn of 11 · Proof blocks: 7 drawn of 7.

## Axioms
- `Quot.sound` (standard)
- `propext` (standard)

## Goals
- **root** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ (circuits engine = CircuitState.open → canDispatch circuits engine = false) ∧ (selectFailoverTarget circuits failed priorityOrder = some target → target ≠ failed ∧ circuits target = CircuitState.closed) ∧ ((∀ (e : Engine), circuits e ≠ CircuitState.closed) → selectFailoverTarget circuits failed priorityOrder = none) ∧ (ValidArena arena → w₁ ∈ arena.workers → w₂ ∈ arena.workers → w₁.repoId = w₂.repoId ∧ w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion) ∧ (ValidArena arena → adoptWinner arena chosenId = some next → next.status = ArenaStatus.adopted ∧ next.winnerId = some chosenId ∧ (List.filter (fun w => decide (w.status = ArenaWorkerStatus.winner)) next.workers).length = 1 ∧ (∀ (w : ArenaWorker), w ∈ next.workers → w.workerId ≠ chosenId → w.status = ArenaWorkerStatus.archived) ∧ ∀ (w : ArenaWorker), w ∈ next.workers → w.workerId = chosenId → w.status = ArenaWorkerStatus.winner) ∧ (arena.status = ArenaStatus.adopted → adoptWinner arena secondWinner = none)`
  Tactics: `refine ⟨?openBlocks, ?failoverSafe, ?allOpenNone, ?arenaFair, ?adoptUnique, ?adoptIrrev⟩`
- **root.0 (openBlocks)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ circuits engine = CircuitState.open → canDispatch circuits engine = false`
  Tactics: `intro hOpen`; `exact open_circuit_blocks_dispatch circuits engine hOpen`
- **root.1 (failoverSafe)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ selectFailoverTarget circuits failed priorityOrder = some target → target ≠ failed ∧ circuits target = CircuitState.closed`
  Tactics: `intro hSel`; `exact failover_never_selects_failed_or_open circuits failed target priorityOrder hSel`
- **root.2 (allOpenNone)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ (∀ (e : Engine), circuits e ≠ CircuitState.closed) → selectFailoverTarget circuits failed priorityOrder = none`
  Tactics: `intro hAllNonClosed`; `exact all_open_returns_none circuits failed priorityOrder hAllNonClosed`
- **root.3 (arenaFair)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ ValidArena arena → w₁ ∈ arena.workers → w₂ ∈ arena.workers → w₁.repoId = w₂.repoId ∧ w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion`
  Tactics: `intro hValid h₁ h₂`; `exact arena_fairness_shared_snapshot arena w₁ w₂ hValid h₁ h₂`
- **root.4 (adoptUnique)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ ValidArena arena → adoptWinner arena chosenId = some next → next.status = ArenaStatus.adopted ∧ next.winnerId = some chosenId ∧ (List.filter (fun w => decide (w.status = ArenaWorkerStatus.winner)) next.workers).length = 1 ∧ (∀ (w : ArenaWorker), w ∈ next.workers → w.workerId ≠ chosenId → w.status = ArenaWorkerStatus.archived) ∧ ∀ (w : ArenaWorker), w ∈ next.workers → w.workerId = chosenId → w.status = ArenaWorkerStatus.winner`
  Tactics: `intro hValid hAdopt`; `exact adopt_produces_unique_winner arena next chosenId hValid hAdopt`
- **root.5 (adoptIrrev)** (clean, assigned, proof)
  `circuits : CircuitTable`
  `engine : Engine`
  `failed : Engine`
  `target : Engine`
  `priorityOrder : List Engine`
  `arena : Arena`
  `next : Arena`
  `w₁ : ArenaWorker`
  `w₂ : ArenaWorker`
  `chosenId : Nat`
  `secondWinner : Nat`
  `⊢ arena.status = ArenaStatus.adopted → adoptWinner arena secondWinner = none`
  Tactics: `intro hAdopted`; `exact adopted_arena_irreversible arena secondWinner hAdopted`

## Lemmas
- `CircuitArena.circuitBreakerAndArena_invariants` (theorem, CircuitBreakerAndArena:513) — Master theorem bundling all six Circuit Breaker, Quota Failover, and Arena Fairness/Adoption invariants for visual proof auditing.
  `∀ (circuits : CircuitArena.CircuitTable) (engine failed target : CircuitArena.Engine) (priorityOrder : List CircuitArena.Engine) (arena next : CircuitArena.Arena) (w₁ w₂ : CircuitArena.ArenaWorker) (chosenId secondWinner : Nat), (circuits engine = CircuitArena.CircuitState.open → CircuitArena.canDispatch circuits engine = false) ∧ (CircuitArena.selectFailoverTarget circuits failed priorityOrder = some target → target ≠ failed ∧ circuits target = CircuitArena.CircuitState.closed) ∧ ((∀ (e : CircuitArena.Engine), circuits e ≠ CircuitArena.CircuitState.closed) → CircuitArena.selectFailoverTarget circuits failed priorityOrder = none) ∧ (CircuitArena.ValidArena arena → w₁ ∈ arena.workers → w₂ ∈ arena.workers → w₁.repoId = w₂.repoId ∧ w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion) ∧ (CircuitArena.ValidArena arena → CircuitArena.adoptWinner arena chosenId = some next → next.status = CircuitArena.ArenaStatus.adopted ∧ next.winnerId = some chosenId ∧ (List.filter (fun w => decide (w.status = CircuitArena.ArenaWorkerStatus.winner)) next.workers).length = 1 ∧ (∀ (w : CircuitArena.ArenaWorker), w ∈ next.workers → w.workerId ≠ chosenId → w.status = CircuitArena.ArenaWorkerStatus.archived) ∧ ∀ (w : CircuitArena.ArenaWorker), w ∈ next.workers → w.workerId = chosenId → w.status = CircuitArena.ArenaWorkerStatus.winner) ∧ (arena.status = CircuitArena.ArenaStatus.adopted → CircuitArena.adoptWinner arena secondWinner = none)`
  Library: congrArg
- `CircuitArena.adopt_produces_unique_winner` (theorem, CircuitBreakerAndArena:383) — Invariant 5 (`adopt_produces_unique_winner`): Adopting a participating worker in a `ValidArena` produces `status = adopted` with `winnerId = some chosenId`, exactly one `.winner` worker record, every non-winner worker `archived`, and the chosen winner worker `winner`.
  `∀ (arena next : CircuitArena.Arena) (chosenId : Nat), CircuitArena.ValidArena arena → CircuitArena.adoptWinner arena chosenId = some next → next.status = CircuitArena.ArenaStatus.adopted ∧ next.winnerId = some chosenId ∧ (List.filter (fun w => decide (w.status = CircuitArena.ArenaWorkerStatus.winner)) next.workers).length = 1 ∧ (∀ (w : CircuitArena.ArenaWorker), w ∈ next.workers → w.workerId ≠ chosenId → w.status = CircuitArena.ArenaWorkerStatus.archived) ∧ ∀ (w : CircuitArena.ArenaWorker), w ∈ next.workers → w.workerId = chosenId → w.status = CircuitArena.ArenaWorkerStatus.winner`
  Library: And.left, Eq.symm, Eq.trans, Iff.mp, List.mem_map, congrArg, congrFun', eq_false, eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, not_true_eq_false, of_eq_true
- `CircuitArena.adopted_arena_irreversible` (theorem, CircuitBreakerAndArena:412) — Invariant 6 (`adopted_arena_irreversible`): Once `arena.status = adopted`, `adoptWinner` can NEVER replace the winner or succeed a second time.
  `∀ (arena : CircuitArena.Arena) (newWinnerId : Nat), arena.status = CircuitArena.ArenaStatus.adopted → CircuitArena.adoptWinner arena newWinnerId = none`
  Library: Eq.trans, congrArg, congrFun', eq_self, of_eq_true
- `CircuitArena.all_open_returns_none` (theorem, CircuitBreakerAndArena:137) — Invariant 3 (`all_open_returns_none`): When all engines have non-`closed` circuits (e.g.
  `∀ (circuits : CircuitArena.CircuitTable) (failed : CircuitArena.Engine) (priorityOrder : List CircuitArena.Engine), (∀ (e : CircuitArena.Engine), circuits e ≠ CircuitArena.CircuitState.closed) → CircuitArena.selectFailoverTarget circuits failed priorityOrder = none`
  Library: Bool.and_false, Eq.trans, congr, congrArg, congrFun', decide_eq_false, decide_not, eq_self, of_eq_true
- `CircuitArena.arena_fairness_shared_snapshot` (theorem, CircuitBreakerAndArena:327) — Invariant 4 (`arena_fairness_shared_snapshot`): All workers spawned for a valid Arena share identical `(repoId, baseCommit, contextVersion)`.
  `∀ (arena : CircuitArena.Arena) (w₁ w₂ : CircuitArena.ArenaWorker), CircuitArena.ValidArena arena → w₁ ∈ arena.workers → w₂ ∈ arena.workers → w₁.repoId = w₂.repoId ∧ w₁.baseCommit = w₂.baseCommit ∧ w₁.contextVersion = w₂.contextVersion`
  Library: And.left, And.right, Eq.symm, Eq.trans
- `CircuitArena.failover_never_selects_failed_or_open` (theorem, CircuitBreakerAndArena:121) — Invariant 2 (`failover_never_selects_failed_or_open`): `selectFailoverTarget` NEVER returns the failed engine itself and NEVER returns an engine whose circuit is not `closed` (excluding both `open` and `half_open` engines).
  `∀ (circuits : CircuitArena.CircuitTable) (failed target : CircuitArena.Engine) (priorityOrder : List CircuitArena.Engine), CircuitArena.selectFailoverTarget circuits failed priorityOrder = some target → target ≠ failed ∧ circuits target = CircuitArena.CircuitState.closed`
  Library: And.left, And.right, Bool.and_eq_true_iff, Iff.mp, congrArg, of_decide_eq_true
- `CircuitArena.open_circuit_blocks_dispatch` (theorem, CircuitBreakerAndArena:111) — Invariant 1 (`open_circuit_blocks_dispatch`): An engine whose circuit breaker is `open` can NEVER be dispatched.
  `∀ (circuits : CircuitArena.CircuitTable) (engine : CircuitArena.Engine), circuits engine = CircuitArena.CircuitState.open → CircuitArena.canDispatch circuits engine = false`
  Library: Eq.trans, congrArg, congrFun', eq_self, of_eq_true
- `CircuitArena.selectFailoverTarget_satisfies_candidate` (theorem, CircuitBreakerAndArena:88) — Helper lemma: if `selectFailoverTarget` returns `some target`, the candidate predicate holds.
  `∀ (circuits : CircuitArena.CircuitTable) (failed target : CircuitArena.Engine) (priorityOrder : List CircuitArena.Engine), CircuitArena.selectFailoverTarget circuits failed priorityOrder = some target → CircuitArena.isFailoverCandidate circuits failed target = true`
  Library: Eq.symm, congrArg, eq_false', eq_of_heq, noConfusion_of_Nat
- `CircuitArena.adoptWinner_eq_some` (theorem, CircuitBreakerAndArena:337)
  `∀ (arena next : CircuitArena.Arena) (chosenId : Nat), CircuitArena.adoptWinner arena chosenId = some next → (arena.status = CircuitArena.ArenaStatus.running ∨ arena.status = CircuitArena.ArenaStatus.comparing) ∧ CircuitArena.isParticipant arena chosenId = true ∧ next = { arenaGroupId := arena.arenaGroupId, repoId := arena.repoId, baseCommit := arena.baseCommit, contextVersion := arena.contextVersion, taskPrompt := arena.taskPrompt, status := CircuitArena.ArenaStatus.adopted, workers := List.map (CircuitArena.finalizeArenaWorker chosenId) arena.workers, winnerId := some chosenId }`
  Library: Bool.false_eq_true, Eq.symm, Eq.trans, Option.some.injEq, congrArg, congrFun', eq_false', eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, noConfusion_of_Nat
- `CircuitArena.filter_finalize_winner_eq_nil` (theorem, CircuitBreakerAndArena:262)
  `∀ (xs : List CircuitArena.ArenaWorker) (chosenId : Nat), (∀ (w : CircuitArena.ArenaWorker), w ∈ xs → w.workerId ≠ chosenId) → List.filter (fun w => decide (w.status = CircuitArena.ArenaWorkerStatus.winner)) (List.map (CircuitArena.finalizeArenaWorker chosenId) xs) = []`
  Library: Bool.false_eq_true, Decidable.decide.congr_simp, Eq.trans, List.filter_cons, List.map_cons, List.map_nil, List.mem_cons._simp_1, congrArg, congrFun', decide_false, eq_false, eq_false', eq_self, eq_true, ite_eq_right_of_eq_false, noConfusion_of_Nat, not_false_eq_true, of_eq_true, or_true, true_or
- `CircuitArena.length_filter_finalize_winner_eq_one` (theorem, CircuitBreakerAndArena:277)
  `∀ (xs : List CircuitArena.ArenaWorker) (chosenId : Nat), List.Pairwise (fun x1 x2 => x1 ≠ x2) (List.map CircuitArena.ArenaWorker.workerId xs) → (xs.any fun w => decide (w.workerId = chosenId)) = true → (List.filter (fun w => decide (w.status = CircuitArena.ArenaWorkerStatus.winner)) (List.map (CircuitArena.finalizeArenaWorker chosenId) xs)).length = 1`
  Library: Bool.false_eq_true, Bool.or_eq_true, Decidable.decide.congr_simp, Eq.symm, Eq.trans, Iff.mpr, List.filter_cons_of_neg, List.filter_cons_of_pos, List.map_cons, List.mem_map, List.pairwise_cons, Nat.zero_add, congrArg, congrFun', decide_eq_true_eq, decide_false, decide_true, eq_false, eq_false', eq_self, ite_eq_left_of_eq_true, ite_eq_right_of_eq_false, noConfusion_of_Nat, not_false_eq_true, of_eq_true
