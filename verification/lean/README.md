English | [日本語](./README.ja.md)

# Layer 3: Lean 4 & Statechart Theorem Proving

Lean 4 (`v4.34.1`, standalone, standard library only) proves core `anyprojects` invariants for arbitrary inputs, string lengths and histories beyond the reach of finite test suites. `tools/statechart/statechart` and `verify-lean.mjs` check proof closure, axiom dependencies, declaration coverage and exact agreement with committed artifacts.

- Run without `lakefile.toml` or `lakefile.lean`. The standalone build creates no `.lake/` directory.
- Only `propext`, `Quot.sound` and `Classical.choice` are allowed. Reject `sorry` (`sorryAx`), `native_decide` (`Lean.ofReduceBool` / `Lean.ofReduceNat` / `Lean.trustCompiler`) and every custom `axiom`.

---

## Commands

```bash
# Zero-Drift Verification (Default CI Gate)
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/lean" pnpm verify:lean

# Regenerate proof diagram and report (out/*/lemmas.mmd, proof.mmd, report.md)
STATECHART_MISE_DATA_DIR="$HOME/.cache/anyprojects-statechart-mise/lean" pnpm verify:lean:write
```

> Use separate `STATECHART_MISE_DATA_DIR` directories for Lean and TLA+ (`.../tla`) so concurrent first runs cannot race on `mise install`.

---

## Modules and Theorems

### 1. `StreamSyncInvariants.lean` (`out/stream-sync/`)

Target: `apps/web/src/store.ts` (`computeStreamAppend`, `onStream`, `applyOp("message.completed")`) and `docs/04-frontend-sync-and-roadmap.md` (§1.1, §2.1).

| Theorem name                                | Category                         | Proof content                                                                                                                        |
| :--- | :--- | :--- |
| `StreamSync.streamSync_invariants` | Primary (`out/stream-sync/`) | Combines the four stream invariants below. |
| `StreamSync.applyStream_preserves_prefix` | Primary subtree | Given `ValidServerChunk`, after any frame `clientBuffer` remains a prefix of `serverBuffer`. |
| `StreamSync.applyStream_idempotent` | Primary subtree | Replaying a chunk entirely within the received range (`off + chunk.length ≤ msg.text.length`) leaves `msg.text` unchanged. |
| `StreamSync.applyStream_noop_when_complete` | Primary subtree | Once `status = complete`, no `stream` frame can change `msg.text`. |
| `StreamSync.completed_exact_match` | Primary subtree | `IsPrefix client server ∧ client.length = server.length → client = server` justifies completing with `message.completed { id, len }` without replacing text. |
| `StreamSync.applyStream_twice_eq` | Auxiliary audit | Applying any `(off, chunk)` twice in succession produces exactly the same result as applying it once. |
| `StreamSync.applyStream_resubscribe_on_gap` | Auxiliary audit               | During `streaming`, a forward gap (`off > have`) returns `.resubscribe` and preserves the body. |

### 2. `TurnContractAndSafety.lean` (`out/turn-contract/`)

Target: `apps/server/src/orchestrator/state-machine.ts`, `apps/server/src/orchestrator/recovery.ts`, `packages/contracts/src/{domain,events}.ts`, `docs/01-product-spec.md` (§2.1, §3.4), `docs/03-acp-mcp-protocol-spec.md` (§2.2, §3.1).

