# AnyProjects (`anyprojects` / `anyp`)

**AnyProjects** is a local-first, multi-agent orchestration control plane that brings the best of **Claude Projects** and **Cursor Projects** to *any* coding agent speaking the **Agent Client Protocol (ACP)** — using the local CLI subscriptions you already have.

Mix and match **Claude Code**, **OpenAI Codex**, **Google Antigravity (`agy`)**, and **xAI Grok Build (`grok`)** inside a single project workspace.

![AnyProjects multi-agent workspace and independent verification](docs/images/overview-3col.png)

<details>
<summary><b><code>/fork</code> Arena — Compare 2 to 4 engines side-by-side from an identical checkpoint</b></summary>

![AnyProjects Compare approaches modal](docs/images/compare-arena.png)
</details>

---

## Why AnyProjects?

- **Heterogeneous Coordinator & Worker Fleet**: Assign a frontier planner as your non-blocking, read-only **Coordinator**, delegate large-context exploration to **Grok Build**, run parallel feature implementations across **Codex** and **Claude**, and cross-review PRs with **Antigravity** — with routing presets (`balanced`, `fast`, `thorough`) and cross-family independent review.
- **`/fork` Arena & Interactive Preview Comparison**: Branch from an identical invisible Git checkpoint ref and shared context snapshot into 2–4 engines simultaneously, compare live sandboxed previews (`<hex>.localhost`), summaries, and diffs side-by-side, and adopt the winner via merge or `gh pr create`.
- **Instant `/btw` Side-Threads & Reminders**: Spin off tangential fixes or read-only questions into isolated Git worktrees via a deterministic Brief Packet without blocking the Coordinator's main conversation, and snooze threads with wall-clock Reminders.
- **Zero-Conflict Parallelism**: Invisible temporary-index Git checkpoint refs (`refs/anyprojects/checkpoints/<thread>/<turn>`) enable uncommitted-aware `git merge-tree` conflict detection across active workers.
- **Event-Sourced Control Plane + Fine-Grained SolidJS UI**: Built on a strictly pure TypeScript orchestrator (`decide`/`apply`), 3-tier persistence (Durable SQLite Event Log / In-Flight Journal / Ephemeral Offset Stream), role-scoped `mcp.sock` + desktop `control.sock` (`0600`) separation, an independent `launchd` daemon (`ELECTRON_RUN_AS_NODE=1`) with native lifeline-pipe process shims, and a zero-flicker SolidJS frontend wrapped in a thin Electron shell.
- **Tailscale Remote Supervision & Untrusted-Gated Subscriptions**: Pair remote devices with SHA-256 hashed tokens (`supervisor` read + approve/deny by default, optional `full` scope) and automate GitHub PR/CI, Slack Socket Mode, and Cron triggers behind a mandatory human approval gate for `untrusted` turns.

---

## チャットの始め方

初回は **Message** にそのまま入力して送信できます。履歴には最初の発話から付けたタイトルが表示されます。別の話題を始めるときは **New chat** を押します。

あとから **Add to project** で既存のプロジェクトを選ぶか、その場で新しく作れます。履歴とチャット専用のファイルは移動後も残ります。ローカルでファイルの保存先を確認するには **Inbox → Chat files** を開きます。プロジェクトを離れると、前のプロジェクトでの会話を次の応答に自動で渡さなくなります。

## プロジェクトとリポジトリ

**New project** は名前だけで始められます。Git を使う場合は **Local repository path** とベースブランチを指定します。作成後も **Settings → Repositories** から接続を追加、変更、切断できます。

たとえば Web と API の2件を接続し、実装はそれぞれのリポジトリに、調査は **Workspace · No Git** に割り当てられます。既定を変更しても既存の Worker の作業先は変わりません。詳しくは[作業の始め方](./docs/01-product-spec.md#31-作業を始める)を参照してください。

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
  contracts/       # Domain commands, versioned events, projections, EngineCaps, routing, remote & daemon IPC
  acp-adapters/    # ACP stdio transport filter (`_` vendor extension handler), capability normalizer, ACP probe harness
apps/
  server/          # Pure TypeScript orchestrator, SQLite EventSink + Journal, Git checkpoint/worktree, WS/UDS/Tailscale/Subscriptions
  mcp-bridge/      # Role-scoped stdio <-> Unix Domain Socket (mcp.sock 0600) MCP bridge & native lifeline process shim
  web/             # SolidJS + Vite + Tailwind CSS v4 + Shiki + Lucide zero-flicker workspace UI
  desktop/         # Thin Electron shell (macOS launchd daemon management, control.sock client, tray, native notifications, drain updater)
verification/
  tla/             # Layer 2: TLA+ & Statechart models (turn-outbox-recovery, ws-zero-flicker-sync, coordinator-inbox-scheduler, project-repositories)
  lean/            # Layer 3: Standalone Lean 4 proofs (StreamSyncInvariants, TurnContractAndSafety, CircuitBreakerAndArena)
  bombadil/        # Layer 4: Property-based Chromium UI verification harness & temporal specs
  feature-map/     # User-facing UI behavior & ARIA selector ledger
```

See [docs/README.md](./docs/README.md) for the complete product, data model, ACP/MCP protocol, and frontend sync specifications (Phases 0–5 complete).

---

## Quick Start

Requires Node.js `>=24.0.0` (see `.node-version`) and `pnpm >=10`.

```bash
# 1. Install dependencies and build the native lifeline process shim
pnpm install
pnpm --filter @anyprojects/mcp-bridge run build:shim

# 2. Start the backend daemon (default 127.0.0.1:43120)
pnpm --filter @anyprojects/server dev

# 3. Keep the backend running and start the Web UI (Vite dev server) in a second terminal
pnpm --filter @anyprojects/web dev
```

### Verification & Live ACP Probe

```bash
pnpm check                     # Full local quality & static/formal verification gate (Biome, Oxlint, typecheck, Vitest, web build, depgraph, TLA+, Lean 4, Bombadil typecheck)
pnpm lint --error-on-warnings  # Match CI's strict Biome check (CI fails on warnings)
pnpm verify:ui                 # Property-based Chromium UI exploration via Bombadil
pnpm probe:acp                 # Live ACP capability probe against locally installed agent CLIs
```

---

## Contributing

External pull requests require a linked issue first. See [CONTRIBUTING.md](./CONTRIBUTING.md) (English / 日本語) before opening a PR.

---

## License

MIT © [TamaT LLC](https://github.com/TamaT-LLC)
