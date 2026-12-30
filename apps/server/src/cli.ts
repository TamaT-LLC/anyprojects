#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolveCliPushRelayUrl } from "./remote/push-dispatcher.js";
import { hydrateLoginShellPath } from "./runtime/login-shell-path.js";
import { ServerAlreadyRunningError, startAnyProjectsServer } from "./server.js";

function parseArgs(argv: readonly string[]): {
  readonly port?: number;
  readonly host?: string;
  readonly dataDir?: string;
  readonly scanThreadMarkersOnStartup?: boolean;
} {
  let port: number | undefined;
  let host: string | undefined;
  let dataDir: string | undefined;
  let scanThreadMarkersOnStartup: boolean | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--port" || arg === "-p") && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
        port = parsed;
      }
      i += 1;
    } else if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--data-dir" && next) {
      dataDir = next;
      i += 1;
    } else if (arg === "--no-scan-thread-markers") {
      scanThreadMarkersOnStartup = false;
    }
  }

  return {
    ...(port !== undefined ? { port } : {}),
    ...(host !== undefined ? { host } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(scanThreadMarkersOnStartup !== undefined ? { scanThreadMarkersOnStartup } : {}),
  };
}

function packagedVersion() {
  try {
    const { name, version, buildId } = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8"),
    );
    if (name === "anyprojects" && typeof version === "string") {
      return { version, ...(typeof buildId === "string" ? { buildId } : {}) };
    }
  } catch {
    // 開発環境では既定値を使う。
  }
  return {};
}

function parseNonNegativeIntEnv(raw: string | undefined): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) {
    return undefined;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  const parsed = parseNonNegativeIntEnv(raw);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

async function main(): Promise<void> {
  if (process.argv[2] === "--help") {
    process.stdout.write(
      "AnyProjects server [--data-dir DIR] [--port PORT] [--host HOST] [--no-scan-thread-markers]\n",
    );
    return;
  }
  hydrateLoginShellPath({ env: process.env });
  const args = parseArgs(process.argv.slice(2));
  const envPort = process.env["ANYPROJECTS_PORT"];
  const parsedEnvPort = envPort && /^\d+$/.test(envPort) ? Number.parseInt(envPort, 10) : undefined;
  const maxIdleSessions = parseNonNegativeIntEnv(process.env["ANYPROJECTS_MAX_IDLE_SESSIONS"]);
  const interactiveIdleSessionTtlMs = parsePositiveIntEnv(
    process.env["ANYPROJECTS_INTERACTIVE_IDLE_TTL_MS"],
  );
  const workerIdleSessionTtlMs = parsePositiveIntEnv(process.env["ANYPROJECTS_WORKER_IDLE_TTL_MS"]);

  const startupKeepAlive = setInterval(() => {}, 60_000);
  try {
    const handle = await startAnyProjectsServer({
      ...packagedVersion(),
      enableCaffeinate: true,
      enableTailscale: true,
      pushRelayUrl: resolveCliPushRelayUrl(process.env),
      ...(args.host !== undefined ? { host: args.host } : {}),
      ...(args.port !== undefined
        ? { port: args.port }
        : parsedEnvPort !== undefined
          ? { port: parsedEnvPort }
          : {}),
      ...(args.dataDir !== undefined
        ? { dataDir: args.dataDir }
        : process.env["ANYPROJECTS_DATA_DIR"] !== undefined
          ? { dataDir: process.env["ANYPROJECTS_DATA_DIR"] }
          : {}),
      ...(args.scanThreadMarkersOnStartup !== undefined
        ? { scanThreadMarkersOnStartup: args.scanThreadMarkersOnStartup }
        : {}),
      ...(maxIdleSessions !== undefined ? { maxIdleSessions } : {}),
      ...(interactiveIdleSessionTtlMs !== undefined ? { interactiveIdleSessionTtlMs } : {}),
      ...(workerIdleSessionTtlMs !== undefined ? { workerIdleSessionTtlMs } : {}),
    });
    clearInterval(startupKeepAlive);

    process.stdout.write(
      `[anyprojects] listening on ${handle.baseWsUrl} (epoch=${handle.epoch}, safeMode=${handle.recoveryReport.safeMode.active})\n`,
    );

    const onSignal = (signal: NodeJS.Signals) => {
      process.stdout.write(`[anyprojects] received ${signal}, shutting down...\n`);
      void handle.shutdown(signal).finally(() => {
        process.exit(0);
      });
    };

    process.once("SIGINT", () => onSignal("SIGINT"));
    process.once("SIGTERM", () => onSignal("SIGTERM"));
  } catch (err) {
    clearInterval(startupKeepAlive);
    if (err instanceof ServerAlreadyRunningError) {
      process.stderr.write(`[anyprojects] ${err.message}\n`);
      process.exit(1);
    }
    process.stderr.write(
      `[anyprojects] fatal startup error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
    );
    process.exit(1);
  }
}

void main();
