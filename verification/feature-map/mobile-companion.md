English | [日本語](./ja/mobile-companion.md)

# Mobile Companion (Android & iOS E2EE Shell)

## Sub-features

- `companion-3-routes`: **Settings & status → Remote access** (`RemoteAccessPanel`) exposes 3 independent remote routes (all OFF by default):
  - **LAN Direct (mDNS)**: Local Wi-Fi WebSocket endpoint (`_anyprojects._tcp` on macOS `dns-sd` without secrets/PII in TXT records).
  - **Tailscale**: Tailnet `wss://` route via `tailscale serve`.
  - **Cloudflare Tunnel**: `cloudflared` tunnel supporting **Quick Tunnel** (`*.trycloudflare.com`) and **Named Tunnel** (`auth: { kind: "token" } | { kind: "name" }` passed via `TUNNEL_TOKEN` env or local tunnel name, plus `publicHostname` and optional `tunnelPort`).
- `companion-sleep-policy`: **Mac Sleep Policy** selector (`ac_only` [AC power only (Recommended)], `always`, `off`) controlling macOS `caffeinate` (`-i` during active turns, `-s` on AC power or always when remote transports are enabled) with live `caffeinateActive` status.
- `companion-qr-pairing`: **Pair Mobile App (QR)** stays disabled while `activeRoutes` is empty, rendering a `data-pairing-readiness="no_transports" | "starting"` banner with a one-click **Enable LAN Direct** button (`aria-label="Enable LAN Direct"`) when LAN is off and companion configuration is allowed. Once at least one route is active, it issues a one-time 5-minute `MobilePairingTicketQrPayload` (`v: 1`, `hostPubKey`, `ticketId`, `ticketSecret`, `expiresAt`, `scope`, `routes`) via `IssueMobilePairingTicket` -> `mobile.pairingTicketIssued`. Displays an inline SVG QR code (`qr-svg.ts`), `QR Code Routes` badges (`aria-label="QR Code Routes"`), a `data-pairing-qr-route-state="empty" | "stale"` warning when the ticket has no routes or `activeRoutes` changed after issuance, `anyprojects://pair?p=<base64url>` deep link, and expiry countdown, and auto-closes as soon as `DeviceTokenIssued` arrives. **LAN Direct (mDNS)** also surfaces `lanError` / `mdnsError`. On mobile, `scanPairingQr` and `onPairingDeepLink` reject tickets with zero reachable candidates (QR routes + mDNS cache) with `PAIRING_NO_ROUTES_ERROR` instead of silently storing `pendingPairing`. **Paired Devices** distinguishes `E2EE Key` (`authMethod: "e2ee_key"`) vs legacy `Token` (`authMethod: "token"`) and displays `publicKeyFingerprint`. Check readiness, the pairing trigger and the QR result using `[data-pairing-readiness]`, `[data-pair-mobile-qr]`, `[data-mobile-pairing-qr]`.
- `mobile-bottom-nav-and-hosts`: On Capacitor mobile shells (`isMobileShell()` via `window.__ANYPROJECTS_MOBILE__`), renders `<nav aria-label="Mobile workspace navigation" class="ap-mobile-nav">` (never `<aside>`, preserving the 2-`<aside>` Bombadil invariant at `390x844`) with `Chat`, `Projects`, `Inbox` (badge), `Work`, and `Hosts` tabs, plus `MobileHostsSheet` for multi-host switching, active route badge (`LAN E2EE` / `Tailscale E2EE` / `Cloudflare E2EE`), `Connection Routes` section (`Preferred Route` selector: `Auto` / `LAN` / `Tailscale` / `Cloudflare` / `Custom`, and `Saved Routes` list with `Active`/`Selected` badges), QR scan trigger, biometrics toggle, and push privacy/filter settings. In `Auto` mode, `RouteManager` tries remote routes before LAN on cellular links, tightens the LAN network handshake timeout to 2.5s (`LAN_FAILOVER_HANDSHAKE_TIMEOUT_MS`) only while an unblocked non-LAN fallback exists (restoring the full factory deadline after verified `serverHello` before sending `e2ee.auth.*`), and keeps connected/just-authenticated fallback routes pinned across `onAuthOk`, redundant non-Wi-Fi `networkStatusChange` ticks, and recent (<60s) foreground resumes (while re-probing LAN on `wifi` switches, stale non-cellular foreground resumes, or mDNS discovery).
- `mobile-workspace-sync`: Mobile Chat and Inbox show `[data-mobile-sync-notice]` only while disconnected or awaiting a current workspace snapshot. Cached chat stays visible, but the live **Working…** indicator and send/approval controls wait for the selected scope's snapshot after socket open or foreground resume. The timestamp is the last confirmed workspace state received by the phone, not the last agent output. Reconnect only subscribes; it never replays a prompt or approval.
- `mobile-scope-landing`: `Full` scope lands Chat-First (`@chats`), while `Supervisor` scope auto-opens **Inbox** for rapid approval/review.
- `mobile-ram-only`: When `isMobileShell()` is true, `ui-session-storage.ts` enforces RAM-only draft protection (never writes conversation, goal, PR, architecture, or context drafts to `localStorage`/`sessionStorage`; only optional per-`hostId` recent model preferences under `anyprojects.mobile.models.v1:<hostId>`).

