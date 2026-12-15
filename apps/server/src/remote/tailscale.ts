import type { TailscaleStatus } from "@anyprojects/contracts";
import { type CommandRunner, type CommandRunnerResult, defaultExecFileRunner } from "../git/pr.js";

const DEFAULT_TAILSCALE_BINARY = "tailscale";
const DEFAULT_TAILSCALE_TIMEOUT_MS = 15_000;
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
function parseServeActive(
  stdout: string,
  httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT,
): boolean {
  const serve = parseJsonRecord(stdout);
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

  constructor(options: TailscaleServiceOptions = {}) {
    this.runner = options.runner ?? defaultExecFileRunner;
    this.binary = options.binary ?? DEFAULT_TAILSCALE_BINARY;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TAILSCALE_TIMEOUT_MS;
  }

  async getStatus(): Promise<TailscaleStatus> {
    try {
      return await this.readStatus();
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
      const status = await this.getStatus();
      if (!status.running) {
        return false;
      }
      if (httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT) {
        return status.serveActive;
      }
      const probe = await this.readServePortStatus(httpsPort);
      return probe.active;
    } catch {
      return false;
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
    readonly error?: string;
  }> {
    let failure: string | null = null;
    try {
      failure = enabled
        ? await this.enableServe(port, httpsPort)
        : await this.disableServe(httpsPort);
    } catch (err) {
      failure = errorMessage(err);
    }
    const status = await this.getStatus();
    let portActive = false;
    let portStatusError: string | undefined;
    if (status.running) {
      if (httpsPort === DEFAULT_TAILSCALE_HTTPS_PORT) {
        portActive = status.serveActive;
      } else {
        try {
          const probe = await this.readServePortStatus(httpsPort);
          portActive = probe.active;
          portStatusError = probe.error;
        } catch (err) {
          portActive = false;
          portStatusError = errorMessage(err);
        }
      }
    }
    const error = failure ?? status.error ?? portStatusError;
    return {
      status,
      portActive,
      ...(error !== undefined ? { error } : {}),
    };
  }

  private async readStatus(): Promise<TailscaleStatus> {
    const statusResult = await this.run(["status", "--json"]);
    if (isMissingBinary(statusResult)) {
      return missingStatus(describeFailure(statusResult));
    }
    const self = parseTailscaleSelf(statusResult.stdout);
    if (!self) {
      return {
        installed: true,
        running: false,
        dnsName: null,
        tailnetIp: null,
        serveUrl: null,
        serveActive: false,
        error: describeFailure(statusResult),
      };
    }
    const running = self.backendState === RUNNING_BACKEND_STATE;
    let serveProbe: { readonly active: boolean; readonly error?: string } = { active: false };
    if (running) {
      try {
        serveProbe = await this.readServePortStatus(DEFAULT_TAILSCALE_HTTPS_PORT);
      } catch (err) {
        serveProbe = { active: false, error: errorMessage(err) };
      }
    }
    const serveActive = serveProbe.active;
    const error =
      statusResult.exitCode !== 0 && !running ? describeFailure(statusResult) : serveProbe.error;
    return {
      installed: true,
      running,
      dnsName: self.dnsName,
      tailnetIp: self.tailnetIp,
      serveUrl: serveActive && self.dnsName ? `https://${self.dnsName}` : null,
      serveActive,
      ...(error !== undefined ? { error } : {}),
    };
  }

  private async readServePortStatus(
    httpsPort: number = DEFAULT_TAILSCALE_HTTPS_PORT,
  ): Promise<{ readonly active: boolean; readonly error?: string }> {
    const result = await this.run(["serve", "status", "--json"]);
    if (result.exitCode !== 0) {
      return { active: false, error: describeFailure(result) };
    }
    return { active: parseServeActive(result.stdout, httpsPort) };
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
