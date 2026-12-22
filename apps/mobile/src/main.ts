import {
  type ClientFrame,
  type CompanionRouteEndpoint,
  type Decision,
  type ExecutionPlan,
  type ExecutionPlanFourPointSummary,
  type ExecutionPlanNode,
  type IntegrationTrain,
  MAX_E2EE_MEDIA_CHUNK_BYTES,
  type MediaErrorCode,
  type MediaTicketTarget,
  type MobilePairingTicketQrPayload,
  parseMobilePairingDeepLink,
  parseMobilePairingQrPayload,
  type ReviewVerdict,
  type VerificationRun,
  type WorkspaceProjectionSnapshot,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { App as WebApp } from "@anyprojects/web/App.js";
import {
  createMediaSessionManager,
  disposeAllRegisteredMediaSessions,
  type MediaChunkResult,
  type MediaOpenedResult,
  type MediaSessionManager,
  type MediaTicketResult,
} from "@anyprojects/web/media-session.js";
import type {
  MobileHapticKind,
  MobileHostSettingsPatch,
  MobileHostStateSnapshot,
  MobilePlatformBridge,
  MobilePushSettingsPatch,
  MobileScannedPairingQr,
} from "@anyprojects/web/mobile-bridge.js";
import { releaseSharedShikiResources } from "@anyprojects/web/shiki-client.js";
import { render } from "solid-js/web";
import { ulid } from "ulid";
import { createDemoWorkspace, DEMO_HOST_ID, demoHost } from "./demo-workspace.js";
import {
  createE2eeSocketFactory,
  type E2eeSessionTarget,
  E2eeTransportError,
  type WebSocketLike,
} from "./e2ee-transport.js";
import {
  deriveMobileExecutionPlanSummaries,
  type MobileDecisionSummaryCard,
  type MobileEvidenceSummary,
  mapMobileDecisionSummaryCard,
  mapMobileEvidenceSummary,
} from "./evidence-summary.js";
import {
  BiometricAuthError,
  type DeviceKeyStore,
  HostKeyCleanupError,
  HostVault,
  type PendingPairingSession,
} from "./host-vault.js";
import {
  type BarcodeScannerPluginLike,
  type BarcodeScanResultLike,
  detectMobilePlatform,
  type NativePluginRegistry,
  type PluginListenerHandleLike,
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
  readonly now?: () => number;
  readonly biometricGraceMs?: number;
  readonly mediaSession?: MediaSessionManager;
  readonly verifyMediaSha256?: (bytes: Uint8Array, expectedHex: string) => Promise<boolean>;
  readonly createMediaObjectUrl?: (blob: Blob) => string;
  readonly revokeMediaObjectUrl?: (url: string) => void;
}

export interface MobileWorkspaceSummary {
  readonly plans: readonly ExecutionPlanFourPointSummary[];
  readonly nonGitEvidence: readonly {
    readonly threadId: string;
    readonly runId: string;
    readonly evidence: MobileEvidenceSummary;
  }[];
  readonly integrationTrains: readonly IntegrationTrain[];
  readonly decisions: readonly MobileDecisionSummaryCard[];
}

export interface MobileShellRuntime {
  readonly plugins: NativePluginRegistry;
  readonly vault: HostVault;
  readonly routeManager: RouteManager;
  readonly pushClient: PushClient;
  readonly bridge: MobilePlatformBridge;
  readonly preferMp4: boolean;
  readonly mediaSession: MediaSessionManager;
  readonly getLatestWorkspaceSummary: () => MobileWorkspaceSummary | null;
  readonly prepareLaunch: () => Promise<void>;
  readonly start: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

export function extractMobileWorkspaceSummaryFromSnapshot(
  snapshotFrame: Readonly<Record<string, unknown>>,
  liveManifestSha256ByThread?: Readonly<Record<string, string>>,
): MobileWorkspaceSummary {
  const rawState = snapshotFrame["state"];
  if (!isPlainRecord(rawState)) {
    return {
      plans: [],
      nonGitEvidence: [],
      integrationTrains: [],
      decisions: [],
    };
  }
  const state = rawState as Partial<WorkspaceProjectionSnapshot>;
  const executionPlans = (state.executionPlans ?? {}) as Readonly<Record<string, ExecutionPlan>>;
  const executionPlanNodes = (state.executionPlanNodes ?? {}) as Readonly<
    Record<string, readonly ExecutionPlanNode[]>
  >;
  const decisionsMap = (state.decisions ?? {}) as Readonly<Record<string, Decision>>;
  const verificationRuns = (state.verificationRuns ?? {}) as Readonly<
    Record<string, VerificationRun>
  >;
  const reviewVerdicts = (state.reviewVerdicts ?? {}) as Readonly<Record<string, ReviewVerdict>>;
  const workspaceRuns = (state.workspaceVerificationRuns ?? {}) as Readonly<
    Record<string, WorkspaceVerificationRun>
  >;
  const snapshotLiveHashes = isPlainRecord(rawState["liveManifestSha256ByThread"])
    ? (rawState["liveManifestSha256ByThread"] as Readonly<Record<string, string>>)
    : undefined;
  const resolvedLiveHashes = liveManifestSha256ByThread ?? snapshotLiveHashes;
  const integrationTrainsMap = (state.integrationTrains ?? {}) as Readonly<
    Record<string, IntegrationTrain>
  >;

  const plans = deriveMobileExecutionPlanSummaries(
    executionPlans,
    executionPlanNodes,
    decisionsMap,
  );

  const nonGitEvidence = Object.values(workspaceRuns)
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((wsRun) => ({
      threadId: wsRun.threadId,
      runId: wsRun.id,
      evidence: mapMobileEvidenceSummary({
        workspaceRun: wsRun,
        context: {
          isGitRepo: false,
          workspaceRun: wsRun,
          liveManifestSha256: resolvedLiveHashes?.[wsRun.threadId],
        },
      }),
    }));

  const integrationTrains = Object.values(integrationTrainsMap).sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );

  const verdictsList = Object.values(reviewVerdicts);
  const decisions = Object.values(decisionsMap)
    .filter((d) => d.status === "pending")
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((decision) => {
      const runId = decision.evidence?.verificationRunId ?? decision.sourceRefId;
      const run = verificationRuns[runId] ?? null;
      const workspaceRun = workspaceRuns[decision.sourceRefId] ?? workspaceRuns[runId] ?? null;
      const verdict = run?.mergedTreeHash
        ? verdictsList.find(
            (v) => v.targetThreadId === run.threadId && v.targetTreeHash === run.mergedTreeHash,
          )
        : undefined;
      return mapMobileDecisionSummaryCard({
        decision,
        run,
        workspaceRun,
        reviewVerdict: verdict,
        ...(workspaceRun && !run
          ? {
              context: {
                isGitRepo: false,
                workspaceRun,
                liveManifestSha256: resolvedLiveHashes?.[workspaceRun.threadId],
              },
            }
          : {}),
      });
    });

  return {
    plans,
    nonGitEvidence,
    integrationTrains,
    decisions,
  };
}

const SUMMARY_SNAPSHOT_STATE_KEYS = [
  "executionPlans",
  "executionPlanNodes",
  "decisions",
  "verificationRuns",
  "reviewVerdicts",
  "workspaceVerificationRuns",
  "integrationTrains",
  "liveManifestSha256ByThread",
] as const;

export function extractSummarySnapshotSlice(
  snapshotFrame: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const rawState = snapshotFrame["state"];
  if (!isPlainRecord(rawState)) {
    return { state: {} };
  }
  const slimState: Record<string, unknown> = {};
  for (const key of SUMMARY_SNAPSHOT_STATE_KEYS) {
    if (key in rawState) {
      slimState[key] = rawState[key];
    }
  }
  return { state: slimState };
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
  const coveredPermissionIds = new Set<string>();
  let count = 0;
  const decisions = state["decisions"];
  if (isPlainRecord(decisions)) {
    for (const decision of Object.values(decisions)) {
      if (isPlainRecord(decision) && decision["status"] === "pending") {
        count += 1;
        if (decision["kind"] === "permission" && typeof decision["sourceRefId"] === "string") {
          coveredPermissionIds.add(decision["sourceRefId"]);
        }
      }
    }
  }
  const permissions = state["permissions"];
  if (isPlainRecord(permissions)) {
    for (const perm of Object.values(permissions)) {
      if (
        isPlainRecord(perm) &&
        perm["status"] === "pending" &&
        (typeof perm["id"] !== "string" || !coveredPermissionIds.has(perm["id"]))
      ) {
        count += 1;
      }
    }
  }
  return count;
}

const MLKIT_MODULE_INSTALL_STATE_CANCELED = 3;
const MLKIT_MODULE_INSTALL_STATE_COMPLETED = 4;
const MLKIT_MODULE_INSTALL_STATE_FAILED = 5;
const DEFAULT_MLKIT_MODULE_INSTALL_TIMEOUT_MS = 60_000;

function isAlreadyInstalledModuleError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /already installed/i.test(message);
}

