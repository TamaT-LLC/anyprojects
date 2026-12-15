import {
  type ClientFrame,
  type CompanionRouteEndpoint,
  type MobilePairingTicketQrPayload,
  parseMobilePairingDeepLink,
  parseMobilePairingQrPayload,
} from "@anyprojects/contracts";
import {
  type MobileHapticKind,
  type MobileHostSettingsPatch,
  type MobileHostStateSnapshot,
  type MobilePlatformBridge,
  type MobilePushSettingsPatch,
  type MobileScannedPairingQr,
  App as WebApp,
} from "@anyprojects/web";
import { render } from "solid-js/web";
import {
  createE2eeSocketFactory,
  type E2eeSessionTarget,
  type WebSocketLike,
} from "./e2ee-transport.js";
import {
  type DeviceKeyStore,
  HostKeyCleanupError,
  HostVault,
  type PendingPairingSession,
} from "./host-vault.js";
import {
  detectMobilePlatform,
  type NativePluginRegistry,
  resolveNativePlugins,
} from "./native-plugins.js";
import { PushClient } from "./push-client.js";
import { type ResolvedRouteCandidate, RouteManager } from "./route-manager.js";
import "./styles.css";

export interface MobileShellRuntimeOptions {
  readonly plugins?: Partial<NativePluginRegistry>;
  readonly keyStore?: DeviceKeyStore;
  readonly createRawSocket?: (url: string) => WebSocketLike;
  readonly installWebSocketShim?: boolean;
}

