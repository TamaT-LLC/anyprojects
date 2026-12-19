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
  const usesElectronAsNode =
    options.nodeExecPath === undefined &&
    (typeof process.versions.electron === "string" ||
      process.env[ELECTRON_RUN_AS_NODE_ENV] === "1");

  return {
    name: ANYPROJECTS_MCP_SERVER_NAME,
    command: options.nodeExecPath ?? process.execPath,
    args: [cliPath],
    env: {
      [CONTROL_SOCKET_ENV]: controlSockPath,
      [CAPABILITY_TOKEN_ENV]: capabilityToken,
      ...(usesElectronAsNode ? { [ELECTRON_RUN_AS_NODE_ENV]: "1" } : {}),
    },
  };
}