| Theorem name                                             | Category                           | Proof content                                                                                               |
| :----------------------------------------------------- | :----------------------------- | :--------------------------------------------------------------------------------------------------------- |
| `TurnContract.turnContractAndSafety_invariants` | Primary (`out/turn-contract/`) | Combines the six turn and safety invariants below. |
| `TurnContract.terminal_turn_irreversible` | Primary subtree | No legal single step leaves `completed`, `failed` or `interrupted`. |
| `TurnContract.startTurn_always_atMostOnce` | Primary subtree | The Outbox always classifies `START_TURN` as `at-most-once` and never as `idempotent`. |
| `TurnContract.safeMode_monotone` | Primary subtree | At a fixed evaluation time and window, adding crash records after reaching the threshold cannot clear Safe Mode. |
| `TurnContract.untrusted_spawn_requires_approval` | Primary subtree | No role can obtain `autoAllow` for `spawn_worker` from an `untrusted` trigger. |
| `TurnContract.coordinator_readonly_denies_mutations` | Primary subtree | At every trust level the Coordinator receives `deny` for `write`, `edit` and `bash`. |
| `TurnContract.chat_cannot_spawn` | Primary subtree | Chat cannot invoke `spawn_worker` at any trust level. |
| `TurnContract.terminal_turn_no_multistep` | Auxiliary audit | Every state reachable by `TurnReach` from a terminal state is that same terminal state. |
| `TurnContract.startTurn_never_resumed_on_recovery` | Auxiliary audit | Startup recovery never resumes `START_TURN`, even with Safe Mode off. |
| `TurnContract.safeMode_monotone_record` | Auxiliary audit | With threshold `3` and window `300000ms`, adding a crash (`existing ++ [now]`) preserves Safe Mode. |
| `TurnContract.coordinator_untrusted_spawn_waits_human` | Auxiliary audit | For an `untrusted` Coordinator turn, `spawn_worker` returns exactly `requireHumanApproval`. |

### 3. `CircuitBreakerAndArena.lean` (`out/circuit-arena/`)

Target: `docs/01-product-spec.md` (§2.3, §2.5), `packages/contracts/src/{engines,domain}.ts`, `apps/server/src/mcp/uds-mcp-server.ts` (`handleForkArena`)

| Theorem name                                               | Category                           | Proof content                                                                                                                    |
| :------------------------------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------ |
| `CircuitArena.circuitBreakerAndArena_invariants` | Primary (`out/circuit-arena/`) | Combines six invariants covering circuits, quota failover, fair comparisons and winner selection. |
| `CircuitArena.open_circuit_blocks_dispatch` | Primary subtree | An `open` circuit always makes `canDispatch` false. The engine receives no dispatch. |
| `CircuitArena.failover_never_selects_failed_or_open` | Primary subtree | `selectFailoverTarget` never chooses the failed engine itself or any engine outside `closed` (including `open` and `half_open`). |
| `CircuitArena.selectFailoverTarget_satisfies_candidate` | Primary subtree | The array scan can return `some target` only if `isFailoverCandidate` holds. |
| `CircuitArena.all_open_returns_none` | Primary subtree | If no circuit is `closed`, `selectFailoverTarget` returns `none`. Human escalation prevents cascading quota exhaustion. |
| `CircuitArena.arena_fairness_shared_snapshot` | Primary subtree | Any two Workers in a `ValidArena` share the same `(repoId, baseCommit, contextVersion)` snapshot. |
| `CircuitArena.adopt_produces_unique_winner` | Primary subtree | Adopting a participant sets `status = adopted` and `winnerId = some chosenId`. Only that Worker becomes `winner`. All others become `archived`. |
| `CircuitArena.adopted_arena_irreversible` | Primary subtree | Once `status = adopted`, `adoptWinner` returns `none` for every candidate ID, preventing replacement and repeat adoption. |
| `CircuitArena.tripCircuit_blocks_and_excludes_failed` | Auxiliary audit | After `QuotaExceededError` triggers `tripCircuit`, dispatch to the failed engine is blocked. Any selected fallback was already `closed` before the trip. |
| `CircuitArena.spawnArena_valid` | Auxiliary audit | For any participant list, `spawnArena` constructs a `ValidArena` with one shared snapshot. |
| `CircuitArena.adoptWinner_succeeds_for_participant` | Auxiliary audit | For a participant in a `running` or `comparing` Arena, `adoptWinner` always succeeds with `some next`. |
| `CircuitArena.adoptWinner_preserves_validArena` | Auxiliary audit | `adoptWinner` changes Worker status without changing the fixed snapshot, preserving `ValidArena`. |
| `CircuitArena.adoptWinner_twice_fails` | Auxiliary audit | After one successful `adoptWinner` call, a second call returns `none` for every candidate ID. |

