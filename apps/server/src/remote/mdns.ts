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

export interface MdnsStatus {
  readonly active: boolean;
  readonly port: number | null;
  readonly hostId: string | null;
  readonly instanceName: string | null;
  readonly error?: string;
}

export interface MdnsAdvertiserOptions {
  readonly binary?: string;
  readonly platform?: NodeJS.Platform;
  readonly servicePrefix?: string;
  readonly spawner?: ChildProcessSpawner;
  readonly stopTimeoutMs?: number;
}

function buildSafeInstanceName(prefix: string, hostId: string): string {
  const cleanPrefix =
    prefix.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "") || DEFAULT_SERVICE_PREFIX;
  const suffix = hostId.slice(0, 8);
  return `${cleanPrefix}-${suffix}`.slice(0, MAX_INSTANCE_NAME_LEN);
}

/**
 * Advertises the local WebSocket listener over Bonjour/mDNS (`_anyprojects._tcp`) using
 * `/usr/bin/dns-sd` on macOS (`darwin`). No-op on non-darwin platforms.
 * TXT records contain only non-sensitive `hostId` and `v=1` metadata (never secrets or PII).
 */
export class MdnsAdvertiser {
  private readonly binary: string;
  private readonly platform: NodeJS.Platform;
  private readonly servicePrefix: string;
  private readonly spawner: ChildProcessSpawner;
  private readonly stopTimeoutMs: number | undefined;

  private child: ManagedChildProcess | null = null;
  private generation = 0;
  private queue: Promise<unknown> = Promise.resolve();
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
  }

  isActive(): boolean {
    return this.status.active;
  }

  getStatus(): MdnsStatus {
    return this.status;
  }

  start(port: number, hostId: string): Promise<MdnsStatus> {
    return this.enqueue(() => this.startInternal(port, hostId));
  }

  stop(): Promise<MdnsStatus> {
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

  private async stopInternal(error?: string): Promise<MdnsStatus> {
    this.generation += 1;
    const activeChild = this.child;
    this.child = null;
    if (activeChild) {
      await terminateChildProcess(activeChild, this.stopTimeoutMs);
    }
    this.status = {
      active: false,
      port: null,
      hostId: null,
      instanceName: null,
      ...(error !== undefined ? { error } : {}),
    };
    return this.status;
  }

  private async startInternal(port: number, hostId: string): Promise<MdnsStatus> {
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

    await this.stopInternal();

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
      this.status = {
        active: false,
        port: null,
        hostId: null,
        instanceName: null,
        error: errorMessage(err),
      };
      return this.status;
    }

    this.child = spawned;
    this.status = {
      active: true,
      port,
      hostId,
      instanceName,
    };

    spawned.on("error", (err) => {
      if (this.generation !== spawnGen || this.child !== spawned) {
        return;
      }
      this.child = null;
      this.status = {
        active: false,
        port: null,
        hostId: null,
        instanceName: null,
        error: errorMessage(err),
      };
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
            : undefined;
      this.status = {
        active: false,
        port: null,
        hostId: null,
        instanceName: null,
        ...(reason !== undefined ? { error: reason } : {}),
      };
    });

    return this.status;
  }
}
