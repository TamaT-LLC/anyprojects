English | [日本語](../01-product-spec.md)

# 01. Product, features and UI

## 1. Overview

**AnyProjects** is a local-first control plane. It connects locally installed coding agents authenticated with the developer's subscriptions (**Claude Code / OpenAI Codex / Google Antigravity / xAI Grok Build**) through **ACP (Agent Client Protocol)** so they can collaborate in one project.

* **CLI** — `anyprojects` (alias `anyp`)
* **Platform** — macOS first, with a resident `launchd` daemon, Electron desktop shell and Web UI.

---

## 2. Core features

### 2.1 Coordinating Workers across engines
* A **Chat** can start independently and belongs to at most one Project. Each Project owns any number of Chats and repositories, one persistent **Coordinator Thread**, Tasks and Shared Context.
* A Chat can edit files in its own folder and, while filed, consult project information and repository summaries. The Coordinator launches Workers and manages tasks.
* When repositories are connected, one is the default. The Coordinator follows it. Each Worker stays bound to the repository or Git-free **Workspace** selected at creation. For work across repositories the Coordinator assigns separate Workers and combines their results.
* **Coordinator** responsibilities are limited to user dialogue, scoping requirements, launching parallel Workers on suitable engines (`spawn_worker` / `fork_arena`), reviewing deliverables and updating Shared Context. **It must never edit repository code itself.**
* **Workers** implement, test and investigate in their assigned Git Worktree or private directory. On completion, blockage or a question they must return a structured report through the built-in MCP `finish` tool.
* **Engine selection**
  * Override project defaults for engine, model and effort per task. For example, use Claude Fable as Coordinator, Grok Build for broad exploration, Codex for parallel implementation and Antigravity for cross-review.

### 2.2 Nonblocking side tasks with `/btw`
Spin off a fix or investigation during a discussion without disrupting Coordinator context or blocking inference.

* **Launch**
  1. Send `/btw [--engine <id>] [--from <workerId>] <instructions>` from the composer.
  2. Select a repository or Workspace there. The server launches a Worker directly from `BtwRequested` **without a Coordinator LLM turn**.
  3. Only a `btw_spawned` item with `wakes: false` enters `coordinator_inbox`. The next turn's preamble reports the background `/btw` job without forcing a wake.
* **Branch origin**
  * Use the current commit SHA of the selected local base branch without a network `git fetch`.
  * `--from <workerId>` inherits the source repository and branches from its checkpoint or Worktree base. Workspace cannot be a source.
  * Exclude uncommitted main-checkout changes.
* **Display and notifications**
  * Show only a compact **`btwChip`** in the Coordinator timeline, with a status badge and link to the Worker, outside conversation messages.
  * Report `/btw` Worker completion and questions directly through native OS notifications and Task Board.
* **Read-only variant (`/ask` or `/btw --read-only`)**
  * Deny changes at the target. Ordinary Git reads need no new Worktree. Branching from history uses a read-only detached HEAD.

### 2.3 `/fork` and Arena for best-of-N comparisons
Compare actual outputs and results from different approaches or engines under identical conditions and choose one.

