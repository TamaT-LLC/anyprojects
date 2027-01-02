English | [日本語](./ja/space-view.md) · [Feature Map](./README.md)

# Space floor and Thread drawer

## Open Space

Choose **Space** at the top of the sidebar (`#ap-left [data-space-nav]`). Its badge counts active projects that need attention. **Focus in Space** (`[data-focus-in-space]`) brings the current room into view and marks the selected desk with **YOU**. At widths below 1060 px the sidebar closes when the floor opens.

## Read the floor

- **3D** is the desktop default. Switch with `[data-space-renderer-mode]` and check the active floor with `[data-space-renderer]`. Mobile Companion always uses **2D**. If WebGL fails, dismiss the notice or select **3D** to retry.
- Use the 3D HUD to choose a room or agent, zoom or recenter. Arrow keys move YOU, Shift+Arrow pans, +/− zoom and Home recenters the camera.
- Open **Avatars** (`[data-space-open-avatars]`) in local 3D mode. Drop a VRM on one of five `[data-space-slot]` targets (Claude, Codex, Gemini, Grok, YOU). Model overrides (`[data-space-variant]`) take precedence. Remote hosts use bundled avatars.
- `main[data-space-view="true"] [data-space-floor]` shows a room per active project. Select its name to focus it. Check `data-space-room-slot` and `data-space-desk-slot` across attention changes and Worker archival.
- Look for the Coordinator at the Command Desk, Workers at worktree desks and Compare candidates in the booth. In Folder Studio, `[data-space-folder-locked="true"]` marks a writer and `[data-space-waiting-sofa]` lists waiting agents.
- Choose **Live** or **Eco** with `[data-space-motion-mode]`. The pressed button identifies the mode for this Host in this browser session. The 2D floor keeps completed badges visible in either mode.

## Inspect a thread

Select `[data-space-thread-id]` to open `#ap-right #tab-thread`. While `[data-space-drawer-syncing]` is present, decisions are unavailable. After synchronization, `[data-space-thread-drawer]` shows recent messages and tool calls, pending permissions, individual privileged commands and agent questions. Use **Open full thread** (`[data-space-open-full-thread]`) to write a message or open an interactive surface. **Back** (`[data-exit-space]`) and sidebar navigation also leave Space.

As you scroll a thread, the drawer keeps navigation and the thread title pinned at the top and the quick reply bar at the bottom.
If there is too little space for the decision buttons, both bars scroll with the thread.
Quick reply `[data-space-reply-input]` shares the full thread draft and keeps focus and text during resynchronization. On desktop, Enter sends and Shift+Enter inserts a line break. On touch and mobile devices, Enter inserts a line break. Tap **Send** or press ⌘+Enter or Ctrl+Enter to send. Enter never sends during IME composition. Use the full thread for attachments and slash commands outside Chat. Send, Stop `[data-space-reply-stop]` and Resume `[data-space-reply-resume]` require synchronization. Stop targets only the latest live turn shown. Resume applies only to idle Workers interrupted by a restart.

Select a 2D or 3D Compare booth `[data-space-booth-id]` to inspect each candidate’s model, status and conflicts. Choose Open Compare `[data-space-open-compare]` after the room synchronizes. Only opening Compare here or the full thread from the drawer enables Back to Space `[data-focus-in-space]`. It restores the selection, drawer and either the 2D scroll position or the 3D YOU position, camera center and zoom with a fresh subscription generation. Changing Host or navigating elsewhere clears this memory.

Selecting a person or desk in 3D preserves zoom and pans only as needed. Hit testing checks people, then desks and booths, then the floor. Select the booth body for its roster. Open Compare is also available from a synchronized candidate.

Click empty floor, a corridor or a vacant desk to move only YOU in up to 1.5 seconds. The dock shows the destination during travel. The subscription generation and drawer stay unchanged. Open a room from its nameplate or with Enter in the dock. Wheel zoom anchors to the cursor and pinch zoom to the midpoint. Ending a drag, pinch or cancelled gesture never triggers a walk. Hover alone never restarts rendering. With reduced motion, walks and camera changes are immediate and an unset Host defaults to Eco. Otherwise the default is Live.

## Verify

`spaceShellAndDrawerIntegrity` checks both sidebars, the absence of floor approvals and the identity of actionable drawer items. `exercisesSpaceView` follows the mode switch, agent selection and return to the same thread. The harness includes the Release planning room, the notes folder and the default comparison.

## YOU and the Context Dock

Walk with the arrow keys. On entry or after using a nameplate or the header, press N or Shift+N to cycle forward or backward. Human input comes first in order of privilege, approval, then questions, interactive surfaces and non-Worker input requests. Review follows with Worker input requests, then blocked, failed or restart-interrupted threads. Continue from the previous position when an item resolves. Restart interruptions light the beacon and receive avatar priority. In 2D it focuses the target label. Movement leaves the subscription and `data-space-request-generation` unchanged.

Use `[data-space-dock-open]` or Enter to open the nearby agent or room while retaining position and zoom. Choose an agent from the room with `[data-space-roster-thread]`. Pressing Enter again for the same target focuses the reply field or, if unavailable, the drawer container. Open next attention also switches subscriptions. Decisions never advance automatically. Once synchronized, the drawer shows stop reasons, Markdown replies, collapsed thoughts and groups of completed tool calls. Use `[data-space-open-changes]` to inspect changes.

## Check 3D and avatars

- Check the left and back doorways, reviewer bands, studio lock bar, Compare candidate monitors and green ready header. Moving YOU shifts the proximity ring independently of the outer selection ring and overhead status markers.
- Drop a file on any `[data-space-slot]` or use its upload button. The model ID field `input[list]` accepts suggestions and free text. Match each `[data-space-asset]` usage or unused badge against the deletion confirmation.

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

Both views omit branch labels for blank branch names. In 2D, every desk keeps its room and desk number, such as `01.03`. In 3D the desk remains clickable. When the bottom controls `[data-space-hud]` wrap, their measured height determines the space reserved below nameplates. The View menu shows Avatars only in 3D.

## Change the view

Press `[data-space-view-trigger]` and switch `[data-space-motion-mode]` inside `[data-space-view-menu]`. On local clients, selecting 3D with `[data-space-renderer-mode]` shows `[data-space-open-avatars]`. Selecting 2D hides it.
