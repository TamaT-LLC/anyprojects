# Repository Guidelines (`anyprojects`)

Canonical specifications live in [`docs/README.md`](./docs/README.md) (`01-product-spec.md` through `06-global-home-and-portfolio-plane-spec.md`). Read the relevant spec section before modifying architecture boundaries or schemas.

## Architecture Invariants (Do Not Violate)

1. **Pure Orchestrator & Turn State Machine**:
   - `Orchestrator` decision functions must be strictly pure (no child processes, Git I/O, or SQLite calls).
   - Never treat `session/prompt` as an at-least-once Outbox retryable effect. Turns follow `requested -> dispatched -> streaming -> completed | failed | interrupted`. On daemon restart, `dispatched/streaming` turns transition to `TurnInterrupted` (never re-sent automatically).
2. **3-Tier Persistence Boundary**:
   - **Durable (`event_log`)**: Domain facts only (`TurnStarted/Ended`, `MessageStarted`, `MessageCompleted`, tool boundaries, permissions, worker state transitions) with `event_version` + upcasters.
   - **Journal**: Separate SQLite file storing 1 row per active message, UPSERTed every 250–500ms, deleted on turn completion.
   - **Ephemeral**: In-memory UTF-16 offset streams (`(mid, off, text)`) pushed to subscribed WebSocket clients.
3. **Invisible Git Checkpoints**:
   - Capture filesystem state at turn boundaries using a temporary `GIT_INDEX_FILE` (`git add -A && git write-tree && git commit-tree`) into `refs/anyprojects/checkpoints/<threadId>/<turnId>`.
   - Serialize all shared `.git` mutations per repository with a `Semaphore(1)` and run `git merge-tree --write-tree` only on checkpoint pairs whose changed file sets intersect.
4. **Role-Scoped MCP over UDS (`0600`) & Control Socket Isolation**:
   - Inject MCP tools solely via the `stdio <-> Unix Domain Socket` bridge on dedicated `mcp.sock` (`0600`) authenticated by per-thread capability env tokens (never expose unauthenticated HTTP MCP ports, and keep daemon lifecycle control physically separated on `control.sock` `0600` so agent processes cannot invoke daemon drain/shutdown).
   - Both Coordinator (`spawn_worker`, `fork_arena`, `inspect_worker`, context mutations) and Workers (`finish`, `checkpoint`, `read_shared_context`, `propose_context_update`) receive role-appropriate tools.
5. **Transport-Level Vendor Extension Sanitizer**:
   - Always route ACP stdio streams through the line filter in `@anyprojects/acp-adapters` so non-JSON banners, pre-`initialize` vendor notifications (e.g. `_x.ai/...`), and unknown `_`-prefixed JSON-RPC requests (`-32601`) never crash or hang the session.
6. **Zero-Flicker SolidJS Store**:
   - Message text lives in one place (`items[mid].text`). `MessageCompleted` updates `status: "complete"` without replacing `text` unless `text.length !== expectedLength`.

7. **特権コマンドの個別承認**
   - sudo のパスワードを尋ねず、コマンドや標準入力にも書かない。特権要求は自動承認や一括承認に含めない。検出器のテストには文字列とモック ACP を使う。
   - 利用可能な場合は sudo を直接実行せず `request_privileged_command` と `get_privileged_command_result` を使う。次のターンで承認待ちは取り消される。`interrupted`・`unknown` は自動再要求しない。

## Development Commands

Requires Node.js `>=24.0.0` (see `.node-version`).

```bash
pnpm install
pnpm --filter @anyprojects/mcp-bridge run build:shim # Build native lifeline process shim before server tests
pnpm check              # Full quality & verification gate (lint, oxlint, typecheck, test, web build, verify)
pnpm lint               # Biome format, lint, and import/global boundary checks (CI enforces --error-on-warnings)
pnpm lint:oxlint        # Oxlint timer & warning-comment checks for apps/web
pnpm typecheck          # Strict TypeScript check across all packages and apps
pnpm test               # Unit & golden conformance tests (Vitest)
pnpm verify             # All static & formal verification checks (depgraph + TLA+ + Lean 4 + UI spec typecheck)
pnpm graph:scan         # Layer 1: depgraph dependency & cycle policy scan
pnpm verify:tla         # Layer 2: TLA+ & Statechart model checking (zero-drift --check)
pnpm verify:lean        # Layer 3: Standalone Lean 4 theorem proving & declaration audit (--check)
pnpm verify:ui:typecheck # Layer 4: Typecheck Bombadil UI spec (verification/bombadil/web.spec.ts)
pnpm verify:ui          # Layer 4: Property-based Chromium UI exploration via Bombadil
pnpm probe:acp          # Live Phase 0 ACP probe against installed local agent CLIs
```

## 4-Layer Verification Harness (`verification/`)

Formal specs, theorem proofs, property-based UI exploration, and user-facing feature maps live under `verification/` (kept separate from `docs/`):
- `verification/tla/` — Layer 2 TLA+ models (`turn-outbox-recovery`, `ws-zero-flicker-sync`, `coordinator-inbox-scheduler`) and zero-drift diagrams (`out/{chart.mmd,report.md}`).
- `verification/lean/` — Layer 3 standalone Lean 4 proofs (`StreamSyncInvariants.lean`, `TurnContractAndSafety.lean`, `CircuitBreakerAndArena.lean`) and audited artifacts (`out/*/{lemmas.mmd,proof.mmd,report.md}`).
- `verification/bombadil/` — Layer 4 zero-modification local stub harness & Bombadil temporal UI properties (`web.spec.ts`).
- `verification/feature-map/` — User-facing screen & ARIA selector ledger for `apps/web`.

## Lean UI

- ボタン、カード、ダイアログ、入力欄、バッジ、通知、コード表示には `apps/web/src/components/ui/` の共通部品を使う。
- Tailwind は配置とレイアウトに限り、標準パレット色と角括弧による任意サイズを使わない。
- 機能別 CSS は追加しない。幅条件は範囲構文で viewport は 640 / 1060px、`@container workspace` は 400 / 600 / 800px に限る。
