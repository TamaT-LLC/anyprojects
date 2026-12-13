# Subscriptions, Untrusted Approval Gate, Remote Pairing & Daemon Drain

## Sub-features

- `subscriptions-panel`: Lists project Subscriptions (`github_pr`, `github_ci`, `slack`, `cron`) in both `LeftSidebar` (`Subscriptions (enabled/total)`) and the `"Subscriptions"` (`Subs`) right-pane tab (`SubscriptionsPanel`), supporting creation, enable/disable toggle, `"Poll Now"`, deletion, and live 5-field cron validation.
- `untrusted-approval-gate`: Separates external-subscription permission requests (`trustLevel === "untrusted"`, including `mcp_spawn_worker` / `mcp_fork_arena`) at the top of `"Permission Approval Tray"` with a prominent `UNTRUSTED APPROVAL GATE` callout. Batch `"Approve All Trusted (N)"` excludes untrusted requests so they always require explicit per-item human approval.
- `remote-access-pairing`: `"Remote Access"` (`Remote`) right-pane tab (`RemoteAccessPanel`) displays connection mode (`Local` / `Remote: Supervisor` / `Remote: Full`), Tailscale Serve status & toggle (local-only), `"Pair New Device"` token generator with one-time `Issued Pairing Token` reveal + `"Dismiss Token"`, and `"Paired Devices"` list with `"Revoke"`.
- `remote-auth-gate`: When a remote WebSocket closes with `4401` (`remoteAuthRequired`) or `4403` (`remoteRevoked`), `RemotePairingGate` prompts for an `apd_...` token without spinning a reconnect loop; `?token=` query parameters are stripped immediately via `history.replaceState` and kept strictly in memory.
- `remote-supervisor-mode`: Uses `isCommandAllowedForAuthContext` from `@anyprojects/contracts` to gate UI actions; in `Remote: Supervisor` mode, renders the top `"Remote Supervisor — Read & Approve/Deny Only"` bar and disables the prompt composer while keeping timeline browsing and Permission Approve/Deny active.
- `daemon-drain-banner`: `SystemStatusBar` renders `"Daemon Drain Banner"` whenever `daemonStatus.phase === "draining"`, displaying remaining active turns (or `"Ready to restart (0 active turns)"`) with `"Cancel Drain"` and `"Force Interrupt Turns"` controls.

## How to get to it (user POV)

1. Check `LeftSidebar` for the `"Connection Mode"` pill (`Local` / `Remote: Supervisor` / `Remote: Full`) and `"Subscriptions (enabled/total)"` section.
2. Open the `"Perms"` tab in `RightInspector` to inspect any `UNTRUSTED APPROVAL GATE` card at the top of `"Permission Approval Tray"`, and click `"Approve"` or `"Deny"`.
3. Switch to the `"Subs"` tab (`tab` `"Subscriptions"`) to view, toggle, poll, delete, or create subscriptions (`+ Subscription`).
4. Switch to the `"Remote"` tab (`tab` `"Remote Access"`) to inspect Tailscale status, issue/dismiss/revoke pairing tokens, or click `"Drain for Update"` to open `"Daemon Drain Banner"`.

## Driving it with harness

- **Preconditions**:
  - `harness-server.mjs` seeds `sub-seed-github-pr` (`github_pr`, enabled, `untrusted`), `sub-seed-cron` (`cron`, disabled, `trusted`), `perm-untrusted-01` (`mcp_spawn_worker`, `trustLevel: "untrusted"`), `device-seed-01` (`supervisor`), `tailscaleStatus` (`installed: true, running: true`), and `daemonStatus` (`phase: "running"`).
- **Scenario 1 — Untrusted gate resolution**:
  1. Verify `[data-permission-card="perm-untrusted-01"]` displays `[data-untrusted-approval-gate="true"]`.
  2. Click `"Approve"` or `"Deny"` and verify it clears into `"Recent Decisions"`.
- **Scenario 2 — Subscriptions CRUD & Poll**:
  1. Switch to `tab` `"Subscriptions"`.
  2. Open `"Create Subscription"`, choose `cron`, enter name + valid 5-field schedule + prompt, and submit.
  3. Verify the new subscription appears in both `SubscriptionsPanel` and `LeftSidebar` (`Subscriptions (2/3)`).
- **Scenario 3 — Remote Pairing & Daemon Drain**:
  1. Switch to `tab` `"Remote Access"`.
  2. Submit `"Pair New Device"`, verify `"Issued Pairing Token"` renders once and clears on `"Dismiss Token"`, then revoke the extra device.
  3. Click `"Begin Daemon Drain"`, verify `"Daemon Drain Banner"` appears and disables the prompt composer, then click `"Cancel Drain"`.

## Invariants & Gotchas

- **Bombadil properties**: `untrustedPermissionsAlwaysHaveGateCallout`, `localConnectionModeDisplayed`, `exercisesSubscriptionsPanel`, `exercisesRemotePairingAndDrain`, `exercisesUntrustedPermissionGate`.
- **No persisted raw tokens**: Pairing tokens in `ws-client.ts` (`?token=` or `RemotePairingGate`) and one-time `issuedDeviceToken` in `store.ts` live only in memory and are never written to `localStorage` or `sessionStorage`.
- **Supervisor gating parity**: Both `ws-client.ts` (`isClientFrameAllowedForAuthContext`) and `harness-server.mjs` enforce `REMOTE_COMMAND_ACCESS`, preventing supervisor sessions from sending prompts or configuring Tailscale/devices.
