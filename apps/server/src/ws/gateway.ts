import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  ClientCommandPayload,
  ClientFrame,
  Project,
  ProjectionOp,
  SafeModeState,
  ServerFrame,
  ThreadDiffPayload,
} from "@anyprojects/contracts";
import { WebSocket, WebSocketServer } from "ws";
import type { MainDb } from "../db/main-db.js";
import { OrchestratorError } from "../orchestrator/state-machine.js";
import {
  type CommandQueue,
  CommandQueueError,
  type ExecutedCommandResult,
} from "../runtime/command-queue.js";

const DEFAULT_FLUSH_INTERVAL_MS = 16;
const DEFAULT_HIGH_WATER_MARK_BYTES = 64 * 1024;
const MAX_DELTA_REPLAY_BATCH = 200;

interface LiveStreamEntry {
  readonly messageId: string;
  readonly projectId: string;
  readonly threadId: string;
  readonly turnId: string;
  text: string;
  completed: boolean;
}

interface ClientSubscriptionState {
  readonly ws: WebSocket;
  subscribed: boolean;
  projectId: string;
  liveThreads: Set<string>;
  sentOff: Map<string, number>;
  lastSentSeq: number;
}

interface DeltaHistoryEntry {
  readonly projectId: string;
  readonly prevSeq: number;
  readonly seq: number;
  readonly ops: readonly ProjectionOp[];
}

export type ThreadDiffHandler = (threadId: string) => Promise<ThreadDiffPayload>;

export type CreatePullRequestHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
) => Promise<ExecutedCommandResult>;

export type CoordinatorPromptHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "SendPrompt" }>,
) => Promise<ExecutedCommandResult>;

export type StartArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
) => Promise<ExecutedCommandResult>;

export type AdoptArenaWinnerHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
) => Promise<ExecutedCommandResult>;

export type DiscardArenaHandler = (
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
) => Promise<ExecutedCommandResult>;

export interface WsGatewayOptions {
  readonly epoch: string;
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly host?: string;
  readonly port?: number;
  readonly safeMode?: SafeModeState;
  /** Pull-flush cadence in ms for ephemeral stream frames (default: 16ms). */
  readonly streamFlushIntervalMs?: number;
  /** Backpressure threshold on ws.bufferedAmount for pull-conflation (default: 64KB). */
  readonly bufferedAmountHighWaterMark?: number;
  /** Optional max UTF-16 code units per stream frame (used to test I4 surrogate boundary safety). */
  readonly maxStreamChunkChars?: number;
  /** Optional handler serving `{ t: "requestDiff" }` frames via `GitWorktreeService.extractDiff`. */
  readonly getThreadDiff?: ThreadDiffHandler;
  /** Optional handler serving `CreatePullRequest` commands via `GitHubPrService`. */
  readonly createPullRequest?: CreatePullRequestHandler;
  /** Optional handler routing Coordinator user `SendPrompt` through `InboxScheduler`. */
  readonly coordinatorPrompt?: CoordinatorPromptHandler;
  /** Optional handler resolving shared `baseCommit` + launching Arena via `SessionManager`. */
  readonly startArena?: StartArenaHandler;
  /** Optional handler adopting an Arena winner branch/PR and cleaning up losers via `SessionManager`. */
  readonly adoptArenaWinner?: AdoptArenaWinnerHandler;
  /** Optional handler discarding an Arena with mutual exclusion against active adoption. */
  readonly discardArena?: DiscardArenaHandler;
}

/**
 * Ensures we never slice a UTF-16 string between a high surrogate (0xD800-0xDBFF)
 * and its trailing low surrogate (0xDC00-0xDFFF) (Invariant I4).
 */
export function clampUtf16SliceEnd(text: string, start: number, desiredEnd: number): number {
  const clamped = Math.min(desiredEnd, text.length);
  if (clamped <= start || clamped >= text.length) {
    return clamped;
  }
  const lastCodeUnit = text.charCodeAt(clamped - 1);
  if (lastCodeUnit >= 0xd800 && lastCodeUnit <= 0xdbff) {
    // Avoid splitting a surrogate pair; if start === clamped - 1, include the pair instead of returning 0-length
    if (clamped - 1 <= start) {
      return Math.min(clamped + 1, text.length);
    }
    return clamped - 1;
  }
  return clamped;
}