* A **single `/fork`** inherits the conversation target. With Git, branch a Worker Thread and Worktree at the selected turn's Git Checkpoint Ref and conversation position (`fork_from_seq`). Workspace inherits conversation without copying files. Use ACP `session/fork` as the fast path on the same engine with `caps.fork === true`. Otherwise use deterministic Rehydration, including across engines and on engines without `fork` support such as Grok.
* **Arena (`fork_arena`)**
  * Without Git, Compare defaults to isolated workspaces. With Git, choose this option explicitly (`workspace: true` in `fork_arena`). Each Worker starts in a separate empty directory. Git comparisons use one repository for all candidates.
  * Run 2–4 engines (e.g. `["claude", "codex"]`) concurrently with **the same `baseCommit` (Checkpoint Ref), task prompt and `SharedContext` version** for fairness.
  * **Worktree setup hook** — Worktrees do not inherit `.env` or `node_modules`. Configure `worktreeSetupScript` per Project to run immediately after creation, for example to symlink `.env` or run `pnpm install --offline`.
  * **Start** from **Compare** in the conversation with a request and 2–4 engines. A web preview request adds identical conditions to every prompt. Edit or cancel before sending. Explicit `/arena` prompts pass through unchanged.
  * Project settings let users enable writes by Workers and Chats for each connected local folder. This defaults to off. For trusted, writable threads, the unassigned-folder permission card can enable project-wide access and approve the current operation in one click. Only local and full clients can change this setting.
  * Compare starts with `auto_trusted`. Approve or deny per candidate or approve trusted requests in bulk within the comparison. Alternatives include the project default, `standard` and `auto_worktree`.
  * Detected privileged commands need individual approval in every mode, including Compare. Review the full input and approve once on a local or full-access device. Supervisors can deny the request in the permission tray. Execution cannot be forcibly stopped once started. Detection covers commands visible in ACP requests and may miss operations inside scripts or constructed at runtime.
  * [Compare and adopt](#35-comparing-arena-outputs) by merging the winner into the base or opening a PR. Archive the rest and clean up their Worktrees.

### 2.4 Reminders
* Snooze active Workers or those awaiting review into `reminded` at an absolute or relative time, for example in two hours or tomorrow at 9 am.
* They move from the active left list to Reminders. At the deadline, notify the OS and `coordinator_inbox`, reevaluating wall-clock time after sleep.

### 2.5 Quota handoff across engines
* On `QuotaExceededError`, open a **per-engine Circuit Breaker** to stop cascading retries by other Workers on that engine.
* Deterministically construct a **Handoff Packet** from routine Worker `checkpoint` reports and the latest Git Checkpoint Ref without another LLM call to the old engine.
* **Default to a one-click suggestion** such as “Claude has reached its limit. Continue with Codex using the current Worktree and progress?” Automatic failover requires explicit project opt-in because permissions and billing vary.

### 2.6 Shared Context and Shared Task Board
* **Shared Context**
  * A structured document shared across project threads (`goal`, `architecture`, `decisions`, `discoveries`).
  * SQLite holds authoritative versions. Inject differences at every agent turn start to preserve knowledge across engine switches.
  * One click can export one way to a repository directory such as `docs/` for a PR.
  * **Rules from a conversation**
    * Project conversations show **Save as project rule** on user messages and completed replies. It opens a draft in the `Context` tab without using an LLM turn.
    * Save to a new `decisions` entry, which is the default, or add to a new or existing `architecture` section.
    * Keep this draft separate from the manual forms. When a draft already has text, append to it instead of replacing it. Mobile, which does not store drafts on the device, keeps them in memory for each host.
    * New sections get an unused ID, and the manual form rejects an ID that is already used.
    * Only `local` and `full` scopes can use it. Hide it for turns triggered by external input (`untrusted`), Workers that have ever run such a turn, messages whose trust cannot be confirmed, and messages whose full text has not been confirmed.
  * **Instruction files and Skills**
    * For each connected repository and folder, the `Context` tab lists `AGENTS.md`, `CLAUDE.md`, `.claude/CLAUDE.md`, `GEMINI.md`, `.gemini/GEMINI.md` and the Skill names under `.agents/skills`, `.claude/skills` and `.gemini/skills`, up to 50 Skills per repository.
    * Each item shows which of the 4 engines read it automatically with default settings. The table follows each engine's official documentation, and `INSTRUCTION_ENGINE_SUPPORT` in `@anyprojects/contracts` is authoritative. Claude reads `AGENTS.md` only when there is no `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md`. When a file such as `CLAUDE.md` is a link, its target is not checked, so the UI says an engine may read it. Antigravity reads `.gemini` only in the home folder, and no engine documents reading `.gemini/GEMINI.md` or `.gemini/skills` in a repository.
    * The server returns only existence, size and Skill folder names. It never reads file contents or follows links, and returns only the name when a root file is a link. It does not open a root or intermediate folder that has been replaced by a link. It discards results when an intermediate folder is replaced during the scan, or when a non-Git root has been replaced by a different folder since it was connected. Requests for the same root share one scan, even across connections and registrations. Scans stop after 4 seconds, and folders that could not be checked are reported separately. After a timeout, no new scan of that root starts until its pending OS calls return. The `supervisor` scope receives `REMOTE_SCOPE_FORBIDDEN`.
* **Shared Task Board**
  * List and Kanban views cover all project tasks (`queued` / `in_progress` / `review` / `merged` / `cancelled`).
  * Cards show the engine icon, latest `checkpoint` summary and **file conflicts with other Workers including uncommitted changes**. Open the assigned thread's diff and PR form there. Approval requests collect in Inbox.

### 2.7 Subscriptions for external triggers
Review a starter recipe before creating a subscription. Cron offers presets and immediate execution (`Run now`). Local Cron is trusted by default.

Operations cockpit checkup (weekdays at 09:00) and Routing and model generation checkup (Mondays at 10:00) fill in a Cron draft. A local or full user can edit the name, schedule and prompt. Nothing runs until the user saves it.

* **Sources**
  1. `github_pr` polls a selected repository with `gh` for new PRs and review comments. The Coordinator can also watch a single PR once with `watch_github_pr`. It wakes once when checks finish, reviews or comments increase, the PR is merged or closed, or the watch expires, and the watch ends at the same time. Waiting consumes no LLM tokens.
  2. `github_ci` detects CI failures on PRs or a target branch.
  3. `slack` watches selected channels for mentions and bug reports via Slack Socket Mode.
  4. `cron` schedules maintenance such as gardening or regression audits using standard five-field expressions.
* **Untrusted input gate**
  * Mark all turns triggered by external input such as PR comments or Slack messages with `trust_level = "untrusted"`.
  * Only a one-shot PR watch wakes a `trusted` turn. Its wakeup contains the validated `owner/repo`, the PR number, fixed state names and counts. It never contains text from GitHub such as PR titles, bodies, comments, branch names, user names or check names.
  * Require **explicit human approval** for Coordinator `spawn_worker` and permissions involving file changes or external communication on `untrusted` turns to prevent remote code execution via prompt injection.

The daemon clears stopped one-shot PR watches at startup and after the Coordinator successfully handles the corresponding notification. **Clear stopped PR watches** in Subscriptions runs cleanup immediately for the current project. Cleanup preserves watches in archived or trashed projects, watches with pending or in-progress notifications, active watches and recurring triggers.

### 2.8 Mobile Companion for iOS and Android
The thin Capacitor shell connects securely to the local Mac daemon for remote approvals, instructions and monitoring.

* **Three transports, all off by default**
  1. **LAN Direct (mDNS)** uses WebSocket on the local network. macOS `dns-sd` advertises `_anyprojects._tcp` without secrets or personal information in TXT records.
  2. **Tailscale** uses `tailscale serve` (`wss://`) on the tailnet.
  3. **Cloudflare Tunnel** uses `cloudflared` with either a temporary **Quick Tunnel** URL or a fixed custom domain through **Named Tunnel**.
* **End-to-end encryption (`ap-e2ee-v1`) and single-use QR pairing**
  * **Settings & status → Remote access → Pair Mobile App (QR)** issues a `MobilePairingTicketQrPayload` (`anyprojects://pair?p=<base64url>`) valid for five minutes.
  * Client and server establish transport-independent E2EE using P-256 ECDH and ECDSA with host identity pinning, HKDF-SHA256 and AES-256-GCM. After redeeming the ticket once, reauthenticate with a device-specific P-256 key (`authMethod: "e2ee_key"`).
  * **Paired Devices** distinguishes `E2EE Key` from legacy `Token`, shows public key fingerprints and supports immediate revocation of both WS and Push.
* **Mac Sleep Policy (`caffeinate`)**
  * For remote responsiveness choose `ac_only` (prevent sleep on AC power, recommended), `always` (including battery) or `off` (`-i` only during turns).
* **Mobile UX, RAM-only protection and Push**
  * `Full` uses Chat-First with one-tap switching between `@chats` and Global Home. Supervisor automatically opens [Global Home](./06-global-home-and-portfolio-plane-spec.md) with Global Decision Inbox first for fast, accurate cross-project approvals.
  * Keep conversation, shared information and PR drafts and raw tokens only in RAM, outside `localStorage` and `sessionStorage`.
  * Deliver Push via the stateless `services/push-relay`. Configure privacy (`summary` / `redacted`) and event filters (`untrusted_approval` / `permission_requested` / `worker_finished` / `worker_failed` / `quota_failover` / `reminder_triggered` / `conflict_detected`) per device. Disable lock-screen quick approvals for `untrusted` requests.

---

## 3. Conversation-centered project screen

### Switching hosts on Desktop

Open host management from the host name at the bottom left. **Connect** starts monitoring while keeping the current view. **Show** opens the selected host. Keep one local and up to four remote connections across SSH and WebSocket. At capacity, choose which remote to disconnect. Disconnecting the displayed remote returns to local. Startup reconnects local and only the last displayed remote, if any.

With multiple connections, check the host in the header, composer and permission card. Matching names include transport details. Select a row in **Other hosts** and review or answer on the destination host. Unsent attachments, Worker form input and ordinary question drafts stay in memory across switches. New project dialog input, scroll position and expanded sections reset.

### 3.1 Getting started

1. Send directly from **Message** on first use. **New chat** opens an unfiled draft. Create history only on send. Normalize the first line as the title, truncating to 56 characters including the ellipsis.
2. Select **Add to project**. **New project** suggests the editable conversation title. **New chat** within a project starts another conversation there.
3. Use **Move chat** or drag in the sidebar to change projects or unfile. Require no active turn, unresolved approval or handoff in the conversation and no unfinished source project Workers.
4. History and files remain accessible. Filing preserves previous conversation context. Leaving starts a fresh session that omits earlier messages and tool history from automatic input. Check sensitive files before moving because their location stays unchanged.

To start with a project, enter just a name in **New project** or supply a Git repository on the daemon host under **Local repository path**. The folder name becomes the suggested name. Creation opens the Coordinator.

**Settings → Repositories** connects, changes defaults and disconnects. The first connection becomes default. Removing it selects a remaining repository or returns to Workspace after the last one. Never change defaults while the Coordinator runs. Wait for active, queued, approval-pending or comparing Workers to finish before disconnecting their repository. Files and history remain. Reconnecting the same checkout at its original path in the same project resumes those Workers. Treat a different clone or unverifiable legacy registration as new and leave previous Workers disconnected.

The initial Coordinator example is a draft until sent. Choose `/btw`, `/ask`, `/fork` or `/arena` from **Commands** in the composer. The composer also selects engine, model and reasoning effort and stops running turns.

#### Organizing chats and projects

Open **…** in the sidebar. **Rename** edits the name, **Archive** hides it while preserving history and **Move to trash** requires confirmation. Use **Restore** under **Archive** or **Trash** at the bottom. Archives never expire. After 30 days in Trash, entries leave the app list and can no longer be restored.

Archiving a project hides its Chats and Workers. Trashing offers two choices.

- **Keep chats** (default) unfiles chats while retaining history, files, individual archive status and restoration deadlines. Restoring the project does not refile them.
- **Move chats to trash too** hides chats with the project while retaining membership. Restoring the project restores their prior states without extending earlier trash deadlines.

Both preserve local repositories, branches, Worktrees and files. Finish running, launch-pending and approval-pending work first. Worker **Archived** remains an execution management state.

### Reviewing privileged commands on macOS

Version 1 supports macOS only. Open the Inbox from the conversation notice. Check the host, conversation, full numbered arguments, working directory, reason and input paths. A warning identifies inputs whose changes cannot be checked in advance due to access restrictions. Choose **Allow once** or **Don't allow**. Starting the next turn cancels pending approval.

An authorized command has root privileges and cannot be forcibly stopped once execution begins. Only the owning device shows a password field in the Inbox when authentication is required. Passwordless execution skips this field. Cancellation ends at submission. Check the effects before making another request if the command may have run.

### 3.2 Returning to work

| Location | Display and actions |
| --- | --- |
| Below project name | Open Goal in **Context** from the shared goal heading. Search Goal, Architecture, Decisions and Discoveries and jump to matches. Review pending **Suggested updates** individually. |
| Above the Coordinator composer | **Requests** stays visible while reading history if any requests are open. **Progress** at the end of the conversation shows work outside open requests, including Workers restarted directly after their request was closed. |
| Above composer | Suggest one Coordinator action in priority order of approval, quota handoff, input, comparison, change review and shared proposals. Chats and Workers show approvals and handoffs for the open conversation. |
| **Inbox** | Collect human approvals, engine handoffs, input requests, comparisons, task reviews and shared proposals. Exclude internal `coordinator_inbox` counts. Show action meaning, origin, thread, actual input and why the request was not approved automatically. Approve external input individually. Bulk approval covers trusted requests only. Deny all includes external input. |
| Left **Chats** and **Projects** | Switch between unfiled and filed chats, Coordinator, individual Workers, comparisons, reminders and archives. **Past comparisons** groups adopted and discarded runs. The Worker header returns to Coordinator. |

The strip shows up to three open requests in order of priority. **Needs you** covers approvals, decisions, Compare selection, replies and stopped work. **In progress** includes execution, verification and handover. **Waiting** covers PR watches, the Worker queue, reminders and next steps. Each row includes the next step when set. Open **Completed** for the full history or the request count for all rows. Below 640 px, a single bar at least 44 px high counts open requests by status and opens the same actions in a sheet.

When no requests are open, the strip and mobile bar disappear. Only the reply chip remains if a target is selected. If any requests are complete, choose **Completed requests** in ⌘K / Ctrl+K from any project thread to switch to Coordinator and open the history.

**Reply** selects a request for the next message. Sending or removing the chip clears the selection. Jump to the latest report or original message across history pages, or open the linked Worker, Compare or PR. The PR link opens the single actively watched PR. It is hidden while multiple watches are active. Once all watches end, it appears only if there is a single related PR. Close eligible requests and reopen completed ones. The list explains what prevents closing. The original message shows the current status. The single suggested action and Task Board identify the related request by title.

### 3.3 Inspecting and managing work

* **Tasks** switches between list and Kanban. Count active and selection-pending Arenas once each. Open **Individual tasks** for candidate status. Requesting a task prepares a Coordinator draft and preserves any existing draft. Manually created Workers do not automatically become tasks.
* **Changes** shows Workspace Worker summaries and next steps without Git diffs or PR operations. Local UI shows the storage path created on first use. Connected Workers use their own repository and base branch.
* Review summary, next steps, conflicts and scope in **Changes** before opening individual file diffs. A progress row's **Changes** opens another Worker's changes without switching conversation subscriptions. Keep selection, conflicts, diff, PR destination and draft aligned to one thread.
* In **Settings & status**, **General** manages engines and environment and shows recent Worker results by model, **Subscriptions** external events and schedules, and **Remote access** LAN Direct, Tailscale, Cloudflare Tunnel, Mac sleep policy, QR mobile pairing and paired device and host updates. Remote Supervisor follows `@anyprojects/contracts`.
* In **Verify** on the right, switch between repository and Worker Worktree to inspect Depgraph, TLA+, Lean 4, Bombadil and UI Map. Zoom and pan SVG state diagrams and proof trees.

### 3.4 Layout and input retention

Desktop shows left navigation and conversation with details on demand at right. At 1059px or less use full-width conversation with one side overlay at a time. Close or press Escape to return. Incoming items preserve scrollback. **Latest** resumes following.

Collapse consecutive completed tools in one turn into an expandable row showing each input. Never group across running, failed or cancelled operations, messages or turn boundaries.

On same-tab reload restore the selected project, thread and drafts for conversation, shared information and PRs. Never save pairing tokens.

### 3.5 Comparing Arena outputs

In isolated workspaces, review responses, finish summaries, HTML and attached media side by side. **Select this result** keeps a completed Worker and its outputs and archives the others. You can also discard all candidates. Diffs, merges and pull requests apply only to Git comparisons.

1. Open from **Comparisons**, progress, Tasks or **Inbox**. Expand the request to inspect the common starting commit and shared version.
2. **Preview** displays actual static outputs (HTML and static builds, images/SVG, video, audio, 3D `.glb`/`.gltf` models, Mermaid diagrams, Markdown, CSV/TSV tables, and JSON/YAML/TOML/XML/SQL/text data). When no workspace preview file exists, MCP artifacts attached by the Worker (`attach_artifact` and `present_html`) or the candidate's chat reply (including Markdown, Mermaid/SVG blocks, and playable file links) appear directly in **Preview**. Show two side by side or select left and right headers for three or four. Below 756px switch one at a time with A–D. For HTML pages, fit the pane or fix desktop (1280px) or mobile (390px) width. Managed HTML pages and scrollable previews (images, Markdown, tables, data, artifact lists, and chat replies) can synchronize vertical scroll ratios. Clicks, input and independent scrolling regions remain separate.
   Mobile and remote clients display isolated HTML, media (up to 2 MiB) and text-based previews without opening another port. **Local app** requires a local connection.
3. Start with **Summary** when neither preview files nor MCP artifacts are present, or after adoption or discard. Show completion reports, formatted chat responses (with Markdown, diagrams, and clickable file previews), attached artifacts, unchecked items, latest turn check commands and execution status, and change size. `Ran` indicates tool completion only. Inspect **Code** and conversation links for details.
4. Locally, **Set up a preview** drafts a request in each conversation. Use a static build (`dist/`, `build/`, `out/`, `storybook-static/`, etc.), standalone `preview.html`, images/SVG (`preview.png`/`.svg`), video/audio (`preview.mp4`/`.mp3`), 3D models (`preview.glb`/`.gltf`), Markdown/diagrams/data (`preview.md`/`.mmd`/`.csv`/`.json`), or MCP `attach_artifact` / `present_html`. Explicitly enter a trusted loopback URL in **Local app** for an already running app. Authentication, external communication or storage dependencies may break. Never start builds or development servers automatically.
5. **Choose** shows the selected summary, caveats, destination and treatment of alternatives. Review again if changes or execution status update. Explicitly confirm merge, PR creation or discarding all. **Back to comparison** returns from a candidate conversation.

### 3.6 Reviewing image, video and audio artifacts

Agent-generated media and independent verification captures (e.g. Playwright screenshots and failure recordings) remain immutable **Media Artifacts** after sandbox removal or Worktree cleanup in three places.

1. **Timeline** displays Worker `attach_artifact` output at turn end in a **Media Strip** with fixed-size thumbnails, click-to-enlarge Lightbox, `<video controls playsinline>`, and `<audio controls>`. Render Markdown `![alt](path)` inline only for relative paths registered in that turn. Never fetch external URLs automatically. Chat `file://` links (across Git repositories, Worktrees, non-Git workspaces, and `@chats` workspaces) stream verified audio (MP3, WAV, FLAC, OGG, Opus, M4A, AAC, AIFF, WebM audio up to 100 MiB), image, and video files directly, and offer a **Preview / Source** toggle for `.md`/`.mmd`/`.csv`/`.tsv`/`.json`/`.svg` (rendered safely via scriptless `<img>` data URLs). Closed fenced ` ```svg ` blocks in Markdown also support safe `<img>`-based **Preview / Source** toggling.
2. **Evidence cards** show **Captured Media** immediately above log summaries for `VerificationRun` and Phase 8 `AC-804` Non-Git Workspace runs. Play failure recordings or enlarge screenshots there.
3. **Changes** presents **Before / After** binary image and video previews excluding SVG pinned to Git Blobs at listing time. Additions and deletions show one side. LFS pointers show guidance.
4. **Remote access and untrusted content**
   * Local and directly authenticated remote clients such as `tailscale serve` seek via short-ticket HTTP `Range` streams. Mobile Companion and other `ap-e2ee-v1` clients use encrypted chunks and RAM-only `Blob URL` references discarded immediately on revocation, host switch or backgrounding. For WebM on iOS return cached on-demand H.264 from isolated host `ffmpeg` if available, otherwise suggest desktop playback or installation.
   * Never fetch or decode `trust_level = "untrusted"` media before an explicit click. Mark videos evicted by the storage limit (default 5 GiB) with the reason instead of broken links.

### 3.7 HTML previews in chat

In regular Chat, choose `/diagram` from the menu or send it on its own to toggle diagram mode. You can also enable it with **Explain with diagrams** on the welcome screen or **Diagram** at 640px and wider. If the engine already provides that command, submitting it invokes the engine command. Choose the AnyProjects menu entry to toggle diagram mode. Only trusted turns receive the diagram guidance in the prompt preamble. History keeps the user's own message.

Each `present_html` result has its own timeline card with copy and expand controls. Trusted scriptless diagrams open immediately in a shadow root when the renderer can rebuild them using allowed HTML, SVG and CSS. If the renderer would omit unsupported content, desktops with isolated preview offer a click to open it. Mobile and other environments show the supported content with an omission notice. **Source** shows the original. In regular Chat, select text in a diagram or assistant reply and choose **Ask about this** to quote it. The question waits for you to send it. Markdown HTML fences remain code blocks.

Untrusted input carries a warning. Untrusted, scripted and unsupported documents open in source view. Verified macOS Desktop warns that WebRTC and similar channels may transmit data. Only **Show preview** on that card starts execution. Permission does not persist. Browsers, Windows and Linux Desktop, Android, iOS, older main processes, disabled sandboxes and tokens left in the page or base URL restrict the card to source view.

#### Interactive surfaces in chat (#124)

Choose **Open surface** on a `present_interactive` card to open it beside the conversation or full screen on narrow displays. The HTML preview device gate applies. In `source-only` mode you can inspect the source. On supported devices, inspect each surface before choosing **Run surface**. Never enter passwords or other secrets.

Interactive Surfaces in the Inbox lists only the latest unsubmitted revision of each surface per thread. Open in conversation focuses the original card. Submission clears the entry until a newer revision arrives. Archived and trashed threads are excluded.

Resume a draft in the same conversation. Choose **Review submission**, check all fields and press **Submit** to post a user message to that conversation. **Cancel** returns to editing. For a submitted revision, **Resubmit** opens a new review. Untrusted content, old revisions and supervisor access are read only.

## User message attachments

New chats and existing Chat, Coordinator and Worker threads accept images and files via picker, drop or paste in the composer. Mobile uses the picker. Each send allows 10 files totaling 50 MiB, up to 15 MiB per image and 20 MiB per general file. Once uploaded, attachments alone can be sent. Audio and video attachments expose an inline Play toggle alongside a separate download button; general files and SVG remain download chips. Exclude bulk cross-project instructions and side tasks created by slash commands.

## When a decision is needed

The workspace opens with the conversation and composer in focus. Attention counts blocking items first and shows the advisory count only when nothing is blocking. At most one next action appears immediately above the composer. The right pane starts closed and opens on demand with Decisions and Evidence.

## Unread replies

Chats, non-silent Coordinator replies and direct replies to user prompts in Workers count once complete and nonempty. Existing history is excluded on first use. The window title shows the number of unread threads. Viewing the bottom of a visible conversation in the focused window or sending a prompt marks it read. The device stores up to 500 read positions per host.
