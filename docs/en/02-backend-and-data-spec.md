English | [日本語](../02-backend-and-data-spec.md)

# 02. Backend, process topology and SQLite data

## 1. Process topology (macOS first)

Agent execution lives independently of Electron windows. Kernel-level lifelines prevent orphan processes if the server crashes.

```text
launchd (gui/$UID, label: com.tamat.anyprojects.server, KeepAlive)
 └─ apps/server daemon (ELECTRON_RUN_AS_NODE=1)
     ├─ server.lock (exclusive flock)
     ├─ control.sock (Desktop control only, Unix Domain Socket, mode 0600)
     ├─ mcp.sock (MCP bridge only, Unix Domain Socket, mode 0600, physically separate from control.sock)
     ├─ 127.0.0.1:<port> (WebSocket RPC for local UI and tailscale serve)
     ├─ E2EE Companion Listeners (ap-e2ee-v1 only, off by default, LAN 0.0.0.0:43121 / Cloudflare 127.0.0.1:43122)
     ├─ main.db (Durable SQLite, WAL mode)
     ├─ journal.db (In-flight streaming text Journal SQLite, WAL mode)
     └─ lifeline pipe (server holds write fd)
         ├─ process-shim ─ [setsid: pgid A] claude-agent-acp ─ mcp-bridge (mcp.sock)
         ├─ process-shim ─ [setsid: pgid B] codex-acp        ─ mcp-bridge (mcp.sock)
         ├─ process-shim ─ [setsid: pgid C] agy acp --stdio --process-per-session
         └─ process-shim ─ [setsid: pgid D] grok agent --no-leader stdio

Electron main (apps/desktop) ── control.sock ──▶ apps/server (independent processes)
```

* Windows stores state in `%LOCALAPPDATA%\anyprojects`, falling back to `AppData\Local\anyprojects` under the user home for a missing or relative value. Desktop rereads `run/endpoints.json` on each connection and uses mutual HMAC v2 with `secrets\control.key` on the dedicated local control pipe.
* Task Scheduler starts `AnyProjects\Daemon` at logon under the interactive user's normal privileges, without a time limit. If the task fails to start it retries up to five times at one-minute intervals. The GUI-subsystem host reads `run/daemon.env`, runs Electron in Node mode, appends output to logs and stops on a clean exit. It restarts a crashed daemon after three seconds. After ten crashes in five minutes or if the executable disappears, it returns the crash exit code. Desktop falls back to a detached launch only if task registration or execution fails. A readiness timeout never triggers a second launch.
* Windows setup and ZIP builds install side by side under `runtime/<buildId>`. Atomic replacement of `runtime/current.json` prevents older launches from downgrading the selection. Keep the current, previous and active daemon generations and retry locked deletions on the next launch. Verify the same version-bound Ed25519 manifest as Linux and the ZIP SHA-256, then recheck after draining. Unknown or revoked keys and invalid signatures require manual updates.
* Linux stores state in `$XDG_DATA_HOME/anyprojects` (default `~/.local/share/anyprojects`). Desktop checks ownership and permissions and looks for the control socket in `run/endpoints.json`, then at `$XDG_RUNTIME_DIR/anyprojects/control.sock`, then via the shared resolver.
* If `systemctl --user show-environment` succeeds, use `~/.config/systemd/user/anyprojects-daemon.service` (0644) and its environment file (0600). With `KillMode=mixed` and a 35-second stop timeout the daemon can record interruptions. Restart on failure after three seconds, up to ten starts per 300 seconds. Without a user bus, check for an active daemon before starting a detached process.
* Run Electron in Node mode directly from a deb or tar.gz installation. For AppImage, copy the AppDir into a staging directory under the exclusive `runtime/.lock` and switch `runtime/current` to `<buildId>` only on first install or for a newer version. Retain the previous generation. When a deb upgrade changes the build ID on disk, drain the old daemon before restarting it.
* Linux self-updates require `SHA256SUMS.txt` with a `# version <v>` header and an Ed25519 signature in `SHA256SUMS.txt.sig` (JSON with `keyId` and Base64 `signature`). Sign with `RELEASE_SIGNING_PRIVATE_KEY` (PEM) and `RELEASE_SIGNING_KEY_ID` in the release environment. Verify against bundled keys and a revocation list. Missing keys, invalid signatures, read-only targets and deb installs prompt manual updates before drain. Check hashes, symlink containment, version and build ID. Restore the backup if restart verification fails. Only macOS uses codesign.
* The deb installs its profile only with the user namespace restriction sysctl and AppArmor 4 or later. Without a renderer sandbox, display a warning and block embedded HTML, SVG, images, video and audio. Keep notifications active when windows close and reopen on a second launch. With `basic_text` or `unknown` storage, use `plain:v1:` and mode 0600. Linux leaves mDNS and caffeinate inactive and uses zenity or kdialog for GUI directory selection.
* **UDS isolation and path limits** — Physically separate daemon `control.sock` from agent `mcp.sock`. Pass only `mcp.sock` to ACP children so MCP tokens cannot authorize `drain` or `shutdown`. If `<dataDir>/<fileName>` exceeds OS `sun_path` limits (103 bytes on macOS, 107 on Linux), Desktop and Server use `@anyprojects/contracts`' `resolveDaemonSocketPath` for deterministic fallback to `/tmp/ap-<uid>-<hash12>/<fileName>` with directory mode `0700`, verified owner UID and socket mode `0600`.

### 1.1 Native `process-shim`
Use a few hundred lines of C or Rust in a macOS universal binary to avoid tens of MB of Node.js wrapper overhead per process.

1. Call `setsid()` to create a session and process group (`pgid = pid`).
2. Pass the parent (`server`) streams `stdin` / `stdout` / `stderr` directly to the agent CLI. Monitor the **lifeline read end** on another descriptor such as `fd 3` via a thread or `kqueue`. Launch the agent with `fork` and `execvp` and mark `fd 3` with `FD_CLOEXEC` to prevent inheritance by grandchildren.
3. When `server` crashes or receives `SIGKILL` the kernel closes the writer. On EOF immediately send `kill(-child_pgid, SIGTERM)` and after five seconds send `kill(-child_pgid, SIGKILL)` to reap any surviving group.
4. Pass the `ANYPROJECTS_THREAD_ID` and `ANYPROJECTS_PROCESS_SCOPE` environment variables to each agent and its descendants. This lets the reaper identify and clean up grandchildren even if they call `setsid()` to start a separate process group. Compute `ANYPROJECTS_PROCESS_SCOPE` as the SHA-256 hash of the data directory’s canonical path (`realpath`). Restarting through a symlink or another alias for the same directory yields the same scope, while distinct data directories keep identical thread IDs in separate scopes.

### 1.2 Runtime, PATH and updates

Desktop keeps local control and notifications active while displaying a remote. A local startup failure leaves the remote view available. While any remote is connected, connecting or in error, Desktop suspends the three-minute hidden window unload and automatic update installation. Update notices and manual installation remain available. A tunnel releases its slot after exit.
* **Server runtime** — Run the bundled Electron binary with `ELECTRON_RUN_AS_NODE=1` for `apps/server`. This avoids Node version mismatches, dual ABI builds and signing problems for `better-sqlite3`.
* **Login shell PATH** — Given the minimal `PATH` under `launchd`, capture the default login shell environment once at daemon startup (`$SHELL -lic 'env -0'`) to find all four CLIs under `~/.local/bin`, `mise` or `homebrew`.
* **Drain updates** — Pause new turns, wait for current turns to finish or for explicit user interruption, shut down gracefully, replace binaries and restart. Never force active turns to disconnect.
* Desktop compares startup and on-disk `buildId` to detect replacement of bundles such as `/Applications/AnyProjects.app`. With automatic local updates enabled, apply after sustained absence of active turns and pending approvals. For GitHub Releases verify SHA-256, code signature, Bundle ID and TeamIdentifier when the existing signature specifies a team. Roll back on startup health check failure.
* **Phase 6 Companion transports, E2EE and sleep**
  * **Host identity (`<dataDir>/host-identity.json`, mode `0600`)** stores a persistent ULID (`hostId`) and P-256 ECDSA key pair. Expose the SHA-256 fingerprint and SPKI public key.
  * **`E2eeCompanionGateway` (`ap-e2ee-v1`)** — After `e2ee.clientHello` / `e2ee.serverHello` with P-256 ECDH and IEEE P1363 raw `r||s` ECDSA signature verification, derive directional keys (`c2sKey` / `s2cKey`) and `routeHintKey` via HKDF-SHA256. Protect RPC with fixed AAD (`ap-e2ee-v1:box`), verify the 12-byte IV derived from monotonic 64-bit `seq` and use AES-256-GCM `e2ee.box`. Reject legacy `apd_` bearer tokens, escalation to `local` and all `local`-only commands including `IssueMobilePairingTicket` / `ConfigureCompanionTransports`.
  * **No unauthorized exposure** — Independently control LAN (macOS `/usr/bin/dns-sd -R` advertising `_anyprojects._tcp` with only `hostId` and `v=1` in TXT), `tailscale serve` and `cloudflared` (Quick / Named). Disable all by default.
  * **`CaffeinateService`** manages macOS `/usr/bin/caffeinate -w <daemonPid>`. Keep `-i` during active turns, use `-s` with remote transport and the AC-only policy (`sleepPolicy === "ac_only"`), and use `-i -s` for `sleepPolicy === "always"`. Restart only on state change.
  * **Stateless Push Relay (`services/push-relay`)** forwards to APNs / FCM without DB or disk persistence or logging tokens, bodies or encrypted route hints. Bind `RegisterPushSubscription` exclusively to caller `deviceId`. Revocation disconnects WS and stops Push registration and delivery simultaneously. Omit lock-screen quick approval category `TRUSTED_PERMISSION` for `untrusted` requests.