### 4. `EvidenceAndDecisionSafety.lean` (`out/evidence-decision/`)

Target: `docs/05-evidence-and-decision-plane-spec.md` (§1.2, §2.2–§2.4, §3, §4.1, §5, §7 `AC-705`)

| Theorem name                                                       | Category                             | Proof content                                                                                                                                    |
| :----------------------------------------------------------- | :------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------ |
| `EvidenceDecision.evidenceAndDecisionSafety_invariants` | Primary (`out/evidence-decision/`) | Combines the core invariants and independent audits in approved plans (`INV-PLN-003`). |
| `EvidenceDecision.adopt_requires_full_scope_and_live_tree_match` | Primary subtree | `canAdopt run ctx = true` implies `status = passed`, `requestedScope = fullAdoptable`, `adoptable = true`, matching `liveWorktreeTreeHash`, `baseSha`, `specHash` and `mergedTreeHash`, and `isStale = false`. |
| `EvidenceDecision.repair_fuel_strictly_decreasing_and_race_free` | Primary subtree | `stepRepair` can advance only if the checkpoint matches `latestCheckpointRef` and `hasActiveTurn = false`. Every successful step strictly decreases `repairFuel`. **Any one** of the following returns `none` immediately. The checkpoint is stale, a turn is active, `verificationSurfaceTouched`, `upstreamLockedTestsTouched`, `untrusted`, `lastTurnInterrupted`, `circuitOpenOrUnavailable` or `failedAfterBaseAdvance` holds, the failure is anything other than `commandExit`, the `logDigest` repeats, or the limit has been reached. |
| `EvidenceDecision.supervisor_cannot_escalate_via_decision` | Primary subtree | `authorizeDecisionResolution .supervisor ctx` returns `false` for any of `humanApprovedUnsandboxed`, `hasCustomNote` (free text), `recordsToSharedContext`, `hasExtraCommands`, `adopt`, `repairExhausted`, `failover` or `contextProposal`. |
| `EvidenceDecision.static_plan_acyclic_single_parent_and_bounded` | Primary subtree | Passing `validateExecutionPlan` implies `1 ≤ nodes.length ≤ 8`, at most one parent (`dependsOn.length ≤ 1`), one repository, depth `≤ 3` and no cycle (`¬ DependsPlus nodes x x`). |
| `EvidenceDecision.review_fuel_decreases` | Primary dependency | Every repair strictly reduces the remaining rounds and records the rejected head. |
| `EvidenceDecision.review_stops_on_guard` | Primary dependency | An untrusted or degraded review, changed verification surface or locked tests, interruption, active turn, repeated head or zero budget returns `none`. |
| `EvidenceDecision.review_trace_bounded` | Primary dependency | Without a human reset, the initial budget bounds the number of automatic repairs. Their heads are distinct and disjoint from the initial rejection history. |
| `EvidenceDecision.review_increase_requires_human` | Primary dependency | Every interval in which the budget increases contains a human reset with `full` scope. Local owners are represented by `full`. A `supervisor` cannot refill the budget. |
| `EvidenceDecision.carry_requires_independent_approval` | Primary dependency | Carrying approval across a base advance requires matching head and spec, an adoptable result, trusted independent approval and unchanged verification surface and locked tests. |
| `EvidenceDecision.contractPartial_never_adoptable` | Auxiliary audit | `computeAdoptable` always returns `false` for `contractPartial`. |

### 5. `VerifiedFanInAndRouting.lean` (`out/fanin-routing/`)

