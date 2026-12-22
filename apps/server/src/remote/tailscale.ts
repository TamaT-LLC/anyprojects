import type { TailscaleStatus } from "@anyprojects/contracts";
import { type CommandRunner, type CommandRunnerResult, defaultExecFileRunner } from "../git/pr.js";

const DEFAULT_TAILSCALE_BINARY = "tailscale";
const DEFAULT_TAILSCALE_TIMEOUT_MS = 15_000;
const DEFAULT_STATUS_CACHE_TTL_MS = 2_000;
const COMMAND_NOT_FOUND_EXIT_CODE = 127;
const RUNNING_BACKEND_STATE = "Running";
const LOOPBACK_HOST = "127.0.0.1";
export const DEFAULT_TAILSCALE_HTTPS_PORT = 443;
export const COMPANION_TAILSCALE_HTTPS_PORT = 8443;

export interface TailscaleServiceOptions {
  /** Defaults to `defaultExecFileRunner` with the full `process.env` (not the isolated git env). */
  readonly runner?: CommandRunner;
  readonly binary?: string;
  readonly timeoutMs?: number;
  readonly statusCacheTtlMs?: number;
  readonly now?: () => number;
}

interface TailscaleSnapshot {
  readonly status: TailscaleStatus;
  readonly serveRecord: Readonly<Record<string, unknown>> | null;
  readonly portError?: string;
  readonly fetchedAt: number;
}

interface ParsedTailscaleSelf {
  readonly backendState: string | null;
  readonly dnsName: string | null;
  readonly tailnetIp: string | null;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(text: string): Readonly<Record<string, unknown>> | null {
  // The macOS app may print diagnostics before the JSON body; start at the first brace.
  const start = text.indexOf("{");
  if (start < 0) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text.slice(start));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isMissingBinary(result: CommandRunnerResult): boolean {
  if (result.exitCode === COMMAND_NOT_FOUND_EXIT_CODE) {
    return true;
  }
  return result.executionError === true && /ENOENT|not found/i.test(result.stderr);
}

function describeFailure(result: CommandRunnerResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  return detail.length > 0 ? detail : `exit code ${result.exitCode}`;
}

function parseTailscaleSelf(stdout: string): ParsedTailscaleSelf | null {
  const status = parseJsonRecord(stdout);
  if (!status) {
    return null;
  }
  const backendState = typeof status["BackendState"] === "string" ? status["BackendState"] : null;
  const self = isRecord(status["Self"]) ? status["Self"] : null;
  const rawDns = self && typeof self["DNSName"] === "string" ? self["DNSName"] : "";
  const dnsName = rawDns.replace(/\.+$/, "");
  const selfIps = self && Array.isArray(self["TailscaleIPs"]) ? self["TailscaleIPs"] : [];
  const topIps = Array.isArray(status["TailscaleIPs"]) ? status["TailscaleIPs"] : [];
  const firstIp = [...selfIps, ...topIps].find((ip): ip is string => typeof ip === "string");
  return {
    backendState,
    dnsName: dnsName.length > 0 ? dnsName : null,
    tailnetIp: firstIp ?? null,
  };
}

/** `tailscale serve status --json` is active when the given HTTPS port has a TCP or Web handler. */
function isServePortActiveInRecord(
  serve: Readonly<Record<string, unknown>> | null,
  httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT,
): boolean {
  if (!serve) {
    return false;
  }
  const portKey = String(httpsPort);
  const tcp = isRecord(serve["TCP"]) ? serve["TCP"] : null;
  if (tcp && Object.hasOwn(tcp, portKey)) {
    return true;
  }
  const web = isRecord(serve["Web"]) ? serve["Web"] : null;
  if (web) {
    const suffix = `:${portKey}`;
    for (const hostPort of Object.keys(web)) {
      if (hostPort.endsWith(suffix)) {
        return true;
      }
    }
  }
  return false;
}

function normalizeProxyTargetUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/g, "");
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/g, "");
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ""}${pathname}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

/**
 * Returns `true` only when `httpsPort` has Web handler(s) in `tailscale serve status --json`
 * and EVERY handler on that port proxies exclusively to one of `expectedProxyUrls`.
 * Fails closed (`false`) if handlers are missing, non-proxy, or target an unrelated service.
 */