On archive revoke the MCP token and dispose of the ACP session regardless of Worktree removal. Sessions without active turns, pending approvals or deferred Worker nudges expire by default after three idle minutes for Workers and 15 for Coordinators and Chats. Keep at most four idle sessions, evicting least recently used first. Resume via `session/load` or Rehydration on the next turn.

#### 1.2.1 Evergreen CLI updates for four engines

* For Claude and Codex, `EngineBinaryResolver` respects explicit overrides (`CLAUDE_CODE_EXECUTABLE` / `CODEX_PATH`) and bundled-only mode (`ANYPROJECTS_BUNDLED_ADAPTERS_ONLY=1`). Otherwise it compares actual `--version` output from trusted local, managed and bundled binaries and selects the newest compatible CLI within the bundled major. External Claude candidates must be at least 2.1.328. Antigravity (`agy`) and Grok track host CLI installations and upgrades. Model catalogs follow binary generations.
* `AdapterBinaryUpdater` checks all four providers after startup and every six hours. Set `ANYPROJECTS_DISABLE_PROVIDER_AUTO_UPDATE=1` or use bundled-only mode to disable automatic checks. In project and `@chats` settings, subscribed local and full clients outside safe mode can update one or all providers through `requestEngineBinaryUpdate`. `EngineUsageSnapshot.binaries` reports version, source, eligibility, last check and update times, waiting and running states, and path-free errors. Version probes are cached per generation for 30 seconds.
* Antigravity and Grok run `agy update` or `grok update` in an isolated working directory with closed stdin and a 180-second timeout only when the user controls the invocation and target files and their parent directories. Updates wait for turns to finish, close only idle ACP sessions for that provider and hold new launches during replacement. Platform signature checks run before and after replacement (macOS Team IDs `EQHXZ8M8AV` and `5Y6N3AJ54S`, respectively). The updated binary is resolved again and its version checked. Missing and externally managed CLIs are left alone.
* Host CLI replacement waits for closing ACP sessions and existing CLI users of that engine. New turns, model queries, auth checks, login, quota and version probes resolve the binary again after verification or quarantine. Before running the update command, the daemon saves the invocation path and previous generation in `adapters/pending-<engine>.json`. After an interruption, startup verifies any changed generation and quarantines invalid signatures in `quarantine.json` before clearing the pending record.
* For Claude and Codex, `AdapterBinaryUpdater` fetches platform archives from the official npm registry over HTTPS in the background without running install scripts. Atomic replacement of `adapters/<engine>/current.json` requires SHA-512 verification, safe extraction, platform checks (Apple-anchored Developer ID Application signature on macOS, Team ID, timestamp and Hardened Runtime, Windows Authenticode, Linux provenance metadata when published), a successful native `--version` probe in an isolated working directory, and a successful bundled ACP `initialize`. The current, previous healthy and leased generations are retained. GC keeps the version and SHA-256 of quarantined releases, removes their files once leases expire, and clears staging directories at least one hour old.
* Only binary startup failures while a turn is `requested` trigger quarantine and one bundled startup attempt. Authentication, quota and network failures are excluded. Never automatically resend `session/prompt` after dispatch.

### 1.3 Seven ordered startup recovery steps
1. Acquire `flock(server.lock, LOCK_EX | LOCK_NB)`. On failure assume another instance and exit immediately.
2. **Reap** leftover groups matching `processes` records by `(pid, pgid, start_time)` against the OS process table. Environment scans additionally require the same `ANYPROJECTS_PROCESS_SCOPE` and valid `ANYPROJECTS_THREAD_ID`. Recheck PID, group and start time immediately before signaling. Legacy processes require a DB match because thread ID alone cannot prove ownership.
3. **Clean Git locks and sweep Media CAS** — Run `git worktree prune` in connected repositories of visible projects and remove stale `index.lock` in managed Worktrees without live processes. Skip archived and trashed projects until the next startup after restoration. Remove leftover `<dataDir>/media/staging/*.tmp`, orphan CAS files unreferenced by `media_artifacts` (`availability = 'available'`) and stale `media-cache`.
4. **Finalize interruptions** — For `turns.status IN ('dispatched', 'streaming')` **never resend**. Emit `TurnInterrupted`. Promote partial `journal.db` text into `main.db` as `MessageInterrupted` events and empty `journal.db`.
5. **Expire permissions** — Transition all `permissions.status = 'pending'` to `PermissionExpired`.
6. **Crash-loop protection** — After at least three crashes in five minutes enter **Safe Mode**, disable automatic Outbox and Subscriptions execution and display a warning to prevent quota depletion. Normally resume only unfinished Outbox work with `idempotency_class = 'idempotent'`.
7. Listen on `mcp.sock` (mode `0600`), `127.0.0.1:<port>` and, after shutdown handlers are registered, `control.sock` (mode `0600`).

### 1.4 Graceful shutdown order
1. Reject new external commands and destroy all active HTTP media streams including `206 Partial Content` to prevent indefinite `httpServer.close()` waits.
2. Send `session/cancel` to all active ACP sessions and answer every pending `request_permission` with `{ outcome: "cancelled" }` to prevent agent hangs.
3. Flush `journal.db` one last time and record interruptions.
4. Send `SIGTERM` to each group, close the lifeline pipe and release `flock`.

---

### 1.5 Updates and operational logs

Automatic local updates wait for ready or connecting remote hosts only when Electron must relaunch. For a stale daemon alone, check local drafts before starting and again before reloading. Keep the renderer intact if drafts are unsaved or their state is unknown. Show the deferral reason in the tray and settings. Log deferrals only when the candidate or reason changes.

Write startup, drain start and cancellation, and shutdown start and completion to stdout and `logs/daemon.jsonl` (0600, 5 MiB, two older generations). Record the signal or `control.sock` request as the shutdown reason. A missing or replaced local folder raises `LocalFolderUnavailableError` without penalizing the engine. ACP timeout details include milliseconds since last activity and total elapsed milliseconds. Coordinator `wall_clock_exceeded` distinguishes `idle_90s` from `hard_cap_240s`.

## 2. Pure Orchestrator and three-tier persistence

### 2.1 Single command queue and Pure Orchestrator
* Four sources submit commands — WebSocket UI, built-in MCP bridge (Coordinator/Worker tools), ACP runtime (turn completion, permission requests) and Subscription Watcher.
* Serialize all through one queue and evaluate via the pure I/O-free function `decide(state, command) -> { events, outboxEffects }`.
* `EventSink` atomically commits **`event_log` append, all projection updates, `outbox` insertion and `command_receipts` recording** in one SQLite transaction.
* **Separate SQLite connections** — Keep synchronous `better-sqlite3` reads from blocking ACP stdio by separating one writer from a read-only connection for heavy snapshots and history (Worker Thread if necessary).

### 2.2 Three stream tiers

