import type {
  CancelSemantics,
  EngineCaps,
  EngineId,
  ModelSwitchMode,
  SystemPromptMode,
} from "@anyprojects/contracts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function hasKey(obj: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== false;
}

export function deriveEngineCaps(
  engine: EngineId,
  initResultRaw: unknown,
): EngineCaps {
  const result = asRecord(initResultRaw);
  const protocolVersion =
    typeof result["protocolVersion"] === "number" ? result["protocolVersion"] : 1;

  const agentInfo = asRecord(result["agentInfo"]);
  const topMeta = asRecord(result[" _meta"] ?? result["_meta"]);
  const agentCaps = asRecord(result["agentCapabilities"]);
  const agentMeta = asRecord(agentCaps["_meta"]);

  const sessionCaps = {
    ...asRecord(agentCaps["session_capabilities"]),
    ...asRecord(agentCaps["sessionCapabilities"]),
  };
  const mcpCaps = {
    ...asRecord(agentCaps["mcp_capabilities"]),
    ...asRecord(agentCaps["mcpCapabilities"]),
  };

  const agentName =
    typeof agentInfo["name"] === "string"
      ? agentInfo["name"]
      : engine;
  const agentVersion =
    typeof agentInfo["version"] === "string"
      ? agentInfo["version"]
      : typeof topMeta["agentVersion"] === "string"
        ? topMeta["agentVersion"]
        : "unknown";

  // System prompt capability detection across standard & vendor metadata
  const sysPromptCap = asRecord(sessionCaps["systemPrompt"]);
  const sysPromptMode = asRecord(sysPromptCap["mode"]);
  const agyMeta = asRecord(agentMeta["antigravity"]);
  const agySysPrompt = asRecord(agyMeta["systemPrompt"]);

  let systemPrompt: SystemPromptMode = "none";
  if (agySysPrompt["append"] === true || hasKey(sysPromptMode, "append")) {
    systemPrompt = "append";
  } else if (hasKey(sysPromptMode, "override")) {
    systemPrompt = "override";
  }

  const load =
    agentCaps["loadSession"] === true ||
    agentCaps["load_session"] === true ||
    hasKey(sessionCaps, "load");

  const resume = hasKey(sessionCaps, "resume");
  const fork = hasKey(sessionCaps, "fork");
  const additionalDirs =
    hasKey(sessionCaps, "additionalDirectories") ||
    hasKey(sessionCaps, "additional_directories");

  const steeringMeta = asRecord(topMeta["steering"]);
  const claudeCodeMeta = asRecord(agentMeta["claudeCode"]);

  const midTurnInject = steeringMeta["supported"] === true;
  const promptQueueing = claudeCodeMeta["promptQueueing"] === true;

  const cancelSemantics: CancelSemantics =
    topMeta["cancelRewind"] === true ? "rewind" : "keep";

  const modelSwitch: ModelSwitchMode =
    engine === "grok" ? "spawn-arg" : "runtime";

  return {
    engine,
    protocolVersion,
    agentName,
    agentVersion,
    systemPrompt,
    fork,
    resume,
    load,
    additionalDirs,
    mcp: {
      stdio: true,
      http: mcpCaps["http"] === true,
      sse: mcpCaps["sse"] === true,
    },
    midTurnInject,
    promptQueueing,
    cancelSemantics,
    modelSwitch,
  };
}
