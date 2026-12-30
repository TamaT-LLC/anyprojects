English | [日本語](../03-acp-mcp-protocol-spec.md)

# 03. ACP adapters, built-in MCP and prompt composition

## 1. Four-engine capability matrix from live probes

Phase 0 harness (`pnpm probe:acp`) measurements and process launch and control rules. Isolate every engine using **`1 Thread = 1 Dedicated Process`** via `process-shim`.

| Item | Claude Code | OpenAI Codex | Google Antigravity | xAI Grok Build |
| :--- | :--- | :--- | :--- | :--- |
| **Package / CLI** | `@agentclientprotocol/claude-agent-acp` (`v0.117.1`) | `@agentclientprotocol/codex-acp` (`v2.14.0`) | `agy` (`v1.5.27`) | `grok` (`v2.0.5`) |
| **Launch command** | `claude-agent-acp` | `codex-acp` | `agy acp --stdio --process-per-session` | `grok agent --no-leader stdio` |
| **ACP Version** | `1` | `1` | `1` | `1` |
| **`load` / `resume`** | `true` / `true` | `true` / `true` | `true` / `true` | `true` / `true` |
| **`fork`** | `true` | `true` | `true` | **`false`** (always Rehydration) |
| **`additionalDirs`** | `true` | `true` | `true` | **`false`** |
| **`systemPrompt` Cap** | `override` (unused) | `none` | `append` (supplementary) | `none` |
| **MCP Transports** | `stdio`, `http`, `sse` | `stdio`, `http` | `stdio`, `http` | `stdio`, `http`, `sse` |
| **Mid-Turn Steering** | `true` | `true` | `false` | `false` |
| **Cancel Semantics** | `keep` | `keep` | `keep` | **`rewind`** (`cancelRewind: true`) |
| **Model / effort change** | Runtime | Runtime | Runtime | **Spawn arguments** (`-m`, `--reasoning-effort` require restart and Rehydration) |
| **Engine caveats** | Never use `--bare` because it skips Keychain/OAuth | Pin `node_modules/.bin/codex-acp` | Require `--process-per-session` | Place `--no-leader` before `stdio`. Before the `initialize` response it emits `_x.ai/settings/update`. |

### 1.1 Transport filter (`classifyAcpStdoutLine`)
Always line-filter ACP child `stdout` before passing it to `@agentclientprotocol/sdk`.
1. **Non-JSON** banners and debugging lines are discarded except for the latest 64 lines in `DiagnosticRingBuffer`.
2. **`_`-prefixed notifications** without `id` such as `_x.ai/settings/update` are accepted even before `initialize` completes. Capture as `ExtNotification` outside the standard decoder and Durable Events.
3. **`_`-prefixed requests** with `id` receive immediate JSON-RPC Error `-32601 (Method not found)` on `stdin` to prevent unsupported extensions hanging agents.

### 1.2 OAuth refresh races and error classification
* Stagger concurrent same-engine Worker launches by 250–500 ms to avoid refresh token rotation races.
* Normalize `EngineErrorKind` to `QuotaExceededError` / `AuthExpiredError` / `ProcessCrashedError` / `TimeoutError` / `LocalFolderUnavailableError` / `UnknownEngineError`. These six kinds distinguish local folder failures from engine failures. A local folder failure keeps the retry slot and does not penalize the engine. Authentication errors do not pause new launches.
* Classify ACP request timer expiry as `TimeoutError` regardless of previous stderr. Default `session/prompt` inactivity timeout is 20 minutes, or 45 minutes when the effective `effort` is `high`, `xhigh`, or `max`. An explicit `promptTimeoutMs` takes precedence. Nonpositive values disable the timer. Reset it on `session/update`, vendor extension notifications and requests, `quota/status_update`, and authorized AnyProjects MCP tool calls from the corresponding thread. Pause during approvals and synchronous form input and restart measurement once all resolve.
* Treat timeout as an availability error without opening the Circuit Breaker or resending prompts. Timeline Retry submits the failed turn's user input as a new turn.

#### Host and engine sign-in status

* Each daemon holds the latest evidence per engine in memory. The optional `EngineUsageSnapshot.auth` starts at `unknown`. Refresh returns usage independently and publishes status through `EngineUsageUpdated`. Switching hosts clears the previous snapshot. Quota success and failure never count as authentication evidence.
* An unresolved binary means `not_installed`. A completed turn, a positive CLI status, or a successful non-Claude `session/new` means `authenticated`. Claude can create a session before sign-in. Explicit logged-out status or an unambiguous RPC rejection such as `-32000 Authentication required` means `login_required`, or `reauth_required` after authentication. Stderr alone, bare 403, timeouts, crashes, configuration errors and ambiguous results preserve the last state.
* ACP, usage and status probes share the resolver lease rules and profile environment. Each caller releases its lease. Read only the sign-in flag from `claude auth status`, the result of `codex login status`, or the authentication fields from `grok whoami --format json`. If the default profile’s explicit `CODEX_HOME` is missing, skip creation and probing and report `profile_dir_missing` for an unknown state. Antigravity uses a dedicated `initialize` and `session/new` pair, then closes immediately without overriding directory flags.
* The official CLI manages authentication on the selected host. Preserve its profile and OS credential store when rebuilding. AnyProjects does not import other clients’ credentials or publish or persist provider account identifiers or raw status output.

#### Host-wide account switching

* For each engine, `EngineUsageSnapshot.accounts` provides `supportsMultiple`, `activeAccountId` and `accounts`. Each entry includes an opaque ID, label, default flag, abbreviated profile path and optional last known sign-in state. Other connected devices can see labels. Keep secrets and personal data out of labels.
* Send `create_account` (add and select), `select_account`, `rename_account` or `delete_account` via `engineAuth.request`. Include `engine` for all four actions, `accountId` for all except creation, and a trimmed 1–48 character `label` for creation and renaming. Reject control characters, email addresses and absolute paths. Require a local connection or Full E2EE device and reject changes in safe mode. Allow up to eight accounts per engine including Default. Default cannot be renamed or removed. Removing the active profile selects Default.
* The daemon atomically replaces `engine-accounts.json` (0600). It sets Claude’s `CLAUDE_CONFIG_DIR`, Codex’s `CODEX_HOME` or Grok’s `GROK_HOME` to `engine-accounts/<engine>/<id>` (0700). Only allowlisted customizations may link to the default profile. Antigravity shares one host sign-in. Sign out and sign in to switch. Keep `HOME` unchanged.
* A host switch applies to unfiled chats and projects that follow the host for that engine. Reject switches during a turn with `engine_busy` or during sign-in operations with `in_progress`. Close idle ACP processes and keep saved sessions for resumption when their launch account matches the project pin. Deleting an account invalidates its sessions even when pinned. Discard stale sign-in, quota and model catalog results, refresh sign-in and quota, and broadcast `EngineUsageUpdated`. Local activity remains host-wide.