function isClientFrame(value: unknown): value is ClientFrame {
  if (!value || typeof value !== "object") {
    return false;
  }
  const obj = value as { t?: unknown; requestId?: unknown };
  if (obj.t === "requestDiff") {
    return obj.requestId === undefined || typeof obj.requestId === "string";
  }
  return obj.t === "subscribe" || obj.t === "requestBody" || obj.t === "command";
}

/**
 * WebSocket synchronization gateway implementing docs/04-frontend-sync-and-roadmap.md §1
 * and enforcing Server Invariants I1-I5:
 * - I1: `message.started` is committed & broadcast before any `stream` frame for that `mid`.
 * - I2: Per-connection `sentOff[mid]` pull-flush with `ws.bufferedAmount` conflation.
 * - I3: Tail stream flush strictly precedes `message.completed`; zero `stream` frames after.
 * - I4: UTF-16 code-unit offsets/lengths never split surrogate pairs.
 * - I5: Durable `MessageCompleted` text matches accumulated ephemeral stream text identically.
 */
export class WsGateway {
  readonly epoch: string;
  private readonly mainDb: MainDb;
  private readonly commandQueue: CommandQueue;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly streamFlushIntervalMs: number;
  private readonly bufferedAmountHighWaterMark: number;
  private readonly maxStreamChunkChars: number | undefined;

  private safeMode: SafeModeState;
  private getThreadDiffHandler: ThreadDiffHandler | undefined;
  private createPullRequestHandler: CreatePullRequestHandler | undefined;
  private coordinatorPromptHandler: CoordinatorPromptHandler | undefined;
  private startArenaHandler: StartArenaHandler | undefined;
  private adoptArenaWinnerHandler: AdoptArenaWinnerHandler | undefined;
  private discardArenaHandler: DiscardArenaHandler | undefined;
  private httpServer: HttpServer | null = null;
  private wss: WebSocketServer | null = null;
  private listeningPort: number | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  private readonly clients = new Map<WebSocket, ClientSubscriptionState>();
  private readonly liveBuffers = new Map<string, LiveStreamEntry>();
  private readonly completedMessages = new Set<string>();
  private readonly deltaHistory = new Map<string, DeltaHistoryEntry[]>();
  private readonly lastSeqByProject = new Map<string, number>();
  private unsubscribeQueue: (() => void) | null = null;

  constructor(options: WsGatewayOptions) {
    this.epoch = options.epoch;
    this.mainDb = options.mainDb;
    this.commandQueue = options.commandQueue;
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 43120;
    this.safeMode = options.safeMode ?? { active: false };
    this.streamFlushIntervalMs = options.streamFlushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.bufferedAmountHighWaterMark =
      options.bufferedAmountHighWaterMark ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    this.maxStreamChunkChars = options.maxStreamChunkChars;
    this.getThreadDiffHandler = options.getThreadDiff;
    this.createPullRequestHandler = options.createPullRequest;
    this.coordinatorPromptHandler = options.coordinatorPrompt;
    this.startArenaHandler = options.startArena;
    this.adoptArenaWinnerHandler = options.adoptArenaWinner;
    this.discardArenaHandler = options.discardArena;

    this.unsubscribeQueue = this.commandQueue.onCommitted((result) => {
      this.handleCommittedCommand(result);
    });
  }

  get port(): number {
    return this.listeningPort ?? this.requestedPort;
  }

  get wsUrl(): string {
    return `ws://${this.host}:${this.port}/ws`;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  setSafeMode(next: SafeModeState): void {
    this.safeMode = next;
  }

  setThreadDiffHandler(handler: ThreadDiffHandler): void {
    this.getThreadDiffHandler = handler;
  }

  setCreatePullRequestHandler(handler: CreatePullRequestHandler): void {
    this.createPullRequestHandler = handler;
  }

  setCoordinatorPromptHandler(handler: CoordinatorPromptHandler): void {
    this.coordinatorPromptHandler = handler;
  }

  setStartArenaHandler(handler: StartArenaHandler): void {
    this.startArenaHandler = handler;
  }

  setAdoptArenaWinnerHandler(handler: AdoptArenaWinnerHandler): void {
    this.adoptArenaWinnerHandler = handler;
  }

  setDiscardArenaHandler(handler: DiscardArenaHandler): void {
    this.discardArenaHandler = handler;
  }

  /** Returns a point-in-time map of active streaming message texts for synchronous snapshot merging. */
  getLiveTextMap(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [mid, entry] of this.liveBuffers.entries()) {
      if (!entry.completed) {
        out.set(mid, entry.text);
      }
    }
    return out;
  }

