import {
  type ChildProcessSpawner,
  defaultChildSpawner,
  errorMessage,
  type ManagedChildProcess,
  terminateChildProcess,
} from "../runtime/managed-child.js";

const DEFAULT_DNS_SD_BINARY = "/usr/bin/dns-sd";
const MDNS_SERVICE_TYPE = "_anyprojects._tcp";
const MDNS_DOMAIN = "local";
const MDNS_TXT_VERSION = "v=1";
const DEFAULT_SERVICE_PREFIX = "anyprojects";
const SAFE_HOST_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_INSTANCE_NAME_LEN = 63;
const DEFAULT_REGISTRATION_TIMEOUT_MS = 5_000;
const DNS_SD_REGISTERED_RE = /Name now registered and active|Got a reply for service.*registered/i;

export interface MdnsStatus {
  readonly active: boolean;
  readonly port: number | null;
  readonly hostId: string | null;
  readonly instanceName: string | null;
  readonly error?: string;
}

export type MdnsStatusChangeListener = (status: MdnsStatus) => void;

export interface MdnsAdvertiserOptions {
  readonly binary?: string;
  readonly platform?: NodeJS.Platform;
  readonly servicePrefix?: string;
  readonly spawner?: ChildProcessSpawner;
  readonly stopTimeoutMs?: number;
  readonly registrationTimeoutMs?: number;
  readonly onStatusChange?: MdnsStatusChangeListener;
}

function buildSafeInstanceName(prefix: string, hostId: string): string {
  const cleanPrefix =
    prefix.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || DEFAULT_SERVICE_PREFIX;
  const suffix = hostId.slice(0, 8);
  return `${cleanPrefix}-${suffix}`.slice(0, MAX_INSTANCE_NAME_LEN);
}

function statusesEqual(a: MdnsStatus, b: MdnsStatus): boolean {
  return (
    a.active === b.active &&
    a.port === b.port &&
    a.hostId === b.hostId &&
    a.instanceName === b.instanceName &&
    a.error === b.error
  );
}

/**
 * Advertises the local WebSocket listener over Bonjour/mDNS (`_anyprojects._tcp`) using
 * `/usr/bin/dns-sd` on macOS (`darwin`). Waits for Bonjour registration confirmation before
 * marking `active: true`, and notifies listeners on status transitions or unexpected exit.
 */
export class MdnsAdvertiser {
  private readonly binary: string;
  private readonly platform: NodeJS.Platform;
  private readonly servicePrefix: string;
  private readonly spawner: ChildProcessSpawner;
  private readonly stopTimeoutMs: number | undefined;
  private readonly registrationTimeoutMs: number;
  private readonly statusListeners = new Set<MdnsStatusChangeListener>();

  private child: ManagedChildProcess | null = null;
  private generation = 0;
  private stopGeneration = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private cancelPendingRegistration: (() => void) | null = null;
  private status: MdnsStatus = {
    active: false,
    port: null,
    hostId: null,
    instanceName: null,
  };

  constructor(options: MdnsAdvertiserOptions = {}) {
    this.binary = options.binary ?? DEFAULT_DNS_SD_BINARY;
    this.platform = options.platform ?? process.platform;
    this.servicePrefix = options.servicePrefix ?? DEFAULT_SERVICE_PREFIX;
    this.spawner = options.spawner ?? defaultChildSpawner;
    this.stopTimeoutMs = options.stopTimeoutMs;
    this.registrationTimeoutMs = options.registrationTimeoutMs ?? DEFAULT_REGISTRATION_TIMEOUT_MS;
    if (options.onStatusChange) {
      this.statusListeners.add(options.onStatusChange);
    }
  }

