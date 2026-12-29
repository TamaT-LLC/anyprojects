import { basename } from "node:path";
import {
  CONTROL_SOCKET_PROTOCOL_VERSION,
  canDaemonAcceptNewTurns,
  classifyAttentionTier,
  type DaemonPhase,
  type DaemonStatusSnapshot,
  type DomainEvent,
  type DrainBeginParams,
  elicitationRequiresInteractiveReview,
  type ForceInterruptParams,
  isDaemonDrainReady,
  resolvePermissionNotificationKind,
  WS_PROTOCOL_VERSION,
} from "@anyprojects/contracts";
import { findPlanNode, hasInflightVerificationForThread } from "../orchestrator/evidence.js";
import { isAutoIntegrationPlan } from "../orchestrator/execution-plan.js";
import { generatedAudit } from "../orchestrator/state-machine/review-baton.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import type { ReviewGuideService } from "../review-guide/service.js";
import type { CommandQueue, ExecutedCommandResult } from "./command-queue.js";
import {
  type ControlSocketDaemonController,
  ControlSocketMethodError,
  type DesktopNotificationHub,
} from "./control-socket.js";
import type { PrivilegedCommandService } from "./privileged-command.js";

/** Error code returned to clients when a turn-initiating command arrives while draining. */
export const DAEMON_DRAINING_ERROR_CODE = "daemon_draining";

const DEFAULT_DRAIN_REASON = "Daemon drain requested";
const NOTIFICATION_BODY_MAX_CHARS = 280;

export interface DaemonLifecycleOptions {
  readonly privilegedCommands?: Pick<
    PrivilegedCommandService,
    "supported" | "beginDrain" | "cancelDrain" | "forceDrain" | "activeCount" | "onSettled"
  >;
  readonly reviewGuides?: Pick<ReviewGuideService, "activeCount" | "interrupt" | "onSettled">;
  readonly commandQueue: CommandQueue;
  readonly notifications: DesktopNotificationHub;
  readonly buildId?: string;
  readonly version: string;
  readonly startedAt: number;
  readonly getWsPort: () => number;
  readonly isSafeMode: () => boolean;
  /** Cancels every active turn cleanly (used by `ForceInterruptAndDrain`); returns the count. */
  readonly interruptActiveTurns: (reason: string) => Promise<number>;
  /** Invoked (once) after `requestShutdown`; the server runs its graceful shutdown sequence. */
  readonly onDrainChange?: (
    status: DaemonStatusSnapshot,
    event: "daemon_drain_started" | "daemon_drain_cancelled",
    reason: string,
  ) => void;
  readonly onShutdownRequested: (force: boolean) => void;
  readonly pid?: number;
  readonly now?: () => number;
}

export type DaemonStatusListener = (
  status: DaemonStatusSnapshot,
  change: "phase" | "drain_ready",
) => void;

function truncate(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length > NOTIFICATION_BODY_MAX_CHARS
    ? `${collapsed.slice(0, NOTIFICATION_BODY_MAX_CHARS - 1)}…`
    : collapsed;
}

function workerNotificationTarget(
  state: OrchestratorState,
  threadId: string,
  commandQueue: CommandQueue,
) {
  const thread = state.threads[threadId];
  if (!thread) return threadId;
  if (thread.repoId === null) return `${thread.title} · Workspace`;
  const repo = thread.repoId ? state.repositories[thread.repoId] : undefined;
  if (!repo) return thread.title;
  const repoCount = commandQueue.getRepositoryCountForProject(thread.projectId);
  const hasOtherRepo = repo.projectId === thread.projectId ? repoCount > 1 : repoCount > 0;
  return hasOtherRepo ? `${thread.title} · ${basename(repo.rootPath)}` : thread.title;
}
/**
 * Daemon drain state machine (docs/02-backend-and-data-spec.md §1.4) and desktop notification
 * fan-out. `running -> draining -> shutting_down`; `draining -> running` via cancel.
 * While draining no new turns start; active turns finish naturally and `drain_ready` fires once
 * `activeTurnCount === 0`.
 */
export class DaemonLifecycle implements ControlSocketDaemonController {
  private readonly options: DaemonLifecycleOptions;
  private readonly now: () => number;
  private readonly listeners = new Set<DaemonStatusListener>();
  private readonly unsubscribePrivileged: (() => void) | undefined;
  private readonly unsubscribeGuides: (() => void) | undefined;
  private readonly unsubscribeQueue: () => void;
  private phase: DaemonPhase = "running";
  private drainReason: string | undefined;
  private drainStartedAt: number | undefined;
  private pendingUpdateVersion: string | undefined;
  private drainReadyNotified = false;
  private shutdownRequested = false;

