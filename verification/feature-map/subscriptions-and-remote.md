English | [日本語](./ja/subscriptions-and-remote.md)

# Subscriptions, Untrusted Approval Gate, Remote Pairing & Daemon Drain

## Sub-features

- When stopped one-shot PR watches exist, use `button[data-prune-stopped-watches]` for immediate cleanup without confirmation. Watches with pending or in-progress notifications, active watches and recurring triggers remain. When the daemon does not support cleanup, the UI prompts for an update without attempting individual deletion.
- Individual delete, revoke and pause actions open a confirmation dialog (`button[data-confirm-action]`). Cancel or Escape leaves the resource unchanged.

- `subscriptions-panel`: Lists project Subscriptions (`github_pr`, `github_ci`, `slack`, `cron`) in both `LeftSidebar` (`Subscriptions (enabled/total)`) and the `"Subscriptions"` (`Subs`) right-pane tab (`SubscriptionsPanel`), supporting creation, enable/disable toggle, `"Check now"`, deletion, and live 5-field cron validation.

- Operations cockpit checkup (weekdays at 09:00) and Routing and model generation checkup (Mondays at 10:00) fill in a Cron draft. A local or full user can edit the name, schedule and prompt. Nothing runs until the user saves it.
- `one-shot-pr-watch`: PR watches created by the Coordinator tool `watch_github_pr` appear in `SubscriptionsPanel` with a `One-shot PR #N` badge and a status (`[data-pr-watch-status="watching|completed|expired|stopped"]`). They are `trusted`, so they have no `UNTRUSTED` badge. The switch turns an active watch off. It is disabled once the deadline has passed.
- `untrusted-approval-gate`: Separates external-subscription permission requests (`trustLevel === "untrusted"`, including `mcp_spawn_worker` / `mcp_fork_arena`) at the top of `"Permission Approval Tray"` with a prominent `[data-untrusted-approval-gate]` callout. Batch `"Approve All Trusted (N)"` excludes untrusted requests so they always require explicit per-item human approval.
- `remote-access-pairing`: **Remote access** settings tab (`RemoteAccessPanel`) displays connection mode (`Local` / `Remote: Supervisor` / `Remote: Full`), Tailscale Serve status & toggle (local-only), `"Pair New Device"` token generator with one-time `Issued Pairing Token` reveal + `"Dismiss Token"`, and `"Paired Devices"` list with `"Revoke"`.
- `remote-auth-gate`: When a remote WebSocket closes with `4401` (`remoteAuthRequired`) or `4403` (`remoteRevoked`), `RemotePairingGate` prompts for an `apd_...` token without spinning a reconnect loop; `?token=` query parameters are stripped immediately via `history.replaceState` and kept strictly in memory.
- `remote-supervisor-mode`: Uses `isCommandAllowedForAuthContext` from `@anyprojects/contracts` to gate UI actions; in `Remote: Supervisor` mode, renders the top `"Remote Supervisor — Read & Approve/Deny Only"` bar and hides the disabled prompt composer while keeping timeline browsing and Permission Approve/Deny active.
- `daemon-drain-banner`: `SystemStatusBar` renders `"Daemon Drain Banner"` whenever `daemonStatus.phase === "draining"`, displaying remaining active turns (or `"Ready to restart (0 active turns)"`) with `"Cancel Drain"` and `"Force Interrupt Turns"` controls.

## How to get to it (user POV)

1. Check `LeftSidebar` for the `"Connection Mode"` pill (`Local` / `Remote: Supervisor` / `Remote: Full`) and `"Subscriptions (enabled/total)"` section. Check the mode and sidebar entries with `[data-connection-mode]`, `[data-sidebar-subscription]`.
2. Open the `"Inbox"` tab in `RightInspector` to inspect any `[data-untrusted-approval-gate]` card at the top of `"Permission Approval Tray"`, and click `"Approve"` or `"Deny"`.
3. Open **Settings & status → Subscriptions** to view, toggle, poll, delete, or create subscriptions (`+ Subscription`).
4. Open **Remote access** for Tailscale, pairing, paired devices and the host update controls. Network diagnostics and the pairing form can be expanded independently.

## Driving it with harness

- **Preconditions**:
  - `harness-server.mjs` seeds `sub-seed-github-pr` (`github_pr`, enabled, `untrusted`), `sub-seed-cron` (`cron`, disabled, `trusted`), `perm-untrusted-01` (`mcp_spawn_worker`, `trustLevel: "untrusted"`), `device-seed-01` (`supervisor`), `tailscaleStatus` (`installed: true, running: true`), and `daemonStatus` (`phase: "running"`).
- **Scenario 1 — Untrusted gate resolution**:
  1. Open **Inbox** and verify `[data-permission-card="perm-untrusted-01"]` displays `[data-untrusted-approval-gate="true"]`.
  2. Click `"Approve"` or `"Deny"` and verify it clears into `"Recent Decisions"`.
- **Scenario 2 — Subscriptions CRUD & Poll**:
  1. Open **Settings & status → Subscriptions**. Use `#tab-subs`.
  2. Open `"Create Subscription"`, choose `cron`, enter name + valid 5-field schedule + prompt, and submit.
  3. Verify the new subscription appears in both `SubscriptionsPanel` and `LeftSidebar` (`Subscriptions (2/3)`). Locate the row and poll action with `[data-subscription-id]`, `[data-subscription-poll]`.
- **Scenario 3 — Remote Pairing & Daemon Drain**:
  1. Open **Settings & status → Remote access**. Locate the panel with `section[data-remote-access-panel]`.
  2. Expand **Pair a device** (`details.ap-pair`). Submit `"Pair New Device"`, verify `"Issued Pairing Token"` renders once and clears on `"Dismiss Token"`, then confirm revocation of the extra device. Identify the device and revocation control with `[data-paired-device-id]`, `[data-revoke-device]`.
  3. Click `[aria-label="Begin Daemon Drain"]`, confirm **Pause new work**, verify `"Daemon Drain Banner"` appears and disables the prompt composer, then click `"Cancel Drain"`. Check the drain state with `[data-daemon-draining]`.

## Invariants & Gotchas

- **Bombadil properties**: `untrustedPermissionsAlwaysHaveGateCallout`, `localConnectionModeDisplayed`, `exercisesSubscriptionsPanel`, `exercisesRemotePairingAndDrain`, `exercisesUntrustedPermissionGate`.
- **No persisted raw tokens**: Pairing tokens in `ws-client.ts` (`?token=` or `RemotePairingGate`) and one-time `issuedDeviceToken` in `store.ts` live only in memory and are never written to `localStorage` or `sessionStorage`.
- **Supervisor gating parity**: Both `ws-client.ts` (`isClientFrameAllowedForAuthContext`) and `harness-server.mjs` enforce `REMOTE_COMMAND_ACCESS`, preventing supervisor sessions from sending prompts or configuring Tailscale/devices.
