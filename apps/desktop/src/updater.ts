import { type DaemonStatusSnapshot, isDaemonDrainReady } from "@anyprojects/contracts";
import type { DaemonControl, NotificationSubscription } from "./control-client.js";
import type { LaunchAgentConfig, LaunchdAgentManager } from "./launchd.js";
import type { UpdateLogger } from "./update-logger.js";

/**
 * Drain-safe update coordinator (docs/02-backend-and-data-spec.md §1.2):
 * drain (stop accepting new turns) -> wait for in-flight turns to finish, or for an explicit user
 * cancel / force-interrupt -> graceful `shutdown` -> wait for exit -> binary swap -> restart via
 * `launchd` -> verify a healthy `status`. Active workers are never killed implicitly.
 */

export const DEFAULT_DRAIN_TIMEOUT_MS = 30 * 60 * 1000;
export const DEFAULT_DRAIN_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_DAEMON_EXIT_TIMEOUT_MS = 30_000;
export const DEFAULT_DAEMON_HEALTH_TIMEOUT_MS = 30_000;

export type DrainControl = Pick<
  DaemonControl,
  "getStatus" | "beginDrain" | "cancelDrain" | "forceInterruptAndDrain" | "shutdown"
> &
  Partial<Pick<DaemonControl, "subscribeNotifications">>;

/** Process-level control of the daemon service (`launchd` in production). */
export interface DaemonServiceController {
  /** Resolves `true` once the daemon process is gone, `false` when `timeoutMs` elapses first. */
  waitForExit(timeoutMs: number, pid?: number): Promise<boolean>;
  /** Rewrites the service definition and starts the daemon again. */
  restart(): Promise<void>;
}

export type UpdateStage =
  | "idle"
  | "validating"
  | "draining"
  | "shutting_down"
  | "applying"
  | "restarting"
  | "verifying"
  | "rolling_back"
  | "recovering";

export interface UpdateProgress {
  readonly stage: UpdateStage;
  readonly version: string | null;
  readonly status?: DaemonStatusSnapshot;
}

export type DrainCancelReason =
  | "no_longer_idle"
  | "user_cancelled"
  | "drain_timeout"
  | "drain_cancelled_externally";

export type UpdateResult =
  | {
      readonly outcome: "completed";
      readonly relaunchOnly?: true;
      readonly version: string;
      readonly status: DaemonStatusSnapshot;
    }
  | {
      readonly outcome: "cancelled";
      readonly reason: DrainCancelReason;
      readonly status: DaemonStatusSnapshot | null;
    }
  | {
      readonly outcome: "failed";
      readonly stage: UpdateStage;
      readonly message: string;
      readonly rolledBack: boolean;
      /** `true` when the daemon is confirmed healthy (or was never stopped) after the failure. */
      readonly daemonRecovered: boolean;
    };

export type StopResult =
  | { readonly outcome: "stopped" }
  | Extract<UpdateResult, { readonly outcome: "cancelled" | "failed" }>;

export interface DrainSafeUpdaterOptions {
  readonly updateLogger?: UpdateLogger;
  readonly control: DrainControl;
  readonly service: DaemonServiceController;
  /** Swaps the application binary. Called only after the daemon has exited. */
  readonly applyUpdate: (version: string) => Promise<void>;
  /** Restores the previous binary when the new one fails to apply or to boot. */
  readonly rollbackUpdate?: (version: string) => Promise<void>;
  /** `null` waits indefinitely for in-flight turns. */
  readonly drainTimeoutMs?: number | null;
  readonly pollIntervalMs?: number;
  readonly exitTimeoutMs?: number;
  readonly healthTimeoutMs?: number;
  /** Listen to `status` pushes on top of polling (default `true` when supported). */
  readonly useStatusSubscription?: boolean;
  readonly validateUpdate?: (version: string) => Promise<undefined | { relaunchBuildId: string }>;
  readonly canRollback?: () => boolean;
  readonly canRestartAfterFailure?: () => boolean;
  readonly matchesBuild?: (status: DaemonStatusSnapshot) => boolean;
  /** Require the restarted daemon to report the new version (default `false`). */
  readonly requireVersionMatch?: boolean;
  readonly onProgress?: (progress: UpdateProgress) => void;
  readonly now?: () => number;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Interruptible sleep: resolves on timeout or on `wake()`. */
class Waker {
  private wakeCurrent: (() => void) | null = null;

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        if (this.wakeCurrent === done) {
          this.wakeCurrent = null;
        }
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeCurrent = done;
    });
  }

  wake(): void {
    this.wakeCurrent?.();
  }
}