Target: `docs/05-evidence-and-decision-plane-spec.md` (§5, §7, `AC-801`–`AC-804`), `packages/contracts/src/{evidence,routing}.ts`

| Theorem name | Category | Proof content |
| :--- | :--- | :--- |
| `VerifiedFanIn.verifiedFanInAndRouting_invariants` | Primary (`out/fanin-routing/`) | Combines the four Phase 8 invariants below. |
| `VerifiedFanIn.v2_plan_acyclic_bounded_and_fanin_gated` | Primary subtree + Auxiliary audit | `validatePlanV2` requires `1 ≤ nodes.length ≤ 8`, depth `≤ 3` and acyclicity (`¬ DependsPlus nodes x x`). Only an `audit` node may have `dependsOn.length > 1`, and all its parents must be `implement` nodes in the same repository. |
| `VerifiedFanIn.integration_train_adopt_requires_combined_verification_and_live_trees` | Primary subtree + Auxiliary audit | `canAdoptIntegrationTrain` requires every member to pass `full_adoptable` with matching `liveWorktreeTreeHash` and current `baseSha` and `specHash`. The combined tree must also pass `full_adoptable`. |
| `VerifiedFanIn.red_green_requires_base_fail_and_merged_pass` | Primary subtree + Auxiliary audit | `isRedGreenProofSatisfied` requires a nonzero `redExitCode` on `baseSha` and `greenExitCode = 0` on `mergedTreeHash`. It can never hold for `redExitCode = some 0`. |
| `VerifiedFanIn.non_git_manifest_never_enables_git_adopt` | Primary subtree + Auxiliary audit | For a non-Git manifest run, `canAdoptGitForWorkspaceRun` is always `false`. `isManifestStale` holds exactly when `liveManifest ≠ recordedManifest`. |

### 6. `MediaDeliveryAndProvenance.lean` (`out/media-delivery/`)

Target: `docs/02-backend-and-data-spec.md` (§7), `docs/04-frontend-sync-and-roadmap.md` (§1.2, §2.1), `docs/05-evidence-and-decision-plane-spec.md` (`INV-MED-001`–`003`, `AC-901`–`904`), `packages/contracts/src/media.ts`.

| Theorem name | Category | Proof content |
| :--- | :--- | :--- |
| `MediaDelivery.mediaDeliveryAndProvenance_invariants` | Primary (`out/media-delivery/`) | Combines the five Phase 9 delivery, provenance and CAS safety invariants. |
| `MediaDelivery.e2ee_never_issues_plaintext_ticket` | Primary subtree + Auxiliary audit | `INV-MED-001`. When `deliveryTransport = .e2ee`, `issueMediaTicket` always returns `.errorForbidden` and never issues a plaintext HTTP ticket. |
| `MediaDelivery.local_ticket_rejected_when_proxied` | Primary subtree + Auxiliary audit | Whenever `classifyConnection reqMeta ≠ .local`, including proxy headers or a non-loopback `Host`, HTTP rejects a `.local` ticket. |
| `MediaDelivery.proxied_connection_classified_remote` | Primary subtree + Auxiliary audit | `hasProxyHeaders = true` always implies `.remote`. |
| `MediaDelivery.harvest_excludes_preexisting_unchanged` | Primary subtree + Auxiliary audit | `INV-MED-002`. `harvestDelta pre post` returns only new files and files whose `sha256` changed since the initial manifest. Existing unchanged files are excluded. |
| `MediaDelivery.untrusted_media_zero_network_before_reveal` | Primary subtree + Auxiliary audit | `INV-MED-003`. If `trustLevel = .untrusted` and `id ∉ revealedIds`, then `canAutoLoadMediaArtifact = false` and the initial network fetch is `.none`. |
| `MediaDelivery.cas_unlink_preserves_live_references_and_streams` | Primary subtree + Auxiliary audit | `unlinkCasBlob` must refuse deletion if **any** protection applies. A lease remains (`leaseCount > 0`), a stream is active (`activeStreams > 0`), a database reference remains (`availableDbRefCount > 0`), or `MediaArtifactsEvicted` has not yet been recorded. |

