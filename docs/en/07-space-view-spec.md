# 07 Space View specification

[日本語](../07-space-view-spec.md) · [Index](./README.md)

## 1. Purpose and boundaries (INV-SPC-005)

Space in AnyProjects presents work and pending decisions across all active Projects in an isometric office. Fixed navigation at the top of the left sidebar opens the overview. Focus in Space in a Project header frames its room. Pure functions derive placement from existing state without starting agents.

Maintain 1 Host = 1 WebSocket = 1 active project subscription. Keep exactly two existing `<aside>` landmarks (#ap-left and #ap-right). The floor reads only projects, threadSummaries, repositorySummaries, arenaSummaries and folderLocks for the Host. A single Project onSnapshot preserves this catalog. Its repositories, threads and arenas never supply the floor.

## 2. Spatial mapping (INV-SPC-007)

Project Rooms are ordered by slot indices shared by 2D and 3D. 3D always places those indices on a fixed four-column grid. 2D lays rooms out in index order on an equal-width grid of one to four columns, whose count depends only on the floor width. 2D always reserves the width of the vertical scrollbar, so its appearance never changes the column count. To assign indices, pass the previous slots into each projection, reserve surviving IDs first and assign new IDs the lowest vacant indices in input order. Apply this rule to rooms and desks within each room. An amber beacon marks rooms needing attention. Attention changes and archiving adjacent Workers leave surviving positions intact.

Reserve the central Command Desk for the Coordinator. Give each git Worker a Worktree Desk. Project reviewOf for a reviewer (role: review) as reviewOfThreadId and place the reviewer beside the subject, for example Claude beside Codex. A running or ready ArenaGroup seats candidates side by side in order in a Compare Booth, without duplicate desks. YOU moves to the focused room and stands at the inspected desk in that room.

In 3D, YOU starts in the first room when nothing is selected. Use the arrow keys to walk through rooms and corridors. Selecting a room or agent again brings YOU back to that location.

## 3. Folder Studio and synchronization (INV-SPC-006)

SessionManager FolderTurnLocks serialize one writer per rootPath across primary repoId, sharedWrite: true and additionalWriteRepoIds writable folders. Each folder has a LOCKED (1 writer) lamp and a waiting sofa. Reflect holding A while waiting for B in both studios.

WsGateway sends a complete space.folderLocks {epoch, revision, byRepoId} on initial connection, reconnect and lock or visibility changes. No DB or event_log writes occur. Clear on a new connection-confirmed epoch and replace only with newer revisions in that epoch. Discard frames from old connections. Exclude paths and hidden or archived entries. Represent invisible owners with held: true and ownerThreadId: null. Filter waiters to visible IDs and send only held to supervisor.

Thread summaries optionally include repoId, additionalWriteRepoIds, arenaGroupId, reviewOfThreadId, modelFamily and executionModel. Add optional repositorySummaries and arenaSummaries to the catalog frame. Exclude raw paths and prompts. Initialize missing collections from older senders as empty.

## 4. Thread drawer (INV-SPC-001)

Selecting a room or character keeps `<main data-space-view="true">` mounted and switches HostRuntime to targetProjectId. The Thread tab in RightInspector (#ap-right, asides[1]) provides live messages, the canonical PermissionCard, SecretInputBroker and question answers. Open full thread takes one click to reach the regular composer and InteractiveSurface. Keep zero Approve or Deny buttons on the floor.

Increment latestReqGen per request and unmount old cards. Disable decisions until loadedProjectId equals targetProjectId and activeSubGen equals latestReqGen. Recheck the card’s Host, Project, Thread and subscription generation immediately before execution. In A₁ → B₂ → A₃ discard late A₁ responses and stale clicks.

As you scroll a thread, the drawer keeps navigation and the thread title pinned at the top and the quick reply bar at the bottom.
If there is too little space for the decision buttons, both bars scroll with the thread.
Quick reply `[data-space-reply-input]` shares the full thread draft and keeps focus and text during resynchronization. On desktop, Enter sends and Shift+Enter inserts a line break. On touch and mobile devices, Enter inserts a line break. Tap **Send** or press ⌘+Enter or Ctrl+Enter to send. Enter never sends during IME composition. Use the full thread for attachments and slash commands outside Chat. Send, Stop `[data-space-reply-stop]` and Resume `[data-space-reply-resume]` require synchronization. Stop targets only the latest live turn shown. Resume applies only to idle Workers interrupted by a restart.

Select a 2D or 3D Compare booth `[data-space-booth-id]` to inspect each candidate’s model, status and conflicts. Choose Open Compare `[data-space-open-compare]` after the room synchronizes. Only opening Compare here or the full thread from the drawer enables Back to Space `[data-focus-in-space]`. It restores the selection, drawer and either the 2D scroll position or the 3D YOU position, camera center and zoom with a fresh subscription generation. Changing Host or navigating elsewhere clears this memory.

Selecting a person or desk in 3D preserves zoom and pans only as needed. Hit testing checks people, then desks and booths, then the floor. Select the booth body for its roster. Open Compare is also available from a synchronized candidate.

Click empty floor, a corridor or a vacant desk to move only YOU in up to 1.5 seconds. The dock shows the destination during travel. The subscription generation and drawer stay unchanged. Open a room from its nameplate or with Enter in the dock. Wheel zoom anchors to the cursor and pinch zoom to the midpoint. Ending a drag, pinch or cancelled gesture never triggers a walk. Hover alone never restarts rendering. With reduced motion, walks and camera changes are immediate and an unset Host defaults to Eco. Otherwise the default is Live.

## 5. Avatars and rendering budget (INV-SPC-003, INV-SPC-008)

The five drag-and-drop slots are Claude / anthropic, Codex / openai, Gemini / google, Grok / xai and YOU / you. Resolve a model override first, then a family slot (infer from engine and model when absent), then the original bundled low-poly humanoid GLB. Bundle five .vrma clips named typing, hand_raise, walk, celebrate and idle.

Live plays foreground typing, review nods, raised hands, walking, celebrations and camera pan or zoom at 24–30 FPS. Sleep seated SpringBone to stay below 1 ms/frame CPU. All idle without interaction or transition means 0 FPS. The Eco header toggle uses a static seated pose and CSS badge even while running. Eco renders 1.5-second transitions, camera interaction and YOU walking at up to 30 FPS. Releasing the keys stops walking and immediately restores 0 FPS once any minimum tap step and other motion finish.

Drive animation by rAF(now) deltas without setTimeout or setInterval. Immediately stop at 0 FPS when invisible or document.hidden, retaining textures. On unmount, Host switch or webglcontextlost release GPU resources with dispose() and fall back to 2D if still displayed.

Use antialias: false, area-clamped DPR ≤ 1.5 and < 36 MiB of GPU asset memory. Downscale to at most 512×512 via OffscreenCanvas and call ImageBitmap.close(). Share reference-counted BufferGeometry and Texture across independent VRMs. Allocate up to ten full avatars in order of YOU, selection, attention, running, focused room and remaining agents. Use instanced model-color orbs from the eleventh onward.

## 6. Binary checks and storage (INV-SPC-002, INV-SPC-004)

Require authContext.mode === "local" for upload, deletion, assignment and raw binary delivery. Remote Desktop uses bundled bodies and Mobile Companion uses 2D. Never transfer raw VRM over Tailscale or E2EE, including full scope.

The server checks GLB 2.0 magic, total length, four-byte alignment, initial JSON (strict UTF-8, up to 4 MiB and depth 64) and a single BIN required when a buffer exists. Reject duplicate chunks, trailing bytes, every uri including external, relative, data: and blob:, and ordinary GLB. Require distinct valid hips and head nodes in VRM 1.0 VRMC_vrm or 0.x VRM.

Check bufferView and accessor references, bounds and strides. Allow up to 512 primitives and 300,000 vertices both per primitive and in total. Count each POSITION accessor index once toward the total. Limit joints to 256 per skin and overall. Reject duplicates within a skin and count shared joint node indices only once across skins. Allow 64 images and 64 textures, limit each PNG / JPEG dimension to 4096 and reject sparse accessors.

Only the following 15 extensions are allowed in extensionsRequired, extensionsUsed and extensions objects at any depth. `VRM`, `VRMC_vrm`, `VRMC_springBone`, `VRMC_materials_mtoon`, `VRMC_materials_hdr_emissiveMultiplier`, `VRMC_node_constraint`, `KHR_materials_unlit`, `KHR_materials_emissive_strength`, `KHR_texture_transform`, `KHR_materials_ior`, `KHR_materials_specular`, `KHR_materials_transmission`, `KHR_materials_volume`, `KHR_materials_clearcoat`, `KHR_materials_sheen`.

At render time Three.js LoadingManager also blocks external URIs by default.

After validation store atomically at `<dataDir>/avatars/<sha256>.bin` (directory 0700, file 0600, O_NOFOLLOW). Limit each asset to 50 MiB and the collection to 500 MiB and 20 entries. Collect only unreferenced assets. Use SQLite v27 avatar_assets and avatar_slots and keep binaries out of event_log.

## 7. Verification and rollout

Layer 1 uses depgraph for browser boundaries. Layer 2 checks finite subscription, lock and rendering transitions in space-subscription-and-lock-sync. Layer 3 proves six abstract contracts in SpaceSafetyInvariants.lean. When the UI lands, Layer 4 uses Bombadil to check aside count, no floor approvals, generation changes and hidden suspension.

Wave 1 (PR-1) introduces this specification, pure contracts and formal verification. Wave 2 runs PR-2A (catalog and locks) and PR-2B (CAS and bundled assets) in parallel. Wave 3 connects 2D and the drawer in PR-3. Wave 4 validates 3D and power use.

PR-3 includes bilingual UI and Feature Map, Live / Eco controls and Bombadil checks `spaceShellAndDrawerIntegrity` and `exercisesSpaceView`. PR-4 dynamically imports Three.js and @pixiv/three-vrm with 0 KB initial bundle growth. Verify Electron file:// and Mobile builds and deliver shared loading, LOD, five slots and variant settings.

## YOU and the Context Dock

Walk with the arrow keys. On entry or after using a nameplate or the header, press N or Shift+N to cycle forward or backward. Human input comes first in order of privilege, approval, then questions, interactive surfaces and non-Worker input requests. Review follows with Worker input requests, then blocked, failed or restart-interrupted threads. Continue from the previous position when an item resolves. Restart interruptions light the beacon and receive avatar priority. In 2D it focuses the target label. Movement leaves the subscription and `data-space-request-generation` unchanged.

Use `[data-space-dock-open]` or Enter to open the nearby agent or room while retaining position and zoom. Choose an agent from the room with `[data-space-roster-thread]`. Pressing Enter again for the same target focuses the reply field or, if unavailable, the drawer container. Open next attention also switches subscriptions. Decisions never advance automatically. Once synchronized, the drawer shows stop reasons, Markdown replies, collapsed thoughts and groups of completed tool calls. Use `[data-space-open-changes]` to inspect changes.

Proximity starts at 2.6 × scale and ends beyond 3.0 × scale. A challenger must be at least 0.35 units closer. Label priority is selected, nearby, needs input, error, room, running, other, then YOU. Queued and completed agents are stationary except for a 1.5 second celebration on completion.

### 3D layout and status

Rooms measure 16 × 12 and share a floor with 1.5 units between rooms. Doorways interrupt the left and back walls. A raised Command Desk, partitioned Worktree desks and a bench in the Folder Studio distinguish the zones. A floor band connects each reviewer to the reviewed seat. A bar marks a studio with an active writer. Compare has one to six monitors based on candidate count and a green header when ready. Readiness alone never joins the attention queue.

Colors come from UI tokens. Only Eco orbs use model family colors. Room edges dim when quiet and brighten during activity. Attention and errors also light a beacon. Outer, middle and inner seat rings indicate selection, proximity and status respectively. Overhead markers show a sign for attention, an exclamation mark for errors, a dot for running and a dash for completion. Selection, proximity and status updates reuse the furniture.

Local avatar settings accept .vrm drops anywhere on a card. Enter a model ID directly or choose from trimmed, deduplicated suggestions. The library lists usage and identifies the slots and models that deletion will clear.

### Finding rooms and completed work

Press `/` on the floor or select the search button `[data-space-open-directory]`.
In 3D, the button reads “Find · /” and has the accessible name “Find room or agent…”. In 2D, it reads “Find room or agent… · /”.
Search the current Host’s rooms, agents and Compare booths by name, branch, role, model or state. Use `[data-space-directory-filter]` for Attention, Compare Ready, Conflicts or Waiting Lock. Locate `[data-space-directory-locate]` keeps the subscription generation and focuses the result in 2D or moves YOU and the camera in 3D. In 3D, Locate moves beside a Compare booth and is unavailable for shelved agents. Search prioritizes exact title matches, then prefixes and substrings. Use the arrow keys to select a result. Its ID survives live updates. Press Enter or click the row `[data-space-directory-open]` to open it. Shift+Enter locates it.

With multiple rooms, All rooms `[data-space-all-rooms]` or Shift+Home fits the 3D camera to all rooms without moving YOU.
When you move YOU past the viewport edge, the camera leaves the all-rooms view and follows YOU.
Home returns to the selected room. Rooms show Running and Attention counts or Idle when both are zero. Agent labels distinguish Interrupted, Blocked, Needs review and Error.

Use `[data-space-back-to-roster]` to return to the previous agent in the room roster. On first sync, the drawer shows the start of the decision zone `[data-space-decision-zone]` after the conversation, or the latest message when no decision is pending. Resync preserves the scroll position. Opening the next attention item keeps focus in the drawer. Returning from detail restores drawer visibility, the 2D filter and expanded shelves before the scroll position.

Each 2D room shows Running and Attention counts. The default for `[data-space-2d-filter]` is All. Active & Attention retains the Command Desk, selection, YOU, attention items, lock waiters, agents celebrating completion and Compare booths. N and Shift+N focus attention items.

Completed & Chats `[data-space-shelved]` groups idle and completed Chats. When desks, studios and booths exceed eight stations, completed Workers move to the shelf in order of oldest update, prioritizing those without conflicts. Review pairs, studio occupants, Compare candidates, agents needing attention, lock participants and selected existing desks stay in place. Vacancies leave shelved Workers on the shelf. Opening a shelved agent from the roster or directory adds no desk. Activity or attention restores their seat.

The synchronized drawer groups Compare, changes and full thread actions in a row. Follow `[data-space-related-thread]` to visible review partners, lock holders and waiters, conflict peers and the Coordinator in the same room. A redacted holder shows only “In use by another writer”.

2D draws the floor as a plan: rooms partitioned on a grid, with search and filters pinned at the top. Rooms sit in equal columns, up to four, whose count depends only on the available width, so adding or removing desks and agents never moves a neighboring room to another row or column. Below the room number come the Command Desk, desks, folder studios, Compare and the shelf. The door lights up when a room needs attention. Each chair shows agent state through its color and backrest, beside a bold task title and smaller engine and role labels. Reviewer seats are wired to the desk under review, and agents waiting for a lock sit on the Waiting Sofa. Empty Command Desks are omitted and empty rooms show Idle. Compare appears above the shelf. Returning from detail keeps closed shelves closed and opens a new shelf containing the selected agent.

Both views omit branch labels for blank branch names. In 2D, every desk keeps its room and desk number, such as `01.03`. In 3D the desk remains clickable. When the bottom controls `[data-space-hud]` wrap, their measured height determines the space reserved below nameplates. The header shows Avatars only in 3D.

## View menu

Open View in the Space header to switch between Live and Eco. Local clients also offer 3D and 2D, with Avatars available only in 3D. Selecting a thread adds a Thread tab to the right pane.
