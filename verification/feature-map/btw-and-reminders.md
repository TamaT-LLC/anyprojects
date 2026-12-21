English | [日本語](./ja/btw-and-reminders.md)

# `/btw` Slash Commands & Reminders

## Sub-features

- `slash-command-composer`: Pure parser (`apps/web/src/slash-commands.ts`) intercepts `/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>`, `/ask [--engine <id>] <question>` (read-only alias), `/fork [--engine <id>] [title]`, and `/arena <engine1,engine2,...> <prompt>` from the composer, backed by quick hint pills above the textarea (`section[aria-label="Slash Command Hints"]`).
- `btw-timeline-chips`: Renders non-blocking side-task completions in the Coordinator timeline as compact `btwChip` buttons (`button[data-btw-chip-id]`) displaying the `/btw` pill, `EngineBadge`, optional `read-only` badge, live `ThreadStatusDot` + status pill, title, and one-click jump to the spawned worker thread without waking or blocking the Coordinator.
- `worker-remind-later`: Exposes a `section[aria-label="Remind Later"]` control in `RightInspector` on Worker threads with quick presets (`+15m`, `+1h`, `Tomorrow 9:00`) dispatching `ScheduleReminder`.
- `reminders-sidebar-section`: Moves `reminded` worker threads out of Active Workers into a dedicated `section[aria-label="Reminders"]` in `LeftSidebar`, showing scheduled target time, optional note, thread jump, and a `"Wake"` (`CancelReminder`) button.

## How to get to it (user POV)

1. In the Coordinator composer, open **Commands** and choose a slash command (`/btw`, `/ask`, `/fork`, `/arena`) or type `/btw --engine codex --read-only Check token expiry` and press `Enter`.
2. Observe a compact `btwChip` card appear directly in the Coordinator timeline (without starting a Coordinator turn); click the chip to open the `/btw` worker thread.
3. Select any Worker thread in `LeftSidebar`, open the **Inbox** tab in `RightInspector`, and click `+15m`, `+1h`, or `Tomorrow 9:00` under `"Remind Later"`.
4. Confirm the worker moves from `Workers` into `Reminders` in `LeftSidebar`, then click `"Wake"` to return it to Active Workers immediately.

## Driving it with harness

- **Preconditions**:
  - Connected to `verification/bombadil/harness-server.mjs` with active project `proj-harness-01`.
  - Seed fixture includes `thread-reminded-01` (`"Worker — Deferred Audit"`, `status: reminded`) in `section[aria-label="Reminders"]`.
- **Scenario 1 — `/btw` and `/ask` non-blocking dispatch**:
  1. Enter `/btw --engine codex --read-only Check Phase 4 chip rendering` into `main textarea` and click `"Send"`.
  2. Confirm `harness-server.mjs` increments `btw_spawned`, broadcasts `thread.upserted` + `btw.spawned` without creating a Coordinator turn, and a `button[data-btw-chip-id]` renders in the Coordinator timeline with `data-btw-readonly="true"`.
- **Scenario 2 — Wake & schedule Reminders**:
  1. Open project navigation if hidden and locate `[data-reminder-thread="thread-reminded-01"]` inside `section[aria-label="Reminders"]` and click `button[data-reminder-wake]`.
  2. Confirm `harness-server.mjs` increments `reminders_cancelled`, broadcasts `thread.upserted` with `status: "idle"`, and the thread moves back into Active Workers.
  3. On a Worker thread in **Inbox**, click `button[data-remind-preset="15m"]` and confirm `reminders_scheduled` increments and the worker re-appears in `Reminders`.

## Invariants & Gotchas

- **Bombadil properties**: `exercisesBtwSlashCommand`, `exercisesReminders`, `threePaneShellIntegrity`, `noDuplicateMessageIds`, `noNaNOrUndefinedText`, `noConsoleErrors`, `noUncaughtExceptions`.
- **No Coordinator wake on `/btw`**: `BtwRequested` never dispatches a Coordinator turn or inserts a `user` message into the Coordinator timeline; only `btwChip` is appended.
- **Safe reminder timestamp formatting**: `formatReminderTime` guards against `null` and `NaN`, returning `"Scheduled"` so `noNaNOrUndefinedText` never trips.
- **Inline slash syntax errors**: Malformed slash commands show a local inline hint (`[data-slash-error="true"]`) near the composer without emitting a server `command.error` banner.