| Tier | Storage | Contents | Lifecycle |
| :--- | :--- | :--- | :--- |
| **Durable** | `main.db` (`event_log` + `blobs`) | `TurnStarted/Ended/Interrupted`, `MessageStarted`, `MessageCompleted`, ToolCall boundaries, permission requests and resolutions, Thread/Task/Context/Media metadata changes | Permanent with `event_version` and upcasters for compatibility. Store text tool outputs and verification logs over 64 KB in SHA-256-addressed `blobs`. Store image, video and audio binaries outside SQLite in `<dataDir>/media/` CAS. |
| **Journal** | `journal.db` (`inflight_messages`) | Accumulated `text` of active assistant and thought messages | UPSERT one row per message every 250–500 ms. DELETE after committing completion (`MessageCompleted`). |
| **Ephemeral** | `apps/server` memory buffer | UTF-16 offset streams and running tool progress | Pull-flush to subscribed WebSocket clients using `sentOff[mid]`. |

---

### Recording and executing a privileged request once

DB v20 stores the request, status and bounded output summaries per operation in `privileged_commands`. The seven `PrivilegedCommand` event suffixes are Requested, Resolved, Started, Finished, Cancelled, Expired and Interrupted. Passwords, output summaries and in-memory phases stay out of `event_log`. Allow one unfinished operation per thread, eight pending approvals per host and one approved or executing operation per host.

Recheck authorization, trust, working directory and mutable inputs after approval. Only the first successful commit of `StartPrivilegedCommand` lets the daemon pass the argument array to `/usr/bin/sudo -k -A --`. Ignore stdin, bypass the Outbox and never replay on restart. Only an authenticated askpass connection to the dedicated 0600 UDS triggers input. A separate `SecretInputBroker` consumes 1–1,023 UTF-8 bytes once and preserves surrounding spaces. Cancellation closes the connection and waits for exit.

Isolation between processes with the same UID and complete erasure of JS strings, compression buffers, pipes and swap are not guaranteed. The owner still needs to check an incorrect real password and askpass startup from the distributed `.app` on hardware.

## 3. SQLite schema (DDL)

### 3.1 `main.db` (event log, Outbox and projections)

#### Chat membership and migration

- Store standalone conversations with `threads.role = 'chat'` and `project_id IS NULL`. Reserve `@chats` for events and subscriptions without creating a Project row. Chat `repoId` is always `null`. Create `<dataDir>/chats/<threadId>/workspace` on first use and keep it fixed across membership changes.
- `StartChat` stores `ThreadCreated`, first regular turn, message, Outbox and command receipt together. Prompt delivery remains at most once.
- `MoveChat` checks source, revision and execution state. Record `ProjectCreated` first if necessary and commit source `ChatLeft` and destination `ChatMoved` together. Keep thread ID and previous events. Full rebuilds involving membership replay all subscriptions in `seq` order. Invalidate the old session on move and store the next timeline number as `chat_context_start` on leaving a Project.
- On older DBs rebuild `threads` after startup locking and interruption handling and validate foreign keys before commit. `MainChatMigrated` converts a Coordinator with history to a Chat with the same ID. Create a management Coordinator inheriting Inbox, Worktrees, side tasks and scheduled launch targets. Existing forks retain original conversation IDs and history bounds. Leave empty Coordinators unchanged. Never copy legacy Project files or repositories into Chat folders.

#### Chat and project visibility

- `ManageLibraryItem` validates target type, membership, operation and `expectedVersion` and records `LibraryItemChanged`. Update name, state, timestamp and version atomically. Existing rows start `active` at version zero. Preserve `threads.status` for execution state.
- On project deletion with `chats: "keep"` include `ChatLeft` and `ChatMoved` per Chat in the same commit. With `chats: "trash"` or archive retain membership and use parent visibility. Restore to `active`.
- Trash expires at server time `library_changed_at + 30 × 24 hours`. Deny listing and restoration thereafter. Logical deletion retains events and projections, leaves repository registrations and Git refs unchanged and emits no Worktree removal Outbox effect.
- Before hiding, check active turns, pending permissions, handoffs, Worker launches and ongoing Worktree operations. Close sessions and suspend reminders, autonomous Inbox wakes and external subscriptions while hidden.

#### Project repository bindings

- `ProjectCreated` accepts v1 with an initial connection and v2 with `repository = null`. `RepositoryAttached`, `RepositoryDetached` and `PrimaryRepositoryChanged` store the connection, resulting primary ID and switching Coordinator ID.
- DB v26 adds `shared_write` and `additional_write_repo_ids_json` in place. Each turn locks the unique canonical paths of its primary, additional and shared folders in lexicographic order after checking attachment and checkout identity. It releases all locks on completion or interruption. Mid-turn grants apply at the next request. Busy folders still require approval.
- List only `project_repositories.attached = 1`. Exactly one primary exists if connected, otherwise none. On primary removal select the lowest remaining ID. Detached rows preserve Worktree, PR and history references.
- At attachment hash real paths, device numbers, inodes and creation times for checkout and Git directory into `checkout_identity`. Reuse old IDs and reevaluate pending handoffs only when both real path and stored identity match within the Project. Keep legacy identities NULL without inferring history from current link targets.
- Worker `ThreadCreated` v2 records the target ID in `thread.repoId` or `null` for Git-free work. Omit it for Coordinators. When adding `threads.repo_id` backfill existing Workers in that transaction from Worktree target then historical primary. Never overwrite Git-free Workers on later startups. Record `requires_worktree` where isolation is mandatory and stop execution if creation fails.
- Block disconnection during Worktree creation or removal. Arena stores one connection in `repo_id` and checks winner and Worktree targets before adoption. A primary change ends the previous Coordinator session and clears latest Git checkpoint and Worktree associations. Preserve conversation, Shared Context, Worker assignments and disk files. Restore history only from checkpoints in the target repository.
- On first use create Git-free `<dataDir>/projects/<projectId>/workspace` (Coordinator) or `<dataDir>/projects/<projectId>/workers/<threadId>` (Worker). Skip Git Outbox, checkpoints, conflict detection and PR creation.

