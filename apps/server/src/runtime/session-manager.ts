import { existsSync } from "node:fs";
import { ulid } from "ulid";
import {
  AcpEngineError,
  AcpSessionClient,
  type AcpProcessSpawner,
  type AcpSessionEvent,
  type EngineSpawnSpec,
} from "@anyprojects/acp-adapters";
import type { EngineId, OutboxEffect } from "@anyprojects/contracts";
import {
  spawnWithShim,
  type ShimmedProcess,
} from "@anyprojects/mcp-bridge";
import type { JournalDb } from "../db/journal-db.js";
import type { MainDb } from "../db/main-db.js";
import type { GitCheckpointService } from "../git/checkpoint.js";
import type { WsGateway } from "../ws/gateway.js";
import type { CommandQueue, ExecutedCommandResult } from "./command-queue.js";

const BLOB_INLINE_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;

interface SessionHandle {
  readonly threadId: string;
  readonly engine: EngineId;
  readonly cwd: string;
  readonly client: AcpSessionClient;
  readonly engineSessionId: string;
  readonly generation: number;
  shimmed: ShimmedProcess | null;
  initialized: boolean;
  acpSessionId: string | null;
  unsubscribeEvents: (() => void) | null;
  unsubscribeExit: (() => void) | null;
}

interface ActiveMessageBuffer {
  readonly messageId: string;
  readonly role: "assistant" | "thought";
  text: string;
}

interface ActiveTurnContext {
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly outboxId: string;
  cancelled: boolean;
  finished: boolean;
  activeMessage: ActiveMessageBuffer | null;
  readonly toolCallIdMap: Map<string, string>;
  eventChain: Promise<void>;
  completionPromise: Promise<void> | null;
}

interface PendingPermissionRoute {
  readonly permissionId: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly acpRequestId: string;
}

export interface SessionManagerOptions {
  readonly mainDb: MainDb;
  readonly journalDb: JournalDb;
  readonly commandQueue: CommandQueue;
  readonly wsGateway: WsGateway;
  readonly gitCheckpoint: GitCheckpointService;
  readonly shimPath?: string;
  /** Optional per-engine spawn spec overrides (useful for mock ACP integration tests). */
  readonly engineSpecs?: Partial<Record<EngineId, EngineSpawnSpec>>;
  /** Optional custom spawner factory; defaults to native `spawnWithShim`. */
  readonly createSpawner?: (threadId: string, engine: EngineId) => AcpProcessSpawner;
  /** Extra environment variables injected into spawned ACP processes. */
  readonly env?: NodeJS.ProcessEnv;
  readonly promptTimeoutMs?: number;
  readonly initTimeoutMs?: number;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

function summarizeInput(title: string, rawInput: unknown): string {
  if (rawInput === undefined || rawInput === null) {
    return title;
  }
  try {
    const json = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    const trimmed = json.length > 500 ? `${json.slice(0, 500)}…` : json;
    return title ? `${title}: ${trimmed}` : trimmed;
  } catch {
    return title || "tool_call";
  }
}

export class SessionManager {
  private readonly mainDb: MainDb;
  private readonly journalDb: JournalDb;
  private readonly commandQueue: CommandQueue;
  private readonly wsGateway: WsGateway;
  private readonly gitCheckpoint: GitCheckpointService;
  private readonly shimPath: string | undefined;
  private readonly engineSpecs: Partial<Record<EngineId, EngineSpawnSpec>>;
  private readonly createSpawnerOverride:
    | ((threadId: string, engine: EngineId) => AcpProcessSpawner)
    | undefined;
  private readonly extraEnv: NodeJS.ProcessEnv | undefined;
  private readonly promptTimeoutMs: number;
  private readonly initTimeoutMs: number;
  private readonly now: () => number;
  private readonly nextId: () => string;

  private readonly sessions = new Map<string, SessionHandle>();
  private readonly activeTurns = new Map<string, ActiveTurnContext>();
  private readonly pendingPermissions = new Map<string, PendingPermissionRoute>();
  private readonly unsubscribeQueue: () => void;
  private shuttingDown = false;
  private abortedForCrashTest = false;