  onStatusChange(listener: MdnsStatusChangeListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  isActive(): boolean {
    return this.status.active;
  }

  getStatus(): MdnsStatus {
    return this.status;
  }

  start(port: number, hostId: string): Promise<MdnsStatus> {
    const requestedStopGen = this.stopGeneration;
    return this.enqueue(() => this.startInternal(port, hostId, requestedStopGen));
  }

  cancelPendingRegistrationNow(): void {
    this.stopGeneration += 1;
    this.cancelPendingRegistration?.();
  }

  stop(): Promise<MdnsStatus> {
    this.cancelPendingRegistrationNow();
    return this.enqueue(() => this.stopInternal());
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private updateStatus(next: MdnsStatus): MdnsStatus {
    const changed = !statusesEqual(this.status, next);
    this.status = next;
    if (changed) {
      for (const listener of this.statusListeners) {
        try {
          listener(next);
        } catch {
          // Isolate listener errors from mDNS lifecycle.
        }
      }
    }
    return next;
  }

  private async stopInternal(error?: string): Promise<MdnsStatus> {
    this.generation += 1;
    const activeChild = this.child;
    if (activeChild) {
      const result = await terminateChildProcess(activeChild, this.stopTimeoutMs);
      if (!result.stopped) {
        return this.updateStatus({
          active: false,
          port: null,
          hostId: null,
          instanceName: null,
          error: error ?? result.error ?? "Failed to stop dns-sd process",
        });
      }
      if (this.child === activeChild) {
        this.child = null;
      }
    }
    return this.updateStatus({
      active: false,
      port: null,
      hostId: null,
      instanceName: null,
      ...(error !== undefined ? { error } : {}),
    });
  }

  private async startInternal(
    port: number,
    hostId: string,
    requestedStopGen: number,
  ): Promise<MdnsStatus> {
    if (this.stopGeneration !== requestedStopGen) {
      return this.stopInternal();
    }

    if (this.platform !== "darwin") {
      return this.stopInternal();
    }

    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      return this.stopInternal(`invalid port: ${port}`);
    }
    if (!SAFE_HOST_ID_RE.test(hostId)) {
      return this.stopInternal("invalid hostId for mDNS advertisement");
    }

    if (
      this.child !== null &&
      this.status.active &&
      this.status.port === port &&
      this.status.hostId === hostId
    ) {
      return this.status;
    }

    const stopped = await this.stopInternal();
    if (this.child !== null || this.stopGeneration !== requestedStopGen) {
      return stopped;
    }

    const instanceName = buildSafeInstanceName(this.servicePrefix, hostId);
    const args = [
      "-R",
      instanceName,
      MDNS_SERVICE_TYPE,
      MDNS_DOMAIN,
      String(port),
      `hostId=${hostId}`,
      MDNS_TXT_VERSION,
    ];

    const spawnGen = ++this.generation;
    let spawned: ManagedChildProcess;
    try {
      spawned = this.spawner(this.binary, args, { env: process.env });
    } catch (err) {
      return this.updateStatus({
        active: false,
        port: null,
        hostId: null,
        instanceName: null,
        error: errorMessage(err),
      });
    }

    this.child = spawned;

    return await new Promise<MdnsStatus>((resolveStart) => {
      let startSettled = false;
      let regTimer: ReturnType<typeof setTimeout> | null = null;

      const clearRegTimer = () => {
        if (regTimer) {
          clearTimeout(regTimer);
          regTimer = null;
        }
      };

      const settleStart = (status: MdnsStatus) => {
        if (startSettled) {
          return;
        }
        startSettled = true;
        if (this.cancelPendingRegistration === abortRegistration) {
          this.cancelPendingRegistration = null;
        }
        clearRegTimer();
        resolveStart(status);
      };

      const abortRegistration = () => {
        settleStart(
          this.updateStatus({
            active: false,
            port: null,
            hostId: null,
            instanceName: null,
          }),
        );
      };

      const processStreamLines = () => {
        const attach = (stream: ManagedChildProcess["stdout"]) => {
          if (!stream) {
            return;
          }
          let buffer = "";
          const handleLine = (line: string) => {
            if (this.generation !== spawnGen || this.child !== spawned) {
              return;
            }
            if (DNS_SD_REGISTERED_RE.test(line)) {
              const activeStatus = this.updateStatus({
                active: true,
                port,
                hostId,
                instanceName,
              });
              settleStart(activeStatus);
            }
          };
          stream.on("data", (chunk: Buffer | string) => {
            if (startSettled || this.generation !== spawnGen || this.child !== spawned) {
              buffer = "";
              return;
            }
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            const combined = buffer.length > 0 ? buffer + text : text;
            let lineStart = 0;
            const len = combined.length;
            for (let i = 0; i < len; i += 1) {
              const code = combined.charCodeAt(i);
              if (code === 10 || code === 13) {
                if (i > lineStart) {
                  handleLine(combined.slice(lineStart, i));
                  if (startSettled) {
                    buffer = "";
                    return;
                  }
                }
                lineStart = i + 1;
              }
            }
            buffer = lineStart < len ? combined.slice(lineStart) : "";
            if (buffer.length > 4_096) {
              buffer = buffer.slice(-2_048);
            }
          });
        };
        attach(spawned.stdout);
        attach(spawned.stderr);
      };

      // Attach listeners immediately after spawn so errors/exits are never unhandled if aborted.
      processStreamLines();

      spawned.on("error", (err) => {
        if (this.generation !== spawnGen || this.child !== spawned) {
          return;
        }
        this.child = null;
        const nextStatus = this.updateStatus({
          active: false,
          port: null,
          hostId: null,
          instanceName: null,
          error: errorMessage(err),
        });
        settleStart(nextStatus);
      });

      spawned.on("exit", (code, signal) => {
        if (this.generation !== spawnGen || this.child !== spawned) {
          return;
        }
        this.child = null;
        const reason =
          code !== null && code !== 0
            ? `dns-sd exited with code ${code}`
            : signal !== null
              ? `dns-sd exited with signal ${signal}`
              : !startSettled
                ? "dns-sd exited before registration completed"
                : undefined;
        const nextStatus = this.updateStatus({
          active: false,
          port: null,
          hostId: null,
          instanceName: null,
          ...(reason !== undefined ? { error: reason } : {}),
        });
        settleStart(nextStatus);
      });

      this.cancelPendingRegistration = abortRegistration;
      if (this.stopGeneration !== requestedStopGen || this.child !== spawned) {
        abortRegistration();
        return;
      }

      this.updateStatus({
        active: false,
        port,
        hostId,
        instanceName,
      });

      if (this.registrationTimeoutMs > 0) {
        regTimer = setTimeout(() => {
          if (startSettled || this.generation !== spawnGen || this.child !== spawned) {
            return;
          }
          void this.stopInternal("dns-sd registration timed out").then(settleStart);
        }, this.registrationTimeoutMs);
        regTimer.unref?.();
      }
    });
  }
}
