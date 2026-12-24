import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ANYPROJECTS_MCP_SERVER_NAME } from "./mcp-catalog.js";

export const CAPABILITY_TOKEN_ENV = "ANYPROJECTS_CAP_TOKEN";
export const CONTROL_SOCKET_ENV = "ANYPROJECTS_CONTROL_SOCK";
export const ELECTRON_RUN_AS_NODE_ENV = "ELECTRON_RUN_AS_NODE";

export interface ResolveMcpBridgeLaunchSpecOptions {
  readonly controlSockPath: string;
  readonly capabilityToken: string;
  readonly cliPath?: string;
  readonly nodeExecPath?: string;
}

export interface McpBridgeLaunchSpec {
  readonly name: typeof ANYPROJECTS_MCP_SERVER_NAME;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

const modulePath = fileURLToPath(import.meta.url);
const moduleDir = path.dirname(modulePath);
const preferJs = modulePath.endsWith(".js") || modulePath.endsWith(".mjs");
const defaultCliCandidates: readonly [string, string] = preferJs
  ? [path.join(moduleDir, "bridge-cli.js"), path.join(moduleDir, "bridge-cli.ts")]
  : [path.join(moduleDir, "bridge-cli.ts"), path.join(moduleDir, "bridge-cli.js")];

/**
 * Resolves the bridge CLI entry path, supporting both Node 24 native TypeScript
 * execution (`bridge-cli.ts`) and compiled JavaScript builds (`bridge-cli.js`).
 */
export function resolveMcpBridgeCliPath(overridePath?: string): string {
  if (overridePath !== undefined) {
    if (!existsSync(overridePath)) {
      throw new Error(`MCP bridge CLI entry not found at "${overridePath}"`);
    }
    return overridePath;
  }

  const [preferredCandidate, fallbackCandidate] = defaultCliCandidates;
  if (existsSync(preferredCandidate)) {
    return preferredCandidate;
  }
  if (existsSync(fallbackCandidate)) {
    return fallbackCandidate;
  }

  throw new Error(
    `Unable to locate MCP bridge CLI entry in "${moduleDir}" (checked bridge-cli.ts and bridge-cli.js)`,
  );
}

export function resolveAskpassLaunchSpec() {
  const candidates = ["askpass-cli.js", "askpass-cli.ts"].map((name) => path.join(moduleDir, name));
  const cliPath = (preferJs ? candidates : candidates.reverse()).find((file) => existsSync(file));
  if (!cliPath) throw new Error("askpass_protocol_error");
  const node = findSystemNode(cliPath);
  return { command: node ?? process.execPath, cliPath, electron: !node };
}

// PATH が変わったら探索し直す。TS と JS では最低バージョンが異なる。
let cachedPath: string | undefined;
const nodes = new Map<number, string | null>();

function findSystemNode(cliPath: string): string | null {
  const searchPath = process.env.PATH ?? process.env.Path ?? "";
  if (cachedPath !== searchPath) {
    nodes.clear();
    cachedPath = searchPath;
  }
  const minimum = cliPath.endsWith(".ts") ? 24 : 22;
  const cached = nodes.get(minimum);
  if (cached !== undefined) return cached;
  for (const dir of new Set(searchPath.split(path.delimiter))) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
    if (!existsSync(candidate)) continue;
    const result = spawnSync(
      candidate,
      ["-e", 'process.stdout.write(process.version + "\\n" + process.execPath)'],
      {
        windowsHide: true,
        encoding: "utf8",
        timeout: 1500,
        killSignal: "SIGKILL",
      },
    );
    if (result.status !== 0) continue;
    const [version, binary] = result.stdout.trim().split(/\r?\n/);
    const major = Number(/^v?(\d+)\./.exec(version ?? "")?.[1]);
    if (major >= minimum) {
      // Worktree のバージョン指定で shim の選択が変わらないよう実体を固定する。
      const command = binary && path.isAbsolute(binary) ? binary : candidate;
      nodes.set(minimum, command);
      return command;
    }
  }
  nodes.set(minimum, null);
  return null;
}

/**
 * Produces an ACP-compatible stdio MCP server launch specification for `"anyprojects"`.
 * Authentication is bound strictly via environment variables (`ANYPROJECTS_CONTROL_SOCK`
 * and `ANYPROJECTS_CAP_TOKEN`) so agent-supplied tool arguments are never trusted for identity.
 */
export function resolveMcpBridgeLaunchSpec(
  options: ResolveMcpBridgeLaunchSpecOptions,
): McpBridgeLaunchSpec {
  const controlSockPath = options.controlSockPath.trim();
  if (controlSockPath.length === 0) {
    throw new Error("resolveMcpBridgeLaunchSpec requires a non-empty controlSockPath");
  }

  const capabilityToken = options.capabilityToken.trim();
  if (capabilityToken.length === 0) {
    throw new Error("resolveMcpBridgeLaunchSpec requires a non-empty capabilityToken");
  }

  const cliPath = resolveMcpBridgeCliPath(options.cliPath);
  const electron =
    options.nodeExecPath === undefined &&
    (typeof process.versions.electron === "string" ||
      process.env[ELECTRON_RUN_AS_NODE_ENV] === "1");

  const systemNode = electron ? findSystemNode(cliPath) : null;
  return {
    name: ANYPROJECTS_MCP_SERVER_NAME,
    command: options.nodeExecPath ?? systemNode ?? process.execPath,
    args: [cliPath],
    env: {
      [CONTROL_SOCKET_ENV]: controlSockPath,
      [CAPABILITY_TOKEN_ENV]: capabilityToken,
      ...(capabilityToken.includes(".") ? { ANYPROJECTS_MCP_TOKEN: capabilityToken } : {}),
      ...(electron && !systemNode ? { [ELECTRON_RUN_AS_NODE_ENV]: "1" } : {}),
    },
  };
}
