import type { ClientCommandPayload } from "./commands.js";
import type {
  BtwChipItem,
  MessageItem,
  Permission,
  Project,
  ProjectRepository,
  Thread,
  TimelineItem,
  ToolCallItem,
  Turn,
} from "./domain.js";

export type ProjectionOp =
  | { readonly op: "message.started"; readonly item: MessageItem }
  | { readonly op: "message.completed"; readonly id: string; readonly len: number }
  | { readonly op: "message.interrupted"; readonly id: string; readonly text: string }
  | { readonly op: "btw.spawned"; readonly chip: BtwChipItem }
  | {
      readonly op: "project.upserted";
      readonly project: Project;
      readonly repository?: ProjectRepository;
    }
  | { readonly op: "thread.upserted"; readonly thread: Thread }
  | { readonly op: "turn.upserted"; readonly turn: Turn }
  | { readonly op: "toolCall.upserted"; readonly item: ToolCallItem }
  | { readonly op: "permission.upserted"; readonly permission: Permission }
  | {
      readonly op: "safeMode.changed";
      readonly active: boolean;
      readonly reason?: string;
    };

export interface SafeModeState {
  readonly active: boolean;
  readonly reason?: string;
}

export interface WorkspaceProjectionSnapshot {
  readonly projectId: string;
  readonly projects: Readonly<Record<string, Project>>;
  readonly repositories: Readonly<Record<string, ProjectRepository>>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly permissions: Readonly<Record<string, Permission>>;
  readonly timeline: Readonly<Record<string, readonly string[]>>;
  readonly items: Readonly<Record<string, TimelineItem>>;
  readonly safeMode?: SafeModeState;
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
    }
  | {
      readonly t: "command.ack";
      readonly commandId: string;
      readonly seq: number;
      readonly ok: true;
    }
  | {
      readonly t: "command.error";
      readonly commandId: string;
      readonly code: string;
      readonly message: string;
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
    }
  | {
      readonly t: "command";
      readonly commandId: string;
      readonly payload: ClientCommandPayload;
    };