  constructor(options: DaemonLifecycleOptions) {
    this.options = options;
    this.unsubscribePrivileged = options.privilegedCommands?.onSettled(() =>
      this.checkDrainReady(),
    );
    this.unsubscribeGuides = options.reviewGuides?.onSettled(() => this.checkDrainReady());
    this.now = options.now ?? (() => Date.now());
    this.unsubscribeQueue = options.commandQueue.onCommitted((result) => {
      this.handleCommitted(result);
    });
  }

  onStatusChanged(listener: DaemonStatusListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getPhase(): DaemonPhase {
    return this.phase;
  }

  canAcceptNewTurns(): boolean {
    return canDaemonAcceptNewTurns(this.phase);
  }

  getStatus(): DaemonStatusSnapshot {
    const queue = this.options.commandQueue;
    return {
      phase: this.phase,
      pid: this.options.pid ?? process.pid,
      version: this.options.version,
      ...(this.options.buildId ? { buildId: this.options.buildId } : {}),
      protocolVersion: CONTROL_SOCKET_PROTOCOL_VERSION,
      wsProtocolVersion: WS_PROTOCOL_VERSION,
      capabilities: this.options.privilegedCommands?.supported ? ["privileged_commands"] : [],
      startedAt: this.options.startedAt,
      wsPort: this.options.getWsPort(),
      safeMode: this.options.isSafeMode(),
      activeTurnCount:
        queue.getActiveTurnCount() +
        (this.options.privilegedCommands?.activeCount ?? 0) +
        (this.options.reviewGuides?.activeCount ?? 0),
      pendingPermissionCount: queue.getPendingPermissionCount(),
      pendingElicitationCount: queue.getPendingElicitationCount(),
      activeWorkerCount: queue.getActiveWorkerCount(),
      ...(this.drainReason !== undefined ? { drainReason: this.drainReason } : {}),
      ...(this.drainStartedAt !== undefined ? { drainStartedAt: this.drainStartedAt } : {}),
      ...(this.pendingUpdateVersion !== undefined
        ? { pendingUpdateVersion: this.pendingUpdateVersion }
        : {}),
    };
  }

  async beginDrain(params: DrainBeginParams): Promise<DaemonStatusSnapshot> {
    if (this.phase === "shutting_down") {
      throw new ControlSocketMethodError("INVALID_PHASE", "Daemon is already shutting down");
    }
    const wasRunning = this.phase === "running";
    this.phase = "draining";
    const cancelling = this.options.privilegedCommands?.beginDrain();
    this.drainReason = params.reason ?? this.drainReason ?? DEFAULT_DRAIN_REASON;
    if (params.pendingUpdateVersion !== undefined) {
      this.pendingUpdateVersion = params.pendingUpdateVersion;
    }
    if (wasRunning) {
      this.drainStartedAt = this.now();
      this.options.onDrainChange?.(this.getStatus(), "daemon_drain_started", this.drainReason);
      this.drainReadyNotified = false;
    }
    this.emit("phase");
    if (cancelling) await cancelling;
    this.checkDrainReady();
    return this.getStatus();
  }

  async cancelDrain(): Promise<DaemonStatusSnapshot> {
    if (this.phase === "shutting_down") {
      throw new ControlSocketMethodError("INVALID_PHASE", "Daemon is already shutting down");
    }
    if (this.phase === "running") {
      return this.getStatus();
    }
    this.phase = "running";
    this.options.privilegedCommands?.cancelDrain();
    this.options.onDrainChange?.(
      this.getStatus(),
      "daemon_drain_cancelled",
      this.drainReason ?? DEFAULT_DRAIN_REASON,
    );
    this.drainReason = undefined;
    this.drainStartedAt = undefined;
    this.pendingUpdateVersion = undefined;
    this.drainReadyNotified = false;
    this.emit("phase");
    return this.getStatus();
  }

  async forceInterruptAndDrain(params: ForceInterruptParams): Promise<DaemonStatusSnapshot> {
    const reason = params.reason ?? "Force interrupt for daemon drain";
    if (this.phase === "running") {
      await this.beginDrain({ reason });
    } else if (this.phase === "shutting_down") {
      throw new ControlSocketMethodError("INVALID_PHASE", "Daemon is already shutting down");
    }
    await Promise.all([
      this.options.interruptActiveTurns(reason),
      this.interruptReviewGuides(),
      this.options.privilegedCommands?.forceDrain(),
    ]);
    this.checkDrainReady();
    return this.getStatus();
  }

  requestShutdown(params: { readonly force: boolean }): void {
    if (this.shutdownRequested) {
      return;
    }
    this.shutdownRequested = true;
    this.markShuttingDown();
    this.options.onShutdownRequested(params.force);
  }

  /** Called by the server's own shutdown path (signals) so status reflects `shutting_down`. */
  markShuttingDown(): void {
    if (this.phase === "shutting_down") {
      return;
    }
    this.phase = "shutting_down";
    this.emit("phase");
  }

  async interruptReviewGuides() {
    await this.options.reviewGuides?.interrupt();
  }
  close(): void {
    this.unsubscribePrivileged?.();
    this.unsubscribeGuides?.();
    this.unsubscribeQueue();
    this.listeners.clear();
  }

  private emit(change: "phase" | "drain_ready"): void {
    const status = this.getStatus();
    for (const listener of [...this.listeners]) {
      try {
        listener(status, change);
      } catch {
        // listener failures must not break the lifecycle
      }
    }
  }

  private checkDrainReady(): void {
    if (this.drainReadyNotified) {
      return;
    }
    const status = this.getStatus();
    if (!isDaemonDrainReady(status)) {
      return;
    }
    this.drainReadyNotified = true;
    this.options.notifications.publish({
      kind: "drain_ready",
      projectId: null,
      title: "AnyProjects is ready to restart",
      body: status.pendingUpdateVersion
        ? `All turns finished. Update ${status.pendingUpdateVersion} can be applied.`
        : "All active turns finished; the daemon can be restarted safely.",
    });
    this.emit("drain_ready");
  }

  private handleCommitted(result: ExecutedCommandResult): void {
    for (const event of result.events) {
      if (!isSupersededNotification(event, result.events, result.state))
        this.publishNotificationForEvent(event, result.state);
    }
    if (this.phase === "draining") {
      this.checkDrainReady();
    }
  }

  private publishNotificationForEvent(event: DomainEvent, state: OrchestratorState): void {
    switch (event.eventType) {
      case "PrivilegedCommandRequested": {
        const { threadId } = event.payload.command;
        const thread = state.threads[threadId];
        this.options.notifications.publish({
          kind: "permission_requested",
          projectId: event.projectId,
          threadId,
          repoId: thread?.repoId ?? null,
          riskLevel: "high",
          requiresInteractiveReview: true,
          title: "Privileged command approval required",
          body: truncate(thread?.title ?? ""),
        });
        return;
      }
      case "PermissionRequested": {
        const { permission } = event.payload;
        const kind = resolvePermissionNotificationKind(permission);
        this.options.notifications.publish({
          kind,
          projectId: event.projectId,
          threadId: permission.threadId,
          permissionId: permission.id,
          ...(permission.privileged
            ? { riskLevel: "high" as const, requiresInteractiveReview: true }
            : {}),
          ...(permission.trustLevel !== undefined ? { trustLevel: permission.trustLevel } : {}),
          repoId: event.repoId ?? state.threads[permission.threadId]?.repoId ?? null,
          title:
            kind === "untrusted_approval"
              ? `Approval required (untrusted): ${permission.toolName}`
              : `Permission requested: ${permission.toolName}`,
          body: truncate(permission.inputSummary),
        });
        return;
      }
      case "WorkerFinished": {
        const thread = state.threads[event.payload.threadId];
        this.options.notifications.publish({
          kind: "worker_finished",
          projectId: event.projectId,
          threadId: event.payload.threadId,
          repoId: thread?.repoId ?? null,
          title: `Worker ${event.payload.status}: ${workerNotificationTarget(state, event.payload.threadId, this.options.commandQueue)}`,
          body: truncate(event.payload.summary),
        });
        return;
      }
      case "TurnFailed": {
        const thread = state.threads[event.payload.threadId];
        if (thread?.role !== "worker") {
          return;
        }
        this.options.notifications.publish({
          kind: "worker_failed",
          projectId: event.projectId,
          threadId: thread.id,
          repoId: thread.repoId ?? null,
          title: `Worker failed: ${workerNotificationTarget(state, thread.id, this.options.commandQueue)}`,
          body: truncate(`${event.payload.errorKind}: ${event.payload.errorDetail}`),
        });
        return;
      }
      case "ConflictsUpdated": {
        if (event.payload.conflicts.length === 0) {
          return;
        }
        const thread = state.threads[event.payload.threadId];
        this.options.notifications.publish({
          kind: "conflict_detected",
          projectId: event.projectId,
          threadId: event.payload.threadId,
          repoId: thread?.repoId ?? null,
          title: `Conflict detected: ${workerNotificationTarget(state, event.payload.threadId, this.options.commandQueue)}`,
          body: `${event.payload.conflicts.length} overlapping worker change(s) detected`,
        });
        return;
      }
      case "FailoverSuggested": {
        const { suggestion } = event.payload;
        const thread = state.threads[suggestion.threadId];
        this.options.notifications.publish({
          kind: "quota_failover",
          projectId: event.projectId,
          threadId: suggestion.threadId,
          suggestionId: suggestion.id,
          ...(suggestion.trustLevel !== undefined ? { trustLevel: suggestion.trustLevel } : {}),
          repoId: thread?.repoId ?? null,
          title: `Failover suggested (${suggestion.failedEngine} -> ${suggestion.suggestedEngine ?? "auto"})`,
          body: truncate(suggestion.reason),
        });
        return;
      }
      case "ReminderTriggered": {
        const thread = state.threads[event.payload.threadId];
        if (event.payload.scheduledBy === "coordinator") return;
        this.options.notifications.publish({
          kind: "reminder_triggered",
          projectId: event.projectId,
          threadId: event.payload.threadId,
          repoId: thread?.repoId ?? null,
          title: `Reminder: ${workerNotificationTarget(state, event.payload.threadId, this.options.commandQueue)}`,
          body: truncate(event.payload.note ?? "Scheduled reminder triggered"),
        });
        return;
      }
      case "DecisionUpserted": {
        const { decision } = event.payload;
        if (decision.status !== "pending") {
          return;
        }
        if (
          (decision.kind === "permission" && state.permissions[decision.sourceRefId]) ||
          (decision.kind === "failover" && state.failoverSuggestions[decision.sourceRefId])
        ) {
          return;
        }
        const thread = decision.threadId ? state.threads[decision.threadId] : undefined;
        const verificationRunId =
          decision.evidence?.verificationRunId ??
          (decision.kind === "permission" ||
          decision.kind === "adopt" ||
          decision.kind === "repair_exhausted"
            ? state.verificationRuns[decision.sourceRefId]?.id
            : undefined);
        const linkedRun = verificationRunId ? state.verificationRuns[verificationRunId] : undefined;
        const linkedElicitation =
          decision.kind === "question" && decision.reason === "elicitation"
            ? state.elicitations[decision.sourceRefId]
            : undefined;
        const requiresInteractiveReview =
          decision.trustLevel === "untrusted" ||
          decision.riskLevel === "high" ||
          decision.riskLevel === "critical" ||
          linkedRun?.sandboxMode === "human_approved_unsandboxed" ||
          (decision.kind === "question" &&
            decision.reason === "elicitation" &&
            elicitationRequiresInteractiveReview(linkedElicitation));
        this.options.notifications.publish({
          kind: "decision_requested",
          decisionKind: decision.kind,
          ...(decision.reason === "routing_recommendation" ||
          decision.reason === "untrusted_briefing"
            ? { decisionReason: decision.reason }
            : {}),
          projectId: decision.projectId,
          ...(decision.threadId ? { threadId: decision.threadId } : {}),
          decisionId: decision.id,
          ...(verificationRunId ? { verificationRunId } : {}),
          ...(decision.riskLevel !== undefined ? { riskLevel: decision.riskLevel } : {}),
          requiresInteractiveReview,
          trustLevel: decision.trustLevel,
          repoId: event.repoId ?? thread?.repoId ?? null,
          title: truncate(decision.question),
          body: truncate(
            decision.evidence?.summary ?? decision.reason ?? `Decision (${decision.kind})`,
          ),
        });
        return;
      }
      case "VerificationRecorded": {
        const { run } = event.payload;
        if (run.status === "rejected") {
          return;
        }
        const targetName = workerNotificationTarget(state, run.threadId, this.options.commandQueue);
        const title =
          run.status === "passed"
            ? run.adoptable
              ? `Verification passed (ready to adopt): ${targetName}`
              : `Verification passed (${run.requestedScope}): ${targetName}`
            : `Verification ${run.status}: ${targetName}`;
        const body =
          run.status === "passed"
            ? `Executed ${run.executedCommandIds.length} check(s) on ${run.mergedTreeHash?.slice(0, 8) ?? "tree"}`
            : run.conflictingFiles.length > 0
              ? `Merge conflict in ${run.conflictingFiles.join(", ")}`
              : `Command=${run.failedCommandId ?? "none"} exit=${run.exitCode ?? "n/a"}${run.errorKind ? ` (${run.errorKind})` : ""}`;
        this.options.notifications.publish({
          kind: "verification_ready",
          verifiedDeliverable: run.status === "passed" && run.adoptable,
          projectId: event.projectId,
          threadId: run.threadId,
          verificationRunId: run.id,
          repoId: run.repoId,
          title,
          body: truncate(body),
        });
        return;
      }
      default:
        return;
    }
  }
}

export function isSupersededNotification(
  event: DomainEvent,
  batch: readonly DomainEvent[],
  state: OrchestratorState,
): boolean {
  if (
    batch.some(
      (e) =>
        (e.eventType === "TurnCompleted" ||
          e.eventType === "TurnFailed" ||
          e.eventType === "TurnInterrupted") &&
        e.payload.disposition === "silent" &&
        "turnId" in event.payload &&
        event.payload.turnId === e.payload.turnId,
    )
  )
    return true;
  if (event.eventType === "VerificationRecorded") {
    const { run } = event.payload;
    const thread = state.threads[run.threadId];
    if (
      ((thread?.planId && isAutoIntegrationPlan(state.executionPlanNodes[thread.planId] ?? [])) ||
        generatedAudit(state, findPlanNode(state, thread?.planId, thread?.planNodeId)) != null) &&
      (run.status === "passed" ||
        batch.some(
          (other) =>
            (other.eventType === "RepairTurnScheduled" &&
              other.payload.verificationRunId === run.id) ||
            (other.eventType === "DecisionUpserted" &&
              other.payload.decision.kind === "repair_exhausted" &&
              other.payload.decision.evidence?.verificationRunId === run.id),
        ))
    )
      return true;
    return batch.some((other) => {
      if (other.eventType !== "DecisionUpserted") return false;
      const { decision } = other.payload;
      return (
        decision.status === "pending" &&
        decision.kind === "adopt" &&
        (decision.evidence?.verificationRunId === run.id ||
          decision.sourceRefId === run.id ||
          decision.threadId === run.threadId)
      );
    });
  }
  if (event.eventType !== "WorkerFinished" && event.eventType !== "TurnFailed") return false;
  const { threadId } = event.payload;
  const thread = state.threads[threadId];
  const node = findPlanNode(state, thread?.planId, thread?.planNodeId);
  if (
    node?.synthesizedForNodeId != null &&
    batch.some(
      (other) =>
        other.eventType === "DecisionUpserted" &&
        other.payload.decision.sourceRefId === `${node.planId}:${node.nodeId}` &&
        other.payload.decision.reason ===
          (event.eventType === "TurnFailed" ? "turn_failed" : "review_missing_verdict"),
    )
  )
    return true;
  if (event.eventType === "TurnFailed") return false;
  const { status } = event.payload;
  if (status === "blocked") return false;
  if (
    status === "done" &&
    ((thread?.planId && isAutoIntegrationPlan(state.executionPlanNodes[thread.planId] ?? [])) ||
      node?.synthesizedForNodeId != null ||
      generatedAudit(state, node) != null)
  )
    return true;
  const verifying =
    status === "done" &&
    ((!thread?.readOnly && !!thread?.pendingVerificationTurnId) ||
      hasInflightVerificationForThread(state, threadId));
  const superseded =
    verifying ||
    batch.some((other) => {
      if (other.eventType === "VerificationRecorded")
        return (
          status === "done" &&
          other.payload.run.threadId === threadId &&
          other.payload.run.status !== "rejected"
        );
      if (other.eventType !== "DecisionUpserted") return false;
      const { decision } = other.payload;
      return (
        decision.status === "pending" &&
        (decision.threadId === threadId ||
          decision.blockingScope.blockedThreadIds.includes(threadId))
      );
    });
  return classifyAttentionTier({ kind: "worker_finished", superseded }) === "silent";
}