#### Per-project account pins

* `UpdateProjectSettings.engineAccountOverrides` accepts a patch for Claude, Codex and Grok. Omitted keys retain their values. Send `null` to clear a pin. Omit `Project.engineAccountOverrides` when no pins remain. Updates require local or Full access.
* Pin `"default"` to the default CLI profile or a registered lowercase UUID to a managed profile on this host. Reject new pins to unknown IDs. When a pinned account is deleted, retain its ID and follow the active host account at runtime.
* Add `projects.engine_account_overrides_json` and `engine_sessions.account_id` in place. Reuse idle ACP processes, `session/load` and fast forks only when the launch account matches. Rehydrate legacy sessions with unknown ownership from history. Pin changes leave running turns intact and close idle ACP processes with mismatched accounts.
* Attribute authentication evidence to the launch account. Only the active account contributes to host authentication and quota displays. Model lookups exclude other accounts’ caches and sessions.

#### Private sign-in input and sign-out

Desktop checks both the displayed host ID and login session ID before submitting, cancelling or dismissing sign-in. Resume waits for workspace synchronization after reconnect. Switching hosts clears the code input. Drafts never retain authorization URLs or codes.

* Show supported actions only when `EngineUsageSnapshot.authActions` is present. Send `requestId` and `action` (`start`, `submit`, `cancel`, `resume`, or `logout`) in `engineAuth.request`. Return `engineAuth.result` only to the requester. Keep these frames outside commands, retries and MCP. Check for a local connection or a Full E2EE device on receipt and immediately before delivery. Only the owner (local or the same device ID) receives `engineAuth.session`. Reconnect to resume. Revoking a device cancels an uncommitted operation.
* `ENGINE_LOGIN` defines the supported engines and modes. Allow one sign-in per owner and one operation per engine, including cleanup. Reject starts on engines with running turns. Read up to 64 KiB across stdout and stderr within 30 seconds. Allow 10 minutes for input or browser approval and 60 seconds for submission and verification.
* Antigravity (`agy acp --login`) and Claude (`claude auth login`) use `awaiting_input`. Both ends validate the raw authorization URL before normalization. Antigravity requires `https://accounts.google.com/o/oauth2/auth` and nine known OAuth parameters, rejecting duplicate and unknown keys. Claude requires `https://claude.ai/oauth/authorize?z-` followed by 43 letters, digits, hyphens or underscores. Check the host, requester, purpose and engine before pasting a code or redirect URL into the private field. After trimming, accept 1–8192 printable ASCII bytes without spaces. Disable submission during resynchronization and show that input has not been sent. Clear the field before sending and when switching hosts.
* Codex and Grok both run `login --device-auth` and use `awaiting_browser`. Keep stdin open without creating an input slot. Both ends match the entire raw URL. Codex requires `https://auth.openai.com/codex/device`. Grok requires `https://cursor.com/loginDeepControl` with the following query in order — `challenge` (43 letters, digits, hyphens or underscores), `uuid` (lowercase hex), then `mode=login&redirectTarget=cli&surface=grok-build&supportsSelectedTeamLogin=true`. Codex also requires a code following the “one-time code” prompt. Both ends accept 4–64 letters, digits or hyphens with alphanumeric first and last characters. Reject duplicate or invalid values.
* Return the authorization URL only to the owner while waiting, and `userCode` only while waiting for Codex browser approval. Match host, session, owner, engine, purpose and expiry and remove the slot before passing `submit.input` to the CLI once. Keep input, codes and authorization URLs out of history, databases and logs. Zero the dedicated buffer after writing. Erasure of JS strings, WebSocket compression buffers, OS pipes and swap cannot be guaranteed.
* Starting Codex sign-in clears existing credentials. Cancellation cannot restore them. Never back up or restore `auth.json`. Ask for confirmation unless the state is `login_required`. Before launching, acquire exclusive access, recycle idle sessions and recheck any explicit `CODEX_HOME`. If missing, return `profile_dir_missing` without creating it or launching the CLI. New Codex turns wait until the operation ends. Other engines allow turns while waiting and acquire exclusive access from submission through verification. Sign-out acquires exclusive access before recycling idle sessions on every engine and limits the CLI to 15 seconds.
* Successful CLI exit commits sign-in after the URL is presented, including Claude loopback completion before pasting. Earlier successful exit means `process_exited`. Send `committed: true` and disable cancellation. Even if exclusive access is unavailable, recycle only idle sessions and recheck. Treat `session_new` or `status_authenticated` as verified, and `rpc_auth_required` or `status_logged_out` as `not_authenticated`. An inconclusive check or timeout yields `succeeded` with `verified: false`.
* If sign-in ends after launch without committing, stop the CLI and recycle idle Codex sessions again for Codex. Release exclusive access, send the final state and recheck in the background unless shutting down. An inconclusive Codex check clears any previous authenticated state. Discard stale generations of check results. During `session/load` or fast fork, only explicit RPC authentication rejection preserves the stored generation on failure.

### 1.3 ACP Form Elicitation (`elicitation/create`, `mode: "form"`) and the alignment/delegation boundary
Normalize Claude Code `AskUserQuestion` (`@agentclientprotocol/claude-agent-acp`), OpenAI Codex `request_user_input` / `request_user_input_async` (`@agentclientprotocol/codex-acp`) and MCP server forms to standard ACP v1 client request **`elicitation/create` (`mode: "form"`)**.
1. **Capability advertisement by role and turn**
   * **Enabled (advertise `clientCapabilities: { elicitation: { form: {} } }`)** for `chat` threads, direct `ExecutionPlan`-independent `/btw` and `/fork` Workers (`planId == null`), and **human-interactive turns on `coordinator` threads (`turn.triggerKind === "user"`)**.
   * **Reject background `coordinator` without blocking** — `coordinator` shares an ACP session between `user` turns and automatic aggregation such as `inbox` / `subscription`. During `turn.triggerKind !== "user"` return JSON-RPC Error **`-32000`** immediately for `elicitation/create` without leaving UI requests pending, so `coordinator_inbox` can continue. Return `"Interactive form elicitation is unavailable in background turns; use escalate_decision instead."`
   * **Autonomous delegation** — Launch `origin IN ("spawned", "arena")` or `planId !== null` Workers with `clientCapabilities: {}`. If they send `elicitation/create`, `AcpSessionClient` immediately rejects with `-32601`. Use the asynchronous `finish({ status: "needs_input" })` → `escalate_decision` path.
   * **`url` mode** — Never advertise `mode: "url"` involving OAuth or an external browser. Fail closed with JSON-RPC Error `-32602` (Unsupported elicitation mode).