```sql
-- 1. Event Sourcing & Outbox Core
CREATE TABLE command_receipts (
  command_id TEXT PRIMARY KEY,
  command_type TEXT NOT NULL,
  result_seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  project_id TEXT NOT NULL,
  repo_id TEXT,
  aggregate_kind TEXT NOT NULL, -- 'project' | 'thread' | 'turn' | 'task' | 'context'
  aggregate_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL DEFAULT 1,
  command_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_event_log_project_seq ON event_log(project_id, seq);

CREATE TABLE blobs (
  sha256 TEXT PRIMARY KEY,
  byte_length INTEGER NOT NULL,
  mime_type TEXT NOT NULL,
  content BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  effect_type TEXT NOT NULL, -- 'CREATE_WORKTREE' | 'REMOVE_WORKTREE' | 'START_TURN' | 'RUN_MERGE_TREE'
  idempotency_class TEXT NOT NULL CHECK (idempotency_class IN ('idempotent', 'at-most-once')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'done', 'failed', 'abandoned')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_outbox_pending ON outbox(status, created_seq);

-- 2. Projects & Multi-Repository Projections
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  default_coordinator_engine TEXT NOT NULL,
  default_worker_engine TEXT NOT NULL,
  auto_failover_enabled INTEGER NOT NULL DEFAULT 0,
  permission_mode TEXT NOT NULL DEFAULT 'standard' CHECK (permission_mode IN ('standard','auto_worktree','auto_trusted')),
  max_concurrent_workers INTEGER NOT NULL DEFAULT 4,
  max_autonomous_turns INTEGER NOT NULL DEFAULT 0,
  worktree_setup_script TEXT,
  worktree_copy_paths TEXT NOT NULL DEFAULT '[]',
  routing_preset TEXT NOT NULL DEFAULT 'balanced',
  require_independent_review INTEGER NOT NULL DEFAULT 1,
  slot_profile_overrides_json TEXT, -- Mirror for older clients (built-in profile IDs only)
  slot_route_overrides_json TEXT,   -- Source of truth: per-slot { engine, model, effort, source, onUnavailable, note?, profileId?, updatedAt }
  engine_account_overrides_json TEXT, -- Per-engine pins (default or UUID). Omitted engines follow the host selection
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  library_status TEXT NOT NULL DEFAULT 'active' CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE project_repositories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  root_path TEXT NOT NULL,
  checkout_identity TEXT,
  shared_write INTEGER NOT NULL DEFAULT 0,
  default_base_branch TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 1,
  attached INTEGER NOT NULL DEFAULT 1
);

-- 3. Threads, Worktrees, Engine Sessions & Turns
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  chat_context_start INTEGER NOT NULL DEFAULT 0,
  repo_id TEXT REFERENCES project_repositories(id),
  role TEXT NOT NULL CHECK (role IN ('coordinator', 'worker', 'chat')),
  origin TEXT NOT NULL CHECK (origin IN ('primary', 'spawned', 'btw', 'fork', 'arena')),
  arena_group_id TEXT,
  parent_thread_id TEXT,
  fork_from_seq INTEGER,
  title TEXT NOT NULL,
  preferred_engine TEXT NOT NULL,
  preferred_model TEXT,
  preferred_effort TEXT,
  permission_mode TEXT CHECK (permission_mode IS NULL OR permission_mode IN ('standard','auto_worktree','auto_trusted')),
  status TEXT NOT NULL CHECK (status IN (
    'idle', 'queued', 'running', 'awaiting_permission',
    'reminded', 'needs_input', 'blocked', 'completed', 'failed', 'archived'
  )),
  read_only INTEGER NOT NULL DEFAULT 0,
  additional_write_repo_ids_json TEXT,
  requires_worktree INTEGER NOT NULL DEFAULT 0,
  requires_detached_worktree INTEGER NOT NULL DEFAULT 0,
  routing_json TEXT,
  used_families_json TEXT,
  remind_at INTEGER,
  remind_note TEXT,
  finish_summary TEXT,
  finish_next_steps TEXT,
  latest_checkpoint_summary TEXT,
  latest_checkpoint_ref TEXT,
  conflict_thread_ids_json TEXT NOT NULL DEFAULT '[]',
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  library_status TEXT NOT NULL DEFAULT 'active' CHECK (library_status IN ('active','archived','trashed')),
  library_changed_at INTEGER NOT NULL DEFAULT 0,
  library_version INTEGER NOT NULL DEFAULT 0,
  CHECK (role = 'chat' OR project_id IS NOT NULL)
);

CREATE TABLE thread_worktrees (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  worktree_path TEXT NOT NULL,
  branch_name TEXT, -- NULL for Coordinator detached HEAD worktree
  base_branch TEXT NOT NULL,
  base_remote_ref TEXT,
  base_commit TEXT NOT NULL,
  PRIMARY KEY (thread_id, repo_id)
);

CREATE TABLE engine_sessions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine TEXT NOT NULL,
  model TEXT,
  account_id TEXT NOT NULL DEFAULT 'default', -- Account used to launch ACP
  acp_session_id TEXT,
  generation INTEGER NOT NULL,
  synced_through_seq INTEGER NOT NULL DEFAULT 0,
  contract_version_injected INTEGER,
  context_version_injected INTEGER,
  cli_version TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'superseded', 'expired', 'crashed', 'closed')),
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_engine_sessions_gen ON engine_sessions(thread_id, generation);

CREATE TABLE turns (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  engine_session_id TEXT REFERENCES engine_sessions(id),
  trigger_kind TEXT NOT NULL CHECK (trigger_kind IN ('user', 'inbox', 'handover', 'subscription', 'finish_nudge')),
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  status TEXT NOT NULL CHECK (status IN ('requested', 'dispatched', 'streaming', 'completed', 'failed', 'interrupted')),
  ordinal INTEGER,
  preamble_blob_sha256 TEXT REFERENCES blobs(sha256),
  start_checkpoint_ref TEXT,
  end_checkpoint_ref TEXT,
  error_kind TEXT,
  error_detail TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  execution_engine TEXT,
  execution_model TEXT,
  execution_effort TEXT
);

-- 4. Timeline Items & Permissions
CREATE TABLE prompt_attachments (
  id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  thread TEXT NOT NULL,
  meta TEXT NOT NULL,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX idx_attachment_hash ON prompt_attachments(hash);

CREATE TABLE messages (
  id TEXT PRIMARY KEY, -- Client-supplied ULID for user messages, Server ULID for assistant/thought
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'thought')),
  status TEXT NOT NULL CHECK (status IN ('streaming', 'complete', 'interrupted')),
  text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_thread_ord ON messages(thread_id, ordinal);

CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  acp_tool_call_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled')),
  input_summary TEXT NOT NULL,
  output_summary TEXT,
  failure_attribution_json TEXT, -- Added in v22. Existing rows retain NULL for unconfirmed causes.
  output_blob_sha256 TEXT REFERENCES blobs(sha256),
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE permissions (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  turn_id TEXT NOT NULL REFERENCES turns(id),
  engine_generation INTEGER NOT NULL,
  acp_request_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_kind TEXT NOT NULL,
  input_summary TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'cancelled', 'expired')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  origin TEXT,
  subscription_id TEXT,
  escalation_reason_json TEXT -- Added in v25. Older rows stay NULL, meaning no recorded reason.
);

-- 5. Coordinator Durable Inbox
CREATE TABLE coordinator_inbox (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  kind TEXT NOT NULL CHECK (kind IN (
    'user_message', 'worker_finished', 'worker_failed', 'worker_question',
    'btw_spawned', 'btw_finished', 'conflict', 'context_proposal', 'subscription', 'reminder'
  )),
  ref_id TEXT NOT NULL,
  ref_rev INTEGER NOT NULL DEFAULT 0,
  wakes INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'trusted',
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'superseded')),
  delivered_turn_id TEXT REFERENCES turns(id),
  created_seq INTEGER NOT NULL,
  summary TEXT
);
CREATE INDEX idx_inbox_pending ON coordinator_inbox(thread_id, status, created_seq);

-- 6. Shared Task Board & Shared Context
CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  title TEXT NOT NULL,
  assigned_thread_id TEXT REFERENCES threads(id),
  arena_group_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued', 'in_progress', 'review', 'merged', 'cancelled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE task_prs (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  repo_id TEXT NOT NULL REFERENCES project_repositories(id),
  pr_url TEXT NOT NULL,
  PRIMARY KEY (task_id, repo_id)
);

CREATE TABLE shared_context_docs (
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('goal', 'architecture', 'decisions', 'discoveries')),
  version INTEGER NOT NULL DEFAULT 1,
  sections_json TEXT NOT NULL DEFAULT '[]', -- [{ sectionId, heading, body }] for goal/architecture
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, doc_name)
);

CREATE TABLE shared_context_entries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  doc_name TEXT NOT NULL CHECK (doc_name IN ('decisions', 'discoveries')),
  author_role TEXT NOT NULL,
  source_thread_id TEXT,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  version_added INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE shared_context_proposals (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  target_doc TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  created_at INTEGER NOT NULL
);

-- 7. Subscriptions, Remote Device Pairing & Subprocess Reaper Tracking
CREATE TABLE subscriptions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('github_pr', 'github_ci', 'slack', 'cron')),
  config_json TEXT NOT NULL,
  cursor_state_json TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  trust_level TEXT NOT NULL DEFAULT 'untrusted' CHECK (trust_level IN ('trusted', 'untrusted')),
  last_triggered_at INTEGER,
  last_error TEXT,
  dedupe_accepted_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_subscriptions_project ON subscriptions(project_id);

CREATE TABLE subscription_trigger_dedupe (
  subscription_id TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  inbox_item_id TEXT NOT NULL,
  triggered_at INTEGER NOT NULL,
  event_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (subscription_id, dedupe_key)
);

CREATE TABLE device_tokens (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('supervisor', 'full')),
  token_hash TEXT NOT NULL UNIQUE, -- SHA-256 hex only, never persist plaintext tokens
  token_prefix TEXT NOT NULL,
  auth_method TEXT NOT NULL DEFAULT 'token' CHECK (auth_method IN ('token', 'e2ee_key')),
  public_key TEXT,
  public_key_fingerprint TEXT,
  route_hint_key_hex TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  last_used_at INTEGER,
  revoked_at INTEGER
);

CREATE TABLE device_push_subscriptions (
  device_id TEXT PRIMARY KEY REFERENCES device_tokens(id),
  platform TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  push_token TEXT NOT NULL,
  privacy_mode TEXT NOT NULL DEFAULT 'summary' CHECK (privacy_mode IN ('summary', 'redacted')),
  filter_json TEXT NOT NULL,
  relay_url TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE companion_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lan_enabled INTEGER NOT NULL DEFAULT 0,
  tailscale_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_enabled INTEGER NOT NULL DEFAULT 0,
  cloudflared_mode_json TEXT NOT NULL DEFAULT '{"kind":"quick"}',
  sleep_policy TEXT NOT NULL DEFAULT 'ac_only' CHECK (sleep_policy IN ('ac_only', 'always', 'off')),
  updated_at INTEGER NOT NULL
);

CREATE TABLE processes (
  pid INTEGER PRIMARY KEY,
  pgid INTEGER NOT NULL,
  start_time TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  engine TEXT NOT NULL,
  recorded_at INTEGER NOT NULL
);

-- 8. Phase 4: Arenas, Engine Circuit Breakers, Failover Suggestions & /btw Chips
CREATE TABLE arenas (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  repo_id TEXT REFERENCES project_repositories(id),
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  context_version INTEGER NOT NULL,
  context_snapshot_sha256 TEXT,
  source_thread_id TEXT NOT NULL,
  source_seq INTEGER NOT NULL,
  engines_json TEXT NOT NULL,
  worker_thread_ids_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('running', 'ready', 'adopted', 'discarded')),
  winner_thread_id TEXT,
  dedup_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE engine_circuits (
  engine TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('closed', 'open', 'half_open')),
  consecutive_quota_errors INTEGER NOT NULL DEFAULT 0,
  opened_at INTEGER,
  cooldown_until INTEGER,
  last_error TEXT
);

CREATE TABLE failover_suggestions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  failed_engine TEXT NOT NULL,
  suggested_engine TEXT,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'dismissed')),
  trust_level TEXT CHECK (trust_level IN ('trusted', 'untrusted')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE btw_chips (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  worker_thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  engine TEXT,
  status TEXT,
  ordinal INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_btw_chips_thread_ord ON btw_chips(thread_id, ordinal);

CREATE TABLE pending_worker_launches (
  worker_thread_id TEXT PRIMARY KEY REFERENCES threads(id),
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  base_branch TEXT,
  base_remote_ref TEXT,
  from_commit TEXT,
  reason TEXT NOT NULL CHECK (reason IN ('queued', 'untrusted_approval')),
  permission_id TEXT,
  btw_meta_json TEXT,
  created_at INTEGER NOT NULL
);

-- 11. Media Artifacts Metadata (Binary bytes live in <dataDir>/media/<ab>/<sha256>)
CREATE TABLE media_artifacts (
  id TEXT PRIMARY KEY,                                  -- ULID
  project_id TEXT REFERENCES projects(id),              -- NULL for unfiled @chats
  repo_id TEXT REFERENCES project_repositories(id),
  thread_id TEXT NOT NULL REFERENCES threads(id),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('turn', 'repository_verification', 'workspace_verification')),
  source_id TEXT NOT NULL,                              -- turn_id or verification run_id
  command_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
  relative_path TEXT NOT NULL,
  label TEXT,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  width INTEGER,
  height INTEGER,
  duration_ms INTEGER,
  trust_level TEXT NOT NULL CHECK (trust_level IN ('trusted', 'untrusted')),
  availability TEXT NOT NULL DEFAULT 'available' CHECK (availability IN ('available', 'evicted')),
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_media_artifacts_thread_created ON media_artifacts(thread_id, created_at DESC);
CREATE INDEX idx_media_artifacts_source ON media_artifacts(source_kind, source_id, created_at ASC);
CREATE INDEX idx_media_artifacts_sha256_avail ON media_artifacts(sha256, availability);
```

