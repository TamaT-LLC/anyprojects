export type EngineId = "claude" | "codex" | "antigravity" | "grok";

export const ALL_ENGINE_IDS: readonly EngineId[] = [
  "claude",
  "codex",
  "antigravity",
  "grok",
] as const;

/** 候補の表示名と実際に ACP へ渡す ID。アカウント情報や設定の原文は含めない。 */
export interface ModelOption {
  readonly id: string;
  readonly label: string;
  readonly efforts?: readonly string[];
}

export interface EngineModels {
  readonly fetchFailed?: boolean;
  /**
   * サーバーが Worker の経路判定に使っている一覧なら `true`。省略時は選択肢の表示だけに使う。
   * 途中で切れた一覧や、稼働中の会話から補った一覧には付けない。
   */
  readonly routingAuthoritative?: boolean;
  readonly defaultModel?: string | null;
  readonly models: readonly ModelOption[];
  readonly efforts?: readonly string[];
}

export type ModelCatalog = Readonly<Partial<Record<EngineId, EngineModels>>>;

export type SlashCommandKind = "command" | "skill";
export type SlashCommandSource = "session" | "project" | "user" | "builtin";

/** 候補の表示名と実際にプロンプトへ挿入するトリガー。ファイルパスや設定の原文は含めない。 */
export interface EngineCommandOption {
  readonly name: string;
  readonly trigger?: string;
  readonly kind: SlashCommandKind;
  readonly source: SlashCommandSource;
  readonly description: string;
  readonly argumentHint?: string;
}

export interface EngineCommands {
  readonly commands: readonly EngineCommandOption[];
}

export type CommandCatalog = Readonly<Partial<Record<EngineId, EngineCommands>>>;

export type SystemPromptMode = "append" | "override" | "none";
export type CancelSemantics = "keep" | "rewind";
export type ModelSwitchMode = "runtime" | "spawn-arg";

export type EngineErrorKind =
  | "QuotaExceededError"
  | "AuthExpiredError"
  | "ProcessCrashedError"
  | "TimeoutError"
  | "LocalFolderUnavailableError"
  | "UnknownEngineError";

export interface EngineCaps {
  readonly promptCapabilities?: {
    readonly image: boolean;
    readonly embeddedContext: boolean;
    readonly audio: boolean;
  };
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
  readonly supportsQuotaStatus?: boolean;
}