2. **Bidirectional cancellation and timers**
   * Handle agent JSON-RPC `$/cancel_request` (`params.requestId`) in both `session/request_permission` and `elicitation/create`. Resolve races with user responses exactly once via `claimPendingPermission` / `claimPendingElicitation`.
   * While `delivery === "sync"` awaits elicitation or permission, pause the `AcpSessionClient` prompt inactivity timeout and Coordinator 90-second wall-clock budget (`PausableBudgetTimer`). For `delivery === "async"` close pending elicitation synchronously on `session/prompt` completion via `ElicitationCancelled(reason: "turn_ended")`.
3. **Zero secret persistence**
   * Send plaintext `isSecret: true` fields once via authenticated client-to-daemon `ResolveElicitation` (local `apl_` token, TLS or `ap-e2ee-v1` encrypted transport). Never retain them in client `pendingCommands` or Web Storage. Temporarily hold only in the `SessionManager` process RAM vault and zero immediately after one write to ACP child `stdin`. In `event_log`, SQLite `elicitations`, all outgoing WebSocket frames (`snapshot` / `delta`) and Web Storage record only the `"[REDACTED]"` placeholder.

---

## 2. Role-scoped built-in MCP bridge (`stdio <-> UDS 0600`)

Avoid TCP (`http://127.0.0.1:...`) because of binding errors, DNS rebinding and URL token logging. Use only **`stdio` MCP**, required by all four engines.

Under Electron, `mcp-bridge` prefers a compatible `node` on PATH (22+ for JS, 24+ for TS), falling back to `ELECTRON_RUN_AS_NODE=1`. The CLI exits on stdin closure or stdout `EPIPE`.

### 2.1 Connection and authorization
1. On `session/new` and again on every `session/load` / `session/resume` supply in `mcpServers` the configuration `{ name: "anyprojects", command: "<path-to-mcp-bridge>", args: [], env: { ANYPROJECTS_CONTROL_SOCK: "<mcp.sock path>", ANYPROJECTS_CAP_TOKEN: "<random-256bit-token>" } }`. **For `ANYPROJECTS_CONTROL_SOCK` keep Desktop `control.sock` separate and pass only MCP `mcp.sock` (`0600`)**. This physically isolates daemon operations (`drain` / `shutdown`) from agent processes holding only MCP tokens.
2. `apps/server` resolves `(projectId, threadId, role, trustLevel)` from the token and exposes and authorizes only the role's tools (`tools/list`). **Never authorize from self-reported tool arguments such as `threadId`.**
3. For `"anyprojects"` MCP calls receiving ACP `session/request_permission` (including `_meta` / `mcp__anyprojects__*` and Antigravity-style `call_mcp_tool` / `list_resources` / `read_resource` wrapper `rawInput.ServerName`), verify the server name in the adapter and immediately auto-allow. On `trustLevel = "untrusted"` turns from GitHub PR/CI, Slack or other external Subscriptions, the server gates `spawn_worker` / `fork_arena` behind `Permission` (`trustLevel: "untrusted"`, `origin: "mcp_spawn_worker" | "mcp_fork_arena"`) for explicit human approval before execution.
4. Built-in MCP tools return within two seconds without blocking. The only exception is an explicit wait in `get_privileged_command_result` (`waitMs <= 8000`). Never implement waiting tools such as `wait_for_worker`. For portability restrict schemas to shallow flat JSON objects (string / number / boolean / enum / string[]). The proposal tools accept structured arrays or a subscription config object.

#### Chat tools and membership changes

An unfiled Chat (`@chats`) receives a dedicated MCP capability for `initialize`, `tools/list`, `tools/call("present_html")` and `tools/call("present_interactive")` only. Direct calls to other tools return `FORBIDDEN`. A filed Chat also has `list_workers`, `git_summary` and `read_shared_context`. Every request checks the token against current membership.

`present_html({ title, html })` accepts 1–160 normalized title characters and non-empty UTF-8 HTML up to 256 KiB. Limits are four cards per turn and 20 MiB per thread. Coordinator, Chat and Worker can present HTML, including read-only Workers. Review Workers cannot list or call the tool. Untrusted turns set `untrusted: true`. Input summaries contain only title and size. The result contains `{ artifactId, title, byteLength }`.

`present_interactive({ surfaceId?, title, html, fieldsJson })` uses the same roles, active-turn requirement and title limit. Both tools share HTML counts and byte limits. The result adds `surfaceId` (generated if omitted) and `revision`. IDs contain 1–128 characters from `[A-Za-z0-9._:-]`. Encode an `ElicitationFormSchema` in `fieldsJson` with up to 64 KiB of UTF-8 and 32 fields. Secret fields are rejected.

Restore input from `detail.values` and `detail.readOnly` on the `anyprojects:state` event. Pass all current values to `window.anyprojects.draft(values)`. Omit keys for blank or unset optional fields. Never pass `null` or `NaN`. Call `window.anyprojects.requestSubmit()` to request review in the parent. Only explicit confirmation sends `SendPrompt.surfaceSubmission` with `{ surfaceId, revision, values, resubmit? }`. The server checks the latest revision, trust, explicit resubmission and all values, then builds the prompt from stored labels and validated values.

Each complete `postMessage` v1 message is limited to 64 KiB. Reserving up to 119 bytes for the `state` envelope leaves 65,417 UTF-8 bytes for the JSON representation of `values` across input, saves, defaults and revision carryover. The parent reports restoration failures and requests pending input from the child before review or closure. It distinguishes a frame that is starting or unresponsive from invalid input. An explicit restart restores the last valid values.

An `untrusted` surface is always read-only. Even for trusted surfaces, the server blocks saving and submitting while the latest turn is `untrusted`, including on Coordinator threads. This restriction ends when a trusted turn becomes the latest turn. Switching between read-only and editable access stops the child. When editing becomes available, the parent reloads the draft and waits for the user to start the surface. A running turn, pending permission or synchronous elicitation blocks submission with `THREAD_BUSY` without interruption or queueing. A surface submission to a Coordinator leaves pending Inbox notifications for the next normal delivery and excludes them from its prompt.

Revoke the token on move and start the next turn in a new ACP session. Reconstruct only messages and tools from `chat_context_start` onward. Exclude previous titles and interruption reasons on departure. The conversation ID retains its folder and files.

### 2.2 Coordinator tools

