English | [日本語](../04-frontend-sync-and-roadmap.md)

# 04. WebSocket synchronization, SolidJS Store and implementation roadmap

## 1. WebSocket protocol and server invariants

Desktop (Electron WebView), development browsers, and Tailscale remote clients use `127.0.0.1:<port>/ws` to synchronize with `apps/server`. Mobile Companion encapsulates the same WebSocket RPC frames in `ap-e2ee-v1` E2EE over dedicated LAN Direct, Tailscale or Cloudflare Tunnel routes.

### 1.1 Five server invariants
* **I1 (commit first)** — Finalize `messageId` (`mid`) at message start. Send Durable Delta `message.started { item }` for that `mid` before any `stream` frame.
* **I2 (pull conflation)** — Track `sentOff[mid]` (sent UTF-16 offset) per WebSocket and send `liveBuffer[mid].slice(sentOff[mid])` at flush. On slow links like Tailscale skip sending when `ws.bufferedAmount` exceeds threshold and automatically combine into one larger slice at next flush.
* **I3 (flush before completion)** — Immediately before the `message.completed { id, len }` Durable Delta flush the unsent `mid` tail. After `message.completed` never send that `mid` another `stream` frame.
* **I4 (surrogate safety)** — Measure `off` and `len` in JavaScript `string.length` (UTF-16 code units). Never split a surrogate pair.
* **I5 (exact equality)** — On `MessageCompleted` the `main.db` stored value `text` must exactly equal the accumulated ephemeral string.

### 1.2 Wire frames per `@anyprojects/contracts`

#### HTML card synchronization

`snapshot`, `threadHistory` and `delta` (`htmlArtifact.presented`) carry `kind: "html" | "interactive"` metadata only. A visible card sends `requestHtmlArtifact { requestId, projectId, threadId, artifactId }` and handles the `htmlArtifact` response locally. Local clients and direct remote or E2EE clients with supervisor or full scope must match subscription and membership before and after the read. Mismatches and missing bodies return `NOT_FOUND`. There is no HTTP delivery.

The client requests bodies in order, with up to four requests in flight. Disconnecting or switching projects cancels both pending and queued requests. The server allows eight concurrent reads per connection and returns `BUSY` for valid requests beyond that limit. Expanding or collapsing a card and receiving identical metadata in a history response preserve the running iframe.

`IsolatedHtmlFrame` uses `sandbox="allow-scripts"` and CSP-prefixed `srcdoc`. Height reports must match the source window and `origin === "null"`. Limit updates to four per second and 120–640 px. If several reports arrive within 250 ms, apply the latest height once the interval elapses. Starting a third preview stops the oldest. Leaving the viewport or loading twice also destroys the frame. An ID marker in `sessionStorage` during loading prompts explicit retry after an abnormal exit.

#### Surfaces and drafts

`ProjectThreadSummary.pendingInteractiveCount` and `pendingInteractive` carry counts and metadata for unsubmitted surfaces at the highest `revision` per thread and `surfaceId`, independent of history pagination. Sidebar, project and host totals count them as input requests. Batch permission actions exclude them. Presentation and submission both update via `htmlArtifact.presented`.

The `requestHtmlArtifact` response includes the surface `schema`. All scopes can use `requestSurfaceDraft`. Saving via `saveSurfaceDraft` and submitting require local or full access. The draft response is `surfaceDraft`. Debounce saves by 400 ms per host. Flush before review, stop, host switch, backgrounding or disposal. Preserve unsaved changes while unverified or in the background. Backgrounding stops execution until the next explicit start. If an older revision has unsaved changes, users can identify and discard them from either the old or the new revision.

The single iframe in `ap-chat-stage` becomes full screen at widths below 1060 px. It shares the two-frame limit with regular HTML. Validate the `postMessage` v1 source, opaque origin, generation token, increasing seq and 64 KiB limit. Apply separate limits of 30 messages per second to `resize` and to all other messages combined. The child coalesces input and height changes separately and sends the latest values before requesting review. Invalid input displays an error and blocks review and submission until valid input arrives. The initial `ready` and `state` restore input. When the user clicks Stop or Review in the parent, the parent sends `ready`. The child flushes any pending `draft` before echoing the request’s `seq` in `ready.flushSeq`. If no matching reply arrives within 500 ms, Stop proceeds and Review stays closed. A `requestSubmit` only opens a frozen review in the parent. Reconnection and synchronization never submit.

