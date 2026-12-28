import type {
  DaemonPhase,
  DaemonStatusSnapshot,
  DrainBeginParams,
  ForceInterruptParams,
  ShutdownParams,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import { ControlClientError, type NotificationSubscription } from "./control-client.js";
import type { LaunchdServiceInfo } from "./launchd.js";
import { makeStatus } from "./test-fixtures.js";
import type { UpdateLogger } from "./update-logger.js";
import {
  createLaunchdServiceController,
  type DaemonServiceController,
  type DrainControl,
  DrainSafeUpdateCoordinator,
  type DrainSafeUpdaterOptions,
  type UpdateProgress,
} from "./updater.js";

/** In-memory daemon honouring the drain/shutdown phase rules of the control protocol. */
class FakeDaemon implements DrainControl {
  phase: DaemonPhase = "running";
  activeTurnCount = 1;
  alive = true;
  version = "1.0.0";
  failBeginDrain = false;
  failShutdown = false;
  readonly calls: string[] = [];
  readonly drainParams: (DrainBeginParams | undefined)[] = [];
  readonly shutdownParams: (ShutdownParams | undefined)[] = [];
  readonly forceParams: (ForceInterruptParams | undefined)[] = [];
  onStatusPoll: (() => void) | null = null;
  pushStatus: ((status: DaemonStatusSnapshot) => void) | null = null;

  snapshot(): DaemonStatusSnapshot {
    return makeStatus({
      phase: this.phase,
      activeTurnCount: this.activeTurnCount,
      version: this.version,
    });
  }

  private ensureAlive(): void {
    if (!this.alive) {
      throw new ControlClientError("CONNECT_FAILED", "connect ENOENT control.sock");
    }
  }

  async getStatus(): Promise<DaemonStatusSnapshot> {
    this.ensureAlive();
    this.calls.push("status");
    this.onStatusPoll?.();
    return this.snapshot();
  }

  async beginDrain(params?: DrainBeginParams): Promise<DaemonStatusSnapshot> {
    this.ensureAlive();
    this.calls.push("drain.begin");
    this.drainParams.push(params);
    if (this.failBeginDrain) {
      throw new ControlClientError("INTERNAL", "boom", "drain.begin");
    }
    this.phase = "draining";
    return this.snapshot();
  }

  async cancelDrain(): Promise<DaemonStatusSnapshot> {
    this.ensureAlive();
    this.calls.push("drain.cancel");
    this.phase = "running";
    return this.snapshot();
  }

  async forceInterruptAndDrain(params?: ForceInterruptParams): Promise<DaemonStatusSnapshot> {
    this.ensureAlive();
    this.calls.push("drain.force_interrupt");
    this.forceParams.push(params);
    this.phase = "draining";
    this.activeTurnCount = 0;
    return this.snapshot();
  }

  async shutdown(params?: ShutdownParams): Promise<{ readonly accepted: true }> {
    this.ensureAlive();
    this.calls.push("shutdown");
    this.shutdownParams.push(params);
    if (this.failShutdown || this.phase !== "draining" || this.activeTurnCount !== 0) {
      throw new ControlClientError("INVALID_PHASE", "drain not ready", "shutdown");
    }
    this.phase = "shutting_down";
    this.alive = false;
    return { accepted: true };
  }
}

interface Scenario {
  readonly daemon: FakeDaemon;
  readonly service: DaemonServiceController & { restarts: number };
  readonly progress: UpdateProgress[];
  readonly applied: string[];
  readonly rolledBack: string[];
  readonly coordinator: DrainSafeUpdateCoordinator;
}

function createScenario(
  overrides: Partial<DrainSafeUpdaterOptions> & { readonly installedVersion?: string } = {},
): Scenario {
  const daemon = new FakeDaemon();
  const applied: string[] = [];
  const rolledBack: string[] = [];
  const progress: UpdateProgress[] = [];
  let installed = daemon.version;
  const service = {
    restarts: 0,
    async waitForExit() {
      return !daemon.alive;
    },
    async restart() {
      service.restarts += 1;
      daemon.calls.push("restart");
      daemon.alive = true;
      daemon.phase = "running";
      daemon.activeTurnCount = 0;
      daemon.version = installed;
    },
  };
  const coordinator = new DrainSafeUpdateCoordinator({
    control: daemon,
    service,
    applyUpdate: async (version) => {
      daemon.calls.push("apply");
      applied.push(version);
      installed = overrides.installedVersion ?? version;
    },
    rollbackUpdate: async (version) => {
      daemon.calls.push("rollback");
      rolledBack.push(version);
      installed = "1.0.0";
    },
    pollIntervalMs: 5,
    healthTimeoutMs: 200,
    onProgress: (entry) => progress.push(entry),
    ...overrides,
  });
  return { daemon, service, progress, applied, rolledBack, coordinator };
}

describe("DrainSafeUpdateCoordinator", () => {
  it("waits for in-flight turns to finish, then shuts down, swaps and restarts", async () => {
    const updateLogger = vi.fn<UpdateLogger>();
    const { daemon, coordinator, applied, progress } = createScenario({ updateLogger });
    let polls = 0;
    daemon.onStatusPoll = () => {
      polls += 1;
      if (polls === 3) {
        daemon.activeTurnCount = 0;
      }
    };
    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "completed", version: "2.0.0" });
    expect(daemon.drainParams).toEqual([{ reason: "update", pendingUpdateVersion: "2.0.0" }]);
    expect(daemon.shutdownParams).toEqual([{ force: false }]);
    expect(daemon.calls).not.toContain("drain.force_interrupt");
    const order = daemon.calls.filter((call) => call !== "status");
    expect(order).toEqual(["drain.begin", "shutdown", "apply", "restart"]);
    expect(applied).toEqual(["2.0.0"]);
    expect(progress.map((entry) => entry.stage)).toEqual(
      expect.arrayContaining(["draining", "shutting_down", "applying", "restarting", "verifying"]),
    );
    expect(progress.at(-1)?.stage).toBe("idle");
    const logged = updateLogger.mock.calls.map(([, fields]) => fields);
    expect(logged.flatMap((fields) => (fields?.stage ? [fields.stage] : []))).toEqual([
      "draining",
      "shutting_down",
      "applying",
      "restarting",
      "verifying",
      "idle",
    ]);
    expect(logged).toContainEqual(expect.objectContaining({ oldPid: 4242 }));
    expect(logged).toContainEqual(expect.objectContaining({ newPid: 4242 }));
    expect(logged.some((fields) => fields && "status" in fields)).toBe(false);
    expect(coordinator.busy).toBe(false);
  });

  it("wakes on status pushes from the subscription instead of waiting for the poll", async () => {
    const scenario = createScenario({ pollIntervalMs: 60_000 });
    const { daemon, coordinator } = scenario;
    let closed = false;
    const control: DrainControl = {
      getStatus: () => daemon.getStatus(),
      beginDrain: (params) => daemon.beginDrain(params),
      cancelDrain: () => daemon.cancelDrain(),
      forceInterruptAndDrain: (params) => daemon.forceInterruptAndDrain(params),
      shutdown: (params) => daemon.shutdown(params),
      subscribeNotifications: async (_onEvent, onStatus) => {
        setTimeout(() => {
          daemon.activeTurnCount = 0;
          onStatus?.(daemon.snapshot());
        }, 10);
        const subscription: NotificationSubscription = {
          closed: new Promise(() => undefined),
          close: async () => {
            closed = true;
          },
        };
        return subscription;
      },
    };
    const pushed = new DrainSafeUpdateCoordinator({
      control,
      service: scenario.service,
      applyUpdate: async () => undefined,
      pollIntervalMs: 60_000,
      healthTimeoutMs: 200,
    });
    const started = Date.now();
    const result = await pushed.runUpdate("2.0.0");
    expect(result.outcome).toBe("completed");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(closed).toBe(true);
    // Only the post-restart health verification should poll getStatus; the push wake avoids an extra poll.
    expect(daemon.calls.filter((call) => call === "status")).toHaveLength(1);
    expect(coordinator.busy).toBe(false);
  });

  it("cancels mid-drain on explicit user request without shutting down", async () => {
    const { daemon, coordinator, applied } = createScenario();
    daemon.onStatusPoll = () => {
      if (daemon.calls.filter((call) => call === "status").length === 2) {
        expect(coordinator.cancel()).toBe(true);
      }
    };
    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "cancelled", reason: "user_cancelled" });
    expect(daemon.calls).toContain("drain.cancel");
    expect(daemon.calls).not.toContain("shutdown");
    expect(daemon.phase).toBe("running");
    expect(daemon.activeTurnCount).toBe(1);
    expect(applied).toEqual([]);
  });

  it("force-interrupts only on explicit user request and then completes", async () => {
    const { daemon, coordinator } = createScenario();
    daemon.onStatusPoll = () => {
      if (daemon.calls.filter((call) => call === "status").length === 2) {
        expect(coordinator.forceInterrupt("user clicked interrupt")).toBe(true);
      }
    };
    const result = await coordinator.runUpdate("2.0.0");
    expect(result.outcome).toBe("completed");
    expect(daemon.forceParams).toEqual([{ reason: "user clicked interrupt" }]);
    expect(daemon.calls.indexOf("drain.force_interrupt")).toBeLessThan(
      daemon.calls.indexOf("shutdown"),
    );
  });

  it("gives up after the drain timeout by resuming the daemon, never killing turns", async () => {
    const { daemon, coordinator, applied } = createScenario({ drainTimeoutMs: 30 });
    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "cancelled", reason: "drain_timeout" });
    expect(daemon.calls).not.toContain("drain.force_interrupt");
    expect(daemon.calls).not.toContain("shutdown");
    expect(daemon.calls).toContain("drain.cancel");
    expect(daemon.phase).toBe("running");
    expect(applied).toEqual([]);
  });

  it("treats a drain cancelled elsewhere (web UI) as cancelled", async () => {
    const { daemon, coordinator } = createScenario();
    daemon.onStatusPoll = () => {
      daemon.phase = "running";
    };
    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "cancelled", reason: "drain_cancelled_externally" });
    expect(daemon.calls).not.toContain("shutdown");
  });

  it.each(["apply", "restart"])("復元例外と %s の原因を両方残す", async (stage) => {
    const { daemon, coordinator } = createScenario({
      ...(stage === "apply"
        ? {
            applyUpdate: async () => {
              throw new Error("rename refused");
            },
          }
        : { requireVersionMatch: true, installedVersion: "1.0.0", healthTimeoutMs: 0 }),
      rollbackUpdate: async () => {
        throw new Error("restore refused");
      },
      canRestartAfterFailure: () => false,
    });
    daemon.activeTurnCount = 0;
    expect(await coordinator.runUpdate("2.0.0")).toMatchObject({
      outcome: "failed",
      rolledBack: false,
      daemonRecovered: false,
      message: expect.stringMatching(/(rename refused|expected v2.0.0).*restore refused/),
    });
  });

  it("rolls back and recovers the old daemon when applyUpdate fails", async () => {
    const scenario = createScenario({
      applyUpdate: async () => {
        throw new Error("disk full");
      },
    });
    scenario.daemon.activeTurnCount = 0;
    const result = await scenario.coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({
      outcome: "failed",
      stage: "applying",
      rolledBack: true,
      daemonRecovered: true,
    });
    expect(result.outcome === "failed" && result.message).toContain("disk full");
    expect(scenario.rolledBack).toEqual(["2.0.0"]);
    expect(scenario.service.restarts).toBe(1);
    expect(scenario.daemon.alive).toBe(true);
    expect(scenario.daemon.version).toBe("1.0.0");
  });

  it("rolls back when the new daemon does not come back healthy", async () => {
    const scenario = createScenario({ requireVersionMatch: true, installedVersion: "1.9.9" });
    scenario.daemon.activeTurnCount = 0;
    const result = await scenario.coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({
      outcome: "failed",
      stage: "verifying",
      rolledBack: true,
      daemonRecovered: true,
    });
    expect(result.outcome === "failed" && result.message).toContain("expected v2.0.0");
    expect(scenario.service.restarts).toBe(2);
  });

  it("reports drain.begin failures without touching the daemon", async () => {
    const scenario = createScenario();
    scenario.daemon.failBeginDrain = true;
    const result = await scenario.coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "failed", stage: "draining", daemonRecovered: true });
    expect(scenario.daemon.calls).not.toContain("shutdown");
  });

  it("resumes the daemon when shutdown is rejected", async () => {
    const scenario = createScenario();
    scenario.daemon.activeTurnCount = 0;
    scenario.daemon.failShutdown = true;
    const result = await scenario.coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({
      outcome: "failed",
      stage: "shutting_down",
      daemonRecovered: true,
    });
    expect(scenario.daemon.phase).toBe("running");
    expect(scenario.applied).toEqual([]);
  });

  it("fails without swapping when the daemon never exits", async () => {
    const scenario = createScenario({
      service: { waitForExit: async () => false, restart: async () => undefined },
    });
    scenario.daemon.activeTurnCount = 0;
    const result = await scenario.coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "failed", stage: "shutting_down" });
    expect(scenario.applied).toEqual([]);
  });

  it("drainAndStop drains and shuts down without applying or restarting", async () => {
    const scenario = createScenario();
    scenario.daemon.onStatusPoll = () => {
      scenario.daemon.activeTurnCount = 0;
    };
    await expect(scenario.coordinator.drainAndStop()).resolves.toEqual({ outcome: "stopped" });
    expect(scenario.daemon.drainParams).toEqual([{ reason: "quit" }]);
    expect(scenario.service.restarts).toBe(0);
    expect(scenario.applied).toEqual([]);
  });

  it.each(["update", "quit"])(
    "先行起動が複数あれば全件の終了を待ってから %s に進む",
    async (mode) => {
      const validateUpdate = vi.fn(async () => undefined);
      const { coordinator, daemon } = createScenario({ validateUpdate });
      daemon.activeTurnCount = 0;
      let release!: () => void;
      const pending = coordinator.tryStartDaemon(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const failure = coordinator.tryStartDaemon(async () => {
        throw new Error("startup failed");
      });
      const result =
        mode === "update" ? coordinator.runUpdate("2.0.0") : coordinator.drainAndStop();
      await expect(failure).rejects.toThrow("startup failed");
      expect(coordinator.busy).toBe(true);
      expect(validateUpdate).not.toHaveBeenCalled();
      expect(daemon.drainParams).toHaveLength(0);
      expect(await coordinator.tryStartDaemon(async () => {})).toBe(false);
      release();
      await expect(pending).resolves.toBe(true);
      expect((await result).outcome).toBe(mode === "update" ? "completed" : "stopped");
      expect(validateUpdate).toHaveBeenCalledTimes(mode === "update" ? 1 : 0);
      expect(daemon.drainParams).toHaveLength(1);
      expect(coordinator.busy).toBe(false);
    },
  );

  it("rejects concurrent runs and ignores cancel/force outside the drain wait", async () => {
    const scenario = createScenario({ drainTimeoutMs: 50 });
    expect(scenario.coordinator.cancel()).toBe(false);
    expect(scenario.coordinator.forceInterrupt()).toBe(false);
    const first = scenario.coordinator.runUpdate("2.0.0");
    await expect(scenario.coordinator.runUpdate("2.0.0")).rejects.toThrow(/already in progress/);
    await first;
  });

  it("does not falsely drain_timeout when a stale status push arrives during a ready getStatus poll past deadline", async () => {
    let clock = 1_000;
    const scenario = createScenario();
    const { daemon } = scenario;
    let pushStatus: ((status: DaemonStatusSnapshot) => void) | null = null;
    let statusPollCount = 0;

    const control: DrainControl = {
      async getStatus() {
        statusPollCount += 1;
        if (statusPollCount === 1) {
          // Simulate a stale push arriving on the subscription socket while getStatus() is in flight
          // and the clock advancing past the drain deadline before getStatus() resolves as ready.
          const stalePush = makeStatus({
            phase: "draining",
            activeTurnCount: 1,
            version: daemon.version,
          });
          daemon.activeTurnCount = 0;
          const freshPoll = daemon.snapshot();
          pushStatus?.(stalePush);
          clock += 100;
          return freshPoll;
        }
        return daemon.getStatus();
      },
      beginDrain: (params) => daemon.beginDrain(params),
      cancelDrain: () => daemon.cancelDrain(),
      forceInterruptAndDrain: (params) => daemon.forceInterruptAndDrain(params),
      shutdown: (params) => daemon.shutdown(params),
      subscribeNotifications: async (_onEvent, onStatus) => {
        pushStatus = onStatus ?? null;
        return {
          closed: new Promise(() => undefined),
          close: async () => undefined,
        };
      },
    };

    const coordinator = new DrainSafeUpdateCoordinator({
      control,
      service: scenario.service,
      applyUpdate: async (version) => {
        daemon.calls.push("apply");
        scenario.applied.push(version);
      },
      drainTimeoutMs: 50,
      pollIntervalMs: 5,
      healthTimeoutMs: 200,
      now: () => clock,
    });

    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "completed", version: "2.0.0" });
    expect(daemon.calls).not.toContain("drain.cancel");
    expect(daemon.calls).toContain("shutdown");
  });

  it("re-fetches authoritative status before cancelling on drain_timeout when a stale push wakes sleep at deadline", async () => {
    let clock = 1_000;
    const scenario = createScenario();
    const { daemon } = scenario;

    const control: DrainControl = {
      getStatus: () => daemon.getStatus(),
      beginDrain: (params) => daemon.beginDrain(params),
      cancelDrain: () => daemon.cancelDrain(),
      forceInterruptAndDrain: (params) => daemon.forceInterruptAndDrain(params),
      shutdown: (params) => daemon.shutdown(params),
      subscribeNotifications: async (_onEvent, onStatus) => {
        setTimeout(() => {
          // Daemon actually finished draining, but an older non-ready push wakes sleep right at deadline.
          const stalePush = makeStatus({
            phase: "draining",
            activeTurnCount: 1,
            version: daemon.version,
          });
          daemon.activeTurnCount = 0;
          clock += 100;
          onStatus?.(stalePush);
        }, 5);
        return {
          closed: new Promise(() => undefined),
          close: async () => undefined,
        };
      },
    };

    const coordinator = new DrainSafeUpdateCoordinator({
      control,
      service: scenario.service,
      applyUpdate: async () => undefined,
      drainTimeoutMs: 50,
      pollIntervalMs: 60_000,
      healthTimeoutMs: 200,
      now: () => clock,
    });

    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "completed", version: "2.0.0" });
    expect(daemon.calls).not.toContain("drain.cancel");
    expect(daemon.calls).toContain("shutdown");
  });

  it("re-fetches again when a ready push arrives while the deadline confirmation getStatus is in flight", async () => {
    let clock = 1_000;
    const scenario = createScenario();
    const { daemon } = scenario;
    let pushStatus: ((status: DaemonStatusSnapshot) => void) | null = null;
    let drainStatusPolls = 0;

    const control: DrainControl = {
      async getStatus() {
        if (daemon.phase === "draining") {
          drainStatusPolls += 1;
          if (drainStatusPolls === 1) {
            // First deadline confirmation poll returns a stale in-flight snapshot while a newer
            // ready push arrives concurrently on the subscription socket.
            const stalePoll = makeStatus({
              phase: "draining",
              activeTurnCount: 1,
              version: daemon.version,
            });
            daemon.activeTurnCount = 0;
            pushStatus?.(daemon.snapshot());
            return stalePoll;
          }
        }
        return daemon.getStatus();
      },
      beginDrain: (params) => daemon.beginDrain(params),
      cancelDrain: () => daemon.cancelDrain(),
      forceInterruptAndDrain: (params) => daemon.forceInterruptAndDrain(params),
      shutdown: (params) => daemon.shutdown(params),
      subscribeNotifications: async (_onEvent, onStatus) => {
        pushStatus = onStatus ?? null;
        // Advance clock past deadline AFTER waitForDrainReady computes deadline = now() + 50,
        // so the very first loop iteration enters the deadline confirmation re-fetch loop directly.
        clock += 100;
        return {
          closed: new Promise(() => undefined),
          close: async () => undefined,
        };
      },
    };

    const coordinator = new DrainSafeUpdateCoordinator({
      control,
      service: scenario.service,
      applyUpdate: async () => undefined,
      drainTimeoutMs: 50,
      pollIntervalMs: 60_000,
      healthTimeoutMs: 200,
      now: () => clock,
    });

    const result = await coordinator.runUpdate("2.0.0");
    expect(result).toMatchObject({ outcome: "completed", version: "2.0.0" });
    expect(drainStatusPolls).toBe(2);
    expect(daemon.calls).not.toContain("drain.cancel");
    expect(daemon.calls).toContain("shutdown");
  });
});