async function ensureAndroidBarcodeScannerModuleAvailable(
  scanner: BarcodeScannerPluginLike,
  timeoutMs = DEFAULT_MLKIT_MODULE_INSTALL_TIMEOUT_MS,
): Promise<void> {
  if (typeof scanner.isGoogleBarcodeScannerModuleAvailable !== "function") {
    return;
  }
  const initialStatus = await scanner.isGoogleBarcodeScannerModuleAvailable();
  if (initialStatus.available) {
    return;
  }
  if (typeof scanner.installGoogleBarcodeScannerModule !== "function") {
    throw new Error("Google Barcode Scanner module is unavailable on this device");
  }

  if (typeof scanner.addListener !== "function") {
    try {
      await scanner.installGoogleBarcodeScannerModule();
    } catch (err: unknown) {
      if (!isAlreadyInstalledModuleError(err)) {
        throw err;
      }
    }
    return;
  }

  let handle: PluginListenerHandleLike | null = null;
  let timeoutSignal: AbortSignal | null = null;
  let onTimeout: (() => void) | null = null;
  let settled = false;

  const cleanup = async (): Promise<void> => {
    if (timeoutSignal && onTimeout) {
      timeoutSignal.removeEventListener("abort", onTimeout);
    }
    timeoutSignal = null;
    onTimeout = null;
    const listenerHandle = handle;
    handle = null;
    if (listenerHandle) {
      try {
        await listenerHandle.remove();
      } catch {
        // Ignore listener removal errors during cleanup.
      }
    }
  };

  await new Promise<void>((resolve, reject) => {
    const finish = (
      outcome: { readonly ok: true } | { readonly ok: false; readonly err: unknown },
    ) => {
      if (settled) {
        return;
      }
      settled = true;
      void cleanup().finally(() => {
        if (outcome.ok) {
          resolve();
        } else {
          reject(outcome.err);
        }
      });
    };

    if (
      timeoutMs > 0 &&
      typeof AbortSignal !== "undefined" &&
      typeof AbortSignal.timeout === "function"
    ) {
      timeoutSignal = AbortSignal.timeout(timeoutMs);
      onTimeout = () => {
        finish({
          ok: false,
          err: new Error("Timed out waiting for Google Barcode Scanner module installation"),
        });
      };
      timeoutSignal.addEventListener("abort", onTimeout, { once: true });
    }

    void (async () => {
      try {
        handle =
          (await scanner.addListener?.("googleBarcodeScannerModuleInstallProgress", (event) => {
            if (event.state === MLKIT_MODULE_INSTALL_STATE_COMPLETED) {
              finish({ ok: true });
            } else if (event.state === MLKIT_MODULE_INSTALL_STATE_CANCELED) {
              finish({
                ok: false,
                err: new Error("Google Barcode Scanner module installation was canceled"),
              });
            } else if (event.state === MLKIT_MODULE_INSTALL_STATE_FAILED) {
              finish({
                ok: false,
                err: new Error("Failed to install Google Barcode Scanner module"),
              });
            }
          })) ?? null;

        if (settled) {
          await cleanup();
          return;
        }

        try {
          await scanner.installGoogleBarcodeScannerModule?.();
        } catch (err: unknown) {
          if (isAlreadyInstalledModuleError(err)) {
            finish({ ok: true });
            return;
          }
          try {
            const recheck = await scanner.isGoogleBarcodeScannerModuleAvailable?.();
            if (recheck?.available) {
              finish({ ok: true });
              return;
            }
          } catch {
            // Preserve the original install error below.
          }
          finish({ ok: false, err });
          return;
        }

        if (!settled) {
          try {
            const postStart = await scanner.isGoogleBarcodeScannerModuleAvailable?.();
            if (postStart?.available) {
              finish({ ok: true });
              return;
            }
          } catch {
            // Wait for progress events or timeout.
          }
          if (timeoutSignal === null && timeoutMs > 0) {
            finish({
              ok: false,
              err: new Error(
                "Google Barcode Scanner module download started. Wait a moment and try scanning again.",
              ),
            });
          }
        }
      } catch (err: unknown) {
        finish({ ok: false, err });
      }
    })();
  });
}

export const PAIRING_NO_ROUTES_ERROR =
  "This pairing QR code has no active connection routes. Open Remote Access on your desktop, enable LAN Direct, Tailscale, or Cloudflare Tunnel, then generate a new QR code.";

