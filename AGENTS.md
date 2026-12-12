# Repository Guidelines (`anyprojects`)

Canonical specifications live in [`docs/README.md`](./docs/README.md) (`01-product-spec.md` through `04-frontend-sync-and-roadmap.md`). Read the relevant spec section before modifying architecture boundaries or schemas.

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
4. **Role-Scoped MCP over UDS (`0600`)**:
   - Inject MCP tools solely via the `stdio <-> Unix Domain Socket` bridge authenticated by per-thread capability env tokens (never expose unauthenticated HTTP MCP ports).
   - Both Coordinator (`spawn_worker`, `fork_arena`, `inspect_worker`, context mutations) and Workers (`finish`, `checkpoint`, `read_shared_context`, `propose_context_update`) receive role-appropriate tools.
5. **Transport-Level Vendor Extension Sanitizer**:
   - Always route ACP stdio streams through the line filter in `@anyprojects/acp-adapters` so non-JSON banners, pre-`initialize` vendor notifications (e.g. `_x.ai/...`), and unknown `_`-prefixed JSON-RPC requests (`-32601`) never crash or hang the session.
6. **Zero-Flicker SolidJS Store**:
   - Message text lives in one place (`items[mid].text`). `MessageCompleted` updates `status: "complete"` without replacing `text` unless `text.length !== expectedLength`.

## Development Commands

```bash
pnpm install
pnpm typecheck    # Strict TypeScript check across all packages and apps
pnpm test         # Unit & golden conformance tests (Vitest)
pnpm probe:acp    # Live Phase 0 ACP probe against installed local agent CLIs
```