New tool output blobs are capped at 256 KiB. Oversized output stores the original byte count and SHA-256 with the head and tail in JSON. Verification logs, preambles and Arena snapshots are exempt. More than seven days after the last archived update or upon trash expiry of the thread, its current Project or its Arena, clear up to 500 output references per batch if no turn is active. Keep summaries and events. History and forks omit missing blob references. Shared blobs remain protected. New databases enable incremental reclamation. Only databases in incremental mode reclaim up to 128 pages per idle tick.

Archiving closes active sessions. Idle disposal preserves them for resumption. After any required checkpoint succeeds, remove only inactive, unregistered residual Worktree directories under the managed root. Use the configured `worktreesRoot`. After confirming the directory is unregistered, allow removal only if its direct `.git` entry is absent. Even a regular file can point to another repository.

#### Routing outcomes by model

DB v24 adds `actual_model`, `actual_effort` (both `TEXT`, `NULL` when unknown) and `review_reject_count` (`INTEGER NOT NULL DEFAULT 0`) to `routing_outcomes`. The table is not rebuilt. Existing rows and older `RoutingOutcomeRecorded` events without these fields read as an unknown model with zero rejections.

DB v24 also adds the route that ran each turn to `turns`: `execution_engine`, `execution_model` and `execution_effort` (all `TEXT`). `TurnRequested` records the thread settings, and `TurnDispatched` replaces them with the values of the actual session. Later engine switches do not change them. Existing rows and older events without a route stay `NULL`.

* `actual_model` records the model used in the latest completed reply of the verified turn, or of the whole thread when the turn is unknown. If that reply has no resolved model, or its model family does not match the engine, use the turn's `execution_model`. Antigravity can run models from several providers, so its reply model is recorded as is, whatever its family.
* `family` is derived from `actual_model`. For example, `claude-opus-5-6` running on Antigravity is recorded as `anthropic`. When the model is unknown, derive it from `engine`.
* `engine` and `actual_effort` come from the turn's `execution_engine` and `execution_effort`. Switching engines during verification still records the engine that did the work.
* When the turn has no recorded route, `engine` is the thread's current engine, and the model and effort come from routing, then from the thread. The routing values are not used if the routing engine differs from the current one.
* `review_reject_count` counts distinct rejected trees. Later rejections also update the latest verification row.
* A `source=review` row stores the first result, final verdict and target tree per Worker and cycle. Repairs and re-reviews update the same row. A new instruction after approval starts the next cycle. Both verification results remain `NULL`. Verification rates and recommendations use verification rows, including legacy records. Archiving alone creates no outcome.

The outcome score loses 0.08 per rejection, up to three. When a profile has outcomes from several models, recommendations use only those of the model that last ran on the profile's own engine. Outcomes handed over to another engine count neither as samples nor toward the latest model, even when the same model ran there. Outcomes with the same timestamp are ordered by descending ID. Right after the model behind the current profile changes, no recommendation is made until enough samples accumulate.

A recommendation decision records the latest model of both compared profiles as `currentActualModel` and `recommendedActualModel` (`null` when there is no record). When a new outcome changes either one, pending recommendations for the same project and slot become `superseded`. Applying a recommendation whose models no longer match fails with `INVALID_STATE`; dismissing it is allowed. Older recommendations without these fields are compared as an unknown model.

Light errands are recorded with `slot` set to `chore` and never count toward `implement` or `implement_hard`.
Track UI work under `visual` and performance work under `perf`. A fallback to an implementation profile within `perf` still counts toward the `perf` slot.

#### Project work requests and human prompts

In schema v28, `work_requests` (keyed by `id`) and `coordinator_prompt_intakes` (keyed by `user_message_id`) store `project_id` and `data_json`. Both have a Project index. The v1 events `WorkRequestUpserted` and `CoordinatorPromptIntakeUpserted` commit in the same transaction as the originating operation. Existing events need no conversion. A human `SendPrompt` to the Coordinator records a turn and message ID. An explicit `targetWorkRequestId` links the prompt, reopens that request if necessary and clears its reply wait. Other prompts remain `unrouted` until linked or classified as `chat_only`. Background notifications create no intake.

Linking an unrouted prompt later clears the request’s reply wait if the prompt arrived after the wait began. For identical timestamps, compare the ordinal of the turn that set the wait (`requestedInTurnId`) with the prompt turn’s ordinal when both belong to the same thread. Keep the wait if the order is unknown.

Each request has a title, origin and report references, Worker, plan and Arena IDs, waits, a remaining step (`next`), revision and timestamps. The title and non-null step each fit on one line of 1–160 characters. Only `closure` records completion. It holds the time, actor, optional summary and last human message ID. A PR wait follows both the subscription and its run. Rearming the same repository and PR number replaces the generation on every open request waiting for it.

Project snapshots expose `workRequests` by ID. A `workRequest.upserted` delta also covers changes in related facts. The server derives `derivedStatus`, `statusReason`, `subStatus`, `canClose`, `closeBlockers` and `closedSinceLastUserPrompt` from the same facts for both paths. The first matching row wins.

| Status | Condition |
| --- | --- |
| `closed` | A closure is present. |
| `waiting_on_user` | Approval, a blocking decision, Compare selection, a reply or a stopped Worker needs attention. A failed or interrupted Coordinator turn with no automatic continuation is `stopped`. |
| `running` | Related work, verification, a plan node or a Coordinator turn is active, or a pending notification will wake the Coordinator. |
| `waiting` | A PR watch, a queued Worker, a reminder or the next step remains. |

When a Worker is `blocked`, `failed` or `needs_input`, the request stays `running` while its wake-up notification is pending (`pending` with `wakes`) and while the receiving Coordinator turn processes it. If the issue remains after processing, the request becomes `waiting_on_user`. An automatically generated individual question still blocks closure during processing. Separate approvals and explicit human decisions take precedence.

