import type {
  CompanionRouteKind,
  PushPrivacyMode,
  PushSubscriptionFilter,
  RemoteScope,
} from "@anyprojects/contracts";
import type { WebSocketLike } from "./ws-client.js";

/**
 * Thin DI / global bridge boundary between `@anyprojects/web` and native mobile shells
 * (Capacitor iOS / Android). `apps/web` never imports `@capacitor/*`; the native wrapper
 * injects `window.__ANYPROJECTS_MOBILE__` before or at app boot.
 */

export const DEMO_HOST_ID = "__demo__";
export const DEMO_PROJECT_ID = "acme-shop";

export type MobilePlatform = "ios" | "android";

export type MobileHapticKind = "light" | "success" | "warning";

export type MobileRouteTransport =
  | "local_mdns"
  | "local_lan"
  | "tailscale"
  | "cloudflare"
  | "relay";

export interface MobileHostSummary {
  readonly hostId: string;
  readonly hostName: string;
  readonly hostKeyFingerprint: string;
  readonly activeTransport?: MobileRouteTransport | undefined;
  readonly activeRouteLabel?: string | undefined;
  readonly routeKind?: CompanionRouteKind | undefined;
  readonly wsUrl?: string | undefined;
  readonly scope?: RemoteScope | undefined;
  readonly biometricsEnabled?: boolean | undefined;
  readonly connected: boolean;
  readonly lastConnectedAt?: number | undefined;
  readonly pendingAttentionCount?: number | undefined;
  readonly relayUrl?: string | undefined;
  readonly tailscaleUrl?: string | undefined;
  readonly cloudflareUrl?: string | undefined;
  readonly localUrl?: string | undefined;
  readonly mdnsUrl?: string | undefined;
  readonly preferredTransport?: MobileRouteTransport | "auto" | undefined;
  readonly customRouteUrl?: string | undefined;
}

export interface MobileHostSettingsPatch {
  readonly hostName?: string | undefined;
  readonly preferredTransport?: MobileRouteTransport | "auto" | undefined;
  readonly customRouteUrl?: string | undefined;
  readonly biometricsEnabled?: boolean | undefined;
}

export interface MobilePushSettings {
  readonly enabled: boolean;
  readonly permissions: boolean;
  readonly taskCompleted: boolean;
  readonly errors: boolean;
  readonly privacyMode?: PushPrivacyMode | undefined;
  readonly filter?: PushSubscriptionFilter | undefined;
  readonly quietHoursEnabled?: boolean | undefined;
  readonly quietHoursStart?: string | undefined;
  readonly quietHoursEnd?: string | undefined;
  readonly osPermission?: "granted" | "denied" | "prompt" | undefined;
}

export type MobilePushSettingsPatch = Partial<MobilePushSettings>;

export interface MobileScannedPairingQr {
  readonly rawText: string;
  readonly cancelled?: boolean | undefined;
}

export interface MobileDeepLinkEvent {
  readonly url: string;
  readonly hostId?: string | undefined;
  readonly projectId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly decisionId?: string | undefined;
  readonly verificationRunId?: string | undefined;
  readonly route?: string | undefined;
}

export interface MobileHostStateSnapshot {
  readonly hosts: readonly MobileHostSummary[];
  readonly activeHostId: string | null;
  readonly activeRouteLabel: string | null;
  readonly activeWsUrl?: string | null | undefined;
  readonly activeRouteKind?: CompanionRouteKind | null | undefined;
  readonly hostSwitched?: boolean | undefined;
  readonly snapshotSeq?: number | undefined;
  readonly biometricLocked?: boolean | undefined;
  readonly pairingError?: string | null | undefined;
}

export type MobileUnsubscribe = () => void;

export interface MobilePlatformBridge {
  readonly platform: MobilePlatform;
  readonly createSocket?: ((url: string) => WebSocketLike) | undefined;
  getHosts(): Promise<readonly MobileHostSummary[]> | readonly MobileHostSummary[];
  getActiveHostId(): string | null | Promise<string | null>;
  getActiveRouteLabel(): string | null | Promise<string | null>;
  getActiveWsUrl?: (() => string | null | Promise<string | null>) | undefined;
  selectHost(hostId: string): Promise<void> | void;
  startDemoWorkspace?(): Promise<void> | void;
  exitDemoWorkspace?(): Promise<void> | void;
  pairWithInput?(rawText: string): Promise<void>;
  scanPairingQr(): Promise<MobileScannedPairingQr | null>;
  removeHost(hostId: string): Promise<void> | void;
  updateHostSettings(hostId: string, patch: MobileHostSettingsPatch): Promise<void> | void;
  haptic(kind: MobileHapticKind): Promise<void> | void;
  onDeepLink(cb: (event: MobileDeepLinkEvent) => void): MobileUnsubscribe;
  onHostStateChanged(cb: (snapshot: MobileHostStateSnapshot) => void): MobileUnsubscribe;
  onReconnectRequested?:
    | ((cb: (sourceSnapshotSeq?: number) => void) => MobileUnsubscribe)
    | undefined;
  openNotificationSettings?(): Promise<void>;
  getPushSettings(hostId: string): Promise<MobilePushSettings> | MobilePushSettings;
  updatePushSettings(
    hostId: string,
    settings: MobilePushSettingsPatch,
  ): Promise<MobilePushSettings> | Promise<void> | void;
}

declare global {
  interface Window {
    __ANYPROJECTS_MOBILE__?: MobilePlatformBridge | undefined;
  }
}

function isBridgeCandidate(value: unknown): value is MobilePlatformBridge {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Partial<MobilePlatformBridge>;
  return (
    (candidate.platform === "ios" || candidate.platform === "android") &&
    typeof candidate.getHosts === "function" &&
    typeof candidate.getActiveHostId === "function" &&
    typeof candidate.getActiveRouteLabel === "function" &&
    typeof candidate.selectHost === "function" &&
    typeof candidate.scanPairingQr === "function" &&
    typeof candidate.removeHost === "function" &&
    typeof candidate.updateHostSettings === "function" &&
    typeof candidate.haptic === "function" &&
    typeof candidate.onDeepLink === "function" &&
    typeof candidate.onHostStateChanged === "function" &&
    typeof candidate.getPushSettings === "function" &&
    typeof candidate.updatePushSettings === "function"
  );
}

/**
 * Returns the injected native mobile bridge when running inside the Capacitor mobile shell,
 * or `null` in desktop/web browser environments.
 */
export function getMobileBridge(): MobilePlatformBridge | null {
  const container: { __ANYPROJECTS_MOBILE__?: unknown } | undefined =
    typeof window !== "undefined" ? window : (globalThis as { __ANYPROJECTS_MOBILE__?: unknown });
  const candidate = container?.__ANYPROJECTS_MOBILE__;
  return isBridgeCandidate(candidate) ? candidate : null;
}

/**
 * Returns `true` when running inside the iOS or Android native shell.
 */
export function isMobileShell(): boolean {
  return getMobileBridge() !== null;
}

/**
 * Triggers a native haptic cue when inside the mobile shell; safely no-ops elsewhere.
 */
export function triggerMobileHaptic(kind: MobileHapticKind): void {
  const bridge = getMobileBridge();
  if (!bridge) {
    return;
  }
  try {
    const result = bridge.haptic(kind);
    if (result && typeof (result as Promise<void>).catch === "function") {
      void (result as Promise<void>).catch(() => {
        // Haptic failures are non-fatal UI feedback cues.
      });
    }
  } catch {
    // Haptic failures are non-fatal UI feedback cues.
  }
}