---

### 7. `SpaceSafetyInvariants.lean` (`out/space-safety/`)

SpaceSafety.spaceSafety_invariants combines six lemmas on URIs, bounds and humanoids, local access, stable seats, lock redaction, decision generations and render suspension.

- `SpaceSafety.glb_policy_rejects_any_uri_and_non_vrm`
- `SpaceSafety.avatar_cas_strictly_local_only`
- `SpaceSafety.stable_slots_preserve_active_positions` — reserve_spec and fill_spec ensure unique output slots even after collisions and preserve prior positions when surviving IDs have distinct slots.
- `SpaceSafety.folder_lock_projection_redacts_paths_and_hidden_threads`
- `SpaceSafety.drawer_action_guard_blocks_project_or_gen_mismatch`
- `SpaceSafety.render_loop_zero_fps_when_hidden_or_idle`
- `SpaceSafety.spaceSafety_invariants`

### 8. [`GroupIsolationAndDispatch.lean`](./GroupIsolationAndDispatch.lean) ([`out/group-isolation/`](./out/group-isolation/report.md))

The `GroupIsolation` namespace covers [spec 08](../../docs/en/08-group-and-project-lifecycle-spec.md) §1.4–1.7 with a primary theorem and ten individual audits.

| Theorem | Guarantee |
| --- | --- |
| `groupIsolationAndDispatch_invariants` | Conjunction of the ten properties below |
| `untrusted_never_dispatches_across_projects` | Reject dispatch if either the turn or the ledger is untrusted |
| `supervisor_cannot_mutate_or_dispatch_group` | Reject creation, membership changes, settings, dispatch, closure, promotion, manual release and cancellation. Expose rows only for active parents and children |
| `coordinator_redacts_untrusted_titles` | The Group Coordinator ledger exposes a title exactly when it is trusted and both the selected Group and its Project are active. External and unknown origins count as untrusted |
| `inherited_permissions_never_exceed_group_or_grant_privilege` | Inheritance cannot widen permissions, share writes on unapproved folders or auto-approve privileged or untrusted operations |
| `group_worker_budget_and_sibling_conflict_safety` | Bound total active and reserved Workers across arbitrary siblings and require a human decision for intersecting paths in the same repository |
| `automatic_release_requires_all_gates` | Automatically release a held intake exactly when it has predecessors and all succeeded, remain trusted and meet their gates |
| `untrusted_release_requires_owner_confirmation` | Any untrusted or `blocked_untrusted` predecessor requires human confirmation under `local` or `full` |
| `release_preserves_human_slice_and_ignores_outputs` | Preserve the accepted human message ID and UTF-16 slice. Replacing every predecessor output arbitrarily leaves the release result unchanged |
| `held_intakes_do_not_block_fifo` | Skip held, cancelled and other-target rows to select the first `ready` or `released` intake |
| `held_blocks_target_and_unsettled_predecessor_close` | A hold blocks closure exactly for the recipient or an unsettled predecessor Project |

PR-S3-0 proves a design model. It assumes validated Group, source ranges and DAG, complete predecessor lists, trust history through settlement, landing evidence and undelivered rows in acceptance order. Later PRs test input validation, Git observation and persistence.

PR-0 assumes authenticated inputs, canonical repositories and paths, and serialized reservations covering every Project. Later implementation tests must check real authentication, text provenance and locking.

## Audit Architecture (`verify-lean.mjs`)

