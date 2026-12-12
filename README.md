# AnyProjects (`anyprojects` / `anyp`)

**AnyProjects** is a local-first, multi-agent orchestration control plane that brings the best of **Claude Projects** and **Cursor Projects** to *any* coding agent speaking the **Agent Client Protocol (ACP)** — using the local CLI subscriptions you already have.

Mix and match **Claude Code**, **OpenAI Codex**, **Google Antigravity (`agy`)**, and **xAI Grok Build (`grok`)** inside a single project workspace.

---

## Why AnyProjects?

- **Heterogeneous Coordinator & Worker Fleet**: Assign a frontier planner (e.g., Claude Fable) as your non-blocking **Coordinator**, delegate 2M-token repo exploration to **Grok Build**, run parallel feature implementations across **Codex** and **Claude**, and cross-review PRs with **Antigravity**.
- **`/fork` Arena (Best-of-N Comparison)**: Branch from an identical invisible Git checkpoint ref and shared context snapshot into multiple engines simultaneously, compare diffs side-by-side, and adopt the winner.
- **Instant `/btw` Side-Threads**: Spin off tangential fixes or questions into isolated Git worktrees via a deterministic Brief Packet without waiting on or polluting the Coordinator's main conversation.
- **Zero-Conflict Parallelism**: Invisible temporary-index Git checkpoint refs (`refs/anyprojects/checkpoints/<thread>/<turn>`) enable uncommitted-aware `git merge-tree` conflict detection across active workers.
- **Event-Sourced Control Plane + Fine-Grained SolidJS UI**: Built on an Effect-TS pure orchestrator, 3-tier persistence (Durable SQLite Event Log / 500ms In-Flight Journal / Ephemeral Offset Stream), an independent `launchd` daemon with lifeline-pipe process shims, and a zero-flicker SolidJS frontend wrapped in a thin Electron shell.

---

## Supported ACP Backends

| Engine | Binary / Adapter | Transport |
| :--- | :--- | :--- |
| **Claude Code** | `@agentclientprotocol/claude-agent-acp` (`claude-agent-acp`) | ACP v1 over stdio |
| **OpenAI Codex** | `@agentclientprotocol/codex-acp` (`codex-acp`) | ACP v1 over stdio |
| **Google Antigravity** | `agy acp --stdio --process-per-session` | ACP v1 over stdio |
| **xAI Grok Build** | `grok agent --no-leader stdio` | ACP v1 over stdio |

---

## Monorepo Layout

```text
packages/
  contracts/       # Domain commands, versioned events, projections, EngineCaps, WS sync frames
  acp-adapters/    # ACP stdio transport filter (`_` vendor extension handler), capability normalizer, Phase 0 probe harness
apps/
  server/          # Effect-TS pure orchestrator, SQLite EventSink + Journal, Git checkpoint/worktree service
  mcp-bridge/      # Role-scoped stdio <-> Unix Domain Socket (0600) MCP bridge & native lifeline process shim
  web/             # SolidJS + Vite + Tailwind + Kobalte zero-flicker workspace UI
  desktop/         # Thin Electron shell (macOS-first launchd daemon management, tray, native notifications)
```

See [docs/README.md](./docs/README.md) for the complete product, data model, ACP/MCP protocol, and frontend sync specifications.

---

## Quick Start (Phase 0 ACP Conformance Probe)

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm probe:acp
```

---

## License

MIT © [TamaT LLC](https://github.com/TamaT-LLC)
