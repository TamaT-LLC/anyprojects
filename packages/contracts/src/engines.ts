export type EngineId = "claude" | "codex" | "antigravity" | "grok";

export const ALL_ENGINE_IDS: readonly EngineId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
] as const;

export type SystemPromptMode = "append" | "override" | "none";
export type CancelSemantics = "keep" | "rewind";
export type ModelSwitchMode = "runtime" | "spawn-arg";

export type EngineErrorKind =
  | "QuotaExceededError"
  | "AuthExpiredError"
  | "ProcessCrashedError"
  | "UnknownEngineError";

export interface EngineCaps {
  readonly engine: EngineId;
  readonly protocolVersion: number;
  readonly agentName: string;
  readonly agentVersion: string;
  readonly systemPrompt: SystemPromptMode;
  readonly fork: boolean;
  readonly resume: boolean;
  readonly load: boolean;
  readonly additionalDirs: boolean;
  readonly mcp: {
    readonly stdio: true;
    readonly http: boolean;
    readonly sse: boolean;
  };
  readonly midTurnInject: boolean;
  readonly promptQueueing: boolean;
  readonly cancelSemantics: CancelSemantics;
  readonly modelSwitch: ModelSwitchMode;
}
