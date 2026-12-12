import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  AcpEngineError,
  type AcpProcessSpawner,
  AcpSessionClient,
  type AcpSessionEvent,
  type EngineSpawnOptions,
  type EngineSpawnSpec,
  EngineSpawnStagger,
} from "@anyprojects/acp-adapters";
import type {
  ClientCommandPayload,
  EngineCaps,
  EngineId,
  OutboxEffect,
  ProjectRepository,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
} from "@anyprojects/contracts";
import { type ShimmedProcess, spawnWithShim } from "@anyprojects/mcp-bridge";
import { ulid } from "ulid";
import type { JournalDb } from "../db/journal-db.js";
import type { EngineSessionRow, MainDb } from "../db/main-db.js";
import type { GitCheckpointService } from "../git/checkpoint.js";
import { GitHubPrService } from "../git/pr.js";
import { GitWorktreeService } from "../git/worktree.js";
import { OrchestratorError } from "../orchestrator/state-machine.js";
import {
  buildRoleContract,
  composeRehydrationPacket,
  composeTurnPrompt,
  DEFAULT_CONTRACT_REINJECT_INTERVAL,
  type RehydrationReason,
} from "../prompt/composer.js";
import type { WsGateway } from "../ws/gateway.js";
import type { CommandQueue, ExecutedCommandResult } from "./command-queue.js";

const execFileAsync = promisify(execFile);

const BLOB_INLINE_THRESHOLD_BYTES = 64 * 1024;
const DEFAULT_PROMPT_TIMEOUT_MS = 120_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_CONTRACT_VERSION = 1;