1. **Serialize the first run.** Finish the first `statechart` target before starting the others so they cannot race on `mise install`. Run the remaining targets and the Lean environment audit in parallel.
2. **Check closure and axioms.** For every primary and auxiliary target, require the verdict in `report.md` to begin with `Clean. Closed proof` and require zero errors, uses of `sorry` and nonstandard axioms in `facts.json`.
3. **Match source declarations with `stripLeanCommentsAndStrings` and a Unicode-aware parser.**
   - `stripLeanCommentsAndStrings` removes nested `/- ... -/` comments, `--` comments and string and character literals without moving newlines. The parser recognizes Unicode names and quoted identifiers (`«...»`).
   - Reject every `axiom` declaration immediately. Match each `theorem` and `lemma` one-to-one against `decls` in `facts.json` using `{line}:{leaf}`.
4. **Inspect the compiler environment with `lean --run`.**
   - Elaborate each `.lean` file with the Lean 4.34.1 frontend. Check `Expr.hasSorry`, `collectAxioms` and `uses 'sorry'` warnings for every local constant in `privateEnv.constants.foldStage2`, even unreferenced `def`, `abbrev`, `instance` and `opaque` declarations and anonymous `example` terms.
5. **Limit committed artifacts.** Only `{lemmas.mmd, proof.mmd, report.md}` belong in `out/<id>/`. Discard temporary `facts.json` after the audit. Under `--check`, any extra file or even one changed character fails verification.

---

## Assumptions and gaps between the models and the implementation

> These observations describe the implementation at the phases reviewed. The proofs do not modify product code.

### 1. Stream synchronization in `StreamSyncInvariants.lean` and `apps/web/src/store.ts`

1. **`ValidServerChunk` (server invariants I2/I5)**
   - `applyStream_preserves_prefix` assumes every `(off, chunk)` comes from the append-only server buffer and satisfies `(server.drop off).take chunk.length = chunk`.
   - `computeStreamAppend` (`apps/web/src/store.ts:86-103`) appends `chunkText.slice(have - off)` without comparing overlapping text. The client alone cannot detect a server that rewrites earlier offsets.
2. **Nonnegative offsets (`off : Nat`)**
   - Lean enforces nonnegative offsets through the type `off : Nat`.
   - TypeScript uses `off: number` in `computeStreamAppend` (`apps/web/src/store.ts:88`) without a runtime guard for `off < 0`. A negative offset makes `have - off > have`, so `slice` can silently return an empty string.
3. **Duplicate logic in `hiddenStreamBuffer`**
   - When `isDocumentHidden()` is true, `onStream` (`apps/web/src/store.ts:544-559`) performs equivalent offset arithmetic and slicing inline instead of calling `computeStreamAppend`. `onDelta` calls `flushHiddenBuffer()` first to keep lengths aligned at `message.completed`.
4. **Length-only checks on `message.completed`**
   - `applyOp("message.completed")` (`apps/web/src/store.ts:335-351`) checks only `existing.text.length === op.len`. The proof `completed_exact_match` justifies skipping replacement only when `client` is a prefix of `server`. This relies on `ValidServerChunk` and consistent `snapshot` / `stream.reset` data.

### 2. Turn contracts in `TurnContractAndSafety.lean`

1. **Where `apps/server/src/orchestrator/state-machine.ts` validates transitions**
   - `assertTurnTransition` inside `decide()` enforces `ALLOWED_TURN_TRANSITIONS` (`state-machine.ts:56-65`).
   - The pure reducer `applyEventToState` (`state-machine.ts:216-310`) applies events such as `TurnDispatched` and `TurnStreaming` without a second transition check. The log invariant assumes every event originates in `decide()`.
2. **Database constraints on `START_TURN` (`apps/server/src/db/schema.ts`)**
   - The `OutboxEffect` discriminated union (`packages/contracts/src/events.ts:228-274`) and `decide()` (`state-machine.ts:735-746`) always require `START_TURN` to be `at-most-once`.
   - SQLite constrains only `idempotency_class IN ('idempotent', 'at-most-once')` in `outbox`. No compound `CHECK` forbids `(effect_type = 'START_TURN' AND idempotency_class = 'idempotent')`, so the application types matter. Recovery agrees with the model. `abandonProcessingAtMostOnceOutbox` (`apps/server/src/db/main-db.ts:753-763`) marks both `pending` and `processing` entries `abandoned`, and `listResumableIdempotentOutbox` (`main-db.ts:734-744`) selects only `idempotent` entries.