describe("createLaunchdServiceController", () => {
  it("旧 PID の照会が EPERM なら期限まで生存扱いにし、ESRCH のときだけ終了と判定する", async () => {
    const info = { loaded: true, running: false, pid: 42, state: "exiting", lastExitCode: null };
    const controller = createLaunchdServiceController({
      manager: { print: async () => info, reinstall: async () => info },
      buildConfig: async () => {
        throw new Error("unused");
      },
      pollIntervalMs: 1,
    });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });
    try {
      expect(await controller.waitForExit(0, 42)).toBe(false);
      expect(kill).toHaveBeenCalledWith(42, 0);
      kill.mockImplementationOnce(() => {
        throw Object.assign(new Error("no such process"), { code: "ESRCH" });
      });
      expect(await controller.waitForExit(0, 42)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it("launchd が停止を示しても旧 pid が生存する間は待つ", async () => {
    const info = { loaded: true, running: false, pid: 42, state: "exiting", lastExitCode: null };
    const checked: number[] = [];
    const controller = createLaunchdServiceController({
      manager: { print: async () => info, reinstall: async () => info },
      buildConfig: async () => {
        throw new Error("unused");
      },
      isProcessAlive: (pid) => {
        checked.push(pid);
        return checked.length < 3;
      },
      pollIntervalMs: 1,
    });
    expect(await controller.waitForExit(0, 42)).toBe(false);
    expect(await controller.waitForExit(500, 42)).toBe(true);
    expect(await controller.waitForExit(0)).toBe(true);
    expect(checked).toEqual([42, 42, 42]);
  });
  it("polls launchctl print until the daemon exits and reinstalls on restart", async () => {
    const infos: LaunchdServiceInfo[] = [
      { loaded: true, running: true, pid: 1, state: "running", lastExitCode: null },
      { loaded: true, running: true, pid: 1, state: "running", lastExitCode: null },
      { loaded: true, running: false, pid: null, state: "not running", lastExitCode: 0 },
    ];
    const reinstalled: number[] = [];
    const controller = createLaunchdServiceController({
      manager: {
        print: async () => {
          const next = infos.length > 1 ? infos.shift() : infos[0];
          if (!next) {
            throw new Error("no launchctl print fixture");
          }
          return next;
        },
        reinstall: async (config) => {
          reinstalled.push(config.wsPort);
          return { loaded: true, running: true, pid: 2, state: "running", lastExitCode: null };
        },
      },
      buildConfig: async () => ({
        electronExecutablePath: "/e",
        serverEntryPath: "/s",
        dataDir: "/d",
        wsPort: 43120,
        resolvedPath: "/usr/bin",
        stdoutPath: "/d/o",
        stderrPath: "/d/e",
      }),
      pollIntervalMs: 1,
    });
    await expect(controller.waitForExit(1_000)).resolves.toBe(true);
    await controller.restart();
    expect(reinstalled).toEqual([43120]);
  });

  it("returns false when the daemon keeps running past the timeout", async () => {
    const controller = createLaunchdServiceController({
      manager: {
        print: async () => ({
          loaded: true,
          running: true,
          pid: 1,
          state: "running",
          lastExitCode: null,
        }),
        reinstall: async () => ({
          loaded: true,
          running: true,
          pid: 1,
          state: "running",
          lastExitCode: null,
        }),
      },
      buildConfig: async () => {
        throw new Error("unused");
      },
      pollIntervalMs: 1,
    });
    await expect(controller.waitForExit(20)).resolves.toBe(false);
  });
});