export interface MobileShellRuntime {
  readonly plugins: NativePluginRegistry;
  readonly vault: HostVault;
  readonly routeManager: RouteManager;
  readonly pushClient: PushClient;
  readonly bridge: MobilePlatformBridge;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

class LocalVaultPersistenceError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = "LocalVaultPersistenceError";
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

function countPendingPermissionsFromSnapshot(
  snapshotFrame: Readonly<Record<string, unknown>>,
): number {
  const state = snapshotFrame["state"];
  if (!isPlainRecord(state)) {
    return 0;
  }
  const permissions = state["permissions"];
  if (!isPlainRecord(permissions)) {
    return 0;
  }
  let count = 0;
  for (const perm of Object.values(permissions)) {
    if (isPlainRecord(perm) && perm["status"] === "pending") {
      count += 1;
    }
  }
  return count;
}

function parsePairingInput(rawText: string): MobilePairingTicketQrPayload | null {
  return parseMobilePairingDeepLink(rawText) ?? parseMobilePairingQrPayload(rawText);
}

/**
 * Bootstraps the Capacitor mobile shell runtime: Keychain/Keystore vault, E2EE WebSocket
 * transport, 3-tier RouteManager, PushClient, and `window.__ANYPROJECTS_MOBILE__`.
 */
export async function createMobileShellRuntime(
  options: MobileShellRuntimeOptions = {},
): Promise<MobileShellRuntime> {
  const plugins = await resolveNativePlugins(options.plugins);
  const platform = detectMobilePlatform();
  const vault = new HostVault({
    secureStorage: plugins.secureStorage,
    biometrics: plugins.biometrics,
    ...(options.keyStore ? { keyStore: options.keyStore } : {}),
    platform,
  });

  await vault.load();

  let activeHostConnectedId: string | null = null;
  let activeSocketId: number | null = null;
  let activeSendPlaintext: ((json: string) => void) | null = null;
  let activeForceReconnect: (() => void) | null = null;
  let pendingHostSwitch = false;
  let lastPairingError: string | null = null;
  let pairingAttemptSeq = 0;
  const attentionCountByHostId = new Map<string, number>();
  const hostStateListeners = new Set<(snapshot: MobileHostStateSnapshot) => void>();
  const reconnectListeners = new Set<() => void>();
  const attemptContextByTarget = new WeakMap<
    E2eeSessionTarget,
    {
      readonly pending: PendingPairingSession | null;
      readonly route: ResolvedRouteCandidate | null;
    }
  >();

  const sendClientFrame = (frame: ClientFrame, targetHostId?: string): boolean => {
    if (
      !activeSendPlaintext ||
      (targetHostId !== undefined && activeHostConnectedId !== targetHostId)
    ) {
      return false;
    }
    activeSendPlaintext(JSON.stringify(frame));
    return true;
  };

  const triggerReconnect = (): void => {
    if (reconnectListeners.size > 0) {
      for (const listener of reconnectListeners) {
        listener();
      }
      return;
    }
    if (activeForceReconnect) {
      activeForceReconnect();
    }
  };

  let routeManager!: RouteManager;
  let pushClient!: PushClient;

  routeManager = new RouteManager({
    vault,
    zeroconf: plugins.zeroconf,
    network: plugins.network,
    app: plugins.app,
    onReconnectNeeded: triggerReconnect,
    onPresenceChange: (isActive) => {
      sendClientFrame({ t: "clientPresence", foreground: isActive });
    },
  });

  const emitHostStateSnapshot = (): void => {
    const activeId = vault.getActiveHostId();
    const activeRoute = routeManager.selectBestRouteForActiveTarget();
    const activeRouteKind = activeRoute && activeRoute.kind !== "custom" ? activeRoute.kind : null;
    const hostSwitched = pendingHostSwitch;
    pendingHostSwitch = false;

    const snapshot: MobileHostStateSnapshot = {
      hosts: vault.toHostSummaries((host) => {
        const best = routeManager.selectBestRouteForHost(host);
        const mdns = routeManager.getDiscoveredMdnsRoute(host.hostId);
        const pendingAttentionCount = attentionCountByHostId.get(host.hostId);
        const bestRouteKind = best && best.kind !== "custom" ? best.kind : undefined;
        return {
          connected: activeHostConnectedId === host.hostId,
          ...(best
            ? {
                activeTransport: best.transport,
                activeRouteLabel: best.label,
                wsUrl: best.wsUrl,
              }
            : {}),
          ...(bestRouteKind !== undefined ? { routeKind: bestRouteKind } : {}),
          ...(pendingAttentionCount !== undefined ? { pendingAttentionCount } : {}),
          ...(mdns ? { localUrl: mdns.wsUrl } : {}),
        };
      }),
      activeHostId: activeId,
      activeRouteLabel: activeRoute?.label ?? null,
      activeWsUrl: activeRoute?.wsUrl ?? null,
      activeRouteKind,
      ...(hostSwitched ? { hostSwitched: true } : {}),
      pairingError: lastPairingError,
    };
    for (const listener of hostStateListeners) {
      listener(snapshot);
    }
  };

  vault.subscribe(emitHostStateSnapshot);
  routeManager.subscribe(emitHostStateSnapshot);

  pushClient = new PushClient({
    pushNotifications: plugins.pushNotifications,
    app: plugins.app,
    vault,
    routeManager,
    platform,
    sendClientFrame,
    onPairingDeepLink: async (qrPayload) => {
      const attemptSeq = ++pairingAttemptSeq;
      lastPairingError = null;
      try {
        const session = await vault.beginPairing(qrPayload);
        if (attemptSeq === pairingAttemptSeq && vault.getPendingPairing() === session) {
          triggerReconnect();
        }
      } catch (err: unknown) {
        if (attemptSeq === pairingAttemptSeq) {
          lastPairingError = err instanceof Error ? err.message : String(err);
          emitHostStateSnapshot();
        }
      }
    },
  });

  const CapturedNativeWebSocket =
    typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : undefined;
  const resolvedRawSocketFactory =
    options.createRawSocket ??
    (CapturedNativeWebSocket
      ? (url: string) => new CapturedNativeWebSocket(url) as unknown as WebSocketLike
      : undefined);

  const createSocket = createE2eeSocketFactory({
    ...(resolvedRawSocketFactory ? { createRawSocket: resolvedRawSocketFactory } : {}),
    getSessionTarget: async () => {
      const pending = vault.getPendingPairing();
      const candidate = routeManager.selectBestRouteForActiveTarget(pending);
      const target = await vault.buildSessionTarget(candidate?.wsUrl, pending);
      if (target) {
        attemptContextByTarget.set(target, { pending, route: candidate });
      }
      return target;
    },
    onAuthOk: async (authOk, target) => {
      const attemptCtx = attemptContextByTarget.get(target);
      const pending = attemptCtx?.pending;
      if (target.auth.kind === "pair" && pending && pending.qrPayload.hostId === authOk.hostId) {
        // The single-use ticket is already spent on the server once e2ee.auth.ok is issued;
        // consume it locally before persisting so a vault failure never replays a spent ticket.
        vault.consumePendingPairing(pending);
        try {
          const completed = await vault.completePairing(pending, authOk);
          lastPairingError = null;
          if (vault.getActiveHostId() !== completed.hostId || vault.getPendingPairing() !== null) {
            emitHostStateSnapshot();
            return false;
          }
        } catch (err: unknown) {
          lastPairingError = `Pairing persistence failed (${err instanceof Error ? err.message : String(err)}). Scan a new QR code to retry.`;
          emitHostStateSnapshot();
          throw new LocalVaultPersistenceError(lastPairingError, err);
        }
      } else {
        try {
          await vault.recordResumeAuthOk(authOk);
          lastPairingError = null;
        } catch (err: unknown) {
          lastPairingError = `Failed to update host credentials (${err instanceof Error ? err.message : String(err)}).`;
          emitHostStateSnapshot();
          throw new LocalVaultPersistenceError(lastPairingError, err);
        }
      }
      if (attemptCtx?.route) {
        routeManager.markRouteSucceeded(authOk.hostId, attemptCtx.route);
      }
    },
    onSocketReady: (sendPlaintext, forceReconnect, target, socketId) => {
      activeHostConnectedId = target.hostId;
      activeSocketId = socketId ?? null;
      activeSendPlaintext = sendPlaintext;
      activeForceReconnect = forceReconnect;
      pushClient.resetSyncState();
      sendClientFrame(
        { t: "clientPresence", foreground: routeManager.isAppActive() },
        target.hostId,
      );
      void pushClient.syncPushSubscriptionAsync(true, target.hostId);
      emitHostStateSnapshot();
    },
    onSocketClosed: (target, socketId) => {
      if (
        activeHostConnectedId === target.hostId &&
        (socketId === undefined || activeSocketId === socketId)
      ) {
        activeHostConnectedId = null;
        activeSocketId = null;
        activeSendPlaintext = null;
        activeForceReconnect = null;
        emitHostStateSnapshot();
      }
    },
    onDecryptedMessage: (plaintext, target) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
        return;
      }
      if (!isPlainRecord(parsed)) {
        return;
      }
      if (parsed["t"] === "system" && isPlainRecord(parsed["event"])) {
        const ev = parsed["event"];
        if (ev["type"] === "CompanionRoutesUpdated" && ev["hostId"] === target.hostId) {
          const routes = Array.isArray(ev["routes"])
            ? (ev["routes"] as readonly CompanionRouteEndpoint[])
            : [];
          void routeManager.applyServerRoutes(target.hostId, routes);
        }
      } else if (parsed["t"] === "snapshot") {
        attentionCountByHostId.set(target.hostId, countPendingPermissionsFromSnapshot(parsed));
        emitHostStateSnapshot();
      }
    },
    onHandshakeError: (err, target) => {
      if (!(err instanceof LocalVaultPersistenceError) && target?.wsUrlOverride) {
        routeManager.markRouteFailed(target.hostId, target.wsUrlOverride);
      }
    },
    onRemoteRevoked: (hostId) => {
      attentionCountByHostId.delete(hostId);
      const wasActiveConnected = activeHostConnectedId === hostId;
      if (wasActiveConnected) {
        activeHostConnectedId = null;
        activeSocketId = null;
        activeSendPlaintext = null;
        activeForceReconnect = null;
      }
      void vault
        .purgeHost(hostId)
        .then(() => {
          if (wasActiveConnected) {
            emitHostStateSnapshot();
          }
        })
        .catch((err: unknown) => {
          lastPairingError =
            err instanceof HostKeyCleanupError
              ? err.message
              : `Failed to purge revoked host ${hostId} (${err instanceof Error ? err.message : String(err)}).`;
          emitHostStateSnapshot();
        });
    },
  });

  if (options.installWebSocketShim === true && CapturedNativeWebSocket) {
    const E2eeMobileWebSocket = function MobileWebSocket(
      this: unknown,
      url: string | URL,
    ): WebSocketLike {
      const resolvedUrl = typeof url === "string" ? url : url.toString();
      return createSocket(resolvedUrl);
    } as unknown as typeof WebSocket;

    Object.assign(E2eeMobileWebSocket, {
      CONNECTING: 0,
      OPEN: 1,
      CLOSING: 2,
      CLOSED: 3,
    });
    globalThis.WebSocket = E2eeMobileWebSocket;
  }

  const bridge: MobilePlatformBridge = {
    platform,
    createSocket,
    getHosts: () =>
      vault.toHostSummaries((host) => {
        const best = routeManager.selectBestRouteForHost(host);
        const mdns = routeManager.getDiscoveredMdnsRoute(host.hostId);
        const pendingAttentionCount = attentionCountByHostId.get(host.hostId);
        const bestRouteKind = best && best.kind !== "custom" ? best.kind : undefined;
        return {
          connected: activeHostConnectedId === host.hostId,
          ...(best
            ? {
                activeTransport: best.transport,
                activeRouteLabel: best.label,
                wsUrl: best.wsUrl,
              }
            : {}),
          ...(bestRouteKind !== undefined ? { routeKind: bestRouteKind } : {}),
          ...(pendingAttentionCount !== undefined ? { pendingAttentionCount } : {}),
          ...(mdns ? { localUrl: mdns.wsUrl } : {}),
        };
      }),
    getActiveHostId: () => vault.getActiveHostId(),
    getActiveRouteLabel: () => routeManager.selectBestRouteForActiveTarget()?.label ?? null,
    getActiveWsUrl: () => routeManager.selectBestRouteForActiveTarget()?.wsUrl ?? null,
    selectHost: async (hostId: string) => {
      pairingAttemptSeq += 1;
      lastPairingError = null;
      if (vault.getActiveHostId() !== hostId) {
        pendingHostSwitch = true;
      }
      await vault.selectHost(hostId);
      triggerReconnect();
    },
    scanPairingQr: async (): Promise<MobileScannedPairingQr | null> => {
      const supported = await plugins.barcodeScanner.isSupported?.();
      if (supported && !supported.supported) {
        return { rawText: "", cancelled: true };
      }
      await plugins.barcodeScanner.requestPermissions?.();
      const result = await plugins.barcodeScanner.scan({ formats: ["QR_CODE"] });
      const rawText =
        result.barcodes[0]?.rawValue?.trim() ?? result.barcodes[0]?.displayValue?.trim() ?? "";
      if (!rawText) {
        return { rawText: "", cancelled: true };
      }
      const payload = parsePairingInput(rawText);
      if (payload) {
        const attemptSeq = ++pairingAttemptSeq;
        lastPairingError = null;
        try {
          const session = await vault.beginPairing(payload);
          if (attemptSeq !== pairingAttemptSeq) {
            return { rawText: "", cancelled: true };
          }
          if (vault.getPendingPairing() === session) {
            pendingHostSwitch = true;
            triggerReconnect();
          }
        } catch (err: unknown) {
          if (attemptSeq !== pairingAttemptSeq) {
            return { rawText: "", cancelled: true };
          }
          lastPairingError = err instanceof Error ? err.message : String(err);
          emitHostStateSnapshot();
          throw err;
        }
      }
      return { rawText };
    },
    removeHost: async (hostId: string) => {
      pairingAttemptSeq += 1;
      const wasActive = vault.getActiveHostId() === hostId;
      let cleanupWarning: string | null = null;
      try {
        await vault.purgeHost(hostId);
      } catch (err: unknown) {
        if (!(err instanceof HostKeyCleanupError)) {
          throw err;
        }
        cleanupWarning = err.message;
      }
      if (cleanupWarning !== null) {
        lastPairingError = cleanupWarning;
        emitHostStateSnapshot();
      }
      if (wasActive) {
        pendingHostSwitch = true;
      }
      triggerReconnect();
    },
    updateHostSettings: async (hostId: string, patch: MobileHostSettingsPatch) => {
      await vault.updateHostSettings(hostId, patch);
      if (vault.getActiveHostId() === hostId) {
        triggerReconnect();
      }
    },
    haptic: async (kind: MobileHapticKind) => {
      if (kind === "light") {
        await plugins.haptics.impact({ style: "LIGHT" });
        return;
      }
      await plugins.haptics.notification({
        type: kind === "success" ? "SUCCESS" : "WARNING",
      });
    },
    onDeepLink: (cb) => pushClient.onDeepLink(cb),
    onHostStateChanged: (cb) => {
      hostStateListeners.add(cb);
      return () => {
        hostStateListeners.delete(cb);
      };
    },
    onReconnectRequested: (cb) => {
      reconnectListeners.add(cb);
      return () => {
        reconnectListeners.delete(cb);
      };
    },
    getPushSettings: async (hostId: string) => {
      const settings = vault.getPushSettings(hostId);
      const osPermission = await pushClient.getPermissionState();
      return { ...settings, osPermission };
    },
    updatePushSettings: async (hostId: string, settings: MobilePushSettingsPatch) => {
      await vault.updatePushSettings(hostId, settings);
      if (settings.enabled === true) {
        await pushClient.requestAndRegister();
      }
      const syncResult = await pushClient.syncPushSubscriptionAsync(true, hostId);
      const currentSettings = vault.getPushSettings(hostId);
      return { ...currentSettings, osPermission: syncResult.osPermission };
    },
  };

  if (typeof window !== "undefined") {
    window.__ANYPROJECTS_MOBILE__ = bridge;
  } else {
    (globalThis as { __ANYPROJECTS_MOBILE__?: MobilePlatformBridge }).__ANYPROJECTS_MOBILE__ =
      bridge;
  }

  return {
    plugins,
    vault,
    routeManager,
    pushClient,
    bridge,
    async start() {
      await plugins.statusBar.setStyle({ style: "DARK" }).catch(() => undefined);
      await plugins.statusBar.setBackgroundColor?.({ color: "#09090b" }).catch(() => undefined);
      await routeManager.start();
      await pushClient.start();
    },
    async stop() {
      await pushClient.stop();
      await routeManager.stop();
    },
  };
}

async function bootstrapMobileApp(): Promise<void> {
  const root = document.getElementById("root");
  if (!root) {
    return;
  }
  const runtime = await createMobileShellRuntime();
  await runtime.start();
  render(() => WebApp(), root);
}

if (typeof document !== "undefined" && document.getElementById("root")) {
  void bootstrapMobileApp();
}
