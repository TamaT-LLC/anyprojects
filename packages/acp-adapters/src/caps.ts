import type {
  CancelSemantics,
  EngineCaps,
  EngineId,
  ModelSwitchMode,
  SystemPromptMode,
} from "@anyprojects/contracts";

const EMPTY_RECORD: Readonly<Record<string, unknown>> = Object.freeze({});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : (EMPTY_RECORD as Record<string, unknown>);
}

function hasKey(obj: Record<string, unknown>, key: string): boolean {
  return obj[key] !== undefined && obj[key] !== false && Object.hasOwn(obj, key);
}

function mergeCamelOverSnake(snakeVal: unknown, camelVal: unknown): Record<string, unknown> {
  const snakeIsRec = isRecord(snakeVal);
  const camelIsRec = isRecord(camelVal);
  if (camelIsRec && !snakeIsRec) {
    return camelVal;
  }
  if (snakeIsRec && !camelIsRec) {
    return snakeVal;
  }
  if (snakeIsRec && camelIsRec) {
    return { ...snakeVal, ...camelVal };
  }
  return EMPTY_RECORD as Record<string, unknown>;
}

export function deriveEngineCaps(engine: EngineId, initResultRaw: unknown): EngineCaps {
  const result = asRecord(initResultRaw);
  const protocolVersion =
    typeof result["protocolVersion"] === "number" ? result["protocolVersion"] : 1;

  const agentInfo = asRecord(result["agentInfo"]);
  const topMeta = asRecord(result[" _meta"] ?? result["_meta"]);
  const agentCaps = asRecord(result["agentCapabilities"]);
  const agentMeta = asRecord(agentCaps["_meta"]);

  const sessionCaps = mergeCamelOverSnake(
    agentCaps["session_capabilities"],
    agentCaps["sessionCapabilities"],
  );
  const mcpCaps = mergeCamelOverSnake(agentCaps["mcp_capabilities"], agentCaps["mcpCapabilities"]);

  const agentName = typeof agentInfo["name"] === "string" ? agentInfo["name"] : engine;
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
    hasKey(sessionCaps, "additionalDirectories") || hasKey(sessionCaps, "additional_directories");

  const steeringMeta = asRecord(topMeta["steering"]);
  const claudeCodeMeta = asRecord(agentMeta["claudeCode"]);

  const midTurnInject = steeringMeta["supported"] === true;
  const promptQueueing = claudeCodeMeta["promptQueueing"] === true;

  const cancelSemantics: CancelSemantics = topMeta["cancelRewind"] === true ? "rewind" : "keep";

  const modelSwitch: ModelSwitchMode = engine === "grok" ? "spawn-arg" : "runtime";
  const supportsQuotaStatus = hasKey(agentCaps, "quota");

  const prompt = mergeCamelOverSnake(
    agentCaps["prompt_capabilities"],
    agentCaps["promptCapabilities"],
  );
  return {
    engine,
    promptCapabilities: {
      image: prompt["image"] === true,
      embeddedContext: (prompt["embeddedContext"] ?? prompt["embedded_context"]) === true,
      audio: prompt["audio"] === true,
    },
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
    ...(supportsQuotaStatus ? { supportsQuotaStatus: true } : {}),
  };
}