/** Tighter LAN handshake timeout when a remote fallback route (Tailscale/Cloudflare/custom) exists. */
export const LAN_FAILOVER_HANDSHAKE_TIMEOUT_MS = 2_500;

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
  const keyboardListeners: Array<{ remove(): Promise<void> | void }> = [];
  const preferMp4 = platform === "ios";
  const vault = new HostVault({
    secureStorage: plugins.secureStorage,
    biometrics: plugins.biometrics,
    ...(options.keyStore ? { keyStore: options.keyStore } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.biometricGraceMs !== undefined
      ? { biometricGraceMs: options.biometricGraceMs }
      : {}),
    platform,
  });

  await vault.load();

  let demo: ReturnType<typeof createDemoWorkspace> | null = null;
  let activeHostConnectedId: string | null = null;
  let activeSocketId: number | null = null;
  let activeSendPlaintext: ((json: string) => void) | null = null;
  let activeForceReconnect: (() => void) | null = null;
  const pendingCommandAcks = new Map<
    string,
    { readonly hostId: string; readonly resolve: (acked: boolean) => void }
  >();
  const resolvePendingCommandAcksForHost = (hostId: string, acked: boolean): void => {
    for (const [cmdId, entry] of pendingCommandAcks.entries()) {
      if (entry.hostId === hostId) {
        pendingCommandAcks.delete(cmdId);
        entry.resolve(acked);
      }
    }
  };
  class MobileMediaError extends Error {
    readonly code: MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED";
    constructor(code: MediaErrorCode | "CONNECTION_CLOSED" | "NOT_CONNECTED", message: string) {
      super(message);
      this.name = "MobileMediaError";
      this.code = code;
    }
  }
  const pendingMediaRequests = new Map<
    string,
    {
      readonly hostId: string;
      readonly resolve: (value: unknown) => void;
      readonly reject: (err: Error) => void;
    }
  >();
  const rejectPendingMediaRequests = (hostId: string | undefined, message: string): void => {
    for (const [reqId, entry] of pendingMediaRequests.entries()) {
      if (hostId === undefined || entry.hostId === hostId) {
        pendingMediaRequests.delete(reqId);
        entry.reject(new MobileMediaError("CONNECTION_CLOSED", message));
      }
    }
  };
  const mediaConnectionRestoreListeners = new Set<() => void>();
  let lastEmittedHostId: string | null = vault.getActiveHostId();
  let snapshotSeq = 0;
  let lastPairingError: string | null = null;
  let lastErrorFromBiometrics = false;
  let biometricLockedHostId: string | null = null;
  let suppressHostStateSnapshots = false;
  let deferredHostStateSnapshot = false;
  let pairingAttemptSeq = 0;
  let sessionAttemptSeq = 0;
  let latestWorkspaceSummary: MobileWorkspaceSummary | null = null;
  const latestSnapshotByHostId = new Map<string, Record<string, unknown>>();
  const liveManifestByHostAndThread = new Map<string, Record<string, string>>();
  const attentionCountByHostId = new Map<string, number>();
  const hostStateListeners = new Set<(snapshot: MobileHostStateSnapshot) => void>();
  const reconnectListeners = new Set<(sourceSnapshotSeq?: number) => void>();
  const attemptContextByTarget = new WeakMap<
    E2eeSessionTarget,
    {
      readonly pending: PendingPairingSession | null;
      readonly route: ResolvedRouteCandidate | null;
    }
  >();

  const sendClientFrame = (frame: ClientFrame, targetHostId?: string): boolean => {
    if (
      demo ||
      !activeSendPlaintext ||
      (targetHostId !== undefined && activeHostConnectedId !== targetHostId)
    ) {
      return false;
    }
    activeSendPlaintext(JSON.stringify(frame));
    if (activeHostConnectedId !== null && routeManager.isAppActive()) {
      vault.touchBiometricUnlockIfWithinGrace(activeHostConnectedId);
    }
    return true;
  };

  const sendMediaFrame = <T>(frame: ClientFrame & { readonly requestId: string }): Promise<T> => {
    const hostId = activeHostConnectedId ?? vault.getActiveHostId();
    if (!hostId || !activeSendPlaintext) {
      return Promise.reject(
        new MobileMediaError("NOT_CONNECTED", "E2EE host connection is not ready."),
      );
    }
    return new Promise<T>((resolve, reject) => {
      pendingMediaRequests.set(frame.requestId, {
        hostId,
        resolve: (value) => resolve(value as T),
        reject,
      });
      if (!sendClientFrame(frame, hostId)) {
        pendingMediaRequests.delete(frame.requestId);
        reject(new MobileMediaError("NOT_CONNECTED", "E2EE host connection is not ready."));
      }
    });
  };

  const runtimeMediaSession = createMediaSessionManager({
    getDeliveryMode: () => "e2ee_chunk",
    getHostId: () => vault.getActiveHostId() ?? "mobile-none",
    preferMp4: () => preferMp4,
    requestMediaTicket: (target: MediaTicketTarget) =>
      sendMediaFrame<MediaTicketResult>({
        t: "media.issueTicket",
        requestId: ulid(),
        target,
      }),
    openMediaTransfer: (artifactId, openOptions) =>
      sendMediaFrame<MediaOpenedResult>({
        t: "media.open",
        requestId: ulid(),
        artifactId,
        ...(openOptions?.preferMp4 !== undefined ? { preferMp4: openOptions.preferMp4 } : {}),
      }),
    readMediaChunk: (transferId, offset, length = MAX_E2EE_MEDIA_CHUNK_BYTES) =>
      sendMediaFrame<MediaChunkResult>({
        t: "media.readChunk",
        requestId: ulid(),
        transferId,
        offset,
        length,
      }),
    closeMediaTransfer: (transferId) => {
      sendClientFrame({ t: "media.close", transferId, requestId: ulid() });
    },
    onConnectionRestored: (cb) => {
      mediaConnectionRestoreListeners.add(cb);
      return () => {
        mediaConnectionRestoreListeners.delete(cb);
      };
    },
    ...(options.verifyMediaSha256 ? { verifySha256: options.verifyMediaSha256 } : {}),
    ...(options.createMediaObjectUrl ? { createObjectUrl: options.createMediaObjectUrl } : {}),
    ...(options.revokeMediaObjectUrl ? { revokeObjectUrl: options.revokeMediaObjectUrl } : {}),
  });

  const disposeAllMedia = (): void => {
    rejectPendingMediaRequests(undefined, "Media session disposed.");
    runtimeMediaSession.disposeAll();
    options.mediaSession?.disposeAll();
    disposeAllRegisteredMediaSessions();
  };

  const triggerReconnect = (sourceSnapshotSeq?: number): void => {
    if (reconnectListeners.size > 0) {
      for (const listener of reconnectListeners) {
        listener(sourceSnapshotSeq);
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
    ...(options.now ? { now: options.now } : {}),
    onReconnectNeeded: () => {
      if (demo) return;
      if (
        biometricLockedHostId !== null &&
        vault.getActiveHostId() === biometricLockedHostId &&
        vault.getPendingPairing() === null
      ) {
        return;
      }
      triggerReconnect();
    },
    onPresenceChange: (isActive) => {
      if (!isActive) {
        const activeHostId = vault.getActiveHostId();
        if (activeHostId !== null) {
          vault.touchBiometricUnlockIfWithinGrace(activeHostId);
        }
        disposeAllMedia();
        releaseSharedShikiResources({ clearCache: false });
      }
      sendClientFrame({ t: "clientPresence", foreground: isActive });
    },
  });

  const getHosts = () =>
    demo
      ? [demoHost]
      : vault.toHostSummaries((host) => {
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
            ...(mdns ? { mdnsUrl: mdns.wsUrl } : {}),
          };
        });
  const emitHostStateSnapshot = (): void => {
    if (suppressHostStateSnapshots) {
      deferredHostStateSnapshot = true;
      return;
    }
    const activeId = demo ? DEMO_HOST_ID : vault.getActiveHostId();
    const activeRoute = demo ? null : routeManager.selectBestRouteForActiveTarget();
    const activeRouteKind = activeRoute && activeRoute.kind !== "custom" ? activeRoute.kind : null;
    const hostSwitched = lastEmittedHostId !== null && activeId !== lastEmittedHostId;
    lastEmittedHostId = activeId;
    if (hostSwitched) {
      disposeAllMedia();
      releaseSharedShikiResources({ clearCache: true });
    }
    snapshotSeq += 1;

    const snapshot: MobileHostStateSnapshot = {
      hosts: getHosts(),
      activeHostId: activeId,
      activeRouteLabel: demo ? demoHost.activeRouteLabel : (activeRoute?.label ?? null),
      activeWsUrl: demo ? demoHost.wsUrl : (activeRoute?.wsUrl ?? null),
      activeRouteKind,
      ...(hostSwitched ? { hostSwitched: true } : {}),
      snapshotSeq,
      biometricLocked:
        biometricLockedHostId !== null &&
        activeId === biometricLockedHostId &&
        vault.getPendingPairing() === null,
      pairingError: lastPairingError,
    };
    for (const listener of hostStateListeners) {
      listener(snapshot);
    }
  };

  vault.subscribe(emitHostStateSnapshot);
  routeManager.subscribe(emitHostStateSnapshot);

  const startPairingFromPayload = async (
    payload: MobilePairingTicketQrPayload,
    rethrow: boolean,
  ): Promise<"started" | "superseded" | "failed"> => {
    if (payload.hostId === DEMO_HOST_ID || demo) {
      if (rethrow) throw new Error("Invalid pairing target");
      return "failed";
    }
    const candidates = routeManager.getOrderedCandidatesForRoutes(payload.hostId, payload.routes);
    if (candidates.length === 0) {
      const err = new Error(PAIRING_NO_ROUTES_ERROR);
      lastPairingError = err.message;
      emitHostStateSnapshot();
      if (rethrow) {
        throw err;
      }
      return "failed";
    }
    const attemptSeq = ++pairingAttemptSeq;
    sessionAttemptSeq += 1;
    biometricLockedHostId = null;
    lastErrorFromBiometrics = false;
    lastPairingError = null;
    const seqBefore = snapshotSeq;
    try {
      const session = await vault.beginPairing(payload);
      if (attemptSeq !== pairingAttemptSeq) {
        if (demo && vault.getPendingPairing() === session) vault.cancelPendingPairing();
        return "superseded";
      }
      if (vault.getPendingPairing() === session) {
        triggerReconnect(snapshotSeq !== seqBefore ? snapshotSeq : undefined);
      }
      return "started";
    } catch (err: unknown) {
      if (attemptSeq !== pairingAttemptSeq) {
        return "superseded";
      }
      lastPairingError = err instanceof Error ? err.message : String(err);
      emitHostStateSnapshot();
      if (rethrow) {
        throw err;
      }
      return "failed";
    }
  };

  pushClient = new PushClient({
    pushNotifications: plugins.pushNotifications,
    app: plugins.app,
    vault,
    routeManager,
    platform,
    sendClientFrame,
    ...(options.now ? { now: options.now } : {}),
    onPairingDeepLink: async (qrPayload) => {
      // 新しい接続先の通知まで再接続を待ち、直前の Mac への接続を挟まない。
      if (qrPayload.hostId !== DEMO_HOST_ID) demo = null;
      await startPairingFromPayload(qrPayload, false);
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
      const attemptSeq = ++sessionAttemptSeq;
      const pending = vault.getPendingPairing();
      const targetHostId = pending ? pending.qrPayload.hostId : vault.getActiveHostId();
      const candidate = routeManager.selectBestRouteForActiveTarget(pending);
      if (pending && !candidate) {
        if (attemptSeq === sessionAttemptSeq && lastPairingError !== PAIRING_NO_ROUTES_ERROR) {
          lastPairingError = PAIRING_NO_ROUTES_ERROR;
          emitHostStateSnapshot();
        }
        return null;
      }
      let target: E2eeSessionTarget | null;
      try {
        target = await vault.buildSessionTarget(candidate?.wsUrl, pending);
      } catch (err: unknown) {
        if (
          err instanceof BiometricAuthError &&
          attemptSeq === sessionAttemptSeq &&
          (targetHostId === null || vault.getActiveHostId() === targetHostId)
        ) {
          biometricLockedHostId = err.hostId ?? vault.getActiveHostId();
          lastPairingError = err.message;
          lastErrorFromBiometrics = true;
          emitHostStateSnapshot();
        }
        throw err;
      }
      if (
        attemptSeq === sessionAttemptSeq &&
        (biometricLockedHostId !== null || lastErrorFromBiometrics)
      ) {
        biometricLockedHostId = null;
        if (lastErrorFromBiometrics) {
          lastPairingError = null;
          lastErrorFromBiometrics = false;
          emitHostStateSnapshot();
        }
      }
      if (
        target &&
        candidate?.kind === "lan" &&
        routeManager.hasNonLanFallbackForActiveTarget(pending)
      ) {
        target = { ...target, handshakeTimeoutMs: LAN_FAILOVER_HANDSHAKE_TIMEOUT_MS };
      }
      if (target) {
        attemptContextByTarget.set(target, { pending, route: candidate });
      }
      return target;
    },
    onAuthOk: async (authOk, target) => {
      const attemptCtx = attemptContextByTarget.get(target);
      const pending = attemptCtx?.pending;
      // Suppress intermediate host-state snapshots across persistence and markRouteSucceeded so
      // an expired LAN failure cooldown cannot emit a LAN activeWsUrl before onSocketReady.
      suppressHostStateSnapshots = true;
      deferredHostStateSnapshot = false;
      try {
        if (target.auth.kind === "pair" && pending && pending.qrPayload.hostId === authOk.hostId) {
          try {
            // The single-use ticket is already spent on the server once e2ee.auth.ok is issued;
            // consume it silently before persisting so neither a vault failure replays the ticket
            // nor an intermediate snapshot flashes back to the previous paired host.
            vault.consumePendingPairing(pending, { silent: true });
            const completed = await vault.completePairing(pending, authOk);
            lastPairingError = null;
            if (
              vault.getActiveHostId() !== completed.hostId ||
              vault.getPendingPairing() !== null
            ) {
              deferredHostStateSnapshot = true;
              return false;
            }
          } catch (err: unknown) {
            lastPairingError = `Pairing persistence failed (${err instanceof Error ? err.message : String(err)}). Scan a new QR code to retry.`;
            deferredHostStateSnapshot = true;
            throw new LocalVaultPersistenceError(lastPairingError, err);
          }
        } else {
          try {
            await vault.recordResumeAuthOk(authOk, attemptCtx?.route);
            lastPairingError = null;
          } catch (err: unknown) {
            lastPairingError = `Failed to update host credentials (${err instanceof Error ? err.message : String(err)}).`;
            deferredHostStateSnapshot = true;
            throw new LocalVaultPersistenceError(lastPairingError, err);
          }
        }
        if (attemptCtx?.route) {
          routeManager.markRouteSucceeded(authOk.hostId, attemptCtx.route);
        }
        if (routeManager.isAppActive()) {
          vault.touchBiometricUnlockIfWithinGrace(authOk.hostId);
        }
      } finally {
        suppressHostStateSnapshots = false;
        if (deferredHostStateSnapshot) {
          deferredHostStateSnapshot = false;
          emitHostStateSnapshot();
        }
      }
    },
    onSocketReady: (sendPlaintext, forceReconnect, target, socketId) => {
      if (activeHostConnectedId && activeHostConnectedId !== target.hostId) {
        routeManager.setHostConnected(activeHostConnectedId, false);
      }
      activeHostConnectedId = target.hostId;
      routeManager.setHostConnected(target.hostId, true);
      activeSocketId = socketId ?? null;
      activeSendPlaintext = sendPlaintext;
      activeForceReconnect = forceReconnect;
      pushClient.resetSyncState();
      sendClientFrame(
        { t: "clientPresence", foreground: routeManager.isAppActive() },
        target.hostId,
      );
      void pushClient.syncPushSubscriptionAsync(true, target.hostId);
      for (const listener of Array.from(mediaConnectionRestoreListeners)) {
        listener();
      }
      emitHostStateSnapshot();
    },
    onSocketClosed: (target, socketId) => {
      if (
        activeHostConnectedId === target.hostId &&
        (socketId === undefined || activeSocketId === socketId)
      ) {
        routeManager.setHostConnected(target.hostId, false);
        activeHostConnectedId = null;
        activeSocketId = null;
        activeSendPlaintext = null;
        activeForceReconnect = null;
        resolvePendingCommandAcksForHost(target.hostId, false);
        rejectPendingMediaRequests(target.hostId, "E2EE socket closed.");
        emitHostStateSnapshot();
      }
    },
    onDecryptedMessage: (plaintext, target, _socketId, preParsed) => {
      const awaitingCommandAck = pendingCommandAcks.size > 0;
      const awaitingMedia = pendingMediaRequests.size > 0;
      if (
        preParsed === undefined &&
        !plaintext.includes('"CompanionRoutesUpdated"') &&
        !plaintext.includes('"LiveWorkspaceManifestUpdated"') &&
        !plaintext.includes('"snapshot"') &&
        !(
          awaitingCommandAck &&
          (plaintext.includes('"command.ack"') || plaintext.includes('"command.error"'))
        ) &&
        !(
          awaitingMedia &&
          (plaintext.includes('"mediaTicket"') ||
            plaintext.includes('"mediaOpened"') ||
            plaintext.includes('"mediaChunk"') ||
            plaintext.includes('"mediaHistory"') ||
            plaintext.includes('"mediaError"'))
        ) &&
        !plaintext.includes("\\u")
      ) {
        return undefined;
      }
      let parsed: unknown = preParsed;
      if (parsed === undefined) {
        try {
          parsed = JSON.parse(plaintext);
        } catch {
          return undefined;
        }
      }
      if (!isPlainRecord(parsed)) {
        return parsed;
      }
      if (
        (parsed["t"] === "command.ack" || parsed["t"] === "command.error") &&
        typeof parsed["commandId"] === "string"
      ) {
        const pendingAck = pendingCommandAcks.get(parsed["commandId"]);
        if (pendingAck && pendingAck.hostId === target.hostId) {
          pendingCommandAcks.delete(parsed["commandId"]);
          pendingAck.resolve(parsed["t"] === "command.ack" && parsed["ok"] !== false);
        }
      } else if (parsed["t"] === "system" && isPlainRecord(parsed["event"])) {
        const ev = parsed["event"];
        if (ev["type"] === "CompanionRoutesUpdated" && ev["hostId"] === target.hostId) {
          const routes = Array.isArray(ev["routes"])
            ? (ev["routes"] as readonly CompanionRouteEndpoint[])
            : [];
          void routeManager.applyServerRoutes(target.hostId, routes);
        } else if (
          ev["type"] === "LiveWorkspaceManifestUpdated" &&
          typeof ev["threadId"] === "string" &&
          typeof ev["manifestSha256"] === "string"
        ) {
          const prevHostManifests = liveManifestByHostAndThread.get(target.hostId) ?? {};
          const nextHostManifests: Record<string, string> = {
            ...prevHostManifests,
            [ev["threadId"]]: ev["manifestSha256"],
          };
          liveManifestByHostAndThread.set(target.hostId, nextHostManifests);
          const lastSnap = latestSnapshotByHostId.get(target.hostId);
          if (lastSnap) {
            latestWorkspaceSummary = extractMobileWorkspaceSummaryFromSnapshot(
              lastSnap,
              nextHostManifests,
            );
            emitHostStateSnapshot();
          }
        }
      } else if (
        (parsed["t"] === "mediaTicket" ||
          parsed["t"] === "mediaOpened" ||
          parsed["t"] === "mediaChunk" ||
          parsed["t"] === "mediaHistory" ||
          parsed["t"] === "mediaError") &&
        typeof parsed["requestId"] === "string"
      ) {
        const pendingMedia = pendingMediaRequests.get(parsed["requestId"]);
        if (pendingMedia && pendingMedia.hostId === target.hostId) {
          pendingMediaRequests.delete(parsed["requestId"]);
          if (parsed["t"] === "mediaError") {
            const code =
              typeof parsed["code"] === "string" ? (parsed["code"] as MediaErrorCode) : "INTERNAL";
            const msg =
              typeof parsed["message"] === "string" ? parsed["message"] : "Media request failed.";
            pendingMedia.reject(new MobileMediaError(code, msg));
          } else {
            pendingMedia.resolve(parsed);
          }
        }
      } else if (parsed["t"] === "snapshot") {
        attentionCountByHostId.set(target.hostId, countPendingPermissionsFromSnapshot(parsed));
        const summarySlice = extractSummarySnapshotSlice(parsed);
        latestSnapshotByHostId.set(target.hostId, summarySlice);
        const snapState = isPlainRecord(summarySlice["state"]) ? summarySlice["state"] : null;
        const snapLiveHashes =
          snapState && isPlainRecord(snapState["liveManifestSha256ByThread"])
            ? (snapState["liveManifestSha256ByThread"] as Record<string, string>)
            : {};
        const mergedManifests: Record<string, string> = {
          ...(liveManifestByHostAndThread.get(target.hostId) ?? {}),
          ...snapLiveHashes,
        };
        liveManifestByHostAndThread.set(target.hostId, mergedManifests);
        latestWorkspaceSummary = extractMobileWorkspaceSummaryFromSnapshot(
          summarySlice,
          mergedManifests,
        );
        emitHostStateSnapshot();
      }
      return parsed;
    },
    onHandshakeError: (err, target) => {
      if (
        target?.auth.kind === "pair" &&
        err instanceof E2eeTransportError &&
        err.authPhaseRejected === true &&
        err.closeCode === 4401
      ) {
        // The pinned host explicitly rejected e2ee.auth.pair (invalid/expired/spent ticket):
        // drop the pending pairing session so existing paired hosts remain immediately usable.
        const attemptCtx = attemptContextByTarget.get(target);
        const seqBeforeConsume = snapshotSeq;
        if (attemptCtx?.pending) {
          vault.consumePendingPairing(attemptCtx.pending, { silent: true });
        }
        lastPairingError =
          err.message || "Pairing ticket was rejected or expired. Scan a new QR code to retry.";
        lastErrorFromBiometrics = false;
        emitHostStateSnapshot();
        const seqAfterError = snapshotSeq;
        queueMicrotask(() => {
          if (vault.getActiveHost() && vault.getPendingPairing() === null) {
            // Reconnect with existing valid credentials (passing seqAfterError prevents a
            // duplicate connect if App already switched endpoints on the snapshot above).
            triggerReconnect(seqAfterError !== seqBeforeConsume ? seqAfterError : undefined);
          }
        });
        return;
      }
      if (
        !(err instanceof LocalVaultPersistenceError) &&
        !(err instanceof BiometricAuthError) &&
        !(err instanceof E2eeTransportError && err.afterAuthOk === true) &&
        target?.wsUrlOverride
      ) {
        routeManager.markRouteFailed(target.hostId, target.wsUrlOverride);
      }
    },
    onRemoteRevoked: (hostId) => {
      disposeAllMedia();
      releaseSharedShikiResources({ clearCache: true });
      attentionCountByHostId.delete(hostId);
      latestSnapshotByHostId.delete(hostId);
      liveManifestByHostAndThread.delete(hostId);
      routeManager.setHostConnected(hostId, false);
      const wasActiveConnected = activeHostConnectedId === hostId;
      if (wasActiveConnected) {
        activeHostConnectedId = null;
        activeSocketId = null;
        activeSendPlaintext = null;
        activeForceReconnect = null;
      }
      resolvePendingCommandAcksForHost(hostId, false);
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
    createSocket: (url) => (demo ? demo() : createSocket(url)),
    getHosts,
    getActiveHostId: () => (demo ? DEMO_HOST_ID : vault.getActiveHostId()),
    getActiveRouteLabel: () =>
      demo
        ? demoHost.activeRouteLabel
        : (routeManager.selectBestRouteForActiveTarget()?.label ?? null),
    getActiveWsUrl: () =>
      demo ? demoHost.wsUrl : (routeManager.selectBestRouteForActiveTarget()?.wsUrl ?? null),
    pairWithInput: async (rawText) => {
      const payload = parsePairingInput(rawText.trim());
      if (!payload) throw new SyntaxError("Invalid pairing link or code.");
      await startPairingFromPayload(payload, true);
    },
    startDemoWorkspace: () => {
      if (demo) return;
      pairingAttemptSeq++;
      sessionAttemptSeq++;
      demo = createDemoWorkspace();
      lastPairingError = null;
      vault.cancelPendingPairing();
      emitHostStateSnapshot();
      triggerReconnect(snapshotSeq);
    },
    exitDemoWorkspace: () => {
      if (!demo) return;
      demo = null;
      emitHostStateSnapshot();
      if (vault.getActiveHostId()) triggerReconnect(snapshotSeq);
    },
    selectHost: async (hostId: string) => {
      if (hostId === DEMO_HOST_ID) return;
      demo = null;
      disposeAllMedia();
      pairingAttemptSeq += 1;
      sessionAttemptSeq += 1;
      biometricLockedHostId = null;
      lastErrorFromBiometrics = false;
      lastPairingError = null;
      const seqBefore = snapshotSeq;
      await vault.selectHost(hostId);
      triggerReconnect(snapshotSeq !== seqBefore ? snapshotSeq : undefined);
    },
    scanPairingQr: async (): Promise<MobileScannedPairingQr | null> => {
      const supported = await plugins.barcodeScanner.isSupported?.();
      if (supported && !supported.supported) {
        return { rawText: "", cancelled: true };
      }
      await plugins.barcodeScanner.requestPermissions?.();
      if (platform === "android") {
        await ensureAndroidBarcodeScannerModuleAvailable(plugins.barcodeScanner);
      }
      let result: BarcodeScanResultLike;
      try {
        result = await plugins.barcodeScanner.scan({ formats: ["QR_CODE"] });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        if (/^scan cancell?ed\.?$/i.test(message.trim())) {
          return { rawText: "", cancelled: true };
        }
        throw err;
      }
      const rawText =
        result.barcodes[0]?.rawValue?.trim() ?? result.barcodes[0]?.displayValue?.trim() ?? "";
      if (!rawText) {
        return { rawText: "", cancelled: true };
      }
      const payload = parsePairingInput(rawText);
      if (payload) {
        const outcome = await startPairingFromPayload(payload, true);
        if (outcome === "superseded") {
          return { rawText: "", cancelled: true };
        }
      }
      return { rawText };
    },
    removeHost: async (hostId: string) => {
      const releaseRemoving = pushClient.beginHostRemoval(hostId);
      try {
        const hostBeforeRemove = vault.getHost(hostId);
        let unregisterAcked = false;
        if (
          hostBeforeRemove !== null &&
          activeHostConnectedId === hostId &&
          activeSendPlaintext !== null
        ) {
          const unregisterFrames = pushClient.createUnregisterPushFrames();
          const ackResults = await Promise.all(
            unregisterFrames.map(
              ({ commandId, frame }) =>
                new Promise<boolean>((resolveAck) => {
                  let settled = false;
                  const timeoutSignal =
                    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
                      ? AbortSignal.timeout(1_500)
                      : null;
                  const finish = (ok: boolean): void => {
                    if (settled) {
                      return;
                    }
                    settled = true;
                    pendingCommandAcks.delete(commandId);
                    timeoutSignal?.removeEventListener("abort", onTimeout);
                    resolveAck(ok);
                  };
                  const onTimeout = (): void => {
                    finish(false);
                  };
                  pendingCommandAcks.set(commandId, { hostId, resolve: finish });
                  timeoutSignal?.addEventListener("abort", onTimeout, { once: true });
                  if (!sendClientFrame(frame, hostId)) {
                    finish(false);
                  } else if (timeoutSignal === null) {
                    finish(false);
                  }
                }),
            ),
          );
          unregisterAcked = ackResults.every(Boolean);
        }
        const wasActive = vault.getActiveHostId() === hostId;
        const wasPending = vault.getPendingPairing()?.qrPayload.hostId === hostId;
        if (wasPending) {
          pairingAttemptSeq += 1;
        }
        if (wasActive || wasPending) {
          sessionAttemptSeq += 1;
        }
        if (biometricLockedHostId === hostId) {
          biometricLockedHostId = null;
          if (lastErrorFromBiometrics) {
            lastErrorFromBiometrics = false;
            lastPairingError = null;
          }
        } else if ((wasActive || wasPending) && lastErrorFromBiometrics) {
          lastErrorFromBiometrics = false;
          lastPairingError = null;
        }
        const seqBefore = snapshotSeq;
        let cleanupWarning: string | null = null;
        try {
          await vault.purgeHost(hostId);
        } catch (err: unknown) {
          if (!(err instanceof HostKeyCleanupError)) {
            throw err;
          }
          cleanupWarning = err.message;
        }
        attentionCountByHostId.delete(hostId);
        latestSnapshotByHostId.delete(hostId);
        liveManifestByHostAndThread.delete(hostId);
        if (wasActive) {
          disposeAllMedia();
          releaseSharedShikiResources({ clearCache: true });
          pushClient.resetSyncState();
        }
        const pushWarning =
          hostBeforeRemove?.pushSettings.enabled && !unregisterAcked
            ? `Push notifications for ${hostBeforeRemove.hostName} could not be unregistered on the host. Revoke this device on your Mac to stop future push notifications.`
            : null;
        const combinedWarning = [cleanupWarning, pushWarning]
          .filter((msg): msg is string => msg !== null)
          .join(" ");
        const seqAfterPurge = snapshotSeq;
        if (combinedWarning.length > 0) {
          lastPairingError = combinedWarning;
          emitHostStateSnapshot();
        }
        if (wasActive) {
          triggerReconnect(seqAfterPurge !== seqBefore ? seqAfterPurge : undefined);
        }
      } finally {
        releaseRemoving();
      }
    },
    updateHostSettings: async (hostId: string, patch: MobileHostSettingsPatch) => {
      const seqBeforeSettings = sessionAttemptSeq;
      const snapshotSeqBefore = snapshotSeq;
      const existingBefore = vault.getHost(hostId);
      const preferredChanged =
        patch.preferredTransport !== undefined &&
        patch.preferredTransport !== existingBefore?.preferredTransport;
      const customUrlChanged =
        patch.customRouteUrl !== undefined &&
        patch.customRouteUrl.trim() !== (existingBefore?.customRouteUrl ?? "");
      const routePreferenceChanged = preferredChanged || customUrlChanged;
      const nonRouteSettingChanged =
        patch.biometricsEnabled !== undefined || patch.hostName !== undefined;
      try {
        await vault.updateHostSettings(hostId, patch);
      } catch (err: unknown) {
        if (err instanceof BiometricAuthError && seqBeforeSettings === sessionAttemptSeq) {
          lastPairingError = err.message;
          lastErrorFromBiometrics = true;
          emitHostStateSnapshot();
        }
        throw err;
      }
      const isActiveHost = vault.getActiveHostId() === hostId;
      if (isActiveHost && (routePreferenceChanged || nonRouteSettingChanged)) {
        sessionAttemptSeq += 1;
      }
      let clearedState = false;
      if (routePreferenceChanged) {
        const prevWsUrl = routeManager.selectBestRouteForActiveTarget()?.wsUrl;
        routeManager.clearFailureCooldowns(hostId);
        if (routeManager.selectBestRouteForActiveTarget()?.wsUrl !== prevWsUrl) {
          clearedState = true;
        }
      }
      if (biometricLockedHostId === hostId) {
        biometricLockedHostId = null;
        clearedState = true;
        if (lastErrorFromBiometrics) {
          lastErrorFromBiometrics = false;
          lastPairingError = null;
        }
      } else if (
        biometricLockedHostId === null &&
        lastErrorFromBiometrics &&
        seqBeforeSettings ===
          sessionAttemptSeq -
            (isActiveHost && (routePreferenceChanged || nonRouteSettingChanged) ? 1 : 0)
      ) {
        lastErrorFromBiometrics = false;
        lastPairingError = null;
        clearedState = true;
      }
      if (clearedState) {
        emitHostStateSnapshot();
      }
      if (isActiveHost && (routePreferenceChanged || nonRouteSettingChanged)) {
        triggerReconnect(snapshotSeq !== snapshotSeqBefore ? snapshotSeq : undefined);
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
    ...(platform === "android"
      ? {
          openNotificationSettings: async () => {
            const { registerPlugin } = await import("@capacitor/core");
            await registerPlugin<{ open(): Promise<void> }>("NotificationSettings").open();
          },
        }
      : {}),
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
    preferMp4,
    mediaSession: options.mediaSession ?? runtimeMediaSession,
    getLatestWorkspaceSummary: () => latestWorkspaceSummary,
    async prepareLaunch() {
      const outcomes = await Promise.allSettled([
        routeManager.syncInitialState(),
        pushClient.resolveLaunchUrl(),
      ]);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      }
    },
    async start() {
      if (
        typeof document !== "undefined" &&
        plugins.keyboard.addListener &&
        !keyboardListeners.length
      ) {
        for (const event of ["keyboardDidShow", "keyboardDidHide"] as const) {
          try {
            keyboardListeners.push(
              await plugins.keyboard.addListener(event, () => {
                document.documentElement.toggleAttribute(
                  "data-keyboard-open",
                  event === "keyboardDidShow",
                );
              }),
            );
          } catch {
            // Browser previews may not provide native keyboard events.
          }
        }
      }
      // Wait for all startup tasks to settle before rejecting so a subsequent Retry never races
      // with a still-in-flight sibling start() whose `started` flag has not yet rolled back.
      const outcomes = await Promise.allSettled([
        plugins.statusBar.setStyle({ style: "DARK" }).catch(() => undefined),
        plugins.statusBar.setBackgroundColor?.({ color: "#09090b" }).catch(() => undefined),
        routeManager.start(),
        pushClient.start(),
      ]);
      for (const outcome of outcomes) {
        if (outcome.status === "rejected") {
          throw outcome.reason;
        }
      }
    },
    async stop() {
      await Promise.allSettled(keyboardListeners.splice(0).map((handle) => handle.remove()));
      if (typeof document !== "undefined")
        document.documentElement.removeAttribute("data-keyboard-open");
      disposeAllMedia();
      releaseSharedShikiResources({ clearCache: true });
      latestSnapshotByHostId.clear();
      liveManifestByHostAndThread.clear();
      attentionCountByHostId.clear();
      latestWorkspaceSummary = null;
      await Promise.all([pushClient.stop(), routeManager.stop()]);
    },
  };
}

let bootstrapInFlight = false;

export function renderMobileStartupError(
  root: HTMLElement,
  err: unknown,
  onRetry: () => void,
): void {
  const doc = root.ownerDocument;
  const wrapper = doc.createElement("div");
  wrapper.setAttribute("role", "alert");
  wrapper.className = "flex min-h-dvh items-center justify-center bg-zinc-950 px-6 text-zinc-100";

  const card = doc.createElement("div");
  card.className =
    "w-full max-w-sm space-y-3 rounded-2xl border border-zinc-800 bg-zinc-900 p-5 shadow-xl";

  const title = doc.createElement("h1");
  title.className = "text-base font-semibold text-zinc-100";
  title.textContent = "Unable to start AnyProjects";

  const detail = doc.createElement("p");
  detail.className = "text-xs leading-relaxed text-zinc-400";
  detail.textContent =
    err instanceof Error && err.message
      ? err.message
      : "Secure storage could not be read. Retry to unlock your paired hosts.";

  const retryButton = doc.createElement("button");
  retryButton.type = "button";
  retryButton.className =
    "inline-flex w-full items-center justify-center rounded-lg bg-sky-500 px-3 py-2 text-xs font-semibold text-zinc-950 hover:bg-sky-400";
  retryButton.textContent = "Retry";
  retryButton.addEventListener("click", onRetry);

  card.append(title, detail, retryButton);
  wrapper.append(card);
  root.replaceChildren(wrapper);
}

const MOBILE_RUNTIME_BANNER_ATTR = "data-mobile-runtime-error";

export function renderMobileRuntimeBanner(
  root: HTMLElement,
  err: unknown,
  onRetry: () => void,
): void {
  const doc = root.ownerDocument;
  const host = doc.body ?? root;
  host.querySelector(`[${MOBILE_RUNTIME_BANNER_ATTR}]`)?.remove();

  const banner = doc.createElement("div");
  banner.setAttribute(MOBILE_RUNTIME_BANNER_ATTR, "1");
  banner.setAttribute("role", "alert");
  banner.className =
    "fixed inset-x-3 top-3 z-50 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-zinc-900/95 px-3.5 py-2.5 text-xs text-zinc-100 shadow-lg";

  const message = doc.createElement("span");
  message.className = "min-w-0 flex-1 text-zinc-200";
  message.textContent =
    err instanceof Error && err.message
      ? `Background listeners failed to start: ${err.message}`
      : "Background network/push listeners failed to start.";

  const retryButton = doc.createElement("button");
  retryButton.type = "button";
  retryButton.className =
    "shrink-0 rounded-md bg-amber-400 px-2.5 py-1 text-[11px] font-semibold text-zinc-950 hover:bg-amber-300";
  retryButton.textContent = "Retry";
  retryButton.addEventListener("click", () => {
    banner.remove();
    onRetry();
  });

  banner.append(message, retryButton);
  host.append(banner);
}

export async function bootstrapMobileApp(
  targetRoot?: HTMLElement | null,
  options?: MobileShellRuntimeOptions,
): Promise<MobileShellRuntime | null> {
  if (bootstrapInFlight) {
    return null;
  }
  const root =
    targetRoot ?? (typeof document !== "undefined" ? document.getElementById("root") : null);
  if (!root) {
    return null;
  }
  bootstrapInFlight = true;
  let runtime: MobileShellRuntime | null = null;
  try {
    runtime = await createMobileShellRuntime(options);
    // Resolve cold-start launch deep link and initial foreground state BEFORE mounting WebApp
    // so the first WebSocket connects directly to the intended host without flashing the previous one.
    await runtime.prepareLaunch();
    root.replaceChildren();
    render(() => WebApp(), root);
    let runtimeStartInFlight = false;
    const startRuntimeWithRecovery = () => {
      if (runtimeStartInFlight) {
        return;
      }
      runtimeStartInFlight = true;
      void runtime?.start().then(
        () => {
          runtimeStartInFlight = false;
          (root.ownerDocument.body ?? root)
            .querySelector(`[${MOBILE_RUNTIME_BANNER_ATTR}]`)
            ?.remove();
        },
        (err: unknown) => {
          runtimeStartInFlight = false;
          renderMobileRuntimeBanner(root, err, startRuntimeWithRecovery);
        },
      );
    };
    startRuntimeWithRecovery();
    return runtime;
  } catch (err: unknown) {
    await runtime?.stop().catch(() => undefined);
    renderMobileStartupError(root, err, () => {
      void bootstrapMobileApp(root, options);
    });
    return null;
  } finally {
    bootstrapInFlight = false;
  }
}

if (typeof document !== "undefined" && document.getElementById("root")) {
  void bootstrapMobileApp();
}
