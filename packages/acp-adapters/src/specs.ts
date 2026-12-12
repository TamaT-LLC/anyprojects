import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineId } from "@anyprojects/contracts";

export interface EngineSpawnOptions {
  readonly model?: string;
  readonly effort?: string;
  readonly additionalDirs?: readonly string[];
}

export interface EngineSpawnSpec {
  readonly engine: EngineId;
  readonly command: string;
  readonly args: readonly string[];
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function resolveLocalOrPathBin(binName: string): string {
  const localBin = resolve(PACKAGE_ROOT, "node_modules", ".bin", binName);
  if (existsSync(localBin)) {
    return localBin;
  }
  return binName;
}

function normalizeNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function buildEngineSpawnSpec(
  engine: EngineId,
  options?: EngineSpawnOptions,
): EngineSpawnSpec {
  switch (engine) {
    case "claude":
      return {
        engine: "claude",
        command: resolveLocalOrPathBin("claude-agent-acp"),
        args: [],
      };
    case "codex":
      return {
        engine: "codex",
        command: resolveLocalOrPathBin("codex-acp"),
        args: [],
      };
    case "antigravity": {
      const args: string[] = ["acp", "--stdio", "--process-per-session"];
      if (options?.additionalDirs) {
        for (const rawDir of options.additionalDirs) {
          const dir = normalizeNonEmpty(rawDir);
          if (dir) {
            args.push("--add-dir", dir);
          }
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
      const args: string[] = ["agent", "--no-leader"];
      const model = normalizeNonEmpty(options?.model);
      if (model) {
        args.push("-m", model);
      }
      const effort = normalizeNonEmpty(options?.effort);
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
