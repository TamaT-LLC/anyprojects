English | [日本語](./ja/space-view.md) · [Feature Map](./README.md)

# Space floor and Thread drawer

## Open Space

Choose **Space** at the top of the sidebar (`#ap-left [data-space-nav]`). Its badge counts active projects that need attention. **Focus in Space** (`[data-focus-in-space]`) brings the current room into view and marks the selected desk with **YOU**. At widths below 1060 px the sidebar closes when the floor opens.

## Read the floor

- **3D** is the desktop default. Switch with `[data-space-renderer-mode]` and check the active floor with `[data-space-renderer]`. Mobile Companion always uses **2D**. If WebGL fails, dismiss the notice or select **3D** to retry.
- Use the 3D HUD to choose a room or agent, zoom or recenter. Arrow keys move YOU, Shift+Arrow pans, +/− zoom and Home recenters the camera.
- Open **Avatars** (`[data-space-open-avatars]`) locally. Drop a VRM on one of five `[data-space-slot]` targets (Claude, Codex, Gemini, Grok, YOU). Model overrides (`[data-space-variant]`) take precedence. Remote hosts use bundled avatars.
- `main[data-space-view="true"] [data-space-floor]` shows a room per active project. Select its name to focus it. Check `data-space-room-slot` and `data-space-desk-slot` across attention changes and Worker archival.
- Look for the Coordinator at the Command Desk, Workers at worktree desks and Compare candidates in the booth. In Folder Studio, `[data-space-folder-locked="true"]` marks a writer and `[data-space-waiting-sofa]` lists waiting agents.
- Choose **Live** (default) or **Eco** with `[data-space-motion-mode]`. The pressed button identifies the mode for this Host in this browser session. The 2D floor keeps completed badges visible in either mode.

## Inspect a thread

Select `[data-space-thread-id]` to open `#ap-right #tab-thread`. While `[data-space-drawer-syncing]` is present, decisions are unavailable. After synchronization, `[data-space-thread-drawer]` shows recent messages and tool calls, pending permissions, individual privileged commands and agent questions. Use **Open full thread** (`[data-space-open-full-thread]`) to write a message or open an interactive surface. **Back** (`[data-exit-space]`) and sidebar navigation also leave Space.

## Verify

`spaceShellAndDrawerIntegrity` checks both sidebars, the absence of floor approvals and the identity of actionable drawer items. `exercisesSpaceView` follows the mode switch, agent selection and return to the same thread. The harness includes the Release planning room, the notes folder and the default comparison.

## YOU and the Context Dock

Walk with the arrow keys. With the canvas focused, press N for the next agent or Shift+N for the previous one. The Attention button also cycles through privileged commands, approvals, questions or interactive surfaces, then errors. In 2D it focuses the target label. Movement leaves the subscription and `data-space-request-generation` unchanged.

Use `[data-space-dock-open]` or Enter to open the nearby agent or room while retaining position and zoom. Choose an agent from the room with `[data-space-roster-thread]`. Pressing Enter again for the same target focuses the drawer container. Open next attention also switches subscriptions. Decisions never advance automatically. Once synchronized, the drawer shows stop reasons, Markdown replies, collapsed thoughts and groups of completed tool calls. Use `[data-space-open-changes]` to inspect changes.

## Check 3D and avatars

- Check the left and back doorways, reviewer bands, studio lock bar, Compare candidate monitors and green ready header. Moving YOU shifts the proximity ring independently of the outer selection ring and overhead status markers.
- Drop a file on any `[data-space-slot]` or use its upload button. The model ID field `input[list]` accepts suggestions and free text. Match each `[data-space-asset]` usage or unused badge against the deletion confirmation.