## How to get to it (user POV)

1. On desktop/local web, open **Settings & status → Remote access**.
2. Toggle any of the 3 companion routes (**LAN Direct**, **Tailscale**, **Cloudflare Tunnel**) and choose **Mac Sleep Policy**.
3. Wait until at least one route appears under **Active E2EE Routes**, select `supervisor` or `full` scope, click **Pair Mobile App (QR)**, and scan the QR code or open the `anyprojects://pair` link in the iOS/Android Mobile Companion app.
4. On mobile, switch hosts or manage push notification privacy (`summary` vs `redacted`) and event filters from the **Hosts** tab (`MobileHostsSheet`).

## Driving it with harness

- **Preconditions**:
  - `verification/bombadil/harness-server.mjs` seeds `companionStatus` (`hostId`, `hostName`, `hostPublicKeyBase64Url`, `hostKeyFingerprint`, all 3 routes initially `false`, `sleepPolicy: "ac_only"`, `caffeinateActive: false`, `activeRoutes: []`).
  - `harness-server.mjs` handles `IssueMobilePairingTicket` (emitting `mobile.pairingTicketIssued`), `ConfigureCompanionTransports` (updating `companionStatus` and broadcasting `CompanionTransportStatusUpdated` / `CompanionRoutesUpdated`), `RegisterPushSubscription`, `UnregisterPushSubscription`, and `clientPresence` frames.
- **Verification**:
  - `pnpm verify:ui:typecheck` verifies `verification/bombadil/web.spec.ts` compiles cleanly.
  - `pnpm verify:ui -- --width 390 --height 844 --time-limit 45s` validates `hasThreePanes` (`aside` count === 2) and remote/companion panel interactions at mobile viewport width.

## Invariants & Gotchas

- **Bombadil 2-`<aside>` invariant**: `MobileBottomNav` MUST use `<nav>` (never `<aside>`), and `#ap-left` / `#ap-right` remain mounted at all viewports including `390x844`.
- **E2EE transport boundary**: `E2eeCompanionGateway` accepts only `ap-e2ee-v1` E2EE handshakes/keys (never raw `apd_` bearer tokens and never grants `local` scope).
- **One-time pairing tickets**: Pairing tickets expire after `PAIRING_TICKET_TTL_MS` (5 minutes) and are single-use.
- **No `setTimeout` / `setInterval` in `apps/web/src` or `apps/mobile/src`**: Enforced by `apps/web/.oxlintrc.json` and `pnpm lint:oxlint` (only `ws-client.ts` exponential backoff is exempted).
- **Zero-flicker route handoff**: Switching routes calls `clearPendingStreams()` followed by `subscribe(epoch, lastSeq, liveThreads)` without wiping existing message text (`WsZeroFlickerSync.tla`).