An `IntegrationTrain` linked by plan ID or member Worker and a `WorkspaceVerificationRun` for a linked Worker, including one assigned to a plan node, count as active verification while queued or running and block closure. Match an adoption decision to its `IntegrationTrain` by `sourceRefId`. Pending adoption decisions and verification approvals set `waiting_on_user` and block closure.

Both actors must resolve active or queued work, verification, active watches, pending permissions, privileged operations, elicitations, decisions and running or unselected Arenas before closing. Even after a Worker reports `finish`, any linked Worker turn in `requested`, `dispatched` or `streaming` blocks closure. The same rule applies to snapshots with limited history. `canClose` describes the user action. The Coordinator must also clear `next`. Local and full clients can send `CloseWorkRequest` or `ReopenWorkRequest` with `projectId` and `workRequestId`. Supervisor clients cannot. A manual close preserves the step. A rejected close returns concrete `closeBlockers`.

A current one-shot GitHub poll that observes `MERGED` records `PullRequestMerged` v1 for matching Worker PR URLs in the same Project, even when state changes do not trigger notifications. Archiving uses this fact or a trusted explicit outcome to mark the Task as merged. Local branch preservation still follows local adoption.

### 3.2 `journal.db` (temporary in-flight streams)

```sql
CREATE TABLE inflight_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  text TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

---

## 4. Invisible Git Checkpoint Refs and conflict detection

1. **Non-destructive temporary index snapshots**
   * At turn start and end copy or initialize the current index in OS temporary file `TMP_INDEX`. Use `GIT_INDEX_FILE=$TMP_INDEX git add -A && GIT_INDEX_FILE=$TMP_INDEX git write-tree` with the temporary index for both commands to obtain a tree SHA including all untracked and uncommitted changes.
   * Create the object with `git commit-tree <tree> -p <HEAD>`, record it with `git update-ref refs/anyprojects/checkpoints/<threadId>/<turnId> <commit>` and remove `TMP_INDEX`. Leave the user's Worktree and real `.git/index` untouched.
2. **Exclusive shared `.git` access**
   * Serialize `worktree add/remove`, `branch` creation, `update-ref`, `fetch` and `gc` under a **`repoId`-scoped `Semaphore(1)`**.
   * Set `git config gc.auto 0` on managed repositories and run app-controlled maintenance only while all threads are `idle`.
   * Name Worktree branches `ap/<slug>-<shortThreadId>` to avoid Arena collisions.
3. **Efficient conflict detection including uncommitted changes**
   * When a Worker turn creates `end_checkpoint_ref` compute and cache the changed file set `F_i` in memory with `git diff --name-only <base_commit>...<end_checkpoint_ref>`.
   * Among active and review-pending Workers `j`, only for pairs with `F_i ∩ F_j ≠ ∅` run `git merge-tree --write-tree <checkpoint_i> <checkpoint_j>`. On nonzero exit extract conflicting files and emit `ConflictDetected`.

---

For Git `reviewOf`, require an idle target and resolve its worktree or checkpoint before dispatch. Capture outstanding edits and store the immutable commit and tree IDs in routing metadata. Repeat resolution on queue promotion, including after recovery. Never substitute the base branch. At Coordinator turn boundaries, refresh the clean managed detached worktree under the repository lock, preferring the local origin tracking ref over the local branch.

## 5. `coordinator_inbox` and Turn Scheduler

| Coordinator state | Incoming event | Scheduler action |
| :--- | :--- | :--- |
| `idle` | `wakes = 0` notification such as `/btw` | Store as `pending` without starting a turn. |
| `idle` | `wakes = 1` Worker / System notice | Debounce for 500 ms from first receipt (up to 10 seconds for ordinary Worker completions while implementation siblings run, flushing when the last stops) and batch only trusted items when a trusted item wakes. External untrusted items go to isolated triage. The primary Coordinator receives no external pointers. Collapse consecutive matching `ref_id` notices to the latest `ref_rev`. |
| `idle` | User message | Immediately merge only `trusted` `pending` items without debounce. Keep untrusted items pending. |
| `running` (`trigger_kind != 'user'`) | User message | Issue `session/cancel` and return all in-delivery Inbox items to `pending`. Immediately start a combined prompt with only `trusted` `pending` items and the user message last, explicitly instructing the agent to answer it first. Keep untrusted items pending. Queue without starting if the daemon enters drain while waiting. |
| `running` (`trigger_kind == 'user'`) | User message | Persist one prompt, acknowledge immediately and dispatch only after normal completion. |
| `running` (any) | Worker / System notice | Queue as `pending`. During this turn piggyback pointer summaries in `_pendingNotifications` on any Coordinator MCP JSON response for immediate awareness. |

### Runaway protection
* `projects.max_autonomous_turns` (`maxAutonomousTurns`) defaults to `0` (unlimited). Project Settings allows an optional cap of 1–100 turns. When consecutive `inbox` and `subscription` turns without user input reach the cap, automatic starts pause and the UI asks for confirmation to continue.
* When `running` Workers reach `projects.max_concurrent_workers` (default 4), hold new `spawn_worker` / `/btw` with `status = 'queued'` and launch from Outbox as slots open.

## 6. Arena preview delivery

`WsGateway` accepts Arena IDs from authenticated subscribers and rechecks Workers, repositories and Worktrees against running or selection-pending comparisons in the current project. Never accept paths or startup commands from clients.

* For remote connections including mobile, verify with `openVerifiedFile` and return HTML as `srcdoc`, image/video/audio/3D models as `dataUrl`, and Markdown/Mermaid diagrams/CSV-TSV tables/structured data as UTF-8 verified `text` over the existing WebSocket. Inline relative CSS, JS, images, `<video>`, `<audio>`, and `<source>` assets and block external traffic with CSP (including `media-src data: blob:`). Enforce 2 MiB per candidate (512 KiB for text previews, 256 KiB for Mermaid diagrams) and 6 MiB per response, returning `too-large` on overflow. Open no additional ports. The following HTTP serving rules apply locally only.

* Locally allow one `ArenaPreviewSession` per connection. Bind a dynamic port on 127.0.0.1 with a random 128-bit `<hex>.localhost` per candidate only when HTTP-served artifacts (HTML, images, video, audio, or 3D models) are discovered (returning text-only or unavailable results directly without opening a port). Dispose on subscription change, replacement, release, comparison end, Worktree change, disconnect or shutdown. Exclude URLs from events, SQLite, Outbox and projections.
* Discovery order: (1) dedicated HTML and static builds (`preview.html`, `preview/index.html`, and `index.html` under `dist/`, `build/`, `out/`, `storybook-static/`, `apps/web/dist/`, `web/dist/`), (2) images/SVG (`preview.{png,webp,jpg,jpeg,gif,avif,svg}` and `preview/` equivalents), (3) video (`preview.{mp4,webm,mov}` and `preview/`), (4) audio (`preview.{mp3,wav,flac,ogg,opus,m4a,aac,aiff,aif,weba}` and `preview/`), (5) 3D models (`preview.{glb,gltf}` and `preview/`; `.glb` validates `glTF` magic bytes and `.gltf` validates a UTF-8 JSON object), (6) Mermaid diagrams (`preview.{mmd,mermaid}`, `preview/{preview,diagram}.mmd`), (7) Markdown (`preview.md`, `preview/{index,README}.md`), (8) tables (`preview.{csv,tsv}` and `preview/`), (9) structured data/text (`preview.{json,yaml,yml,toml,xml,sql,txt}` and `preview/`), and (10) root `index.html`. Skip unbuilt HTML sources and text files containing NUL bytes or invalid UTF-8. The server defines [entry points, allowed extensions, and asset restrictions](../../apps/server/src/ws/arena-preview.ts#L12-L179) and [checks each requested path](../../apps/server/src/ws/arena-preview.ts#L472-L486).
* Accept GET and HEAD only for allowed Hosts. Check canonical path, type, links and size. Exclude hidden paths, `node_modules`, symlinks and hard links. Non-HTML responses advertise `Accept-Ranges: bytes` and support single-range HTTP `Range` (`206 Partial Content` / `416` for invalid ranges) streamed from the verified `FileHandle` after `If-None-Match` (`304`) checks. Limits: HTML 2 MiB, text previews 512 KiB (Mermaid diagrams 256 KiB), video/audio 100 MiB, `.glb` 32 MiB, and general static assets 12 MiB. Apply root asset restrictions to block `package.json` and source files. Allow sibling `.bin` and image textures for `.gltf` only.
* HTTP CSP and iframe sandbox restrict scripts. HTML responses use `sandbox allow-scripts` with same-origin `media-src`/`img-src`/`connect-src`, while non-HTML responses (SVG, media, etc.) enforce scriptless `sandbox` + `default-src 'none'`. Non-HTML preview kinds render directly in SolidJS DOM components (with lazy-loaded Three.js for 3D) without `<iframe>`. Manually selected local apps bypass this server and retain iframe restrictions.

---

## 7. Media Artifact CAS and delivery

Preserve and serve Worker media and independent verification screenshots and recordings (e.g. Playwright) beyond Verification Sandbox or Worktree cleanup. Keep file validation, hashing, space reservation and conversion in Runtime / Effect. Pass only pure metadata events (`MediaArtifactsRecorded` / `MediaArtifactsEvicted`) to the Orchestrator.

1. **Single-`fd` ingestion against TOCTOU, hard links and confused deputy risks**
   * Canonicalize the root (Worktree / Workspace / `realWorkspaceDir`). Never follow symlink directories. Limit depth to 8, entries to 2,000 and scan time to five seconds.
   * Require the `openVerifiedArtifact` procedure shared with [arena-preview.ts](../../apps/server/src/ws/arena-preview.ts#L488-L511). Before `open` require `realpath` equality. Use `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and `handle.stat()` to enforce regular files, size and `nlink === 1`. Recheck `lstat` and `dev / ino` and repeat `realpath` after `open`.
   * Never `open` again by path. Stream once from the same verified `FileHandle`, checking **MIME via magic bytes**, dimensions (maximum `64 MP`), computing SHA-256 and writing `<dataDir>/media/staging/<ulid>.tmp` (`0600`). Discard on `stat.size` mismatch.
   * **v1 MIME allowlist** — Images `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif` (15 MiB each), video `video/mp4`, `video/webm`, `video/quicktime` (100 MiB each), audio `audio/mpeg`, `audio/wav` (RIFF/RF64), `audio/ogg` (Ogg/Opus), `audio/mp4`, `audio/flac`, `audio/aac` (ADTS/ADIF), `audio/aiff` (AIFF/AIFC), `audio/webm` (`.weba`) (100 MiB each). HTTP CSP cannot protect `blob:` URLs so exclude **`image/svg+xml`** and retain text diffs and scriptless `<img>` data-URL previews. Limit each turn or verification run to 20 items and 250 MiB combined.
   * Direct file previews (`direct-file-preview.ts`) resolve repositories and Worktrees plus `<dataDir>/workspaces/<projectId>/<threadId>`, `<dataDir>/chats/<threadId>/workspace`, and `<dataDir>/projects/<projectId>/{workspace,workers/<threadId>}` after verifying thread ownership, visibility, and `resolveThreadTrustLevel` (`untrusted` propagation), failing closed for missing, hidden, or cross-project slots.
