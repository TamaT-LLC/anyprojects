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

export type ThreadRole = "coordinator" | "worker";

export type TurnStatus =
  | "requested"
  | "dispatched"
  | "streaming"
  | "completed"
  | "failed"
  | "interrupted";

export type WorkerFinishStatus = "done" | "blocked" | "needs_input";

export type IdempotencyClass = "idempotent" | "at-most-once";

export type MessageStatus = "streaming" | "complete" | "interrupted";

export interface MessageItem {
  readonly kind: "message";
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly role: "user" | "assistant" | "thought";
  readonly status: MessageStatus;
  readonly text: string;
}

export interface BtwChipItem {
  readonly kind: "btwChip";
  readonly id: string;
  readonly threadId: string;
  readonly workerThreadId: string;
  readonly title: string;
}

export type TimelineItem = MessageItem | BtwChipItem;

export type ProjectionOp =
  | { readonly op: "message.started"; readonly item: MessageItem }
  | { readonly op: "message.completed"; readonly id: string; readonly len: number }
  | { readonly op: "message.interrupted"; readonly id: string; readonly text: string }
  | { readonly op: "btw.spawned"; readonly chip: BtwChipItem };

export interface WorkspaceProjectionSnapshot {
  readonly projectId: string;
  readonly timeline: Readonly<Record<string, readonly string[]>>;
  readonly items: Readonly<Record<string, TimelineItem>>;
}

export type ServerFrame =
  | {
      readonly t: "snapshot";
      readonly epoch: string;
      readonly seq: number;
      readonly state: WorkspaceProjectionSnapshot;
    }
  | {
      readonly t: "delta";
      readonly prevSeq: number;
      readonly seq: number;
      readonly ops: readonly ProjectionOp[];
    }
  | {
      readonly t: "stream";
      readonly mid: string;
      readonly off: number;
      readonly text: string;
    }
  | {
      readonly t: "stream.reset";
      readonly mid: string;
      readonly text: string;
    }
  | {
      readonly t: "body";
      readonly mid: string;
      readonly text: string;
    };

export type ClientFrame =
  | {
      readonly t: "subscribe";
      readonly projectId: string;
      readonly epoch?: string;
      readonly lastSeq?: number;
      readonly liveThreads: readonly string[];
    }
  | {
      readonly t: "requestBody";
      readonly mid: string;
    };
