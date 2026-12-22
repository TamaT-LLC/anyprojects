English | [日本語](./README.ja.md)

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
- **Instant `/btw` Side-Threads & Reminders**: Use a deterministic Brief Packet to spin off fixes in isolated Git Worktrees or ask read-only questions without blocking the Coordinator's main conversation, and snooze threads with wall-clock Reminders.
- **Zero-Conflict Parallelism**: Invisible temporary-index Git checkpoint refs (`refs/anyprojects/checkpoints/<thread>/<turn>`) enable uncommitted-aware `git merge-tree` conflict detection across active workers.
- **Event-Sourced Control Plane + Fine-Grained SolidJS UI**: Built on a strictly pure TypeScript orchestrator (`decide`/`apply`), 3-tier persistence (Durable SQLite Event Log / In-Flight Journal / Ephemeral Offset Stream), role-scoped `mcp.sock` + desktop `control.sock` (`0600`) separation, an independent `launchd` daemon (`ELECTRON_RUN_AS_NODE=1`) with native lifeline-pipe process shims, and a zero-flicker SolidJS frontend wrapped in a thin Electron shell.
- **Tailscale Remote Supervision & Untrusted-Gated Subscriptions**: Pair remote devices with SHA-256 hashed tokens (`supervisor` read + approve/deny by default, optional `full` scope) and automate GitHub PR/CI, Slack Socket Mode, and Cron triggers behind a mandatory human approval gate for `untrusted` turns.
- **Permission modes** let Workers and Chats inherit project settings or override them per thread. Choose `standard`, `auto_worktree` or `auto_trusted`. Compare defaults to `auto_trusted` and supports inline and bulk approvals for trusted requests.
- **Verify** in the right pane brings together Depgraph, TLA+, Lean 4, Bombadil and UI Map. Zoom and pan SVG state diagrams and proof trees.
- **Mobile and remote Compare** displays images and renders interactive HTML in sandboxed `srcdoc` frames over the existing connection without opening another port.
- **Subscriptions** include starter recipes, Cron presets and **Run now** for schedules.
- **Desktop updates** detect replacements of the macOS app and upgrades of the Linux deb. Release updates verify checksums and require a macOS code signature or a trusted Ed25519 signature on Linux and Windows. The daemon drains active work before restarting.
- **English and Japanese** follow your system language on web, mobile and in the macOS, Linux and Windows tray and notifications. Switch instantly under **Settings → General**.

---

## Getting Started with Chats

Type in **Message** and send. The first message supplies the history title. Choose **New chat** for another topic.

Use **Add to project** to choose or create a project later. Your history and private chat files stay available. On a local connection, open **Inbox → Chat files** to find their location. Leaving a project stops earlier project conversations from being included automatically in the next response.

## Projects & Repositories

Start a **New project** with just a name. For Git, enter a **Local repository path** and base branch. Add, change or disconnect repositories later in **Settings → Repositories**.

For example, connect separate Web and API repositories, assign implementation to each and use **Workspace · No Git** for research. Changing the default leaves existing Workers in place. See [Getting started](./docs/en/01-product-spec.md#31-getting-started).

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
  desktop/         # Thin Electron shell (launchd, systemd or Windows Task Scheduler, detached fallback, control IPC, tray, native notifications, drain updater)
verification/
  tla/             # Layer 2: TLA+ & Statechart models (turn-outbox-recovery, ws-zero-flicker-sync, coordinator-inbox-scheduler, project-repositories)
  lean/            # Layer 3: Standalone Lean 4 proofs (StreamSyncInvariants, TurnContractAndSafety, CircuitBreakerAndArena)
  bombadil/        # Layer 4: Property-based Chromium UI verification harness & temporal specs
  feature-map/     # User-facing UI behavior & ARIA selector ledger
```

See [docs/en/README.md](./docs/en/README.md) for the complete product, data model, ACP/MCP protocol, and frontend sync specifications.

---

## Download & Install

Download the builds from [GitHub Releases](https://github.com/TamaT-LLC/anyprojects/releases/latest).

**macOS (Apple Silicon)** — Unzip `AnyProjects-<version>-darwin-arm64.zip`, move `AnyProjects.app` to `/Applications`, and open it. The built-in updater verifies checksums and code signatures, then waits for active turns to finish before restarting.

**Linux (x64 / arm64)** — Verify the checksum for your download. On Debian or Ubuntu, install the matching `AnyProjects-<version>-linux-<arch>.deb` with `sudo apt install ./AnyProjects-*.deb` (choose `amd64` for x64 or `arm64`). For a portable install, run `chmod +x AnyProjects-*.AppImage` and launch the file. Without FUSE, extract the `.tar.gz` and run `./AnyProjects/AnyProjects`. Keep personal files outside the extracted directory.

On Ubuntu 24.04+ with `apparmor_restrict_unprivileged_userns=1`, we recommend the `.deb` for Chromium sandbox support. Without an AppArmor profile, the AppImage and tar.gz may require `--no-sandbox`, which activates Text-Only Preview Safe Mode.

Closing the window keeps notifications active. Launch again to reopen it, or choose Quit from the menu. Without a renderer sandbox, previews are limited to text and paths. Use apt with the new package or download updates manually until release verification keys ship.

On a matching Linux host with a C/C++ toolchain, Python 3, ImageMagick, file, dpkg-deb and appimagetool, run `pnpm package:linux -- --arch arm64` (or `x64`) to produce all three formats in `release/`. Add `--skip-appimage` for just the tarball and Debian package.

**Windows (x64)**

Verify the SHA-256 checksum. For a per-user installation, run `AnyProjects-<version>-win32-x64-setup.exe`. For the portable build, extract the entire `AnyProjects-<version>-win32-x64.zip` archive and open `AnyProjects.exe`. Closing the window keeps notifications active. Launch again to reopen it or quit from the tray. Update manually until release verification keys ship.

On a matching Windows host with Visual Studio C++ tools, Python 3 and Inno Setup 6, open a Developer Command Prompt and run `pnpm package:win -- --arch x64` (or `arm64`). To build only the ZIP without Inno Setup, add `--skip-installer`.

**Android Companion** — Install `AnyProjects-<version>-android.apk`. On your desktop, open **Settings & status → Remote Access** and enable Tailscale or Cloudflare Tunnel (E2EE relay). Click **Pair Mobile App (QR)** and scan the code with the Android app.

To verify checksums, save `SHA256SUMS.txt` alongside the release files and run the following command.

```bash
shasum -a 256 -c SHA256SUMS.txt
```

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

External pull requests require a linked issue first. See [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a PR.

---

## License

MIT © [TamaT LLC](https://github.com/TamaT-LLC)
