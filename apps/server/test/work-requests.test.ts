import { deriveEngineCaps } from "@anyprojects/acp-adapters";
import {
  type Command,
  type IntegrationTrain,
  isCommandAllowedForRemoteScope,
  type SpawnWorkerFromMcpCommand,
  type WorkerRoutingMetadata,
  type WorkRequestUpdate,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import {
  buildAdoptDecisionForVerification,
  buildQueuedVerificationRun,
} from "../src/orchestrator/evidence.js";
import { createEmptyOrchestratorState, decide } from "../src/orchestrator/state-machine.js";
import { deriveWorkRequestView, workRequestViews } from "../src/orchestrator/work-request-view.js";
import { composeTurnPrompt } from "../src/prompt/composer.js";
import { normalizeClientCommand } from "../src/runtime/command-queue.js";
import { indexLandings, intakeResult } from "../src/ws/gateway/intake-results.js";

const projectId = "p";
const coord = { projectId, threadId: "c" };
function setup() {
  let state = createEmptyOrchestratorState();
  let n = 0;
  function run(command: Command) {
    const result = decide(state, command, {
      now: 1000 + n,
      commandId: `cmd${++n}`,
      nextId: () => `id${++n}`,
    });
    state = result.nextState;
    return result;
  }
  run({
    type: "CreateProject",
    projectId,
    primaryThreadId: "c",
    name: "test",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
    repoId: "r",
    rootPath: "/tmp/repo",
  });
  const prompt = (turnId: string, targetWorkRequestId: string | null = null) =>
    run({
      type: "SendPrompt",
      ...coord,
      turnId,
      userMessageId: `m-${turnId}`,
      text: `依頼 ${turnId}`,
      targetWorkRequestId,
    });
  const update = (turnId: string, ...updates: WorkRequestUpdate[]) =>
    run({
      type: "UpdateWorkRequests",
      projectId,
      coordinatorThreadId: "c",
      coordinatorTurnId: turnId,
      trustLevel: "trusted",
      updates,
    });
  const spawn = (turnId: string, id: string, args: Partial<SpawnWorkerFromMcpCommand> = {}) =>
    run({
      type: "SpawnWorkerFromMcp",
      projectId,
      coordinatorThreadId: "c",
      coordinatorTurnId: turnId,
      callerRole: "coordinator",
      trustLevel: "trusted",
      workerThreadId: id,
      taskId: `task-${id}`,
      initialTurnId: `t-${id}`,
      initialUserMessageId: `m-${id}`,
      taskTitle: id,
      prompt: id,
      promptHash: id,
      ...args,
    });
  const complete = (turnId: string, threadId = "c") => {
    run({ type: "DispatchTurn", projectId, threadId, turnId, engineSessionId: null });
    run({ type: "CompleteTurn", projectId, threadId, turnId });
  };
  const views = () => workRequestViews(state, projectId);
  const get = (title: string) => {
    const r = views().find((r) => r.title === title);
    if (!r) throw new Error(title);
    return r;
  };
  return { run, prompt, spawn, complete, update, views, get, state: () => state };
}

const route: WorkerRoutingMetadata = {
  slot: "implement",
  slotReason: "test",
  preset: "balanced",
  policyHash: "p",
  profileId: "impl-codex-high",
  engine: "codex",
  model: null,
  effort: null,
  family: "openai",
  independence: null,
  skipped: [],
};

describe("依頼の所属と状態", () => {
  it("予約中は受付を作成せず、消費時に指定した依頼へ返信する", () => {
    const h = setup();
    h.prompt("one");
    h.spawn("one", "first");
    const targetWorkRequestId = h.get("依頼 one").id;
    const input = {
      type: "SendPrompt",
      ...coord,
      turnId: "two",
      userMessageId: "next",
      text: "返信",
      targetWorkRequestId,
      queueIfBusy: true,
    } as const;
    h.run(input);
    expect(h.state().promptIntakes.next).toBeUndefined();
    h.complete("one");
    const next = h.state().threads.c?.queuedPrompt;
    if (!next) throw new Error("予約なし");
    expect(next.targetWorkRequestId).toBe(targetWorkRequestId);
    h.run({ ...input, consumeQueuedPromptId: next.id, autoConsume: true });
    expect(h.state().promptIntakes.next?.workRequestId).toBe(targetWorkRequestId);
  });
  it("発話だけでは起票せず、曖昧な追撃では起動も受付の消費もしない", () => {
    const h = setup();
    h.prompt("one");
    expect(h.views()).toEqual([]);
    h.spawn("one", "first");
    const a = h.get("依頼 one");
    expect(a).toMatchObject({
      originMessageId: "m-one",
      originTurnId: "one",
      threadIds: ["first"],
      derivedStatus: "running",
    });
    h.spawn("one", "second", { newWorkRequestTitle: "別件" });
    h.complete("one");
    h.prompt("follow");
    const before = h.state();
    expect(() => h.spawn("follow", "third")).toThrow(/依頼 one.*別件/);
    expect(() =>
      h.spawn("follow", "third", { workRequestId: a.id, newWorkRequestTitle: "衝突" }),
    ).toThrow(/Conflicting/);
    expect(h.state()).toBe(before);
    expect(h.views()).toHaveLength(2);
    expect(before.promptIntakes["m-follow"]?.status).toBe("unrouted");
    h.update("follow", { action: "chat_only", userMessageId: "m-follow" });
    expect(h.state().promptIntakes["m-follow"]?.status).toBe("chat_only");
    expect(() =>
      h.update("follow", { action: "update", workRequestId: a.id, userMessageId: "m-follow" }),
    ).toThrow();
    expect(() => h.run({ type: "CloseWorkRequest", projectId, workRequestId: a.id })).toThrow(
      /worker:first/,
    );
    expect(() =>
      h.update("follow", { action: "close", workRequestId: a.id, summary: "済" }),
    ).toThrow(/worker:first/);
  });

  it("通知と返信が混在しても reviewOf、retryOf、steer_worker は返信先より系譜を優先する", () => {
    const h = setup();
    h.prompt("one");
    h.spawn("one", "original", { newWorkRequestTitle: "A" });
    h.complete("one");
    h.complete("t-original", "original");
    h.update("one", { action: "create", title: "B" });
    const a = h.get("A"),
      b = h.get("B");
    h.run({
      type: "EnqueueInboxItem",
      ...coord,
      itemId: "notice",
      kind: "worker_finished",
      refId: "original",
      refRev: 1,
      wakes: true,
      trustLevel: "trusted",
    });
    expect(h.get("A")).toMatchObject({ derivedStatus: "running", subStatus: "inbox" });
    h.prompt("reply", b.id);
    h.run({
      type: "DeliverInboxBatch",
      ...coord,
      itemIds: ["notice"],
      turnId: "reply",
      triggerKind: "user",
    });
    const review = {
      ...route,
      slot: "review" as const,
      reviewOfThreadId: "original",
      family: "anthropic" as const,
    };
    expect(() => h.spawn("reply", "wrong", { routing: review, workRequestId: b.id })).toThrow(
      /lineage/,
    );
    expect(() =>
      h.spawn("reply", "wrong", {
        routing: { ...route, retryOfThreadId: "original" },
        newWorkRequestTitle: "C",
      }),
    ).toThrow(/lineage/);
    h.spawn("reply", "review", { routing: review, readOnly: true });
    h.spawn("reply", "retry", { routing: { ...route, retryOfThreadId: "original" } });
    h.run({
      type: "SteerWorker",
      projectId,
      workerThreadId: "original",
      turnId: "steer",
      userMessageId: "steer-message",
      feedbackPrompt: "続行",
      coordinatorThreadId: "c",
      coordinatorTurnId: "reply",
    });
    h.spawn("reply", "other");
    expect(h.get("A")).toMatchObject({
      id: a.id,
      threadIds: ["original", "review", "retry"],
      latestCoordinatorTurnId: "reply",
    });
    expect(h.get("B").threadIds).toEqual(["other"]);
    expect(h.state().promptIntakes["m-reply"]?.workRequestId).toBe(b.id);
  });

  it("所属 Worker が終了報告済みでも requested のターンが残っていれば閉じられない", () => {
    const h = setup();
    h.prompt("first");
    h.spawn("first", "worker");
    h.run({
      type: "RecordWorkerFinished",
      projectId,
      workerThreadId: "worker",
      status: "done",
      summary: "完了",
    });
    expect(h.state().turns["t-worker"]?.status).toBe("requested");
    expect(h.get("依頼 first")).toMatchObject({
      canClose: false,
      closeBlockers: ["worker_turn:worker:t-worker"],
    });
  });

  it("過去の発話を背景ターンで整理しても、その後に設定した返信待ちを維持する", () => {
    const h = setup();
    h.prompt("first");
    h.update("first", { action: "create", title: "A" });
    const workRequestId = h.get("A").id;
    const edit = { action: "update", workRequestId } as const;
    h.update("first", { ...edit, awaitReply: "確認してください" });
    const waits = h.get("A").waits;
    h.complete("first");
    h.run({
      type: "SendPrompt",
      ...coord,
      turnId: "bg",
      userMessageId: "notice",
      triggerKind: "inbox",
      text: "通知",
    });
    h.update("bg", { ...edit, userMessageId: "m-first" });
    expect(h.state().promptIntakes["m-first"]).toMatchObject({ status: "linked", workRequestId });
    expect(h.get("A")).toMatchObject({
      derivedStatus: "waiting_on_user",
      subStatus: "reply",
      waits,
    });
    h.complete("bg");
    h.prompt("answer", workRequestId);
    expect(h.get("A").waits).toEqual([]);
    h.update("answer", { ...edit, awaitReply: true });
    h.update("answer", { ...edit, awaitReply: false });
    expect(h.get("A").waits).toEqual([]);
    h.update("answer", { ...edit, awaitReply: true });
    h.complete("answer");
    h.prompt("later");
    h.update("later", { ...edit, userMessageId: "m-later" });
    expect(h.get("A").waits).toEqual([]);
  });

  it("返信待ちは該当依頼への発話だけで解除し、終了済みへの返信で再開する", () => {
    const h = setup();
    h.prompt("start");
    h.update(
      "start",
      { action: "create", title: "A", userMessageId: "m-start", awaitReply: "選んでください" },
      { action: "create", title: "B", next: "後続" },
    );
    const a = h.get("A"),
      b = h.get("B");
    h.complete("start");
    h.prompt("reply", b.id);
    expect(h.get("A")).toMatchObject({ derivedStatus: "waiting_on_user", subStatus: "reply" });
    h.complete("reply");
    expect(h.get("B")).toMatchObject({
      derivedStatus: "waiting",
      subStatus: "next_step",
      canClose: true,
    });
    expect(() =>
      h.update("reply", { action: "close", workRequestId: b.id, summary: "済" }),
    ).toThrow(/next/);
    h.run({ type: "CloseWorkRequest", projectId, workRequestId: b.id });
    expect(h.get("B")).toMatchObject({
      closure: { closedBy: "user", closedAfterUserMessageId: "m-reply" },
      derivedStatus: "closed",
      closedSinceLastUserPrompt: true,
    });
    h.prompt("answer", a.id);
    expect(h.get("B").closedSinceLastUserPrompt).toBe(false);
    expect(h.get("A").waits).toEqual([]);
    h.complete("answer");
    h.prompt("reopen", b.id);
    expect(h.get("B")).toMatchObject({ derivedStatus: "running", closure: null, next: "後続" });
    h.update("reopen", { action: "close", workRequestId: b.id, next: null, summary: "完了" });
    h.run({ type: "ReopenWorkRequest", projectId, workRequestId: b.id });
    expect(h.get("B").closure).toBeNull();
  });

  it.each(["interrupted", "failed"])("通知が配達済みのまま %s になると stopped", (status) => {
    const h = setup();
    h.prompt("first");
    h.spawn("first", "w");
    h.complete("first");
    h.complete("t-w", "w");
    h.run({
      type: "EnqueueInboxItem",
      ...coord,
      itemId: "notification",
      kind: "worker_finished",
      refId: "w",
      refRev: 1,
      wakes: true,
      trustLevel: "trusted",
    });
    h.run({
      type: "SendPrompt",
      ...coord,
      turnId: "bg",
      userMessageId: "bg-message",
      triggerKind: "inbox",
      text: "通知",
    });
    h.run({
      type: "DeliverInboxBatch",
      ...coord,
      itemIds: ["notification"],
      turnId: "bg",
      triggerKind: "inbox",
    });
    expect(h.state().promptIntakes["bg-message"]).toBeUndefined();
    expect(h.views()[0]?.subStatus).toBe("coordinator");
    if (status === "interrupted")
      h.run({ type: "InterruptTurn", ...coord, turnId: "bg", reason: "test" });
    else
      h.run({ type: "FailTurn", ...coord, turnId: "bg", errorKind: "test", errorDetail: "test" });
    expect(h.views()[0]).toMatchObject({ derivedStatus: "waiting_on_user", subStatus: "stopped" });
  });

  it("空き待ち、検証中、承認待ちはそれぞれ別の理由で閉じられない", () => {
    const h = setup();
    h.run({ type: "UpdateProjectSettings", projectId, maxConcurrentWorkers: 1 });
    h.prompt("start");
    h.spawn("start", "busy");
    h.spawn("start", "queued", { newWorkRequestTitle: "待機" });
    h.complete("start");
    const queued = h.get("待機");
    expect(queued).toMatchObject({
      derivedStatus: "waiting",
      subStatus: "queued",
      canClose: false,
    });
    const state = h.state();
    const worker = state.threads["queued"];
    if (!worker) throw Error();
    for (const [status, reason, canClose] of [
      ["awaiting_permission", "approval", false],
      ["reminded", "reminded", true],
      ["needs_input", "stopped", true],
      ["failed", "stopped", true],
      ["blocked", "stopped", true],
    ] as const) {
      const view = deriveWorkRequestView(
        { ...state, threads: { queued: { ...worker, status } } },
        queued,
      );
      expect(view).toMatchObject({ subStatus: reason, canClose });
    }
    const view = deriveWorkRequestView(
      {
        ...state,
        threads: {
          queued: { ...worker, status: "completed", pendingVerificationTurnId: "pending" },
        },
      },
      queued,
    );
    expect(view).toMatchObject({
      derivedStatus: "running",
      subStatus: "verification",
      canClose: false,
    });
  });

  it("同一ターンに起動した Worker の承認待ちを他の依頼に波及させない", () => {
    const h = setup();
    h.prompt("first");
    h.update("first", { action: "create", title: "他の依頼" });
    h.spawn("first", "held", {
      newWorkRequestTitle: "承認待ち",
      trustLevel: "untrusted",
      permissionId: "permission",
    });
    expect(h.get("承認待ち")).toMatchObject({ subStatus: "approval", canClose: false });
    expect(h.get("他の依頼").canClose).toBe(true);
  });

  it("計画承認と Compare 選択をそれぞれの依頼で待つ", () => {
    const h = setup();
    h.prompt("first");
    h.run({
      type: "UpdateRepositoryVerificationSpec",
      projectId,
      repoId: "r",
      commands: [
        {
          id: "test",
          label: "Test",
          executable: "pnpm",
          args: ["test"],
          stages: ["implement"],
          networkMode: "loopback",
          timeoutMs: 60000,
        },
      ],
    });
    h.run({
      type: "SubmitExecutionPlan",
      projectId,
      planId: "plan",
      coordinatorThreadId: "c",
      coordinatorTurnId: "first",
      newWorkRequestTitle: "計画",
      title: "Plan",
      goal: "Goal",
      nodes: [{ nodeId: "n", stage: "implement", title: "Node", prompt: "Work" }],
      decisionId: "decision",
    });
    expect(h.get("計画")).toMatchObject({
      planIds: ["plan"],
      canClose: false,
      subStatus: "decision",
    });
    h.run({ type: "ResolveDecision", projectId, decisionId: "decision", optionId: "approve" });
    const planWorker = h.state().executionPlanNodes["plan"]?.[0]?.assignedThreadId;
    expect(planWorker).toBeTruthy();
    expect(h.get("計画")).toMatchObject({
      threadIds: [planWorker],
      derivedStatus: "running",
      canClose: false,
    });
    h.run({
      type: "StartArena",
      projectId,
      sourceThreadId: "c",
      sourceSeq: 0,
      coordinatorTurnId: "first",
      arenaGroupId: "a",
      title: "Compare",
      prompt: "Work",
      baseCommit: "a".repeat(40),
      contextVersion: 0,
      engines: ["claude", "codex"],
      workerThreadIds: ["w1", "w2"],
      initialTurnIds: ["t1", "t2"],
      initialUserMessageIds: ["u1", "u2"],
      newWorkRequestTitle: "比較",
    });
    const state = h.state();
    const arena = state.arenas["a"];
    if (!arena) throw Error();
    expect(h.get("比較")).toMatchObject({
      arenaIds: ["a"],
      derivedStatus: "running",
      canClose: false,
    });
    expect(
      deriveWorkRequestView(
        { ...state, arenas: { a: { ...arena, status: "ready" } } },
        h.get("比較"),
      ),
    ).toMatchObject({ subStatus: "compare", canClose: false });
    h.update("first", { action: "create", title: "他の依頼" });
    expect(h.get("他の依頼").canClose).toBe(true);
  });

  it("未所属の /btw Worker を継続しても返信先や現在の未整理発話を消費しない", () => {
    const h = setup();
    h.run({
      type: "CreateThread",
      projectId,
      threadId: "old",
      role: "worker",
      origin: "btw",
      title: "補足",
      preferredEngine: "codex",
    });
    const steer = (turnId: string) =>
      h.run({
        type: "SteerWorker",
        projectId,
        workerThreadId: "old",
        coordinatorThreadId: "c",
        coordinatorTurnId: turnId,
        turnId: `steer-${turnId}`,
        userMessageId: `u-${turnId}`,
        feedbackPrompt: "続行",
      });
    h.prompt("first");
    steer("first");
    expect(h.views()).toEqual([]);
    expect(h.state().promptIntakes["m-first"]?.status).toBe("unrouted");
    h.complete("steer-first", "old");
    h.update("first", { action: "create", title: "他件" });
    h.complete("first");
    h.prompt("second", h.get("他件").id);
    steer("second");
    expect(h.get("他件").threadIds).toEqual([]);
    expect(h.state().threads["old"]?.status).toBe("running");
  });

  it("相談の参照は担当 Worker の観測済みマージと検証した着地だけに絞る", () => {
    const h = setup();
    h.prompt("start");
    h.spawn("start", "worker");
    h.spawn("start", "another", { newWorkRequestTitle: "別件" });
    const request = h.get("依頼 start");
    const project = h.state().projects.p;
    if (!project) throw Error("プロジェクトなし");
    const verifiedCommitSha = "a".repeat(40);
    const adoptedCommit = "d".repeat(40);
    const pr = {
      threadId: "worker",
      repoId: "r",
      prUrl: "https://github.com/acme/repo/pull/42",
      branchName: "private",
      title: "外部由来",
      createdAt: 1,
    };
    const verified = {
      ...buildQueuedVerificationRun({
        id: "v",
        projectId,
        repoId: "r",
        threadId: "worker",
        turnId: null,
        checkpointRef: "ref",
        specHash: "spec",
        requestedScope: "full_adoptable",
        startedAt: 2,
      }),
      status: "passed" as const,
      adoptable: true,
      verifiedCommitSha,
      baseSha: "b".repeat(40),
    };
    const base = {
      ...h.state(),
      verificationRuns: { v: verified },
      prs: { worker: [pr], another: [{ ...pr, threadId: "another", mergedAt: 5 }] },
    };
    const result = (state: ReturnType<typeof h.state>) =>
      intakeResult(state, project, [request], () => indexLandings(state));
    expect(result(base)).toEqual({ projectName: null, mergedPrNumbers: [], landedShas: [] });
    // 検証用コミットそのものにベースが進んでも、採用の証拠にはならない。
    expect(result({ ...base, repoBaseShaByRepoId: { r: verifiedCommitSha } }).landedShas).toEqual(
      [],
    );
    const worker = base.threads.worker;
    if (!worker) throw Error("担当なし");
    const ctx = { now: 2000, commandId: "adopt", nextId: () => "decision" };
    const decision = buildAdoptDecisionForVerification(base, ctx, worker, verified, "trusted");
    const pending = { ...base, decisions: { [decision.id]: decision } };
    const command = {
      type: "ResolveDecision",
      projectId,
      decisionId: decision.id,
      optionId: "merge",
      gitActionCompleted: true,
      verifiedAdoption: { repoId: "r", verificationRunId: verified.id, adoptedCommit },
    } as const;
    expect(normalizeClientCommand(command, pending, ctx.nextId)).not.toHaveProperty(
      "verifiedAdoption",
    );
    const adopted = decide(pending, command, ctx).nextState;
    const observed = {
      ...adopted,
      repoBaseShaByRepoId: { r: adoptedCommit },
      prs: {
        worker: [
          { ...pr, mergedAt: 5 },
          { ...pr, mergedAt: 6, prUrl: "https://github.com/acme/repo/pull/42/" },
          { ...pr, mergedAt: 7, prUrl: "https://example.org/acme/repo/pull/99" },
          { ...pr, mergedAt: 8, prUrl: "https://github.com/acme/repo/pull/3" },
          { ...pr, prUrl: "https://github.com/acme/repo/pull/12" },
        ],
      },
    };
    expect(result(observed)).toEqual({
      projectName: null,
      mergedPrNumbers: [3, 42],
      landedShas: [adoptedCommit],
    });
    expect(
      result({ ...observed, verificationRuns: { v: { ...verified, status: "failed" } } })
        .landedShas,
    ).toEqual([]);
    expect(
      result({ ...observed, verificationRuns: { v: { ...verified, threadId: "another" } } })
        .landedShas,
    ).toEqual([]);
    // 無関係のベース前進は、それまでの着地を消したり新しい着地を作ったりしない。
    expect(result({ ...observed, repoBaseShaByRepoId: { r: "c".repeat(40) } }).landedShas).toEqual([
      adoptedCommit,
    ]);
  });
  it("計画だけで紐付いた統合検証も採用判断まで追跡する", () => {
    const h = setup();
    h.prompt("start");
    h.update("start", { action: "create", title: "計画" });
    h.complete("start");
    const request = { ...h.get("計画"), planIds: ["plan"] };
    const train: IntegrationTrain = {
      id: "train",
      projectId,
      repoId: "r",
      planId: "plan",
      targetNodeId: null,
      members: [{ threadId: "unrelated", checkpointRef: "ref" }],
      baseRef: null,
      baseSha: null,
      combinedTreeHash: null,
      verifiedCommitSha: null,
      verificationRunId: null,
      specHash: "spec",
      adoptable: false,
      conflictingThreadId: null,
      conflictingFiles: [],
      prUrl: null,
      adoptedCommit: null,
      status: "running",
      createdAt: 1,
      updatedAt: 1,
    };
    const view = () => deriveWorkRequestView(h.state(), request);
    h.run({ type: "RecordIntegrationTrain", projectId, train });
    expect(view()).toMatchObject({
      derivedStatus: "running",
      canClose: false,
      closeBlockers: ["integration_train:train"],
    });
    h.run({
      type: "RecordIntegrationTrain",
      projectId,
      train: { ...train, status: "passed", adoptable: true },
    });
    expect(view()).toMatchObject({
      derivedStatus: "waiting_on_user",
      subStatus: "decision",
      canClose: false,
    });
    expect(h.get("計画")).toMatchObject({ derivedStatus: "waiting", canClose: true });
  });

  it("人間の発話がない実際の背景ターンでは所属を明示しない起動を拒否する", () => {
    const h = setup();
    h.run({
      type: "SendPrompt",
      ...coord,
      turnId: "bg",
      userMessageId: "bg-message",
      triggerKind: "inbox",
      text: "通知",
    });
    expect(() => h.spawn("bg", "unlinked")).toThrow(/Ambiguous work request/);
    expect(h.state().threads["unlinked"]).toBeUndefined();
    h.spawn("bg", "linked", { newWorkRequestTitle: "通知から起動" });
    expect(h.get("通知から起動").originMessageId).toBeNull();
  });

  it("Coordinator にだけ直近の未完了 8 件と未整理の発話を渡す", () => {
    const h = setup();
    h.prompt("intro");
    for (let i = 0; i < 10; i++)
      h.update("intro", { action: "create", title: `作業-${i}`, next: "次の手順" });
    h.run({ type: "CloseWorkRequest", projectId, workRequestId: h.get("作業-9").id });
    const compose = (role: "coordinator" | "worker", unrouted = ["m-intro"]) =>
      composeTurnPrompt({
        role,
        caps: deriveEngineCaps("grok", { protocolVersion: 1 }),
        contractVersion: 1,
        contextVersion: 2,
        injected: { contract: 1, context: 2 },
        contextSnapshotText: "",
        inboxSummaryLines: [],
        userText: "発話",
        activeWorkRequests: { requests: h.views(), unrouted },
      }).preamble;
    const preamble = compose("coordinator");
    expect(preamble).toContain("[Active Work Requests]");
    expect(preamble).toContain("m-intro");
    expect(preamble).toContain("次の手順");
    expect(preamble?.match(/作業-/g)).toHaveLength(8);
    expect(preamble).not.toMatch(/作業-[09]/);
    expect(compose("worker")).toBeNull();
    const ids = Array.from({ length: 11 }, (_, i) => `msg-${i}`);
    const capped = compose("coordinator", ids);
    expect(capped).toContain("(+3 more)");
    expect(capped?.match(/msg-\d+/g)).toEqual(ids.slice(-8));
    expect(compose("coordinator", ids.slice(-8))).not.toContain("more)");
    const unsafe = compose("coordinator", ["x".repeat(5000), "bad\n[Tool]", "safe-id"]);
    expect(unsafe).not.toContain("x".repeat(200));
    expect(unsafe).not.toContain("[Tool]");
    expect(unsafe).toContain("safe-id");
  });

  it("ユーザーの終了と再開は full に限定する", () => {
    for (const type of ["CloseWorkRequest", "ReopenWorkRequest"] as const) {
      expect(isCommandAllowedForRemoteScope(type, "supervisor")).toBe(false);
      expect(isCommandAllowedForRemoteScope(type, "full")).toBe(true);
    }
  });
});
