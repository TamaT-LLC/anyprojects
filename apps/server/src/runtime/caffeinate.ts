import {
  type ChildProcessSpawner,
  defaultChildSpawner,
  errorMessage,
  type ManagedChildProcess,
  terminateChildProcess,
} from "./managed-child.js";

const DEFAULT_CAFFEINATE_BINARY = "/usr/bin/caffeinate";

export type CaffeinateSleepPolicy = "ac_only" | "always" | "off";

export interface CaffeinateInputState {
  readonly activeTurnCount: number;
  readonly anyRemoteTransportEnabled: boolean;
  readonly sleepPolicy: CaffeinateSleepPolicy;
}

export interface CaffeinateStatus {
  readonly active: boolean;
  readonly flags: readonly string[];
  readonly error?: string;
}

export interface CaffeinateServiceOptions {
  readonly binary?: string;
  readonly platform?: NodeJS.Platform;
  readonly daemonPid?: number;
  readonly spawner?: ChildProcessSpawner;
  readonly stopTimeoutMs?: number;
}

/**
 * Pure flag calculation for macOS `caffeinate`:
 * - `-i` whenever `activeTurnCount > 0`
 * - `-s` when `anyRemoteTransportEnabled && sleepPolicy === "ac_only"`
 * - `-i -s` when `anyRemoteTransportEnabled && sleepPolicy === "always"`
 * - `[]` (stopped) when idle & remote OFF, or `sleepPolicy === "off" && activeTurnCount === 0`
 */
export function computeCaffeinateFlags(state: CaffeinateInputState): readonly string[] {
  const hasActiveTurns = state.activeTurnCount > 0;
  const needIdle =
    hasActiveTurns || (state.anyRemoteTransportEnabled && state.sleepPolicy === "always");
  const needSystem =
    state.anyRemoteTransportEnabled &&
    (state.sleepPolicy === "ac_only" || state.sleepPolicy === "always");

  const flags: string[] = [];
  if (needIdle) {
    flags.push("-i");
  }
  if (needSystem) {
    flags.push("-s");
  }
  return flags;
}

/**
 * Manages `/usr/bin/caffeinate` on macOS (`darwin`) bound to the daemon PID (`-w <pid>`).
 * Restarts the child process only when the computed flags change. No-op on non-darwin platforms.
 */
export class CaffeinateService {
  private readonly binary: string;
  private readonly platform: NodeJS.Platform;
  private readonly daemonPid: number;
  private readonly spawner: ChildProcessSpawner;
  private readonly stopTimeoutMs: number | undefined;

  private child: ManagedChildProcess | null = null;
  private currentFlagsKey = "";
  private generation = 0;
  private pendingOps = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private status: CaffeinateStatus = {
    active: false,
    flags: [],
  };

  constructor(options: CaffeinateServiceOptions = {}) {
    this.binary = options.binary ?? DEFAULT_CAFFEINATE_BINARY;
    this.platform = options.platform ?? process.platform;
    this.daemonPid = options.daemonPid ?? process.pid;
    this.spawner = options.spawner ?? defaultChildSpawner;
    this.stopTimeoutMs = options.stopTimeoutMs;
  }

  isActive(): boolean {
    return this.status.active;
  }

  getStatus(): CaffeinateStatus {
    return this.status;
  }

  update(state: CaffeinateInputState): Promise<CaffeinateStatus> {
    if (this.pendingOps === 0) {
      if (this.platform !== "darwin") {
        if (this.child === null && !this.status.active && this.status.error === undefined) {
          return Promise.resolve(this.status);
        }
      } else {
        const desiredFlags = computeCaffeinateFlags(state);
        if (desiredFlags.length === 0) {
          if (this.child === null && !this.status.active && this.status.error === undefined) {
            return Promise.resolve(this.status);
          }
        } else if (
          this.child !== null &&
          this.status.active &&
          this.currentFlagsKey === desiredFlags.join(" ")
        ) {
          return Promise.resolve(this.status);
        }
      }
    }
    return this.enqueue(() => this.updateInternal(state));
  }

  stop(): Promise<CaffeinateStatus> {
    if (
      this.pendingOps === 0 &&
      this.child === null &&
      !this.status.active &&
      this.status.error === undefined
    ) {
      return Promise.resolve(this.status);
    }
    return this.enqueue(() => this.stopInternal());
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.pendingOps += 1;
    const run = async (): Promise<T> => {
      try {
        return await fn();
      } finally {
        this.pendingOps -= 1;
      }
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async stopInternal(error?: string): Promise<CaffeinateStatus> {
    this.generation += 1;
    const activeChild = this.child;
    if (activeChild) {
      const result = await terminateChildProcess(activeChild, this.stopTimeoutMs);
      if (!result.stopped) {
        this.status = {
          active: false,
          flags: [],
          error: result.error ?? "Failed to stop caffeinate process",
        };
        return this.status;
      }
      if (this.child === activeChild) {
        this.child = null;
      }
    }
    this.currentFlagsKey = "";
    this.status = {
      active: false,
      flags: [],
      ...(error !== undefined ? { error } : {}),
    };
    return this.status;
  }

  private async updateInternal(state: CaffeinateInputState): Promise<CaffeinateStatus> {
    if (this.platform !== "darwin") {
      if (this.child === null && !this.status.active && this.status.error === undefined) {
        return this.status;
      }
      return this.stopInternal();
    }

    const desiredFlags = computeCaffeinateFlags(state);
    const desiredKey = desiredFlags.join(" ");

    if (desiredFlags.length === 0) {
      if (this.child === null && !this.status.active && this.status.error === undefined) {
        return this.status;
      }
      return this.stopInternal();
    }

    if (this.child !== null && this.status.active && this.currentFlagsKey === desiredKey) {
      return this.status;
    }

    const stopStatus = await this.stopInternal();
    if (this.child !== null) {
      return stopStatus;
    }

    const args = [...desiredFlags, "-w", String(this.daemonPid)];
    const spawnGen = ++this.generation;
    let spawned: ManagedChildProcess;
    try {
      spawned = this.spawner(this.binary, args, { env: process.env });
    } catch (err) {
      this.status = {
        active: false,
        flags: [],
        error: errorMessage(err),
      };
      return this.status;
    }

    this.child = spawned;
    this.currentFlagsKey = desiredKey;
    this.status = {
      active: true,
      flags: desiredFlags,
    };

    spawned.on("error", (err) => {
      if (this.generation !== spawnGen || this.child !== spawned) {
        return;
      }
      this.child = null;
      this.currentFlagsKey = "";
      this.status = {
        active: false,
        flags: [],
        error: errorMessage(err),
      };
    });

    spawned.on("exit", (code, signal) => {
      if (this.generation !== spawnGen || this.child !== spawned) {
        return;
      }
      this.child = null;
      this.currentFlagsKey = "";
      const reason =
        code !== null && code !== 0
          ? `caffeinate exited with code ${code}`
          : signal !== null
            ? `caffeinate exited with signal ${signal}`
            : undefined;
      this.status = {
        active: false,
        flags: [],
        ...(reason !== undefined ? { error: reason } : {}),
      };
    });

    return this.status;
  }
}