type DrainWaitOutcome =
  | { readonly kind: "ready"; readonly status: DaemonStatusSnapshot }
  | {
      readonly kind: "cancelled";
      readonly reason: DrainCancelReason;
      readonly status: DaemonStatusSnapshot | null;
    }
  | { readonly kind: "failed"; readonly message: string };

export class DrainSafeUpdateCoordinator {
  private stageValue: UpdateStage = "idle";
  private version: string | null = null;
  private cancelRequested = false;
  private forceRequest: { readonly reason: string } | null = null;
  private readonly waker = new Waker();
  private readonly daemonStarts = new Set<Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly options: DrainSafeUpdaterOptions) {
    this.now = options.now ?? Date.now;
  }

  get stage(): UpdateStage {
    return this.stageValue;
  }

  get busy(): boolean {
    return this.stageValue !== "idle";
  }

  /** 起動を予約してから実行し、更新・停止が始まった後の新しい起動は拒否する。 */
  async tryStartDaemon(start: () => Promise<unknown>): Promise<boolean> {
    if (this.busy) return false;
    const pending = Promise.resolve().then(start);
    this.daemonStarts.add(pending);
    try {
      await pending;
      return true;
    } finally {
      this.daemonStarts.delete(pending);
    }
  }

  /** Explicit user cancel; only honoured while waiting for the drain. */
  cancel(): boolean {
    if (this.stageValue !== "draining") {
      return false;
    }
    this.cancelRequested = true;
    this.waker.wake();
    return true;
  }

  /** Explicit user decision to interrupt in-flight turns so the drain can finish. */
  forceInterrupt(reason = "user_force_interrupt"): boolean {
    if (this.stageValue !== "draining") {
      return false;
    }
    this.forceRequest = { reason };
    this.waker.wake();
    return true;
  }

  async runUpdate(version: string, idleOnly = false): Promise<UpdateResult> {
    this.begin(version);
    try {
      const starts = this.prepareDrain();
      if (starts) await starts;
      if (this.options.validateUpdate) {
        try {
          const validated = await this.options.validateUpdate(version);
          if (validated) {
            const status = await this.options.control.getStatus();
            if (status.buildId === validated.relaunchBuildId) {
              if (
                status.phase !== "running" ||
                status.activeTurnCount !== 0 ||
                status.pendingPermissionCount !== 0
              )
                return { outcome: "cancelled", reason: "no_longer_idle", status };
              return { outcome: "completed", version, status, relaunchOnly: true };
            }
          }
        } catch (error) {
          this.options.updateLogger?.("validation-failed", { error });
          return this.failed("validating", describeError(error), false, true);
        }
      }
      const stopped = await this.drainAndShutdown(
        {
          reason: "update",
          pendingUpdateVersion: version,
        },
        idleOnly,
      );
      if (stopped.outcome !== "stopped") {
        return stopped;
      }
      return await this.applyAndRestart(version);
    } finally {
      this.finish();
    }
  }

  /** Graceful drain + shutdown without restart ("Stop Daemon & Quit"). */
  async drainAndStop(reason = "quit"): Promise<StopResult> {
    this.begin(null);
    try {
      const starts = this.prepareDrain();
      if (starts) await starts;
      return await this.drainAndShutdown({ reason });
    } finally {
      this.finish();
    }
  }

  private begin(version: string | null): void {
    if (this.busy) {
      throw new Error(`drain already in progress (stage: ${this.stageValue})`);
    }
    this.version = version;
    this.cancelRequested = false;
    this.forceRequest = null;
  }

  private prepareDrain() {
    // 最初の await より前に busy にする。先行起動の失敗は起動元が処理する。
    if (this.daemonStarts.size || (this.version !== null && this.options.validateUpdate)) {
      this.setStage("validating");
    }
    return this.daemonStarts.size ? Promise.allSettled(this.daemonStarts) : null;
  }

  private finish(): void {
    this.setStage("idle");
    this.version = null;
    this.cancelRequested = false;
    this.forceRequest = null;
  }

  private setStage(stage: UpdateStage, status?: DaemonStatusSnapshot): void {
    if (stage !== this.stageValue && this.version !== null) {
      this.options.updateLogger?.("progress", { stage, version: this.version });
    }
    this.stageValue = stage;
    this.options.onProgress?.({
      stage,
      version: this.version,
      ...(status ? { status } : {}),
    });
  }

  private async drainAndShutdown(
    params: {
      readonly reason: string;
      readonly pendingUpdateVersion?: string;
    },
    idleOnly = false,
  ): Promise<StopResult> {
    const { control } = this.options;
    this.setStage("draining");
    let initial: DaemonStatusSnapshot;
    try {
      initial = await control.beginDrain(params);
    } catch (error) {
      return this.failed("draining", `drain.begin failed: ${describeError(error)}`, false, true);
    }
    if (idleOnly && (initial.activeTurnCount !== 0 || initial.pendingPermissionCount !== 0)) {
      const status = await this.tryCancelDrainStatus();
      return { outcome: "cancelled", reason: "no_longer_idle", status };
    }
    this.setStage("draining", initial);
    const waited = await this.waitForDrainReady(initial);
    if (waited.kind === "cancelled") {
      return { outcome: "cancelled", reason: waited.reason, status: waited.status };
    }
    if (waited.kind === "failed") {
      const recovered = await this.tryCancelDrain();
      return this.failed("draining", waited.message, false, recovered);
    }
    if (this.version !== null)
      this.options.updateLogger?.("shutdown", {
        oldPid: waited.status.pid,
        fromVersion: waited.status.version,
        fromBuildId: waited.status.buildId,
      });
    this.setStage("shutting_down", waited.status);
    try {
      await control.shutdown({ force: false });
    } catch (error) {
      const recovered = await this.tryCancelDrain();
      return this.failed(
        "shutting_down",
        `shutdown failed: ${describeError(error)}`,
        false,
        recovered,
      );
    }
    const exitTimeoutMs = this.options.exitTimeoutMs ?? DEFAULT_DAEMON_EXIT_TIMEOUT_MS;
    let exited: boolean;
    try {
      exited = await this.options.service.waitForExit(exitTimeoutMs, waited.status.pid);
    } catch (error) {
      return this.failed(
        "shutting_down",
        `waiting for exit failed: ${describeError(error)}`,
        false,
        false,
      );
    }
    if (!exited) {
      return this.failed(
        "shutting_down",
        `daemon did not exit within ${exitTimeoutMs}ms after shutdown`,
        false,
        false,
      );
    }
    return { outcome: "stopped" };
  }

  private async waitForDrainReady(initial: DaemonStatusSnapshot): Promise<DrainWaitOutcome> {
    const { control } = this.options;
    const timeoutMs =
      this.options.drainTimeoutMs === undefined
        ? DEFAULT_DRAIN_TIMEOUT_MS
        : this.options.drainTimeoutMs;
    const deadline = timeoutMs === null ? null : this.now() + timeoutMs;
    const pollIntervalMs = this.options.pollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS;
    let latest = initial;
    let latestAuthoritative = false;
    let pushedStatus: DaemonStatusSnapshot | null = null;
    const subscription = await this.subscribeStatus((status) => {
      pushedStatus = status;
      this.waker.wake();
    });
    try {
      for (;;) {
        if (pushedStatus !== null) {
          latest = pushedStatus;
          pushedStatus = null;
          latestAuthoritative = false;
          this.setStage("draining", latest);
        }
        if (this.cancelRequested) {
          const status = await this.tryCancelDrainStatus();
          return { kind: "cancelled", reason: "user_cancelled", status };
        }
        if (this.forceRequest) {
          const { reason } = this.forceRequest;
          this.forceRequest = null;
          try {
            latest = await control.forceInterruptAndDrain({ reason });
            latestAuthoritative = true;
          } catch (error) {
            return {
              kind: "failed",
              message: `drain.force_interrupt failed: ${describeError(error)}`,
            };
          }
        }
        if (isDaemonDrainReady(latest)) {
          return { kind: "ready", status: latest };
        }
        if (latest.phase === "running") {
          return { kind: "cancelled", reason: "drain_cancelled_externally", status: latest };
        }
        if (deadline !== null && this.now() >= deadline) {
          while (!latestAuthoritative || pushedStatus !== null) {
            // Status pushes and getStatus() polls arrive on independent connections without
            // sequence metadata. Keep re-fetching an authoritative snapshot strictly after any
            // observed push until no concurrent push remains unobserved before cancelling.
            pushedStatus = null;
            try {
              latest = await control.getStatus();
            } catch (error) {
              return {
                kind: "failed",
                message: `status poll failed while draining: ${describeError(error)}`,
              };
            }
            latestAuthoritative = pushedStatus === null;
            this.setStage("draining", latest);
            if (this.cancelRequested) {
              const status = await this.tryCancelDrainStatus();
              return { kind: "cancelled", reason: "user_cancelled", status };
            }
            if (this.forceRequest) {
              break;
            }
            if (latestAuthoritative) {
              if (isDaemonDrainReady(latest)) {
                return { kind: "ready", status: latest };
              }
              if (latest.phase === "running") {
                return { kind: "cancelled", reason: "drain_cancelled_externally", status: latest };
              }
            }
          }
          if (this.forceRequest) {
            continue;
          }
          const status = await this.tryCancelDrainStatus();
          return { kind: "cancelled", reason: "drain_timeout", status };
        }
        if (pushedStatus !== null) {
          continue;
        }
        const remaining = deadline === null ? pollIntervalMs : Math.max(0, deadline - this.now());
        await this.waker.sleep(Math.min(pollIntervalMs, remaining));
        if (this.cancelRequested || this.forceRequest || pushedStatus !== null) {
          continue;
        }
        try {
          latest = await control.getStatus();
        } catch (error) {
          return {
            kind: "failed",
            message: `status poll failed while draining: ${describeError(error)}`,
          };
        }
        if (pushedStatus !== null) {
          if (this.cancelRequested || this.forceRequest) {
            continue;
          }
          // A push arrived on the subscription socket while getStatus() was in flight, so their
          // relative server order is unknown. Consume the push and issue a follow-up getStatus()
          // strictly after receiving it so the resulting snapshot is causally newer than both.
          pushedStatus = null;
          try {
            latest = await control.getStatus();
          } catch (error) {
            return {
              kind: "failed",
              message: `status poll failed while draining: ${describeError(error)}`,
            };
          }
        }
        latestAuthoritative = pushedStatus === null;
        this.setStage("draining", latest);
      }
    } finally {
      await subscription?.close().catch(() => undefined);
    }
  }

  private async subscribeStatus(
    onStatus: (status: DaemonStatusSnapshot) => void,
  ): Promise<NotificationSubscription | null> {
    const { control } = this.options;
    if (this.options.useStatusSubscription === false || !control.subscribeNotifications) {
      return null;
    }
    try {
      return await control.subscribeNotifications(() => undefined, onStatus);
    } catch {
      return null;
    }
  }

  private async tryCancelDrainStatus(): Promise<DaemonStatusSnapshot | null> {
    try {
      return await this.options.control.cancelDrain();
    } catch {
      return null;
    }
  }

  private async tryCancelDrain(): Promise<boolean> {
    return (await this.tryCancelDrainStatus()) !== null;
  }

  private failed(
    stage: UpdateStage,
    message: string,
    rolledBack: boolean,
    daemonRecovered: boolean,
  ): Extract<UpdateResult, { readonly outcome: "failed" }> {
    return { outcome: "failed", stage, message, rolledBack, daemonRecovered };
  }

  private async applyAndRestart(version: string): Promise<UpdateResult> {
    this.setStage("applying");
    try {
      await this.options.applyUpdate(version);
    } catch (error) {
      this.options.updateLogger?.("apply-failed", { error });
      const { rolledBack, message } = await this.tryRollback(
        version,
        `applyUpdate failed: ${describeError(error)}`,
      );
      this.setStage("recovering");
      if (this.options.canRestartAfterFailure?.() === false) {
        return this.failed("applying", message, rolledBack, false);
      }
      const recovered = await this.restartAndVerify(null);
      return this.failed("applying", message, rolledBack, recovered.kind === "healthy");
    }
    const restarted = await this.restartAndVerify(version);
    if (restarted.kind === "healthy") {
      return { outcome: "completed", version, status: restarted.status };
    }
    const { rolledBack, message } = await this.tryRollback(version, restarted.message);
    this.setStage("recovering");
    const recovered = rolledBack ? await this.restartAndVerify(null) : restarted;
    return this.failed(restarted.stage, message, rolledBack, recovered.kind === "healthy");
  }

  private async tryRollback(version: string, message: string) {
    if (!this.options.rollbackUpdate || this.options.canRollback?.() === false)
      return { rolledBack: false, message };
    this.setStage("rolling_back");
    try {
      await this.options.rollbackUpdate(version);
      this.options.updateLogger?.("rollback", { rollback: true });
      return { rolledBack: true, message };
    } catch (error) {
      this.options.updateLogger?.("rollback", { rollback: false, error });
      return { rolledBack: false, message: `${message}. Rollback failed: ${describeError(error)}` };
    }
  }

  /** Restarts via the service controller and waits for a `running` status. */
  private async restartAndVerify(
    expectedVersion: string | null,
  ): Promise<
    | { readonly kind: "healthy"; readonly status: DaemonStatusSnapshot }
    | { readonly kind: "unhealthy"; readonly stage: UpdateStage; readonly message: string }
  > {
    if (this.stageValue !== "recovering") {
      this.setStage("restarting");
    }
    try {
      await this.options.service.restart();
    } catch (error) {
      this.options.updateLogger?.("restart-failed", { error });
      return {
        kind: "unhealthy",
        stage: "restarting",
        message: `restart failed: ${describeError(error)}`,
      };
    }
    if (this.stageValue !== "recovering") {
      this.setStage("verifying");
    }
    const healthTimeoutMs = this.options.healthTimeoutMs ?? DEFAULT_DAEMON_HEALTH_TIMEOUT_MS;
    const pollIntervalMs = this.options.pollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS;
    const deadline = this.now() + healthTimeoutMs;
    let lastProblem = "no status received";
    for (;;) {
      try {
        const status = await this.options.control.getStatus();
        const versionOk =
          !this.options.requireVersionMatch ||
          expectedVersion === null ||
          (status.version === expectedVersion && (this.options.matchesBuild?.(status) ?? true));
        if (status.phase === "running" && versionOk) {
          this.options.updateLogger?.("healthy", {
            newPid: status.pid,
            version: status.version,
            buildId: status.buildId,
          });
          return { kind: "healthy", status };
        }
        lastProblem = versionOk
          ? `daemon phase is ${status.phase}`
          : `daemon reports v${status.version}, expected v${expectedVersion}`;
      } catch (error) {
        lastProblem = describeError(error);
      }
      if (this.now() >= deadline) {
        return {
          kind: "unhealthy",
          stage: "verifying",
          message: `daemon not healthy within ${healthTimeoutMs}ms: ${lastProblem}`,
        };
      }
      await this.waker.sleep(Math.min(pollIntervalMs, Math.max(0, deadline - this.now())));
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

export interface LaunchdServiceControllerOptions {
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly manager: Pick<LaunchdAgentManager, "print" | "reinstall">;
  /** Re-resolved on every restart so a swapped binary path / fresh login PATH is picked up. */
  readonly buildConfig: () => Promise<LaunchAgentConfig>;
  readonly pollIntervalMs?: number;
  readonly now?: () => number;
}

/** `DaemonServiceController` backed by `launchctl print` / `bootout` + `bootstrap`. */
export function createLaunchdServiceController(
  options: LaunchdServiceControllerOptions,
): DaemonServiceController {
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? 250;
  const waker = new Waker();
  return {
    async waitForExit(timeoutMs, pid) {
      const deadline = now() + timeoutMs;
      for (;;) {
        const info = await options.manager.print();
        if (
          !info.running &&
          (pid === undefined || !(options.isProcessAlive ?? isProcessAlive)(pid))
        ) {
          return true;
        }
        if (now() >= deadline) {
          return false;
        }
        await waker.sleep(Math.min(pollIntervalMs, Math.max(0, deadline - now())));
      }
    },
    async restart() {
      await options.manager.reinstall(await options.buildConfig());
    },
  };
}