Coordinator prompts and `list_workers` expose IDs, paths, primary flags and base branches for repositories connected to the same Project. Use listed IDs for `repoId`. Reject unknown, disconnected or foreign IDs. Omitting the target in `spawn_worker` normally selects the primary or a private Workspace if disconnected. Reviews and retries inherit the original Worker assignment. When combining `reviewOf` and `retryOf` require matching targets. `workspace=true` allows Git-free work even with connections.

| Tool | Main arguments | Behavior and result |
| :--- | :--- | :--- |
| `spawn_worker` | `{ taskTitle, prompt, role?, workClass?, workClassReason?, targetPaths?, profile?, reviewOf?, retryOf?, baseBranch?, repoId?, workspace?, workRequestId?, newWorkRequestTitle? }` | Deduplicate by request including target, launch or enqueue and return `workerThreadId`, `taskId`, `repoId` and `status`. Await human approval for `untrusted`. |
| `fork_arena` | `{ taskTitle, prompt, engines: string[], baseBranch?, repoId?, workRequestId?, newWorkRequestTitle? }` | Compare from one base in one selected repository. Await human approval for `untrusted`. |
| `list_workers` | `{ statusFilter? }` | Return connections and each Worker's target, status, `revision`, latest progress summary and conflict flag. |
| `inspect_worker` | `{ workerThreadId, includeDiffStat?: boolean }` | Return Worker target and results including registered `MediaArtifact` metadata summaries without binaries. Fetch diffs only when the repository is connected. |
| `steer_worker` | `{ workerThreadId, feedbackPrompt, workRequestId?, newWorkRequestTitle? }` | Submit follow-up turns to completed, questioning or blocked Workers. |
| `cancel_worker` | `{ workerThreadId, reason }` | Cancel the selected Worker's active turn. |
| `archive_worker` | `{ workerThreadId?, allCompleted?, taskOutcome? }` | Archive inactive Workers and clear conflicts. Only a trusted caller targeting one writable Worker can specify `taskOutcome: "merged"` after confirming a PR merge. Mark adopted or confirmed work as `merged` and other unfinished Tasks as `cancelled`. Keep unadopted writable branches. Bulk mode still skips unadopted writable worktrees. Reject untrusted calls. |
| `git_summary` | `{ repoId?, refRange?, maxCommits? }` | Safely return read-only `git log --oneline` and interbranch `diff --stat` without granting Coordinator Bash. |
| `read_repo_file` | `{ repoId?, path, ref?, startLine?, endLine? }` | Read text from the assigned workspace or a regular Git blob. Return `{ repoId, path, ref, resolvedCommitSha, blobOid, startLine, endLine, totalLines, truncated, content }`. Inclusive lines start at 1. Limit each response to 800 lines and 131072 UTF-8 bytes. |
| `git_diff` | `{ repoId?, baseRef, targetRef?, path?, statOnly?, maxBytes? }` | Return read-only diffs between two refs, commits or checkpoints. Reject option injection and path traversal and truncate at `maxBytes`. |
| `list_files` | `{ repoId?, path?, maxDepth?, maxEntries?, includeHidden? }` | In place of `ls` / `find` list files under a connected repository or disconnected project Workspace without following symlinks. Bound count, depth and time. |
| `search_files` | `{ query, repoId?, path?, caseSensitive?, maxResults?, includeHidden? }` | In place of `rg` / `grep` search literal substrings excluding binaries, files over 256 KB, symlinks and hard links. Return bounded `{ file, line, text }`. |
| `read_shared_context` | `{ docName }` | Return current version and body of the selected document (`goal` / `architecture` / `decisions` / `discoveries`). |
| `get_verification_playbook` | `{ phase, layer? }` | Read static guidance for assessment or implementation, even on untrusted turns. The implement phase requires a layer. Invalid arguments return JSON-RPC `-32602`. |
| `append_context_entry` | `{ docName: "decisions" \| "discoveries", title, body }` | Add an entry with an ID and return the new `contextVersion`. Denied on `untrusted` turns. |
| `replace_context_section` | `{ docName: "architecture", sectionId, heading, body, expectedVersion }` | Check `expectedVersion` against the architecture document. A mismatch returns `VERSION_CONFLICT` with `currentVersion` and `currentDoc`. On success, submit a pending curation for human acceptance. Writes to `goal` and calls on `untrusted` turns are forbidden. |
| `review_context_proposals` | `{ proposalId, decision: "accept" \| "reject" }` | On a trusted turn, the Coordinator can accept trusted Worker proposals for `decisions` or `discoveries` and reject any pending proposal. Human acceptance in the UI is required for `architecture` or if either the linked Decision or the Worker’s thread history is `untrusted`. Denied on `untrusted` turns. |
| `curate_shared_context` | `{ summary, sectionUpserts?, entryRetirements? }` | Propose architecture section changes, active entry retirements, or both. Denied on `untrusted` turns. A valid revision supersedes the pending proposal. Human acceptance checks the targeted sections and active entries, then applies the whole batch atomically. Unrelated edits are preserved. The latest batch supports one-click Undo with conflict checks. |
| `get_routing_config` | `{}` | Return the current preset, pinned slots, the resolution of all seven slots, each engine's installation state and cached models (with `modelsFetched` and `routingAuthoritative`), and the count and pass rate of up to 50 recent outcomes per slot. Outcomes include a breakdown by profile and the engine, model and effort that actually ran (`generations`, newest first, at most eight, with the rest counted in `omittedGenerations`) for comparing `sampleSize`, `passRate`, `firstPassRate`, `cleanReviewRate`, `adoptRate`, `avgRepairs` and `avgReviewRejects`. `isCurrentGeneration` marks the generation used for recommendations. Never changes settings or fetches model lists |
| `propose_routing_update` | `{ source: "user_request" \| "research", summary, updates: [{ slot, target }] }` | Combine changes to one to seven slots into a single Decision (`reason: "routing_update_proposal"`) and return `{ decisionId, status: "pending", updatesCount, summary }`. Settings stay unchanged until approval. Omit `target` or pass `null` to remove a pin |
| `propose_subscription` | `{ action, subscriptionId?, kind?, name?, config?, promptTemplate?, cooldownMs?, summary? }` | Propose create, update, disable or delete. Cron defaults to onlyWhenChanged. |
| `propose_goal` | `{ sections, expectedVersion?, summary? }` | Propose 1–12 sections. Approval checks the goal version and replaces the snapshot. |
| `schedule_followup` | `{ action, targetThreadId?, delayMinutes?, remindAt?, note? }` | Schedule or cancel one reminder for the caller or an eligible Worker within seven days. |
| `submit_plan` | `{ title, goal, nodesJson, workRequestId?, newWorkRequestTitle?, … }` | Link the execution plan and its Workers to the request and ask for approval. |
| `update_work_requests` | `{ updates: [{ action, workRequestId?, userMessageId?, title?, next?, awaitReply?, summary? }] }` | Apply 1–32 changes atomically in order. Only a trusted Coordinator may call this tool. |
| `watch_github_pr` | `{ pruneStopped?, prNumber?, repo?, repoId?, headSha?, watchChecks?, watchReviewsAndComments?, watchStateChange?, pollIntervalSeconds?, expiresInMinutes?, cancel?, workRequestId?, newWorkRequestTitle? }` | Watch one PR on the server and wake the Coordinator once when a condition is met. Return `{ status: "watching", subscriptionId, repo, prNumber, replaced, pollIntervalSeconds, expiresAt }`. `cancel: true` stops the active watch and returns `cancelled` or `not_watching` as `status`. Denied on `untrusted` turns. |