interface SessionHandle {
  readonly threadId: string;
  readonly engine: EngineId;
  model: string | null;
  effort: string | null;
  readonly cwd: string;
  readonly client: AcpSessionClient;
  readonly engineSessionId: string;
  readonly generation: number;
  caps: EngineCaps | null;
  shimmed: ShimmedProcess | null;
  initialized: boolean;
  acpSessionId: string | null;
  syncedThroughSeq: number;
  contractVersionInjected: number | null;
  contextVersionInjected: number | null;
  turnsSinceContractInjection: number;
  needsRehydration: boolean;
  rehydrationReason: RehydrationReason | null;
  previousEngine: EngineId | null;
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
  readonly gitWorktree?: GitWorktreeService;
  readonly gitHubPr?: GitHubPrService;
  readonly dataDir?: string;
  readonly worktreesRoot?: string;
  readonly spawnStagger?: EngineSpawnStagger;
  readonly contractVersion?: number;
  readonly contractReinjectInterval?: number;
  readonly maxDigestChars?: number;
  readonly shimPath?: string;
  /** Optional per-engine spawn spec overrides (useful for mock ACP integration tests). */
  readonly engineSpecs?: Partial<Record<EngineId, EngineSpawnSpec>>;
  /** Optional dynamic spawn spec builder (receives model/effort spawnOptions for Grok respawn tests). */
  readonly engineSpecFactory?: (
    engine: EngineId,
    spawnOptions: EngineSpawnOptions,
  ) => EngineSpawnSpec | undefined;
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

async function runReadOnlyGit(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", [...args], {
      cwd,
      env: process.env,
      maxBuffer: 4 * 1024 * 1024,
    });
    const trimmed = stdout.trimEnd();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function conflictsEqual(
  left: readonly ThreadConflictInfo[],
  right: readonly ThreadConflictInfo[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const sortKey = (c: ThreadConflictInfo): string =>
    `${c.threadId}|${c.conflictingThreadId}|${[...c.conflictingFiles].sort().join(",")}`;
  const leftKeys = left.map(sortKey).sort();
  const rightKeys = right.map(sortKey).sort();
  return leftKeys.every((val, idx) => val === rightKeys[idx]);
}

export class SessionManager {
  private readonly mainDb: MainDb;
  private readonly journalDb: JournalDb;
  private readonly commandQueue: CommandQueue;
  private readonly wsGateway: WsGateway;
  private readonly gitCheckpoint: GitCheckpointService;
  private readonly gitWorktree: GitWorktreeService;
  private readonly gitHubPr: GitHubPrService;
  private readonly dataDir: string;
  private readonly worktreesRoot: string;
  private readonly spawnStagger: EngineSpawnStagger;
  private readonly contractVersion: number;
  private readonly contractReinjectInterval: number;
  private readonly maxDigestChars: number | undefined;
  private readonly shimPath: string | undefined;
  private readonly engineSpecs: Partial<Record<EngineId, EngineSpawnSpec>>;
  private readonly engineSpecFactory:
    | ((engine: EngineId, spawnOptions: EngineSpawnOptions) => EngineSpawnSpec | undefined)
    | undefined;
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
  private readonly pendingWorktrees = new Map<string, Promise<ThreadWorktreeInfo | null>>();
  private readonly unsubscribeQueue: () => void;
  private shuttingDown = false;
  private abortedForCrashTest = false;

  constructor(options: SessionManagerOptions) {
    this.mainDb = options.mainDb;
    this.journalDb = options.journalDb;
    this.commandQueue = options.commandQueue;
    this.wsGateway = options.wsGateway;
    this.gitCheckpoint = options.gitCheckpoint;
    this.gitWorktree =
      options.gitWorktree ??
      new GitWorktreeService({ semaphores: options.gitCheckpoint.semaphores });
    this.gitHubPr =
      options.gitHubPr ??
      new GitHubPrService({
        semaphores: options.gitCheckpoint.semaphores,
        ...(options.now ? { now: options.now } : {}),
      });
    this.dataDir =
      options.dataDir ??
      (options.mainDb.dbPath !== ":memory:"
        ? dirname(options.mainDb.dbPath)
        : join(tmpdir(), "anyprojects-runtime"));
    this.worktreesRoot = options.worktreesRoot ?? join(this.dataDir, "worktrees");
    this.spawnStagger = options.spawnStagger ?? new EngineSpawnStagger();
    this.contractVersion = options.contractVersion ?? DEFAULT_CONTRACT_VERSION;
    this.contractReinjectInterval =
      options.contractReinjectInterval ?? DEFAULT_CONTRACT_REINJECT_INTERVAL;
    this.maxDigestChars = options.maxDigestChars;
    this.shimPath = options.shimPath;
    this.engineSpecs = options.engineSpecs ?? {};
    this.engineSpecFactory = options.engineSpecFactory;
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

  getActiveSessionGeneration(threadId: string): number | null {
    return this.sessions.get(threadId)?.generation ?? null;
  }

  /**
   * Computes a structured diff for a thread against its base commit and latest checkpoint ref
   * without mutating any working tree.
   */
  async getThreadDiff(threadId: string): Promise<ThreadDiffPayload> {
    const state = this.commandQueue.getState();
    const thread = state.threads[threadId];
    if (!thread) {
      return {
        threadId,
        baseCommit: "",
        headRef: "HEAD",
        files: [],
        truncated: false,
      };
    }

    const worktree = this.mainDb.getThreadWorktree(threadId);
    const repo = worktree
      ? state.repositories[worktree.repoId]
      : Object.values(state.repositories).find(
          (r) => r.projectId === thread.projectId && r.isPrimary,
        );

    if (!repo || !existsSync(repo.rootPath)) {
      return {
        threadId,
        baseCommit: worktree?.baseCommit ?? "",
        headRef: thread.latestCheckpointRef ?? "HEAD",
        files: [],
        truncated: false,
      };
    }

    const baseCommit =
      worktree?.baseCommit ??
      (await runReadOnlyGit(repo.rootPath, [
        "rev-parse",
        "--verify",
        `${repo.defaultBaseBranch}^{commit}`,
      ])) ??
      (await runReadOnlyGit(repo.rootPath, ["rev-parse", "--verify", "HEAD^{commit}"]));

    if (!baseCommit) {
      return {
        threadId,
        baseCommit: "",
        headRef: "HEAD",
        files: [],
        truncated: false,
      };
    }

    let headRef = thread.latestCheckpointRef;
    if (!headRef) {
      const turns = this.mainDb.listTurnsForThread(threadId);
      for (let i = turns.length - 1; i >= 0; i -= 1) {
        const ref = turns[i]?.endCheckpointRef;
        if (ref) {
          headRef = ref;
          break;
        }
      }
    }
    const targetHeadRef = headRef ?? worktree?.branchName ?? "HEAD";

    return this.gitWorktree.extractDiff({
      repoPath: repo.rootPath,
      threadId,
      baseCommit,
      headRef: targetHeadRef,
    });
  }

  /**
   * Handles the async `CreatePullRequest` client command via `GitHubPrService`,
   * persisting `task_prs` and emitting `PullRequestCreated` through the pure `CommandQueue`.
   */
  async createPullRequest(
    commandId: string,
    payload: Extract<ClientCommandPayload, { type: "CreatePullRequest" }>,
  ): Promise<ExecutedCommandResult> {
    const state = this.commandQueue.getState();
    const thread = state.threads[payload.threadId];
    if (!thread || thread.projectId !== payload.projectId) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Thread ${payload.threadId} not found in project ${payload.projectId}`,
      );
    }

    const pendingWorktree = this.pendingWorktrees.get(payload.threadId);
    if (pendingWorktree) {
      await pendingWorktree;
    }

    const worktree = this.mainDb.getThreadWorktree(payload.threadId);
    const repo = worktree
      ? state.repositories[worktree.repoId]
      : Object.values(state.repositories).find(
          (r) => r.projectId === payload.projectId && r.isPrimary,
        );

    if (!repo) {
      throw new OrchestratorError(
        "NOT_FOUND",
        `Repository not found for project ${payload.projectId}`,
      );
    }

    const worktreePath = worktree?.worktreePath ?? repo.rootPath;
    const baseBranch = payload.baseBranch ?? worktree?.baseBranch ?? repo.defaultBaseBranch;

    const prResult = await this.gitHubPr.createPullRequest({
      threadId: payload.threadId,
      repoId: repo.id,
      worktreePath,
      baseBranch,
      title: payload.title,
      body: payload.body,
      ...(worktree?.branchName ? { branchName: worktree.branchName } : {}),
      ...(payload.draft !== undefined ? { draft: payload.draft } : {}),
    });

    return this.commandQueue.enqueue({
      commandId,
      source: "external",
      command: {
        type: "RecordPullRequestCreated",
        projectId: payload.projectId,
        pr: {
          threadId: prResult.threadId,
          repoId: prResult.repoId,
          prUrl: prResult.prUrl,
          branchName: prResult.branchName,
          title: prResult.title,
          createdAt: prResult.createdAt,
        },
      },
    });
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
    const cancelPromises: Promise<unknown>[] = [];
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
          handle.shimmed
            .stop(1_000)
            .then(() => undefined)
            .catch(() => undefined),
        );
      } else {
        stopPromises.push(handle.client.close({ timeoutMs: 500 }).catch(() => undefined));
      }
    }
    this.sessions.clear();
    await Promise.all(stopPromises);
  }

  private async closeAllSessions(): Promise<void> {
    const handles = [...this.sessions.values()];
    this.sessions.clear();

    await Promise.all(handles.map((handle) => this.disposeSessionHandle(handle)));
  }

  private handleCommittedCommand(result: ExecutedCommandResult): void {
    if (this.shuttingDown) {
      return;
    }

    // Dispatch outbox effects (CREATE_WORKTREE is idempotent; START_TURN is strictly at-most-once)
    for (const effect of result.outboxEffects) {
      if (effect.effectType === "CREATE_WORKTREE") {
        this.startWorktreeCreation(effect);
      } else if (effect.effectType === "START_TURN") {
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
      } else if (event.eventType === "TurnInterrupted" && result.command.type === "CancelTurn") {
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
        const { threadId, engine, model, effort } = event.payload;
        const existing = this.sessions.get(threadId);
        if (existing) {
          const engineChanged = existing.engine !== engine;
          const configChanged = existing.model !== model || existing.effort !== effort;
          const requiresSpawnArgRespawn =
            configChanged && existing.client.getModelSwitchMode() === "spawn-arg";

          if (engineChanged || requiresSpawnArgRespawn) {
            this.sessions.delete(threadId);
            this.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
            void this.disposeSessionHandle(existing);
          }
        } else {
          // Even when no live in-memory handle exists (e.g., after restart), mark incompatible
          // active DB sessions as superseded so the next turn rehydrates cleanly.
          const activeDb = this.mainDb.getActiveEngineSession(threadId);
          if (activeDb && (activeDb.engine !== engine || engine === "grok")) {
            this.mainDb.updateEngineSessionStatus(activeDb.id, "superseded");
          }
        }
      }
    }
  }

  private startWorktreeCreation(
    effect: Extract<OutboxEffect, { effectType: "CREATE_WORKTREE" }>,
  ): void {
    const { threadId, repoId, baseBranch } = effect.payload;
    const projectId = effect.projectId;
    this.mainDb.updateOutboxStatus(effect.id, "processing", null, this.now());

    const promise = (async (): Promise<ThreadWorktreeInfo | null> => {
      try {
        const state = this.commandQueue.getState();
        const repo = state.repositories[repoId];
        const thread = state.threads[threadId];
        if (!repo || !thread || !existsSync(repo.rootPath)) {
          this.mainDb.updateOutboxStatus(
            effect.id,
            "failed",
            `Repository ${repoId} or thread ${threadId} unavailable`,
            this.now(),
          );
          return null;
        }

        const created = await this.gitWorktree.createWorktree({
          repoPath: repo.rootPath,
          repoId: repo.id,
          worktreesRoot: this.worktreesRoot,
          projectId,
          threadId,
          slug: thread.title,
          baseBranch,
        });

        const worktree: ThreadWorktreeInfo = {
          threadId: created.threadId,
          repoId: created.repoId,
          worktreePath: created.worktreePath,
          branchName: created.branchName,
          baseBranch: created.baseBranch,
          baseCommit: created.baseCommit,
        };

        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordWorktreeCreated",
            projectId,
            worktree,
          },
        });
        this.mainDb.updateOutboxStatus(effect.id, "done", null, this.now());
        return worktree;
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.mainDb.updateOutboxStatus(effect.id, "failed", detail, this.now());
        return null;
      } finally {
        this.pendingWorktrees.delete(threadId);
      }
    })();

    this.pendingWorktrees.set(threadId, promise);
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

  private startTurnExecution(effect: Extract<OutboxEffect, { effectType: "START_TURN" }>): void {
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
      // Wait for any in-flight worktree creation before computing cwd & checkpoint
      const pendingWorktree = this.pendingWorktrees.get(threadId);
      if (pendingWorktree) {
        await pendingWorktree;
      }

      const state = this.commandQueue.getState();
      const thread = state.threads[threadId];
      if (!thread) {
        throw new Error(`Thread ${threadId} not found`);
      }

      const worktree = this.mainDb.getThreadWorktree(threadId);
      const repo = worktree
        ? state.repositories[worktree.repoId]
        : Object.values(state.repositories).find((r) => r.projectId === projectId && r.isPrimary);

      const cwd =
        worktree && existsSync(worktree.worktreePath)
          ? worktree.worktreePath
          : repo && existsSync(repo.rootPath)
            ? repo.rootPath
            : process.cwd();

      // Pre-turn invisible Git checkpoint (non-fatal if directory is not a git repo)
      let startCheckpointRef: string | null = null;
      if (repo && existsSync(cwd)) {
        try {
          const cp = await this.gitCheckpoint.createCheckpoint({
            repoId: repo.id,
            worktreePath: cwd,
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
        this.mainDb.updateOutboxStatus(
          outboxId,
          "abandoned",
          "cancelled_before_dispatch",
          this.now(),
        );
        return;
      }

      const session = await this.ensureSession(thread, cwd);

      if (turnCtx.cancelled || this.shuttingDown) {
        this.mainDb.updateOutboxStatus(
          outboxId,
          "abandoned",
          "cancelled_before_dispatch",
          this.now(),
        );
        return;
      }

      // Compose prompt (normal turn OR mandatory deterministic Rehydration Handoff Packet)
      const composed = await this.composePromptForTurn(
        thread,
        session,
        turnId,
        promptText,
        cwd,
        worktree,
      );

      let preambleBlobSha256: string | null = null;
      if (composed.preamble !== null && composed.preamble.length > 0) {
        preambleBlobSha256 = this.mainDb.putBlob(
          composed.preamble,
          "text/markdown",
          this.now(),
        ).sha256;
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
          preambleBlobSha256,
        },
      });

      // Execute ACP session/prompt (streaming events are handled via handleAcpEvent)
      const promptRes = await session.client.prompt({
        prompt: composed.body,
        timeoutMs: this.promptTimeoutMs,
      });

      // Wait for all queued stream / tool / permission event commits to settle
      await turnCtx.eventChain;

      if (this.abortedForCrashTest) {
        return;
      }

      const wasCancelled =
        turnCtx.cancelled ||
        this.shuttingDown ||
        promptRes.stopReason === "cancelled" ||
        promptRes.rewound;

      if (wasCancelled) {
        const cancelSemantics = promptRes.cancelSemantics ?? session.client.getCancelSemantics();
        // Respect Grok `cancelSemantics === "rewind"`: do NOT advance `synced_through_seq`
        // or contract/context injection markers because the engine rewound its history.
        if (!promptRes.rewound && cancelSemantics !== "rewind") {
          const latestSeq = this.mainDb.readLatestSeq(projectId);
          session.syncedThroughSeq = latestSeq;
          session.contractVersionInjected = composed.injectedContractVersion;
          session.contextVersionInjected = composed.injectedContextVersion;
          session.needsRehydration = false;
          this.mainDb.updateEngineSessionSync(session.engineSessionId, {
            syncedThroughSeq: latestSeq,
            contractVersionInjected: composed.injectedContractVersion,
            contextVersionInjected: composed.injectedContextVersion,
          });
        }

        // If the engine returned stopReason=cancelled without a prior CancelTurn command,
        // ensure the turn is cleanly transitioned to interrupted.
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
                type: "InterruptTurn",
                projectId,
                threadId,
                turnId,
                reason: promptRes.rewound ? "cancelled_rewound" : "cancelled_by_engine",
                inflightMessages: turnCtx.activeMessage
                  ? [
                      {
                        messageId: turnCtx.activeMessage.messageId,
                        text: turnCtx.activeMessage.text,
                      },
                    ]
                  : [],
              },
            });
          } catch {
            // Turn may already have been interrupted by CancelTurn
          }
        }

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
      if (repo && existsSync(cwd)) {
        try {
          const cp = await this.gitCheckpoint.createCheckpoint({
            repoId: repo.id,
            worktreePath: cwd,
            threadId,
            turnId,
            message: `anyprojects turn end thread=${threadId} turn=${turnId}`,
          });
          endCheckpointRef = cp.refName;
        } catch {
          endCheckpointRef = null;
        }
      }

      const completeRes = await this.commandQueue.enqueue({
        source: "runtime",
        command: {
          type: "CompleteTurn",
          projectId,
          threadId,
          turnId,
          endCheckpointRef,
        },
      });

      // Advance engine_sessions sync cursor & injected versions on clean completion
      session.syncedThroughSeq = completeRes.seq;
      session.contractVersionInjected = composed.injectedContractVersion;
      session.contextVersionInjected = composed.injectedContextVersion;
      session.turnsSinceContractInjection = composed.roleContractInjected
        ? 1
        : session.turnsSinceContractInjection + 1;
      session.needsRehydration = false;
      session.rehydrationReason = null;

      this.mainDb.updateEngineSessionSync(session.engineSessionId, {
        syncedThroughSeq: completeRes.seq,
        contractVersionInjected: composed.injectedContractVersion,
        contextVersionInjected: composed.injectedContextVersion,
      });

      // Run automatic cross-worktree conflict detection after each turn's end checkpoint
      if (repo && endCheckpointRef && existsSync(repo.rootPath)) {
        await this.detectAndPublishConflicts(projectId, repo);
      }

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

      const errorKind = err instanceof AcpEngineError ? err.kind : "UnknownEngineError";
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

  private async detectAndPublishConflicts(
    projectId: string,
    repo: ProjectRepository,
  ): Promise<void> {
    try {
      const state = this.commandQueue.getState();
      const worktrees = this.mainDb.listThreadWorktrees().filter((wt) => wt.repoId === repo.id);

      if (worktrees.length === 0) {
        return;
      }

      const checkpoints: Array<{ readonly threadId: string; readonly checkpointRef: string }> = [];
      let baseCommit: string | null = null;

      for (const wt of worktrees) {
        const th = state.threads[wt.threadId];
        if (!th || th.projectId !== projectId || th.status === "archived") {
          continue;
        }
        if (!baseCommit && wt.baseCommit) {
          baseCommit = wt.baseCommit;
        }
        if (th.latestCheckpointRef) {
          checkpoints.push({
            threadId: th.id,
            checkpointRef: th.latestCheckpointRef,
          });
        }
      }

      if (!baseCommit || checkpoints.length < 2) {
        return;
      }

      const result = await this.gitWorktree.detectAllWorktreeConflicts({
        repoPath: repo.rootPath,
        repoId: repo.id,
        baseCommit,
        checkpoints,
      });

      for (const [tid, nextConflicts] of Object.entries(result.conflictsByThread)) {
        const prevConflicts = state.conflicts[tid] ?? [];
        if (conflictsEqual(prevConflicts, nextConflicts)) {
          continue;
        }
        await this.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "UpdateConflicts",
            projectId,
            threadId: tid,
            conflicts: nextConflicts,
          },
        });
      }
    } catch {
      // Conflict detection is best-effort and must never fail a completed turn
    }
  }

  private async composePromptForTurn(
    thread: Thread,
    session: SessionHandle,
    turnId: string,
    userText: string,
    cwd: string,
    worktree: ThreadWorktreeInfo | null,
  ) {
    const caps = session.caps ?? {
      engine: session.engine,
      protocolVersion: 1,
      agentName: session.engine,
      agentVersion: "unknown",
      systemPrompt: "none" as const,
      fork: false,
      resume: false,
      load: false,
      additionalDirs: false,
      mcp: { stdio: true, http: false, sse: false },
      midTurnInject: false,
      promptQueueing: false,
      cancelSemantics: session.client.getCancelSemantics(),
      modelSwitch: session.client.getModelSwitchMode(),
    };

    const sharedContext = this.mainDb.readSharedContextState(thread.projectId);
    const priorTurns = this.mainDb.listTurnsForThread(thread.id).filter((t) => t.id !== turnId);
    const previousTurn = priorTurns[priorTurns.length - 1];
    const previousTurnInterrupted = previousTurn?.status === "interrupted";
    const previousInterruptReason = previousTurn?.errorDetail ?? null;
    const inboxSummaryLines = this.mainDb.listPendingInboxLines(thread.id);

    let rehydrationPacket: string | null = null;
    if (session.needsRehydration) {
      const priorMessages = this.mainDb
        .listMessagesForThread(thread.id)
        .filter((m) => m.turnId !== turnId);
      const priorTools = this.mainDb
        .listToolCallsForThread(thread.id)
        .filter((tc) => tc.turnId !== turnId);

      const firstUserMessage = priorMessages.find((m) => m.role === "user");
      const checkpointRef = thread.latestCheckpointRef ?? previousTurn?.endCheckpointRef ?? null;
      const baseCommit = worktree?.baseCommit ?? null;

      let gitDiffStat: string | null = null;
      let gitStatusShort: string | null = null;
      if (existsSync(cwd)) {
        if (baseCommit && checkpointRef) {
          gitDiffStat = await runReadOnlyGit(cwd, [
            "diff",
            "--stat",
            `${baseCommit}...${checkpointRef}`,
          ]);
        } else if (baseCommit) {
          gitDiffStat = await runReadOnlyGit(cwd, ["diff", "--stat", baseCommit]);
        } else {
          gitDiffStat = await runReadOnlyGit(cwd, ["diff", "--stat"]);
        }
        gitStatusShort = await runReadOnlyGit(cwd, ["status", "--short"]);
      }

      const spillFilePath = join(
        this.dataDir,
        "rehydration",
        `${thread.id}-gen${session.generation}.txt`,
      );

      const composedPacket = composeRehydrationPacket({
        threadId: thread.id,
        threadTitle: thread.title,
        role: thread.role,
        origin: thread.origin,
        generation: session.generation,
        targetEngine: session.engine,
        previousEngine: session.previousEngine,
        reason: session.rehydrationReason ?? "engine_switch",
        contractVersion: this.contractVersion,
        contextVersion: sharedContext.version,
        contextSnapshotText: sharedContext.snapshotText,
        taskDefinition: firstUserMessage?.text ?? thread.title,
        messages: priorMessages.map((m) => ({
          id: m.id,
          turnId: m.turnId,
          role: m.role,
          status: m.status,
          text: m.text,
          ordinal: m.ordinal ?? 0,
        })),
        ...(thread.latestCheckpointSummary
          ? {
              checkpointSummaries: [
                {
                  summary: thread.latestCheckpointSummary,
                  nextSteps: thread.finishNextSteps,
                },
              ],
            }
          : {}),
        toolCalls: priorTools.map((tc) => ({
          turnId: tc.turnId,
          toolName: tc.toolName,
          toolKind: tc.toolKind,
          status: tc.status,
          inputSummary: tc.inputSummary,
          ordinal: tc.ordinal ?? 0,
        })),
        baseBranch: worktree?.baseBranch ?? null,
        baseCommit,
        latestCheckpointRef: checkpointRef,
        gitDiffStat,
        gitStatusShort,
        lastCheckpointSummary: thread.latestCheckpointSummary,
        lastCheckpointNextSteps: thread.finishNextSteps,
        previousTurnInterrupted,
        previousInterruptReason,
        ...(this.maxDigestChars !== undefined ? { maxDigestChars: this.maxDigestChars } : {}),
        spillFilePath,
      });

      if (composedPacket.spilled && composedPacket.spillContent && composedPacket.spillFilePath) {
        await mkdir(dirname(composedPacket.spillFilePath), { recursive: true });
        await writeFile(composedPacket.spillFilePath, composedPacket.spillContent, "utf8");
      }

      rehydrationPacket = composedPacket.packet;
    }

    const injected =
      session.contractVersionInjected !== null
        ? {
            contract: session.contractVersionInjected,
            context: session.contextVersionInjected ?? 0,
          }
        : null;

    const contextDeltaText =
      injected !== null && injected.context < sharedContext.version
        ? this.mainDb.readSharedContextDelta(thread.projectId, injected.context)
        : null;

    return composeTurnPrompt({
      role: thread.role,
      caps,
      contractVersion: this.contractVersion,
      contextVersion: sharedContext.version,
      injected,
      contextSnapshotText: sharedContext.snapshotText,
      contextDeltaText,
      turnsSinceContractInjection: session.turnsSinceContractInjection,
      contractReinjectInterval: this.contractReinjectInterval,
      inboxSummaryLines,
      previousTurnInterrupted,
      previousInterruptReason,
      rehydrationPacket,
      userText,
    });
  }

  private async ensureSession(thread: Thread, cwd: string): Promise<SessionHandle> {
    const threadId = thread.id;
    const engine = thread.preferredEngine;
    const desiredModel = thread.preferredModel;
    const desiredEffort = thread.preferredEffort;

    let explicitRehydrationReason: RehydrationReason | null = null;
    let explicitPreviousEngine: EngineId | null = null;

    const existing = this.sessions.get(threadId);
    if (existing && !existing.client.isClosed()) {
      if (existing.engine === engine) {
        const configChanged = existing.model !== desiredModel || existing.effort !== desiredEffort;
        if (!configChanged) {
          return existing;
        }

        // Runtime model/effort switching for engines with modelSwitch === "runtime"
        if (existing.client.getModelSwitchMode() === "runtime") {
          const switchRes = await existing.client.setModelAndEffort({
            model: desiredModel,
            effort: desiredEffort,
            timeoutMs: this.initTimeoutMs,
          });
          if (switchRes.applied && !switchRes.requiresRespawn) {
            existing.model = desiredModel;
            existing.effort = desiredEffort;
            return existing;
          }
        }

        // Grok (`spawn-arg`) or runtime adapter returning requiresRespawn -> supersede & respawn + Rehydration
        explicitRehydrationReason = "model_respawn";
        explicitPreviousEngine = existing.engine;
        this.sessions.delete(threadId);
        this.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
        await this.disposeSessionHandle(existing);
      } else {
        explicitRehydrationReason = "engine_switch";
        explicitPreviousEngine = existing.engine;
        this.sessions.delete(threadId);
        this.mainDb.updateEngineSessionStatus(existing.engineSessionId, "superseded");
        await this.disposeSessionHandle(existing);
      }
    } else if (existing) {
      this.sessions.delete(threadId);
      await this.disposeSessionHandle(existing);
    }

    const latestDbSession = this.mainDb.getLatestEngineSession(threadId);
    const canTryLoadSession =
      explicitRehydrationReason === null &&
      latestDbSession !== null &&
      latestDbSession.status === "active" &&
      latestDbSession.engine === engine &&
      latestDbSession.acpSessionId !== null;

    const spawnOptions: EngineSpawnOptions = {
      ...(desiredModel ? { model: desiredModel } : {}),
      ...(desiredEffort ? { effort: desiredEffort } : {}),
    };

    const { client, getShimmed } = this.createAcpClient(threadId, engine, cwd, spawnOptions);
    const roleContractAppend = buildRoleContract(thread.role, this.contractVersion);

    let shimmedRef: ShimmedProcess | null = null;

    try {
      const initRes = await client.initialize({ timeoutMs: this.initTimeoutMs });
      shimmedRef = getShimmed();
      const caps = initRes.caps;
      const systemPromptAppend = caps.systemPrompt === "append" ? roleContractAppend : null;

      // Attempt session/load when resuming a still-active same-engine session after daemon restart
      if (canTryLoadSession && latestDbSession && caps.load && latestDbSession.acpSessionId) {
        try {
          await client.loadSession({
            sessionId: latestDbSession.acpSessionId,
            cwd,
            systemPromptAppend,
            timeoutMs: this.initTimeoutMs,
          });

          if (caps.modelSwitch === "runtime" && (desiredModel || desiredEffort)) {
            await client
              .setModelAndEffort({
                model: desiredModel,
                effort: desiredEffort,
                timeoutMs: this.initTimeoutMs,
              })
              .catch(() => undefined);
          }

          return this.registerSessionHandle({
            threadId,
            engine,
            model: desiredModel,
            effort: desiredEffort,
            cwd,
            client,
            caps,
            shimmed: shimmedRef,
            dbRow: latestDbSession,
            needsRehydration: false,
            rehydrationReason: null,
            previousEngine: null,
          });
        } catch {
          // session/load failed or expired -> mark old session `expired` and fall back to next generation + Rehydration!
          this.mainDb.updateEngineSessionStatus(latestDbSession.id, "expired");
          explicitRehydrationReason = "session_load_failed";
          explicitPreviousEngine = latestDbSession.engine;
        }
      }

      // Mandatory primary path: create next generation and inject Rehydration Packet whenever prior session/history exists
      const generation = this.mainDb.getNextEngineSessionGeneration(threadId);
      const engineSessionId = this.nextId();

      const newSessRes = await client.newSession({
        cwd,
        systemPromptAppend,
        timeoutMs: this.initTimeoutMs,
      });

      if (caps.modelSwitch === "runtime" && (desiredModel || desiredEffort)) {
        await client
          .setModelAndEffort({
            model: desiredModel,
            effort: desiredEffort,
            timeoutMs: this.initTimeoutMs,
          })
          .catch(() => undefined);
      }

      const priorMessageCount = this.mainDb.listMessagesForThread(threadId).length;
      const hasPriorSessionOrHistory = latestDbSession !== null || priorMessageCount > 1;
      const rehydrationReason: RehydrationReason | null =
        explicitRehydrationReason ??
        (latestDbSession !== null
          ? latestDbSession.engine !== engine
            ? "engine_switch"
            : latestDbSession.status === "crashed"
              ? "crash_recovery"
              : latestDbSession.status === "expired"
                ? "session_expired"
                : "model_respawn"
          : hasPriorSessionOrHistory
            ? "crash_recovery"
            : null);

      const previousEngine = explicitPreviousEngine ?? latestDbSession?.engine ?? null;

      let dbRow!: EngineSessionRow;
      this.mainDb.writer.transaction(() => {
        this.mainDb.supersedeActiveEngineSessions(threadId, "superseded");
        dbRow = this.mainDb.createEngineSession({
          id: engineSessionId,
          threadId,
          engine,
          acpSessionId: newSessRes.sessionId,
          generation,
          syncedThroughSeq: latestDbSession?.syncedThroughSeq ?? 0,
          contractVersionInjected: null,
          contextVersionInjected: null,
          cliVersion: caps.agentVersion || "unknown",
          status: "active",
          createdAt: this.now(),
        });
      })();

      return this.registerSessionHandle({
        threadId,
        engine,
        model: desiredModel,
        effort: desiredEffort,
        cwd,
        client,
        caps,
        shimmed: shimmedRef,
        dbRow,
        needsRehydration: hasPriorSessionOrHistory,
        rehydrationReason,
        previousEngine,
      });
    } catch (err) {
      shimmedRef = shimmedRef ?? getShimmed();
      try {
        await client.close({ timeoutMs: 2_000 });
      } catch {
        // ignore
      }
      if (shimmedRef) {
        try {
          await shimmedRef.stop(2_000);
        } catch {
          // ignore
        }
        this.mainDb.deleteProcess(shimmedRef.pid);
      }
      throw err;
    }
  }

  private createAcpClient(
    threadId: string,
    engine: EngineId,
    cwd: string,
    spawnOptions: EngineSpawnOptions,
  ): { readonly client: AcpSessionClient; readonly getShimmed: () => ShimmedProcess | null } {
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

    const dynamicSpec = this.engineSpecFactory?.(engine, spawnOptions);
    const specOverride = dynamicSpec ?? this.engineSpecs[engine];
    const client = new AcpSessionClient({
      engine,
      cwd,
      spawner,
      spawnOptions,
      spawnStagger: this.spawnStagger,
      defaultRequestTimeoutMs: this.initTimeoutMs,
      ...(specOverride !== undefined ? { spec: specOverride } : {}),
      ...(this.extraEnv !== undefined ? { env: this.extraEnv } : {}),
    });

    return { client, getShimmed: () => shimmedRef };
  }

  private registerSessionHandle(params: {
    readonly threadId: string;
    readonly engine: EngineId;
    readonly model: string | null;
    readonly effort: string | null;
    readonly cwd: string;
    readonly client: AcpSessionClient;
    readonly caps: EngineCaps;
    readonly shimmed: ShimmedProcess | null;
    readonly dbRow: EngineSessionRow;
    readonly needsRehydration: boolean;
    readonly rehydrationReason: RehydrationReason | null;
    readonly previousEngine: EngineId | null;
  }): SessionHandle {
    const {
      threadId,
      engine,
      model,
      effort,
      cwd,
      client,
      caps,
      shimmed,
      dbRow,
      needsRehydration,
      rehydrationReason,
      previousEngine,
    } = params;

    const priorTurnsOnSession = this.mainDb.countTurnsForEngineSession(dbRow.id);

    const handle: SessionHandle = {
      threadId,
      engine,
      model,
      effort,
      cwd,
      client,
      engineSessionId: dbRow.id,
      generation: dbRow.generation,
      caps,
      shimmed,
      initialized: true,
      acpSessionId: dbRow.acpSessionId,
      syncedThroughSeq: dbRow.syncedThroughSeq,
      contractVersionInjected: dbRow.contractVersionInjected,
      contextVersionInjected: dbRow.contextVersionInjected,
      turnsSinceContractInjection: priorTurnsOnSession,
      needsRehydration,
      rehydrationReason,
      previousEngine,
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
            .run(dbRow.id);
        } catch {
          // ignore if DB closed
        }
      }
    });

    this.sessions.set(threadId, handle);
    return handle;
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
        this.wsGateway.appendStreamDelta(active.messageId, projectId, threadId, event.text);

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
            typeof outputPayload === "string" ? outputPayload : JSON.stringify(outputPayload);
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
