English | [日本語](../README.md)

# AnyProjects specification index

This directory contains English editions of the [canonical Japanese specifications](../README.md) for **AnyProjects (`anyprojects` / `anyp`)**. They cover design decisions, invariants, schemas and protocols informed by two architecture review rounds with Claude Fable (5.2) and live ACP probes of four engines.

## Documents

1. **[01-product-spec.md](./01-product-spec.md) — Product, features and UI**
   - Coordinator and Workers, `/btw`, `/fork` Arena, Reminders, quota handoff, Subscriptions recipes and immediate Cron runs, Compare permissions and bulk approval
   - Main conversation, progress, approvals, search, [Arena comparisons](./01-product-spec.md#35-comparing-arena-outputs), diff review and [image, video and audio artifacts](./01-product-spec.md#36-reviewing-image-video-and-audio-artifacts)
   - Security boundaries for untrusted triggers and Tailscale pairing permissions
2. **[02-backend-and-data-spec.md](./02-backend-and-data-spec.md) — Backend, process topology and SQLite data**
   - Independent macOS `launchd` daemon, physically separate `control.sock` and `mcp.sock`, native lifeline `process-shim`, seven-step recovery, ACP session reclamation and desktop updates
   - Durable, Journal and Ephemeral tiers, content-addressed Media CAS and turn state machine
   - Main SQLite table definitions including event log, Arena, Circuit Breaker, Subscriptions, Tailscale device pairing and `media_artifacts`, plus event versioning
   - Invisible Git Checkpoint Refs using temporary `GIT_INDEX_FILE` and `git merge-tree` conflict detection
   - `coordinator_inbox` scheduler and structured Shared Context updates
   - [Local and remote previews](./02-backend-and-data-spec.md#6-arena-preview-delivery), [Media Artifact CAS and delivery](./02-backend-and-data-spec.md#7-media-artifact-cas-and-delivery) and file read boundaries
3. **[03-acp-mcp-protocol-spec.md](./03-acp-mcp-protocol-spec.md) — ACP adapters, built-in MCP and prompt composition**
   - Measured capability matrix and launch rules for Claude, Codex, Antigravity and Grok
   - Transport filter for `_` extensions
   - Role-scoped `stdio <-> UDS (mcp.sock 0600)` bridge and tool schemas including `attach_artifact`
   - Four-layer Coordinator protection, three Worker / Chat permission modes, `PromptComposer`, Rehydration, Handoff and Brief Packets
4. **[04-frontend-sync-and-roadmap.md](./04-frontend-sync-and-roadmap.md) — WebSocket synchronization, SolidJS Store and roadmap**
   - Server invariants I1–I5, WebSocket frames, `ap-e2ee-v1` media chunks and RAM-only `MediaSessionManager`
   - Zero-flicker SolidJS `createStore` updates, Markdown/Shiki rendering, English and Japanese preferences and four-layer verification viewer
   - Phases 0–6 with acceptance criteria
5. **[05-evidence-and-decision-plane-spec.md](./05-evidence-and-decision-plane-spec.md) — Evidence Plane and orchestration for reduced cognitive load (Phases 7, 7.5, 8 and 9)**
   - Reducing human cognitive load from `O(N)` to `O(1)` and invariants `INV-EVD` / `INV-DEC` / `INV-PLN` / `INV-MED`
   - Single-step `git merge-tree` at turn completion, independent OS-sandboxed verification, automatic Playwright and other captures, Goodhart safeguards and CAS plus `updateInstead` tree identity adoption gate
   - Bounded self-repair, one `Decision` queue, question compression, restricted static `ExecutionPlan` v1 (permission envelope, Verified Barrier and four-point summary UI) and phased Media Artifacts (9A–9C)
6. **[06-global-home-and-portfolio-plane-spec.md](./06-global-home-and-portfolio-plane-spec.md) — Global Home and zero-token Portfolio Control Plane (Phase 10A)**
   - Reducing cognitive load across `P` projects without a higher-level LLM or tokens, with `INV-PRI-001` through `INV-PRI-005`
   - Bounded `@global` projection with monotonic `global_portfolio_cursor` and server-side exclusion of hidden items, cross-project four-point board, two-stage risk-based Global Decision Inbox via `classifyGlobalDecisionActionMode` and approval safeguards via `ResolveDecision.projectId`
   - Partially unique Project `@alias` slugs, line-initial `@alias` section parsing to isolate project text and non-interrupting `EnqueueProjectIntake` turn-boundary delivery preventing `_pendingNotifications` leaks
7. [07-space-view-spec.md](./07-space-view-spec.md) — Space View specification
8. [08-group-and-project-lifecycle-spec.md](./08-group-and-project-lifecycle-spec.md) — Groups, closable Projects and one-way dispatch by the Group Coordinator
9. [Mobile store submission guide](./07-mobile-store-release-guide.md)
