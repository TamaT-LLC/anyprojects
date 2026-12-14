import {
  type ClientCommandPayload,
  type PairedDeviceRecord,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RemoteAuthContext,
  type SubscriptionConfig,
  type SubscriptionTriggerPayload,
  type SystemClientCommandPayload,
  type TailscaleStatus,
} from "@anyprojects/contracts";
import { ulid } from "ulid";
import type { MainDb } from "./db/main-db.js";
import { OrchestratorError } from "./orchestrator/state-machine.js";
import { type DevicePairingService, toPairedDeviceRecord } from "./remote/pairing.js";
import type { TailscaleService } from "./remote/tailscale.js";
import { type CommandQueue, CommandQueueError } from "./runtime/command-queue.js";
import type { ControlSocketServer } from "./runtime/control-socket.js";
import { DAEMON_DRAINING_ERROR_CODE, type DaemonLifecycle } from "./runtime/daemon-lifecycle.js";
import type { InboxScheduler } from "./runtime/inbox-scheduler.js";
import type { SessionManager } from "./runtime/session-manager.js";
import type { SubscriptionRunner } from "./subscriptions/runner.js";
import type { WsGateway } from "./ws/gateway.js";
import type { RemoteAuthenticator } from "./ws/remote-auth.js";

const TURN_INITIATING_COMMANDS: ReadonlySet<ClientCommandPayload["type"]> = new Set([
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
    isDeviceActive: (deviceId) => {
      const row = mainDb.getDeviceToken(deviceId);
      if (!row) {
        return false;
      }
      const record = toPairedDeviceRecord(row);
      return record.revokedAt === null && (record.expiresAt === null || now() < record.expiresAt);
    },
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
  readonly sessionManager?: Pick<SessionManager, "resumeQueuedWorkers">;
  readonly devicePairing: DevicePairingService;
  readonly tailscale: TailscaleService;
  readonly daemonLifecycle: DaemonLifecycle;
  readonly controlSocketServer: ControlSocketServer;
  readonly subscriptionRunner: SubscriptionRunner;
  readonly getCachedTailscaleStatus: () => TailscaleStatus | null;
  readonly setCachedTailscaleStatus: (status: TailscaleStatus) => void;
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

/**
 * Wires Phase 5 handlers onto `WsGateway`, `DaemonLifecycle`, and `CommandQueue`:
 * remote auth, system commands, drain admission guard, subscription CRUD refresh, and snapshot extras.
 */
export function wirePhase5GatewayAndLifecycle(deps: Phase5GatewayWiring): () => void {
  const now = deps.now ?? Date.now;

  deps.wsGateway.setRemoteAuthenticator(
    createRemoteAuthenticator(deps.mainDb, deps.devicePairing, now),
  );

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
    daemonStatus: deps.daemonLifecycle.getStatus(),
  }));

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
      }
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
): Promise<{ readonly issued?: ReturnType<DevicePairingService["issueToken"]> }> {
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

/** Creates the SubscriptionRunner record callbacks wired to `CommandQueue`. */
export function buildSubscriptionRunnerCallbacks(commandQueue: CommandQueue): {
  readonly recordTrigger: (input: {
    readonly subscription: {
      readonly id: string;
      readonly projectId: string;
      readonly config?: SubscriptionConfig;
    };
    readonly trigger: SubscriptionTriggerPayload;
    readonly cursorStateJson: string | null;
  }) => Promise<void>;
  readonly recordPollState: (input: {
    readonly subscription: {
      readonly id: string;
      readonly projectId: string;
      readonly config?: SubscriptionConfig;
    };
    readonly cursorStateJson?: string | null;
    readonly lastError: string | null;
  }) => Promise<void>;
} {
  return {
    recordTrigger: async ({ subscription, trigger, cursorStateJson }) => {
      const state = commandQueue.getState();
      const coordinator = Object.values(state.threads).find(
        (t) => t.projectId === subscription.projectId && t.role === "coordinator",
      );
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
          ...(subscription.config !== undefined ? { expectedConfig: subscription.config } : {}),
        },
      });
    },
    recordPollState: async ({ subscription, cursorStateJson, lastError }) => {
      await commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "RecordSubscriptionPollState",
          projectId: subscription.projectId,
          subscriptionId: subscription.id,
          ...(cursorStateJson !== undefined ? { cursorStateJson } : {}),
          lastError,
          ...(subscription.config !== undefined ? { expectedConfig: subscription.config } : {}),
        },
      });
    },
  };
}