  getLiveText(messageId: string): string | undefined {
    return this.liveBuffers.get(messageId)?.text;
  }

  getInflightMessagesForTurn(
    turnId: string,
  ): Array<{ readonly messageId: string; readonly text: string }> {
    const out: Array<{ readonly messageId: string; readonly text: string }> = [];
    for (const entry of this.liveBuffers.values()) {
      if (!entry.completed && entry.turnId === turnId) {
        out.push({ messageId: entry.messageId, text: entry.text });
      }
    }
    return out;
  }

  /**
   * Registers an in-flight streaming message buffer (called only after `MessageStarted` commits — I1).
   */
  registerLiveMessage(
    messageId: string,
    projectId: string,
    threadId: string,
    turnId: string,
  ): void {
    if (this.completedMessages.has(messageId)) {
      return;
    }
    if (!this.liveBuffers.has(messageId)) {
      this.liveBuffers.set(messageId, {
        messageId,
        projectId,
        threadId,
        turnId,
        text: "",
        completed: false,
      });
    }
  }

  /**
   * Appends ephemeral stream text for an active message and schedules pull-flush (I2, I4).
   * Silently drops chunks if the message has already completed or was not started (I1, I3).
   */
  appendStreamDelta(messageId: string, projectId: string, threadId: string, chunk: string): void {
    if (chunk.length === 0 || this.completedMessages.has(messageId)) {
      return;
    }
    const entry = this.liveBuffers.get(messageId);
    if (!entry || entry.completed) {
      return;
    }
    if (entry.projectId !== projectId || entry.threadId !== threadId) {
      return;
    }
    entry.text += chunk;
    this.scheduleFlush();
  }