The `role` of `spawn_worker` is `implement` (default), `review`, `explore` or `chore`. Use `chore` for light errands that run commands, such as `gh` lookups, log checks and cleanup. It is not read-only and follows the same tools and permission rules as implementation Workers. It always resolves to the `chore` slot (`slotReason: "role:chore"`) and is never promoted to `implement_hard`, even when `targetPaths` match a high-risk path or the task is a retry. Only `implement` accepts a `workClass` other than `standard`. Every preset tries `chore-grok-fast`, `chore-codex-low`, `chore-claude-low` and `chore-agy` in that order.

To use Claude Fable, pass one of the following IDs as `profile` to `spawn_worker`, or pin a slot to `engine: "claude"`, `model: "fable"` and the corresponding `effort`. When a pin omits `profileId`, the slot and `effort` determine the ID in the table. Presets do not select Fable automatically.

| Slot | `high` | `max` |
| --- | --- | --- |
| `implement`, `implement_hard` | `impl-claude-fable-high` | `impl-claude-fable-max` |
| `visual` | `visual-claude-fable-high` | `visual-claude-fable-max` |
| `review` | `review-claude-fable-high` | No built-in ID |

With `role: "implement"`, give a one-line `workClassReason` when setting `workClass` to `high_repair_cost`, `visual` or `perf`.

* Use `visual` for UI and layout work. The `balanced` and `speed` presets prefer Codex (high), while `quality` prefers Claude (max). A default Worker engine of Codex or Claude takes precedence. Presets use `visual-agy` only when both are unavailable. Saved pins remain valid.
* Use `perf` to improve speed or reduce memory use and rendering load. All presets prefer Gemini Neon on Antigravity (`perf-agy-neon`, `gemini-4-neon-high`). If an authoritative model list omits Neon, try `perf-agy` (the Antigravity default model), then `impl-codex-xhigh` and `impl-claude-high` in order.
* A high-risk path or a quality retry without an explicit profile promotes `visual` and `perf` to `implement_hard`. Availability retries retain the original slot.

`propose_routing_update` rejects `untrusted` turns, duplicate slots, unknown fields, engines that are not installed, models missing from a `routingAuthoritative` list and proposals that match the current settings entirely. A rejected model returns `availableModels`. Model IDs are not checked for engines whose list has not been fetched. A new proposal marks pending proposals that share a slot as `superseded`. Only `local` and `full` may apply or dismiss a proposal. Applying it updates every slot in one transaction. The pin's `source` becomes `user` for `user_request` and `research` for `research`. Slots pinned by `user` receive no outcome-based `routing_recommendation`, and pinning a slot marks its pending recommendations as `superseded`. For recommendations whose underlying model has changed, see "Routing outcomes by model" in chapter 02.

`watch_github_pr` stores `source: "github_pr"` with `config.oneShot` in `subscriptions` without changing the table. When `repo` is omitted, the github.com `owner/name` comes from the `origin` remote of `repoId`, or of the primary repository. Calling it again for the same PR replaces the watch and takes a new baseline. The polling interval is 15 to 300 seconds (default 30) and the deadline is 5 to 1440 minutes (default 120).

A trusted Coordinator can call `watch_github_pr({ pruneStopped: true })` to remove stopped one-shot watches across its project. This mode only performs cleanup, even if a PR number is supplied. It returns `{ status: "pruned", deletedCount }`. Other modes require `prNumber`.

Firing or cancelling disables the record. At startup the daemon skips archived and trashed projects. When the Coordinator turn that received a notification completes successfully, it removes only the delivered `runId`. A failed or interrupted turn does no cleanup. Each cleanup uses the server’s internal `DeleteSubscription` with `onlyStoppedPrWatch: true` to recheck the project, disabled state, valid one-shot config and absence of notifications pending delivery or delivered to a Coordinator turn in `requested`, `dispatched` or `streaming` at deletion time. A rejected deletion does not interrupt startup, turn completion or cleanup of other watches.

* Conditions: the PR is no longer `OPEN` (`state_changed`), no check is unfinished (`checks_settled`), the number of reviews, conversation comments or inline review threads exceeds its first value (`activity_increased`), or the deadline passes (`expired`). If several hold at once, the first in this order is reported.
* While GitHub reports the checks as a whole as unfinished, for example because a required check has not reported, they are not considered finished even if none are counted.
* While a PR has no checks, they are not considered finished for 90 seconds after its head commit is first seen. If there are still none, the watch fires with `no_checks` only when checks are the only signal. With `headSha`, checks of any other commit are ignored during the same 90 seconds.
* The trigger and `enabled: false` are committed by the same `RecordSubscriptionTrigger`. The watch never polls or fires again.
* A watch stays bound to the `owner/name` and PR number it was created for. `UpdateSubscription` rejects a change to another PR.
* Creating, replacing (even with an identical config) or restarting a watch stores a new `runId` in `cursor_state_json` and polls at once. Results of a poll started under an earlier `runId` are discarded. The reason a watch fired is kept as `firedReason` in the same column and decides whether the panel shows Completed or Expired.
* Trust boundary: only configs that satisfy `isValidGithubPrOneShotWatch` are `trusted`. Ordinary `github_pr` subscriptions stay `untrusted`. The query asks GitHub for counts and states only. The notification contains the validated `owner/repo`, the PR number, a constructed URL, fixed enum values and counts.

Coordinator tools that modify Shared Context check the grant and the current turn. An untrusted Subscription does not block later trusted user turns. Worker proposals retain the thread’s untrusted history (`INV-EVD-004`) in their Inbox notifications.

#### Routing work within a Project

