import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineId } from "@anyprojects/contracts";

import { resolveWindowsCommand } from "./windows-command.js";

export { resolveWindowsCommand };

export interface EngineSpawnOptions {
  readonly geminiDir?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly additionalDirs?: readonly string[];
}

export interface EngineSpawnSpec {
  readonly engine: EngineId;
  readonly command: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly args: readonly string[];
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RESOLVED_BIN_CACHE = new Map<string, string>();
const EMPTY_ARGS: readonly string[] = Object.freeze([]);
const DEFAULT_ANTIGRAVITY_ARGS: readonly string[] = Object.freeze([
  "acp",
  "--stdio",
  "--process-per-session",
]);
const DEFAULT_GROK_ARGS: readonly string[] = Object.freeze(["agent", "--no-leader", "stdio"]);

function resolveLocalOrPathBin(binName: string): string {
  if (process.platform === "win32") return binName;
  const cached = RESOLVED_BIN_CACHE.get(binName);
  if (cached !== undefined) {
    return cached;
  }
  const localBin = resolve(PACKAGE_ROOT, "node_modules", ".bin", binName);
  const resolved = existsSync(localBin) ? localBin : binName;
  RESOLVED_BIN_CACHE.set(binName, resolved);
  return resolved;
}

function normalizeNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildUnresolvedEngineSpawnSpec(
  engine: EngineId,
  options?: EngineSpawnOptions,
): EngineSpawnSpec {
  switch (engine) {
    case "claude":
      return {
        engine: "claude",
        command: resolveLocalOrPathBin("claude-agent-acp"),
        args: EMPTY_ARGS,
      };
    case "codex":
      return {
        engine: "codex",
        command: resolveLocalOrPathBin("codex-acp"),
        args: EMPTY_ARGS,
      };
    case "antigravity": {
      const profile = options?.geminiDir;
      if (!profile?.trim() && !options?.additionalDirs?.length) {
        return {
          engine: "antigravity",
          command: "agy",
          args: DEFAULT_ANTIGRAVITY_ARGS,
        };
      }
      const args: string[] = ["acp", "--stdio", "--process-per-session"];
      if (profile?.trim()) args.push("--gemini-dir", profile);
      for (const rawDir of options?.additionalDirs ?? []) {
        const dir = normalizeNonEmpty(rawDir);
        if (dir) {
          args.push("--add-dir", dir);
        }
      }
      return {
        engine: "antigravity",
        command: "agy",
        args,
      };
    }
    case "grok": {
      // Verified live CLI order: `grok agent --no-leader [-m <model>] [--reasoning-effort <effort>] stdio`.
      // Flags MUST appear before the `stdio` subcommand.
      const model = normalizeNonEmpty(options?.model);
      const effort = normalizeNonEmpty(options?.effort);
      if (!model && !effort) {
        return {
          engine: "grok",
          command: "grok",
          args: DEFAULT_GROK_ARGS,
        };
      }
      const args: string[] = ["agent", "--no-leader"];
      if (model) {
        args.push("-m", model);
      }
      if (effort) {
        args.push("--reasoning-effort", effort);
      }
      args.push("stdio");
      return {
        engine: "grok",
        command: "grok",
        args,
      };
    }
  }
}

export function getDefaultEngineSpawnSpec(engine: EngineId): EngineSpawnSpec {
  return buildEngineSpawnSpec(engine);
}

export function buildEngineSpawnSpec(
  engine: EngineId,
  options?: EngineSpawnOptions,
  env?: NodeJS.ProcessEnv,
): EngineSpawnSpec {
  return resolveEngineSpawnSpec(buildUnresolvedEngineSpawnSpec(engine, options), env);
}

export function resolveEngineSpawnSpec(
  spec: EngineSpawnSpec,
  env?: NodeJS.ProcessEnv,
): EngineSpawnSpec {
  if (process.platform !== "win32") return spec;
  const resolved = resolveWindowsCommand(spec.command, env);
  if (!resolved) throw new Error(`Executable not found: ${spec.command}`);
  return {
    ...spec,
    ...resolved,
    args: [...resolved.args, ...spec.args],
    ...(resolved.env ? { env: { ...spec.env, ...resolved.env } } : {}),
  };
}
