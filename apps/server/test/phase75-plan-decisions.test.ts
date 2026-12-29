import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  computeVerificationSpecHash,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type DecisionOption,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlanNodeInput,
  isClientFrameAllowedForAuthContext,
  isCommandAllowedForRemoteScope,
  type OutboxEffect,
  summarizeExecutionPlan,
  type VerificationCommandSpec,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink, JournalDb, MainDb } from "../src/db/index.js";
import type { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  isAutoIntegrationPlan,
  validateExecutionPlanSpec,
} from "../src/orchestrator/execution-plan.js";
import {
  createEmptyOrchestratorState,
  decide,
  type OrchestratorState,
  runStartupRecovery,
} from "../src/orchestrator/index.js";
import { getStateIndex } from "../src/orchestrator/state-machine/state-index.js";
import {
  deriveWorkRequestView,
  workRequestChanges,
} from "../src/orchestrator/work-request-view.js";
import {
  composeCrossRepoContractBarrierPreamble,
  composeDecisionAnswerPrompt,
} from "../src/prompt/composer.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { isSupersededNotification } from "../src/runtime/daemon-lifecycle.js";
import {
  DEFAULT_QUESTION_BATCH_WINDOW_MS,
  InboxScheduler,
} from "../src/runtime/inbox-scheduler.js";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSeqIds(prefix = "p75"): () => string {
  let n = 0;
  return () => `${prefix}-${++n}`;
}

