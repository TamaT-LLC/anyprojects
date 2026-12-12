import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EngineId } from "@anyprojects/contracts";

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

export function getDefaultEngineSpawnSpec(engine: EngineId): EngineSpawnSpec {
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
    case "antigravity":
      return {
        engine: "antigravity",
        command: "agy",
        args: ["acp", "--stdio", "--process-per-session"],
      };
    case "grok":
      return {
        engine: "grok",
        command: "grok",
        args: ["agent", "--no-leader", "stdio"],
      };
  }
}