Linked work tools return the resolved `workRequestId` for subsequent calls. Resolve each tool call separately, including turns that combine a human prompt with notifications. Use one explicit `workRequestId` or `newWorkRequestTitle` first. Otherwise inherit from `reviewOf`, `retryOf`, the Worker targeted by `steer_worker` or an existing watch of the same PR. For an unlinked Worker, `steer_worker` keeps it unlinked unless a request is specified, even when the prompt has a reply target. This consumes no prompt and creates no request automatically. Other tools next use the prompt’s explicit reply target. Only when no request is open and the turn has one unrouted human prompt may the server create a request automatically. A closed target, ambiguity, conflicting explicit arguments or a conflict with Worker lineage returns open candidates without launching work. To resume work on a closed request, first reopen it explicitly or have the user send a prompt targeting that request. A legacy direct call with no prompt history and no ledger creates no request.

In `update_work_requests`, use `create` with a title or `update` with an ID. Either can link an unrouted `userMessageId`. Use `chat_only` to classify a message without creating a request. Set `next` to a single line or clear it with null. Set `awaitReply` to true or a note and clear it with false or null. Linking a prompt received before the wait began leaves the wait in place. Use `close` with a summary and `reopen` with an ID. The Coordinator preamble includes `[Active Work Requests]` with up to eight open requests (ID, title, derived status and next step), the IDs of up to eight most recent unrouted messages and the reply target. Omit IDs over 160 characters or containing control characters, formatting controls or line separators. Show the number omitted as `(+N more)`. This section excludes message bodies.

### 2.3 Worker tools

| Tool | Main arguments | Behavior and result |
| :--- | :--- | :--- |
| `finish` | `{ status: "done" \| "blocked" \| "needs_input", summary, nextSteps? }` | **Mandatory for Workers**. Record final task status and summary and notify `coordinator_inbox`. If a Worker omits `finish` on `end_turn` the server sends one automatic nudge turn. If still absent escalate to Coordinator as `status: "needs_input"`. |
| `checkpoint` | `{ summary, nextSteps }` | Record progress and next steps at milestones for Handoff Packets on sudden quota exhaustion. |
| `read_shared_context` | `{ docName }` | Read Shared Context. |
| `get_verification_playbook` | `{ phase, layer? }` | Read static guidance for assessment or implementation, even on untrusted turns. The implement phase requires a layer. Invalid arguments return JSON-RPC `-32602`. |
| `propose_context_update` | `{ targetDoc: "architecture" \| "decisions" \| "discoveries", title, body }` | Propose specifications and decisions discovered during implementation to Coordinator to prevent concurrent direct writes. |
| `attach_artifact` | `{ path, label? }` | Register relative paths of generated images, video or audio under the Worker's own Worktree / Workspace in Media CAS. Return `{ artifactId, kind, mimeType, byteLength }` or structured capacity or format errors. Separate from terminal tools so `finish` can succeed independently. Synchronously pin the turn's `turnId` and server-derived `trustLevel` before first asynchronous I/O. Hide from read-only `review` Workers. |
| `list_files` / `search_files` / `git_summary` / `git_diff` / `read_repo_file` (`review` and `explore` Workers) | Same read-only schemas as Coordinator | Read-only `review` Workers can compare checkpoints and investigate code entirely via built-in MCP because shell execution is mechanically denied. |
| `submit_review` (`review` Workers only) | `{ targetThreadId, targetTreeHash?, verdict, summary, findingsJson? }` | Record a structured review verdict bound to the target Worker and tree hash. |

---

### 2.4 Privileged tools on macOS

* `request_privileged_command({ argv, cwd?, reason })` requests approval and returns an operation ID. Never supply secrets, shells or wrappers. Use an absolute path to a protected root-owned executable and stay inside the assigned working area. Supply 1–64 arguments totaling at most 4,000 UTF-16 code units and 16 KiB.
* `get_privileged_command_result({ operationId, waitMs? })` returns status and output summaries for the requesting thread. The wait defaults to zero and accepts integers up to 8,000 milliseconds. Never retry automatically after `interrupted` or an `unknown` outcome.
* Outside Safe Mode, only trusted, writable implementation and `chore` Workers and project Chats receive the tool list entries, initialization instructions and Role Contract guidance. Exclude the Coordinator, review and explore Workers, read-only threads, unfiled Chats and untrusted turns. Entering Safe Mode hides both tools and rejects calls immediately. ACP automatically allows the built-in MCP call. Execution requires a separate human decision.

## 3. Four-layer Coordinator read-only protection and permission policy

### 3.1 Preventing Coordinator writes
1. **Engine profile** — Disable Write, Edit and Bash via launch options or session configuration. Use Codex read-only sandbox.
2. **Location isolation** — With Git use `<dataDir>/worktrees/<projectId>/coordinator-ro-<repoId>` detached HEAD, discard unintended changes at turn end and record violations. Otherwise use a private Workspace. Apply engine read-only settings and permission checks in both cases.
3. **ACP permission handler** — Auto-allow `"anyprojects"` MCP including wrappers such as `call_mcp_tool`. For external MCP other than `"anyprojects"` auto-allow on `trusted` turns and require explicit human approval on `untrusted` turns regardless of `tool_kind` (`escalate`). For host tools auto-allow only `tool_kind` of `read` / `search` / `think`. For all others including `edit` / `delete` / `move` and shell `execute` automatically return `deny`. Never infer MCP from tool names lacking explicit `name` and falling back to `title`.
4. **Activity budget** — Warn or encourage delegation after 90 seconds of inactivity or stalled progress or an absolute 240 seconds per turn, pausing during synchronous questions and approvals, to avoid prolonged solo code reading.

### 3.2 Worker and Chat permission policy

Change project defaults in Project Settings or Coordinator composer. Worker and Chat thread overrides take precedence. Missing or `null` inherits project settings. Unfiled Chat (`@chats`) defaults to `standard`. Apply from the next request without retroactively changing pending approvals. Restrict `UpdateProjectSettings` and `UpdateThreadPermissionMode` to local / full. Return `REMOTE_SCOPE_FORBIDDEN` to supervisor.

* `spawn_worker.additionalWriteRepoIds` accepts local folder IDs attached to this project. IDs are sorted after removing duplicates and the primary target. Review and explore Workers cannot request them. `SetFolderSharedWrite` requires local or full access. Additional and shared folders use the assigned target’s permission mode. Coordinator, read-only and untrusted restrictions remain in force.
* `standard` (default) additionally auto-allows trusted external MCP and single in-workspace commands matching the running plan's `extraAllowedCommands`.
* `auto_worktree` additionally allows recognized local commands for trusted execution. Parse every compound segment and constrain real paths for working directories, arguments and redirects to Worktree / Workspace except /dev/null redirects. Escalate expansions, external communication, elevation, destructive actions and unknown syntax. Match Git subcommands and options exactly. Allow reads and final-segment `git add` / `git commit`. Escalate `git config`, `git stash`, shared ref mutations and abbreviated options. Restrict environment prefixes including `env` to allowed keys. Escalate if segments follow output redirection or file mutation. Chain verification tasks like `CI=1 pnpm test && pnpm typecheck` only without arguments or file references. This validates command input and cannot isolate internal project scripts or Git hooks.
* `auto_trusted` automatically allows all permitted tools for trusted Workers and Chats including external communication and changes outside the work area.
* In Compare a local / full client sets each candidate’s initial mode through `StartArena` field `permissionMode`. The UI defaults to `auto_trusted`. MCP `fork_arena` and untrusted turns cannot set it. Bulk approval covers trusted requests only.