2. **CAS transitions, reservation and GC**
   * Hold an in-memory lease per `sha256` through `fsync` and atomic publication to `<dataDir>/media/<sha256[0..2]>/<sha256>` via `rename` (file `0600`, parent `0700`). Release after recording in `event_log` and `media_artifacts` (`staging -> published -> referenced -> evicted`).
   * Reserve ahead to enforce the total cap (default **5 GiB** including derived cache) and **2 GiB** free-space floor. Evict oldest videos without leases or active streams first. Commit `MediaArtifactsEvicted` with `availability = 'evicted'` before `unlink`. Immediately before deletion under the same lock verify zero remaining `availability = 'available'` references.
   * For `Changes` binary image/video comparisons leave `event_log` and `media_artifacts` untouched. Resolve the Git snapshot at diff time (`baseCommit` and `diffTargetRef` / `liveSnapshot.treeSha`), bind `beforeBlobOid` / `afterBlobOid` to short-lived internal in-memory capabilities, check `git cat-file -s` and stream directly from `git cat-file blob <oid>`.
3. **Enforced transport separation (direct HTTP `Range` and `ap-e2ee-v1` chunks)**
   * At WS registration store immutable `deliveryTransport: "local" | "direct_remote" | "e2ee"`. **Always deny `deliveryTransport === "e2ee"` clients `media.issueTicket` for plain HTTP tickets on the server.**
   * **Direct HTTP (`local` / `direct_remote`)** — At the start of `WsGateway` route only `GET` / `HEAD /media/:targetId` ahead of `authenticateRequest`. Verify five-minute HMAC tickets in constant time using a fresh 256-bit key per boot (`principal: { kind: "local", bootEpoch } | { kind: "remote", deviceId }`, `targetKind`, `targetId`, `sha256`, `exp`). Reject `local` tickets unless `classifyConnection(req).kind === "local"` with no proxy headers or non-loopback `Host`. For Electron `file://` construct absolute URLs from the connected WS endpoint origin. Serve one `Range` (`206 Partial Content` or `416` for invalid ranges), rechecking device validity and Project / Chat visibility (`!isHidden`) per request. Track live HTTP streams by `deviceId` and `projectId`. On revocation (`disconnectDevice`), Archive/Trash or daemon exit immediately call `destroy()`. Set `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; img-src 'self'; media-src 'self'; sandbox`, `Referrer-Policy: no-referrer` and `Cache-Control: private, no-store`.
   * **Encrypted chunks (`e2ee`)** — Use `ap-e2ee-v1` with `media.open` / `media.readChunk` / `media.close`. To avoid delaying conversations at the [gateway](../../apps/server/src/ws/gateway.ts#L111) `64 KiB` backpressure threshold, enforce **`24–32 KiB`** raw chunks, one in flight per connection. While `ws.bufferedAmount > 32 KiB` prioritize conversation deltas, permission requests and revocations.
4. **OS-sandboxed on-demand `ffmpeg` conversion for WebM on iOS**
   * Only when iOS `WKWebView` requests `video/webm` with `preferMp4: true`, run `ffmpeg` from the host login PATH under minimal `sandbox-exec` (`(deny network*)`, read only one input CAS file and required system libraries, deny other `<dataDir>` and `$HOME` access, write only to dedicated temporary output) with `process-shim`.
   * Fix arguments to `-nostdin -protocol_whitelist file,pipe -f matroska -map 0:v:0 -map 0:a:0? -dn -sn`. Enforce single-flight per `sha256`, `Semaphore(1)`, two waiting jobs, 60-second timeout, ten-minute playback and 48 MiB output limits. On success publish to `<dataDir>/media-cache/<sha256>.h264.mp4` by atomic `rename`. If `sandbox-exec` or `ffmpeg` is missing return `transcode_unavailable` without an error.

## Chat HTML storage and collection

DB v18 stores `id`, `project_id`, `thread_id`, `turn_id`, `ordinal`, `title`, `byte_length`, `sha256`, `untrusted`, `created_at` in `html_artifacts`. `HtmlArtifactPresented` v1 records metadata only. History, replay and `/fork` restore order and metadata. `MoveChat` updates `project_id` in the same transaction, using `@chats` for unfiled chats. Thread and turn deletion cascade through foreign keys.

DB v19 adds `kind` (existing rows default to `html`), `surface_id`, `revision`, `schema_json` and `submitted_revision` via `ensureColumns`. A partial unique index covers thread, surface and revision when the surface ID is present. Revision assignment, shared limits, schema storage and draft migration share a transaction.

`surface_drafts` uses `(thread_id, surface_id)` as its primary key. Insert with expected version zero. Updates must match both `base_revision` and `draft_version`. A conflict returns `CONFLICT` and the latest draft. Carry only values matching the ID, type and all new constraints, then apply valid defaults. `MoveChat` updates both tables. Events and snapshots exclude HTML, schemas and drafts. The confirmed message follows the usual `MessageStarted` path. `TurnRequested.surfaceSubmission` restores submission status using only the surface ID and revision.

The body lives at `<dataDir>/html-artifacts/<first two digits>/<sha256>` with directory mode `0700` and file mode `0600`. A per-hash lock covers the temporary write, sync, rename and DB commit. Reads reject links and verify length and SHA-256. The five-minute attachment collector checks references under the lock and removes orphaned bodies and temporary files at least an hour old.

## Prompt attachments and collection

DB v15 adds `messages.attachments_json` and `prompt_attachments`. The latter tracks upload ID, project, thread, metadata, hash, size and update time. Sent attachments follow Chat moves. Restore previous messages without attachments. Record metadata only in `TurnRequested.userMessage` and `MessageStarted.item` and preserve it in history rebuilds.

Atomically store bodies at `<dataDir>/attachments/blobs/<first-two-digits>/<sha256>` with mode 0600. Verify hashes on read and repeat if identity, timestamps or size change. Limit registrations to 10,000 and logical size to 2 GiB. On startup and every five minutes collect unreferenced registrations aged at least 24 hours. Keep bodies with surviving same-hash registrations. Allow one read-only copy per registration totaling at most 2 GiB. Collect on registration loss or after 24 hours, deferring age-based cleanup for threads with active turns.

`POST /api/attachments?projectId=…&threadId=…&filename=…&mimeType=…` receives raw files and returns confirmed metadata. GET on the same path uses projectId, threadId and id. Require an existing local token or authenticated full device. Apply nosniff, sandbox CSP and attachment disposition for general files.

## PR review guide storage and diffs

DB v16 adds `pr_review_guides` to `main.db` with primary key `(repo_id, repo_slug, pr_number)`. Check the lowercase host-qualified slug and `project_id`. Store the last successful guide, revision, attempt ID and generation time separately from the current or last failed or interrupted attempt. Only success with a matching `attempt_id` and `attempt_status = 'generating'` replaces the guide. At startup, mark unfinished attempts `interrupted` without resending. Keep guides in their dedicated table and out of `event_log`, Outbox, Journal and thread history.

Check the registered PR against origin and obtain metadata with `gh pr view`. Serialize mutations by the common Git directory and fetch the base and PR head under `refs/anyprojects/review-guides/`. Retry once if the SHAs change. Missing merge bases and unavailable file lists yield `diff_unavailable`. For `mergeBaseSha..headSha`, match the complete `--name-status -z` list to `--numstat -z` counts with identical rename detection. Report differences from `changedFiles` via `countMismatch`.

Compute `outline` from verified refs and omit it from `guide_json`. Fetch the diff before checking engine support so unsupported hosts can still show changed files. Coalesce freshness checks for 60 seconds per PR and compare head SHA, merge base SHA and base branch name. Return `unknown` when verification is unavailable. Limit file patches to paths in the saved guide's revision.

### Background turn attention and wake budgets

The Coordinator may declare silent or briefing with `resolve_turn` during a background turn without ending execution. Completion, failure and interruption events v2 record the final disposition, headline and reason. User turns have a null disposition. Pending approvals and blocking questions force interrupt. Undeclared outcomes, untrusted input, proposals and abnormal termination except user preemption require at least briefing. Legacy events retain absent fields. `turns.attention_json` stores declarations, outcomes and audit data. `coordinator_inbox.trigger_json` stores causes and receipt times.

New Cron schedules default to `onlyWhenChanged`. Omitted values on saved schedules mean false. If the project and Git HEAD digest matches, only the slot advances. GitHub filters self-authored PR comments and CI failures superseded by a newer head on the same branch. Same-cause comments coalesce for 90 seconds and failures for 120 seconds. Successful and running CI runs also establish the latest head. PR openings stay separate from comments. Coalesced items retain links to earlier items. Untrusted events remain pending. Disabled or deleted recurring subscriptions cannot wake the Coordinator. Background Worker continuations and usage reported on interruption count toward the budget.

Subscription wakes allow one concurrent run per project, three per hour and ten per rolling day. Reported uncached usage of 50,000 tokens in a day stops new wakes. Identical causes wait ten minutes. Worker completions, questions and one-shot PR watches are exempt. Two consecutive undeclared completions, failures or interruptions without progress pause the subscription and raise one question. User preemption is ignored. Declared observations that complete without a failed or blocked child count as successful. Two flags in the last 50 background turns propose briefing and apply it only on acceptance. Declining starts a new feedback count.

### Isolated external triage and follow-ups

A hidden read-only Chat row per project holds the turn history for disposable untrusted sessions. The server atomically records dispatch and delivery. Each session uses an empty temporary directory and the verified bundled Claude runner with no tools, MCP servers, capability tokens or project context. An interaction attempt stops the session. Drain or restart interrupts the turn and requeues its items. The server shares the recurring subscription budget and autonomous counter across triage and Coordinator follow-ups. It counts reported uncached input and output tokens. A follow-up preserves the active status and wakes the Coordinator only after it becomes idle.

Each batch accepts up to eight items and 16,000 prompt characters. Event text and templates have separate limits. Coordinator-scheduled reminders count against the background budget even for Worker targets. Human reminders are exempt. Only disable and delete proposals recommend approval.

Triage uses validated references saved on receipt and retains separate excerpts for events sharing a channel. Approval rejects changes to the subscription name, configuration or enabled state since proposal. Polling cursors do not affect approval. Only new cron proposals default to onlyWhenChanged.

A valid ignore verdict counts as an observation. Briefings produce low-risk advisory Decisions. An unavailable runner produces one pending medium-risk advisory per subscription. Requests for action and invalid output require a blocking Decision. Both cards carry untrusted evidence and no recommendation. Owner handoff sends only validated references and the owner's note. External text and model headlines stay out of Coordinator prompts and Shared Context.

With automatic repair disabled, a running plan or a nonblank goal permits one repair per Worker since the last user turn. The existing trust, checkpoint and verification guards still apply. A second failure requires human review. Repair grants no push or merge permission.

## Per-thread next prompt and startup state

Schema v29 adds nullable `queued_prompt_json` and `startup_json` columns to `threads`. Version 1 events `ThreadNextPromptChanged` and `ThreadStartupChanged` clear the projection when their value is null. Archiving or moving to Trash clears both fields.

One ordinary human prompt can wait on a Worker, Chat or Coordinator thread, including a Worker waiting for capacity. An autonomous Coordinator turn still yields to a user message and requeues its Inbox. A prompt starts as `waiting`. Normal completion makes it `ready`. Failure or interruption, including restart recovery, leaves it `held` for manual action. Recheck capacity and writer locks when released. Validate the queue ID, consume it and commit the next `TurnRequested` together in the serialized queue. The Coordinator combines only trusted pending notifications and preserves the reply target at intake. Never retry `session/prompt`.

When automatic dispatch returns `THREAD_BUSY`, keep the reservation `ready`. For other errors, log a warning and move the matching `ready` reservation to `held`. The Coordinator rechecks its pending Inbox. Send now on a held reservation interrupts an autonomous turn, requeues its Inbox and prioritizes the user. Only a `ready` reservation suppresses a Worker’s `finish` reminder.

If worktree creation succeeds but setup exits with a nonzero code, notify the Coordinator, record the exit code and continue launching the Worker. A missing repository, failed worktree creation or failed engine startup stops the launch.

## Forking a finished turn and preparing Worktree files

`ForkThread` accepts either `fromTurnId` or the existing `fromSeq`. For a turn ID, the server checks project and thread ownership and stores the `event_log.seq` of the terminal `TurnCompleted`, `TurnFailed` or `TurnInterrupted` event in `forkFromSeq`. It rejects active turns and missing terminal events. The new Worker restores conversation history through this boundary. For Git, the server looks for the end checkpoint, the start checkpoint, then a checkpoint at or before the boundary. A missing base prevents the fork. The source history, Evidence, ReviewVerdict and WorkRequest remain unchanged.

SQLite `projects.worktree_copy_paths` is the source of truth for `Project.worktreeCopyPaths`. Existing databases gain the column with an empty array by default. The importer reads no configuration or commands from the repository. Trim each line and remove blanks and duplicates. Allow up to 32 relative paths of 256 characters each. Reject absolute paths, control characters, backslashes, colons, empty segments, `.`, `..` and `.git`.

On first setup of a writable Worktree or retry of incomplete setup, record the baseline, copy files, then run any configured script. Record artifact fingerprints even without a script and exclude unchanged artifacts from checkpoints. Read-only Coordinator, review and explore Worktrees receive no copies. Untrusted launches, including approved ones, skip secret paths at every depth, including `.env*`, key files and names containing `secret` or `credential`. Trusted launches can copy a configured `.env.local`.

Merge missing entries into existing real directories and preserve existing files and links. Copy each new file or directory in full to a staging area under the same parent, then publish it atomically with `rename`. Create files exclusively and fall back to regular copies when Copy-on-Write is unavailable. Preserve source directory permissions and grant the owner read, write and execute access. Skip missing sources, special files and Git metadata. Never follow links. Recreate only relative links to copied targets.

Each import is limited to depth 64, 500,000 entries and 120 seconds. Check the deadline between operations. On a limit violation or I/O error, clean up staging, leave setup incomplete and fail the launch. On retry, first remove untracked staging directories left by an interruption, preserve published entries and copy missing entries again.