  constructor(options: SessionManagerOptions) {
    this.mainDb = options.mainDb;
    this.journalDb = options.journalDb;
    this.commandQueue = options.commandQueue;
    this.wsGateway = options.wsGateway;
    this.gitCheckpoint = options.gitCheckpoint;
    this.shimPath = options.shimPath;
    this.engineSpecs = options.engineSpecs ?? {};
    this.createSpawnerOverride = options.createSpawner;
    this.extraEnv = options.env;
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
    this.initTimeoutMs = options.initTimeoutMs ?? DEFAULT_INIT_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.nextId = options.nextId ?? (() => ulid());

    this.unsubscribeQueue = this.commandQueue.onCommitted((result) => {
      this.handleCommittedCommand(result);
    });
  }

  getActiveTurnCount(): number {
    return this.activeTurns.size;
  }

  getActiveSessionEngines(): ReadonlyMap<string, EngineId> {
    const out = new Map<string, EngineId>();
    for (const [threadId, handle] of this.sessions.entries()) {
      out.set(threadId, handle.engine);
    }
    return out;
  }

  /**
   * Executes Graceful Shutdown steps 1–4 (docs/02-backend-and-data-spec.md §1.4):
   * 1. Reject new external commands.
   * 2. Send `session/cancel` to all active ACP sessions (auto-cancelling pending permissions).
   * 3. Flush `journal.db` and record `InterruptTurn` / `MessageInterrupted` for active turns.
   * 4. Terminate shimmed process groups and close lifeline pipes.
   */
  async gracefulShutdown(): Promise<void> {
    if (this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;

    // Step 1: Reject new external commands
    this.commandQueue.setRejectingExternalCommands(true);

    // Step 2: Send session/cancel + auto-cancel all pending permissions on every active session
    const cancelPromises: Promise<void>[] = [];
    for (const handle of this.sessions.values()) {
      cancelPromises.push(
        handle.client.cancel().catch(() => {
          // ignore transport errors during shutdown
        }),
      );
    }
    await Promise.all(cancelPromises);

    // Step 3: Final flush of journal.db and record InterruptTurn for any still-running turns
    this.journalDb.flushNow();
    const journalByTurn = new Map<string, Array<{ messageId: string; text: string }>>();
    for (const row of this.journalDb.listAll()) {
      const list = journalByTurn.get(row.turnId) ?? [];
      list.push({ messageId: row.messageId, text: row.text });
      journalByTurn.set(row.turnId, list);
    }

    for (const turnCtx of [...this.activeTurns.values()]) {
      turnCtx.cancelled = true;
      const inflight = journalByTurn.get(turnCtx.turnId) ?? [];
      if (
        turnCtx.activeMessage &&
        !inflight.some((m) => m.messageId === turnCtx.activeMessage?.messageId)
      ) {
        inflight.push({
          messageId: turnCtx.activeMessage.messageId,
          text: turnCtx.activeMessage.text,
        });
      }

      const currentTurn = this.commandQueue.getState().turns[turnCtx.turnId];
      if (
        currentTurn &&
        (currentTurn.status === "requested" ||
          currentTurn.status === "dispatched" ||
          currentTurn.status === "streaming")
      ) {
        try {
          await this.commandQueue.enqueue({
            source: "shutdown",
            command: {
              type: "InterruptTurn",
              projectId: turnCtx.projectId,
              threadId: turnCtx.threadId,
              turnId: turnCtx.turnId,
              reason: "graceful_shutdown",
              inflightMessages: inflight,
            },
          });
        } catch {
          // Turn may have just finished concurrently
        }
      }
      this.journalDb.deleteByTurn(turnCtx.turnId);
    }
    this.activeTurns.clear();
    this.pendingPermissions.clear();

    // Step 4: Stop all process groups & close lifeline pipes
    await this.closeAllSessions();
    this.unsubscribeQueue();
  }

  /**
   * Abruptly kills all spawned ACP sessions WITHOUT cancelling turns or flushing journal.db.
   * Used exclusively by integration tests simulating SIGKILL / daemon crash recovery.
   */
  async abortAllSessionsForTest(): Promise<void> {
    this.shuttingDown = true;
    this.abortedForCrashTest = true;
    this.unsubscribeQueue();
    for (const turnCtx of this.activeTurns.values()) {
      turnCtx.cancelled = true;
    }
    this.activeTurns.clear();
    this.pendingPermissions.clear();

    const stopPromises: Promise<void>[] = [];
    for (const handle of this.sessions.values()) {
      if (handle.unsubscribeEvents) {
        handle.unsubscribeEvents();
      }
      if (handle.unsubscribeExit) {
        handle.unsubscribeExit();
      }
      if (handle.shimmed) {
        stopPromises.push(
          handle.shimmed.stop(1_000).then(() => undefined).catch(() => undefined),
        );
      } else {
        stopPromises.push(
          handle.client.close({ timeoutMs: 500 }).catch(() => undefined),
        );
      }
    }
    this.sessions.clear();
    await Promise.all(stopPromises);
  }

  private async closeAllSessions(): Promise<void> {
    const handles = [...this.sessions.values()];
    this.sessions.clear();

    await Promise.all(
      handles.map(async (handle) => {
        if (handle.unsubscribeEvents) {
          handle.unsubscribeEvents();
        }
        if (handle.unsubscribeExit) {
          handle.unsubscribeExit();
        }
        try {
          await handle.client.close({ timeoutMs: 2_000 });
        } catch {
          // ignore
        }
        if (handle.shimmed) {
          try {
            await handle.shimmed.stop(2_000);
          } catch {
            // ignore
          }
          this.mainDb.deleteProcess(handle.shimmed.pid);
        }
      }),
    );
  }

  private handleCommittedCommand(result: ExecutedCommandResult): void {
    if (this.shuttingDown) {
      return;
    }

    // Dispatch any newly enqueued START_TURN effects (strictly at-most-once)
    for (const effect of result.outboxEffects) {
      if (effect.effectType === "START_TURN") {
        this.startTurnExecution(effect);
      }
    }

    for (const event of result.events) {
      if (event.eventType === "PermissionResolved") {
        const route = this.pendingPermissions.get(event.payload.permissionId);
        if (route) {
          this.pendingPermissions.delete(event.payload.permissionId);
          const session = this.sessions.get(route.threadId);
          if (session) {
            session.client.resolvePermission(route.acpRequestId, {
              decision: event.payload.decision,
            });
          }
        }
      } else if (
        event.eventType === "TurnInterrupted" &&
        result.command.type === "CancelTurn"
      ) {
        const turnCtx = this.activeTurns.get(event.payload.threadId);
        if (turnCtx && turnCtx.turnId === event.payload.turnId) {
          turnCtx.cancelled = true;
          this.journalDb.deleteByTurn(turnCtx.turnId);
          this.clearPendingPermissionsForTurn(turnCtx.turnId);
          const session = this.sessions.get(turnCtx.threadId);
          if (session) {
            void session.client.cancel().catch(() => undefined);
          }
        }
      } else if (event.eventType === "ThreadEngineSwitched") {
        const existing = this.sessions.get(event.payload.threadId);
        if (existing && existing.engine !== event.payload.engine) {
          this.sessions.delete(event.payload.threadId);
          void this.disposeSessionHandle(existing);
        }
      }
    }
  }

  private clearPendingPermissionsForTurn(turnId: string): void {
    for (const [permId, route] of this.pendingPermissions.entries()) {
      if (route.turnId === turnId) {
        this.pendingPermissions.delete(permId);
      }
    }
  }

  private async disposeSessionHandle(handle: SessionHandle): Promise<void> {
    if (handle.unsubscribeEvents) {
      handle.unsubscribeEvents();
    }
    if (handle.unsubscribeExit) {
      handle.unsubscribeExit();
    }
    try {
      await handle.client.close({ timeoutMs: 2_000 });
    } catch {
      // ignore
    }
    if (handle.shimmed) {
      try {
        await handle.shimmed.stop(2_000);
      } catch {
        // ignore
      }
      this.mainDb.deleteProcess(handle.shimmed.pid);
    }
  }

  private startTurnExecution(
    effect: Extract<OutboxEffect, { effectType: "START_TURN" }>,
  ): void {
    const { threadId, turnId, text } = effect.payload;
    const projectId = effect.projectId;

    this.mainDb.updateOutboxStatus(effect.id, "processing", null, this.now());

    const turnCtx: ActiveTurnContext = {
      projectId,
      threadId,
      turnId,
      outboxId: effect.id,
      cancelled: false,
      finished: false,
      activeMessage: null,
      toolCallIdMap: new Map(),
      eventChain: Promise.resolve(),
      completionPromise: null,
    };

    this.activeTurns.set(threadId, turnCtx);
    turnCtx.completionPromise = this.runTurn(turnCtx, text).finally(() => {
      turnCtx.finished = true;
      if (this.activeTurns.get(threadId) === turnCtx) {
        this.activeTurns.delete(threadId);
      }
      this.clearPendingPermissionsForTurn(turnId);
    });
  }

  private async runTurn(turnCtx: ActiveTurnContext, promptText: string): Promise<void> {
    const { projectId, threadId, turnId, outboxId } = turnCtx;

    try {
      const state = this.commandQueue.getState();
      const thread = state.threads[threadId];
      if (!thread) {
        throw new Error(`Thread ${threadId} not found`);
      }

      const repo = Object.values(state.repositories).find(
        (r) => r.projectId === projectId && r.isPrimary,
      );
      const cwd = repo && existsSync(repo.rootPath) ? repo.rootPath : process.cwd();

      // Pre-turn invisible Git checkpoint (non-fatal if directory is not a git repo)
      let startCheckpointRef: string | null = null;
      if (repo && existsSync(repo.rootPath)) {
        try {
          const cp = await this.gitCheckpoint.createCheckpoint({
            repoId: repo.id,
            worktreePath: repo.rootPath,
            threadId,
            turnId: `${turnId}-start`,
            message: `anyprojects turn start thread=${threadId} turn=${turnId}`,
          });
          startCheckpointRef = cp.refName;
        } catch {
          startCheckpointRef = null;
        }
      }

      if (turnCtx.cancelled || this.shuttingDown) {
        this.mainDb.updateOutboxStatus(outboxId, "abandoned", "cancelled_before_dispatch", this.now());
        return;
      }

      const session = await this.ensureSession(threadId, thread.preferredEngine, cwd);

      if (turnCtx.cancelled || this.shuttingDown) {
        this.mainDb.updateOutboxStatus(outboxId, "abandoned", "cancelled_before_dispatch", this.now());
        return;
      }

      // Transition Turn: requested -> dispatched
      await this.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId,
          threadId,
          turnId,
          engineSessionId: session.engineSessionId,
          startCheckpointRef,
        },
      });