After checking protected secrets and built-in MCP, inspect command positions for `sudo`, `sudoedit`, `doas`, `su` and `pkexec` regardless of the declared tool kind. Deny these requests for the Coordinator and read-only threads. Otherwise require individual approval ahead of trusted external MCP and plan allowances. Attachment reads cannot bypass this rule. Deny immediately when the full input with invisible characters exposed exceeds 4,000 characters or a nonempty option list lacks a verifiable `allow_once`. Never ask for a sudo password or put it in a command or stdin.

* Only privileged requests set `Permission.privileged` to `true`. Older events omit the field and DB v17 defaults `permissions.privileged` to 0. The Decision has reason `privileged_command`, high risk and no recommendation. Local and full clients may approve once. Supervisors can deny via `ResolvePermission` but cannot use `ResolveDecision`. Bulk approval, approval with a mode upgrade and lock-screen approval exclude these requests. Bulk denial includes them.
* Inspect strings, argument vectors, `command`, `CommandLine`, `cmd`, `argv`, `executable` and arguments. Use the title only for `execute` without a command. Parse quoting, substitutions, known wrappers and shell input. Beyond 16 KiB or four nested levels, or with unknown options, conservatively look for target words. This can flag arguments and may miss variable expansion, aliases, script contents and execution outside ACP requests.

Always deny non-read host operations for Coordinator and readOnly threads. Keep strict checks on untrusted turns from external Subscriptions and on unspecified trust. Route mutations, execution and external MCP for approval. Section 2 governs built-in MCP Worker launches.

#### Fixed Claude permission mode
Always run Claude ACP sessions in `default` (Manual) so the `PermissionMode` above is the only authority. Ignore `permissions.defaultMode` in `~/.claude/settings.json` and the adapter's built-in `auto` default.

* When `initialize` advertises `sessionCapabilities.options`, send `mode = "default"` in `configOptions` on `session/new` and `session/load`, including fast fork.
* When a response, `current_mode_update` or `config_option_update` reports another mode, restore it with `session/set_mode`. On `-32601`, change the advertised `mode` option with `session/set_config_option`.
* Record notifications per session ID in arrival order. A `default` in a response must not cancel out a notification that arrived while waiting for it. This includes notifications that arrive before the `session/new` or `session/load` response. While waiting for that response, also record up to 64 unknown sessions and never drop a record of another mode. If those records alone exceed the limit, fail the start.
* Restore the mode during a turn as well. Keep `plan` until the next turn so plan approval still works.
* If the mode cannot be restored, stop before starting the session or sending `session/prompt`. During a turn, send `session/cancel` and discard the agent process without waiting for a reply. Fail the turn once the process has stopped. If the turn's response arrives first, do not end the turn until the restore result is known. Even when that response is an error, a failed restore takes precedence and the process is discarded. For a Coordinator turn, inspect the dedicated worktree after the process has stopped, revert any changes and record the violation.
* While waiting for the mode to be restored before `session/prompt`, only a cancel for the same session applies. After such a cancel, do not send the prompt or mark the contract or Shared Context as injected.
* Send nothing to adapters that report no mode.

#### Why approval was requested (`escalationReason`)
When the policy escalates a request, record the branch that decided it in `Permission.escalationReason` and in the Decision's `evidence.escalationReason`. This does not change the outcome. Show no reason for older data without one or for unknown codes.

| `code` | Why the request was escalated |
| :--- | :--- |
| `unassigned_local_folder` | It touches a connected folder that is not assigned. `folderRepoId` and `folderName` identify it |
| `outside_worktree` | The target is outside the work area, or could not be confirmed to be inside it |
| `auto_worktree_rejected` | In `auto_worktree`, the command could not be confirmed as safe and limited to the work area |
| `privileged_command` | A privileged command was detected |
| `untrusted_turn` | The turn is untrusted or has no trust level. Includes `spawn_worker` / `fork_arena` from untrusted turns |
| `standard_mode` | The current mode does not auto-allow this kind of action, such as `fetch` in `auto_worktree` |
| `mcp_validation_required` | The MCP server is contradictory, or its arguments could not be parsed |

