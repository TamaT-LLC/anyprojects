import {
  type ClientCommandPayload,
  DEFAULT_PUSH_SUBSCRIPTION_FILTER,
  getGithubPrOneShotWatch,
  type MobilePairingTicketQrPayload,
  type PairedDeviceRecord,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RecordSubscriptionTriggerCommand,
  type RemoteAuthContext,
  type SubscriptionConfig,
  type SubscriptionTriggerPayload,
  type SystemClientCommandPayload,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import type { MainDb } from "./db/main-db.js";
import { OrchestratorError } from "./orchestrator/state-machine.js";
import type { CompanionTransportManager } from "./remote/companion-manager.js";
import type { HostIdentity } from "./remote/e2ee-crypto.js";
import type { DevicePairingService } from "./remote/pairing.js";
import { resolveAllowedPushRelayOrigins, validatePushRelayUrl } from "./remote/push-dispatcher.js";
import type { TailscaleService } from "./remote/tailscale.js";
import { type CommandQueue, CommandQueueError } from "./runtime/command-queue.js";
import type { ControlSocketServer } from "./runtime/control-socket.js";
import { DAEMON_DRAINING_ERROR_CODE, type DaemonLifecycle } from "./runtime/daemon-lifecycle.js";
import type { InboxScheduler } from "./runtime/inbox-scheduler.js";
import type { SessionManager } from "./runtime/session-manager.js";
import type { SubscriptionRunner } from "./subscriptions/runner.js";
import type { SystemCommandOutcome, WsGateway } from "./ws/gateway.js";
import type { MediaGatewayBackend } from "./ws/media-ticket.js";
import type { RemoteAuthenticator } from "./ws/remote-auth.js";

const TURN_INITIATING_COMMANDS: ReadonlySet<ClientCommandPayload["type"]> = new Set([
  "GenerateReviewGuide",
  "StartChat",
  "SendPrompt",
  "BtwRequested",
  "StartArena",
  "AcceptFailover",
]);

/** True when a command starts or queues a new agent turn (rejected while daemon is draining). */
export function isTurnInitiatingClientCommand(type: ClientCommandPayload["type"]): boolean {
  return TURN_INITIATING_COMMANDS.has(type);
}

/** `RemoteAuthenticator` backed by `DevicePairingService` and `MainDb`. */
export function createRemoteAuthenticator(
  mainDb: MainDb,
  devicePairing: DevicePairingService,
  now: () => number = Date.now,
): RemoteAuthenticator {
  return {
    authenticate: (rawToken) => devicePairing.authenticateToken(rawToken, now()),
    isDeviceActive: (deviceId) => mainDb.isDeviceTokenActive(deviceId, now()),
  };
}

export function indexPairedDevices(
  devices: readonly PairedDeviceRecord[],
): Readonly<Record<string, PairedDeviceRecord>> {
  const map: Record<string, PairedDeviceRecord> = {};
  for (const device of devices) {
    map[device.id] = device;
  }
  return map;
}

export interface Phase5GatewayWiring {
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly wsGateway: WsGateway;
  readonly inboxScheduler: InboxScheduler;
  readonly sessionManager?: Pick<SessionManager, "resumeQueuedWorkers"> &
    Partial<
      Pick<SessionManager, "getLiveManifestSha256ByThread" | "refreshNonGitManifestsForProject">
    >;
  readonly devicePairing: DevicePairingService;
  readonly tailscale: TailscaleService;
  readonly daemonLifecycle: DaemonLifecycle;
  readonly controlSocketServer: ControlSocketServer;
  readonly subscriptionRunner: SubscriptionRunner;
  readonly getCachedTailscaleStatus: () => TailscaleStatus | null;
  readonly setCachedTailscaleStatus: (status: TailscaleStatus) => void;
  readonly hostIdentity?: HostIdentity;
  readonly companionManager?: CompanionTransportManager;
  readonly pushRelayUrl?: string;
  readonly allowedPushRelayUrls?: readonly string[];
  readonly mediaBackend?: MediaGatewayBackend;
  readonly now?: () => number;
}

function assertLocalContext(authContext: RemoteAuthContext, commandType: string): void {
  if (authContext.mode !== "local") {
    throw new CommandQueueError(
      REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      `Command ${commandType} requires a local connection`,
    );
  }
}

function assertRemoteDeviceContext(
  authContext: RemoteAuthContext,
  commandType: string,
): Extract<RemoteAuthContext, { readonly mode: "remote" }> {
  if (authContext.mode !== "remote") {
    throw new CommandQueueError(
      REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
      `Command ${commandType} requires an authenticated paired remote device`,
    );
  }
  return authContext;
}

/**
 * Wires Phase 5 & Phase 6 handlers onto `WsGateway`, `DaemonLifecycle`, and `CommandQueue`:
 * remote auth, system commands, drain admission guard, subscription CRUD refresh,
 * companion transports, push subscriptions, and snapshot extras.
 */
export function wirePhase5GatewayAndLifecycle(deps: Phase5GatewayWiring): () => void {
  const now = deps.now ?? Date.now;

  deps.wsGateway.setRemoteAuthenticator(
    createRemoteAuthenticator(deps.mainDb, deps.devicePairing, now),
  );

  if (deps.mediaBackend) {
    deps.wsGateway.setMediaBackend(deps.mediaBackend);
  }

  deps.wsGateway.setCommandAdmissionGuard((payload) => {
    if (!deps.daemonLifecycle.canAcceptNewTurns() && isTurnInitiatingClientCommand(payload.type)) {
      throw new CommandQueueError(
        DAEMON_DRAINING_ERROR_CODE,
        "Daemon is draining and not accepting new turns",
      );
    }
  });

  deps.wsGateway.setSnapshotExtrasProvider(() => ({
    pairedDevices: indexPairedDevices(deps.devicePairing.listDevices()),
    tailscaleStatus: deps.getCachedTailscaleStatus(),
    ...(deps.companionManager !== undefined
      ? { companionStatus: deps.companionManager.getStatus() }
      : {}),
    daemonStatus: deps.daemonLifecycle.getStatus(),
    ...(deps.sessionManager?.getLiveManifestSha256ByThread
      ? { liveManifestSha256ByThread: deps.sessionManager.getLiveManifestSha256ByThread() }
      : {}),
  }));

  deps.wsGateway.setSubscribeRefreshHandler((projectId) => {
    void deps.sessionManager?.refreshNonGitManifestsForProject?.(projectId);
  });

  deps.wsGateway.setSubscriptionPollHandler(async (_commandId, payload) => {
    await deps.subscriptionRunner.triggerPoll(payload.subscriptionId);
  });

  deps.wsGateway.setSystemCommandHandler(async (_commandId, payload, authContext) =>
    dispatchSystemCommand(deps, payload, authContext, now),
  );

  const unsubscribeLifecycle = deps.daemonLifecycle.onStatusChanged((status, change) => {
    deps.wsGateway.broadcastSystemEvent({
      type: "DaemonDrainChanged",
      status,
      at: now(),
    });
    deps.controlSocketServer.pushStatus(status);
    if (change === "phase") {
      if (status.phase === "running") {
        deps.inboxScheduler.resumePendingInboxes();
        deps.sessionManager?.resumeQueuedWorkers();
      } else deps.inboxScheduler.cancelTriage();
      deps.subscriptionRunner.refresh();
    }
  });

  const unsubscribeQueue = deps.commandQueue.onCommitted((result) => {
    if (
      result.events.some(
        (ev) =>
          ev.eventType === "SubscriptionCreated" ||
          ev.eventType === "SubscriptionUpdated" ||
          ev.eventType === "SubscriptionDeleted" ||
          (ev.eventType === "LibraryItemChanged" &&
            ev.payload.target.kind === "project" &&
            ev.payload.operation !== "rename"),
      )
    ) {
      deps.subscriptionRunner.refresh();
    }
    if (deps.companionManager) {
      void deps.companionManager.syncCaffeinate().catch(() => undefined);
    }
  });

  return () => {
    unsubscribeLifecycle();
    unsubscribeQueue();
  };
}

async function dispatchSystemCommand(
  deps: Phase5GatewayWiring,
  payload: SystemClientCommandPayload,
  authContext: RemoteAuthContext,
  now: () => number,
): Promise<SystemCommandOutcome> {
  switch (payload.type) {
    case "IssueDeviceToken": {
      assertLocalContext(authContext, payload.type);
      const issued = deps.devicePairing.issueToken({
        deviceName: payload.deviceName,
        ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
        ...(payload.ttlMs !== undefined ? { ttlMs: payload.ttlMs } : {}),
      });
      deps.wsGateway.broadcastSystemEvent({
        type: "DeviceTokenIssued",
        device: issued.device,
        at: now(),
      });
      return { issued };
    }
    case "RevokeDeviceToken": {
      assertLocalContext(authContext, payload.type);
      const device = deps.devicePairing.revokeDevice(payload.deviceId);
      if (!device) {
        throw new OrchestratorError("NOT_FOUND", `Device token ${payload.deviceId} not found`);
      }
      deps.wsGateway.disconnectDevice(device.id);
      deps.wsGateway.broadcastSystemEvent({
        type: "DeviceTokenRevoked",
        device,
        at: now(),
      });
      return {};
    }
    case "ConfigureTailscaleServe": {
      assertLocalContext(authContext, payload.type);
      const status = await deps.tailscale.configureServe(payload.enabled, deps.wsGateway.port);
      deps.setCachedTailscaleStatus(status);
      deps.wsGateway.broadcastSystemEvent({
        type: "TailscaleStatusUpdated",
        status,
        at: now(),
      });
      return {};
    }
    case "IssueMobilePairingTicket": {
      assertLocalContext(authContext, payload.type);
      if (!deps.hostIdentity || !deps.companionManager) {
        throw new CommandQueueError(
          "UNSUPPORTED",
          "Mobile companion identity is not configured on this server",
        );
      }
      const pairingTicket: MobilePairingTicketQrPayload = deps.devicePairing.issuePairingTicket({
        hostId: deps.hostIdentity.hostId,
        hostName: deps.companionManager.getHostName(),
        hostPubKey: deps.hostIdentity.hostPublicKeyBase64Url,
        routes: deps.companionManager.getActiveRoutes(),
        ...(payload.suggestedDeviceName !== undefined
          ? { suggestedDeviceName: payload.suggestedDeviceName }
          : {}),
        ...(payload.scope !== undefined ? { scope: payload.scope } : {}),
        ...(payload.ttlMs !== undefined ? { ttlMs: payload.ttlMs } : {}),
      });
      return { pairingTicket };
    }
    case "ConfigureCompanionTransports": {
      assertLocalContext(authContext, payload.type);
      if (!deps.companionManager) {
        throw new CommandQueueError(
          "UNSUPPORTED",
          "Companion transport manager is not configured on this server",
        );
      }
      await deps.companionManager.configure({
        ...(payload.lanEnabled !== undefined ? { lanEnabled: payload.lanEnabled } : {}),
        ...(payload.tailscaleEnabled !== undefined
          ? { tailscaleEnabled: payload.tailscaleEnabled }
          : {}),
        ...(payload.cloudflaredEnabled !== undefined
          ? { cloudflaredEnabled: payload.cloudflaredEnabled }
          : {}),
        ...(payload.cloudflaredMode !== undefined
          ? { cloudflaredMode: payload.cloudflaredMode }
          : {}),
        ...(payload.sleepPolicy !== undefined ? { sleepPolicy: payload.sleepPolicy } : {}),
      });
      return {};
    }
    case "RegisterPushSubscription": {
      const remote = assertRemoteDeviceContext(authContext, payload.type);
      const pushToken = payload.pushToken.trim();
      if (pushToken.length === 0) {
        throw new CommandQueueError("INVALID_STATE", "pushToken must not be empty");
      }
      const trimmedRelay = payload.relayUrl?.trim();
      let validatedRelayUrl: string | null = null;
      if (trimmedRelay && trimmedRelay.length > 0) {
        const allowedOrigins = resolveAllowedPushRelayOrigins([
          deps.pushRelayUrl ?? process.env["ANYPROJECTS_PUSH_RELAY_URL"],
          ...(deps.allowedPushRelayUrls ?? []),
        ]);
        validatedRelayUrl = validatePushRelayUrl(trimmedRelay, allowedOrigins);
        if (!validatedRelayUrl) {
          throw new CommandQueueError(
            "INVALID_STATE",
            "relayUrl is not an allowed push relay endpoint",
          );
        }
      }
      deps.mainDb.upsertPushSubscription({
        deviceId: remote.deviceId,
        platform: payload.platform,
        pushToken,
        privacyMode: payload.privacyMode ?? "summary",
        filter: payload.filter ?? DEFAULT_PUSH_SUBSCRIPTION_FILTER,
        relayUrl: validatedRelayUrl,
        updatedAt: now(),
      });
      return {};
    }
    case "UnregisterPushSubscription": {
      const remote = assertRemoteDeviceContext(authContext, payload.type);
      const pushToken = payload.pushToken?.trim();
      deps.mainDb.deletePushSubscriptionsForDeviceOrToken(
        remote.deviceId,
        pushToken && pushToken.length > 0 ? pushToken : undefined,
        now(),
      );
      return {};
    }
    case "BeginDaemonDrain": {
      await deps.daemonLifecycle.beginDrain({
        ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
        ...(payload.pendingUpdateVersion !== undefined
          ? { pendingUpdateVersion: payload.pendingUpdateVersion }
          : {}),
      });
      return {};
    }
    case "CancelDaemonDrain": {
      await deps.daemonLifecycle.cancelDrain();
      return {};
    }
    case "ForceInterruptAndDrain": {
      await deps.daemonLifecycle.forceInterruptAndDrain(
        payload.reason !== undefined ? { reason: payload.reason } : {},
      );
      return {};
    }
  }
}

/** What a poll result was based on, so the queue can reject it if that has changed meanwhile. */
function expectedSubscriptionState(subscription: {
  readonly config?: SubscriptionConfig;
  readonly cursorStateJson?: string | null;
}): Pick<RecordSubscriptionTriggerCommand, "expectedConfig" | "expectedCursorStateJson"> {
  const { config, cursorStateJson } = subscription;
  if (config === undefined) {
    return {};
  }
  return getGithubPrOneShotWatch(config) !== null && cursorStateJson !== undefined
    ? { expectedConfig: config, expectedCursorStateJson: cursorStateJson }
    : { expectedConfig: config };
}

/** Creates the SubscriptionRunner record callbacks wired to `CommandQueue`. */
export function buildSubscriptionRunnerCallbacks(commandQueue: CommandQueue): {
  readonly recordTrigger: (input: {
    readonly prMerged?: true;
    readonly subscription: {
      readonly id: string;
      readonly projectId: string;
      readonly config?: SubscriptionConfig;
      readonly cursorStateJson?: string | null;
    };
    readonly trigger: SubscriptionTriggerPayload;
    readonly cursorStateJson: string | null;
  }) => Promise<void>;
  readonly recordPollState: (input: {
    readonly prMerged?: true;
    readonly subscription: {
      readonly id: string;
      readonly projectId: string;
      readonly config?: SubscriptionConfig;
      readonly cursorStateJson?: string | null;
    };
    readonly cursorStateJson?: string | null;
    readonly lastError: string | null;
  }) => Promise<void>;
} {
  return {
    recordTrigger: async ({ prMerged, subscription, trigger, cursorStateJson }) => {
      const coordinator = commandQueue.getCoordinatorThreadForProject(subscription.projectId);
      if (!coordinator) {
        throw new OrchestratorError(
          "NOT_FOUND",
          `No coordinator thread found for project ${subscription.projectId}`,
        );
      }
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordSubscriptionTrigger",
          projectId: subscription.projectId,
          trigger,
          coordinatorThreadId: coordinator.id,
          inboxItemId: ulid(),
          cursorStateJson,
          ...(prMerged ? { prMerged } : {}),
          ...expectedSubscriptionState(subscription),
        },
      });
    },
    recordPollState: async ({ prMerged, subscription, cursorStateJson, lastError }) => {
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordSubscriptionPollState",
          projectId: subscription.projectId,
          subscriptionId: subscription.id,
          ...(cursorStateJson !== undefined ? { cursorStateJson } : {}),
          lastError,
          ...(prMerged ? { prMerged } : {}),
          ...expectedSubscriptionState(subscription),
        },
      });
    },
  };
}