3. **Clock assumptions in `CrashLoopDetector` (`apps/server/src/orchestrator/recovery.ts`)**
   - `safeMode_monotone` fixes `now` and uses nonnegative `Nat` arithmetic.
   - `recovery.ts:97-113` excludes future timestamps with `ts >= cutoff && ts <= now`. If NTP or another adjustment moves `Date.now()` far enough backward, recent crashes may fail `ts <= now` and temporarily clear Safe Mode.
4. **Read-only Coordinator and human approval for `untrusted` calls to `spawn_worker`**
   - `untrusted_spawn_requires_approval`, `coordinator_untrusted_spawn_waits_human` and `coordinator_readonly_denies_mutations` prove the Phase 3 and 5 design models (`docs/01-product-spec.md` §§2.1, 3.4 and `docs/03-acp-mcp-protocol-spec.md` §§2.2, 3.1).
   - Runtime enforcement uses role-specific tools in `mcp-catalog.ts` and checks in `uds-mcp-server.ts`. The proof covers denial of Worker creation from Chat at every trust level. It does not cover live connections, token revocation after membership changes or file access boundaries.

### 3. Circuits and comparisons in `CircuitBreakerAndArena.lean`

1. **Engine circuits and quota failover**
   - `open_circuit_blocks_dispatch`, `failover_never_selects_failed_or_open`, `all_open_returns_none` and `tripCircuit_blocks_and_excludes_failed` prove the Phase 4 design in `docs/01-product-spec.md` §2.5.
   - The reviewed implementation defines `EngineId` and `EngineErrorKind` including `QuotaExceededError` (`packages/contracts/src/engines.ts:1-18`) and the project flag `autoFailoverEnabled` (default `false`, `packages/contracts/src/domain.ts:62` and `apps/server/src/db/schema.ts:53`). Per-engine `closed` / `open` / `half_open` transitions, `selectFailoverTarget` and Handoff Packet generation are still planned for Phase 4.
2. **`ValidArena` versus `handleForkArena` (`apps/server/src/mcp/uds-mcp-server.ts:673-740`)**
   - `arena_fairness_shared_snapshot` assumes `ValidArena`, constructible via `spawnArena_valid`. All Workers must receive one `(baseCommit, contextVersion, taskPrompt)` snapshot resolved and pinned at launch.
   - Phase 3 `handleForkArena` (`uds-mcp-server.ts:703-736`) sequentially enqueues `SpawnWorkerFromMcp` per engine with the same `arenaGroupId` and `baseBranch`. It does not pin the `baseCommit` SHA or `SharedContext` version first. Changes to the base branch or Shared Context during the loop can therefore give Workers different snapshots. Phase 4 needs to resolve and pin `baseCommit` and `contextVersion` before the loop.
3. **Irreversible adoption via `adoptWinner`**
   - `adopt_produces_unique_winner`, `adopted_arena_irreversible` and `adoptWinner_twice_fails` prove the adoption design in `docs/01-product-spec.md` §2.3.
   - The reviewed code persists `threads.arena_group_id` and `tasks.arena_group_id` (`apps/server/src/db/schema.ts:75,203`). The Arena state table and `adoptWinner` handler for Split Diff View are planned for Phase 4, including merge or PR creation, marking losing Worktrees and threads `archived` and rejecting repeat adoption. The model assumes atomicity. A SQLite transaction or serialized `CommandQueue` must check `status IN ('running', 'comparing')` and archive all losers as one atomic operation.