Supervisors receive this data too, so `folderName` holds only the last path segment and never an absolute path. Both `/` and `\` count as separators on every OS. Values containing a separator, `..`, a drive letter or control characters are dropped when recorded and when read from the DB.

#### Standard file operations and approval requests
* **Auto-allow (`trusted` turns)** reads and writes under the assigned `worktree_path` or private Workspace and `"anyprojects"` MCP tools.
* **Asynchronous human approval** via UI Permission Tray and OS notifications covers writes outside `worktree_path`, `git push`, destructive commands, outbound network traffic and **file changes and external communication in `trustLevel = "untrusted"` turns including Workers from approved external Subscriptions**. Humans or predefined rules authorize to prevent circular waits on synchronous Coordinator approval.

---

## 4. Three injection channels, `PromptComposer` and context transfer packets

### 4.1 Three-channel strategy
Because `codex-acp` and `grok` lack `systemPrompt` capability, use three channels to maintain consistent rules and memory across all four engines.
1. **Role Contract (at most 400 tokens)** — MCP server `instructions` and per-tool `description` survive context compression. Also inject into the initial preamble and repeat every N=8 turns. For `agy` only also add to `systemPrompt.append`.
2. **Shared Context** — The initial snapshot includes the full `goal`, ordered `architecture` sections (6,000 UTF-16 code units), and active `decisions` selected newest first (4,000 units) and shown chronologically. Truncated or omitted content has a retrieval pointer. Store the preamble in `turns.preamble_blob_sha256` outside chat display.
   When `engine_sessions.context_version_injected < currentVersion`, compare the cursor with `lastRewriteVersion`, the latest document edit, curation, or Undo. An older cursor requires `replace`, even for an empty snapshot. Otherwise use `delta` for newly appended active decisions or `skip` when there are none. All three advance the cursor. Pending proposals do not increment the version.
3. **Pull and review** — Retrieve full content via `read_shared_context`. The prompt never includes `discoveries` automatically. A writable Coordinator may receive one `[Context Hygiene Hint]` per session and version on a trusted user turn with no active or blocked Workers, pending Inbox notifications, or pending curation. The threshold is at least eight active decisions or more than 4,000 UTF-16 code units in their titles and bodies. The hint never wakes the Coordinator.

### 4.2 Handoff Packet for cross-engine failover and Rehydration
On engine change, `session/resume` expiry or cross-engine `/fork`, deterministically compose five sections from `main.db` and Git Checkpoint Ref without LLM calls for the first new-session prompt.
1. **Role Contract and Shared Context Snapshot** pinned to a version
2. **Task Definition** with original instructions and acceptance criteria
3. **Conversation Digest** keeps user messages, the last three assistant turns, older checkpoint summaries and tool history inline up to 24,000 characters. On overflow, reserve recent replies and the latest human instructions (including Worker `coordinator_steer`) newest first, then display them chronologically. Group background inputs by trigger and turn range. Coordinator and Chat task definitions exclude background inputs. Keep both ends of oversized messages. Store transcripts under `rehydration/` (0700, files 0600), retaining the latest two generations per thread plus active references. Remove them on permanent deletion.
4. **Filesystem State** with `git diff <base_commit>...<latest_checkpoint_ref> --stat` and current uncommitted `git status --short`
5. **Resume Instruction** with latest `checkpoint.nextSteps` and, after interruption, an explicit instruction to check `git status` and current files before continuing

### 4.3 Brief Packet for direct `/btw` launch
1. Worker Role Contract
2. Version-pinned Shared Context Snapshot
3. Complete user `/btw` instruction and resolved `@file` mention paths
4. Verbatim last K Coordinator turns capped at 6,000 tokens for references like “that earlier thing”. Explicitly require asking via `finish({ status: "needs_input" })` if unresolved.
5. Latest `checkpoint` summary of any Worker selected in the UI
6. Active peers and their changed file sets for advance conflict avoidance
7. `base_commit` SHA and mandatory `finish` rule


## Chat file previews and shared snapshots

`filePreview.request` is an auxiliary authenticated WebSocket RPC outside ACP and MCP. Return `filePreview.result` only to the requester and on revocation notify only the target device via `filePreview.revoked`. Exclude bodies and share lists from `snapshot`, `delta`, audit events and HTTP media tickets.

- `open` requires an active project subscription and either a local connection or a currently authorized Full E2EE device in the foreground. Send `clientPresence` before subscribing on connection and resume, and report `foreground: false` when hidden. Return `direct` for UTF-8 text up to 2 MiB in registered repositories, folders or visible Worktrees. Exclude protected paths and symlink escapes. Resolve Coordinator and missing Worktree links against the corresponding repository. Return at most 96 KiB around the requested line. Keep text in memory only and discard it on close, navigation or loss of access.
- `share` / `revoke` require local Mac connections. At creation verify a Chat reference inside a registered repository or existing same-project Worktree and a registered Full key-paired device. The Mac user selects up to 12 KiB of UTF-8 text via file picker. The daemon never opens the path.
- Remote `list` / `read` require the designated E2EE-authenticated Full device in foreground subscribed to the target project. Accept only Mac-issued share IDs. Recheck device, project, scope and expiry every time.
- Keep legacy shared snapshots in daemon memory for up to one hour. The lifetime returned by `read` is at most five minutes. For direct previews, discard the text on disconnect. If the dialog stays open, request the file again with `open` after reconnecting and completing sync. Do not save files on the device or reopen them offline.

## Attachment transfer and ACP delivery

Match `attachment` requests and `attachment.result` responses by requestId over authenticated WebSocket and E2EE tunnels for local / full only. Specify target and metadata at begin, then Base64 chunks in order from offset zero up to 32 KiB each. At finish check received length and return a server-issued ID. Read by ID, destination and byte position.

SessionManager passes image blocks to image-capable engines. Copy other files and unsupported images to `attachments/staged/<id>/<safe-name>` with mode 0444 and report absolute paths. For embeddedContext deliver NUL-free UTF-8 text up to 64 KiB as a resource. Within attachment storage permit only reading the current thread's staged files.

## One-shot PR review guide generation

Local and full clients can send `GenerateReviewGuide { projectId, threadId, repoId, prUrl, model?, locale }` for the subscribed project. The gateway verifies the thread's registered PR and remote, rejects concurrent generation for the same PR, acknowledges acceptance with `command.ack` and announces changes with `reviewGuide.changed`. All scopes can send `requestReviewGuide { repoId, prUrl, refresh? }` and `requestReviewGuideFile { repoId, prUrl, path }`. The `reviewGuide` and `reviewGuideFile` replies echo an optional `requestId`. Results outside the subscription are null. Keep guide content out of the Coordinator, Shared Context and GitHub.

Run the verified combination of darwin, bundled claude-agent-acp 0.119.0 and bundled Claude CLI 2.1.354 through the shim with an empty temporary directory and an environment allowlist. Create no thread. Disable MCP, tools, settings sources and session persistence. Abort and discard results on any permission request, elicitation or tool call. Count generation during drain and stop the process group on forced interruption or after ten minutes. Do not retry or switch engines.

Delimit title, body and diff as untrusted data. Limit input to 256 KiB total and 32 KiB per file. Validate JSON fields `purpose`, `steps[{title, reason, refs[{id, side?, line?, note}]}]`, `humanDecisions[]` and `testFocus[]`. Resolve paths from supplied file and hunk IDs, check old and new line numbers, downgrade uncertain lines to hunks or files and discard unknown IDs. Referenced and unreferenced files must form a complete, disjoint partition. Failure codes are `auth_required`, `engine_unavailable`, `engine_version_unverified`, `diff_unavailable`, `invalid_output`, `tool_attempted`, `timeout` and `engine_error`.

Only trusted Coordinator turns may call these three tools. Invalid arguments return `-32602`, forbidden calls return `-32004`. Goal and subscription proposals create a single pending Decision. Only local or full owners may resolve it. Approval applies the change atomically.

### Read-only inspection and review snapshots

Coordinator, review and explore use the five inspection tools above. Reject secret paths, traversal, symlinks, submodules and binary data. Folders and Git-free workspaces reject `ref`. Explicit `HEAD` resolves to the pinned review commit, assigned worktree HEAD or default base branch in that order. Git reads default to the pinned review commit, then the assigned worktree, then a committed blob. Allow HEAD, branches, tags, origin refs, reachable commit and tree IDs, caller pins and same-Project checkpoint refs. Only review may call `submit_review`. Both the default `git_diff` target and verdict refer to the captured snapshot. Reject a different Worker or tree.