#### Starting and moving unfiled chats

- Initially subscribe to `@chats` and display a draft. `StartChat` takes first body, ID, and engine settings. Start unfiled when `projectId` is absent or `null`. Keep the draft until success notification.
- `MoveChat` takes source, conversation ID, optional `expectedRevision` and `destination`. Destinations are unfiled (`unfiled`), existing (`project`) or new (`new`). Creation and moves require local or remote `full` access.
- `HandoffChatToCoordinator` is available locally and to remote devices with `full` access. In a project, one click sends the conversation to its primary Coordinator. For an unfiled Chat, selecting a project or creating one from the Chat title saves the move and the prompt together. A full queue or a pending approval or synchronous question leaves the Chat in place.
- The prompt includes user and assistant messages from `chatContextStart`, attachment names and up to 20 relative workspace entries. Long transcripts keep the opening request and recent messages. An idle Coordinator starts immediately. A user turn uses the single **Send Next** slot. The scheduler interrupts or defers autonomous work. On success, the client selects the target Coordinator unless the user has navigated elsewhere. Replaying the same `commandId` returns the original receipt.
- Invalidate both delta caches and synchronize both sets of subscribers to current snapshots. Use global `threadSummaries` in the sidebar and subscribed threads only for bodies. Include parent paths `localChatsPath` and `localProjectsPath` only locally.

#### Sidebar and restoration

- Local and remote `full` users can organize chats and projects. On disconnect before confirmation refresh the list on reconnect without resending commands.
- Resync changed subscriptions by snapshot. Send lists to other subscriptions and delta reconnects via `threadSummaries`. When `libraryItems` is present replace all visible project and thread summaries and archive and trash lists. Exclude hidden conversation bodies.
- If a subscribed project becomes hidden put the original ID in `redirectedFrom` and send an unfiled snapshot. Ignore it on devices already switched elsewhere. Keep moved unfiled chats open and show a new chat if the selected conversation becomes hidden.

#### Clearing stopped one-shot PR watches

- Bulk cleanup sends `PruneStoppedPrWatch` with `projectId` and `subscriptionId` for each candidate. Require local or remote `full` access. The server rechecks the watch and notification processing status immediately before deletion.
- If an older daemon returns `UNSUPPORTED_COMMAND`, prompt the user to update. Never retry with the individual `DeleteSubscription` command.

#### Model selection

- Select per-engine model and reasoning effort in the composer and Worker form. Search all engines, disambiguate names by engine and leave settings unchanged while browsing.
- `requestModelCatalog` takes `requestId`, `engine`, and optional `threadId`. Return `modelCatalog` only to the requester. Require local or remote `full`. Never access unsubscribed threads. Listing creates no messages or sessions and advances neither event log nor sync sequence.
- Prefer models advertised by connected sessions. Initially use Claude aliases, Codex local cache or bundled list and Antigravity and Grok CLI lists. Retain defaults and manual ID entry when lookup fails.
- Pass selection through `StartChat` on first send, `SwitchEngine` for saved conversations and `CreateThread` for new Workers. Separate last choices by conversation and engine and keep up to six recent models. Desktop persists only project-specific new-chat settings and this history across restarts. Browsers discard them at screen session close.

#### Repository connections and targeting

- `CreateProject` accepts optional `rootPath` and `repoId` and retains legacy path creation. The first path (`rootPath`) is primary. Attach `additionalRootPaths` in order, validate the common base branch for Git only, and save all connections together. Non-Git directories become local folders (`kind: "folder"`). One writable Worker per folder can edit in place while read-only Workers run concurrently. The Coordinator runs in a private Workspace. Diffs and pull requests require Git. Local folders use manifest verification. Folder picker `requestRepositoryDirectory` browses daemon directories under creation permissions. `AttachRepository`, `SetPrimaryRepository`, and `DetachRepository` require local or remote `full`.
- `repositories.changed` returns `projectId` and all connected `repositories`. Replace only that Project's list in Store. Apply `worktree.removed` and `thread.upserted` for primary changes in the same delta.
- In `CreateThread` and `BtwRequested` omit `repoId` for default, use `null` for Workspace or a string for explicit selection. Coordinator creation disallows `repoId`. `--from` requires a Git source while `ForkThread` follows the source including Workspace. `StartArena` uses one Git repository or isolated workspaces (`repoId: null`, `baseCommit: ""`). Each candidate runs under `<dataDir>/workspaces/<projectId>/<workerThreadId>`. Selecting a completed result records no Git verification or merge. Selecting another connection from a disconnected Worker uses that connection's branch. Comparisons specifying `fromSeq` require the original connection.