      // Execute ACP session/prompt (streaming events are handled via handleAcpEvent)
      await session.client.prompt({
        prompt: promptText,
        timeoutMs: this.promptTimeoutMs,
      });

      // Wait for all queued stream / tool / permission event commits to settle
      await turnCtx.eventChain;

      if (this.abortedForCrashTest) {
        return;
      }

      if (turnCtx.cancelled || this.shuttingDown) {
        this.journalDb.deleteByTurn(turnId);
        this.mainDb.updateOutboxStatus(outboxId, "done", null, this.now());
        return;
      }

      // Complete any active streaming message (Invariant I3 & I5)
      if (turnCtx.activeMessage) {
        const finalMsg = turnCtx.activeMessage;
        turnCtx.activeMessage = null;
        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "CompleteMessage",
            projectId,
            threadId,
            turnId,
            messageId: finalMsg.messageId,
            text: finalMsg.text,
          },
        });
        this.journalDb.deleteMessage(finalMsg.messageId);
      }

      // Post-turn invisible Git checkpoint -> refs/anyprojects/checkpoints/<threadId>/<turnId>
      let endCheckpointRef: string | null = null;
      if (repo && existsSync(repo.rootPath)) {
        try {
          const cp = await this.gitCheckpoint.createCheckpoint({
            repoId: repo.id,
            worktreePath: repo.rootPath,
            threadId,
            turnId,
            message: `anyprojects turn end thread=${threadId} turn=${turnId}`,
          });
          endCheckpointRef = cp.refName;
        } catch {
          endCheckpointRef = null;
        }
      }

      await this.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId,
          threadId,
          turnId,
          endCheckpointRef,
        },
      });

      this.journalDb.deleteByTurn(turnId);
      this.mainDb.updateOutboxStatus(outboxId, "done", null, this.now());
    } catch (err) {
      await turnCtx.eventChain.catch(() => undefined);

      if (this.abortedForCrashTest) {
        return;
      }

      if (turnCtx.cancelled || this.shuttingDown) {
        this.journalDb.deleteByTurn(turnId);
        this.mainDb.updateOutboxStatus(outboxId, "done", null, this.now());
        return;
      }

      const errorKind =
        err instanceof AcpEngineError ? err.kind : "UnknownEngineError";
      const errorDetail = err instanceof Error ? err.message : String(err);

      const currentTurn = this.commandQueue.getState().turns[turnId];
      if (
        currentTurn &&
        (currentTurn.status === "requested" ||
          currentTurn.status === "dispatched" ||
          currentTurn.status === "streaming")
      ) {
        try {
          await this.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "FailTurn",
              projectId,
              threadId,
              turnId,
              errorKind,
              errorDetail,
            },
          });
        } catch {
          // Ignore if turn was concurrently transitioned
        }
      }

      this.journalDb.deleteByTurn(turnId);
      this.mainDb.updateOutboxStatus(outboxId, "failed", errorDetail, this.now());
    }
  }

  private async ensureSession(
    threadId: string,
    engine: EngineId,
    cwd: string,
  ): Promise<SessionHandle> {
    const existing = this.sessions.get(threadId);
    if (existing && existing.engine === engine && !existing.client.isClosed()) {
      return existing;
    }

    if (existing) {
      this.sessions.delete(threadId);
      await this.disposeSessionHandle(existing);
    }

    const genRow = this.mainDb.reader
      .prepare(
        `SELECT COALESCE(MAX(generation), 0) AS max_gen FROM engine_sessions WHERE thread_id = ?`,
      )
      .get(threadId) as { max_gen: number } | undefined;
    const generation = (genRow?.max_gen ?? 0) + 1;
    const engineSessionId = this.nextId();

    let shimmedRef: ShimmedProcess | null = null;
    const spawner: AcpProcessSpawner = this.createSpawnerOverride
      ? this.createSpawnerOverride(threadId, engine)
      : (spec, env, spawnCwd) => {
          const shimmed = spawnWithShim({
            command: spec.command,
            args: spec.args,
            cwd: spawnCwd,
            env,
            threadId,
            ...(this.shimPath !== undefined ? { shimPath: this.shimPath } : {}),
          });
          shimmedRef = shimmed;
          this.mainDb.recordProcess({
            pid: shimmed.pid,
            pgid: shimmed.pgid,
            startTime: shimmed.startTime,
            threadId,
            engine,
            recordedAt: this.now(),
          });
          void shimmed.exited.then(() => {
            if (!this.shuttingDown) {
              this.mainDb.deleteProcess(shimmed.pid);
            }
          });
          return shimmed.child;
        };

    const specOverride = this.engineSpecs[engine];
    const client = new AcpSessionClient({
      engine,
      cwd,
      spawner,
      defaultRequestTimeoutMs: this.initTimeoutMs,
      ...(specOverride !== undefined ? { spec: specOverride } : {}),
      ...(this.extraEnv !== undefined ? { env: this.extraEnv } : {}),
    });

    const handle: SessionHandle = {
      threadId,
      engine,
      cwd,
      client,
      engineSessionId,
      generation,
      shimmed: null,
      initialized: false,
      acpSessionId: null,
      unsubscribeEvents: null,
      unsubscribeExit: null,
    };

    handle.unsubscribeEvents = client.onEvent((event) => {
      const turnCtx = this.activeTurns.get(threadId);
      if (!turnCtx || turnCtx.cancelled || turnCtx.finished) {
        return;
      }
      turnCtx.eventChain = turnCtx.eventChain
        .then(() => this.handleAcpEvent(turnCtx, handle, event))
        .catch(() => undefined);
    });

    handle.unsubscribeExit = client.onExit(() => {
      if (this.sessions.get(threadId) === handle) {
        this.sessions.delete(threadId);
      }
      if (!this.shuttingDown) {
        try {
          this.mainDb.writer
            .prepare(
              `UPDATE engine_sessions SET status = 'crashed' WHERE id = ? AND status = 'active'`,
            )
            .run(engineSessionId);
        } catch {
          // ignore if DB closed
        }
      }
    });

    this.sessions.set(threadId, handle);

    try {
      const initRes = await client.initialize({ timeoutMs: this.initTimeoutMs });
      handle.shimmed = shimmedRef;
      const newSessRes = await client.newSession({
        cwd,
        timeoutMs: this.initTimeoutMs,
      });
      handle.initialized = true;
      handle.acpSessionId = newSessRes.sessionId;

      this.mainDb.writer.transaction(() => {
        this.mainDb.writer
          .prepare(
            `UPDATE engine_sessions SET status = 'superseded' WHERE thread_id = ? AND status = 'active'`,
          )
          .run(threadId);
        this.mainDb.writer
          .prepare(
            `INSERT INTO engine_sessions
               (id, thread_id, engine, acp_session_id, generation, synced_through_seq, cli_version, status, created_at)
             VALUES (?, ?, ?, ?, ?, 0, ?, 'active', ?)`,
          )
          .run(
            engineSessionId,
            threadId,
            engine,
            newSessRes.sessionId,
            generation,
            initRes.caps.agentVersion || "unknown",
            this.now(),
          );
      })();

      return handle;
    } catch (err) {
      if (this.sessions.get(threadId) === handle) {
        this.sessions.delete(threadId);
      }
      handle.shimmed = shimmedRef;
      await this.disposeSessionHandle(handle);
      throw err;
    }
  }

  private async handleAcpEvent(
    turnCtx: ActiveTurnContext,
    session: SessionHandle,
    event: AcpSessionEvent,
  ): Promise<void> {
    if (turnCtx.cancelled || this.shuttingDown) {
      return;
    }

    const { projectId, threadId, turnId } = turnCtx;

    switch (event.type) {
      case "TextDelta":
      case "ThoughtDelta": {
        if (event.text.length === 0) {
          return;
        }
        const role = event.type === "TextDelta" ? "assistant" : "thought";

        // If transitioning between thought and assistant text, close the previous message cleanly
        if (turnCtx.activeMessage && turnCtx.activeMessage.role !== role) {
          const prev = turnCtx.activeMessage;
          turnCtx.activeMessage = null;
          await this.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "CompleteMessage",
              projectId,
              threadId,
              turnId,
              messageId: prev.messageId,
              text: prev.text,
            },
          });
          this.journalDb.deleteMessage(prev.messageId);
        }

        if (!turnCtx.activeMessage) {
          const messageId = this.nextId();
          // Invariant I1: Commit & broadcast `message.started` BEFORE any stream frame
          await this.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "StartMessage",
              projectId,
              threadId,
              turnId,
              messageId,
              role,
            },
          });
          turnCtx.activeMessage = { messageId, role, text: "" };
        }

        const active = turnCtx.activeMessage;
        active.text += event.text;

        // Ephemeral stream push (Invariants I2 & I4)
        this.wsGateway.appendStreamDelta(
          active.messageId,
          projectId,
          threadId,
          event.text,
        );

        // Journal 250-500ms throttled UPSERT
        this.journalDb.recordInflight({
          messageId: active.messageId,
          threadId,
          turnId,
          text: active.text,
        });
        break;
      }

      case "ToolCallStarted": {
        const toolCallId = this.nextId();
        turnCtx.toolCallIdMap.set(event.toolCallId, toolCallId);
        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallStarted",
            projectId,
            threadId,
            turnId,
            toolCallId,
            acpToolCallId: event.toolCallId,
            toolName: event.toolName,
            toolKind: event.toolKind,
            inputSummary: summarizeInput(event.title, event.rawInput),
          },
        });
        break;
      }

      case "ToolCallCompleted": {
        let toolCallId = turnCtx.toolCallIdMap.get(event.toolCallId);
        if (!toolCallId) {
          toolCallId = this.nextId();
          turnCtx.toolCallIdMap.set(event.toolCallId, toolCallId);
          await this.commandQueue.enqueue({
            source: "runtime",
            command: {
              type: "RecordToolCallStarted",
              projectId,
              threadId,
              turnId,
              toolCallId,
              acpToolCallId: event.toolCallId,
              toolName: event.toolName ?? "tool",
              toolKind: event.toolKind ?? "other",
              inputSummary: event.title ?? event.toolName ?? "tool",
            },
          });
        }

        let outputBlobSha256: string | null = null;
        const outputPayload = event.rawOutput ?? event.content;
        if (outputPayload !== undefined) {
          const serialized =
            typeof outputPayload === "string"
              ? outputPayload
              : JSON.stringify(outputPayload);
          if (Buffer.byteLength(serialized, "utf8") > BLOB_INLINE_THRESHOLD_BYTES) {
            outputBlobSha256 = this.mainDb.putBlob(
              serialized,
              "application/json",
              this.now(),
            ).sha256;
          }
        }

        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordToolCallCompleted",
            projectId,
            threadId,
            turnId,
            toolCallId,
            status: event.status,
            outputBlobSha256,
          },
        });
        break;
      }

      case "PermissionRequested": {
        const permissionId = this.nextId();
        this.pendingPermissions.set(permissionId, {
          permissionId,
          threadId,
          turnId,
          acpRequestId: event.requestId,
        });
        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RequestPermission",
            projectId,
            threadId,
            turnId,
            permissionId,
            engineGeneration: session.generation,
            acpRequestId: event.requestId,
            toolName: event.toolName,
            toolKind: event.toolKind,
            inputSummary: summarizeInput(event.title, event.rawInput),
          },
        });
        break;
      }

      case "ToolCallUpdated":
      case "TurnEnded":
      case "UsageUpdated":
      case "ExtNotification":
        break;
    }
  }
}