function isServePortProxyingOnlyToInRecord(
  serve: Readonly<Record<string, unknown>> | null,
  httpsPort: number,
  expectedProxyUrls: readonly string[],
): boolean {
  if (!serve || expectedProxyUrls.length === 0) {
    return false;
  }
  const web = isRecord(serve["Web"]) ? serve["Web"] : null;
  if (!web) {
    return false;
  }
  const expectedSet = new Set(expectedProxyUrls.map(normalizeProxyTargetUrl));
  const suffix = `:${httpsPort}`;
  let matchedHandlers = 0;

  for (const [hostPort, hostEntry] of Object.entries(web)) {
    if (!hostPort.endsWith(suffix)) {
      continue;
    }
    if (!isRecord(hostEntry)) {
      return false;
    }
    const handlers = isRecord(hostEntry["Handlers"]) ? hostEntry["Handlers"] : null;
    if (!handlers) {
      return false;
    }
    const entries = Object.values(handlers);
    if (entries.length === 0) {
      return false;
    }
    for (const handler of entries) {
      if (!isRecord(handler) || typeof handler["Proxy"] !== "string" || !handler["Proxy"].trim()) {
        return false;
      }
      if (!expectedSet.has(normalizeProxyTargetUrl(handler["Proxy"]))) {
        return false;
      }
      matchedHandlers += 1;
    }
  }
  return matchedHandlers > 0;
}