  /** Immediately runs pull-flush across all connected clients for all active messages. */
  flushAllStreams(forceIgnoreBackpressure = false): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    let hasDeferredWork = false;
    for (const entry of this.liveBuffers.values()) {
      if (entry.completed) {
        continue;
      }
      const deferred = this.flushMessageToClients(entry, forceIgnoreBackpressure);
      if (deferred) {
        hasDeferredWork = true;
      }
    }
    if (hasDeferredWork && !this.closed) {
      this.scheduleFlush();
    }
  }

  async start(): Promise<{ readonly host: string; readonly port: number; readonly wsUrl: string }> {
    if (this.httpServer) {
      return { host: this.host, port: this.port, wsUrl: this.wsUrl };
    }

    const httpServer = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            epoch: this.epoch,
            safeMode: this.safeMode,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });

    const wss = new WebSocketServer({ noServer: true });
    this.httpServer = httpServer;
    this.wss = wss;

    httpServer.on("upgrade", (req, socket, head) => {
      const reqUrl = new URL(req.url ?? "/", `http://${this.host}`);
      if (reqUrl.pathname !== "/ws" && reqUrl.pathname !== "/") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit("connection", ws, req);
      });
    });

    wss.on("connection", (ws) => {
      const client: ClientSubscriptionState = {
        ws,
        subscribed: false,
        projectId: "",
        liveThreads: new Set(),
        sentOff: new Map(),
        lastSentSeq: 0,
      };
      this.clients.set(ws, client);

      ws.on("message", (raw) => {
        this.handleClientRawMessage(client, raw);
      });

      ws.on("close", () => {
        this.clients.delete(ws);
      });

      ws.on("error", () => {
        this.clients.delete(ws);
      });
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(this.requestedPort, this.host, () => {
        httpServer.off("error", reject);
        const addr = httpServer.address() as AddressInfo | null;
        this.listeningPort = addr?.port ?? this.requestedPort;
        resolve();
      });
    });

    return { host: this.host, port: this.port, wsUrl: this.wsUrl };
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.unsubscribeQueue) {
      this.unsubscribeQueue();
      this.unsubscribeQueue = null;
    }

    for (const client of this.clients.values()) {
      try {
        client.ws.close(1001, "server shutting down");
      } catch {
        // ignore close errors
      }
    }
    this.clients.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (this.httpServer) {
      const server = this.httpServer;
      this.httpServer = null;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  }

  private scheduleFlush(): void {
    if (this.closed || this.flushTimer !== null) {
      return;
    }
    if (this.streamFlushIntervalMs <= 0) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flushAllStreams(false);
      }, 0);
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushAllStreams(false);
    }, this.streamFlushIntervalMs);
  }

  private sendFrame(ws: WebSocket, frame: ServerFrame): void {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }
    ws.send(JSON.stringify(frame));
  }

  /**
   * Pull-flushes pending UTF-16 slice for a single live message to subscribed clients.
   * Returns true if any client deferred due to backpressure (`ws.bufferedAmount`).
   */
  private flushMessageToClients(entry: LiveStreamEntry, forceIgnoreBackpressure: boolean): boolean {
    let anyDeferred = false;
    const totalLen = entry.text.length;

    for (const client of this.clients.values()) {
      if (!client.subscribed || client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }
      if (client.projectId !== entry.projectId) {
        continue;
      }
      if (!client.liveThreads.has(entry.threadId)) {
        continue;
      }

      const sent = client.sentOff.get(entry.messageId) ?? 0;
      if (sent >= totalLen) {
        continue;
      }

      // Invariant I2: Pull conflation when ws.bufferedAmount exceeds high-water mark
      if (!forceIgnoreBackpressure && client.ws.bufferedAmount > this.bufferedAmountHighWaterMark) {
        anyDeferred = true;
        continue;
      }

      let cursor = sent;
      while (cursor < totalLen) {
        const desiredEnd =
          this.maxStreamChunkChars !== undefined ? cursor + this.maxStreamChunkChars : totalLen;
        // Invariant I4: Never split a UTF-16 surrogate pair
        const safeEnd = clampUtf16SliceEnd(entry.text, cursor, desiredEnd);
        if (safeEnd <= cursor) {
          break;
        }
        const slice = entry.text.slice(cursor, safeEnd);
        this.sendFrame(client.ws, {
          t: "stream",
          mid: entry.messageId,
          off: cursor,
          text: slice,
        });
        cursor = safeEnd;
        client.sentOff.set(entry.messageId, cursor);

        if (
          !forceIgnoreBackpressure &&
          cursor < totalLen &&
          client.ws.bufferedAmount > this.bufferedAmountHighWaterMark
        ) {
          anyDeferred = true;
          break;
        }
      }
    }

    return anyDeferred;
  }

  private handleCommittedCommand(result: ExecutedCommandResult): void {
    const ops = result.ops;
    if (ops.length === 0) {
      return;
    }

    // Invariant I3: Flush remaining stream tail BEFORE emitting `message.completed`,
    // and finalize/delete live buffers so no stream frame can ever follow completion.
    for (const op of ops) {
      if (op.op === "message.completed") {
        const entry = this.liveBuffers.get(op.id);
        if (entry && !entry.completed) {
          this.flushMessageToClients(entry, true);
          entry.completed = true;
        }
        this.liveBuffers.delete(op.id);
        this.completedMessages.add(op.id);
      } else if (op.op === "message.interrupted") {
        const entry = this.liveBuffers.get(op.id);
        if (entry) {
          entry.completed = true;
        }
        this.liveBuffers.delete(op.id);
        this.completedMessages.add(op.id);
      }
    }

    const defaultProjectId = result.command.projectId;
    const resolveOpProjectId = (op: ProjectionOp): string | null => {
      switch (op.op) {
        case "circuit.updated":
          return null;
        case "project.upserted":
          return op.project.id;
        case "thread.upserted":
          return op.thread.projectId;
        case "turn.upserted":
          return result.state.threads[op.turn.threadId]?.projectId ?? defaultProjectId;
        case "message.started":
          return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
        case "message.completed":
        case "message.interrupted": {
          const msg = result.state.messages[op.id];
          return (
            (msg ? result.state.threads[msg.threadId]?.projectId : undefined) ?? defaultProjectId
          );
        }
        case "toolCall.upserted":
          return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
        case "permission.upserted":
          return result.state.threads[op.permission.threadId]?.projectId ?? defaultProjectId;
        case "btw.spawned":
        case "btw.updated":
          return (
            result.state.threads[op.chip.threadId]?.projectId ??
            result.state.threads[op.chip.workerThreadId]?.projectId ??
            defaultProjectId
          );
        case "task.upserted":
          return op.task.projectId;
        case "arena.upserted":
          return op.arena.projectId;
        case "failover.upserted":
          return op.suggestion.projectId;
        case "pr.created":
          return result.state.threads[op.pr.threadId]?.projectId ?? defaultProjectId;
        case "worktree.created":
          return result.state.threads[op.worktree.threadId]?.projectId ?? defaultProjectId;
        case "worktree.removed":
        case "conflicts.updated":
        case "inbox.summaryUpdated":
          return result.state.threads[op.threadId]?.projectId ?? defaultProjectId;
        case "context.docUpdated":
          return op.doc.projectId;
        case "context.entryAppended":
          return op.entry.projectId;
        case "context.proposalUpserted":
          return op.proposal.projectId;
        case "coordinator.violationRecorded":
          return op.violation.projectId;
        default:
          return defaultProjectId;
      }
    };

    const opsByProject = new Map<string, ProjectionOp[]>();
    const globalCircuitOps: ProjectionOp[] = [];
    for (const op of ops) {
      const targetProj = resolveOpProjectId(op);
      if (targetProj === null) {
        globalCircuitOps.push(op);
        continue;
      }
      const list = opsByProject.get(targetProj) ?? [];
      list.push(op);
      opsByProject.set(targetProj, list);
    }

    if (globalCircuitOps.length > 0) {
      const targetProjects = new Set<string>([
        defaultProjectId,
        ...opsByProject.keys(),
        ...Object.keys(result.state.projects),
      ]);
      for (const client of this.clients.values()) {
        if (client.subscribed && client.ws.readyState === WebSocket.OPEN && client.projectId) {
          targetProjects.add(client.projectId);
        }
      }
      for (const projId of targetProjects) {
        const list = opsByProject.get(projId) ?? [];
        opsByProject.set(projId, [...globalCircuitOps, ...list]);
      }
    }

    const singleProjectSameCommand = opsByProject.size === 1 && opsByProject.has(defaultProjectId);
    const firstCommitSeq = Math.max(1, result.seq - Math.max(0, result.events.length - 1));

    for (const [projId, projOps] of opsByProject.entries()) {
      const projSeq = singleProjectSameCommand ? result.seq : this.mainDb.readLatestSeq(projId);
      const trackedPrevSeq = this.lastSeqByProject.get(projId);
      const projPrevSeq =
        projId === defaultProjectId
          ? result.prevSeq
          : this.mainDb.readLatestSeqBefore(projId, firstCommitSeq);

      if (projPrevSeq !== undefined && projPrevSeq < projSeq) {
        const history = this.deltaHistory.get(projId) ?? [];
        history.push({
          projectId: projId,
          prevSeq: projPrevSeq,
          seq: projSeq,
          ops: projOps,
        });
        if (history.length > MAX_DELTA_REPLAY_BATCH) {
          history.splice(0, history.length - MAX_DELTA_REPLAY_BATCH);
        }
        this.deltaHistory.set(projId, history);
      }
      this.lastSeqByProject.set(projId, Math.max(trackedPrevSeq ?? 0, projSeq));

      for (const op of projOps) {
        if (op.op === "message.started" && op.item.status === "streaming") {
          this.registerLiveMessage(op.item.id, projId, op.item.threadId, op.item.turnId);
        }
      }

      for (const client of this.clients.values()) {
        if (!client.subscribed || client.ws.readyState !== WebSocket.OPEN) {
          continue;
        }

        // If client was subscribed to empty "" before any project existed and a project was just created,
        // attach them to the newly created project automatically so they receive the delta seamlessly.
        if (
          client.projectId === "" &&
          result.command.type === "CreateProject" &&
          projId === defaultProjectId
        ) {
          client.projectId = projId;
          client.liveThreads.add(result.command.primaryThreadId);
        }

        if (client.projectId !== projId) {
          continue;
        }

        if (
          projPrevSeq !== undefined &&
          projPrevSeq < projSeq &&
          client.lastSentSeq === projPrevSeq
        ) {
          const deltaFrame: ServerFrame = {
            t: "delta",
            prevSeq: projPrevSeq,
            seq: projSeq,
            ops: projOps,
          };
          this.sendFrame(client.ws, deltaFrame);
          client.lastSentSeq = projSeq;

          for (const op of projOps) {
            if (op.op === "message.started" && op.item.status === "streaming") {
              client.sentOff.set(op.item.id, op.item.text.length);
            } else if (op.op === "message.completed" || op.op === "message.interrupted") {
              client.sentOff.delete(op.id);
            }
          }
        } else if (client.lastSentSeq < projSeq) {
          const snap = this.mainDb.readWorkspaceSnapshot(
            projId,
            this.getLiveTextMap(),
            this.safeMode,
          );
          this.sendFrame(client.ws, {
            t: "snapshot",
            epoch: this.epoch,
            seq: snap.seq,
            state: snap.state,
          });
          client.lastSentSeq = snap.seq;
          this.lastSeqByProject.set(
            projId,
            Math.max(this.lastSeqByProject.get(projId) ?? 0, snap.seq),
          );
          client.sentOff.clear();
        }
      }
    }

    const summaryThreadIds = new Set<string>();
    const upsertedProjects = new Map<string, Project>();
    for (const op of ops) {
      if (op.op === "thread.upserted") {
        summaryThreadIds.add(op.thread.id);
      } else if (op.op === "permission.upserted") {
        summaryThreadIds.add(op.permission.threadId);
      } else if (op.op === "conflicts.updated") {
        summaryThreadIds.add(op.threadId);
      } else if (op.op === "worktree.created") {
        summaryThreadIds.add(op.worktree.threadId);
      } else if (op.op === "worktree.removed") {
        summaryThreadIds.add(op.threadId);
      } else if (op.op === "project.upserted") {
        upsertedProjects.set(op.project.id, op.project);
      }
    }

    if (summaryThreadIds.size > 0 || upsertedProjects.size > 0) {
      const summaries = this.mainDb.readThreadSummariesByIds(Array.from(summaryThreadIds));
      const projects = Array.from(upsertedProjects.values());
      if (summaries.length > 0 || projects.length > 0) {
        const frame: ServerFrame = {
          t: "threadSummaries",
          summaries,
          ...(projects.length > 0 ? { projects } : {}),
        };
        for (const client of this.clients.values()) {
          if (client.subscribed && client.ws.readyState === WebSocket.OPEN) {
            this.sendFrame(client.ws, frame);
          }
        }
      }
    }
  }

  private handleClientRawMessage(client: ClientSubscriptionState, raw: WebSocket.RawData): void {
    const text =
      typeof raw === "string"
        ? raw
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : Buffer.from(raw as ArrayBuffer).toString("utf8");

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }

    if (!isClientFrame(parsed)) {
      return;
    }

    switch (parsed.t) {
      case "subscribe":
        this.handleSubscribe(client, parsed);
        break;
      case "requestBody":
        this.handleRequestBody(client, parsed.mid);
        break;
      case "requestDiff":
        void this.handleRequestDiff(client, parsed.threadId, parsed.requestId);
        break;
      case "command":
        void this.handleClientCommand(client, parsed.commandId, parsed.payload);
        break;
    }
  }

  private handleSubscribe(
    client: ClientSubscriptionState,
    frame: Extract<ClientFrame, { t: "subscribe" }>,
  ): void {
    const prevProjectId = client.projectId;
    const prevLiveThreads = new Set(client.liveThreads);

    // Resolve default project when client sends empty projectId on first connect
    let targetProjectId = frame.projectId;
    if (!targetProjectId) {
      const existingProjects = Object.values(this.commandQueue.getState().projects);
      targetProjectId = existingProjects[0]?.id ?? "";
    }

    const nextLiveThreads = new Set(frame.liveThreads);
    const sameEpoch = frame.epoch === this.epoch;
    const sameProject =
      targetProjectId !== "" &&
      (prevProjectId === targetProjectId || (frame.lastSeq !== undefined && sameEpoch));

    if (sameEpoch && sameProject && frame.lastSeq !== undefined) {
      const latestSeq = this.mainDb.readLatestSeq(targetProjectId);
      const catchUpDeltas = this.findCatchUpDeltas(targetProjectId, frame.lastSeq, latestSeq);

      if (catchUpDeltas !== null) {
        client.subscribed = true;
        client.projectId = targetProjectId;
        client.liveThreads = nextLiveThreads;

        for (const delta of catchUpDeltas) {
          this.sendFrame(client.ws, {
            t: "delta",
            prevSeq: delta.prevSeq,
            seq: delta.seq,
            ops: delta.ops,
          });
        }
        client.lastSentSeq = latestSeq;
        this.lastSeqByProject.set(
          targetProjectId,
          Math.max(this.lastSeqByProject.get(targetProjectId) ?? 0, latestSeq),
        );

        // Send `stream.reset` for any live streaming message in subscribed liveThreads
        // that was newly subscribed or during reconnect catch-up.
        for (const entry of this.liveBuffers.values()) {
          if (entry.completed || entry.projectId !== targetProjectId) {
            continue;
          }
          if (!nextLiveThreads.has(entry.threadId)) {
            continue;
          }
          const newlyAddedThread = !prevLiveThreads.has(entry.threadId);
          const needsReconnectSync = catchUpDeltas.length > 0 || !prevProjectId;
          if (newlyAddedThread || needsReconnectSync) {
            this.sendFrame(client.ws, {
              t: "stream.reset",
              mid: entry.messageId,
              text: entry.text,
            });
            client.sentOff.set(entry.messageId, entry.text.length);
          }
        }

        // Complement reconnect delta catch-up with fresh cross-project summaries & projects
        // without altering per-project seq cursors.
        const summaries = Object.values(this.mainDb.readAllThreadSummaries());
        const projects = Object.values(this.commandQueue.getState().projects);
        if (summaries.length > 0 || projects.length > 0) {
          this.sendFrame(client.ws, {
            t: "threadSummaries",
            summaries,
            ...(projects.length > 0 ? { projects } : {}),
          });
        }
        return;
      }
    }

    // Full synchronous snapshot with in-memory live streaming text merged in same event loop tick
    const liveMap = this.getLiveTextMap();
    const { seq, state } = this.mainDb.readWorkspaceSnapshot(
      targetProjectId,
      liveMap,
      this.safeMode,
    );

    client.subscribed = true;
    client.projectId = targetProjectId;
    client.liveThreads = nextLiveThreads;
    client.lastSentSeq = seq;
    if (targetProjectId) {
      this.lastSeqByProject.set(
        targetProjectId,
        Math.max(this.lastSeqByProject.get(targetProjectId) ?? 0, seq),
      );
    }
    client.sentOff.clear();

    // Seed sentOff for every streaming item included in the snapshot so subsequent stream frames
    // resume seamlessly from the exact UTF-16 offset without duplication.
    for (const item of Object.values(state.items)) {
      if (item.kind === "message" && item.status === "streaming") {
        client.sentOff.set(item.id, item.text.length);
      }
    }

    this.sendFrame(client.ws, {
      t: "snapshot",
      epoch: this.epoch,
      seq,
      state,
    });
  }

  private findCatchUpDeltas(
    projectId: string,
    lastSeq: number,
    latestSeq: number,
  ): DeltaHistoryEntry[] | null {
    if (lastSeq > latestSeq) {
      return null;
    }
    if (lastSeq === latestSeq) {
      return [];
    }
    const history = this.deltaHistory.get(projectId);
    if (!history || history.length === 0) {
      return null;
    }
    const matching: DeltaHistoryEntry[] = [];
    let expectedPrev = lastSeq;
    for (const entry of history) {
      if (entry.seq <= lastSeq) {
        continue;
      }
      if (entry.prevSeq !== expectedPrev) {
        return null;
      }
      matching.push(entry);
      expectedPrev = entry.seq;
    }
    if (expectedPrev !== latestSeq) {
      return null;
    }
    const circuitSeqs = this.mainDb.readCircuitEventSeqsInRange(lastSeq, latestSeq);
    for (const cSeq of circuitSeqs) {
      const covered = matching.some(
        (entry) =>
          entry.prevSeq < cSeq &&
          cSeq <= entry.seq &&
          entry.ops.some((op) => op.op === "circuit.updated"),
      );
      if (!covered) {
        return null;
      }
    }
    return matching;
  }

  private handleRequestBody(client: ClientSubscriptionState, mid: string): void {
    const live = this.liveBuffers.get(mid);
    const body = live ? live.text : (this.mainDb.readMessageBody(mid) ?? "");
    this.sendFrame(client.ws, {
      t: "body",
      mid,
      text: body,
    });
  }

  private async handleRequestDiff(
    client: ClientSubscriptionState,
    threadId: string,
    requestId?: string,
  ): Promise<void> {
    let diff: ThreadDiffPayload;
    if (this.getThreadDiffHandler) {
      try {
        diff = await this.getThreadDiffHandler(threadId);
      } catch {
        diff = {
          threadId,
          baseCommit: "",
          headRef: "HEAD",
          files: [],
          truncated: false,
        };
      }
    } else {
      diff = {
        threadId,
        baseCommit: "",
        headRef: "HEAD",
        files: [],
        truncated: false,
      };
    }
    this.sendFrame(client.ws, {
      t: "diff",
      diff,
      ...(requestId !== undefined ? { requestId } : {}),
    });
  }

  private async handleClientCommand(
    client: ClientSubscriptionState,
    commandId: string,
    payload: ClientCommandPayload,
  ): Promise<void> {
    try {
      // Ensure client is auto-subscribed to newly created project before delta fires
      if (payload.type === "CreateProject" && client.projectId === "" && payload.projectId) {
        client.projectId = payload.projectId;
        if (payload.primaryThreadId) {
          client.liveThreads.add(payload.primaryThreadId);
        }
      }

      let result: ExecutedCommandResult;
      if (payload.type === "CreatePullRequest") {
        result = await this.executeCreatePullRequest(commandId, payload);
      } else if (payload.type === "StartArena") {
        result = await this.executeStartArena(commandId, payload);
      } else if (payload.type === "AdoptArenaWinner") {
        result = await this.executeAdoptArenaWinner(commandId, payload);
      } else if (payload.type === "DiscardArena") {
        result = await this.executeDiscardArena(commandId, payload);
      } else if (
        payload.type === "SendPrompt" &&
        this.coordinatorPromptHandler &&
        this.commandQueue.getState().threads[payload.threadId]?.role === "coordinator"
      ) {
        result = await this.coordinatorPromptHandler(commandId, payload);
      } else {
        result = await this.commandQueue.enqueueClientCommand(commandId, payload);
      }
      this.sendFrame(client.ws, {
        t: "command.ack",
        commandId,
        seq: result.seq,
        ok: true,
      });
    } catch (err) {
      const code =
        err instanceof OrchestratorError || err instanceof CommandQueueError
          ? err.code
          : "COMMAND_FAILED";
      const message = err instanceof Error ? err.message : String(err);
      this.sendFrame(client.ws, {
        t: "command.error",
        commandId,
        code,
        message,
      });
    }
  }

  private async executeCreatePullRequest(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.createPullRequestHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "CreatePullRequest handler is not configured on this server",
      );
    }
    return this.createPullRequestHandler(commandId, payload);
  }

  private async executeStartArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.startArenaHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "StartArena handler is not configured on this server",
      );
    }
    return this.startArenaHandler(commandId, payload);
  }

  private async executeAdoptArenaWinner(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.adoptArenaWinnerHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "AdoptArenaWinner handler is not configured on this server",
      );
    }
    return this.adoptArenaWinnerHandler(commandId, payload);
  }

  private async executeDiscardArena(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
  ): Promise<ExecutedCommandResult> {
    if (!this.discardArenaHandler) {
      throw new CommandQueueError(
        "UNSUPPORTED",
        "DiscardArena handler is not configured on this server",
      );
    }
    return this.discardArenaHandler(commandId, payload);
  }
}