* **Server -> Client (`ServerFrame`)**:
  * `{ t: "snapshot", epoch, seq, state }` on first connection, `epoch` (server generation) mismatch or large gap. Produce a self-contained snapshot merging synchronous `better-sqlite3` reads and live in-memory `stream` text in one event-loop tick. Bound each active thread's timeline to the trailing `DEFAULT_SNAPSHOT_TIMELINE_LIMIT` (default 80) items and additively attach `timelinePagination[threadId] = { hasMore, oldestOrdinal, olderUserMessageIds?, hasMoreUserMessages? }`. Older clients without `requestTimelinePage` support (such as v0.3.2 mobile) safely ignore `timelinePagination`, display the most recent 80 items per thread, and immediately benefit from smaller snapshots. Always retain `streaming` messages, `running` tool calls, `pending` permissions/elicitations, all turns referenced by included items/requests/verification runs, active Compare (Arena) worker turns and latest-turn tool calls, and each thread's latest turn.
  * `{ t: "timelinePage", requestId, threadId, itemIds, items, turns, elicitations?, permissions?, hasMore, oldestOrdinal, error? }` responds to `requestTimelinePage` with items, referenced turns, and associated settled elicitations/permissions in ascending `ordinal` order (without advancing server `sentOff`), or rejects unauthorized, hidden/archived/trashed, cross-project, or `@global` requests with empty results and `error: "NOT_FOUND"`.
  * `{ t: "routingOutcomes", requestId, projectId, summary }` answers `requestRoutingOutcomes`. `summary` is `null` for unsubscribed or hidden projects, `@global` and `@chats`. Snapshots and deltas never include outcomes.
  * `{ t: "delta", prevSeq, seq, ops }` must include the project’s preceding `seq` as **`prevSeq`** because `event_log.seq` spans projects and single-project subscribers must detect real gaps.
  * `{ t: "stream", mid, off, text }` goes only to active messages of visible threads subscribed through `liveThreads`. Limit hidden Worker activity previews to lightweight 1 Hz summaries.
  * `{ t: "stream.reset", mid, text }` synchronizes full current in-flight messages at once on visible thread change or delta catch-up reconnect after brief disconnection, avoiding partial offset resume branches.
  * `{ t: "body", mid, text }` repairs client `text.length !== len`.
  * `{ t: "arenaPreview", requestId, arenaId, previews }` returns each candidate's `threadId` and `kind`. For `site` or `image`, include the relative path (`entry`) and modification time (`modifiedAt`). Local clients receive a temporary URL. Remote clients receive `srcdoc` for sites or `dataUrl` for images. For `unavailable`, use `reason` to distinguish a missing Worktree, a pending build, absent output, unreadable files, and size overflow.
  * `{ t: "mediaTicket", requestId, url, expiresAt }` / `{ t: "mediaOpened", requestId, transferId, mimeType, totalBytes, sha256 }` / `{ t: "mediaChunk", requestId, transferId, offset, dataBase64Url, eof }` / `{ t: "mediaError", requestId, code, message }` respond to [Media Artifact delivery](./02-backend-and-data-spec.md#7-media-artifact-cas-and-delivery). Snapshots include server-determined `mediaDeliveryMode: "direct_http" | "e2ee_chunk"` with up to 50 recent entries per thread or verification run and paging for older entries. In `delta` deliver as `ProjectionOp` the events `mediaArtifact.recorded` / `mediaArtifact.evicted`.
  * `{ t: "mobile.pairingTicketIssued", commandId, qrPayload }` contains single-use QR pairing information only for the local connection issuing `IssueMobilePairingTicket`.
  * `{ t: "system", event }` carries daemon-wide `DeviceTokenIssued` / `DeviceTokenRevoked` / `TailscaleStatusUpdated` / `DaemonDrainChanged` / `CompanionTransportStatusUpdated` / `CompanionRoutesUpdated` events.
* **Client -> Server (`ClientFrame`)**:
  * `{ t: "subscribe", projectId, epoch?, lastSeq?, liveThreads }`
  * `{ t: "requestBody", mid }`
  * `{ t: "requestTimelinePage", requestId, threadId, beforeOrdinal, limit? }` fetches older history (`ordinal < beforeOrdinal`, capped at `MAX_TIMELINE_PAGE_LIMIT` = 200) for an active, visible thread belonging to the client's subscribed `projectId` (including `@chats`; `@global` is rejected). Remote `supervisor` connections are permitted within their subscribed scope.
  * `{ t: "requestRoutingOutcomes", requestId, projectId }` fetches routing outcomes for the subscribed project. Clients send it each time Project Settings opens (including reopening it on the same project), after a reconnect while it is visible, and from the refresh button. Remote `supervisor` clients may also use it.
  * `{ t: "requestArenaPreview", requestId, arenaId }` and `{ t: "releaseArenaPreview", requestId }` are transient requests. Ignore stale responses and releases. Only local previews allocate a listener.
  * `{ t: "media.issueTicket", requestId, target }` for `local` / `direct_remote` only (server rejects `e2ee`), plus `{ t: "media.open", requestId, artifactId, preferMp4? }` / `{ t: "media.readChunk", requestId, transferId, offset, length }` / `{ t: "media.close", transferId }` for `e2ee` chunks, also viewable with remote `supervisor` scope.
  * `{ t: "clientPresence", foreground }` reports foreground/background status from mobile shells and other clients so the server can suppress Push.
  * `{ t: "command", commandId, payload }` uses the client-generated ULID for user messages as both authoritative `messageId` and idempotency key.
* **E2EE envelope (`E2eeHandshakeFrame`)**
  * On `ap-e2ee-v1` never transmit plaintext `ServerFrame` / `ClientFrame` directly. After `e2ee.clientHello` → `e2ee.serverHello` key agreement encrypt within `e2ee.box { seq, iv, ct }`. Send `e2ee.auth.pair` for pairing or `e2ee.auth.resume` on reconnect. The server returns authentication and the encrypted route hint key via `e2ee.auth.ok` (`routeHintKeyHex`).

---

## 2. Zero-flicker SolidJS frontend

### Per-host synchronization on Desktop

`HostSessionPool` keeps a `HostRuntime` for each connection and mounts only the displayed workspace. Web and Mobile retain a single runtime. Desktop requests a full snapshot on every connection. State updates and commands wait for the `epoch` ownership check, including the initial default subscription. A duplicate stops the later connection and shows the first host's name with retry and disconnect controls.

Background subscriptions keep the last project with `liveThreads: []` and `foreground: false`. Body repair and history retrieval resume on display. The current attachment transfer can finish. The rest wait for the foreground. After Desktop confirms host removal, dispose its runtime before clearing host-specific storage and model preferences.

### Privileged command synchronization and input

Reconcile active `privilegedCommands` by operation ID. Older servers default to an empty list and `privilegedCommandsSupported` set to false. Preserve references on `privilegedCommand.upserted` and retain terminal cards until dismissal, reload or host switch. Durable states are `awaiting_approval`, `approved`, `started` and the terminal states `finished | denied | cancelled | expired | interrupted`. Disable actions at zero on the shared clock and wait for server confirmation.

Only a synchronized foreground local connection or full E2EE device may send `privileged.request` with the daemon's `command.hostId`. Use a dedicated path for `approve`, `deny`, `submit`, `cancel` and `resume` without automatic retries. Handle `privileged.result` and owner-only `privileged.session` in either order. Query relevant operations on reconnection and foreground return. The owner retrieves output summaries with `resume` on terminal updates. Restrict `supervisor` and `direct_remote` to viewing request details and status.

Only the owner can cancel during `starting` and `awaiting_secret`. Render at most one input in the Inbox during `awaiting_secret`. Clear it immediately after reading and again on disposal. Exclude the value from state, drafts, unsaved changes, logs and Web Storage. Show progress only during `submitting`, `running` and `cancelling`.

### 2.1 `createStore` structure and application rules
* **Single text field** — Store message content **only in `store.items[mid].text`**. Never split streaming buffers and finalized message arrays.
* **`onDelta(frame)`**:
  * Discard `frame.seq <= store.seq` as duplicate.
  * Treat `frame.prevSeq !== store.seq` as a gap and resend `subscribe`.
  * Apply atomically via `batch(() => { applyOps(frame.ops); setStore("seq", frame.seq); })`.
* **`onStream(frame)` (`computeStreamAppend`)**:
  * Discard immediately if `items[frame.mid]` is absent or `status !== "streaming"` (already `complete` / `interrupted`).
  * Given `have = item.text.length` resubscribe if `frame.off > have`. If `frame.off <= have` trim overlap and append only `frame.text.slice(have - frame.off)` via `setStore("items", frame.mid, "text", prev => prev + suffix)` for full idempotency.
* **Applying `message.completed { id, len }`**
  * Only when `items[id].text.length !== len` request repair via `requestBody(id)`.
  * Normally on match **leave `text` untouched and execute only `setStore("items", id, "status", "complete")`**. Preserving DOM text nodes prevents duplicated content and scroll jumps on completion.
* **Hidden tabs** — During `document.hidden` concatenate incoming text only in a plain Map. On `requestAnimationFrame` (or return to `visibilitychange`) apply once to `setStore`.
* **Mobile handoff and RAM-only protection** — When `WorkspaceWsClient.switchEndpoint()` changes route (`lan` / `tailscale` / `cloudflared`), perform `clearPendingStreams()`, clear delta timers, release Arena previews and reset reconnect state before opening another socket. Use `subscribe(epoch, lastSeq, liveThreads)` for flicker-free recovery preserving the single `items[mid].text` field. Under `isMobileShell()` keep conversation, shared and PR drafts and raw tokens only in RAM. Optional per-host model recents `anyprojects.mobile.models.v1:<hostId>` are the preference exception.
* **Project switching** uses one subscription procedure for restored selections and user actions. Never reuse another project's `lastSeq`. Request fresh snapshots even on reconnect during switching. Late snapshots from old projects must never revert selection.
* **Diff review** sends `requestDiff` to the Git-connected target while preserving conversation `liveThreads`. On connection changes and reconnect snapshots discard stale diffs for Coordinators changing primary and Workers losing connections. Treat responses missing `repoId` as failures. Retain previous results and suggest retry.

* **Arena previews** use [connection-scoped delivery](./02-backend-and-data-spec.md#6-arena-preview-delivery). Keep URLs in components only, outside Store and `sessionStorage`. Render validated responses only when current request and comparison IDs match. Release after eight seconds without response and continue from Summary.
* Set `sandbox="allow-scripts"` and `referrerpolicy="no-referrer"` on iframes. Load on first display and retain the same frame across mode and width changes. Synchronize managed pages only. Verify source window and opaque origin and forward only finite scroll ratios from 0 to 1. Local manual attachment accepts only HTTP(S) URLs with ports on `localhost`, `127.0.0.1` or `[::1]`. Reject credentials, queries, fragments, and ports shared with UI, daemon or another candidate.
* **Conversation history** groups by IDs, message boundaries, and tool status. Never copy bodies or rebuild groups on stream updates. Prepend fetched older pages via `prependTimelinePage` without duplicating IDs or overwriting existing `items[mid]` (especially live `streaming` text) or `turns`, preserving scroll position via the `scrollHeight` delta. Discard stale `timelinePage` replies after project switches, thread switches, `switchEndpoint`, new snapshots, `epoch` changes, or request timeouts.
* **Media playback and RAM-only lifecycle**
  * During direct HTTP `<video>` playback, on ticket expiry (`403`) renew and resume preserving `currentTime` and playback state.
  * On E2EE and mobile a single `MediaSessionManager` manages transfers by `(hostId, artifactId, sha256, byteOffset)`. On handoff (`switchEndpoint`) resume from retrieved `byteOffset` and verify `sha256` at completion. Limit RAM `Blob` cache by LRU to 32 MiB total images and one video up to 48 MiB. **On host change, revocation or backgrounding immediately abort transfers, detach `<img / video src>` and execute all `URL.revokeObjectURL`.**
  * Gate `trustLevel === "untrusted"` artifacts across Media Strip, Markdown, Evidence, Diff, and automatic prefetch. Before explicit click forbid ticket issuance, `media.open`, prefetch, and setting `src`/`poster`.

### 2.2 Streaming Markdown and Shiki rendering
* Use **one block-based Markdown renderer throughout** to prevent layout shifts and flicker from switching renderers on completion.
* Memoize closed paragraphs and completed code blocks. Reparse only the single active tail block.
* Immediately establish code block height with monospace plain text and fixed `line-height`. Asynchronously apply only token colors (CSS classes or inline colors) generated by Shiki in a Web Worker. Unchanged line height prevents shifts.
* Evaluate inline images `![alt](path)` before links. Only when `(turnId, relativePath)` matches a registered `MediaArtifact` for this turn resolve to fixed `artifactId` and render with `width` / `height`. Keep external `http(s)://` images as text or links without automatic fetching.

### 2.3 Language preferences and verification

Web, mobile, macOS tray, and notifications default to `system` and follow OS or browser language. Switch immediately to `ja` / `en` in General settings. Match dictionary keys and placeholders across languages and synchronize HTML `lang` and desktop preferences. Keep the English terms Tasks, Task Board, Context, and Shared Context even when the UI locale is Japanese (`ja`).

Open Depgraph, TLA+, Lean 4, Bombadil, and UI Map from Verify in the right pane or Work on mobile. Render state diagrams and proof trees in SVG with zoom and pan in the expanded view.

Verify keeps all four tabs accessible, even with zero results. From the repository view, request a read-only proposal from the Coordinator for all layers or an empty layer. The prompt includes the repository name and live counts. The Coordinator asks before starting Workers or making changes. Switch back from Worker views to request a diagnosis. Settings links to Verify and helps connect a Git repository.

---

## 3. Implementation roadmap and definition of done

### Phase 0 — Four-engine ACP conformance and golden tests (complete)
- [x] `pnpm` monorepo with `@anyprojects/contracts` / `@anyprojects/acp-adapters`
- [x] Transport filtering for `_` notifications, non-JSON removal and unknown `_` request replies with `-32601`
- [x] Live `claude-agent-acp` / `codex-acp` / `agy acp` / `grok agent --no-leader stdio` coverage of `initialize` and `EngineCaps` golden tests

### Phase 1 — Event sourcing and simultaneous Claude and Codex support (complete)
- [x] Native `process-shim` (`setsid` and lifeline EOF cleanup), `flock` singleton and seven-step recovery
- [x] `main.db` (all DDL, `EventSink` and upcasters) and `journal.db` (250–500 ms UPSERT)
- [x] Turn state machine (`requested -> dispatched -> streaming -> completed | failed | interrupted`) and invisible Git Checkpoint Refs with temporary `GIT_INDEX_FILE`
- [x] End-to-end Claude Code and OpenAI Codex `session/new`, prompts, streaming, approval/cancellation and recovery after daemon restart
- [x] Minimal SolidJS (`apps/web`) chat and permission UI with flicker-free WebSocket sync

### Phase 2 — All four engines, Rehydration and Worktree conflicts (complete)
- [x] Live Antigravity (`agy`) and Grok Build (`grok`) sessions, model selection and error classification
- [x] Pure `PromptComposer`, `engine_sessions` generations and primary Rehydration path
- [x] Per-repository `Semaphore(1)` for `GitWorktreeService` and intersecting-file `git merge-tree --write-tree` conflict detection including uncommitted changes
- [x] Web Worker Shiki Diff Viewer and UI integration with `gh pr create`

### Phase 3 — Coordinator Inbox, role-scoped MCP, Shared Context and Task Board (complete)
- [x] `stdio <-> UDS (0600)` MCP bridge (initial 11 Coordinator and 4 Worker tools, capability token authorization and auto-allow)
- [x] Four-layer Coordinator read-only protection including dedicated detached HEAD Worktree and automatic nudge for missing Worker `finish`
- [x] `coordinator_inbox` scheduler with debounced batching, automatic system-turn cancellation on user input and autonomous turn limit
- [x] SQLite-backed Shared Context UI (`append_entry` / `replace_section` / `propose_context_update` approval flow) and Shared Task Board Kanban

### Phase 4 — `/btw`, `/fork` Arena, Reminders and quota failover (complete)
- [x] Direct `/btw` via Brief Packet, `btwChip` UI and read-only quick answers
- [x] Checkpoint Ref plus `worktreeSetupScript` for simultaneous cross-engine `/fork` Arena, preview, summary and code comparisons and adoption confirmation
- [x] Reminders with wall-clock reevaluation and resurfacing notifications
- [x] Per-engine Circuit Breaker and Handoff Packet with one-click and opt-in automatic failover

### Phase 5 — Thin Electron shell (`launchd`), Tailscale remote access and Subscriptions (complete)
- [x] `apps/desktop` (Electron) registering `ELECTRON_RUN_AS_NODE=1` `launchd` agents, resident tray, native notifications and drain updates
- [x] Tailscale remote supervision with device pairing token authentication
- [x] Subscriptions with untrusted human approval gate (GitHub PR/CI, Slack Socket Mode, Cron)

### Phase 6 — Android and iOS E2EE Mobile Companion (in progress)
- [ ] `packages/contracts` extensions for `ap-e2ee-v1`, three transports, Push registration/notifications and four-layer verification (Lean 4 E2EE/Push boundaries, TLA+ route handoff and Bombadil mobile and Remote Access checks)
- [ ] `apps/server` P-256 ECDH/ECDSA and AES-256-GCM E2EE gateway, mDNS (`dns-sd`), `CloudflaredService`, `CaffeinateService` and Push integration
- [ ] `apps/web` QR generation, `MobilePlatformBridge` dependency injection, `MobileBottomNav` / `MobileHostsSheet`, `switchEndpoint`, three-route configuration, QR pairing UI and RAM-only protection
- [ ] `apps/mobile` (thin Capacitor iOS/Android shell, WebCrypto and Keychain/Keystore key management, binaries and icons) and stateless `services/push-relay`

## Drafts with attachments

Allocate a new chat thread ID before upload and reuse it for StartChat. Clear pending attachments on target changes. Release preview URLs on removal, send, and unmount. Prefer text when clipboard contains both text and images. Report failed transfers and remove them from the queue so remaining files can send. Load sent images near the viewport. Render sent attachments from MessageItem attachments outside the body delta stream.

## Lean UI foundation

Web colors, radii, and typography live in `apps/web/src/tokens.css` and are shared by Button, Card, Dialog, Field, Badge, Notice, and CodeWell in `components/ui/`. Cards with both privileged actions and untrusted input use a solid amber frame and a dashed inner rail, with provenance outside the body. Green is reserved for successful verification and healthy connections.

`pnpm verify` checks colors, arbitrary utility values, width conditions, and new CSS files. Files absent from `tools/ui-style-baseline.json` have a zero allowance. After reducing existing violations, run `node tools/check-ui-style.mjs --write-baseline` to lower the caps.

Tailwind v4 disables its default palette with `@theme { --color-*: initial; }`. Use color tokens directly or through `color-mix()`. The style ledger has empty `counts`, so every file has a zero allowance.

The shell uses a narrow layout below 640px and drawers for both panels below 1060px. Coarse pointers get touch targets of at least 44px at any viewport width. The main pane and Inspector each define a `workspace` container with breakpoints at 400, 600 and 800px.

`pnpm verify:ui` checks `threePaneShellIntegrity` in English and Japanese at 1280×800, 800×800 and 390×844.

## Queue and startup synchronization

Both `snapshot` and `thread.upserted` carry `Thread.queuedPrompt` and `Thread.startup`. During a turn, ordinary `SendPrompt` receives `command.ack` once the reservation is durable. The timeline gains a message only on dispatch. Reject overwrites. Check the reservation ID through `ClearQueuedThreadPrompt.queuedPromptId` for cancel and edit or `SendPrompt.consumeQueuedPromptId` for manual sending. For both unfiled Chat threads (`projectId = "@chats"`) and project threads, allow local and `full` clients and reject `supervisor`. Surface submissions and slash actions bypass the queue.