function missingStatus(error: string): TailscaleStatus {
  return {
    installed: false,
    running: false,
    dnsName: null,
    tailnetIp: null,
    serveUrl: null,
    serveActive: false,
    error,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reads Tailscale state and toggles `tailscale serve` for the local WebSocket/HTTP port.
 * Never throws: failures are reported through `TailscaleStatus.error`.
 */
export class TailscaleService {
  private readonly runner: CommandRunner;
  private readonly binary: string;
  private readonly timeoutMs: number;
  private readonly statusCacheTtlMs: number;
  private readonly now: () => number;
  private lastSnapshot: TailscaleSnapshot | null = null;
  private inFlightSnapshot: Promise<TailscaleSnapshot> | null = null;

  constructor(options: TailscaleServiceOptions = {}) {
    this.runner = options.runner ?? defaultExecFileRunner;
    this.binary = options.binary ?? DEFAULT_TAILSCALE_BINARY;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TAILSCALE_TIMEOUT_MS;
    this.statusCacheTtlMs = Math.max(0, options.statusCacheTtlMs ?? DEFAULT_STATUS_CACHE_TTL_MS);
    this.now = options.now ?? Date.now;
  }

  async getStatus(options?: { readonly fresh?: boolean }): Promise<TailscaleStatus> {
    try {
      const snap = await this.fetchSnapshot(options?.fresh === true);
      return snap.status;
    } catch (err) {
      return missingStatus(errorMessage(err));
    }
  }

  async configureServe(enabled: boolean, port: number): Promise<TailscaleStatus> {
    const result = await this.configureServeForPort(enabled, port, DEFAULT_TAILSCALE_HTTPS_PORT);
    return result.error !== undefined && result.status.error === undefined
      ? { ...result.status, error: result.error }
      : result.status;
  }

  /** Returns whether Tailscale Serve is currently active on `httpsPort`, failing closed to `false`. */
  async isServePortActive(httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT): Promise<boolean> {
    try {
      const { status, portActive } = await this.readStatusWithServePort(httpsPort, true);
      return status.running ? portActive : false;
    } catch {
      return false;
    }
  }

  /**
   * Returns `true` only when `httpsPort` is actively served by Tailscale AND every Web handler
   * on that port proxies to one of `expectedProxyUrls` (never matching unrelated user services).
   */
  async isServeProxyingTo(
    httpsPort: number,
    expectedProxyUrls: readonly string[],
  ): Promise<boolean> {
    if (expectedProxyUrls.length === 0) {
      return false;
    }
    try {
      const { status, serveRecord } = await this.readStatusWithServePort(httpsPort, true);
      if (!status.running) {
        return false;
      }
      return isServePortProxyingOnlyToInRecord(serveRecord, httpsPort, expectedProxyUrls);
    } catch {
      return false;
    }
  }

  /**
   * Inspects whether `httpsPort` is actively served by Tailscale exclusively for `expectedProxyUrls`:
   * - `"owned"`: confirmed active and every handler proxies only to `expectedProxyUrls`
   * - `"unowned"`: confirmed inactive, or active with handlers pointing to another service
   * - `"unknown"`: Tailscale is not running or Serve status could not be probed
   */
  async inspectServePortOwnership(
    httpsPort: number,
    expectedProxyUrls: readonly string[],
    exactTargetUrl?: string,
  ): Promise<{
    readonly ownership: "owned" | "unowned" | "unknown";
    readonly portActive?: boolean;
    readonly exactTargetActive?: boolean;
    readonly status?: TailscaleStatus;
  }> {
    if (expectedProxyUrls.length === 0) {
      return { ownership: "unknown" };
    }
    try {
      const { status, portActive, serveRecord, portError } = await this.readStatusWithServePort(
        httpsPort,
        true,
      );
      if (!status.running || portError !== undefined || serveRecord === null) {
        return { ownership: "unknown", status };
      }
      if (!portActive) {
        return { ownership: "unowned", portActive: false, status };
      }
      const owned = isServePortProxyingOnlyToInRecord(serveRecord, httpsPort, expectedProxyUrls);
      const exactTargetActive =
        owned && exactTargetUrl !== undefined
          ? isServePortProxyingOnlyToInRecord(serveRecord, httpsPort, [exactTargetUrl])
          : undefined;
      return {
        ownership: owned ? "owned" : "unowned",
        portActive: true,
        ...(exactTargetActive !== undefined ? { exactTargetActive } : {}),
        status,
      };
    } catch {
      return { ownership: "unknown" };
    }
  }

  /**
   * Configures Tailscale Serve for an isolated HTTPS port (e.g. `8443` for mobile companion)
   * without disturbing browser Serve on port `443`.
   */
  async configureServeForPort(
    enabled: boolean,
    port: number,
    httpsPort: number,
  ): Promise<{
    readonly status: TailscaleStatus;
    readonly portActive: boolean;
    readonly portStatusConfirmed?: boolean;
    readonly error?: string;
  }> {
    this.lastSnapshot = null;
    let failure: string | null = null;
    try {
      failure = enabled
        ? await this.enableServe(port, httpsPort)
        : await this.disableServe(httpsPort);
    } catch (err) {
      failure = errorMessage(err);
    }
    let status: TailscaleStatus;
    let portActive = false;
    let portStatusError: string | undefined;
    let serveRecord: Readonly<Record<string, unknown>> | null = null;
    try {
      const read = await this.readStatusWithServePort(httpsPort, true);
      status = read.status;
      portActive = read.portActive;
      portStatusError = read.portError;
      serveRecord = read.serveRecord;
    } catch (err) {
      status = missingStatus(errorMessage(err));
    }
    // Only treat serve status as confirmed when Tailscale is running, the probe succeeded, AND
    // `serve status --json` parsed to a valid JSON object (empty/malformed stdout is unconfirmed).
    const portStatusConfirmed =
      status.running && portStatusError === undefined && serveRecord !== null;
    const error = failure ?? status.error ?? portStatusError;
    return {
      status,
      portActive,
      portStatusConfirmed,
      ...(error !== undefined ? { error } : {}),
    };
  }

  private async fetchSnapshot(forceFresh: boolean): Promise<TailscaleSnapshot> {
    if (
      !forceFresh &&
      this.statusCacheTtlMs > 0 &&
      this.lastSnapshot !== null &&
      this.now() - this.lastSnapshot.fetchedAt < this.statusCacheTtlMs
    ) {
      return this.lastSnapshot;
    }
    if (!forceFresh && this.inFlightSnapshot !== null) {
      return this.inFlightSnapshot;
    }
    const pending = this.probeSnapshot().then((snap) => {
      this.lastSnapshot = snap;
      return snap;
    });
    if (!forceFresh) {
      this.inFlightSnapshot = pending;
      const clearInFlight = () => {
        if (this.inFlightSnapshot === pending) {
          this.inFlightSnapshot = null;
        }
      };
      pending.then(clearInFlight, clearInFlight);
    }
    return pending;
  }

  /**
   * Reads `tailscale status --json` and (when running) a single `tailscale serve status --json`,
   * parsing both port 443 and `httpsPort` from the same JSON payload to avoid duplicate subprocess spawns.
   */
  private async readStatusWithServePort(
    httpsPort: number,
    forceFresh = true,
  ): Promise<{
    readonly status: TailscaleStatus;
    readonly portActive: boolean;
    readonly serveRecord: Readonly<Record<string, unknown>> | null;
    readonly portError?: string;
  }> {
    const snap = await this.fetchSnapshot(forceFresh);
    const portActive =
      snap.serveRecord === null
        ? false
        : httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT
          ? snap.status.serveActive
          : isServePortActiveInRecord(snap.serveRecord, httpsPort);
    return {
      status: snap.status,
      portActive,
      serveRecord: snap.serveRecord,
      ...(snap.portError !== undefined ? { portError: snap.portError } : {}),
    };
  }

  private async probeSnapshot(): Promise<TailscaleSnapshot> {
    const statusResult = await this.run(["status", "--json"]);
    if (isMissingBinary(statusResult)) {
      return {
        status: missingStatus(describeFailure(statusResult)),
        serveRecord: null,
        fetchedAt: this.now(),
      };
    }
    const self = parseTailscaleSelf(statusResult.stdout);
    if (!self) {
      return {
        status: {
          installed: true,
          running: false,
          dnsName: null,
          tailnetIp: null,
          serveUrl: null,
          serveActive: false,
          error: describeFailure(statusResult),
        },
        serveRecord: null,
        fetchedAt: this.now(),
      };
    }
    const running = self.backendState === RUNNING_BACKEND_STATE;
    let serveActive = false;
    let serveRecord: Readonly<Record<string, unknown>> | null = null;
    let serveError: string | undefined;
    if (running) {
      try {
        const result = await this.run(["serve", "status", "--json"]);
        if (result.exitCode !== 0) {
          serveError = describeFailure(result);
        } else {
          const trimmed = result.stdout.trim();
          serveRecord = parseJsonRecord(trimmed);
          if (serveRecord === null) {
            if (trimmed.length > 0) {
              serveError = "tailscale serve status returned invalid JSON";
            }
          } else {
            serveActive = isServePortActiveInRecord(serveRecord, DEFAULT_TAILSCALE_HTTPS_PORT);
          }
        }
      } catch (err) {
        serveError = errorMessage(err);
      }
    }
    const error =
      statusResult.exitCode !== 0 && !running ? describeFailure(statusResult) : serveError;
    return {
      status: {
        installed: true,
        running,
        dnsName: self.dnsName,
        tailnetIp: self.tailnetIp,
        serveUrl: serveActive && self.dnsName ? `https://${self.dnsName}` : null,
        serveActive,
        ...(error !== undefined ? { error } : {}),
      },
      serveRecord,
      ...(serveError !== undefined ? { portError: serveError } : {}),
      fetchedAt: this.now(),
    };
  }

  /** Returns `null` on success, otherwise an error description. */
  private async enableServe(
    port: number,
    httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT,
  ): Promise<string | null> {
    if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
      return `invalid port: ${port}`;
    }
    if (!Number.isInteger(httpsPort) || httpsPort <= 0 || httpsPort > 65_535) {
      return `invalid httpsPort: ${httpsPort}`;
    }
    const args =
      httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT
        ? ["serve", "--bg", `http://${LOOPBACK_HOST}:${port}`]
        : ["serve", "--bg", `--https=${httpsPort}`, `http://${LOOPBACK_HOST}:${port}`];
    const result = await this.run(args);
    return result.exitCode === 0 ? null : describeFailure(result);
  }

  private async disableServe(
    httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT,
  ): Promise<string | null> {
    if (!Number.isInteger(httpsPort) || httpsPort <= 0 || httpsPort > 65_535) {
      return `invalid httpsPort: ${httpsPort}`;
    }
    const off = await this.run(["serve", `--https=${httpsPort}`, "off"]);
    return off.exitCode === 0 ? null : describeFailure(off);
  }

  private run(args: readonly string[]): Promise<CommandRunnerResult> {
    return this.runner(this.binary, args, {
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: this.timeoutMs,
    });
  }
}