function must<T>(val: T | undefined | null, label: string): T {
  if (val === undefined || val === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return val;
}

function findOutboxEffects<T extends OutboxEffect["effectType"]>(
  effects: readonly OutboxEffect[],
  effectType: T,
): Array<Extract<OutboxEffect, { readonly effectType: T }>> {
  return effects.filter(
    (e): e is Extract<OutboxEffect, { readonly effectType: T }> => e.effectType === effectType,
  );
}

function commitDecide(
  sink: EventSink,
  state: OrchestratorState,
  command: Parameters<typeof decide>[1],
  commandId: string,
  now: number,
  nextId: () => string,
) {
  const res = decide(state, command, { now, commandId, nextId });
  sink.commit({
    commandId,
    commandType: command.type,
    projectId:
      "projectId" in command && typeof command.projectId === "string"
        ? command.projectId
        : CHAT_SCOPE,
    events: res.events,
    outboxEffects: res.outboxEffects,
    now,
  });
  return res;
}

function makeVerificationCommands(includeContract = false): VerificationCommandSpec[] {
  return [
    ...(includeContract
      ? [
          {
            id: "cmd-contract",
            label: "Contract Tests",
            executable: "pnpm",
            args: ["test:contract"],
            stages: ["contract"] as const,
            networkMode: "loopback" as const,
            timeoutMs: 60_000,
          },
        ]
      : []),
    {
      id: "cmd-test",
      label: "Unit Tests",
      executable: "pnpm",
      args: ["test"],
      stages: ["implement"] as const,
      networkMode: "loopback" as const,
      timeoutMs: 60_000,
    },
  ];
}

function setupDbHarness() {
  const dir = makeTempDir("anyprojects-p75-");
  const mainDb = new MainDb(join(dir, "main.db"));
  const journalDb = new JournalDb(join(dir, "journal.db"));
  const sink = new EventSink(mainDb);
  cleanups.push(() => {
    journalDb.close();
    mainDb.close();
  });
  return { dir, db: mainDb, journalDb, sink };
}

function seedProject(
  nextId: () => string,
  options?: {
    readonly isNonGit?: boolean;
    readonly withContractCmd?: boolean;
    readonly extraRepoId?: string;
    readonly extraRepoContractCmd?: boolean;
  },
) {
  const { db, journalDb, sink } = setupDbHarness();
  let state = createEmptyOrchestratorState();
  let t = 1000;

  if (options?.isNonGit) {
    state = commitDecide(
      sink,
      state,
      {
        type: "CreateProject",
        projectId: "proj-1",
        primaryThreadId: "coord-1",
        name: "NonGitProj",
        rootPath: "/tmp/non-git",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
      `cmd-${++t}`,
      t,
      nextId,
    ).nextState;
    return { db, journalDb, sink, state, now: () => ++t };
  }

  state = commitDecide(
    sink,
    state,
    {
      type: "CreateProject",
      projectId: "proj-1",
      repoId: "repo-1",
      primaryThreadId: "coord-1",
      name: "P75Project",
      rootPath: "/tmp/p75-repo-1",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    },
    `cmd-${++t}`,
    t,
    nextId,
  ).nextState;

  state = commitDecide(
    sink,
    state,
    {
      type: "UpdateRepositoryVerificationSpec",
      projectId: "proj-1",
      repoId: "repo-1",
      commands: makeVerificationCommands(Boolean(options?.withContractCmd)),
    },
    `cmd-${++t}`,
    t,
    nextId,
  ).nextState;

  if (options?.extraRepoId) {
    state = commitDecide(
      sink,
      state,
      {
        type: "AttachRepository",
        projectId: "proj-1",
        repoId: options.extraRepoId,
        rootPath: `/tmp/${options.extraRepoId}`,
        defaultBaseBranch: "main",
      },
      `cmd-${++t}`,
      t,
      nextId,
    ).nextState;
    state = commitDecide(
      sink,
      state,
      {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-1",
        repoId: options.extraRepoId,
        commands: makeVerificationCommands(Boolean(options?.extraRepoContractCmd)),
      },
      `cmd-${++t}`,
      t,
      nextId,
    ).nextState;
  }

  return { db, journalDb, sink, state, now: () => ++t };
}

function makeStubGitWorktree(): GitWorktreeService {
  return {
    resolveBranchStartTarget: vi.fn(async () => ({
      commit: "base-sha-001",
      baseBranch: "main",
      remoteTrackingRef: null,
    })),
    resolveCommit: vi.fn(async (_root: string, ref: string) => ref),
  } as unknown as GitWorktreeService;
}

async function createAndStartWorker(
  queue: CommandQueue,
  workerThreadId: string,
  turnId: string,
  nextId: () => string,
) {
  await queue.enqueue({
    source: "external",
    command: {
      type: "CreateThread",
      projectId: "proj-1",
      threadId: workerThreadId,
      repoId: "repo-1",
      role: "worker",
      origin: "spawned",
      title: workerThreadId,
      preferredEngine: "codex",
    },
  });
  await queue.enqueue({
    source: "runtime",
    command: {
      type: "SendPrompt",
      projectId: "proj-1",
      threadId: workerThreadId,
      turnId,
      userMessageId: nextId(),
      text: "do work",
      triggerKind: "handover",
    },
  });
  await queue.enqueue({
    source: "runtime",
    command: {
      type: "DispatchTurn",
      projectId: "proj-1",
      threadId: workerThreadId,
      turnId,
      engineSessionId: null,
    },
  });
  await queue.enqueue({
    source: "runtime",
    command: {
      type: "StartTurnStreaming",
      projectId: "proj-1",
      threadId: workerThreadId,
      turnId,
    },
  });
}

async function completeQueuedTurn(
  queue: CommandQueue,
  threadId: string,
  turnId: string,
  endCheckpointRef?: string,
) {
  await queue.enqueue({
    source: "runtime",
    command: { type: "DispatchTurn", projectId: "proj-1", threadId, turnId, engineSessionId: null },
  });
  await queue.enqueue({
    source: "runtime",
    command: { type: "StartTurnStreaming", projectId: "proj-1", threadId, turnId },
  });
  return queue.enqueue({
    source: "runtime",
    command: {
      type: "CompleteTurn",
      projectId: "proj-1",
      threadId,
      turnId,
      ...(endCheckpointRef !== undefined ? { endCheckpointRef } : {}),
    },
  });
}

function completeDecidedTurn(
  sink: EventSink,
  state: OrchestratorState,
  threadId: string,
  turnId: string,
  now: () => number,
  nextId: () => string,
  endCheckpointRef?: string,
) {
  let s = commitDecide(
    sink,
    state,
    { type: "DispatchTurn", projectId: "proj-1", threadId, turnId, engineSessionId: null },
    `dsp-${nextId()}`,
    now(),
    nextId,
  ).nextState;
  s = commitDecide(
    sink,
    s,
    { type: "StartTurnStreaming", projectId: "proj-1", threadId, turnId },
    `str-${nextId()}`,
    now(),
    nextId,
  ).nextState;
  return commitDecide(
    sink,
    s,
    {
      type: "CompleteTurn",
      projectId: "proj-1",
      threadId,
      turnId,
      ...(endCheckpointRef !== undefined ? { endCheckpointRef } : {}),
    },
    `cmp-${nextId()}`,
    now(),
    nextId,
  );
}

afterEach(async () => {
  vi.useRealTimers();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Phase 7.5 & 8 Orchestrator, Inbox Compression, MCP, and Recovery", () => {
  it.each(["Coordinator先行", "完了前Dismiss"])(
    "停止通知単位で一度だけ昇格する %s",
    async (scenario) => {
      const nextId = makeSeqIds("race");
      const { db, sink, now } = seedProject(nextId);
      const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now });
      const scheduler = new InboxScheduler({
        mainDb: db,
        commandQueue: queue,
        nextId,
        debounceMs: 60000,
      });
      cleanups.push(() => scheduler.close());
      const projectId = "proj-1",
        threadId = "coord-1";
      await createAndStartWorker(queue, "w-1", "tw", nextId);
      const block = async (turnId: string) => {
        await queue.enqueue({
          source: "external",
          command: {
            type: "RecordWorkerFinished",
            projectId,
            workerThreadId: "w-1",
            turnId,
            status: "blocked",
            summary: "blocked",
            nextSteps: null,
          },
        });
        await scheduler.flushInboxNow(projectId, threadId);
        const turn = queue.getActiveTurnForThread(threadId);
        if (!turn) throw Error("missing coordinator turn");
        return turn.id;
      };
      const finish = (turnId: string) =>
        queue.enqueue({
          source: "runtime",
          command: { type: "CompleteTurn", projectId, threadId: "w-1", turnId },
        });
      const questions = () =>
        Object.values(queue.getState().decisions).filter(
          (d) => d.kind === "question" && d.status === "pending",
        );
      const coord = await block("tw");
      if (scenario === "Coordinator先行") {
        await completeQueuedTurn(queue, threadId, coord);
        expect(questions()).toHaveLength(0);
        await finish("tw");
        expect(questions()).toHaveLength(1);
        return;
      }
      await finish("tw");
      await queue.enqueue({
        source: "external",
        command: {
          type: "EscalateDecision",
          projectId,
          coordinatorThreadId: threadId,
          decisionId: "manual",
          blockedThreadIds: ["w-1"],
          question: "Choose",
          options: [
            { id: "reply", label: "Reply", riskLevel: "low" },
            { id: "dismiss", label: "Dismiss", riskLevel: "low", action: "dismiss" },
          ],
        },
      });
      await queue.enqueue({
        source: "external",
        command: { type: "ResolveDecision", projectId, decisionId: "manual", optionId: "dismiss" },
      });
      await completeQueuedTurn(queue, threadId, coord);
      expect(questions()).toHaveLength(0);
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "SendPrompt",
          projectId,
          threadId: "w-1",
          turnId: "again",
          userMessageId: nextId(),
          text: "retry",
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "DispatchTurn",
          projectId,
          threadId: "w-1",
          turnId: "again",
          engineSessionId: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: { type: "StartTurnStreaming", projectId, threadId: "w-1", turnId: "again" },
      });
      const second = await block("again");
      await finish("again");
      await completeQueuedTurn(queue, threadId, second);
      expect(questions()).toHaveLength(1);
    },
  );
  it("未信頼通知は保留し、Context 提案のある blocked を一度だけ昇格して Dismiss 後は再生成しない", async () => {
    const nextId = makeSeqIds("split");
    const { db, sink, now } = seedProject(nextId);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now });
    const scheduler = new InboxScheduler({
      mainDb: db,
      commandQueue: queue,
      nextId,
      debounceMs: 60000,
    });
    cleanups.push(() => scheduler.close());
    const projectId = "proj-1",
      threadId = "coord-1";
    await createAndStartWorker(queue, "w-1", "tw", nextId);
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        projectId,
        threadId,
        itemId: "external",
        kind: "subscription",
        refId: "ext",
        refRev: 1,
        wakes: true,
        trustLevel: "untrusted",
      },
    });
    await queue.enqueue({
      source: "external",
      command: {
        type: "RecordWorkerFinished",
        projectId,
        workerThreadId: "w-1",
        turnId: "tw",
        status: "blocked",
        summary: "blocked",
        nextSteps: "Choose a branch",
      },
    });
    await queue.enqueue({
      source: "runtime",
      command: { type: "CompleteTurn", projectId, threadId: "w-1", turnId: "tw" },
    });
    expect(scheduler.getPendingNotificationPointers(threadId).map((p) => p.refId)).toEqual(["w-1"]);
    await scheduler.flushInboxNow(projectId, threadId);
    const trusted = queue.getActiveTurnForThread(threadId);
    if (!trusted) throw new Error("missing trusted turn");
    expect(trusted.trustLevel).toBe("trusted");
    expect(queue.getState().inboxItems.external?.status).toBe("pending");
    const questions = () =>
      Object.values(queue.getState().decisions).filter(
        (d) => d.threadId === "w-1" && d.kind === "question",
      );
    await queue.enqueue({
      source: "external",
      command: {
        type: "ProposeContextUpdate",
        projectId,
        proposalId: "proposal",
        workerThreadId: "w-1",
        targetDoc: "decisions",
        title: "Sample",
        body: "Context",
      },
    });
    expect(queue.getState().decisions["decision:ctx:proposal"]?.status).toBe("pending");
    expect(questions()).toHaveLength(0);
    await completeQueuedTurn(queue, threadId, trusted.id);
    expect(questions()).toMatchObject([
      { reason: "needs_input", status: "pending", question: "Choose a branch" },
    ]);
    const question = questions()[0];
    if (!question) throw new Error("missing question");
    await queue.enqueue({
      source: "external",
      command: { type: "ResolveDecision", projectId, decisionId: question.id, optionId: "dismiss" },
    });
    expect(questions()[0]?.status).toBe("resolved");
    expect(queue.getState().threads["w-1"]?.status).toBe("blocked");
    await scheduler.flushInboxNow(projectId, threadId);
    const proposalTurn = queue.getActiveTurnForThread(threadId);
    if (!proposalTurn) throw new Error("missing proposal turn");
    expect(proposalTurn.trustLevel).toBe("trusted");
    await completeQueuedTurn(queue, threadId, proposalTurn.id);
    expect(await scheduler.flushInboxNow(projectId, threadId)).toBeNull();
    expect(queue.getState().inboxItems.external?.status).toBe("pending");
    expect(questions()).toHaveLength(1);
  });
  it("Safe Mode では自律起動を止めても待機中のユーザー入力は配送する", async () => {
    const nextId = makeSeqIds("safe");
    const { db, sink, now } = seedProject(nextId);
    const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now });
    const scheduler = new InboxScheduler({
      mainDb: db,
      commandQueue: queue,
      isSafeMode: () => true,
      nextId,
    });
    cleanups.push(() => scheduler.close());
    const projectId = "proj-1",
      threadId = "coord-1";
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "EnqueueInboxItem",
        projectId,
        threadId,
        itemId: "wake",
        kind: "worker_finished",
        refId: "w",
        refRev: 1,
        wakes: true,
      },
    });
    expect(await scheduler.flushInboxNow(projectId, threadId)).toBeNull();
    expect(queue.hasWakingPendingInboxForThread(threadId)).toBe(true);
    expect(queue.getActiveTurnForThread(threadId)).toBeUndefined();
    const prompt = (turnId: string) =>
      scheduler.handleCoordinatorUserPrompt(nextId(), {
        type: "SendPrompt",
        projectId,
        threadId,
        turnId,
        userMessageId: nextId(),
        text: turnId,
      });
    await prompt("first");
    await prompt("second");
    expect(scheduler.getQueuedUserPromptCount(threadId)).toBe(1);
    await completeQueuedTurn(queue, threadId, "first");
    await vi.waitFor(() => expect(queue.getActiveTurnForThread(threadId)?.id).toBe("second"));
    expect(scheduler.getQueuedUserPromptCount(threadId)).toBe(0);
  });

  describe("AC-751: InboxScheduler completion batching", () => {
    it.each([
      "single",
      "deadline",
      "late-question",
      "external-first",
      "last",
      "stopped",
      "questions",
      "mixed",
      "busy",
      "steer",
      "reminder",
      "restart",
    ] as const)("完了通知と質問の発火時刻 %s", async (mode) => {
      vi.useFakeTimers();

      const { db, sink } = setupDbHarness();
      const nextId = makeSeqIds("inbox");

      const queue = new CommandQueue({
        mainDb: db,
        eventSink: sink,
        nextId,
        now: () => Date.now(),
      });
      const scheduler = new InboxScheduler({
        commentCoalesceMs: 30000,
        ...(mode === "external-first" ? { triage: async () => "" } : {}),
        mainDb: db,
        commandQueue: queue,
        nextId,
      });
      cleanups.push(() => scheduler.close());

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "InboxProj",
          rootPath: "/tmp/inbox-proj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });

      const count = mode === "single" ? 1 : mode === "steer" ? 2 : 3;
      for (let i = 1; i <= count; i++)
        await createAndStartWorker(queue, `w-${i}`, `t-${i}`, nextId);
      const finish = (i: number, status: "done" | "needs_input" = "done") =>
        queue.enqueue({
          source: "external",
          command: {
            type: "RecordWorkerFinished",
            projectId: "proj-1",
            workerThreadId: `w-${i}`,
            turnId: `t-${i}`,
            status,
            summary: `report-${i}`,
            nextSteps: null,
          },
        });
      const turn = () => queue.getActiveTurnForThread("coord-1");
      if (mode === "busy")
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "SendPrompt",
            projectId: "proj-1",
            threadId: "coord-1",
            turnId: "busy",
            userMessageId: nextId(),
            text: "busy",
            triggerKind: "user",
          },
        });
      if (mode === "steer") {
        await finish(2);
        await queue.enqueue({
          source: "runtime",
          command: { type: "CompleteTurn", projectId: "proj-1", threadId: "w-2", turnId: "t-2" },
        });
        await vi.advanceTimersByTimeAsync(10000);
        await completeQueuedTurn(queue, "coord-1", turn()?.id ?? "");
        await queue.enqueue({
          source: "external",
          command: {
            type: "SteerWorker",
            projectId: "proj-1",
            workerThreadId: "w-2",
            turnId: "again",
            userMessageId: nextId(),
            feedbackPrompt: "修正",
          },
        });
        await finish(1);
        await vi.advanceTimersByTimeAsync(9999);
        expect(turn()).toBeUndefined();
        await queue.enqueue({
          source: "external",
          command: {
            type: "RecordWorkerFinished",
            projectId: "proj-1",
            workerThreadId: "w-2",
            turnId: "again",
            status: "done",
            summary: "fixed",
            nextSteps: null,
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(turn()?.triggerKind).toBe("inbox");
        return;
      }
      if (mode === "external-first") {
        await queue.enqueue({
          source: "external",
          command: {
            type: "CreateSubscription",
            projectId: "proj-1",
            subscriptionId: "sub-pr",
            name: "PR Watcher",
            config: { source: "github_pr", repo: "acme/app", events: ["opened"] },
            enabled: true,
          },
        });
        await queue.enqueue({
          source: "runtime",
          command: {
            type: "RecordSubscriptionTrigger",
            projectId: "proj-1",
            coordinatorThreadId: "coord-1",
            inboxItemId: "external",
            cursorStateJson: "{}",
            triggeredAt: Date.now(),
            trigger: {
              subscriptionId: "sub-pr",
              source: "github_pr",
              dedupeKey: "github_pr:acme/app#42:opened",
              summary: "PR #42",
              body: "PR #42",
              url: "https://github.com/acme/app/pull/42",
              trustLevel: "untrusted",
            },
          },
        });
        expect(queue.getState().inboxItems.external).toMatchObject({
          wakes: true,
          trustLevel: "untrusted",
        });
        await vi.advanceTimersByTimeAsync(100);
        await finish(1);
        await vi.advanceTimersByTimeAsync(400);
        expect(turn()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(9599);
        expect(turn()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(turn()?.triggerKind).toBe("inbox");
        expect(queue.getState().inboxItems.external?.status).toBe("pending");
        return;
      }
      const received = Date.now();
      await finish(1, mode === "questions" ? "needs_input" : "done");
      expect(db.listInboxItems("coord-1")[0]?.receivedAt).toBe(received);
      if (mode === "late-question") {
        await vi.advanceTimersByTimeAsync(9900);
        await finish(2, "needs_input");
        await vi.advanceTimersByTimeAsync(99);
        expect(turn()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(turn()?.triggerKind).toBe("inbox");
        expect(queue.getDeliveredInboxItemsForTurn("coord-1", turn()?.id ?? "")).toHaveLength(2);
        return;
      }
      if (mode === "restart" || mode === "reminder") {
        await vi.advanceTimersByTimeAsync(2000);
        if (mode === "restart") {
          scheduler.close();
          const resumed = new InboxScheduler({ mainDb: db, commandQueue: queue, nextId });
          cleanups.push(() => resumed.close());
          resumed.resumeSubscriptionWindows();
        } else {
          const pending = queue.getPendingInboxItemsForThread.bind(queue);
          const first = pending("coord-1")[0];
          if (!first) throw new Error("missing completion");
          const mock = vi.spyOn(queue, "getPendingInboxItemsForThread").mockImplementation((id) => [
            ...pending(id),
            {
              ...first,
              id: "later",
              kind: "reminder",
              scheduledBy: "coordinator",
              receivedAt: received,
            },
          ]);
          scheduler.resumePendingInboxes();
          mock.mockRestore();
        }
        await vi.advanceTimersByTimeAsync(7999);
        expect(turn()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
        expect(turn()?.triggerKind).toBe("inbox");
        return;
      }
      if (mode === "busy") {
        await vi.advanceTimersByTimeAsync(11000);
        await completeQueuedTurn(queue, "coord-1", "busy");
        await vi.advanceTimersByTimeAsync(0);
        expect(turn()?.triggerKind).toBe("inbox");
        return;
      }
      if (mode === "last" || mode === "deadline" || mode === "stopped") {
        await vi.advanceTimersByTimeAsync(2000);
        await finish(2);
        await vi.advanceTimersByTimeAsync(mode === "deadline" ? 7999 : 2000);
        expect(turn()).toBeUndefined();
        if (mode === "last") await finish(3);
        if (mode === "stopped")
          await queue.enqueue({
            source: "runtime",
            command: {
              type: "CompleteTurn",
              projectId: "proj-1",
              threadId: "w-3",
              turnId: "t-3",
            },
          });
        await vi.advanceTimersByTimeAsync(mode === "deadline" ? 1 : 0);
      } else {
        if (mode === "mixed") {
          await vi.advanceTimersByTimeAsync(1000);
          await finish(2, "needs_input");
        }
        await vi.advanceTimersByTimeAsync(300);
        if (mode === "questions") await finish(2, "needs_input");
        await vi.advanceTimersByTimeAsync(199);
        expect(turn()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(turn()?.triggerKind).toBe("inbox");
      expect(
        Object.values(queue.getState().inboxItems).filter((i) => i.deliveredTurnId === turn()?.id),
      ).toHaveLength(mode === "single" ? 1 : mode === "last" ? 3 : 2);
    });

    it("質問は兄弟の完了を待たず、外部通知と混在させない", async () => {
      expect(DEFAULT_QUESTION_BATCH_WINDOW_MS).toBe(10_000);
      vi.useFakeTimers();

      const { db, sink } = setupDbHarness();
      const nextId = makeSeqIds("inbox");

      const queue = new CommandQueue({
        mainDb: db,
        eventSink: sink,
        nextId,
        now: () => Date.now(),
      });
      const scheduler = new InboxScheduler({
        mainDb: db,
        commandQueue: queue,
        debounceMs: 20,
        questionBatchWindowMs: 500,
        nextId,
      });
      cleanups.push(() => scheduler.close());

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "InboxProj",
          rootPath: "/tmp/inbox-proj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await createAndStartWorker(queue, "w-1", "turn-w-1", nextId);
      await createAndStartWorker(queue, "w-2", "turn-w-2", nextId);

      // 先着の外部通知で開いた debounce 窓は trusted の完了待ちに引き継がない。
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-1",
          threadId: "coord-1",
          itemId: "external",
          kind: "subscription",
          refId: "ext",
          refRev: 1,
          wakes: true,
          trustLevel: "untrusted",
        },
      });
      const result = await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "turn-w-1",
          status: "needs_input",
          summary: "Which auth library?",
          nextSteps: null,
        },
      });

      const finished = result.events.find((event) => event.eventType === "WorkerFinished");
      if (!finished) throw new Error("missing finish");
      expect(isSupersededNotification(finished, result.events, result.state)).toBe(true);
      expect(isSupersededNotification(finished, [finished], result.state)).toBe(false);
      await vi.advanceTimersByTimeAsync(20);
      expect(queue.getActiveTurnForThread("coord-1")?.triggerKind).toBe("inbox");
      expect(queue.getState().inboxItems.external?.status).toBe("pending");
    });

    it("flushes held worker_finished batch when questionBatchWindowMs expires even if sibling still runs", async () => {
      vi.useFakeTimers();

      const { db, sink } = setupDbHarness();
      const nextId = makeSeqIds("inbox-exp");

      const queue = new CommandQueue({
        mainDb: db,
        eventSink: sink,
        nextId,
        now: () => Date.now(),
      });
      const scheduler = new InboxScheduler({
        mainDb: db,
        commandQueue: queue,
        debounceMs: 20,
        questionBatchWindowMs: 200,
        nextId,
      });
      cleanups.push(() => scheduler.close());

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "InboxExp",
          rootPath: "/tmp/inbox-exp",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await createAndStartWorker(queue, "w-1", "turn-w-1", nextId);
      await createAndStartWorker(queue, "w-2", "turn-w-2", nextId);

      await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "turn-w-1",
          status: "done",
          summary: "Q1",
          nextSteps: null,
        },
      });

      await vi.advanceTimersByTimeAsync(150);
      expect(queue.getActiveTurnForThread("coord-1")).toBeUndefined();

      await vi.advanceTimersByTimeAsync(60);
      expect(queue.getActiveTurnForThread("coord-1")?.triggerKind).toBe("inbox");
    });

    it("wakes immediately for urgent question item during batch hold", async () => {
      vi.useFakeTimers();

      const { db, sink } = setupDbHarness();
      const nextId = makeSeqIds("inbox-urg");

      const queue = new CommandQueue({
        mainDb: db,
        eventSink: sink,
        nextId,
        now: () => Date.now(),
      });
      const scheduler = new InboxScheduler({
        mainDb: db,
        commandQueue: queue,
        debounceMs: 20,
        questionBatchWindowMs: 5000,
        nextId,
      });
      cleanups.push(() => scheduler.close());

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "InboxUrg",
          rootPath: "/tmp/inbox-urg",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await createAndStartWorker(queue, "w-1", "turn-w-1", nextId);
      await createAndStartWorker(queue, "w-2", "turn-w-2", nextId);

      await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "turn-w-1",
          status: "done",
          summary: "Q1",
          nextSteps: null,
        },
      });
      await vi.advanceTimersByTimeAsync(30);
      expect(queue.getActiveTurnForThread("coord-1")).toBeUndefined();

      await queue.enqueue({
        source: "runtime",
        command: {
          type: "EnqueueInboxItem",
          projectId: "proj-1",
          threadId: "coord-1",
          itemId: "urg-1",
          kind: "worker_question",
          refId: "w-1",
          refRev: 1,
          summary: "Urgent failure",
          wakes: true,
        },
      });
      await vi.advanceTimersByTimeAsync(25);
      expect(queue.getActiveTurnForThread("coord-1")?.triggerKind).toBe("inbox");
    });

    it("keeps normal debounce behavior when questionBatchWindowMs is 0", async () => {
      vi.useFakeTimers();

      const { db, sink } = setupDbHarness();
      const nextId = makeSeqIds("inbox-zero");
      let t = 1000;
      const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now: () => ++t });
      const scheduler = new InboxScheduler({
        mainDb: db,
        commandQueue: queue,
        debounceMs: 20,
        questionBatchWindowMs: 0,
        nextId,
      });
      cleanups.push(() => scheduler.close());

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "InboxZero",
          rootPath: "/tmp/inbox-zero",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await createAndStartWorker(queue, "w-1", "turn-w-1", nextId);
      await createAndStartWorker(queue, "w-2", "turn-w-2", nextId);

      await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "turn-w-1",
          status: "needs_input",
          summary: "Q1",
          nextSteps: null,
        },
      });

      await vi.advanceTimersByTimeAsync(25);
      expect(queue.getActiveTurnForThread("coord-1")?.triggerKind).toBe("inbox");
    });
  });

  describe("AC-751 & AC-803: escalate_decision MCP, atomic answer propagation, and routing recommendation apply", () => {
    it("escalates compressed question via MCP, resumes all blocked threads with [Decision Answer], appends decisions doc, and applies routing_recommendation", async () => {
      const { dir, db, sink } = setupDbHarness();
      const nextId = makeSeqIds("esc");
      let t = 1000;
      const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now: () => ++t });
      const mcp = new UdsMcpServer({
        sockPath: join(dir, "mcp.sock"),
        mainDb: db,
        commandQueue: queue,
        gitWorktree: makeStubGitWorktree(),
        nextId,
        now: () => ++t,
      });

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "EscProj",
          rootPath: "/tmp/esc-proj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });

      await createAndStartWorker(queue, "w-1", "t-w-1", nextId);
      await createAndStartWorker(queue, "w-2", "t-w-2", nextId);
      await createAndStartWorker(queue, "w-3", "t-w-3", nextId);

      // w-1 and w-2 ask needs_input and complete their turns while w-3 stays running
      await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-1",
          turnId: "t-w-1",
          status: "needs_input",
          summary: "REST or GraphQL?",
          nextSteps: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: { type: "CompleteTurn", projectId: "proj-1", threadId: "w-1", turnId: "t-w-1" },
      });

      await queue.enqueue({
        source: "external",
        command: {
          type: "RecordWorkerFinished",
          projectId: "proj-1",
          workerThreadId: "w-2",
          turnId: "t-w-2",
          status: "needs_input",
          summary: "REST or GraphQL?",
          nextSteps: null,
        },
      });
      await queue.enqueue({
        source: "runtime",
        command: { type: "CompleteTurn", projectId: "proj-1", threadId: "w-2", turnId: "t-w-2" },
      });

      const workerGrant = mcp.issueCapabilityToken({
        projectId: "proj-1",
        threadId: "w-1",
        role: "worker",
      });
      const coordGrant = mcp.issueCapabilityToken({
        projectId: "proj-1",
        threadId: "coord-1",
        role: "coordinator",
      });

      const forbiddenRes = await mcp.handleRequest({
        id: 1,
        token: workerGrant.token,
        method: "tools/call",
        params: {
          name: "escalate_decision",
          arguments: {
            question: "API style?",
            optionsJson: JSON.stringify([{ id: "rest", label: "REST", riskLevel: "low" }]),
            blockedThreadIds: ["w-1"],
          },
        },
      });
      expect(forbiddenRes.error).toBeDefined();

      const options: DecisionOption[] = [
        { id: "rest", label: "Use REST JSON", riskLevel: "low" },
        { id: "graphql", label: "Use GraphQL", riskLevel: "medium" },
      ];
      const escalateRes = await mcp.handleRequest({
        id: 2,
        token: coordGrant.token,
        method: "tools/call",
        params: {
          name: "escalate_decision",
          arguments: {
            question: "API style for w-1 & w-2?",
            optionsJson: JSON.stringify(options),
            recommendedOptionId: "rest",
            blockedThreadIds: ["w-1", "w-2"],
          },
        },
      });
      expect(escalateRes.error).toBeUndefined();
      const escalatePayload = (escalateRes.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      expect(escalatePayload.ok).toBe(true);
      expect(escalatePayload.blockedThreadIds).toEqual(["w-1", "w-2"]);
      expect(escalatePayload.continuingCount).toBe(1);

      const decisionId = escalatePayload.decisionId as string;
      const resolveRes = await queue.enqueue({
        source: "external",
        command: {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId,
          optionId: "rest",
          responseNote: "Keep existing REST conventions",
          recordToDecisionsDoc: true,
        },
      });

      const startTurnEffects = findOutboxEffects(resolveRes.outboxEffects, "START_TURN");
      expect(startTurnEffects.map((e) => e.payload.threadId).sort()).toEqual(["w-1", "w-2"]);
      for (const effect of startTurnEffects) {
        expect(effect.payload.text).toContain("[Decision Answer]");
        expect(effect.payload.text).toContain("Use REST JSON");
        expect(effect.payload.text).toContain("Keep existing REST conventions");
      }

      const decisionsEntries = resolveRes.state.sharedContextByProject["proj-1"]?.entries.filter(
        (e) => e.docName === "decisions",
      );
      const decisionsDocSections =
        resolveRes.state.sharedContextByProject["proj-1"]?.docs.decisions?.sections ?? [];
      const decisionsSnapshot = JSON.stringify({ decisionsEntries, decisionsDocSections });
      expect(decisionsSnapshot).toContain("API style for w-1 & w-2?");
      expect(decisionsSnapshot).toContain("Use REST JSON");

      // AC-803: routing_recommendation apply updates project slotProfileOverrides
      const escalateRouting = commitDecide(
        sink,
        resolveRes.state,
        {
          type: "EscalateDecision",
          projectId: "proj-1",
          decisionId: "dec-route-1",
          coordinatorThreadId: "coord-1",
          sourceRefId: "implement:impl-codex-high",
          question: "Apply faster routing profile for implement?",
          options: [
            { id: "apply", label: "Apply implement -> impl-codex-high", riskLevel: "low" },
            { id: "dismiss", label: "Keep current routing", riskLevel: "low" },
          ],
          recommendedOptionId: "apply",
          blockedThreadIds: ["w-1"],
          reason: "routing_recommendation",
        },
        "cmd-route-esc",
        ++t,
        nextId,
      );
      const applied = commitDecide(
        sink,
        escalateRouting.nextState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-route-1",
          optionId: "apply",
        },
        "cmd-route-apply",
        ++t,
        nextId,
      );
      expect(applied.nextState.projects["proj-1"]?.slotProfileOverrides?.implement).toBe(
        "impl-codex-high",
      );
      expect(applied.events.some((e) => e.eventType === "ProjectSettingsUpdated")).toBe(true);
    });
  });

  describe("AC-752: Static ExecutionPlan validation, single-approval launch, and contract_separated barrier", () => {
    it("enforces validateExecutionPlanSpec boundaries for NonGit, missing contract cmd, v1 multi-parent, v1 cross-repo, cycles, and depth/count", () => {
      const nextId = makeSeqIds("val");
      const validateForState = (
        state: OrchestratorState,
        opts: {
          readonly planVersion?: 1 | 2;
          readonly nodes: readonly ExecutionPlanNodeInput[];
        },
      ) => {
        const repositories = Object.fromEntries(
          Object.values(state.repositories)
            .filter((r) => r.projectId === "proj-1")
            .map((r) => [r.id, r]),
        );
        const primaryRepo = Object.values(repositories).find((r) => r.isPrimary);
        return validateExecutionPlanSpec({
          projectId: "proj-1",
          planId: "val-plan",
          ...(opts.planVersion !== undefined ? { planVersion: opts.planVersion } : {}),
          nodes: opts.nodes,
          repositories,
          verificationSpecs: state.verificationSpecs,
          primaryRepoId: primaryRepo?.id ?? null,
        });
      };

      const { state: nonGitState } = seedProject(nextId, { isNonGit: true });
      const nonGitRes = validateForState(nonGitState, {
        nodes: [{ nodeId: "n1", stage: "implement", title: "Do", prompt: "Do" }],
      });
      expect(nonGitRes.ok).toBe(false);
      if (!nonGitRes.ok) {
        expect(nonGitRes.code).toBe("PLAN_REQUIRES_VERIFIABLE_REPO");
      }

      const { state: noContractState } = seedProject(nextId, { withContractCmd: false });
      const noContractRes = validateForState(noContractState, {
        nodes: [{ nodeId: "c1", stage: "contract", title: "Contract", prompt: "Write tests" }],
      });
      expect(noContractRes.ok).toBe(false);
      if (!noContractRes.ok) {
        expect(noContractRes.code).toBe("CONTRACT_STAGE_REQUIRES_VERIFICATION_COMMAND");
      }

      const { state: validState } = seedProject(nextId, {
        withContractCmd: true,
        extraRepoId: "repo-2",
        extraRepoContractCmd: true,
      });

      const v1FanIn = validateForState(validState, {
        planVersion: 1,
        nodes: [
          { nodeId: "a", stage: "implement", title: "A", prompt: "A" },
          { nodeId: "b", stage: "implement", title: "B", prompt: "B" },
          {
            nodeId: "aud",
            stage: "audit",
            title: "Audit",
            prompt: "Audit",
            dependsOn: ["a", "b"],
          },
        ],
      });
      expect(v1FanIn.ok).toBe(false);
      if (!v1FanIn.ok) {
        expect(v1FanIn.code).toBe("MULTI_PARENT_DEPENDENCY_UNSUPPORTED_IN_V1");
      }

      const v1CrossRepo = validateForState(validState, {
        planVersion: 1,
        nodes: [
          { nodeId: "c", stage: "contract", title: "C", prompt: "C", repoId: "repo-1" },
          {
            nodeId: "i",
            stage: "implement",
            title: "I",
            prompt: "I",
            repoId: "repo-2",
            dependsOn: ["c"],
          },
        ],
      });
      expect(v1CrossRepo.ok).toBe(false);
      if (!v1CrossRepo.ok) {
        expect(v1CrossRepo.code).toBe("CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1");
      }

      const cycleRes = validateForState(validState, {
        nodes: [
          { nodeId: "a", stage: "implement", title: "A", prompt: "A", dependsOn: ["b"] },
          { nodeId: "b", stage: "implement", title: "B", prompt: "B", dependsOn: ["a"] },
        ],
      });
      expect(cycleRes.ok).toBe(false);
      if (!cycleRes.ok) {
        expect(cycleRes.code).toBe("PLAN_CYCLE_DETECTED");
      }

      const depthRes = validateForState(validState, {
        nodes: [
          { nodeId: "d1", stage: "contract", title: "1", prompt: "1" },
          { nodeId: "d2", stage: "implement", title: "2", prompt: "2", dependsOn: ["d1"] },
          { nodeId: "d3", stage: "implement", title: "3", prompt: "3", dependsOn: ["d2"] },
          { nodeId: "d4", stage: "audit", title: "4", prompt: "4", dependsOn: ["d3"] },
        ],
      });
      expect(depthRes.ok).toBe(false);
      if (!depthRes.ok) {
        expect(depthRes.code).toBe("PLAN_DEPTH_EXCEEDED");
      }

      const tooMany: ExecutionPlanNodeInput[] = Array.from({ length: 9 }, (_, i) => ({
        nodeId: `n-${i}`,
        stage: "implement",
        title: `N${i}`,
        prompt: `P${i}`,
      }));
      const countRes = validateForState(validState, { nodes: tooMany });
      expect(countRes.ok).toBe(false);
      if (!countRes.ok) {
        expect(countRes.code).toBe("PLAN_NODE_LIMIT_EXCEEDED");
      }
    });

    it("supports submit_plan MCP -> single approval -> immediate root launch -> contract barrier -> audit & superseded_by_reverification", async () => {
      const { dir, db, sink } = setupDbHarness();
      const nextId = makeSeqIds("pln");
      let t = 1000;
      const queue = new CommandQueue({ mainDb: db, eventSink: sink, nextId, now: () => ++t });
      const mcp = new UdsMcpServer({
        sockPath: join(dir, "mcp.sock"),
        mainDb: db,
        commandQueue: queue,
        gitWorktree: makeStubGitWorktree(),
        nextId,
        now: () => ++t,
      });

      await queue.enqueue({
        source: "external",
        command: {
          type: "CreateProject",
          projectId: "proj-1",
          repoId: "repo-1",
          primaryThreadId: "coord-1",
          name: "PlanProj",
          rootPath: "/tmp/plan-proj",
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await queue.enqueue({
        source: "external",
        command: {
          type: "UpdateRepositoryVerificationSpec",
          projectId: "proj-1",
          repoId: "repo-1",
          commands: makeVerificationCommands(true),
        },
      });

      const coordGrant = mcp.issueCapabilityToken({
        projectId: "proj-1",
        threadId: "coord-1",
        role: "coordinator",
      });

      const nodes: ExecutionPlanNodeInput[] = [
        {
          nodeId: "contract-1",
          stage: "contract",
          title: "Write contract test",
          prompt: "Add failing contract tests",
          scopeHints: ["tests/contract/**"],
          proofMode: "red_green",
          reproCommandIds: ["cmd-contract"],
        },
        {
          nodeId: "impl-1",
          stage: "implement",
          title: "Implement feature",
          prompt: "Make contract tests pass",
          scopeHints: ["src"],
          dependsOn: ["contract-1"],
          lockUpstreamTests: true,
        },
        {
          nodeId: "audit-1",
          stage: "audit",
          title: "Independent review",
          prompt: "Review diff",
          dependsOn: ["impl-1"],
        },
      ];

      const submitRes = await mcp.handleRequest({
        id: 1,
        token: coordGrant.token,
        method: "tools/call",
        params: {
          name: "submit_plan",
          arguments: {
            title: "Feature A",
            goal: "Ship Feature A safely",
            planVersion: 2,
            template: "contract_separated",
            nodesJson: JSON.stringify(nodes),
          },
        },
      });
      expect(submitRes.error).toBeUndefined();
      const submitPayload = (submitRes.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      const planId = submitPayload.planId as string;
      const decisionId = submitPayload.decisionId as string;
      expect(submitPayload.status).toBe("awaiting_approval");

      const approveRes = await queue.enqueue({
        source: "external",
        command: {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId,
          optionId: "approve",
          extraAllowedCommands: [{ executable: "pnpm", argsPrefix: ["test:e2e"] }],
        },
      });
      expect(approveRes.state.executionPlans[planId]?.status).toBe("running");
      expect(
        approveRes.state.executionPlans[planId]?.permissionEnvelope.extraAllowedCommands,
      ).toHaveLength(1);
      expect(findOutboxEffects(approveRes.outboxEffects, "CREATE_WORKTREE")).toHaveLength(1);
      const rootStartTurn = must(
        findOutboxEffects(approveRes.outboxEffects, "START_TURN")[0],
        "rootStartTurn",
      );

      const contractThreadId = rootStartTurn.payload.threadId;
      const contractTurnId = rootStartTurn.payload.turnId;

      const contractDoneRes = await completeQueuedTurn(
        queue,
        contractThreadId,
        contractTurnId,
        "sha-contract-01",
      );
      const runVerifEffect = must(
        findOutboxEffects(contractDoneRes.outboxEffects, "RUN_VERIFICATION")[0],
        "contract RUN_VERIFICATION",
      );
      expect(runVerifEffect.payload.requestedScope).toBe("contract_partial");
      expect(runVerifEffect.payload.proofMode).toBe("red_green");
      expect(runVerifEffect.payload.reproCommandIds).toEqual(["cmd-contract"]);

      const setHold = (hold: boolean) =>
        queue.enqueue({
          source: "external",
          command: { type: "SetExecutionPlanHold", projectId: "proj-1", planId, hold },
        });
      expect((await setHold(true)).outboxEffects).toHaveLength(0);
      const contractPassRes = await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runVerifEffect.payload.runId,
          threadId: contractThreadId,
          status: "passed",
          baseSha: "base-0",
          headTreeHash: "tree-contract-01",
          verifiedCommitSha: "sha-contract-01",
          testDelta: {
            ...EMPTY_TEST_DELTA_SUMMARY,
            touchedTestPaths: ["tests/contract/a.test.ts"],
          },
        },
      });

      const contractNodeAfter = contractPassRes.state.executionPlanNodes[planId]?.find(
        (n) => n.nodeId === "contract-1",
      );
      expect(contractNodeAfter?.status).toBe("verified");
      expect(contractNodeAfter?.lockedTestPaths).toEqual(["tests/contract/a.test.ts"]);

      expect(contractPassRes.outboxEffects).toHaveLength(0);
      const resumed = await setHold(false);
      const implStartTurn = must(
        findOutboxEffects(resumed.outboxEffects, "START_TURN")[0],
        "implStartTurn",
      );
      const implCreateWt = must(
        findOutboxEffects(resumed.outboxEffects, "CREATE_WORKTREE")[0],
        "implCreateWt",
      );
      expect(implCreateWt.payload.fromCommit).toBe("sha-contract-01");

      // ObserveRepositoryBase should NOT auto-reverify frozen contract node!
      const obsAfterContract = await queue.enqueue({
        source: "runtime",
        command: {
          type: "ObserveRepositoryBase",
          projectId: "proj-1",
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: "base-moved-1",
        },
      });
      expect(
        findOutboxEffects(obsAfterContract.outboxEffects, "RUN_VERIFICATION").filter(
          (e) => e.payload.threadId === contractThreadId,
        ),
      ).toHaveLength(0);

      // Implement finishes -> CompleteTurn locks upstream tests + passes contractCheckpointRef
      const implThreadId = implStartTurn.payload.threadId;
      const implTurnId = implStartTurn.payload.turnId;
      const implComplete = await completeQueuedTurn(queue, implThreadId, implTurnId, "sha-impl-01");
      const implVerifEffect = must(
        findOutboxEffects(implComplete.outboxEffects, "RUN_VERIFICATION")[0],
        "implVerifEffect",
      );
      expect(implVerifEffect.payload.lockUpstreamTests).toBe(true);
      expect(implVerifEffect.payload.lockedTestPaths).toEqual(["tests/contract/a.test.ts"]);
      expect(implVerifEffect.payload.contractCheckpointRef).toBe("sha-contract-01");

      const implPass = await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: implVerifEffect.payload.runId,
          threadId: implThreadId,
          status: "passed",
          baseSha: "base-moved-1",
          headTreeHash: "tree-impl-01",
          mergedTreeHash: "merged-impl-01",
          verifiedCommitSha: "sha-impl-01",
          sandboxMode: "os_sandbox",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        },
      });
      const auditStart1 = must(
        findOutboxEffects(implPass.outboxEffects, "START_TURN")[0],
        "auditStart1",
      );
      const auditWt1 = must(
        findOutboxEffects(implPass.outboxEffects, "CREATE_WORKTREE")[0],
        "auditWt1",
      );
      expect(auditWt1.payload.detached).toBe(true);
      expect(auditWt1.payload.fromCommit).toBe("sha-impl-01");
      const auditThread1 = auditStart1.payload.threadId;
      expect(implPass.state.threads[auditThread1]?.routing?.reviewAuthorFamilies).toContain(
        "openai",
      );
      expect(implPass.state.threads[auditThread1]?.routing?.family).not.toBe("openai");

      // ObserveRepositoryBase triggers re-verification of impl-1 -> new verifiedCommitSha supersedes running audit!
      const obsReverify = await queue.enqueue({
        source: "runtime",
        command: {
          type: "ObserveRepositoryBase",
          projectId: "proj-1",
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: "base-moved-2",
        },
      });
      const reverifyEffect = must(
        findOutboxEffects(obsReverify.outboxEffects, "RUN_VERIFICATION").find(
          (e) => e.payload.threadId === implThreadId,
        ),
        "reverifyEffect",
      );

      const reverifyPass = await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: reverifyEffect.payload.runId,
          threadId: implThreadId,
          status: "passed",
          baseSha: "base-moved-2",
          headTreeHash: "tree-impl-02",
          mergedTreeHash: "merged-impl-02",
          verifiedCommitSha: "sha-impl-02",
          sandboxMode: "os_sandbox",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        },
      });
      expect(reverifyPass.state.turns[auditStart1.payload.turnId]?.status).toBe("interrupted");
      expect(reverifyPass.state.threads[auditThread1]?.status).toBe("idle");
      const auditStart2 = must(
        findOutboxEffects(reverifyPass.outboxEffects, "START_TURN")[0],
        "auditStart2",
      );
      const auditWt2 = must(
        findOutboxEffects(reverifyPass.outboxEffects, "CREATE_WORKTREE")[0],
        "auditWt2",
      );
      expect(auditStart2.payload.threadId).not.toBe(auditThread1);
      expect(auditWt2.payload.fromCommit).toBe("sha-impl-02");

      // ProposePlanPatch version check + valid propose_plan_patch MCP call
      await expect(
        queue.enqueue({
          source: "external",
          command: {
            type: "ProposePlanPatch",
            projectId: "proj-1",
            planId,
            coordinatorThreadId: "coord-1",
            expectedRevision: 99,
            reason: "stale revision",
            addNodes: [{ nodeId: "extra-1", stage: "implement", title: "Extra", prompt: "Extra" }],
          },
        }),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT" });

      const currentRev = reverifyPass.state.executionPlans[planId]?.revision ?? 0;
      const patchMcpRes = await mcp.handleRequest({
        id: 3,
        token: coordGrant.token,
        method: "tools/call",
        params: {
          name: "propose_plan_patch",
          arguments: {
            planId,
            expectedRevision: currentRev,
            reason: "Add extra verification node",
            addNodesJson: JSON.stringify([
              {
                nodeId: "extra-1",
                stage: "implement",
                title: "Extra",
                prompt: "Extra work",
                scopeHints: ["extra"],
                review: { maxRounds: 3 },
              },
              {
                nodeId: "covering",
                stage: "audit",
                title: "統合監査",
                prompt: "統合監査",
                dependsOn: ["impl-1", "extra-1"],
              },
            ]),
          },
        },
      });
      expect(patchMcpRes.error).toBeUndefined();
      const patchPayload = (patchMcpRes.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      expect(patchPayload.ok).toBe(true);
      expect(
        db.readOrchestratorState().decisions[patchPayload.decisionId as string]?.evidence?.planPatch
          ?.addNodes[0]?.review,
      ).toEqual({ maxRounds: 3 });

      // run_integration_train MCP call on verified impl thread
      const trainMcpRes = await mcp.handleRequest({
        id: 4,
        token: coordGrant.token,
        method: "tools/call",
        params: {
          name: "run_integration_train",
          arguments: {
            repoId: "repo-1",
            threadIds: [implThreadId],
          },
        },
      });
      expect(trainMcpRes.error).toBeUndefined();
      const trainPayload = (trainMcpRes.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      expect(trainPayload.ok).toBe(true);
      expect(trainPayload.status).toBe("queued");

      // Submit second plan and reject it -> cancelled
      const rejectSub = await mcp.handleRequest({
        id: 5,
        token: coordGrant.token,
        method: "tools/call",
        params: {
          name: "submit_plan",
          arguments: {
            title: "Rejectable",
            goal: "Test plan rejection",
            nodesJson: JSON.stringify([
              { nodeId: "r1", stage: "implement", title: "R1", prompt: "R1", review: {} },
            ]),
          },
        },
      });
      const rejectSubPayload = (rejectSub.result as { structuredContent: Record<string, unknown> })
        .structuredContent;
      expect(
        db.readOrchestratorState().executionPlanNodes[rejectSubPayload.planId as string]?.[1],
      ).toMatchObject({ synthesizedForNodeId: "r1", reviewRepairRemaining: 2 });
      const rejRes = await queue.enqueue({
        source: "external",
        command: {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: rejectSubPayload.decisionId as string,
          optionId: "reject",
        },
      });
      expect(rejRes.state.executionPlans[rejectSubPayload.planId as string]?.status).toBe(
        "cancelled",
      );
    });

    it("blocks contract node and emits contract_missing_tests when contract completes without test changes", () => {
      const nextId = makeSeqIds("cmiss");
      const { sink, state: baseState, now } = seedProject(nextId, { withContractCmd: true });

      const sub = commitDecide(
        sink,
        baseState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          planId: "plan-miss",
          coordinatorThreadId: "coord-1",
          title: "Contract Missing Tests",
          goal: "Verify missing tests guard",
          template: "contract_separated",
          nodes: [
            { nodeId: "c1", stage: "contract", title: "C", prompt: "C" },
            { nodeId: "i1", stage: "implement", title: "I", prompt: "I", dependsOn: ["c1"] },
          ],
          decisionId: "dec-miss",
        },
        "cmd-sub",
        now(),
        nextId,
      );
      const app = commitDecide(
        sink,
        sub.nextState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-miss",
          optionId: "approve",
        },
        "cmd-app",
        now(),
        nextId,
      );
      const rootTurn = must(findOutboxEffects(app.outboxEffects, "START_TURN")[0], "rootTurn");
      const cThread = rootTurn.payload.threadId;
      const cTurn = rootTurn.payload.turnId;

      const s4 = completeDecidedTurn(
        sink,
        app.nextState,
        cThread,
        cTurn,
        now,
        nextId,
        "sha-c-empty",
      );
      const runVerif = must(findOutboxEffects(s4.outboxEffects, "RUN_VERIFICATION")[0], "runVerif");
      const s5 = commitDecide(
        sink,
        s4.nextState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: runVerif.payload.runId,
          threadId: cThread,
          status: "passed",
          baseSha: "base-0",
          headTreeHash: "tree-c-empty",
          verifiedCommitSha: "sha-c-empty",
          testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: [] },
        },
        "cmd-ver-empty",
        now(),
        nextId,
      );

      expect(s5.nextState.executionPlans["plan-miss"]?.status).toBe("blocked");
      expect(
        s5.nextState.executionPlanNodes["plan-miss"]?.find((n) => n.nodeId === "c1")?.status,
      ).toBe("blocked");
      const dec = Object.values(s5.nextState.decisions).find(
        (d) => d.kind === "repair_exhausted" && d.reason === "contract_missing_tests",
      );
      expect(dec).toBeDefined();
    });
  });

  describe("AC-801 & AC-802: Plan v2 Fan-in Integration Train, Cross-Repo Barrier, and WorkspaceVerification", () => {
    it.each([
      ["chore", "db/migrations/1.sql", "chore-grok-fast"],
      ["perf", "src/render.ts", "perf-agy-neon"],
    ] as const)(
      "requestedSlot の %s を書き込み可能な Worker で起動する",
      (requestedSlot, path, profileId) => {
        const nextId = makeSeqIds(requestedSlot);
        const { sink, state, now } = seedProject(nextId);
        const submitted = commitDecide(
          sink,
          state,
          {
            type: "SubmitExecutionPlan",
            projectId: "proj-1",
            planId: "plan-route",
            coordinatorThreadId: "coord-1",
            title: requestedSlot,
            goal: requestedSlot,
            nodes: [
              {
                nodeId: "node-1",
                stage: "implement",
                title: requestedSlot,
                prompt: requestedSlot,
                requestedSlot,
                scopeHints: [path],
              },
            ],
            decisionId: "dec-route",
          },
          "cmd-route",
          now(),
          nextId,
        );
        const { nextState } = commitDecide(
          sink,
          submitted.nextState,
          {
            type: "ResolveDecision",
            projectId: "proj-1",
            decisionId: "dec-route",
            optionId: "approve",
          },
          "cmd-route-approve",
          now(),
          nextId,
        );
        const worker = Object.values(nextState.threads).find((t) => t.planNodeId === "node-1");
        expect(worker?.routing).toMatchObject({ slot: requestedSlot, profileId });
        expect(worker?.readOnly).not.toBe(true);
      },
    );

    it("runs multi-parent fan-in IntegrationTrain, spawns union-family audit, and emits adopt decision (AC-801)", () => {
      const nextId = makeSeqIds("fanin");
      const { sink, state: baseState, now } = seedProject(nextId);

      const sub = commitDecide(
        sink,
        baseState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          planId: "plan-v2",
          coordinatorThreadId: "coord-1",
          title: "Fan-in Plan",
          goal: "Parallel implement -> Integration Train -> Audit",
          planVersion: 2,
          nodes: [
            {
              nodeId: "impl-a",
              stage: "implement",
              title: "A",
              prompt: "A",
              requestedSlot: "implement",
            },
            {
              nodeId: "impl-b",
              stage: "implement",
              title: "B",
              prompt: "B",
              requestedSlot: "implement",
            },
            {
              nodeId: "audit-all",
              stage: "audit",
              title: "Fan-in Audit",
              prompt: "Audit merged tree",
              dependsOn: ["impl-a", "impl-b"],
            },
          ],
          decisionId: "dec-v2",
        },
        "cmd-sub",
        now(),
        nextId,
      );
      const app = commitDecide(
        sink,
        sub.nextState,
        { type: "ResolveDecision", projectId: "proj-1", decisionId: "dec-v2", optionId: "approve" },
        "cmd-app",
        now(),
        nextId,
      );

      const rootTurns = findOutboxEffects(app.outboxEffects, "START_TURN");
      expect(rootTurns).toHaveLength(2);
      let s = app.nextState;
      const verifRuns: Array<{ runId: string; threadId: string; turnId: string }> = [];

      for (const [idx, eff] of rootTurns.entries()) {
        const cmp = completeDecidedTurn(
          sink,
          s,
          eff.payload.threadId,
          eff.payload.turnId,
          now,
          nextId,
          `sha-root-${idx}`,
        );
        s = cmp.nextState;
        const rv = must(findOutboxEffects(cmp.outboxEffects, "RUN_VERIFICATION")[0], "rv");
        verifRuns.push({
          runId: rv.payload.runId,
          threadId: eff.payload.threadId,
          turnId: eff.payload.turnId,
        });
      }

      const vr0 = must(verifRuns[0], "vr0");
      const vr1 = must(verifRuns[1], "vr1");

      // First implement passes -> no train yet
      const p0 = commitDecide(
        sink,
        s,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: vr0.runId,
          threadId: vr0.threadId,
          status: "passed",
          baseSha: "base-0",
          headTreeHash: "tree-root-0",
          mergedTreeHash: "merged-root-0",
          verifiedCommitSha: "sha-root-0",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        },
        "pass-0",
        now(),
        nextId,
      );
      expect(findOutboxEffects(p0.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(0);

      // Second implement passes -> queues IntegrationTrain + RUN_INTEGRATION_TRAIN!
      const p1 = commitDecide(
        sink,
        p0.nextState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: vr1.runId,
          threadId: vr1.threadId,
          status: "passed",
          baseSha: "base-0",
          headTreeHash: "tree-root-1",
          mergedTreeHash: "merged-root-1",
          verifiedCommitSha: "sha-root-1",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        },
        "pass-1",
        now(),
        nextId,
      );
      const trainEff = must(
        findOutboxEffects(p1.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
        "RUN_INTEGRATION_TRAIN",
      );
      expect(p1.nextState.integrationTrains[trainEff.payload.trainId]?.status).toBe("queued");

      const trainObj = must(p1.nextState.integrationTrains[trainEff.payload.trainId], "trainObj");
      const trainPass = commitDecide(
        sink,
        p1.nextState,
        {
          type: "RecordIntegrationTrain",
          projectId: "proj-1",
          train: {
            ...trainObj,
            status: "passed",
            combinedTreeHash: "tree-merged-1",
            verifiedCommitSha: "sha-train-merged-1",
            adoptable: true,
            updatedAt: now(),
          },
        },
        "train-pass",
        now(),
        nextId,
      );
      const auditStart = must(
        findOutboxEffects(trainPass.outboxEffects, "START_TURN")[0],
        "auditStart",
      );
      const auditWt = must(
        findOutboxEffects(trainPass.outboxEffects, "CREATE_WORKTREE")[0],
        "auditWt",
      );
      expect(auditWt.payload.fromCommit).toBe("sha-train-merged-1");
      const auditThread = must(
        trainPass.nextState.threads[auditStart.payload.threadId],
        "auditThread",
      );
      expect(auditThread.routing?.reviewAuthorFamilies?.length).toBeGreaterThanOrEqual(1);
      expect(auditThread.routing?.reviewAuthorFamilies).not.toContain(auditThread.routing?.family);

      const targetThread = must(trainObj.members[0]?.threadId, "targetThread");
      const verdictRes = commitDecide(
        sink,
        trainPass.nextState,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "ver-fanin-1",
          reviewerThreadId: auditThread.id,
          targetThreadId: targetThread,
          targetTreeHash: "tree-merged-1",
          verdict: "approve",
          independence: "independent",
          reviewerFamily: auditThread.routing?.family ?? "google",
          findings: [],
          summary: "Looks clean",
          createdAt: now(),
        },
        "verdict-1",
        now(),
        nextId,
      );
      expect(verdictRes.nextState.executionPlans["plan-v2"]?.status).toBe("completed");
      const adoptDec = Object.values(verdictRes.nextState.decisions).find(
        (d) =>
          d.kind === "adopt" &&
          d.sourceRefId === trainObj.id &&
          d.reason === "integration_train_passed",
      );
      expect(adoptDec).toBeDefined();

      // Conflict train blocks node/plan and emits repair_exhausted
      const trainConflict = commitDecide(
        sink,
        p1.nextState,
        {
          type: "RecordIntegrationTrain",
          projectId: "proj-1",
          train: {
            ...trainObj,
            id: "train-conflict",
            status: "unmergeable",
            conflictingFiles: ["src/index.ts"],
            adoptable: false,
            updatedAt: now(),
          },
        },
        "train-conflict",
        now(),
        nextId,
      );
      expect(trainConflict.nextState.executionPlans["plan-v2"]?.status).toBe("blocked");
      expect(
        Object.values(trainConflict.nextState.decisions).some((d) => d.kind === "repair_exhausted"),
      ).toBe(true);
    });

    it("executes planVersion: 2 cross-repo contract -> implement barrier with preamble and emits cross_repo_plan_verified (AC-802)", () => {
      const nextId = makeSeqIds("xrepo");
      const {
        sink,
        state: baseState,
        now,
      } = seedProject(nextId, {
        withContractCmd: true,
        extraRepoId: "repo-web",
        extraRepoContractCmd: false,
      });

      const sub = commitDecide(
        sink,
        baseState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          planId: "plan-xrepo",
          coordinatorThreadId: "coord-1",
          title: "Cross-Repo Plan",
          goal: "API schema contract -> Web client implement",
          planVersion: 2,
          nodes: [
            {
              nodeId: "api-c",
              stage: "contract",
              title: "API Schema",
              prompt: "Define schema",
              repoId: "repo-1",
            },
            {
              nodeId: "web-i",
              stage: "implement",
              title: "Web Client",
              prompt: "Use schema",
              repoId: "repo-web",
              dependsOn: ["api-c"],
            },
          ],
          decisionId: "dec-xrepo",
        },
        "cmd-sub",
        now(),
        nextId,
      );
      const app = commitDecide(
        sink,
        sub.nextState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-xrepo",
          optionId: "approve",
        },
        "cmd-app",
        now(),
        nextId,
      );
      const cEff = must(findOutboxEffects(app.outboxEffects, "START_TURN")[0], "cEff");
      const cCmp = completeDecidedTurn(
        sink,
        app.nextState,
        cEff.payload.threadId,
        cEff.payload.turnId,
        now,
        nextId,
        "sha-api-c",
      );
      const cRunVerif = must(
        findOutboxEffects(cCmp.outboxEffects, "RUN_VERIFICATION")[0],
        "cRunVerif",
      );
      const cVer = commitDecide(
        sink,
        cCmp.nextState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-1",
          runId: cRunVerif.payload.runId,
          threadId: cEff.payload.threadId,
          status: "passed",
          baseSha: "base-0",
          headTreeHash: "tree-api-c",
          verifiedCommitSha: "sha-api-c",
          testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: ["schema.test.ts"] },
        },
        "c-pass",
        now(),
        nextId,
      );

      const webWt = must(findOutboxEffects(cVer.outboxEffects, "CREATE_WORKTREE")[0], "webWt");
      const webTurn = must(findOutboxEffects(cVer.outboxEffects, "START_TURN")[0], "webTurn");
      expect(webWt.payload.repoId).toBe("repo-web");
      expect(webWt.payload.fromCommit).toBeUndefined();
      expect(webTurn.payload.text).toContain("[Cross-Repo Contract Barrier]");
      expect(webTurn.payload.text).toContain("sha-api-c");

      const wCmp = completeDecidedTurn(
        sink,
        cVer.nextState,
        webTurn.payload.threadId,
        webTurn.payload.turnId,
        now,
        nextId,
        "sha-web-i",
      );
      const wRunVerif = must(
        findOutboxEffects(wCmp.outboxEffects, "RUN_VERIFICATION")[0],
        "wRunVerif",
      );
      const wPass = commitDecide(
        sink,
        wCmp.nextState,
        {
          type: "RecordVerificationResult",
          projectId: "proj-1",
          repoId: "repo-web",
          runId: wRunVerif.payload.runId,
          threadId: webTurn.payload.threadId,
          status: "passed",
          baseSha: "web-base-0",
          headTreeHash: "tree-web-i",
          mergedTreeHash: "merged-web-i",
          verifiedCommitSha: "sha-web-i",
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        },
        "w-pass",
        now(),
        nextId,
      );

      expect(wPass.nextState.executionPlans["plan-xrepo"]?.status).toBe("completed");
      const xAdopt = Object.values(wPass.nextState.decisions).find(
        (d) =>
          d.kind === "adopt" &&
          d.sourceRefId === "plan-xrepo" &&
          d.reason === "cross_repo_plan_verified",
      );
      expect(xAdopt).toBeDefined();
    });

    it("handles WorkspaceVerification approval and execution without opening Git adopt gates", () => {
      const nextId = makeSeqIds("ws");
      const { sink, state: baseState, now } = seedProject(nextId, { isNonGit: true });

      const commands = makeVerificationCommands(false);
      const req = commitDecide(
        sink,
        baseState,
        {
          type: "RequestWorkspaceVerificationApproval",
          projectId: "proj-1",
          runId: "ws-run-1",
          threadId: "coord-1",
          manifestSha256: computeVerificationSpecHash({
            commands,
            surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
            testGlobs: DEFAULT_TEST_FILE_GLOBS,
          }),
          fileCount: 3,
          totalBytes: 1024,
          commands,
          sandboxMode: "os_sandbox",
          reason: "Verify scripts in non-git workspace",
          decisionId: "dec-ws-1",
        },
        "ws-req",
        now(),
        nextId,
      );
      expect(req.nextState.decisions["dec-ws-1"]?.kind).toBe("permission");

      const app = commitDecide(
        sink,
        req.nextState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-ws-1",
          optionId: "approve",
        },
        "ws-app",
        now(),
        nextId,
      );
      const eff = must(
        findOutboxEffects(app.outboxEffects, "RUN_WORKSPACE_VERIFICATION")[0],
        "RUN_WORKSPACE_VERIFICATION",
      );
      expect(eff.payload.commands).toHaveLength(1);

      const wsRun = must(app.nextState.workspaceVerificationRuns["ws-run-1"], "wsRun");
      const done = commitDecide(
        sink,
        app.nextState,
        {
          type: "RecordWorkspaceVerificationResult",
          projectId: "proj-1",
          run: {
            ...wsRun,
            status: "passed",
            exitCode: 0,
            endedAt: now(),
          },
        },
        "ws-done",
        now(),
        nextId,
      );
      expect(done.nextState.workspaceVerificationRuns["ws-run-1"]?.status).toBe("passed");
      expect(Object.values(done.nextState.decisions).some((d) => d.kind === "adopt")).toBe(false);
    });
  });

  describe("Recovery Step 4: interrupted plan nodes & integration trains transition to blocked", () => {
    it("transitions running/verifying plan nodes whose turn or verification run was interrupted to blocked with recovery Decision in same tx", async () => {
      const nextId = makeSeqIds("rec");
      const { db, journalDb, sink, state: baseState, now } = seedProject(nextId);

      const sub = commitDecide(
        sink,
        baseState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          planId: "plan-rec",
          coordinatorThreadId: "coord-1",
          title: "Recovery Plan",
          goal: "Survive daemon restart",
          planVersion: 2,
          nodes: [
            { nodeId: "n1", stage: "implement", title: "N1", prompt: "N1" },
            { nodeId: "n2", stage: "implement", title: "N2", prompt: "N2" },
            {
              nodeId: "aud",
              stage: "audit",
              title: "Audit",
              prompt: "Aud",
              dependsOn: ["n1", "n2"],
            },
          ],
          decisionId: "dec-rec",
        },
        "rec-sub",
        now(),
        nextId,
      );
      const app = commitDecide(
        sink,
        sub.nextState,
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "dec-rec",
          optionId: "approve",
        },
        "rec-app",
        now(),
        nextId,
      );
      const starts = findOutboxEffects(app.outboxEffects, "START_TURN");
      const s0 = must(starts[0], "starts[0]");
      const s1 = must(starts[1], "starts[1]");
      let s = commitDecide(
        sink,
        app.nextState,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: s0.payload.threadId,
          turnId: s0.payload.turnId,
          engineSessionId: null,
        },
        "n1-dsp",
        now(),
        nextId,
      ).nextState;
      s = commitDecide(
        sink,
        s,
        {
          type: "StartTurnStreaming",
          projectId: "proj-1",
          threadId: s0.payload.threadId,
          turnId: s0.payload.turnId,
        },
        "n1-str",
        now(),
        nextId,
      ).nextState;
      s = completeDecidedTurn(
        sink,
        s,
        s1.payload.threadId,
        s1.payload.turnId,
        now,
        nextId,
        "sha-n2",
      ).nextState;

      const report = await runStartupRecovery({
        mainDb: db,
        journalDb,
        eventSink: sink,
        acquireServerLock: () => ({ acquired: true }),
        now: () => now(),
        nextId,
      });

      expect(report.interruptedTurnIds).toContain(s0.payload.turnId);
      expect(report.interruptedVerificationRunIds.length).toBeGreaterThanOrEqual(1);
      expect(report.blockedPlanNodeIds).toEqual(expect.arrayContaining(["n1", "n2"]));

      const postState = db.readOrchestratorState();
      expect(postState.executionPlans["plan-rec"]?.status).toBe("blocked");
      expect(postState.executionPlanNodes["plan-rec"]?.find((n) => n.nodeId === "n1")?.status).toBe(
        "blocked",
      );
      expect(postState.executionPlanNodes["plan-rec"]?.find((n) => n.nodeId === "n2")?.status).toBe(
        "blocked",
      );
      expect(
        Object.values(postState.decisions).some(
          (d) => d.kind === "repair_exhausted" || d.kind === "question",
        ),
      ).toBe(true);
    });
  });

  it("composes Decision Answer and Cross-Repo Contract Barrier preambles", () => {
    expect(
      composeDecisionAnswerPrompt({
        decision: {
          id: "d-1",
          kind: "question",
          question: "Pick option",
          options: [{ id: "a", label: "Option A", riskLevel: "low" }],
          reason: "user_decision",
        },
        chosenOptionId: "a",
      }),
    ).toContain("[Decision Answer]");
    expect(
      composeCrossRepoContractBarrierPreamble({
        contractNodeId: "c-1",
        contractNodeTitle: "API Contract",
        contractRepoId: "repo-api",
        verifiedRunId: "vr-1",
        checkpointRef: "sha-123",
      }),
    ).toContain("[Cross-Repo Contract Barrier]");
  });

  it("defers active-plan ProposePlanPatch until approval, preserves existing pending nodes on reject, and surfaces extraAllowedCommands", () => {
    const nextId = makeSeqIds("patch-defer");
    const { sink, state: baseState, now } = seedProject(nextId, { withContractCmd: false });

    const sub = commitDecide(
      sink,
      baseState,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        planId: "plan-defer",
        coordinatorThreadId: "coord-1",
        title: "Deferred Patch Plan",
        goal: "Verify deferred patch safety",
        extraAllowedCommands: [{ executable: "echo", argsPrefix: ["ok"] }],
        nodes: [
          { nodeId: "n1", stage: "implement", title: "Step 1", prompt: "Step 1", repoId: "repo-1" },
          {
            nodeId: "n2",
            stage: "implement",
            title: "Step 2",
            prompt: "Step 2",
            repoId: "repo-1",
            dependsOn: ["n1"],
          },
        ],
        decisionId: "dec-init",
      },
      "cmd-sub",
      now(),
      nextId,
    );
    const initDecision = sub.nextState.decisions["dec-init"];
    expect(initDecision?.evidence?.summary).toContain("echo ok");
    expect(initDecision?.options[0]?.consequenceSummary).toContain("echo ok");

    const app = commitDecide(
      sink,
      sub.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-init",
        optionId: "approve",
      },
      "cmd-app",
      now(),
      nextId,
    );
    const n1Turn = must(findOutboxEffects(app.outboxEffects, "START_TURN")[0], "n1Turn");

    // Propose patch on running plan while n1 is running & n2 is pending
    const patchRes = commitDecide(
      sink,
      app.nextState,
      {
        type: "ProposePlanPatch",
        projectId: "proj-1",
        planId: "plan-defer",
        coordinatorThreadId: "coord-1",
        expectedRevision: 1,
        reason: "Add independent node extra-unapproved",
        addNodes: [
          {
            nodeId: "extra-unapproved",
            stage: "implement",
            title: "Extra",
            prompt: "Extra",
            repoId: "repo-1",
          },
        ],
        decisionId: "dec-patch-1",
      },
      "cmd-patch-1",
      now(),
      nextId,
    );
    // Unapproved node is NOT added to executionPlanNodes yet
    expect(
      patchRes.nextState.executionPlanNodes["plan-defer"]?.some(
        (n) => n.nodeId === "extra-unapproved",
      ),
    ).toBe(false);

    // Completing and verifying n1 while patch is pending MUST NOT launch extra-unapproved
    const n1Cmp = completeDecidedTurn(
      sink,
      patchRes.nextState,
      n1Turn.payload.threadId,
      n1Turn.payload.turnId,
      now,
      nextId,
      "sha-n1",
    );
    const n1Run = must(findOutboxEffects(n1Cmp.outboxEffects, "RUN_VERIFICATION")[0], "n1Run");
    const n1Pass = commitDecide(
      sink,
      n1Cmp.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: n1Run.payload.runId,
        threadId: n1Turn.payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-n1",
        mergedTreeHash: "merged-n1",
        verifiedCommitSha: "sha-n1",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-n1-pass",
      now(),
      nextId,
    );
    const launchedAfterN1 = findOutboxEffects(n1Pass.outboxEffects, "START_TURN").map(
      (e) => e.payload.threadId,
    );
    expect(launchedAfterN1).toHaveLength(1);
    const n2Node = n1Pass.nextState.executionPlanNodes["plan-defer"]?.find(
      (n) => n.nodeId === "n2",
    );
    expect(n2Node?.status).toBe("running");

    // Propose another patch adding n3 while n2 is running, then REJECT -> n3 not added, existing pending nodes untouched
    const patch2 = commitDecide(
      sink,
      n1Pass.nextState,
      {
        type: "ProposePlanPatch",
        projectId: "proj-1",
        planId: "plan-defer",
        coordinatorThreadId: "coord-1",
        expectedRevision: 1,
        reason: "Add n3",
        addNodes: [
          { nodeId: "n3", stage: "implement", title: "N3", prompt: "N3", repoId: "repo-1" },
        ],
        decisionId: "dec-patch-2",
      },
      "cmd-patch-2",
      now(),
      nextId,
    );
    const rejPatch = commitDecide(
      sink,
      patch2.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-patch-2",
        optionId: "reject",
      },
      "cmd-rej-patch-2",
      now(),
      nextId,
    );
    expect(
      rejPatch.nextState.executionPlanNodes["plan-defer"]?.some((n) => n.nodeId === "n3"),
    ).toBe(false);
    expect(rejPatch.nextState.executionPlans["plan-defer"]?.status).toBe("running");

    // Propose and APPROVE -> applies ExecutionPlanPatched & launches ready node
    const patch3 = commitDecide(
      sink,
      rejPatch.nextState,
      {
        type: "ProposePlanPatch",
        projectId: "proj-1",
        planId: "plan-defer",
        coordinatorThreadId: "coord-1",
        expectedRevision: 1,
        reason: "Add approved node n4",
        addNodes: [
          { nodeId: "n4", stage: "implement", title: "N4", prompt: "N4", repoId: "repo-1" },
        ],
        decisionId: "dec-patch-3",
      },
      "cmd-patch-3",
      now(),
      nextId,
    );
    const appPatch = commitDecide(
      sink,
      patch3.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-patch-3",
        optionId: "approve",
      },
      "cmd-app-patch-3",
      now(),
      nextId,
    );
    expect(appPatch.nextState.executionPlans["plan-defer"]?.revision).toBe(2);
    expect(
      appPatch.nextState.executionPlanNodes["plan-defer"]?.find((n) => n.nodeId === "n4")?.status,
    ).toBe("running");
    expect(findOutboxEffects(appPatch.outboxEffects, "START_TURN")).toHaveLength(1);

    // RunIntegrationTrain on active running plan rejects non-audit targetNodeId
    expect(() =>
      decide(
        appPatch.nextState,
        {
          type: "RunIntegrationTrain",
          projectId: "proj-1",
          repoId: "repo-1",
          threadIds: [n1Turn.payload.threadId],
          planId: "plan-defer",
          targetNodeId: "n1",
        },
        { now: now(), commandId: "cmd-non-audit-train", nextId },
      ),
    ).toThrow(/audit node/);
  });

  it("blocks RunVerification downgrade from red_green, validates RunIntegrationTrain plan target, scopes blockedNodeIds, and marks merged train tasks", async () => {
    const nextId = makeSeqIds("guards");
    const {
      db,
      journalDb,
      sink,
      state: baseState,
      now,
    } = seedProject(nextId, {
      withContractCmd: false,
    });

    // Submit plan A (red_green implement node) and plan B (same nodeId "impl" in blocked state)
    const subA = commitDecide(
      sink,
      baseState,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        planId: "plan-a",
        coordinatorThreadId: "coord-1",
        title: "Plan A",
        goal: "Test guards",
        nodes: [
          {
            nodeId: "impl",
            stage: "implement",
            title: "Impl A",
            prompt: "Impl A",
            repoId: "repo-1",
            proofMode: "red_green",
            reproCommandIds: ["cmd-test"],
          },
        ],
        decisionId: "dec-a",
      },
      "cmd-sub-a",
      now(),
      nextId,
    );
    const appA = commitDecide(
      sink,
      subA.nextState,
      { type: "ResolveDecision", projectId: "proj-1", decisionId: "dec-a", optionId: "approve" },
      "cmd-app-a",
      now(),
      nextId,
    );
    const turnA = must(findOutboxEffects(appA.outboxEffects, "START_TURN")[0], "turnA");

    // Submit Plan B with colliding nodeId "impl" and run startup recovery to block both active plans
    const subB = commitDecide(
      sink,
      appA.nextState,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        planId: "plan-b",
        coordinatorThreadId: "coord-1",
        title: "Plan B",
        goal: "Sibling plan",
        nodes: [
          {
            nodeId: "impl",
            stage: "implement",
            title: "Impl B",
            prompt: "Impl B",
            repoId: "repo-1",
          },
        ],
        decisionId: "dec-b",
      },
      "cmd-sub-b",
      now(),
      nextId,
    );
    const appB = commitDecide(
      sink,
      subB.nextState,
      { type: "ResolveDecision", projectId: "proj-1", decisionId: "dec-b", optionId: "approve" },
      "cmd-app-b",
      now(),
      nextId,
    );
    const turnB = must(findOutboxEffects(appB.outboxEffects, "START_TURN")[0], "turnB");
    const dspA = commitDecide(
      sink,
      appB.nextState,
      {
        type: "DispatchTurn",
        projectId: "proj-1",
        threadId: turnA.payload.threadId,
        turnId: turnA.payload.turnId,
        engineSessionId: null,
      },
      "cmd-dsp-a",
      now(),
      nextId,
    );
    const strA = commitDecide(
      sink,
      dspA.nextState,
      {
        type: "StartTurnStreaming",
        projectId: "proj-1",
        threadId: turnA.payload.threadId,
        turnId: turnA.payload.turnId,
      },
      "cmd-str-a",
      now(),
      nextId,
    );
    const dspB = commitDecide(
      sink,
      strA.nextState,
      {
        type: "DispatchTurn",
        projectId: "proj-1",
        threadId: turnB.payload.threadId,
        turnId: turnB.payload.turnId,
        engineSessionId: null,
      },
      "cmd-dsp-b",
      now(),
      nextId,
    );
    commitDecide(
      sink,
      dspB.nextState,
      {
        type: "StartTurnStreaming",
        projectId: "proj-1",
        threadId: turnB.payload.threadId,
        turnId: turnB.payload.turnId,
      },
      "cmd-str-b",
      now(),
      nextId,
    );

    await runStartupRecovery({
      mainDb: db,
      journalDb,
      eventSink: sink,
      acquireServerLock: () => ({ acquired: true }),
      now: () => now(),
      nextId,
    });
    const recoveredState = db.readOrchestratorState();
    expect(recoveredState.executionPlanNodes["plan-b"]?.[0]?.status).toBe("blocked");

    // Escalate question scoped ONLY to threadA / plan-a node "impl"
    const escA = commitDecide(
      sink,
      recoveredState,
      {
        type: "EscalateDecision",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        question: "Resume Plan A only?",
        options: [{ id: "yes", label: "Yes", riskLevel: "low" }],
        blockedThreadIds: [turnA.payload.threadId],
        decisionId: "dec-q-a",
      },
      "cmd-esc-a",
      now(),
      nextId,
    );
    const resA = commitDecide(
      sink,
      escA.nextState,
      { type: "ResolveDecision", projectId: "proj-1", decisionId: "dec-q-a", optionId: "yes" },
      "cmd-res-q-a",
      now(),
      nextId,
    );
    expect(resA.nextState.executionPlanNodes["plan-a"]?.[0]?.status).toBe("running");
    expect(resA.nextState.executionPlanNodes["plan-b"]?.[0]?.status).toBe("blocked");
    const resTurnA = must(findOutboxEffects(resA.outboxEffects, "START_TURN")[0], "resTurnA");

    // FinalizeIntegrationTrainAdoption marks member threads completed & tasks merged so ObserveRepositoryBase won't re-verify
    const taskNow = now();
    const taskSeed = commitDecide(
      sink,
      resA.nextState,
      {
        type: "UpsertTask",
        projectId: "proj-1",
        task: {
          id: "task-a",
          projectId: "proj-1",
          title: "Task A",
          assignedThreadId: turnA.payload.threadId,
          arenaGroupId: null,
          status: "in_progress",
          createdAt: taskNow,
          updatedAt: taskNow,
        },
      },
      "cmd-task-a",
      taskNow,
      nextId,
    );
    // Complete the turn created by ResolveDecision(question) on thread A
    const cpSeed = completeDecidedTurn(
      sink,
      taskSeed.nextState,
      turnA.payload.threadId,
      resTurnA.payload.turnId,
      now,
      nextId,
      "sha-a",
    );
    const passRunA = must(findOutboxEffects(cpSeed.outboxEffects, "RUN_VERIFICATION")[0], "runA");

    // Manual RunVerification on idle plan thread cannot downgrade proofMode or omit required reproCommandIds
    expect(() =>
      decide(
        cpSeed.nextState,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: turnA.payload.threadId,
          proofMode: "standard",
        },
        { now: now(), commandId: "cmd-downgrade", nextId },
      ),
    ).toThrow(/red_green/);
    expect(() =>
      decide(
        cpSeed.nextState,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: turnA.payload.threadId,
          reproCommandIds: [],
        },
        { now: now(), commandId: "cmd-drop-repro", nextId },
      ),
    ).toThrow(/reproCommandIds/);
    expect(() =>
      decide(
        cpSeed.nextState,
        {
          type: "RunVerification",
          projectId: "proj-1",
          repoId: "repo-1",
          threadId: turnA.payload.threadId,
          reproCommandIds: [...(passRunA.payload.reproCommandIds ?? []), "extra-repro-cmd"],
        },
        { now: now(), commandId: "cmd-extra-repro", nextId },
      ),
    ).toThrow(/reproCommandIds/);

    const verA = commitDecide(
      sink,
      cpSeed.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: passRunA.payload.runId,
        threadId: turnA.payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-a",
        mergedTreeHash: "merged-a",
        verifiedCommitSha: "sha-a",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
        redGreenProof: {
          required: true,
          satisfied: true,
          reproCommandIds: ["cmd-test"],
          reproTestPaths: ["a.test.ts"],
          baseSha: "base-0",
          redTreeHash: "red-a",
          mergedTreeHash: "merged-a",
          redExitCode: 1,
          greenExitCode: 0,
        },
      },
      "cmd-ver-a",
      now(),
      nextId,
    );
    // RunIntegrationTrain validates planId / targetNodeId cleanly (rejects non-running plan)
    expect(() =>
      decide(
        verA.nextState,
        {
          type: "RunIntegrationTrain",
          projectId: "proj-1",
          repoId: "repo-1",
          threadIds: [turnA.payload.threadId],
          planId: "plan-a",
          targetNodeId: "impl",
        },
        { now: now(), commandId: "cmd-bad-train", nextId },
      ),
    ).toThrow(/status "completed"/);

    const trainReq = commitDecide(
      sink,
      verA.nextState,
      {
        type: "RunIntegrationTrain",
        projectId: "proj-1",
        repoId: "repo-1",
        trainId: "train-merge-1",
        threadIds: [turnA.payload.threadId],
      },
      "cmd-train-1",
      now(),
      nextId,
    );
    const recTrain = commitDecide(
      sink,
      trainReq.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...must(trainReq.nextState.integrationTrains["train-merge-1"], "train"),
          status: "passed",
          adoptable: true,
          combinedTreeHash: "comb-1",
          verifiedCommitSha: "sha-comb-1",
          baseSha: "base-0",
        },
      },
      "cmd-rec-train-1",
      now(),
      nextId,
    );
    const finTrain = commitDecide(
      sink,
      recTrain.nextState,
      {
        type: "FinalizeIntegrationTrainAdoption",
        projectId: "proj-1",
        trainId: "train-merge-1",
        strategy: "merge",
        adoptedCommit: "adopted-1",
        mergedIntoBranch: "main",
      },
      "cmd-fin-train-1",
      now(),
      nextId,
    );
    expect(finTrain.nextState.threads[turnA.payload.threadId]?.status).toBe("completed");
    expect(finTrain.nextState.tasks["task-a"]?.status).toBe("merged");

    const obsAfter = commitDecide(
      sink,
      finTrain.nextState,
      {
        type: "ObserveRepositoryBase",
        projectId: "proj-1",
        repoId: "repo-1",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        currentBaseSha: "adopted-1",
      },
      "cmd-obs-after",
      now(),
      nextId,
    );
    expect(findOutboxEffects(obsAfter.outboxEffects, "RUN_VERIFICATION")).toHaveLength(0);
  });

  it("preserves manual red_green proofMode across permission approval, ObserveRepositoryBase, baseAdvancedWhileRunning, and repair_exhausted rerun", () => {
    const nextId = makeSeqIds("rgkeep");
    const { sink, state, now } = seedProject(nextId, { withContractCmd: false });
    // Plan node explicitly specifies proofMode: "standard"
    const sub = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-rg-keep",
        template: "custom",
        title: "Manual RG Override",
        goal: "Keep manual red_green across requeues",
        nodes: [
          {
            nodeId: "n1",
            stage: "implement",
            title: "Fix",
            prompt: "Fix bug",
            repoId: "repo-1",
            proofMode: "standard",
          },
        ],
        decisionId: "dec-rg-keep-plan",
      },
      "cmd-sub-rg",
      now(),
      nextId,
    );
    const app = commitDecide(
      sink,
      sub.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-rg-keep-plan",
        optionId: "approve",
      },
      "cmd-app-rg",
      now(),
      nextId,
    );
    const startEff = must(findOutboxEffects(app.outboxEffects, "START_TURN")[0], "startEff");
    const cmp = completeDecidedTurn(
      sink,
      app.nextState,
      startEff.payload.threadId,
      startEff.payload.turnId,
      now,
      nextId,
      "cp-rg-1",
    );
    const initialRunEff = must(
      findOutboxEffects(cmp.outboxEffects, "RUN_VERIFICATION")[0],
      "initialRunEff",
    );
    const initialFail = commitDecide(
      sink,
      cmp.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: initialRunEff.payload.runId,
        threadId: startEff.payload.threadId,
        status: "failed",
        baseSha: "base-0",
        headTreeHash: "tree-rg-1",
        testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: ["tests/repro.test.ts"] },
      },
      "cmd-init-fail",
      now(),
      nextId,
    );

    // 1. User manually runs verification with proofMode: "red_green" overriding node's "standard"
    const manualRg = commitDecide(
      sink,
      initialFail.nextState,
      {
        type: "RunVerification",
        projectId: "proj-1",
        threadId: startEff.payload.threadId,
        proofMode: "red_green",
        reproCommandIds: ["test"],
      },
      "cmd-man-rg",
      now(),
      nextId,
    );
    const manEff = must(findOutboxEffects(manualRg.outboxEffects, "RUN_VERIFICATION")[0], "manEff");
    expect(manEff.payload.proofMode).toBe("red_green");
    expect(manEff.payload.reproCommandIds).toEqual(["test"]);

    // 2. Approval request + ResolveDecision(approve) keeps proofMode: "red_green" & reproCommandIds
    const reqApp = commitDecide(
      sink,
      manualRg.nextState,
      {
        type: "RequestVerificationApproval",
        projectId: "proj-1",
        runId: manEff.payload.runId,
        threadId: startEff.payload.threadId,
        repoId: "repo-1",
        baseRef: "refs/heads/main",
        baseSha: "base-0",
        headTreeHash: "tree-rg-1",
        mergedTreeHash: "merged-rg-1",
        verifiedCommitSha: "vsha-rg-1",
        sandboxMode: "os_sandbox",
        reason: "verification_surface_touched",
        testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, verificationSurfaceTouched: true },
        decisionId: "dec-perm-rg",
      },
      "cmd-req-perm-rg",
      now(),
      nextId,
    );
    const permApprove = commitDecide(
      sink,
      reqApp.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-perm-rg",
        optionId: "approve",
      },
      "cmd-perm-app-rg",
      now(),
      nextId,
    );
    const appRunEff = must(
      findOutboxEffects(permApprove.outboxEffects, "RUN_VERIFICATION")[0],
      "appRunEff",
    );
    expect(appRunEff.payload.proofMode).toBe("red_green");
    expect(appRunEff.payload.reproCommandIds).toEqual(["test"]);

    // 3. Base advances while running -> baseAdvancedWhileRunning auto-reverify preserves red_green
    const obsWhileRunning = commitDecide(
      sink,
      permApprove.nextState,
      {
        type: "ObserveRepositoryBase",
        projectId: "proj-1",
        repoId: "repo-1",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        currentBaseSha: "base-1",
      },
      "cmd-obs-1",
      now(),
      nextId,
    );
    const baseAdvPass = commitDecide(
      sink,
      obsWhileRunning.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: manEff.payload.runId,
        threadId: startEff.payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-rg-1",
        mergedTreeHash: "merged-rg-1",
        verifiedCommitSha: "vsha-rg-1",
        sandboxMode: "os_sandbox",
        testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: ["tests/repro.test.ts"] },
        redGreenProof: {
          required: true,
          satisfied: true,
          reproCommandIds: ["test"],
          reproTestPaths: ["tests/repro.test.ts"],
          baseSha: "base-0",
          redTreeHash: "red-1",
          mergedTreeHash: "merged-rg-1",
          redExitCode: 1,
          greenExitCode: 0,
          failureReason: null,
        },
      },
      "cmd-pass-stale",
      now(),
      nextId,
    );
    const reverifyWhileRunEff = must(
      findOutboxEffects(baseAdvPass.outboxEffects, "RUN_VERIFICATION")[0],
      "reverifyWhileRunEff",
    );
    expect(reverifyWhileRunEff.payload.proofMode).toBe("red_green");
    expect(reverifyWhileRunEff.payload.reproCommandIds).toEqual(["test"]);
    expect(
      baseAdvPass.nextState.verificationRuns[reverifyWhileRunEff.payload.runId]?.redGreenProof
        ?.required,
    ).toBe(true);

    // 4. Complete that run on base-1 -> ObserveRepositoryBase(base-2) auto-reverify preserves red_green
    const passOnBase1 = commitDecide(
      sink,
      baseAdvPass.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: reverifyWhileRunEff.payload.runId,
        threadId: startEff.payload.threadId,
        status: "passed",
        baseSha: "base-1",
        headTreeHash: "tree-rg-1",
        mergedTreeHash: "merged-rg-2",
        verifiedCommitSha: "vsha-rg-2",
        sandboxMode: "os_sandbox",
        testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: ["tests/repro.test.ts"] },
        redGreenProof: {
          required: true,
          satisfied: true,
          reproCommandIds: ["test"],
          reproTestPaths: ["tests/repro.test.ts"],
          baseSha: "base-1",
          redTreeHash: "red-2",
          mergedTreeHash: "merged-rg-2",
          redExitCode: 1,
          greenExitCode: 0,
          failureReason: null,
        },
      },
      "cmd-pass-base1",
      now(),
      nextId,
    );
    const obsBase2 = commitDecide(
      sink,
      passOnBase1.nextState,
      {
        type: "ObserveRepositoryBase",
        projectId: "proj-1",
        repoId: "repo-1",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        currentBaseSha: "base-2",
      },
      "cmd-obs-2",
      now(),
      nextId,
    );
    const obsReverifyEff = must(
      findOutboxEffects(obsBase2.outboxEffects, "RUN_VERIFICATION")[0],
      "obsReverifyEff",
    );
    expect(obsReverifyEff.payload.proofMode).toBe("red_green");
    expect(obsReverifyEff.payload.reproCommandIds).toEqual(["test"]);
    expect(
      obsBase2.nextState.verificationRuns[obsReverifyEff.payload.runId]?.redGreenProof?.required,
    ).toBe(true);

    // 5. Reject approval (verification_rejected) -> ResolveDecision("rerun") preserves red_green
    const reqApp2 = commitDecide(
      sink,
      obsBase2.nextState,
      {
        type: "RequestVerificationApproval",
        projectId: "proj-1",
        runId: obsReverifyEff.payload.runId,
        threadId: startEff.payload.threadId,
        repoId: "repo-1",
        baseRef: "refs/heads/main",
        baseSha: "base-2",
        headTreeHash: "tree-rg-1",
        mergedTreeHash: "merged-rg-3",
        verifiedCommitSha: "vsha-rg-3",
        sandboxMode: "human_approved_unsandboxed",
        reason: "os_sandbox_unavailable",
        testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, touchedTestPaths: ["tests/repro.test.ts"] },
        decisionId: "dec-perm-deny-rg",
      },
      "cmd-req-deny-rg",
      now(),
      nextId,
    );
    const denyRes = commitDecide(
      sink,
      reqApp2.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-perm-deny-rg",
        optionId: "deny",
      },
      "cmd-deny-rg",
      now(),
      nextId,
    );
    const haltDec = must(
      Object.values(denyRes.nextState.decisions).find(
        (d) => d.status === "pending" && d.kind === "repair_exhausted",
      ),
      "haltDec",
    );
    const rerunRes = commitDecide(
      sink,
      denyRes.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: haltDec.id,
        optionId: "rerun",
      },
      "cmd-rerun-rg",
      now(),
      nextId,
    );
    const rerunEff = must(
      findOutboxEffects(rerunRes.outboxEffects, "RUN_VERIFICATION")[0],
      "rerunEff",
    );
    expect(rerunEff.payload.proofMode).toBe("red_green");
    expect(rerunEff.payload.reproCommandIds).toEqual(["test"]);
    expect(
      rerunRes.nextState.verificationRuns[rerunEff.payload.runId]?.redGreenProof?.required,
    ).toBe(true);
  });

  it("re-runs fan-in train and audit worker after base advances, resumes blocked fan-in audit, rejects mismatched targetTreeHash, and rejects invalid cross-repo plans", () => {
    const nextId = makeSeqIds("fanrev");
    const { sink, state, now } = seedProject(nextId, { withContractCmd: true });
    const withWeb = commitDecide(
      sink,
      state,
      {
        type: "AttachRepository",
        projectId: "proj-1",
        repoId: "repo-web",
        rootPath: "/tmp/repo-web",
        defaultBaseBranch: "main",
      },
      "cmd-attach-web",
      now(),
      nextId,
    );
    const withWebSpec = commitDecide(
      sink,
      withWeb.nextState,
      {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-1",
        repoId: "repo-web",
        commands: [
          {
            id: "web-test",
            label: "web test",
            executable: "pnpm",
            args: ["test"],
            stages: ["contract", "implement"],
            networkMode: "none",
          },
        ],
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      },
      "cmd-web-spec",
      now(),
      nextId,
    );

    // Reject cross-repo plan with >1 implement in same repo without fan-in audit
    expect(() =>
      commitDecide(
        sink,
        withWebSpec.nextState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          coordinatorThreadId: "coord-1",
          planId: "plan-bad-xrepo-no-audit",
          template: "custom",
          planVersion: 2,
          title: "Missing fan-in audit",
          goal: "Should fail",
          nodes: [
            { nodeId: "a1", stage: "implement", title: "A1", prompt: "A1", repoId: "repo-1" },
            { nodeId: "a2", stage: "implement", title: "A2", prompt: "A2", repoId: "repo-1" },
            { nodeId: "w1", stage: "implement", title: "W1", prompt: "W1", repoId: "repo-web" },
          ],
        },
        "cmd-bad-xrepo-1",
        now(),
        nextId,
      ),
    ).toThrow(/fan-in audit/);

    // Reject cross-repo plan with zero implement nodes
    expect(() =>
      commitDecide(
        sink,
        withWebSpec.nextState,
        {
          type: "SubmitExecutionPlan",
          projectId: "proj-1",
          coordinatorThreadId: "coord-1",
          planId: "plan-bad-xrepo-no-impl",
          template: "custom",
          planVersion: 2,
          title: "Only contracts",
          goal: "Should fail",
          nodes: [
            { nodeId: "c1", stage: "contract", title: "C1", prompt: "C1", repoId: "repo-1" },
            { nodeId: "c2", stage: "contract", title: "C2", prompt: "C2", repoId: "repo-web" },
          ],
        },
        "cmd-bad-xrepo-2",
        now(),
        nextId,
      ),
    ).toThrow(/at least one implement node/);

    // Fan-in plan: impl-a + impl-b -> audit -> complete -> base advance -> re-train -> new audit -> new adopt
    const sub = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-fanin-reverify",
        template: "custom",
        planVersion: 2,
        title: "Fan-in Base Advance",
        goal: "Re-audit after base advance",
        nodes: [
          { nodeId: "impl-a", stage: "implement", title: "Impl A", prompt: "A", repoId: "repo-1" },
          { nodeId: "impl-b", stage: "implement", title: "Impl B", prompt: "B", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit combined",
            repoId: "repo-1",
            dependsOn: ["impl-a", "impl-b"],
          },
        ],
        decisionId: "dec-fanin-reverify",
      },
      "cmd-sub-fanin",
      now(),
      nextId,
    );
    const app = commitDecide(
      sink,
      sub.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-fanin-reverify",
        optionId: "approve",
      },
      "cmd-app-fanin",
      now(),
      nextId,
    );
    const turns = findOutboxEffects(app.outboxEffects, "START_TURN");
    expect(turns).toHaveLength(2);
    const tA = must(turns[0], "tA").payload;
    const tB = must(turns[1], "tB").payload;
    const cmpA = completeDecidedTurn(
      sink,
      app.nextState,
      tA.threadId,
      tA.turnId,
      now,
      nextId,
      "cp-fa-1",
    );
    const cmpB = completeDecidedTurn(
      sink,
      cmpA.nextState,
      tB.threadId,
      tB.turnId,
      now,
      nextId,
      "cp-fb-1",
    );
    const vRunA = must(findOutboxEffects(cmpA.outboxEffects, "RUN_VERIFICATION")[0], "vRunA");
    const vRunB = must(findOutboxEffects(cmpB.outboxEffects, "RUN_VERIFICATION")[0], "vRunB");
    const passA1 = commitDecide(
      sink,
      cmpB.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: vRunA.payload.runId,
        threadId: tA.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-fa-1",
        mergedTreeHash: "merged-fa-1",
        verifiedCommitSha: "sha-fa-1",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-pa1",
      now(),
      nextId,
    );
    const passB1 = commitDecide(
      sink,
      passA1.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: vRunB.payload.runId,
        threadId: tB.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-fb-1",
        mergedTreeHash: "merged-fb-1",
        verifiedCommitSha: "sha-fb-1",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-pb1",
      now(),
      nextId,
    );
    const trainEff1 = must(
      findOutboxEffects(passB1.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "trainEff1",
    );
    const train1Obj = must(
      passB1.nextState.integrationTrains[trainEff1.payload.trainId],
      "train1Obj",
    );
    const train1Pass = commitDecide(
      sink,
      passB1.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...train1Obj,
          status: "passed",
          adoptable: true,
          combinedTreeHash: "comb-tree-1",
          verifiedCommitSha: "comb-sha-1",
          baseSha: "base-0",
          updatedAt: now(),
        },
      },
      "cmd-t1-pass",
      now(),
      nextId,
    );
    const auditStart1 = must(
      findOutboxEffects(train1Pass.outboxEffects, "START_TURN")[0],
      "auditStart1",
    );
    const auditThread1 = must(
      train1Pass.nextState.threads[auditStart1.payload.threadId],
      "auditThread1",
    );

    // Mismatched targetTreeHash MUST throw INVALID_STATE and leave audit node unverified
    expect(() =>
      commitDecide(
        sink,
        train1Pass.nextState,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "ver-bad-hash",
          reviewerThreadId: auditThread1.id,
          targetThreadId: tA.threadId,
          targetTreeHash: "merged-fa-1",
          verdict: "approve",
          independence: "independent",
          reviewerFamily: auditThread1.routing?.family ?? "google",
          findings: [],
          summary: "Wrong tree",
          createdAt: now(),
        },
        "cmd-bad-verdict",
        now(),
        nextId,
      ),
    ).toThrow(/combinedTreeHash/);

    // Correct combinedTreeHash completes plan
    const verdict1 = commitDecide(
      sink,
      train1Pass.nextState,
      {
        type: "RecordReviewVerdict",
        projectId: "proj-1",
        verdictId: "ver-ok-1",
        reviewerThreadId: auditThread1.id,
        targetThreadId: tA.threadId,
        targetTreeHash: "comb-tree-1",
        verdict: "approve",
        independence: "independent",
        reviewerFamily: auditThread1.routing?.family ?? "google",
        findings: [],
        summary: "Good 1",
        createdAt: now(),
      },
      "cmd-ok-verdict-1",
      now(),
      nextId,
    );
    expect(verdict1.nextState.executionPlans["plan-fanin-reverify"]?.status).toBe("completed");

    // Advance base -> both impl-a and impl-b queue re-verify
    const obsAdv = commitDecide(
      sink,
      verdict1.nextState,
      {
        type: "ObserveRepositoryBase",
        projectId: "proj-1",
        repoId: "repo-1",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        currentBaseSha: "base-other-merged",
      },
      "cmd-obs-adv",
      now(),
      nextId,
    );
    const reRunEffs = findOutboxEffects(obsAdv.outboxEffects, "RUN_VERIFICATION");
    expect(reRunEffs).toHaveLength(2);
    const rA2 = must(
      reRunEffs.find((e) => e.payload.threadId === tA.threadId),
      "rA2",
    );
    const rB2 = must(
      reRunEffs.find((e) => e.payload.threadId === tB.threadId),
      "rB2",
    );

    // Impl A finishes first while Impl B is still verifying -> must NOT start train prematurely
    const passA2 = commitDecide(
      sink,
      obsAdv.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: rA2.payload.runId,
        threadId: tA.threadId,
        status: "passed",
        baseSha: "base-other-merged",
        headTreeHash: "tree-fa-1",
        mergedTreeHash: "merged-fa-2",
        verifiedCommitSha: "sha-fa-2",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-pa2",
      now(),
      nextId,
    );
    expect(findOutboxEffects(passA2.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(0);
    const auditNodeAfterA2 = passA2.nextState.executionPlanNodes["plan-fanin-reverify"]?.find(
      (n) => n.nodeId === "audit",
    );
    expect(auditNodeAfterA2?.assignedThreadId).toBeNull();
    expect(passA2.nextState.executionPlans["plan-fanin-reverify"]?.status).toBe("running");

    // Impl B finishes -> queues new train #2
    const passB2 = commitDecide(
      sink,
      passA2.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: rB2.payload.runId,
        threadId: tB.threadId,
        status: "passed",
        baseSha: "base-other-merged",
        headTreeHash: "tree-fb-1",
        mergedTreeHash: "merged-fb-2",
        verifiedCommitSha: "sha-fb-2",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-pb2",
      now(),
      nextId,
    );
    const trainEff2 = must(
      findOutboxEffects(passB2.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "trainEff2",
    );
    const train2Obj = must(
      passB2.nextState.integrationTrains[trainEff2.payload.trainId],
      "train2Obj",
    );
    const train2Pass = commitDecide(
      sink,
      passB2.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...train2Obj,
          status: "passed",
          adoptable: true,
          combinedTreeHash: "comb-tree-2",
          verifiedCommitSha: "comb-sha-2",
          baseSha: "base-other-merged",
          updatedAt: now(),
        },
      },
      "cmd-t2-pass",
      now(),
      nextId,
    );
    // Spawns brand new audit worker #2!
    const auditStart2 = must(
      findOutboxEffects(train2Pass.outboxEffects, "START_TURN")[0],
      "auditStart2",
    );
    expect(auditStart2.payload.threadId).not.toBe(auditThread1.id);
    const auditThread2 = must(
      train2Pass.nextState.threads[auditStart2.payload.threadId],
      "auditThread2",
    );
    const verdict2 = commitDecide(
      sink,
      train2Pass.nextState,
      {
        type: "RecordReviewVerdict",
        projectId: "proj-1",
        verdictId: "ver-ok-2",
        reviewerThreadId: auditThread2.id,
        targetThreadId: tA.threadId,
        targetTreeHash: "comb-tree-2",
        verdict: "approve",
        independence: "independent",
        reviewerFamily: auditThread2.routing?.family ?? "google",
        findings: [],
        summary: "Good 2",
        createdAt: now(),
      },
      "cmd-ok-verdict-2",
      now(),
      nextId,
    );
    expect(verdict2.nextState.executionPlans["plan-fanin-reverify"]?.status).toBe("completed");
    const newAdoptDec = Object.values(verdict2.nextState.decisions).find(
      (d) => d.kind === "adopt" && d.status === "pending" && d.sourceRefId === train2Obj.id,
    );
    expect(newAdoptDec).toBeDefined();

    // Blocked fan-in plan catchup: if a train passes while plan is "blocked", unblocking spawns audit via launchReadyPlanNodes
    const subBlocked = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-fanin-blocked-resume",
        template: "custom",
        planVersion: 2,
        title: "Blocked Fan-in Resume",
        goal: "Spawn audit when plan returns to running",
        nodes: [
          { nodeId: "a", stage: "implement", title: "A", prompt: "A", repoId: "repo-1" },
          { nodeId: "b", stage: "implement", title: "B", prompt: "B", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit",
            repoId: "repo-1",
            dependsOn: ["a", "b"],
          },
          { nodeId: "c", stage: "implement", title: "C", prompt: "C", repoId: "repo-1" },
        ],
        decisionId: "dec-fanin-blk-app",
      },
      "cmd-sub-blk",
      now(),
      nextId,
    );
    const appBlk = commitDecide(
      sink,
      subBlocked.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-fanin-blk-app",
        optionId: "approve",
      },
      "cmd-app-blk",
      now(),
      nextId,
    );
    const blkTurns = findOutboxEffects(appBlk.outboxEffects, "START_TURN");
    expect(blkTurns).toHaveLength(3);
    const btA = must(blkTurns[0], "btA").payload;
    const btB = must(blkTurns[1], "btB").payload;
    const btC = must(blkTurns[2], "btC").payload;
    const bcA = completeDecidedTurn(
      sink,
      appBlk.nextState,
      btA.threadId,
      btA.turnId,
      now,
      nextId,
      "cp-ba",
    );
    const bcB = completeDecidedTurn(
      sink,
      bcA.nextState,
      btB.threadId,
      btB.turnId,
      now,
      nextId,
      "cp-bb",
    );
    const bcC = completeDecidedTurn(
      sink,
      bcB.nextState,
      btC.threadId,
      btC.turnId,
      now,
      nextId,
      "cp-bc",
    );
    const brA = must(findOutboxEffects(bcA.outboxEffects, "RUN_VERIFICATION")[0], "brA");
    const brB = must(findOutboxEffects(bcB.outboxEffects, "RUN_VERIFICATION")[0], "brB");
    const brC = must(findOutboxEffects(bcC.outboxEffects, "RUN_VERIFICATION")[0], "brC");
    const bpA = commitDecide(
      sink,
      bcC.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: brA.payload.runId,
        threadId: btA.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "t-ba",
        mergedTreeHash: "m-ba",
        verifiedCommitSha: "s-ba",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-bpa",
      now(),
      nextId,
    );
    const bpB = commitDecide(
      sink,
      bpA.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: brB.payload.runId,
        threadId: btB.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "t-bb",
        mergedTreeHash: "m-bb",
        verifiedCommitSha: "s-bb",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-bpb",
      now(),
      nextId,
    );
    const blkTrainEff = must(
      findOutboxEffects(bpB.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "blkTrainEff",
    );
    // Sibling C verification rejected -> plan becomes "blocked" while train is running!
    const rejC = commitDecide(
      sink,
      bpB.nextState,
      {
        type: "RequestVerificationApproval",
        projectId: "proj-1",
        runId: brC.payload.runId,
        threadId: btC.threadId,
        repoId: "repo-1",
        baseRef: "refs/heads/main",
        baseSha: "base-0",
        headTreeHash: "t-bc",
        mergedTreeHash: "m-bc",
        verifiedCommitSha: "s-bc",
        sandboxMode: "human_approved_unsandboxed",
        reason: "os_sandbox_unavailable",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
        decisionId: "dec-blk-c-perm",
      },
      "cmd-req-blk-c",
      now(),
      nextId,
    );
    const failC = commitDecide(
      sink,
      rejC.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-blk-c-perm",
        optionId: "deny",
      },
      "cmd-deny-blk-c",
      now(),
      nextId,
    );
    const blkHalt = must(
      Object.values(failC.nextState.decisions).find(
        (d) =>
          d.threadId === btC.threadId && d.status === "pending" && d.kind === "repair_exhausted",
      ),
      "blkHalt",
    );
    expect(failC.nextState.executionPlans["plan-fanin-blocked-resume"]?.status).toBe("blocked");
    const blkTrainObj = must(
      failC.nextState.integrationTrains[blkTrainEff.payload.trainId],
      "blkTrainObj",
    );
    // Train passes WHILE plan is blocked -> audit worker does NOT spawn yet
    const trainWhileBlk = commitDecide(
      sink,
      failC.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...blkTrainObj,
          status: "passed",
          adoptable: true,
          combinedTreeHash: "comb-blk-1",
          verifiedCommitSha: "sha-comb-blk-1",
          baseSha: "base-0",
          updatedAt: now(),
        },
      },
      "cmd-train-while-blk",
      now(),
      nextId,
    );
    expect(findOutboxEffects(trainWhileBlk.outboxEffects, "START_TURN")).toHaveLength(0);
    // Unblocking C via rerun restores plan to "running" and immediately spawns the waiting audit worker!
    const unblockC = commitDecide(
      sink,
      trainWhileBlk.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: blkHalt.id,
        optionId: "rerun",
      },
      "cmd-unblock-c",
      now(),
      nextId,
    );
    expect(unblockC.nextState.executionPlans["plan-fanin-blocked-resume"]?.status).toBe("running");
    expect(findOutboxEffects(unblockC.outboxEffects, "START_TURN")).toHaveLength(1);
  });

  function setupRunningAudit(
    fanIn: boolean,
    siblings: string[] = [],
    reviewSpec?: { maxRounds?: number },
  ) {
    const nextId = makeSeqIds("reaudit");
    const { db, sink, state: initial, now } = seedProject(nextId);
    const projectId = "proj-1";
    const planId = "plan-reaudit";
    let state = initial;
    const step = (command: Parameters<typeof decide>[1]) => {
      const result = commitDecide(sink, state, command, nextId(), now(), nextId);
      state = result.nextState;
      return result;
    };
    const audit = () =>
      state.executionPlanNodes[planId]?.find(
        (n) => n.nodeId === (reviewSpec ? "a__audit" : "audit"),
      );
    const parents = fanIn ? ["a", "b"] : ["a"];
    const roots = [...parents, ...siblings];
    step({
      type: "SubmitExecutionPlan",
      projectId,
      planId,
      coordinatorThreadId: "coord-1",
      title: "再監査",
      goal: "差し戻しから復帰する",
      planVersion: 2,
      decisionId: "approval",
      nodes: [
        ...roots.map((nodeId) => ({
          nodeId,
          stage: "implement" as const,
          title: nodeId,
          prompt: nodeId,
          ...(reviewSpec ? { scopeHints: [nodeId], review: reviewSpec } : {}),
        })),
        ...(reviewSpec
          ? []
          : [
              {
                nodeId: "audit",
                stage: "audit" as const,
                title: "監査",
                prompt: "監査",
                dependsOn: parents,
              },
            ]),
      ],
    });
    const approved = step({
      type: "ResolveDecision",
      projectId,
      decisionId: "approval",
      optionId: "approve",
    });
    const turns = findOutboxEffects(approved.outboxEffects, "START_TURN");
    const root = (id: string) =>
      must(
        turns.find((t) => state.threads[t.payload.threadId]?.planNodeId === id),
        id,
      ).payload;
    const targetThreadId = root("a").threadId;
    const complete = (turn: { threadId: string; turnId: string }, checkpoint: string) => {
      const result = completeDecidedTurn(
        sink,
        state,
        turn.threadId,
        turn.turnId,
        now,
        nextId,
        checkpoint,
      );
      state = result.nextState;
      return result;
    };
    const pass = (
      result: ReturnType<typeof complete>,
      version: string,
      baseSha = "base",
      currentLocalBaseSha = baseSha,
    ) => {
      const { runId, threadId } = must(
        findOutboxEffects(result.outboxEffects, "RUN_VERIFICATION")[0],
        "検証",
      ).payload;
      return step({
        type: "RecordVerificationResult",
        projectId,
        repoId: "repo-1",
        runId,
        threadId,
        status: "passed",
        baseSha,
        currentLocalBaseSha,
        sandboxMode: "os_sandbox",
        headTreeHash: `head-${version}`,
        mergedTreeHash: `merged-${version}`,
        verifiedCommitSha: `sha-${version}`,
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      });
    };
    const integrate = (result: ReturnType<typeof pass>, version: string) => {
      if (!fanIn) return result;
      const trainEffect = must(
        findOutboxEffects(result.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
        "統合検証",
      );
      const train = must(state.integrationTrains[trainEffect.payload.trainId], "train");
      expect(train.members.map((m) => m.checkpointRef)).toEqual([`cp-${version}`, "cp-b"]);
      return step({
        type: "RecordIntegrationTrain",
        projectId,
        train: {
          ...train,
          status: "passed",
          adoptable: true,
          combinedTreeHash: `combined-${version}`,
          verifiedCommitSha: `combined-sha-${version}`,
          updatedAt: now(),
        },
      });
    };
    const review = (
      reviewerThreadId: string,
      version: string,
      verdict: "request_changes" | "approve" | "comment",
    ) =>
      step({
        type: "RecordReviewVerdict",
        projectId,
        verdictId: nextId(),
        reviewerThreadId,
        targetThreadId,
        targetTreeHash: `${fanIn ? "combined" : "merged"}-${version}`,
        verdict,
        independence: "independent",
        reviewerFamily: must(state.threads[reviewerThreadId]?.routing, "routing").family,
        findings: reviewSpec
          ? [
              {
                severity: "error",
                file: "a.ts",
                line: 12,
                message: "境界条件",
                suggestion: "上限を含める",
              },
            ]
          : [],
        summary: verdict,
      });

    if (fanIn) pass(complete(root("b"), "cp-b"), "b");
    const first = integrate(pass(complete(root("a"), "cp-old"), "old"), "old");
    const { threadId, turnId } = must(
      findOutboxEffects(first.outboxEffects, "START_TURN")[0],
      "初回監査",
    ).payload;
    step({ type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: null });
    expect(audit()?.status).toBe("running");
    const send = (id: string) =>
      step({
        type: "SendPrompt",
        projectId,
        threadId: id,
        turnId: nextId(),
        userMessageId: nextId(),
        text: "再開",
      });
    const pendingAdopt = () =>
      must(
        Object.values(state.decisions).find(
          (d) => d.kind === "adopt" && d.status === "pending" && d.threadId === targetThreadId,
        ),
        "差し戻し判断",
      );
    const advance = (base: string) =>
      findOutboxEffects(
        step({
          type: "ObserveRepositoryBase",
          projectId,
          repoId: "repo-1",
          baseBranch: "main",
          baseRef: "refs/heads/main",
          currentBaseSha: base,
        }).outboxEffects,
        "RUN_VERIFICATION",
      );
    return {
      get state() {
        return state;
      },
      first,
      reload: () => {
        state = db.readOrchestratorState();
      },
      audit,
      step,
      send,
      review,
      complete,
      root,
      pass,
      integrate,
      advance,
      pendingAdopt,
      threadId,
      turnId,
      targetThreadId,
      projectId,
      planId,
    };
  }

  it("同じスキーマ版の旧 DB に監査と修復待ちの列を追加し、turns と Plan のテーブルを維持する", () => {
    const file = join(makeTempDir("swarm-migration-"), "main.db");
    const old = new MainDb(file);
    const pages = (db: MainDb) =>
      db.writer
        .prepare(
          "SELECT name, rootpage FROM sqlite_master WHERE name IN ('turns','execution_plan_nodes','decisions') ORDER BY name",
        )
        .all();
    const columns = [
      "synthesized_for_node_id",
      "max_review_rounds",
      "review_repair_remaining",
      "pending_repair_run_id",
      "rejected_head_tree_hashes_json",
    ];
    for (const column of columns)
      old.writer.exec(`ALTER TABLE execution_plan_nodes DROP COLUMN ${column}`);
    old.writer.exec("ALTER TABLE execution_plans DROP COLUMN hold");
    const before = pages(old);
    old.close();
    for (let i = 0; i < 2; i++) {
      const db = new MainDb(file);
      try {
        expect(pages(db)).toEqual(before);
        expect(
          db.writer
            .prepare(
              "SELECT dflt_value FROM pragma_table_info('execution_plans') WHERE name='hold'",
            )
            .pluck()
            .get(),
        ).toBe("0");
        expect(
          db.writer
            .prepare("SELECT name FROM pragma_table_info('execution_plan_nodes')")
            .pluck()
            .all(),
        ).toEqual(expect.arrayContaining(columns));
        expect(db.writer.pragma("integrity_check", { simple: true })).toBe("ok");
      } finally {
        db.close();
      }
    }
  });

  it("並列 scopeHints の交差だけを拒否し、相対パス正規化と推移的な直列依存を扱う", () => {
    const { state } = seedProject(makeSeqIds("scope"), { withContractCmd: true });
    const validate = (...nodes: ExecutionPlanNodeInput[]) =>
      validateExecutionPlanSpec({
        projectId: "proj-1",
        planId: "p",
        nodes,
        primaryRepoId: "repo-1",
        repositories: state.repositories,
        verificationSpecs: state.verificationSpecs,
      });
    const a = {
      nodeId: "left",
      title: "左",
      prompt: "左",
      stage: "implement" as const,
      scopeHints: ["./apps/web"],
    };
    const b = { ...a, nodeId: "right", scopeHints: ["/apps/server/"] };
    expect(validate(a, { ...b, scopeHints: ["apps/web/shared"] }).ok).toBe(true);
    expect(validate({ ...a, review: {} }, b)).toMatchObject({ code: "INVALID_PLAN_SPEC" });
    expect(validate({ ...a, review: {} }, { ...b, review: {}, scopeHints: [" "] })).toMatchObject({
      code: "INVALID_PLAN_SPEC",
    });
    const hints = Array.from({ length: 16 }, (_, i) => `p${i}`);
    const segments = Array(24).fill("a").join("/");
    expect(validate({ ...a, scopeHints: hints }).ok).toBe(true);
    expect(validate({ ...a, scopeHints: [...hints, "p0"] })).toMatchObject({
      code: "INVALID_PLAN_SPEC",
    });
    expect(validate({ ...a, scopeHints: ["x".repeat(256), segments] }).ok).toBe(true);
    for (const hint of ["src/../secret", "..", "src\0x", "src\n", "x".repeat(257), `${segments}/b`])
      expect(validate({ ...a, scopeHints: [hint] })).toMatchObject({ code: "INVALID_PLAN_SPEC" });
    for (const [left, right] of [
      ["apps/web/**/*.tsx", "apps/web/src/**"],
      ["apps/web", "apps/web/x"],
      ["a/**/b", "a/b"],
      ["a/?/x", "a/*/x"],
      ["a**z", "ab/**/z"],
      ["a**/b", "ab/x/b"],
      ["a/**/x*.ts", "a/b/*y.ts"],
    ] as const) {
      const r = validate(
        { ...a, review: {}, scopeHints: [left] },
        { ...b, review: {}, scopeHints: [right] },
      );
      expect(r).toMatchObject({ code: "PLAN_SCOPE_OVERLAP" });
      if (!r.ok)
        for (const token of ["left", "right", left, right]) expect(r.message).toContain(token);
    }
    for (const [left, right] of [
      ["a/*/x", "a/?"],
      ["a**/b", "a?"],
      ["apps/web", "apps/web2"],
      ["a/b\u2028c", "a/bc"],
      ["a/*.ts", "a/**/*.tsx"],
      ["a/*", "a/*/b"],
      ["a/?", "a/xy"],
      ["a/**/b", "a/?b"],
    ] as const) {
      expect(
        validate(
          { ...a, review: {}, scopeHints: [left] },
          { ...b, review: {}, scopeHints: [right] },
        ).ok,
      ).toBe(true);
    }
    expect(validate({ ...a, review: {} }, { ...b, review: {} })).toMatchObject({
      ok: true,
      nodes: [{ scopeHints: ["apps/web"] }, { scopeHints: ["apps/server/**"] }, {}, {}],
    });
    const mid = { ...a, nodeId: "mid", dependsOn: ["left"] };
    const last = { ...a, nodeId: "last", dependsOn: ["mid"] };
    expect(validate({ ...mid, review: {} }, { ...a, review: {} }).ok).toBe(true);
    expect(validate(last, mid, a).ok).toBe(true);
    expect(validate({ ...a, stage: "contract" }, mid, last).ok).toBe(true);
  });

  it("review を合成してから総数・深さを検査し、手動監査の二重指定を拒否する", () => {
    const { state } = seedProject(makeSeqIds("expand"), { withContractCmd: true });
    const validate = (nodes: ExecutionPlanNodeInput[]) =>
      validateExecutionPlanSpec({
        projectId: "proj-1",
        planId: "plan",
        nodes,
        primaryRepoId: "repo-1",
        repositories: state.repositories,
        verificationSpecs: state.verificationSpecs,
      });
    const root = { nodeId: "root", stage: "contract" as const, title: "契約", prompt: "契約" };
    const shards = Array.from({ length: 6 }, (_, i) => ({
      nodeId: `s${i}`,
      stage: "implement" as const,
      title: "実装",
      prompt: "実装",
      dependsOn: ["root"],
      scopeHints: [`src/s${i}`],
      review: {},
    }));
    const result = validate([root, ...shards]);
    expect(result).toMatchObject({ ok: true, maxDepth: 3 });
    if (!result.ok) throw new Error(result.message);
    expect(result.nodes).toHaveLength(13);
    expect(isAutoIntegrationPlan(result.nodes)).toBe(true);
    expect(isAutoIntegrationPlan(result.nodes.filter((n) => n.nodeId !== "s0__audit"))).toBe(false);
    expect(result.nodes[7]).toMatchObject({
      nodeId: "s0__audit",
      stage: "audit",
      dependsOn: ["s0"],
      requestedSlot: "review",
      synthesizedForNodeId: "s0",
      maxReviewRounds: 2,
      reviewRepairRemaining: 2,
      rejectedHeadTreeHashes: [],
    });
    expect(
      validate([
        ...shards,
        root,
        { ...root, nodeId: "other", stage: "implement", scopeHints: ["other"] },
      ]),
    ).toMatchObject({ code: "INVALID_PLAN_SPEC" });
    expect(
      validate([root, ...shards, { ...root, nodeId: "other", stage: "implement", review: {} }]),
    ).toMatchObject({ code: "PLAN_NODE_LIMIT_EXCEEDED" });
    // contract がなければ 7 + 7 = 14 でも、合成監査の上限 6 を超える。
    expect(
      validate(
        Array.from({ length: 7 }, (_, i) => ({
          ...root,
          nodeId: `impl-${i}`,
          stage: "implement" as const,
          review: {},
        })),
      ),
    ).toMatchObject({ code: "PLAN_NODE_LIMIT_EXCEEDED" });
    const impl = must(shards[0], "実装");
    for (const maxRounds of [0, 1.1, 4])
      expect(validate([root, { ...impl, review: { maxRounds } }])).toMatchObject({
        code: "INVALID_PLAN_SPEC",
      });
    expect(validate([{ ...root, review: {} }])).toMatchObject({ code: "INVALID_PLAN_SPEC" });
    expect(
      validate([root, impl, { ...root, nodeId: "audit", stage: "audit", dependsOn: ["s0"] }]),
    ).toMatchObject({ code: "INVALID_PLAN_SPEC" });
    expect(validate([root, impl, { ...root, nodeId: "s0__audit" }])).toMatchObject({
      code: "INVALID_PLAN_SPEC",
    });
    expect(validate([root, impl, { ...impl, nodeId: "last", dependsOn: ["s0"] }])).toMatchObject({
      code: "PLAN_DEPTH_EXCEEDED",
    });
  });

  it("承認待ちのパッチで review と親子キャンセルを永続化し、既存の残り回数を保つ", () => {
    const t = setupRunningAudit(false, [], { maxRounds: 3 });
    const { step, projectId, planId } = t;
    step({ type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 1 });
    const patch = (
      expectedRevision: number,
      decisionId: string,
      addNodes: ExecutionPlanNodeInput[],
      cancelNodeIds: string[],
    ) => {
      step({
        type: "ProposePlanPatch",
        projectId,
        planId,
        coordinatorThreadId: "coord-1",
        expectedRevision,
        decisionId,
        reason: "更新",
        addNodes,
        cancelNodeIds,
      });
      t.reload();
      const pending = t.state.decisions[decisionId]?.evidence?.planPatch;
      step({ type: "ResolveDecision", projectId, decisionId, optionId: "approve" });
      t.reload();
      return pending;
    };
    const extra = {
      nodeId: "extra",
      stage: "implement" as const,
      title: "追加",
      prompt: "追加",
      scopeHints: ["extra"],
      review: { maxRounds: 1 },
    };
    expect(() => patch(1, "overlap", [{ ...extra, scopeHints: ["a/**"] }], [])).toThrow(
      /PLAN_SCOPE_OVERLAP/,
    );
    expect(patch(1, "add", [extra], [])?.addNodes[0]?.review).toEqual({ maxRounds: 1 });
    expect(
      t.state.executionPlanNodes[planId]?.find((n) => n.nodeId === "extra__audit"),
    ).toMatchObject({ status: "pending", reviewRepairRemaining: 1 });
    expect(patch(2, "cancel", [], ["extra"])?.cancelNodeIds).toEqual(["extra", "extra__audit"]);
    expect(
      t.state.executionPlanNodes[planId]
        ?.filter((n) => n.status === "cancelled")
        .map((n) => n.nodeId)
        .sort(),
    ).toEqual(["extra", "extra__audit"]);
    expect(t.audit()?.reviewRepairRemaining).toBe(3);
  });

  type AuditFixture = ReturnType<typeof setupRunningAudit>;
  function onlyStart(res: { outboxEffects: readonly OutboxEffect[] }) {
    const turns = findOutboxEffects(res.outboxEffects, "START_TURN");
    expect(turns).toHaveLength(1);
    return must(turns[0], "開始ターン").payload;
  }
  it("合成監査のない従来 Plan では範囲外パスが証跡にあっても採用を妨げない", () => {
    const t = setupRunningAudit(false, ["b"]);
    const { projectId, planId } = t;
    const b = t.root("b");
    const done = t.complete(b, "cp-b");
    const { runId } = must(
      findOutboxEffects(done.outboxEffects, "RUN_VERIFICATION")[0],
      "検証",
    ).payload;
    const result = t.step({
      type: "RecordVerificationResult",
      projectId,
      repoId: "repo-1",
      threadId: b.threadId,
      runId,
      status: "passed",
      baseSha: "base",
      headTreeHash: "head-b",
      mergedTreeHash: "tree-b",
      testDelta: { ...EMPTY_TEST_DELTA_SUMMARY, outOfScopePaths: ["x", "y"] },
    });
    t.reload();
    expect(result.outboxEffects).toHaveLength(0);
    expect(t.state.executionPlans[planId]?.status).toBe("running");
    expect(t.state.verificationRuns[runId]?.adoptable).toBe(true);
    expect(Object.values(t.state.decisions).filter((d) => d.status === "pending")).toEqual([
      expect.objectContaining({ kind: "adopt", threadId: b.threadId }),
    ]);
  });

  function holdPlan(t: AuditFixture, hold: boolean) {
    return t.step({ type: "SetExecutionPlanHold", projectId: t.projectId, planId: t.planId, hold });
  }

  function planView(t: AuditFixture) {
    return deriveWorkRequestView(t.state, {
      projectId: t.projectId,
      id: "request",
      title: "依頼",
      planIds: [t.planId],
      threadIds: [],
      arenaIds: [],
      originTurnId: null,
      originMessageId: null,
      waits: [],
      closure: null,
      next: null,
      revision: 1,
      createdAt: 1,
      updatedAt: 1,
    });
  }

  it("Plan の保留だけが変わっても進行中の依頼に差分を配信する", () => {
    const t = setupRunningAudit(false, [], {});
    const plan = must(t.state.executionPlans[t.planId], "Plan");
    const before = { ...t.state, workRequests: { request: planView(t) } };
    const after = {
      ...before,
      executionPlans: { ...before.executionPlans, [t.planId]: { ...plan, hold: true } },
    };
    expect(workRequestChanges(before, after, t.projectId, getStateIndex)).toMatchObject([
      {
        op: "workRequest.upserted",
        workRequest: { derivedStatus: "running", planSummary: { hold: true, draining: true } },
      },
    ]);
  });

  it("保留は supervisor に許可せず、終了した Plan は解除だけを許可する", () => {
    expect(isCommandAllowedForRemoteScope("SetExecutionPlanHold", "supervisor")).toBe(false);
    expect(isCommandAllowedForRemoteScope("SetExecutionPlanHold", "full")).toBe(true);
    const frame = {
      t: "command",
      commandId: "c",
      payload: { type: "SetExecutionPlanHold", projectId: "p", planId: "plan", hold: true },
    } as const;
    const full = { mode: "remote", scope: "full", deviceId: "d", deviceName: "d" } as const;
    expect(isClientFrameAllowedForAuthContext(frame, full, "direct_remote")).toBe(true);
    expect(
      isClientFrameAllowedForAuthContext(frame, { ...full, scope: "supervisor" }, "direct_remote"),
    ).toBe(false);
    expect(isClientFrameAllowedForAuthContext(frame, full, "e2ee")).toBe(true);
    expect(
      isClientFrameAllowedForAuthContext(frame, { ...full, scope: "supervisor" }, "e2ee"),
    ).toBe(false);
    const t = setupRunningAudit(false, [], {});
    holdPlan(t, true);
    t.review(t.threadId, "old", "approve");
    expect(t.state.executionPlans[t.planId]).toMatchObject({ status: "completed", hold: false });
    t.reload();
    expect(t.state.executionPlans[t.planId]?.hold).toBe(false);
    expect(() => holdPlan(t, true)).toThrow(expect.objectContaining({ code: "INVALID_STATE" }));
    expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
    expect(holdPlan(t, false).events).toHaveLength(0);
  });

  it("保留中も権限待ちは進行中や静止より優先する", () => {
    const t = setupRunningAudit(false, [], {});
    holdPlan(t, true);
    Object.assign(must(t.state.threads[t.threadId], "監査"), { status: "awaiting_permission" });
    expect(planView(t)).toMatchObject({
      derivedStatus: "waiting_on_user",
      statusReason: "approval",
      planSummary: { hold: true, draining: false },
    });
  });

  function heldFailure({ capped = false, blocked = false } = {}) {
    const t = setupRunningAudit(false, ["b"], {});
    const { projectId, threadId, turnId } = t;
    if (!blocked) {
      t.review(threadId, "old", "approve");
      if (!capped) t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    }
    t.step({
      type: "UpdateProjectSettings",
      projectId,
      autoRepairEnabled: true,
      maxRepairAttempts: 2,
      maxConcurrentWorkers: capped ? 1 : 2,
    });
    const b = t.root("b");
    const verify = t.complete(b, "cp-b");
    const { runId } = must(
      findOutboxEffects(verify.outboxEffects, "RUN_VERIFICATION")[0],
      "検証",
    ).payload;
    holdPlan(t, true);
    if (blocked) {
      t.step({
        type: "FailTurn",
        projectId,
        threadId,
        turnId,
        errorKind: "UnknownEngineError",
        errorDetail: "監査失敗",
      });
      expect(t.state.executionPlans[t.planId]).toMatchObject({ status: "blocked", hold: true });
    }
    const result = t.step({
      type: "RecordVerificationResult",
      projectId,
      repoId: "repo-1",
      threadId: b.threadId,
      runId,
      status: "failed",
      failureKind: "command_exit",
      failedCommandId: "test",
      exitCode: 1,
      baseSha: "base",
      headTreeHash: "head-b",
      mergedTreeHash: "tree-b",
      logDigest: "failure",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
    });
    expect(result.outboxEffects).toHaveLength(0);
    expect(t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b")).toMatchObject({
      pendingRepairRunId: runId,
      status: "ready",
    });
    t.reload();
    return { t, worker: b.threadId };
  }

  it.each([true, false])(
    "保留中に別シャードの監査が停止しても機械修復は復帰と保留解除を待つ（先に解除=%s）",
    (resumeFirst) => {
      const { t, worker } = heldFailure({ blocked: true });
      const decision = halt(t, "turn_failed");
      if (resumeFirst) expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
      const recovery = t.step({
        type: "ResolveDecision",
        projectId: t.projectId,
        decisionId: decision.id,
        optionId: "steer",
        responseNote: "監査対象を修正",
      });
      expect(t.state.executionPlans[t.planId]).toMatchObject({
        status: "running",
        hold: !resumeFirst,
      });
      const starts = findOutboxEffects(recovery.outboxEffects, "START_TURN").map((e) => e.payload);
      expect(starts).toHaveLength(resumeFirst ? 2 : 1);
      expect(starts[0]?.threadId).toBe(t.targetThreadId);
      const repair = resumeFirst ? must(starts[1], "機械修復") : onlyStart(holdPlan(t, false));
      expect(repair.threadId).toBe(worker);
      expect(t.state.turns[repair.turnId]?.triggerKind).toBe("verification_repair");
    },
  );

  it.each(["SendPrompt", "SteerWorker"] as const)(
    "機械修復の予約を %s で引き継ぎ、解除後も人間のターンと検証を継続する",
    (mode) => {
      const { t, worker } = heldFailure();
      const node = () => t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b");
      const manual = onlyStart(
        mode === "SendPrompt"
          ? t.send(worker)
          : t.step({
              type: "SteerWorker",
              projectId: t.projectId,
              workerThreadId: worker,
              turnId: "manual",
              userMessageId: "manual-message",
              feedbackPrompt: "手動で修正",
            }),
      );
      expect(node()).toMatchObject({ status: "running", pendingRepairRunId: null });
      t.reload();
      expect(node()).toMatchObject({ status: "running", pendingRepairRunId: null });
      expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
      holdPlan(t, true);
      const verify = t.complete(manual, "cp-manual");
      expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
      expect(node()).toMatchObject({ status: "verifying", pendingRepairRunId: null });
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
      expect(Object.values(t.state.decisions).some((d) => d.kind === "repair_exhausted")).toBe(
        false,
      );
      const audit = onlyStart(t.pass(verify, "manual"));
      expect(t.state.threads[audit.threadId]?.planNodeId).toBe("b__audit");
    },
  );

  it("修復予約の参照が欠けても別 Worker の CompleteTurn は確定する", () => {
    const { t } = heldFailure({ capped: true });
    holdPlan(t, false);
    const node = must(
      t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b"),
      "実装",
    );
    Object.assign(node, { pendingRepairRunId: "missing" });
    const result = t.step({
      type: "CompleteTurn",
      projectId: t.projectId,
      threadId: t.threadId,
      turnId: t.turnId,
    });
    expect(result.outboxEffects).toHaveLength(0);
    t.reload();
    expect(t.state.turns[t.turnId]?.status).toBe("completed");
  });

  it.each(["running", "verifying"] as const)(
    "旧状態に残った機械修復の予約を解除し後続の %s を優先する",
    (status) => {
      const { t, worker } = heldFailure();
      const node = () =>
        must(
          t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b"),
          "実装",
        );
      const pendingRepairRunId = must(node().pendingRepairRunId, "予約");
      const manual = onlyStart(t.send(worker));
      if (status === "verifying") t.complete(manual, "new-checkpoint");
      Object.assign(node(), { status: "ready", pendingRepairRunId });
      expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
      expect(node()).toMatchObject({ status, pendingRepairRunId: null });
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
      expect(Object.values(t.state.decisions).some((d) => d.kind === "repair_exhausted")).toBe(
        false,
      );
    },
  );

  it("保留中の機械検証失敗は再読込後の解除で一度だけ修復する", () => {
    const { t, worker } = heldFailure();
    expect(planView(t)).toMatchObject({
      derivedStatus: "waiting_on_user",
      statusReason: "held",
      canClose: false,
    });
    expect(t.state.threads[worker]?.repairAttemptsSinceUser).toBe(0);
    const start = onlyStart(holdPlan(t, false));
    expect(start.threadId).toBe(worker);
    expect(t.state.turns[start.turnId]?.triggerKind).toBe("verification_repair");
    t.reload();
    expect(t.state.threads[worker]?.repairAttemptsSinceUser).toBe(1);
    expect(holdPlan(t, false).events).toHaveLength(0);
    holdPlan(t, true);
    expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
  });

  it("保留解除時に定員なら空きができた時点で機械検証の修復を送る", () => {
    const { t, worker } = heldFailure({ capped: true });
    expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
    const start = onlyStart(
      t.step({
        type: "CompleteTurn",
        projectId: t.projectId,
        threadId: t.threadId,
        turnId: t.turnId,
      }),
    );
    expect(start.threadId).toBe(worker);
    expect(t.state.turns[start.turnId]?.triggerKind).toBe("verification_repair");
  });

  it.each(["上限到達", "検証対象変更"])("保留中の%sは解除時に修復を停止する", (reason) => {
    const { t, worker } = heldFailure();
    const thread = must(t.state.threads[worker], "実装");
    if (reason === "上限到達") {
      Object.assign(thread, { repairAttemptsSinceUser: 1 });
      t.step({ type: "UpdateProjectSettings", projectId: t.projectId, maxRepairAttempts: 1 });
    } else Object.assign(thread, { latestCheckpointRef: "cp-changed" });
    expect(holdPlan(t, false).outboxEffects).toHaveLength(0);
    expect(t.state.executionPlans[t.planId]?.status).toBe("blocked");
    expect(Object.values(t.state.decisions)).toContainEqual(
      expect.objectContaining({ threadId: worker, kind: "repair_exhausted", status: "pending" }),
    );
  });

  it("保留中の差し戻しは燃料を一度だけ予約し、再読込後も同じ Worker で修正と再監査を再開できる", () => {
    const t = setupRunningAudit(false, [], {});
    expect(holdPlan(t, true).outboxEffects).toHaveLength(0);
    expect(holdPlan(t, true).events).toHaveLength(0);
    expect(planView(t)).toMatchObject({
      derivedStatus: "running",
      planSummary: { draining: true },
    });
    expect(reject(t, "old").outboxEffects).toHaveLength(0);
    t.reload();
    expect(t.audit()).toMatchObject({ status: "pending", reviewRepairRemaining: 1 });
    expect(planView(t)).toMatchObject({
      derivedStatus: "waiting_on_user",
      statusReason: "held",
      canClose: false,
      planSummary: {
        hold: true,
        draining: false,
        status: "running",
        approvedShards: 0,
        totalShards: 1,
        usedReviewRounds: 1,
        maxReviewRounds: 2,
      },
    });
    const repair = onlyStart(holdPlan(t, false));
    expect(repair.threadId).toBe(t.targetThreadId);
    const verifying = t.complete(repair, "cp-next");
    holdPlan(t, true);
    expect(planView(t).planSummary?.draining).toBe(true);
    expect(t.pass(verifying, "next").outboxEffects).toHaveLength(0);
    expect(planView(t).statusReason).toBe("held");
    const next = onlyStart(holdPlan(t, false));
    expect(t.audit()).toMatchObject({
      status: "running",
      assignedThreadId: next.threadId,
      reviewRepairRemaining: 1,
    });
  });

  it("保留中も上限を超えた差し戻しは停止し、集計は取消分を除いた最大値を使う", () => {
    const t = setupRunningAudit(false, [], {});
    const audit = must(t.audit(), "監査");
    const plan = must(t.state.executionPlans[t.planId], "Plan");
    expect(
      summarizeExecutionPlan(
        plan,
        [
          ...Array.from({ length: 6 }, (_, i) => ({
            ...audit,
            nodeId: String(i),
            status: i < 3 ? ("verified" as const) : ("pending" as const),
            reviewRepairRemaining: 1,
          })),
          { ...audit, status: "cancelled", maxReviewRounds: 3, reviewRepairRemaining: 0 },
        ],
        false,
      ),
    ).toMatchObject({ approvedShards: 3, totalShards: 6, usedReviewRounds: 1, maxReviewRounds: 2 });
    Object.assign(audit, { reviewRepairRemaining: 0 });
    holdPlan(t, true);
    t.review(t.threadId, "old", "request_changes");
    halt(t, "review_repair_exhausted");
  });

  it("全監査合格後の保留解除で自動統合を一度だけ起動し、統合中の保留で取り消さない", () => {
    const { t, train, passTrain } = autoTrainFixture(true);
    expect(holdPlan(t, false).events).toHaveLength(0);
    expect(holdPlan(t, true).outboxEffects).toHaveLength(0);
    expect(planView(t).planSummary?.draining).toBe(true);
    passTrain(train);
    expect(t.state.integrationTrains[train.id]?.status).toBe("passed");
    expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
  });

  function autoTrainFixture(holdBeforeVerdict = false) {
    const t = setupRunningAudit(false, ["b"], {});
    const { projectId, planId, step } = t;
    const first = t.review(t.threadId, "old", "approve");
    expect(first.outboxEffects).toHaveLength(0);
    expect(Object.values(t.state.decisions).filter((d) => d.kind === "adopt")).toHaveLength(0);
    expect(Object.values(t.state.inboxItems)).toHaveLength(0);
    step({ type: "CompleteTurn", projectId, threadId: t.threadId, turnId: t.turnId });
    const b = t.root("b");
    const approveB = (worker: typeof b, version: string, restoreCompleted = false) => {
      const reviewer = onlyStart(t.pass(t.complete(worker, `cp-${version}`), version));
      step({
        type: "DispatchTurn",
        projectId,
        threadId: reviewer.threadId,
        turnId: reviewer.turnId,
        engineSessionId: null,
      });
      if (restoreCompleted)
        Object.assign(must(t.state.executionPlans[planId], "旧 Plan"), { status: "completed" });
      if (holdBeforeVerdict) holdPlan(t, true);
      const accepted = step({
        type: "RecordReviewVerdict",
        projectId,
        verdictId: `approve-${version}`,
        reviewerThreadId: reviewer.threadId,
        targetThreadId: b.threadId,
        targetTreeHash: `merged-${version}`,
        verdict: "approve",
        independence: "independent",
        reviewerFamily: must(t.state.threads[reviewer.threadId]?.routing, "routing").family,
        findings: [],
        summary: "承認",
      });
      step({
        type: "CompleteTurn",
        projectId,
        threadId: reviewer.threadId,
        turnId: reviewer.turnId,
      });
      if (holdBeforeVerdict) {
        expect(accepted.outboxEffects).toHaveLength(0);
        expect(Object.values(t.state.integrationTrains)).toHaveLength(0);
        expect(planView(t)).toMatchObject({
          statusReason: "held",
          planSummary: { approvedShards: 2, totalShards: 2 },
        });
      }
      const started = holdBeforeVerdict ? holdPlan(t, false) : accepted;
      expect(started.outboxEffects.map((e) => e.effectType)).toEqual(["RUN_INTEGRATION_TRAIN"]);
      const effect = must(
        findOutboxEffects(started.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
        "自動統合",
      );
      return must(t.state.integrationTrains[effect.payload.trainId], "自動統合");
    };
    const train = approveB(b, "b");
    expect(train).toMatchObject({
      targetNodeId: null,
      planId,
      status: "queued",
      members: [
        { nodeId: "a", checkpointRef: "cp-old", headTreeHash: "head-old" },
        { nodeId: "b", checkpointRef: "cp-b", headTreeHash: "head-b" },
      ],
    });
    expect(t.state.executionPlans[planId]?.status).toBe("running");
    expect(Object.values(t.state.inboxItems)).toHaveLength(0);
    const passTrain = (target: typeof train) =>
      step({
        type: "RecordIntegrationTrain",
        projectId,
        train: {
          ...target,
          status: "passed",
          adoptable: true,
          combinedTreeHash: "combined",
          verifiedCommitSha: "combined-sha",
        },
      });
    return { t, train, passTrain, approveB };
  }

  it.each(["SendPrompt", "SteerWorker"] as const)(
    "採用待ちの2番目のシャードを %s で更新し、再監査後に一度だけ再統合する",
    (mode) => {
      const { t, train, passTrain, approveB } = autoTrainFixture();
      passTrain(train);
      const old = t.pendingAdopt();
      const worker = t.root("b");
      expect(old.threadId).not.toBe(worker.threadId);
      const start =
        mode === "SendPrompt"
          ? t.send(worker.threadId)
          : t.step({
              type: "SteerWorker",
              projectId: t.projectId,
              workerThreadId: worker.threadId,
              turnId: "new-turn",
              userMessageId: "new-message",
              feedbackPrompt: "更新",
            });
      t.reload();
      expect(t.state.decisions[old.id]?.status).toBe("superseded");
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
      const next = approveB(onlyStart(start), "updated");
      expect(next.id).not.toBe(train.id);
      expect(next.members[1]?.checkpointRef).toBe("cp-updated");
      expect(
        passTrain(next).events.filter((e) => e.eventType === "InboxItemEnqueued"),
      ).toHaveLength(1);
      expect(
        Object.values(t.state.decisions).filter(
          (d) => d.kind === "adopt" && d.status === "pending",
        ),
      ).toEqual([expect.objectContaining({ sourceRefId: next.id })]);
      expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
    },
  );

  it.each([false, true])(
    "合流中・採用待ちに元の監査担当が承認を撤回する（採用待ち=%s）",
    (pending) => {
      const { t, train, passTrain, approveB } = autoTrainFixture();
      if (pending) passTrain(train);
      const old = pending ? t.pendingAdopt() : undefined;
      const reviewer = must(
        t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b__audit")
          ?.assignedThreadId,
        "監査担当",
      );
      const reject = t.step({
        type: "RecordReviewVerdict",
        projectId: t.projectId,
        verdictId: "retracted-b",
        reviewerThreadId: reviewer,
        targetThreadId: t.root("b").threadId,
        targetTreeHash: "merged-b",
        verdict: "request_changes",
        independence: "independent",
        reviewerFamily: must(t.state.threads[reviewer]?.routing, "routing").family,
        findings: [],
        summary: "修正依頼",
      });
      if (old) {
        expect(t.state.decisions[old.id]?.status).toBe("superseded");
        expect(reject.events).toContainEqual(
          expect.objectContaining({
            eventType: "DecisionInvalidated",
            payload: expect.objectContaining({
              decisionId: old.id,
              reason: "review_requested_changes",
            }),
          }),
        );
      } else {
        expect(t.state.integrationTrains[train.id]?.status).toBe("cancelled");
        expect(passTrain(train).events).toHaveLength(0);
      }
      t.reload();
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
      expect(
        t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "b__audit"),
      ).toMatchObject({ status: "pending", reviewRepairRemaining: 1 });
      expect(reject.events.some((e) => e.eventType === "InboxItemEnqueued")).toBe(false);
      const repair = onlyStart(reject);
      expect(repair.threadId).toBe(t.root("b").threadId);
      const next = approveB(repair, "repaired");
      passTrain(next);
      expect(t.pendingAdopt().sourceRefId).toBe(next.id);
    },
  );

  it("旧版で completed のまま再監査が進んだ場合も変更後のメンバーで統合する", () => {
    const { t, train, passTrain, approveB } = autoTrainFixture();
    passTrain(train);
    const next = approveB(onlyStart(t.send(t.root("b").threadId)), "restored", true);
    expect(t.state.executionPlans[t.planId]?.status).toBe("running");
    passTrain(next);
    expect(t.pendingAdopt().sourceRefId).toBe(next.id);
  });

  it("残り0回の承認撤回は採用判断を取り消し、1件だけ停止を通知する", () => {
    const { t, train, passTrain } = autoTrainFixture();
    passTrain(train);
    const old = t.pendingAdopt();
    Object.assign(must(t.audit(), "監査"), { reviewRepairRemaining: 0 });
    const stopped = t.review(t.threadId, "old", "request_changes");
    expect(stopped.outboxEffects).toHaveLength(0);
    expect(stopped.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(1);
    expect(t.state.decisions[old.id]?.status).toBe("superseded");
    expect(t.state.executionPlans[t.planId]?.status).toBe("blocked");
    expect(Object.values(t.state.decisions).filter((d) => d.status === "pending")).toEqual([
      expect.objectContaining({ kind: "repair_exhausted", reason: "review_repair_exhausted" }),
    ]);
  });

  it("監査対象の差し替えと採用済み Train の承認撤回を拒否する", () => {
    const { t, train, passTrain } = autoTrainFixture();
    passTrain(train);
    expect(() => t.review(t.threadId, "other", "request_changes")).toThrow(/different merged tree/);
    const decision = t.pendingAdopt();
    t.step({
      type: "FinalizeIntegrationTrainAdoption",
      projectId: t.projectId,
      trainId: train.id,
      strategy: "merge",
      adoptedCommit: "landed",
      mergedIntoBranch: "main",
      decisionResolution: { decisionId: decision.id, optionId: "merge" },
    });
    expect(() => t.review(t.threadId, "old", "request_changes")).toThrow(/pending adoption/);
    expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
  });

  it("採用待ちの先頭・後続どちらの手動検証でも旧判断を一度だけ失効させる", () => {
    for (const id of ["a", "b"]) {
      const { t, train, passTrain } = autoTrainFixture();
      passTrain(train);
      const old = t.pendingAdopt();
      const result = t.step({
        type: "RunVerification",
        projectId: t.projectId,
        threadId: t.root(id).threadId,
        repoId: "repo-1",
      });
      expect(
        result.events.filter(
          (e) => e.eventType === "DecisionInvalidated" && e.payload.decisionId === old.id,
        ),
      ).toHaveLength(1);
      expect(t.state.decisions[old.id]?.status).toBe("superseded");
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
    }
  });

  it.each(["unmergeable", "failed", "error"] as const)(
    "自動統合 %s 後の Steer で対象だけを再監査・再統合する",
    (status) => {
      const { t, train, passTrain, approveB } = autoTrainFixture();
      const { step, projectId, planId } = t;
      const conflictingThreadId = t.root("b").threadId;
      const failed = step({
        type: "RecordIntegrationTrain",
        projectId,
        train: { ...train, status, conflictingThreadId },
      });
      expect(failed.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(1);
      t.reload();
      expect(t.state.executionPlans[planId]?.status).toBe("blocked");
      const halt = must(
        Object.values(t.state.decisions).find((d) => d.kind === "repair_exhausted"),
        "統合停止",
      );
      expect(halt).toMatchObject({
        threadId: conflictingThreadId,
        reason:
          status === "unmergeable" ? "integration_train_conflict" : "integration_train_failed",
      });
      const repair = onlyStart(
        step({
          type: "ResolveDecision",
          projectId,
          decisionId: halt.id,
          optionId: "steer",
          responseNote: "修正",
        }),
      );
      expect(t.state.executionPlans[planId]?.status).toBe("running");
      expect(
        t.state.executionPlanNodes[planId]?.find((n) => n.nodeId === "b__audit"),
      ).toMatchObject({
        status: "pending",
        assignedThreadId: null,
        verifiedRunId: null,
        reviewRepairRemaining: 2,
      });
      const next = approveB(repair, "fixed");
      expect(next.id).not.toBe(train.id);
      expect(next.members[1]?.checkpointRef).toBe("cp-fixed");
      expect(
        passTrain(next).events.filter((e) => e.eventType === "InboxItemEnqueued"),
      ).toHaveLength(1);
      expect(t.pendingAdopt().sourceRefId).toBe(next.id);
      expect(t.state.executionPlans[planId]?.status).toBe("completed");
    },
  );

  it("自動統合中の再起動では停止を通知し、人間の再試行で固定メンバーのまま再開する", () => {
    const { t, train, passTrain } = autoTrainFixture();
    const { step, projectId, planId } = t;
    t.reload();
    const interrupted = step({
      type: "InterruptInflightVerifications",
      projectId,
      runIds: [],
      trainIds: [train.id],
      reason: "daemon_restarted",
    });
    expect(interrupted.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(1);
    expect(t.state.executionPlans[planId]?.status).toBe("blocked");
    const halt = must(
      Object.values(t.state.decisions).find((d) => d.kind === "repair_exhausted"),
      "停止",
    );
    const retry = step({
      type: "ResolveDecision",
      projectId,
      decisionId: halt.id,
      optionId: "retry_verification",
    });
    const effect = must(
      findOutboxEffects(retry.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "再試行",
    );
    const next = must(t.state.integrationTrains[effect.payload.trainId], "再統合");
    expect(next.members).toEqual(train.members);
    expect(t.state.executionPlans[planId]?.status).toBe("running");
    passTrain(next);
    expect(t.pendingAdopt().sourceRefId).toBe(next.id);
  });

  it.each([false, true])(
    "ローカル Base 進行で全承認を引き継ぎ新たな統合だけを採用可能にする (承認待ち=%s)",
    (pending) => {
      const { t, train, passTrain } = autoTrainFixture();
      if (pending) passTrain(train);
      const tasks = t.advance("next");
      expect(tasks).toHaveLength(2);
      if (!pending) passTrain(train);
      expect(t.state.executionPlans[t.planId]?.status).toBe("running");
      expect(
        Object.values(t.state.decisions).filter(
          (d) => d.kind === "adopt" && d.status === "pending",
        ),
      ).toHaveLength(0);
      for (const [i, task] of tasks.entries()) {
        const { threadId, runId } = task.payload;
        const version = threadId === t.targetThreadId ? "old" : "b";
        const r = t.step({
          type: "RecordVerificationResult",
          projectId: t.projectId,
          repoId: "repo-1",
          runId,
          threadId,
          status: "passed",
          baseSha: "next",
          sandboxMode: "os_sandbox",
          headTreeHash: `head-${version}`,
          mergedTreeHash: `next-${version}`,
          verifiedCommitSha: `sha-next-${version}`,
          testDelta: EMPTY_TEST_DELTA_SUMMARY,
        });
        expect(r.outboxEffects.map((e) => e.effectType)).toEqual(
          i === 0 ? [] : ["RUN_INTEGRATION_TRAIN"],
        );
        expect(r.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(0);
      }
      const next = must(
        Object.values(t.state.integrationTrains).find((tr) => tr.baseSha === "next"),
        "新しい統合",
      );
      passTrain(next);
      expect(t.pendingAdopt()).toMatchObject({
        sourceRefId: next.id,
        evidence: { baseSha: "next" },
      });
      expect(passTrain(next).events).toHaveLength(0);
      expect(Object.values(t.state.reviewVerdicts)).toHaveLength(2);
    },
  );

  function reject(
    t: AuditFixture,
    version: string,
    reviewer: { threadId: string; turnId: string } = t,
  ) {
    if (t.state.turns[reviewer.turnId]?.status === "requested")
      t.step({
        type: "DispatchTurn",
        projectId: t.projectId,
        threadId: reviewer.threadId,
        turnId: reviewer.turnId,
        engineSessionId: null,
      });
    const result = t.review(reviewer.threadId, version, "request_changes");
    const finish = t.step({
      type: "RecordWorkerFinished",
      projectId: t.projectId,
      workerThreadId: reviewer.threadId,
      turnId: reviewer.turnId,
      status: "done",
      summary: "修正依頼",
    });
    const event = must(
      finish.events.find((e) => e.eventType === "WorkerFinished"),
      "完了",
    );
    expect(isSupersededNotification(event, finish.events, t.state)).toBe(true);
    const end = t.step({
      type: "CompleteTurn",
      projectId: t.projectId,
      threadId: reviewer.threadId,
      turnId: reviewer.turnId,
    });
    if (t.audit()?.status !== "blocked") expect(Object.values(t.state.inboxItems)).toHaveLength(0);
    expect(Object.values(t.state.decisions).filter((d) => d.kind === "adopt")).toHaveLength(0);
    return result.outboxEffects.length ? result : end;
  }
  function halt(t: AuditFixture, reason: string) {
    const pending = Object.values(t.state.decisions).filter((d) => d.status === "pending");
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ kind: "repair_exhausted", reason });
    expect(t.state.executionPlans[t.planId]?.status).toBe("blocked");
    expect(t.audit()?.status).toBe("blocked");
    expect(Object.values(t.state.inboxItems)).toEqual([
      expect.objectContaining({
        kind: "worker_failed",
        refId: t.targetThreadId,
        threadId: "coord-1",
        status: "pending",
        wakes: true,
        trustLevel: pending[0]?.trustLevel,
        summary: expect.stringContaining(reason),
      }),
    ]);
    return must(pending[0], "停止");
  }
  function round(t: AuditFixture, version: string, next: string) {
    const repair = onlyStart(reject(t, version));
    expect(repair.threadId).toBe(t.targetThreadId);
    expect(repair.text).toContain("[error] a.ts:12 境界条件");
    expect(repair.text).toContain("上限を含める");
    expect(t.state.turns[repair.turnId]?.triggerKind).toBe("coordinator_steer");
    t.reload();
    return t.pass(t.complete(repair, `cp-${next}`), next);
  }
  it("合成監査の二度の差し戻し中は Inbox と OS 通知を抑止し、承認で一度だけ通知する", () => {
    const t = setupRunningAudit(false, [], {});
    const verification = must(
      t.first.events.find((e) => e.eventType === "VerificationRecorded"),
      "機械検証",
    );
    expect(isSupersededNotification(verification, t.first.events, t.state)).toBe(true);
    const second = onlyStart(round(t, "old", "B"));
    expect(t.audit()).toMatchObject({
      reviewRepairRemaining: 1,
      rejectedHeadTreeHashes: ["head-old"],
    });
    const repair = onlyStart(reject(t, "B", second));
    t.reload();
    expect(t.audit()).toMatchObject({
      reviewRepairRemaining: 0,
      rejectedHeadTreeHashes: ["head-old", "head-B"],
    });
    const third = onlyStart(t.pass(t.complete(repair, "cp-C"), "C"));
    expect(Object.keys(t.state.inboxItems)).toHaveLength(0);
    t.review(third.threadId, "C", "approve");
    expect(t.pendingAdopt().evidence?.mergedTreeHash).toBe("merged-C");
    expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
    expect(Object.values(t.state.inboxItems).map((i) => i.kind)).toEqual(["worker_finished"]);
  });
  it.each([false, true])("却下済みの head では再監査を起動しない (振動=%s)", (oscillate) => {
    const t = setupRunningAudit(false, [], {});
    let result = round(t, "old", oscillate ? "B" : "old");
    if (oscillate) {
      const repair = onlyStart(reject(t, "B", onlyStart(result)));
      result = t.pass(t.complete(repair, "cp-A"), "old");
    }
    expect(result.outboxEffects).toHaveLength(0);
    t.reload();
    halt(t, "review_no_progress");
    expect(t.state.executionPlanNodes[t.planId]?.every((n) => n.status === "blocked")).toBe(true);
  });
  it("差し戻し上限では人間の steer だけが燃料を補充する", () => {
    const t = setupRunningAudit(false, [], { maxRounds: 1 });
    const second = onlyStart(round(t, "old", "B"));
    expect(reject(t, "B", second).outboxEffects).toHaveLength(0);
    const decision = halt(t, "review_repair_exhausted");
    expect(() =>
      t.step({
        type: "SteerWorker",
        projectId: t.projectId,
        workerThreadId: t.targetThreadId,
        turnId: "bypass",
        userMessageId: "bypass-msg",
        feedbackPrompt: "修正",
      }),
    ).toThrow(/human resolution/);
    expect(t.audit()?.reviewRepairRemaining).toBe(0);
    const repair = onlyStart(
      t.step({
        type: "ResolveDecision",
        projectId: t.projectId,
        decisionId: decision.id,
        optionId: "steer",
        responseNote: "再開",
      }),
    );
    t.reload();
    expect(t.audit()).toMatchObject({ status: "pending", reviewRepairRemaining: 1 });
    expect(t.state.executionPlans[t.planId]?.status).toBe("running");
    const final = onlyStart(t.pass(t.complete(repair, "cp-C"), "C"));
    t.review(final.threadId, "C", "approve");
    expect(t.audit()?.status).toBe("verified");
  });
  it("同時実行枠が埋まった場合は ready を再読込し、枠が空くと同じ Worker を再開する", () => {
    const t = setupRunningAudit(false, ["sibling"], {});
    t.step({ type: "UpdateProjectSettings", projectId: t.projectId, maxConcurrentWorkers: 1 });
    expect(reject(t, "old").outboxEffects).toHaveLength(0);
    t.reload();
    expect(t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "a")?.status).toBe(
      "ready",
    );
    expect(t.advance("next")).toHaveLength(0);
    const repair = onlyStart(t.complete(t.root("sibling"), "cp-sib"));
    expect(repair.threadId).toBe(t.targetThreadId);
    expect(t.audit()?.reviewRepairRemaining).toBe(1);
  });
  it.each([
    "untrusted_thread",
    "verification_surface_touched",
    "locked_tests_touched",
    "NO_INDEPENDENT_REVIEWER",
    "review_target_busy",
  ])("安全条件 %s で自動差し戻しを停止する", (reason) => {
    const t = setupRunningAudit(false, [], {});
    const parent = must(
      t.state.executionPlanNodes[t.planId]?.find((n) => n.nodeId === "a"),
      "実装",
    );
    const run = must(t.state.verificationRuns[must(parent.verifiedRunId, "検証ID")], "検証");
    if (reason === "untrusted_thread")
      Object.assign(must(t.state.turns[t.turnId], "監査ターン"), { trustLevel: "untrusted" });
    if (reason === "verification_surface_touched")
      Object.assign(run, { testDelta: { ...run.testDelta, verificationSurfaceTouched: true } });
    if (reason === "locked_tests_touched")
      Object.assign(run, { testDelta: { ...run.testDelta, upstreamLockedTestsTouched: true } });
    if (reason === "NO_INDEPENDENT_REVIEWER")
      Object.assign(must(t.state.threads[t.targetThreadId], "実装Worker"), {
        usedFamilies: [t.state.threads[t.threadId]?.routing?.family],
      });
    if (reason === "review_target_busy") t.send(t.targetThreadId);
    expect(t.review(t.threadId, "old", "request_changes").outboxEffects).toHaveLength(0);
    expect(halt(t, reason).trustLevel).toBe(
      reason === "untrusted_thread" ? "untrusted" : "trusted",
    );
  });
  it("差し戻しターン中断後は再送も Base 追従による自動再開もしない", () => {
    const t = setupRunningAudit(false, [], {});
    const { threadId, turnId } = onlyStart(reject(t, "old"));
    t.step({
      type: "DispatchTurn",
      projectId: t.projectId,
      threadId,
      turnId,
      engineSessionId: null,
    });
    const interrupted = t.step({
      type: "InterruptTurn",
      projectId: t.projectId,
      threadId,
      turnId,
      reason: "daemon_restarted",
    });
    expect(findOutboxEffects(interrupted.outboxEffects, "START_TURN")).toHaveLength(0);
    t.reload();
    expect(t.state.executionPlans[t.planId]?.status).toBe("blocked");
    expect(t.state.turns[turnId]?.status).toBe("interrupted");
    expect(
      Object.values(t.state.decisions)
        .filter((d) => d.status === "pending")
        .map((d) => d.kind),
    ).toEqual(["repair_exhausted"]);
    expect(t.advance("next")).toHaveLength(0);
  });

  it("監査中は手動検証を拒否し、承認後に最新の Base で一度だけ再検証して承認を引き継ぐ", () => {
    const t = setupRunningAudit(false, [], {});
    expect(t.advance("next")).toHaveLength(0);
    expect(t.advance("newest")).toHaveLength(0);
    expect(() =>
      t.step({
        type: "RunVerification",
        projectId: t.projectId,
        threadId: t.targetThreadId,
      }),
    ).toThrow(/running audit/);
    t.reload();
    const approval = t.review(t.threadId, "old", "approve");
    const queued = findOutboxEffects(approval.outboxEffects, "RUN_VERIFICATION");
    expect(queued).toHaveLength(1);
    const { runId } = must(queued[0], "再検証").payload;
    expect(t.audit()?.status).toBe("verified");
    expect(Object.values(t.state.decisions).filter((d) => d.status === "pending")).toEqual([]);
    expect(Object.values(t.state.inboxItems)).toEqual([]);
    const verdict = must(Object.values(t.state.reviewVerdicts)[0], "判定");
    const result = t.step({
      type: "RecordVerificationResult",
      projectId: t.projectId,
      repoId: "repo-1",
      runId,
      threadId: t.targetThreadId,
      status: "passed",
      baseSha: "newest",
      headTreeHash: "head-old",
      mergedTreeHash: "merged-newest",
      verifiedCommitSha: "sha-newest",
      sandboxMode: "os_sandbox",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
    });
    t.reload();
    expect(result.outboxEffects).toHaveLength(0);
    expect(t.pendingAdopt().evidence).toMatchObject({
      reviewVerdictId: verdict.id,
      verificationRunId: runId,
      mergedTreeHash: "merged-newest",
    });
    expect(t.audit()).toMatchObject({ status: "verified", assignedThreadId: t.threadId });
    expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
    expect(Object.values(t.state.inboxItems).map((i) => i.kind)).toEqual(["worker_finished"]);
  });

  it("既に親の再検証が走っていても承認は記録し、再検証を二重に予約しない", () => {
    const t = setupRunningAudit(false, [], {});
    const prior = must(Object.values(t.state.verificationRuns)[0], "検証");
    // 更新前のデーモンが監査中に Base 追従を起動済みの状態を再現する。
    Object.assign(t.state.verificationRuns, {
      inflight: { ...prior, id: "inflight", status: "running", startedAt: prior.startedAt + 1 },
    });
    const res = t.review(t.threadId, "old", "approve");
    expect(res.outboxEffects).toHaveLength(0);
    expect(t.audit()?.status).toBe("verified");
    expect(t.state.executionPlans[t.planId]?.status).toBe("running");
    expect(Object.values(t.state.decisions).filter((d) => d.status === "pending")).toHaveLength(0);
    expect(Object.values(t.state.inboxItems)).toHaveLength(0);
  });

  it.each(["pending", "ready"] as const)("合成監査が %s の間も Base 再検証を保留する", (status) => {
    const t = setupRunningAudit(false, [], {});
    Object.assign(must(t.audit(), "監査"), { status, assignedThreadId: null });
    expect(t.advance("next")).toHaveLength(0);
  });

  it("監査中に Base が進んでも差し戻しを開始し、修正後の新 Base で再監査する", () => {
    const t = setupRunningAudit(false, [], {});
    expect(t.advance("next")).toHaveLength(0);
    const repair = onlyStart(reject(t, "old"));
    expect(repair.threadId).toBe(t.targetThreadId);
    const audit = onlyStart(t.pass(t.complete(repair, "cp-B"), "B", "next"));
    expect(audit.threadId).not.toBe(t.threadId);
    expect(t.audit()?.status).toBe("running");
    expect(Object.values(t.state.inboxItems)).toEqual([]);
    t.review(audit.threadId, "B", "approve");
    expect(t.pendingAdopt().evidence?.mergedTreeHash).toBe("merged-B");
  });

  it("合成監査では comment と未判定の finish(done) を拒否し、再提出を受け付ける", () => {
    const t = setupRunningAudit(false, [], {});
    expect(() => t.review(t.threadId, "old", "comment")).toThrow(/'approve' or 'request_changes'/);
    expect(() =>
      t.step({
        type: "RecordWorkerFinished",
        projectId: t.projectId,
        workerThreadId: t.threadId,
        turnId: t.turnId,
        status: "done",
        summary: "未判定",
      }),
    ).toThrow(/submit_review/);
    expect(Object.values(t.state.reviewVerdicts)).toEqual([]);
    expect(Object.values(t.state.inboxItems)).toEqual([]);
    t.review(t.threadId, "old", "approve");
    expect(t.audit()?.status).toBe("verified");
  });

  it.each(["needs_input", "blocked"] as const)(
    "判定のない finish(%s) を単一の停止判断と通知にまとめる",
    (status) => {
      const t = setupRunningAudit(false, [], {});
      const result = t.step({
        type: "RecordWorkerFinished",
        projectId: t.projectId,
        workerThreadId: t.threadId,
        turnId: t.turnId,
        status,
        summary: "判定できません",
      });
      expect(result.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(1);
      expect(result.events.filter((e) => e.eventType === "DecisionUpserted")).toHaveLength(1);
      const finish = must(
        result.events.find((e) => e.eventType === "WorkerFinished"),
        "完了",
      );
      expect(isSupersededNotification(finish, result.events, t.state)).toBe(true);
      t.reload();
      const decision = halt(t, "review_missing_verdict");
      expect(decision.evidence?.summary).toBe("判定できません");
      expect(Object.values(t.state.inboxItems)[0]?.summary).toContain("判定できません");
      expect(t.state.executionPlanNodes[t.planId]?.every((n) => n.status === "blocked")).toBe(true);
    },
  );

  it.each([
    { failure: "turn_failed", hasRun: true },
    { failure: "turn_failed", hasRun: false },
    { failure: "turn_interrupted", hasRun: true },
    { failure: "turn_interrupted", hasRun: false },
  ])(
    "合成監査の $failure で親を停止し、人間の指示で親を再開する (検証記録=$hasRun)",
    ({ failure, hasRun }) => {
      const t = setupRunningAudit(false, [], {});
      const { projectId, threadId, turnId, planId } = t;
      const parent = must(
        t.state.executionPlanNodes[planId]?.find((n) => n.nodeId === "a"),
        "親",
      );
      const runId = must(parent.verifiedRunId, "検証");
      if (!hasRun) Object.assign(parent, { verifiedRunId: null });
      const result = t.step(
        failure === "turn_failed"
          ? {
              type: "FailTurn",
              projectId,
              threadId,
              turnId,
              errorKind: "UnknownEngineError",
              errorDetail: "監査失敗",
            }
          : { type: "InterruptTurn", projectId, threadId, turnId, reason: "daemon_restarted" },
      );
      expect(result.outboxEffects).toHaveLength(0);
      expect(result.events.filter((e) => e.eventType === "InboxItemEnqueued")).toHaveLength(1);
      expect(result.events.filter((e) => e.eventType === "DecisionUpserted")).toHaveLength(1);
      const failed = result.events.find((e) => e.eventType === "TurnFailed");
      if (failed) expect(isSupersededNotification(failed, result.events, t.state)).toBe(true);
      t.reload();
      const decision = halt(t, failure);
      expect(decision.threadId).toBe(t.targetThreadId);
      expect(decision.sourceRefId).toBe(`${planId}:a__audit`);
      expect(decision.evidence?.verificationRunId).toBe(hasRun ? runId : undefined);
      expect(t.state.executionPlanNodes[planId]?.every((n) => n.status === "blocked")).toBe(true);
      expect(
        onlyStart(
          t.step({
            type: "ResolveDecision",
            projectId,
            decisionId: decision.id,
            optionId: "steer",
            responseNote: "再開",
          }),
        ).threadId,
      ).toBe(t.targetThreadId);
      expect(t.state.executionPlans[planId]?.status).toBe("running");
      expect(t.audit()?.status).toBe("pending");
    },
  );

  it("合成監査の判定提出後に遅れて届く中断で承認を取り消さない", () => {
    const t = setupRunningAudit(false, [], {});
    const { projectId, threadId, turnId } = t;
    t.review(threadId, "old", "approve");
    const decision = t.pendingAdopt();
    const result = t.step({
      type: "InterruptTurn",
      projectId,
      threadId,
      turnId,
      reason: "daemon_restarted",
    });
    expect(
      result.events.some(
        (e) => e.eventType === "InboxItemEnqueued" || e.eventType === "DecisionUpserted",
      ),
    ).toBe(false);
    expect(t.audit()?.status).toBe("verified");
    expect(t.pendingAdopt().id).toBe(decision.id);
  });

  it("finish_nudge のターンまで判定なしで終わった場合も needs_input で停止通知が届く", () => {
    const t = setupRunningAudit(false, [], {});
    const { projectId, threadId, turnId } = t;
    t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    const nudge = onlyStart(
      t.step({
        type: "SendPrompt",
        projectId,
        threadId,
        turnId: "nudge",
        triggerKind: "finish_nudge",
        userMessageId: "nudge-msg",
        text: "finish",
      }),
    );
    t.complete(nudge, "cp-nudge");
    t.step({
      type: "RecordWorkerFinished",
      projectId,
      workerThreadId: threadId,
      turnId: nudge.turnId,
      status: "needs_input",
      summary: "再通知後も完了報告なし",
    });
    t.reload();
    halt(t, "review_missing_verdict");
  });

  it("手動監査の上流は検証合格時の完了通知を維持する", () => {
    const t = setupRunningAudit(false);
    expect(Object.values(t.state.inboxItems)).toEqual([
      expect.objectContaining({ kind: "worker_finished", refId: t.targetThreadId, wakes: true }),
    ]);
    const event = must(
      t.first.events.find((e) => e.eventType === "VerificationRecorded"),
      "合格",
    );
    expect(isSupersededNotification(event, t.first.events, t.state)).toBe(false);
  });

  it("Plan 外の reviewOf は記録し、合成監査の代わりに差し戻しや採用判断を発行しない", () => {
    const t = setupRunningAudit(false, [], {});
    const routing = must(t.state.threads[t.threadId]?.routing, "監査の経路");
    t.step({
      type: "SpawnWorkerFromMcp",
      projectId: t.projectId,
      repoId: "repo-1",
      coordinatorThreadId: "coord-1",
      coordinatorTurnId: "coord-turn",
      callerRole: "coordinator",
      trustLevel: "trusted",
      workerThreadId: "external",
      taskId: "task-external",
      initialTurnId: "turn-external",
      initialUserMessageId: "msg-external",
      taskTitle: "単発監査",
      prompt: "確認",
      promptHash: "hash-external",
      readOnly: true,
      routing: { ...routing, reviewOfThreadId: t.targetThreadId },
    });
    for (const verdict of ["approve", "request_changes", "comment"] as const) {
      const result = t.review("external", "old", verdict);
      expect(result.events.some((e) => e.eventType === "ReviewVerdictRecorded")).toBe(true);
      expect(result.outboxEffects).toHaveLength(0);
    }
    t.reload();
    expect(Object.values(t.state.reviewVerdicts)).toHaveLength(3);
    expect(t.audit()).toMatchObject({
      status: "running",
      assignedThreadId: t.threadId,
      reviewRepairRemaining: 2,
    });
    expect(Object.values(t.state.decisions).filter((d) => d.status === "pending")).toEqual([]);
    expect(Object.values(t.state.inboxItems)).toEqual([]);
    t.review(t.threadId, "old", "approve");
    const id = must(t.pendingAdopt().evidence?.reviewVerdictId, "判定");
    expect(t.state.reviewVerdicts[id]?.reviewerThreadId).toBe(t.threadId);
  });

  it("検証仕様が変わった場合は同じ head でも承認を引き継がない", () => {
    const t = setupRunningAudit(false, [], {});
    t.review(t.threadId, "old", "approve");
    t.step({
      type: "UpdateRepositoryVerificationSpec",
      projectId: t.projectId,
      repoId: "repo-1",
      commands: makeVerificationCommands(true),
    });
    const { payload } = must(t.advance("next")[0], "再検証");
    const next = t.step({
      type: "RecordVerificationResult",
      projectId: t.projectId,
      repoId: "repo-1",
      runId: payload.runId,
      threadId: t.targetThreadId,
      status: "passed",
      baseSha: "next",
      headTreeHash: "head-old",
      mergedTreeHash: "m-new",
      verifiedCommitSha: "sha-new",
      testDelta: EMPTY_TEST_DELTA_SUMMARY,
    });
    expect(onlyStart(next).threadId).not.toBe(t.threadId);
    expect(t.audit()?.status).toBe("running");
  });

  it("同じ head の Base 追従では独立承認を維持し、head 変更で新しい監査を開始する", () => {
    const t = setupRunningAudit(false, [], {});
    t.review(t.threadId, "old", "approve");
    const id = t.pendingAdopt().evidence?.reviewVerdictId;
    for (const baseSha of ["base-2", "base-3", "base-4"]) {
      const { payload } = must(t.advance(baseSha)[0], "Base 再検証");
      const changed = baseSha === "base-4";
      const result = t.step({
        type: "RecordVerificationResult",
        projectId: t.projectId,
        repoId: "repo-1",
        runId: payload.runId,
        threadId: t.targetThreadId,
        status: "passed",
        baseSha,
        sandboxMode: "os_sandbox",
        headTreeHash: changed ? "head-new" : "head-old",
        mergedTreeHash: `m-${baseSha}`,
        verifiedCommitSha: `sha-${baseSha}`,
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      });
      t.reload();
      if (changed) {
        expect(onlyStart(result).threadId).not.toBe(t.threadId);
        expect(t.audit()?.status).toBe("running");
      } else {
        expect(result.outboxEffects).toHaveLength(0);
        expect(t.audit()?.status).toBe("verified");
        expect(t.pendingAdopt().evidence).toMatchObject({
          verificationRunId: payload.runId,
          reviewVerdictId: id,
          mergedTreeHash: `m-${baseSha}`,
        });
      }
    }
  });

  it.each([false, true])(
    "差し戻し待ちでは Base の追従だけで再監査せず、上流の修正を待つ (fanIn=%s)",
    (fanIn) => {
      const t = setupRunningAudit(fanIn);
      const { projectId, threadId, turnId, targetThreadId, planId } = t;
      t.review(threadId, "old", "request_changes");
      t.step({ type: "CompleteTurn", projectId, threadId, turnId });
      for (const baseSha of ["base-2", "base-3"]) {
        const runs = t.advance(baseSha);
        expect(runs).toHaveLength(fanIn ? 2 : 1);
        for (const { payload } of runs) {
          const result = t.step({
            type: "RecordVerificationResult",
            projectId,
            repoId: "repo-1",
            runId: payload.runId,
            threadId: payload.threadId,
            status: "passed",
            baseSha,
            sandboxMode: "os_sandbox",
            headTreeHash: payload.threadId === targetThreadId ? "head-old" : "head-b",
            mergedTreeHash: `merged-${baseSha}-${payload.threadId}`,
            verifiedCommitSha: `sha-${baseSha}-${payload.threadId}`,
            testDelta: EMPTY_TEST_DELTA_SUMMARY,
          });
          expect(findOutboxEffects(result.outboxEffects, "START_TURN")).toHaveLength(0);
          expect(findOutboxEffects(result.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(0);
          t.reload();
          expect(t.audit()).toMatchObject({ status: "blocked", assignedThreadId: threadId });
          expect(t.state.executionPlans[planId]?.status).toBe("running");
          expect(t.pendingAdopt().options.map((o) => o.id)).toEqual(["steer"]);
          expect(t.pendingAdopt().recommendedOptionId).toBeNull();
        }
      }
      const steer = t.step({
        type: "ResolveDecision",
        projectId,
        decisionId: t.pendingAdopt().id,
        optionId: "steer",
        responseNote: "修正",
      });
      const fix = must(findOutboxEffects(steer.outboxEffects, "START_TURN")[0], "修正").payload;
      expect(fix.threadId).toBe(targetThreadId);
      const retry = t.integrate(t.pass(t.complete(fix, "cp-new"), "new", "base-3"), "new");
      const reviewer = must(findOutboxEffects(retry.outboxEffects, "START_TURN")[0], "再監査")
        .payload.threadId;
      t.review(reviewer, "new", "approve");
      expect(t.state.executionPlans[planId]?.status).toBe("completed");
    },
  );

  it("手動 fan-in の保留解除で統合し、実行中に再保留すると合格済みの統合結果から監査を再開する", () => {
    const t = setupRunningAudit(true);
    const { projectId, threadId, turnId } = t;
    t.review(threadId, "old", "request_changes");
    t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    const fix = onlyStart(t.send(t.targetThreadId));
    const run = t.complete(fix, "cp-new");
    holdPlan(t, true);
    expect(t.pass(run, "new").outboxEffects).toHaveLength(0);
    expect(t.audit()?.status).toBe("pending");
    const train = holdPlan(t, false);
    expect(t.audit()?.status).toBe("verifying");
    holdPlan(t, true);
    expect(t.integrate(train, "new").outboxEffects).toHaveLength(0);
    expect(t.audit()?.status).toBe("ready");
    t.reload();
    const resumed = holdPlan(t, false);
    expect(findOutboxEffects(resumed.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(0);
    expect(onlyStart(resumed).threadId).toBe(t.audit()?.assignedThreadId);
  });

  it("fan-in は最後に検証した親が未修正でも、別の親の修正を含めて一度だけ再統合する", () => {
    const t = setupRunningAudit(true);
    const { projectId, threadId, turnId } = t;
    t.review(threadId, "old", "request_changes");
    t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    const fix = (id: string) =>
      must(findOutboxEffects(t.send(t.root(id).threadId).outboxEffects, "START_TURN")[0], "修正")
        .payload;
    const a = t.complete(fix("a"), "cp-same");
    const b = t.complete(fix("b"), "cp-new-b");
    const changed = t.pass(b, "new-b");
    expect(findOutboxEffects(changed.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(0);
    expect(t.audit()?.status).toBe("blocked");
    const finished = t.pass(a, "old");
    const trains = findOutboxEffects(finished.outboxEffects, "RUN_INTEGRATION_TRAIN");
    expect(trains).toHaveLength(1);
    const trainId = must(trains[0], "統合検証").payload.trainId;
    expect(t.state.integrationTrains[trainId]?.members.map((m) => m.headTreeHash)).toEqual([
      "head-old",
      "head-new-b",
    ]);
    expect(t.audit()?.status).toBe("verifying");
  });

  it("差し戻し後の修正が中断されても復帰でき、未修正の合格では監査を再開しない", () => {
    const t = setupRunningAudit(false);
    const { projectId, threadId, turnId, targetThreadId, planId } = t;
    t.review(threadId, "old", "request_changes");
    t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    const startFix = () =>
      must(findOutboxEffects(t.send(targetThreadId).outboxEffects, "START_TURN")[0], "修正")
        .payload;
    const fix = startFix();
    t.step({
      type: "DispatchTurn",
      projectId,
      threadId: targetThreadId,
      turnId: fix.turnId,
      engineSessionId: null,
    });
    t.step({
      type: "InterruptTurn",
      projectId,
      threadId: targetThreadId,
      turnId: fix.turnId,
      reason: "user_cancelled",
    });
    expect(t.state.executionPlans[planId]?.status).toBe("blocked");
    const retry = startFix();
    expect(t.state.executionPlans[planId]?.status).toBe("running");
    const unchanged = t.pass(t.complete(retry, "cp-same"), "old");
    expect(findOutboxEffects(unchanged.outboxEffects, "START_TURN")).toHaveLength(0);
    expect(t.audit()?.status).toBe("blocked");
    expect(t.pendingAdopt().options.map((o) => o.id)).toEqual(["steer"]);
  });

  it("修正の検証中に Base が進んでも、差し戻し時のツリーと比較して再監査する", () => {
    const t = setupRunningAudit(false);
    t.review(t.threadId, "old", "request_changes");
    t.step({
      type: "CompleteTurn",
      projectId: t.projectId,
      threadId: t.threadId,
      turnId: t.turnId,
    });
    const fix = must(
      findOutboxEffects(t.send(t.targetThreadId).outboxEffects, "START_TURN")[0],
      "修正",
    ).payload;
    const advanced = t.pass(t.complete(fix, "cp-new"), "new", "base", "base-2");
    expect(t.audit()?.status).toBe("blocked");
    t.reload();
    const retry = t.pass(advanced, "new", "base-2");
    expect(findOutboxEffects(retry.outboxEffects, "START_TURN")).toHaveLength(1);
    expect(t.audit()?.status).toBe("running");
  });

  it.each([false, true])(
    "採用判断の解決後は遅延した差し戻しで完了済みの Plan を開き直さない (fanIn=%s)",
    (fanIn) => {
      const t = setupRunningAudit(fanIn);
      t.review(t.threadId, "old", "approve");
      t.step({
        type: "ResolveDecision",
        projectId: t.projectId,
        decisionId: t.pendingAdopt().id,
        optionId: "discard",
      });
      expect(() => t.review(t.threadId, "old", "request_changes")).toThrow(/pending adoption/);
      expect(t.audit()?.status).toBe("verified");
      expect(t.state.executionPlans[t.planId]?.status).toBe("completed");
    },
  );

  it.each(["SendPrompt", "ResolveDecision"])(
    "障害で停止した監査を %s で再開し、同じ監査 Worker の承認を受理する",
    (via) => {
      const t = setupRunningAudit(false);
      const { projectId, threadId, turnId, planId } = t;
      if (via === "SendPrompt")
        t.step({ type: "InterruptTurn", projectId, threadId, turnId, reason: "user_cancelled" });
      else
        t.step({
          type: "FailTurn",
          projectId,
          threadId,
          turnId,
          errorKind: "error",
          errorDetail: "監査中断",
        });
      expect(t.audit()?.status).toBe("blocked");
      expect(t.state.executionPlans[planId]?.status).toBe("blocked");
      expect(() => t.review(threadId, "old", "approve")).toThrow(/blocked/);
      const halted = must(
        Object.values(t.state.decisions).find(
          (d) => d.kind === "repair_exhausted" && d.threadId === threadId,
        ),
        "停止",
      );
      if (via === "SendPrompt") t.send(threadId);
      else
        t.step({
          type: "ResolveDecision",
          projectId,
          decisionId: halted.id,
          optionId: "steer",
          responseNote: "監査再開",
        });
      expect(t.audit()?.status).toBe("running");
      expect(t.state.executionPlans[planId]?.status).toBe("running");
      t.review(threadId, "old", "approve");
      expect(t.state.executionPlans[planId]?.status).toBe("completed");
    },
  );

  it("差し戻し待ちの監査を残し、障害で停止した他のシャードをすべて復帰させた時点で Plan を再開する", () => {
    const t = setupRunningAudit(false, ["s1", "s2"]);
    const { projectId, threadId, turnId, planId } = t;
    t.review(threadId, "old", "request_changes");
    t.step({ type: "CompleteTurn", projectId, threadId, turnId });
    for (const id of ["s1", "s2"]) {
      const { threadId, turnId } = t.root(id);
      t.step({ type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: null });
      t.step({
        type: "FailTurn",
        projectId,
        threadId,
        turnId,
        errorKind: "error",
        errorDetail: "実装中断",
      });
    }
    const halted = must(
      Object.values(t.state.decisions).find(
        (d) => d.kind === "repair_exhausted" && d.threadId === t.root("s1").threadId,
      ),
      "停止",
    );
    t.step({
      type: "ResolveDecision",
      projectId,
      decisionId: halted.id,
      optionId: "steer",
      responseNote: "再開",
    });
    expect(t.state.executionPlans[planId]?.status).toBe("blocked");
    t.send(t.root("s2").threadId);
    expect(t.state.executionPlans[planId]?.status).toBe("running");
    expect(t.audit()?.status).toBe("blocked");
    t.send(threadId);
    expect(t.audit()?.status).toBe("blocked");
    expect(() => t.review(threadId, "old", "approve")).toThrow(/blocked/);
  });

  it.each([
    { fanIn: false, capped: false },
    { fanIn: false, capped: true },
    { fanIn: true, capped: false },
    { fanIn: true, capped: true },
  ])(
    "監査の差し戻し後に上流を修正し、新しいツリーの再監査で完了する (fanIn=$fanIn, 枠待ち=$capped)",
    ({ fanIn, capped }) => {
      const t = setupRunningAudit(fanIn, capped ? ["sibling"] : []);
      const {
        audit,
        step,
        review,
        complete,
        root,
        pass,
        integrate,
        threadId,
        turnId,
        targetThreadId,
        projectId,
        planId,
      } = t;
      review(threadId, "old", "request_changes");
      expect(audit()?.status).toBe("blocked");
      expect(() => review(threadId, "old", "approve")).toThrow(/blocked/);
      expect(() => review(threadId, "old", "request_changes")).toThrow(/blocked/);
      step({
        type: "RecordWorkerFinished",
        projectId,
        workerThreadId: threadId,
        turnId,
        status: "done",
        summary: "差し戻し",
      });
      step({ type: "CompleteTurn", projectId, threadId, turnId });
      expect(t.state.threads[threadId]?.status).toBe("completed");
      expect(audit()?.status).toBe("blocked");
      expect(t.state.executionPlans[planId]?.status).toBe("running");
      const decision = t.pendingAdopt();
      expect(decision.recommendedOptionId).toBeNull();
      const steer = fanIn
        ? step({
            type: "ResolveDecision",
            projectId,
            decisionId: decision.id,
            optionId: "steer",
            responseNote: "修正",
          })
        : t.send(targetThreadId);
      const fix = must(findOutboxEffects(steer.outboxEffects, "START_TURN")[0], "修正").payload;
      expect(fix.threadId).toBe(targetThreadId);
      expect(
        t.state.executionPlanNodes[planId]?.find((n) => n.assignedThreadId === targetThreadId)
          ?.status,
      ).toBe("running");
      const fixed = complete(fix, "cp-new");
      expect(audit()?.status).toBe("blocked");
      if (capped) step({ type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 1 });
      let restart = integrate(pass(fixed, "new"), "new");
      expect(t.state.decisions[decision.id]?.status).toBe(fanIn ? "resolved" : "superseded");
      if (capped) {
        expect(findOutboxEffects(restart.outboxEffects, "START_TURN")).toHaveLength(0);
        expect(audit()?.status).toBe("ready");
        expect(() => review(threadId, "old", "approve")).toThrow(/assigned thread/);
        restart = complete(root("sibling"), "cp-sibling");
        pass(restart, "sibling");
      }
      expect(audit()?.status).toBe("running");
      expect(
        findOutboxEffects(restart.outboxEffects, "CREATE_WORKTREE")[0]?.payload.fromCommit,
      ).toBe(fanIn ? "combined-sha-new" : "sha-new");
      const reviewer = must(audit()?.assignedThreadId, "再監査");
      expect(reviewer).not.toBe(threadId);
      expect(() => review(reviewer, "old", "approve")).toThrow(/targetTreeHash/);
      review(reviewer, "new", "approve");
      expect(audit()?.status).toBe("verified");
      expect(t.state.executionPlans[planId]?.status).toBe("completed");
      review(reviewer, "new", "request_changes");
      expect(audit()?.status).toBe("blocked");
      expect(t.state.executionPlans[planId]?.status).toBe("running");
    },
  );

  it("emits non-recommended adopt+steer Decisions on audit request_changes, interrupts queued train run on early failure, and refreshes train specHash across rerun + approval", () => {
    const nextId = makeSeqIds("r3fix");
    const { sink, state, now } = seedProject(nextId);

    // 1. Fan-in plan: impl-a + impl-b -> audit
    const sub = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-r3-audit",
        template: "custom",
        planVersion: 2,
        title: "Round 3 Audit & Train SpecHash",
        goal: "Verify request_changes, early train halt, and train specHash refresh",
        nodes: [
          { nodeId: "impl-a", stage: "implement", title: "Impl A", prompt: "A", repoId: "repo-1" },
          { nodeId: "impl-b", stage: "implement", title: "Impl B", prompt: "B", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit combined",
            repoId: "repo-1",
            dependsOn: ["impl-a", "impl-b"],
          },
        ],
        decisionId: "dec-r3-plan",
      },
      "cmd-r3-sub",
      now(),
      nextId,
    );
    const app = commitDecide(
      sink,
      sub.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r3-plan",
        optionId: "approve",
      },
      "cmd-r3-app",
      now(),
      nextId,
    );
    const [turnA, turnB] = findOutboxEffects(app.outboxEffects, "START_TURN");
    const pA = must(turnA, "turnA").payload;
    const pB = must(turnB, "turnB").payload;

    const cmpA = completeDecidedTurn(
      sink,
      app.nextState,
      pA.threadId,
      pA.turnId,
      now,
      nextId,
      "cp-a",
    );
    const cmpB = completeDecidedTurn(
      sink,
      cmpA.nextState,
      pB.threadId,
      pB.turnId,
      now,
      nextId,
      "cp-b",
    );
    const vRunA = must(findOutboxEffects(cmpA.outboxEffects, "RUN_VERIFICATION")[0], "vRunA");
    const vRunB = must(findOutboxEffects(cmpB.outboxEffects, "RUN_VERIFICATION")[0], "vRunB");

    const passA = commitDecide(
      sink,
      cmpB.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: vRunA.payload.runId,
        threadId: pA.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-a",
        mergedTreeHash: "merged-a",
        verifiedCommitSha: "sha-a",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r3-pa",
      now(),
      nextId,
    );
    const passB = commitDecide(
      sink,
      passA.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: vRunB.payload.runId,
        threadId: pB.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "tree-b",
        mergedTreeHash: "merged-b",
        verifiedCommitSha: "sha-b",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r3-pb",
      now(),
      nextId,
    );
    const trainEff1 = must(
      findOutboxEffects(passB.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "train1",
    );
    const train1Obj = must(
      passB.nextState.integrationTrains[trainEff1.payload.trainId],
      "train1Obj",
    );

    const train1Pass = commitDecide(
      sink,
      passB.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...train1Obj,
          status: "passed",
          adoptable: true,
          combinedTreeHash: "comb-r3-1",
          verifiedCommitSha: "sha-comb-r3-1",
          baseSha: "base-0",
          updatedAt: now(),
        },
      },
      "cmd-r3-t1-pass",
      now(),
      nextId,
    );
    const auditStart = must(
      findOutboxEffects(train1Pass.outboxEffects, "START_TURN")[0],
      "auditStart",
    );

    const auditThread1 = must(
      train1Pass.nextState.threads[auditStart.payload.threadId],
      "auditThread1",
    );

    // 2. Audit records request_changes -> emits non-recommended adopt Decision with "steer" option & keeps plan running
    const reqChanges = commitDecide(
      sink,
      train1Pass.nextState,
      {
        type: "RecordReviewVerdict",
        projectId: "proj-1",
        verdictId: "ver-req-changes",
        reviewerThreadId: auditThread1.id,
        targetThreadId: pA.threadId,
        targetTreeHash: "comb-r3-1",
        verdict: "request_changes",
        independence: "independent",
        reviewerFamily: auditThread1.routing?.family ?? "google",
        findings: [],
        summary: "Edge case missing in combined patch",
      },
      "cmd-r3-req-changes",
      now(),
      nextId,
    );
    expect(reqChanges.nextState.executionPlans["plan-r3-audit"]?.status).toBe("running");
    expect(
      reqChanges.nextState.executionPlanNodes["plan-r3-audit"]?.find((n) => n.nodeId === "audit")
        ?.status,
    ).toBe("blocked");
    const adoptAfterReqChanges = Object.values(reqChanges.nextState.decisions).find(
      (d) => d.kind === "adopt" && d.status === "pending" && d.sourceRefId === train1Obj.id,
    );
    expect(adoptAfterReqChanges).toBeDefined();
    expect(adoptAfterReqChanges?.recommendedOptionId).toBeNull();
    expect(adoptAfterReqChanges?.options.some((o) => o.id === "steer")).toBe(true);

    // Steering via the adopt Decision starts a turn on targetThread and keeps plan running
    const steered = commitDecide(
      sink,
      reqChanges.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: must(adoptAfterReqChanges, "adoptAfterReqChanges").id,
        optionId: "steer",
        responseNote: "Fix the missing edge case reported by audit",
      },
      "cmd-r3-steer",
      now(),
      nextId,
    );
    expect(steered.nextState.executionPlans["plan-r3-audit"]?.status).toBe("running");
    expect(
      findOutboxEffects(steered.outboxEffects, "START_TURN").some(
        (e) => e.payload.threadId === pA.threadId,
      ),
    ).toBe(true);

    // 3. Test queued verificationRun interruption when train halts early before verification starts,
    //    and train specHash refresh across RequestIntegrationTrainApproval and repair_exhausted rerun.
    const specV2 = commitDecide(
      sink,
      steered.nextState,
      {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-1",
        repoId: "repo-1",
        commands: [
          {
            id: "test-v2",
            label: "test v2",
            executable: "pnpm",
            args: ["test"],
            stages: ["contract", "implement"],
            networkMode: "none",
          },
        ],
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      },
      "cmd-r3-spec-v2",
      now(),
      nextId,
    );
    const specHashV2 = must(specV2.nextState.verificationSpecs["repo-1"]?.specHash, "specHashV2");
    expect(specHashV2).not.toBe(train1Obj.specHash);

    const nextTrainApproval = commitDecide(
      sink,
      specV2.nextState,
      {
        type: "RequestIntegrationTrainApproval",
        projectId: "proj-1",
        trainId: train1Obj.id,
        repoId: "repo-1",
        threadId: pA.threadId,
        runId: "run-train-appr-1",
        baseRef: "refs/heads/main",
        baseSha: "base-0",
        combinedTreeHash: "comb-r3-1",
        verifiedCommitSha: "sha-comb-r3-1",
        sandboxMode: "human_approved_unsandboxed",
        reason: "os_sandbox_unavailable",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
        specHash: specHashV2,
      },
      "cmd-r3-train-appr",
      now(),
      nextId,
    );
    const updatedTrainAppr = nextTrainApproval.nextState.integrationTrains[train1Obj.id];
    expect(updatedTrainAppr?.specHash).toBe(specHashV2);
    const apprRunId = must(updatedTrainAppr?.verificationRunId, "apprRunId");
    expect(nextTrainApproval.nextState.verificationRuns[apprRunId]?.specHash).toBe(specHashV2);
    expect(nextTrainApproval.nextState.verificationRuns[apprRunId]?.status).toBe(
      "awaiting_approval",
    );

    const trainPermDec = Object.values(nextTrainApproval.nextState.decisions).find(
      (d) => d.kind === "permission" && d.status === "pending" && d.sourceRefId === train1Obj.id,
    );
    const trainPermApproved = commitDecide(
      sink,
      nextTrainApproval.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: must(trainPermDec, "trainPermDec").id,
        optionId: "approve",
      },
      "cmd-r3-train-perm-app",
      now(),
      nextId,
    );
    expect(trainPermApproved.nextState.verificationRuns[apprRunId]?.status).toBe("queued");

    // Train fails early without verificationRun (e.g. git replay error before verification) -> interrupts queued run
    const trainEarlyFail = commitDecide(
      sink,
      trainPermApproved.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...must(trainPermApproved.nextState.integrationTrains[train1Obj.id], "updatedTrainAppr"),
          status: "failed",
          adoptable: false,
          updatedAt: now(),
        },
      },
      "cmd-r3-train-early-fail",
      now(),
      nextId,
    );
    expect(trainEarlyFail.nextState.verificationRuns[apprRunId]?.status).toBe("interrupted");
    expect(trainEarlyFail.nextState.executionPlans["plan-r3-audit"]?.status).toBe("running");
    expect(trainEarlyFail.nextState.verificationRuns[apprRunId]?.errorKind).toBe(
      "integration_train_halted",
    );

    // Update repo verification spec again, then check repair_exhausted rerun picks up the NEW specHash
    const specUpdated = commitDecide(
      sink,
      trainEarlyFail.nextState,
      {
        type: "UpdateRepositoryVerificationSpec",
        projectId: "proj-1",
        repoId: "repo-1",
        commands: [
          {
            id: "test-v3",
            label: "test v3",
            executable: "pnpm",
            args: ["test"],
            stages: ["contract", "implement"],
            networkMode: "none",
          },
        ],
        testGlobs: DEFAULT_TEST_FILE_GLOBS,
        surfaceGlobs: DEFAULT_VERIFICATION_SURFACE_GLOBS,
      },
      "cmd-r3-spec-v3",
      now(),
      nextId,
    );
    const newRepoSpecHash = must(
      specUpdated.nextState.verificationSpecs["repo-1"]?.specHash,
      "newRepoSpecHash",
    );
    expect(newRepoSpecHash).not.toBe(specHashV2);

    // Simulate a second train failing unmergeable -> repair_exhausted Decision -> rerun
    const failTrainSeed = commitDecide(
      sink,
      specUpdated.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...must(updatedTrainAppr, "updatedTrainAppr2"),
          id: "train-r3-repair",
          status: "unmergeable",
          adoptable: false,
          updatedAt: now(),
        },
      },
      "cmd-r3-train-repair-ex",
      now(),
      nextId,
    );
    const repairDec = Object.values(failTrainSeed.nextState.decisions).find(
      (d) =>
        d.kind === "repair_exhausted" &&
        d.status === "pending" &&
        d.sourceRefId === "train-r3-repair",
    );
    const rerunTrainRes = commitDecide(
      sink,
      failTrainSeed.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: must(repairDec, "repairDec").id,
        optionId: "rerun",
      },
      "cmd-r3-train-rerun",
      now(),
      nextId,
    );
    const rerunTrainEff = must(
      findOutboxEffects(rerunTrainRes.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "rerunTrainEff",
    );
    expect(
      rerunTrainRes.nextState.executionPlanNodes["plan-r3-audit"]?.find((n) => n.nodeId === "audit")
        ?.status,
    ).toBe("blocked");
    expect(rerunTrainRes.nextState.integrationTrains[rerunTrainEff.payload.trainId]?.specHash).toBe(
      newRepoSpecHash,
    );
  });

  it("validates single-parent audit verdicts, completes plans and emits adopt Decisions when patch cancels audit/last nodes, and rejects rerun on cancelled train nodes", () => {
    const nextId = makeSeqIds("r4pat");
    const { sink, state, now } = seedProject(nextId);

    // Part A: Single-parent audit validation (reviewer identity, parent targetThreadId, exact parent mergedTreeHash)
    const subSingle = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-r4-single",
        template: "custom",
        planVersion: 2,
        title: "Single-parent Audit",
        goal: "Enforce exact single-parent review target & hash",
        nodes: [
          { nodeId: "impl", stage: "implement", title: "Impl", prompt: "Impl", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit",
            repoId: "repo-1",
            dependsOn: ["impl"],
          },
        ],
        decisionId: "dec-r4-single",
      },
      "cmd-r4-sub-s",
      now(),
      nextId,
    );
    const appSingle = commitDecide(
      sink,
      subSingle.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r4-single",
        optionId: "approve",
      },
      "cmd-r4-app-s",
      now(),
      nextId,
    );
    const implTurn = must(findOutboxEffects(appSingle.outboxEffects, "START_TURN")[0], "implTurn");
    const implDone = completeDecidedTurn(
      sink,
      appSingle.nextState,
      implTurn.payload.threadId,
      implTurn.payload.turnId,
      now,
      nextId,
      "cp-r4-s",
    );
    const implRun = must(
      findOutboxEffects(implDone.outboxEffects, "RUN_VERIFICATION")[0],
      "implRun",
    );
    const implPass = commitDecide(
      sink,
      implDone.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: implRun.payload.runId,
        threadId: implTurn.payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "head-r4-s",
        mergedTreeHash: "merged-r4-s",
        verifiedCommitSha: "sha-r4-s",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r4-pass-s",
      now(),
      nextId,
    );
    // Downstream audit is pending/running, so no adopt Decision yet
    expect(
      Object.values(implPass.nextState.decisions).filter(
        (d) =>
          d.kind === "adopt" && d.status === "pending" && d.threadId === implTurn.payload.threadId,
      ),
    ).toHaveLength(0);
    const auditTurn = must(findOutboxEffects(implPass.outboxEffects, "START_TURN")[0], "auditTurn");

    // Wrong targetThreadId -> INVALID_STATE
    expect(() =>
      decide(
        implPass.nextState,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "ver-wrong-target",
          reviewerThreadId: auditTurn.payload.threadId,
          targetThreadId: auditTurn.payload.threadId,
          targetTreeHash: "merged-r4-s",
          verdict: "approve",
          independence: "independent",
          reviewerFamily: "google",
          findings: [],
          summary: "bad target",
        },
        { now: now(), commandId: "cmd-bad-target", nextId },
      ),
    ).toThrow(/targetThreadId/);

    // Wrong targetTreeHash -> INVALID_STATE
    expect(() =>
      decide(
        implPass.nextState,
        {
          type: "RecordReviewVerdict",
          projectId: "proj-1",
          verdictId: "ver-wrong-hash",
          reviewerThreadId: auditTurn.payload.threadId,
          targetThreadId: implTurn.payload.threadId,
          targetTreeHash: "head-r4-s",
          verdict: "approve",
          independence: "independent",
          reviewerFamily: "google",
          findings: [],
          summary: "wrong hash",
        },
        { now: now(), commandId: "cmd-bad-hash", nextId },
      ),
    ).toThrow(/mergedTreeHash/);

    // Part B: Patch cancels blocked audit node -> emits single-repo adopt, supersedes train repair_exhausted, & completes plan
    const subCancelAudit = commitDecide(
      sink,
      implPass.nextState,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-r4-cancel-audit",
        template: "custom",
        planVersion: 2,
        title: "Cancel Audit Patch",
        goal: "Verify patch cancelling audit unblocks adopt & completes plan",
        nodes: [
          { nodeId: "impl-1", stage: "implement", title: "Impl 1", prompt: "1", repoId: "repo-1" },
          { nodeId: "impl-2", stage: "implement", title: "Impl 2", prompt: "2", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit",
            repoId: "repo-1",
            dependsOn: ["impl-1", "impl-2"],
          },
        ],
        decisionId: "dec-r4-ca",
      },
      "cmd-r4-sub-ca",
      now(),
      nextId,
    );
    const appCa = commitDecide(
      sink,
      subCancelAudit.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r4-ca",
        optionId: "approve",
      },
      "cmd-r4-app-ca",
      now(),
      nextId,
    );
    const [caT1, caT2] = findOutboxEffects(appCa.outboxEffects, "START_TURN");
    const c1 = completeDecidedTurn(
      sink,
      appCa.nextState,
      must(caT1, "caT1").payload.threadId,
      must(caT1, "caT1").payload.turnId,
      now,
      nextId,
      "cp-ca-1",
    );
    const c2 = completeDecidedTurn(
      sink,
      c1.nextState,
      must(caT2, "caT2").payload.threadId,
      must(caT2, "caT2").payload.turnId,
      now,
      nextId,
      "cp-ca-2",
    );
    const r1 = must(findOutboxEffects(c1.outboxEffects, "RUN_VERIFICATION")[0], "r1");
    const r2 = must(findOutboxEffects(c2.outboxEffects, "RUN_VERIFICATION")[0], "r2");
    const p1 = commitDecide(
      sink,
      c2.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: r1.payload.runId,
        threadId: must(caT1, "caT1").payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "h-ca-1",
        mergedTreeHash: "m-ca-1",
        verifiedCommitSha: "s-ca-1",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r4-p1",
      now(),
      nextId,
    );
    const p2 = commitDecide(
      sink,
      p1.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: r2.payload.runId,
        threadId: must(caT2, "caT2").payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "h-ca-2",
        mergedTreeHash: "m-ca-2",
        verifiedCommitSha: "s-ca-2",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r4-p2",
      now(),
      nextId,
    );
    const caTrainEff = must(
      findOutboxEffects(p2.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "caTrain",
    );
    const caTrainObj = must(
      p2.nextState.integrationTrains[caTrainEff.payload.trainId],
      "caTrainObj",
    );
    // Fail the train with unmergeable -> blocks "audit" and emits pending repair_exhausted Decision
    const caTrainFail = commitDecide(
      sink,
      p2.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...caTrainObj,
          status: "unmergeable",
          adoptable: false,
          updatedAt: now(),
        },
      },
      "cmd-r4-train-fail",
      now(),
      nextId,
    );
    const staleRepairDec = must(
      Object.values(caTrainFail.nextState.decisions).find(
        (d) =>
          d.kind === "repair_exhausted" &&
          d.status === "pending" &&
          d.sourceRefId === caTrainObj.id,
      ),
      "staleRepairDec",
    );

    // Propose and approve a patch cancelling the blocked "audit" node
    const revCa = must(
      caTrainFail.nextState.executionPlans["plan-r4-cancel-audit"]?.revision,
      "revCa",
    );
    const patchCancelAudit = commitDecide(
      sink,
      caTrainFail.nextState,
      {
        type: "ProposePlanPatch",
        projectId: "proj-1",
        planId: "plan-r4-cancel-audit",
        coordinatorThreadId: "coord-1",
        expectedRevision: revCa,
        reason: "Cancel blocked audit node",
        addNodes: [],
        cancelNodeIds: ["audit"],
        decisionId: "dec-r4-patch-ca",
      },
      "cmd-r4-patch-ca",
      now(),
      nextId,
    );
    const appPatchCancelAudit = commitDecide(
      sink,
      patchCancelAudit.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r4-patch-ca",
        optionId: "approve",
      },
      "cmd-r4-app-patch-ca",
      now(),
      nextId,
    );
    // 1. Plan completes because remaining active nodes (impl-1, impl-2) are all verified!
    expect(appPatchCancelAudit.nextState.executionPlans["plan-r4-cancel-audit"]?.status).toBe(
      "completed",
    );
    // 2. hasDownstreamAuditNode excludes cancelled audit, so verified implement nodes receive adopt Decisions!
    expect(
      Object.values(appPatchCancelAudit.nextState.decisions).filter(
        (d) =>
          d.kind === "adopt" &&
          d.status === "pending" &&
          d.threadId === must(caT1, "caT1").payload.threadId,
      ),
    ).toHaveLength(1);
    expect(
      Object.values(appPatchCancelAudit.nextState.decisions).filter(
        (d) =>
          d.kind === "adopt" &&
          d.status === "pending" &&
          d.threadId === must(caT2, "caT2").payload.threadId,
      ),
    ).toHaveLength(1);
    // 3. Stale train repair_exhausted Decision was superseded when audit was cancelled!
    expect(appPatchCancelAudit.nextState.decisions[staleRepairDec.id]?.status).toBe("superseded");
    // And even if someone tried to rerun directly via ResolveDecision on a cancelled node, it fails with INVALID_STATE
    expect(() =>
      decide(
        // Test pre-cancellation decision object or check directly on cancelled node:
        {
          ...appPatchCancelAudit.nextState,
          decisions: {
            ...appPatchCancelAudit.nextState.decisions,
            "forced-stale-repair": {
              ...staleRepairDec,
              id: "forced-stale-repair",
              status: "pending",
            },
          },
        },
        {
          type: "ResolveDecision",
          projectId: "proj-1",
          decisionId: "forced-stale-repair",
          optionId: "rerun",
        },
        { now: now(), commandId: "cmd-r4-stale-rerun", nextId },
      ),
    ).toThrow(/terminal or cancelled/);
  });

  it("recovers blocked fan-in train after member reverification, caps plan nodes at maxConcurrentWorkers, filters train runs per-thread, propagates baseTarget remote, and preserves untrusted question turns", () => {
    const nextId = makeSeqIds("r5");
    const { sink, state, now } = seedProject(nextId);

    // 1. F2: maxConcurrentWorkers=1 caps parallel root plan nodes and resumes ready nodes on CompleteTurn & UpdateProjectSettings
    const cap1State = commitDecide(
      sink,
      state,
      { type: "UpdateProjectSettings", projectId: "proj-1", maxConcurrentWorkers: 1 },
      "cmd-r5-cap1",
      now(),
      nextId,
    ).nextState;
    const subCapPlan = commitDecide(
      sink,
      cap1State,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-r5-cap",
        template: "custom",
        planVersion: 2,
        title: "Concurrency Cap",
        goal: "Enforce maxConcurrentWorkers",
        nodes: [
          { nodeId: "n1", stage: "implement", title: "N1", prompt: "N1", repoId: "repo-1" },
          { nodeId: "n2", stage: "implement", title: "N2", prompt: "N2", repoId: "repo-1" },
          { nodeId: "n3", stage: "implement", title: "N3", prompt: "N3", repoId: "repo-1" },
        ],
        decisionId: "dec-r5-cap",
      },
      "cmd-r5-sub-cap",
      now(),
      nextId,
    );
    const appCap = commitDecide(
      sink,
      subCapPlan.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r5-cap",
        optionId: "approve",
      },
      "cmd-r5-app-cap",
      now(),
      nextId,
    );
    const capStartTurns1 = findOutboxEffects(appCap.outboxEffects, "START_TURN");
    expect(capStartTurns1).toHaveLength(1);
    const capNodes1 = appCap.nextState.executionPlanNodes["plan-r5-cap"] ?? [];
    expect(capNodes1.find((n) => n.nodeId === "n1")?.status).toBe("running");
    expect(capNodes1.find((n) => n.nodeId === "n2")?.status).toBe("ready");
    expect(capNodes1.find((n) => n.nodeId === "n3")?.status).toBe("ready");

    // Completing N1's turn frees worker slot and immediately spawns N2 (keeping N3 ready)
    const n1Turn = must(capStartTurns1[0], "n1Turn").payload;
    const dspN1 = commitDecide(
      sink,
      appCap.nextState,
      {
        type: "DispatchTurn",
        projectId: "proj-1",
        threadId: n1Turn.threadId,
        turnId: n1Turn.turnId,
        engineSessionId: null,
      },
      "cmd-r5-dsp-n1",
      now(),
      nextId,
    );
    const cmpN1 = commitDecide(
      sink,
      dspN1.nextState,
      {
        type: "CompleteTurn",
        projectId: "proj-1",
        threadId: n1Turn.threadId,
        turnId: n1Turn.turnId,
        endCheckpointRef: "refs/anyprojects/cp/n1",
      },
      "cmd-r5-cmp-n1",
      now(),
      nextId,
    );
    expect(findOutboxEffects(cmpN1.outboxEffects, "START_TURN")).toHaveLength(1);
    expect(
      cmpN1.nextState.executionPlanNodes["plan-r5-cap"]?.find((n) => n.nodeId === "n2")?.status,
    ).toBe("running");
    expect(
      cmpN1.nextState.executionPlanNodes["plan-r5-cap"]?.find((n) => n.nodeId === "n3")?.status,
    ).toBe("ready");

    // Increasing maxConcurrentWorkers to 2 immediately spawns N3
    const raiseCap = commitDecide(
      sink,
      cmpN1.nextState,
      { type: "UpdateProjectSettings", projectId: "proj-1", maxConcurrentWorkers: 2 },
      "cmd-r5-cap2",
      now(),
      nextId,
    );
    expect(findOutboxEffects(raiseCap.outboxEffects, "START_TURN")).toHaveLength(1);
    expect(
      raiseCap.nextState.executionPlanNodes["plan-r5-cap"]?.find((n) => n.nodeId === "n3")?.status,
    ).toBe("running");

    // 2. F5: Resolving a question preserves "untrusted" on an untrusted thread (INV-EVD-004)
    const untrustedSeed = commitDecide(
      sink,
      state,
      {
        type: "CreateThread",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        role: "worker",
        origin: "spawned",
        title: "Untrusted Worker",
        repoId: "repo-1",
        preferredEngine: "codex",
      },
      "cmd-r5-ct-untrusted",
      now(),
      nextId,
    );
    const untrustedPrompt = commitDecide(
      sink,
      untrustedSeed.nextState,
      {
        type: "SendPrompt",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        turnId: "turn-unt-1",
        userMessageId: "msg-unt-1",
        text: "Untrusted prompt",
        trustLevel: "untrusted",
      },
      "cmd-r5-sp-unt1",
      now(),
      nextId,
    );
    const untDsp = commitDecide(
      sink,
      untrustedPrompt.nextState,
      {
        type: "DispatchTurn",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        turnId: "turn-unt-1",
        engineSessionId: null,
      },
      "cmd-r5-dsp-unt",
      now(),
      nextId,
    );
    const untCmp = commitDecide(
      sink,
      untDsp.nextState,
      {
        type: "CompleteTurn",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        turnId: "turn-unt-1",
      },
      "cmd-r5-cmp-unt",
      now(),
      nextId,
    );
    // Subsequent SendPrompt without trustLevel preserves untrusted
    const untPrompt2 = commitDecide(
      sink,
      untCmp.nextState,
      {
        type: "SendPrompt",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        turnId: "turn-unt-2",
        userMessageId: "msg-unt-2",
        text: "Follow up",
      },
      "cmd-r5-sp-unt2",
      now(),
      nextId,
    );
    expect(untPrompt2.nextState.turns["turn-unt-2"]?.trustLevel).toBe("untrusted");
    const untCmp2 = commitDecide(
      sink,
      commitDecide(
        sink,
        untPrompt2.nextState,
        {
          type: "DispatchTurn",
          projectId: "proj-1",
          threadId: "th-untrusted-q",
          turnId: "turn-unt-2",
          engineSessionId: null,
        },
        "cmd-r5-dsp-unt2",
        now(),
        nextId,
      ).nextState,
      {
        type: "CompleteTurn",
        projectId: "proj-1",
        threadId: "th-untrusted-q",
        turnId: "turn-unt-2",
      },
      "cmd-r5-cmp-unt2",
      now(),
      nextId,
    );
    const escUnt = commitDecide(
      sink,
      untCmp2.nextState,
      {
        type: "EscalateDecision",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        question: "Pick option",
        options: [
          { id: "a", label: "A", consequenceSummary: "A", riskLevel: "low", action: "answer" },
        ],
        recommendedOptionId: "a",
        blockedThreadIds: ["th-untrusted-q"],
        blockedNodeIds: [],
        decisionId: "dec-unt-q",
      },
      "cmd-r5-esc-unt",
      now(),
      nextId,
    );
    const resUntQ = commitDecide(
      sink,
      escUnt.nextState,
      { type: "ResolveDecision", projectId: "proj-1", decisionId: "dec-unt-q", optionId: "a" },
      "cmd-r5-res-unt",
      now(),
      nextId,
    );
    const resUntTurn = must(
      findOutboxEffects(resUntQ.outboxEffects, "START_TURN")[0],
      "resUntTurn",
    );
    expect(resUntQ.nextState.turns[resUntTurn.payload.turnId]?.trustLevel).toBe("untrusted");

    // 3. F1, F3, F4: fan-in train blocked -> member re-verifies -> recovers plan & re-queues train;
    //    train awaiting_approval run does not block ObserveRepositoryBase for members; baseTarget "remote" propagates.
    const subFan = commitDecide(
      sink,
      state,
      {
        type: "SubmitExecutionPlan",
        projectId: "proj-1",
        coordinatorThreadId: "coord-1",
        planId: "plan-r5-fan",
        template: "custom",
        planVersion: 2,
        title: "F1/F3/F4 Fan-in",
        goal: "Recover blocked train and propagate baseTarget remote",
        nodes: [
          { nodeId: "a", stage: "implement", title: "A", prompt: "A", repoId: "repo-1" },
          { nodeId: "b", stage: "implement", title: "B", prompt: "B", repoId: "repo-1" },
          {
            nodeId: "audit",
            stage: "audit",
            title: "Audit",
            prompt: "Audit",
            repoId: "repo-1",
            dependsOn: ["a", "b"],
          },
        ],
        decisionId: "dec-r5-fan",
      },
      "cmd-r5-sub-fan",
      now(),
      nextId,
    );
    const appFan = commitDecide(
      sink,
      subFan.nextState,
      {
        type: "ResolveDecision",
        projectId: "proj-1",
        decisionId: "dec-r5-fan",
        optionId: "approve",
      },
      "cmd-r5-app-fan",
      now(),
      nextId,
    );
    const [fTA, fTB] = findOutboxEffects(appFan.outboxEffects, "START_TURN");
    const cFA = completeDecidedTurn(
      sink,
      appFan.nextState,
      must(fTA, "fTA").payload.threadId,
      must(fTA, "fTA").payload.turnId,
      now,
      nextId,
      "cp-fa",
    );
    const cFB = completeDecidedTurn(
      sink,
      cFA.nextState,
      must(fTB, "fTB").payload.threadId,
      must(fTB, "fTB").payload.turnId,
      now,
      nextId,
      "cp-fb",
    );
    const rFA = must(findOutboxEffects(cFA.outboxEffects, "RUN_VERIFICATION")[0], "rFA");
    const rFB = must(findOutboxEffects(cFB.outboxEffects, "RUN_VERIFICATION")[0], "rFB");
    const pFA = commitDecide(
      sink,
      cFB.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: rFA.payload.runId,
        threadId: must(fTA, "fTA").payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "h-fa",
        mergedTreeHash: "m-fa",
        verifiedCommitSha: "s-fa",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r5-pfa",
      now(),
      nextId,
    );
    const pFB = commitDecide(
      sink,
      pFA.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: rFB.payload.runId,
        threadId: must(fTB, "fTB").payload.threadId,
        status: "passed",
        baseSha: "base-0",
        headTreeHash: "h-fb",
        mergedTreeHash: "m-fb",
        verifiedCommitSha: "s-fb",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r5-pfb",
      now(),
      nextId,
    );
    const tEff1 = must(findOutboxEffects(pFB.outboxEffects, "RUN_INTEGRATION_TRAIN")[0], "tEff1");
    const tObj1 = must(pFB.nextState.integrationTrains[tEff1.payload.trainId], "tObj1");

    // Put train into awaiting_approval (assigned to fTA threadId via refs/anyprojects/trains/...)
    const tAppr1 = commitDecide(
      sink,
      pFB.nextState,
      {
        type: "RequestIntegrationTrainApproval",
        projectId: "proj-1",
        trainId: tObj1.id,
        repoId: "repo-1",
        threadId: must(fTA, "fTA").payload.threadId,
        runId: "run-train-f4",
        baseTarget: "remote",
        baseRef: "refs/remotes/origin/main",
        baseSha: "base-0",
        combinedTreeHash: "comb-f4",
        verifiedCommitSha: "sha-comb-f4",
        sandboxMode: "human_approved_unsandboxed",
        reason: "os_sandbox_unavailable",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
        specHash: tObj1.specHash,
      },
      "cmd-r5-t-appr",
      now(),
      nextId,
    );
    expect(tAppr1.nextState.verificationRuns["run-train-f4"]?.baseTarget).toBe("remote");
    expect(tAppr1.nextState.integrationTrains[tObj1.id]?.baseTarget).toBe("remote");
    // F4: Train run awaiting approval does NOT block ObserveRepositoryBase for fTA!
    const obsWhileTrainAppr = commitDecide(
      sink,
      tAppr1.nextState,
      {
        type: "ObserveRepositoryBase",
        projectId: "proj-1",
        repoId: "repo-1",
        baseBranch: "main",
        baseRef: "refs/heads/main",
        currentBaseSha: "base-moved-f4",
      },
      "cmd-r5-obs-f4",
      now(),
      nextId,
    );
    expect(findOutboxEffects(obsWhileTrainAppr.outboxEffects, "RUN_VERIFICATION")).toHaveLength(2);

    // Fail the train -> plan & audit become blocked with pending repair_exhausted Decision
    const tFail1 = commitDecide(
      sink,
      obsWhileTrainAppr.nextState,
      {
        type: "RecordIntegrationTrain",
        projectId: "proj-1",
        train: {
          ...must(obsWhileTrainAppr.nextState.integrationTrains[tObj1.id], "t1"),
          status: "error",
          adoptable: false,
          updatedAt: now(),
        },
      },
      "cmd-r5-t-fail",
      now(),
      nextId,
    );
    expect(tFail1.nextState.executionPlans["plan-r5-fan"]?.status).toBe("blocked");
    const trainRepairDec = must(
      Object.values(tFail1.nextState.decisions).find(
        (d) =>
          d.kind === "repair_exhausted" && d.status === "pending" && d.sourceRefId === tObj1.id,
      ),
      "trainRepairDec",
    );

    // Re-verification of first member passes -> keeps trainRepairDec alive while second member is still running, resets audit to pending
    const obsRuns = findOutboxEffects(obsWhileTrainAppr.outboxEffects, "RUN_VERIFICATION");
    const obsRunA = must(
      obsRuns.find((e) => e.payload.threadId === must(fTA, "fTA").payload.threadId),
      "obsRunA",
    );
    const obsRunB = must(
      obsRuns.find((e) => e.payload.threadId === must(fTB, "fTB").payload.threadId),
      "obsRunB",
    );
    const passA2 = commitDecide(
      sink,
      tFail1.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: obsRunA.payload.runId,
        threadId: obsRunA.payload.threadId,
        status: "passed",
        baseSha: "base-moved-f4",
        headTreeHash: "h-fa2",
        mergedTreeHash: "m-fa2",
        verifiedCommitSha: "s-fa2",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r5-pa2",
      now(),
      nextId,
    );
    expect(passA2.nextState.decisions[trainRepairDec.id]?.status).toBe("superseded");
    // Once second member passes too, plan resumes "running" and queues a fresh IntegrationTrain!
    const passB2 = commitDecide(
      sink,
      passA2.nextState,
      {
        type: "RecordVerificationResult",
        projectId: "proj-1",
        repoId: "repo-1",
        runId: obsRunB.payload.runId,
        threadId: obsRunB.payload.threadId,
        status: "passed",
        baseSha: "base-moved-f4",
        headTreeHash: "h-fb2",
        mergedTreeHash: "m-fb2",
        verifiedCommitSha: "s-fb2",
        sandboxMode: "os_sandbox",
        testDelta: EMPTY_TEST_DELTA_SUMMARY,
      },
      "cmd-r5-pb2",
      now(),
      nextId,
    );
    expect(passB2.nextState.executionPlans["plan-r5-fan"]?.status).toBe("running");
    expect(findOutboxEffects(passB2.outboxEffects, "RUN_INTEGRATION_TRAIN")).toHaveLength(1);

    // Also test F3 RunIntegrationTrain(baseTarget: "remote") directly & rerun_remote option
    const remoteTrainRes = commitDecide(
      sink,
      passB2.nextState,
      {
        type: "RunIntegrationTrain",
        projectId: "proj-1",
        repoId: "repo-1",
        threadIds: [must(fTA, "fTA").payload.threadId, must(fTB, "fTB").payload.threadId],
        baseTarget: "remote",
      },
      "cmd-r5-run-remote",
      now(),
      nextId,
    );
    const rTrainEff = must(
      findOutboxEffects(remoteTrainRes.outboxEffects, "RUN_INTEGRATION_TRAIN")[0],
      "rTrainEff",
    );
    expect(rTrainEff.payload.baseTarget).toBe("remote");
    expect(remoteTrainRes.nextState.integrationTrains[rTrainEff.payload.trainId]?.baseRef).toBe(
      "refs/remotes/origin/main",
    );
  });
});
