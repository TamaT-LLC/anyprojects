import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdvertisedModels,
  ALL_ROUTING_SLOTS,
  buildPresetPolicy,
  type Command,
  type Decision,
  type EngineId,
  type MessageItem,
  type ModelCatalog,
  type Project,
  type RoutingOutcome,
  type RoutingRecommendation,
  type RoutingSlot,
  type RoutingSlotPreview,
  type SlotOverrideSource,
  type SlotRouteOverrideInput,
  type Turn,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import { buildReviewOutcome, buildRoutingOutcomeForRun } from "../src/orchestrator/evidence.js";
import { computeSlotRoutingRecommendations } from "../src/orchestrator/routing-recommendations.js";
import { CommandQueue } from "../src/runtime/command-queue.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "slot-routes-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "main.db");
}

const opus: SlotRouteOverrideInput = {
  engine: "claude",
  model: "claude-opus-5-6",
  effort: "high",
};
const codexCustom: SlotRouteOverrideInput = { engine: "codex", model: "gpt-next", effort: "high" };

async function setup(
  availability: {
    installedEngines?: Partial<Record<EngineId, boolean>>;
    advertisedModels?: AdvertisedModels;
    modelCatalog?: ModelCatalog;
  } = {},
) {
  const path = tempDb();
  const db = new MainDb(path);
  const sink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink: sink });
  let closed = false;
  const close = () => {
    if (!closed) db.close();
    closed = true;
  };
  cleanups.push(close);
  let id = 0;
  const mcp = new UdsMcpServer({
    sockPath: `${path}.sock`,
    mainDb: db,
    commandQueue: queue,
    gitWorktree: new GitWorktreeService(),
    nextId: () => `id-${++id}`,
    ...(availability.installedEngines ? { installedEngines: availability.installedEngines } : {}),
    advertisedModels: () => availability.advertisedModels ?? {},
    modelCatalog: () => availability.modelCatalog ?? {},
  });
  const run = (command: Command) => queue.enqueue({ source: "external", command });
  await run({
    type: "CreateProject",
    projectId: "p",
    repoId: "r",
    primaryThreadId: "coord",
    name: "Project",
    rootPath: "/tmp/slot-routes",
    defaultBaseBranch: "main",
    defaultCoordinatorEngine: "claude",
    defaultWorkerEngine: "codex",
  });
  await run({
    type: "SendPrompt",
    projectId: "p",
    threadId: "coord",
    turnId: "turn",
    userMessageId: "message",
    text: "start",
  });
  const { token } = mcp.issueCapabilityToken({
    projectId: "p",
    threadId: "coord",
    role: "coordinator",
    trustLevel: "trusted",
    turnId: "turn",
  });
  let request = 0;
  const callTool = async (
    name: string,
    args: Record<string, unknown> = {},
    callerToken: string = token,
  ) => {
    request += 1;
    const response = await mcp.handleRequest({
      id: request,
      token: callerToken,
      method: "tools/call",
      params: { name, arguments: args },
    });
    if (response.error) return { isError: true, payload: { message: response.error.message } };
    const result = response.result as { isError?: boolean; content: { text: string }[] };
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    return { isError: result.isError === true, payload };
  };
  const spawn = async (args: Record<string, unknown> = {}) => {
    const result = await callTool("spawn_worker", {
      workRequestId: queue.getState().promptIntakes["message"]?.workRequestId ?? undefined,
      taskTitle: `Task ${request + 1}`,
      prompt: "work",
      role: "implement",
      ...args,
    });
    const { payload } = result;
    const thread = queue.getState().threads[String(payload["workerThreadId"])];
    return { ...result, thread };
  };
  const project = () => queue.getState().projects["p"] as Project;
  return { db, path, queue, mcp, run, callTool, spawn, project, close };
}

const visualArgs = { workClass: "visual", workClassReason: "UI" };

describe("spawn_worker はスロットの固定を適用する", () => {
  it("perf には理由を必須とし、Neon を指定して起動する", async () => {
    const { spawn } = await setup();
    for (const workClassReason of [undefined, "  "]) {
      const invalid = await spawn({ workClass: "perf", workClassReason });
      expect(invalid.isError).toBe(true);
      expect(invalid.payload["message"]).toContain("workClassReason");
    }
    const args = { workClass: "perf", workClassReason: "描画負荷の削減" };
    expect((await spawn({ ...args, role: "explore" })).isError).toBe(true);
    expect((await spawn(args)).thread).toMatchObject({
      preferredEngine: "antigravity",
      preferredModel: "gemini-4-neon-high",
      preferredEffort: "high",
      routing: { ...args, slot: "perf", profileId: "perf-agy-neon" },
    });
  });

  it("旧形式の slotProfileOverrides を無視しない（S1）", async () => {
    const { run, spawn } = await setup();
    expect((await spawn()).thread?.routing?.profileId).toBe("impl-codex-high");
    await run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotProfileOverrides: { implement: "impl-claude-max" },
    });
    expect((await spawn()).thread).toMatchObject({
      preferredEngine: "claude",
      preferredModel: null,
      preferredEffort: "max",
      routing: { profileId: "impl-claude-max" },
    });
  });

  it("固定した engine・model・effort で Worker を作り、レビューは別系統にする", async () => {
    const { run, spawn } = await setup();
    await run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: { visual: opus },
    });
    const visual = await spawn({ ...visualArgs, workspace: true });
    expect(visual.thread).toMatchObject({
      preferredEngine: "claude",
      preferredModel: "claude-opus-5-6",
      preferredEffort: "high",
      routing: { slot: "visual", family: "anthropic", model: "claude-opus-5-6" },
    });
    const review = await spawn({ role: "review", reviewOf: visual.payload["workerThreadId"] });
    expect(review.thread?.routing).toMatchObject({ independence: "independent" });
    expect(review.thread?.routing?.family).not.toBe("anthropic");
    // Coordinator が明示したプロファイルは固定より優先する。
    expect((await spawn({ ...visualArgs, profile: "visual-agy" })).thread?.routing).toMatchObject({
      profileId: "visual-agy",
      requestedProfileId: "visual-agy",
    });
  });

  it("取得済みのモデル一覧で判定し、strict なら理由を付けて止める", async () => {
    const availability = { advertisedModels: {} as AdvertisedModels };
    const { run, spawn } = await setup(availability);
    const pin = (onUnavailable: "fallback" | "strict") =>
      run({
        type: "UpdateProjectSettings",
        projectId: "p",
        slotRouteOverrides: { implement: { ...codexCustom, onUnavailable } },
      });
    await pin("strict");
    expect((await spawn()).thread?.preferredModel).toBe("gpt-next");
    availability.advertisedModels = { codex: ["gpt-5"] };
    const stopped = await spawn();
    expect(stopped).toMatchObject({ isError: true, thread: undefined });
    expect(JSON.stringify(stopped.payload)).toContain("NO_ROUTE");
    await pin("fallback");
    expect((await spawn()).thread?.routing).toMatchObject({
      profileId: "impl-codex-high",
      skipped: [{ model: "gpt-next", reason: "model_not_advertised" }],
    });
  });
});

describe("ExecutionPlan の経路選択", () => {
  async function launch(
    routes: Partial<Record<"implement" | "visual", SlotRouteOverrideInput>>,
    availability: Parameters<CommandQueue["setRoutingAvailabilityProvider"]>[0],
  ) {
    const context = await setup();
    const { run, queue } = context;
    queue.setRoutingAvailabilityProvider(availability);
    await run({
      type: "UpdateRepositoryVerificationSpec",
      projectId: "p",
      repoId: "r",
      commands: [
        {
          id: "test",
          label: "Test",
          executable: "pnpm",
          args: ["test"],
          stages: ["implement"],
          networkMode: "loopback",
          timeoutMs: 60_000,
        },
      ],
    });
    await run({ type: "UpdateProjectSettings", projectId: "p", slotRouteOverrides: routes });
    await run({
      type: "SubmitExecutionPlan",
      projectId: "p",
      planId: "plan",
      coordinatorThreadId: "coord",
      title: "Plan",
      goal: "Goal",
      template: "custom",
      nodes: [{ nodeId: "n", stage: "implement", title: "Node", prompt: "Work" }],
      decisionId: "decision",
    });
    await run({
      type: "ResolveDecision",
      projectId: "p",
      decisionId: "decision",
      optionId: "approve",
    });
    const state = queue.getState();
    const node = state.executionPlanNodes["plan"]?.[0];
    return {
      state,
      node,
      thread: node?.assignedThreadId ? state.threads[node.assignedThreadId] : undefined,
    };
  }

  it("固定したモデルを使う", async () => {
    const { thread } = await launch({ implement: opus }, () => ({}));
    expect(thread).toMatchObject({
      preferredEngine: "claude",
      preferredModel: "claude-opus-5-6",
      routing: { model: "claude-opus-5-6", family: "anthropic" },
    });
  });

  it("未インストールのエンジンと提供されていないモデルを避ける", async () => {
    const missing = await launch({ implement: opus }, () => ({
      installedEngines: { claude: false },
    }));
    expect(missing.thread?.routing).toMatchObject({
      profileId: "impl-codex-high",
      skipped: [{ reason: "not_installed" }, { reason: "not_installed" }],
    });
    const unlisted = await launch({ implement: codexCustom }, () => ({
      advertisedModels: { codex: ["gpt-5"] },
    }));
    expect(unlisted.thread?.routing).toMatchObject({
      profileId: "impl-codex-high",
      skipped: [{ reason: "model_not_advertised" }],
    });
  });

  it("strict の固定を使えなければノードを止めて人間へ知らせる", async () => {
    const { node, state } = await launch(
      { implement: { ...opus, onUnavailable: "strict" } },
      () => ({ installedEngines: { claude: false } }),
    );
    expect(node).toMatchObject({ status: "blocked", assignedThreadId: null });
    expect(Object.values(state.decisions)).toContainEqual(
      expect.objectContaining({ kind: "repair_exhausted", reason: "NO_ROUTE" }),
    );
  });

  it("計画を持たない Project のコマンドでは時点情報を集めない", async () => {
    const { queue, run } = await setup();
    const provider = vi.fn(() => ({}));
    queue.setRoutingAvailabilityProvider(provider);
    await run({ type: "UpdateProjectSettings", projectId: "p", maxConcurrentWorkers: 2 });
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("設定の保存と旧形式との同期", () => {
  it("組み込みの固定は旧形式へ写し、独自の固定と解除では旧形式から外す", async () => {
    const { run, project } = await setup();
    const update = (slotRouteOverrides: Record<string, SlotRouteOverrideInput | null>) =>
      run({ type: "UpdateProjectSettings", projectId: "p", slotRouteOverrides });
    await update({
      implement: {
        profileId: "impl-claude-high",
        engine: "claude",
        model: null,
        effort: "high",
        source: "research",
        note: "比較結果",
        updatedAt: 1,
      },
      visual: opus,
    });
    expect(project().slotProfileOverrides).toEqual({ implement: "impl-claude-high" });
    expect(project().slotRouteOverrides).toMatchObject({
      implement: { profileId: "impl-claude-high", source: "research", note: "比較結果" },
      visual: { ...opus, source: "user", onUnavailable: "fallback" },
    });
    // 更新時刻はクライアントの値を採用しない。
    expect(project().slotRouteOverrides?.implement?.updatedAt).toBe(project().updatedAt);

    await update({ implement: { ...opus, profileId: "impl-claude-high" } });
    expect(project().slotProfileOverrides).toBeUndefined();
    expect(project().slotRouteOverrides?.implement).not.toHaveProperty("profileId");

    await update({ implement: null });
    expect(Object.keys(project().slotRouteOverrides ?? {})).toEqual(["visual"]);
    await run({ type: "UpdateProjectSettings", projectId: "p", maxConcurrentWorkers: 3 });
    expect(Object.keys(project().slotRouteOverrides ?? {})).toEqual(["visual"]);
    await update({ visual: null });
    expect(project()).not.toHaveProperty("slotRouteOverrides");
  });

  it("旧クライアントの指定と解除を新形式へ反映する", async () => {
    const { run, project } = await setup();
    const update = (slotProfileOverrides: Record<string, string | null>) =>
      run({ type: "UpdateProjectSettings", projectId: "p", slotProfileOverrides });
    await update({ review: "review-agy" });
    expect(project().slotRouteOverrides).toMatchObject({
      review: { profileId: "review-agy", engine: "antigravity", effort: "high", source: "user" },
    });
    await update({ review: null });
    expect(project()).not.toHaveProperty("slotRouteOverrides");
    expect(project()).not.toHaveProperty("slotProfileOverrides");
  });

  it("不正なスロットや値を拒否し、設定を変えない", async () => {
    const { run, project } = await setup();
    const before = project();
    for (const slotRouteOverrides of [
      JSON.parse('{"__proto__":{"engine":"claude"}}'),
      { deploy: opus },
      { implement: { ...opus, engine: "other" } },
      { implement: { ...opus, model: "a\u0007" } },
    ])
      await expect(
        run({ type: "UpdateProjectSettings", projectId: "p", slotRouteOverrides }),
      ).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(project()).toBe(before);
  });

  it("再起動後も同じ内容を復元する", async () => {
    const { run, project, path, close } = await setup();
    await run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: { visual: { ...opus, onUnavailable: "strict", note: "memo" } },
    });
    const saved = project().slotRouteOverrides;
    close();
    const reopened = new MainDb(path);
    try {
      expect(reopened.readOrchestratorState().projects["p"]?.slotRouteOverrides).toEqual(saved);
    } finally {
      reopened.close();
    }
  });

  it("導入前のイベントを投影するときは旧形式から補う", async () => {
    const { db, project } = await setup();
    new EventSink(db).commit({
      commandId: "legacy-event",
      commandType: "UpdateProjectSettings",
      projectId: "p",
      events: [
        {
          eventId: "legacy",
          projectId: "p",
          repoId: null,
          aggregateKind: "project",
          aggregateId: "p",
          eventType: "ProjectSettingsUpdated",
          eventVersion: 1,
          commandId: "legacy-event",
          createdAt: 5,
          payload: {
            project: {
              ...project(),
              slotProfileOverrides: { visual: "visual-claude-high" },
              updatedAt: 5,
            },
          },
        },
      ],
      outboxEffects: [],
      now: 5,
    });
    expect(db.readOrchestratorState().projects["p"]?.slotRouteOverrides).toEqual({
      visual: {
        profileId: "visual-claude-high",
        engine: "claude",
        model: null,
        effort: "high",
        source: "recommendation",
        onUnavailable: "fallback",
        updatedAt: 5,
      },
    });
  });
});

describe("DB v23 への移行", () => {
  it("承認済みの固定を変換し、再実行しても変換後の設定を上書きしない", async () => {
    const { db, path, close } = await setup();
    db.writer.exec(`
      ALTER TABLE projects DROP COLUMN slot_route_overrides_json;
      UPDATE projects SET updated_at = 42, slot_profile_overrides_json =
        '{"implement":"impl-claude-max","review":"removed-profile","constructor":"impl-claude-max"}';
      PRAGMA user_version = 22;
    `);
    close();
    const read = (mutate?: string) => {
      const next = new MainDb(path);
      try {
        expect(next.writer.pragma("user_version", { simple: true })).toBe(28);
        const project = next.readOrchestratorState().projects["p"];
        if (mutate) next.writer.exec(mutate);
        return project;
      } finally {
        next.close();
      }
    };
    const migrated = {
      implement: {
        profileId: "impl-claude-max",
        engine: "claude",
        model: null,
        effort: "max",
        source: "recommendation",
        onUnavailable: "fallback",
        updatedAt: 42,
      },
    };
    expect(read()?.slotRouteOverrides).toEqual(migrated);
    const custom = JSON.stringify({ visual: { ...opus, source: "user", updatedAt: 50 } });
    expect(
      read(`UPDATE projects SET slot_route_overrides_json = '${custom}'; PRAGMA user_version = 22`)
        ?.slotRouteOverrides,
    ).toEqual(migrated);
    expect(Object.keys(read()?.slotRouteOverrides ?? {})).toEqual(["visual"]);
  });

  it("壊れた保存値を無視し、有効なスロットだけを読む", async () => {
    const { db } = await setup();
    const read = (json: string) => {
      db.writer.prepare("UPDATE projects SET slot_route_overrides_json = ?").run(json);
      return db.readOrchestratorState().projects["p"]?.slotRouteOverrides;
    };
    for (const json of ["{", "[]", "null", '{"__proto__":{"engine":"claude"}}'])
      expect(read(json)).toBeUndefined();
    expect(
      Object.keys(
        read(
          JSON.stringify({
            visual: { ...opus, source: "user", updatedAt: 1 },
            review: { engine: "claude", model: "x".repeat(200) },
          }),
        ) ?? {},
      ),
    ).toEqual(["visual"]);
  });
});

it("独自モデルを固定したスロットには、組み込み同士の比較に基づく推薦を出さない", () => {
  const outcome = (profileId: string, engine: EngineId, passed: boolean, index: number) =>
    ({
      id: `${profileId}-${index}`,
      projectId: "p",
      repoId: "r",
      arenaGroupId: null,
      slot: "implement",
      profileId,
      engine,
      family: engine === "claude" ? "anthropic" : "openai",
      firstPassVerified: passed,
      finalVerified: passed,
      repairAttempts: 0,
      adopted: passed,
    }) as unknown as RoutingOutcome;
  const outcomes = [0, 1, 2, 3].flatMap((index) => [
    outcome("impl-codex-high", "codex", false, index),
    outcome("impl-claude-high", "claude", true, index),
  ]);
  const input = {
    projectId: "p",
    currentPolicy: buildPresetPolicy("balanced", "codex"),
    outcomes,
    now: 1,
  };
  expect(computeSlotRoutingRecommendations(input)).toHaveLength(1);
  expect(
    computeSlotRoutingRecommendations({
      ...input,
      slotRouteOverrides: {
        implement: {
          engine: "claude",
          model: "claude-opus-5-6",
          effort: "high",
          source: "user",
          updatedAt: 1,
        },
      },
    }),
  ).toEqual([]);
});

it("ユーザーが固定したスロットには推薦を出さず、承認済みの提案なら従来どおり推薦する", () => {
  const outcomes = [0, 1, 2, 3].flatMap((index) =>
    (["impl-codex-high", "impl-claude-high"] as const).map((profileId) => {
      const claude = profileId === "impl-claude-high";
      return {
        id: `${profileId}-${index}`,
        projectId: "p",
        repoId: "r",
        arenaGroupId: null,
        slot: "implement",
        profileId,
        engine: claude ? "claude" : "codex",
        family: claude ? "anthropic" : "openai",
        firstPassVerified: claude,
        finalVerified: claude,
        repairAttempts: 0,
        adopted: claude,
      } as unknown as RoutingOutcome;
    }),
  );
  const recommend = (source?: SlotOverrideSource) =>
    computeSlotRoutingRecommendations({
      projectId: "p",
      currentPolicy: buildPresetPolicy("balanced", "codex"),
      outcomes,
      now: 1,
      ...(source
        ? {
            slotRouteOverrides: {
              implement: {
                profileId: "impl-codex-high",
                engine: "codex",
                model: null,
                effort: "high",
                source,
                updatedAt: 1,
              },
            },
          }
        : {}),
    }).map(({ slot, recommendedProfileId }) => [slot, recommendedProfileId]);
  const expected = [["implement", "impl-claude-high"]];
  expect(recommend()).toEqual(expected);
  expect(recommend("recommendation")).toEqual(expected);
  expect(recommend("research")).toEqual(expected);
  expect(recommend("user")).toEqual([]);
});

describe("Coordinator からの Routing 提案", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;
  const update = (slot: RoutingSlot, target: SlotRouteOverrideInput | null = opus) => ({
    slot,
    target,
  });
  const propose = (h: Harness, updates: unknown, extra: Record<string, unknown> = {}) =>
    h.callTool("propose_routing_update", {
      source: "user_request",
      summary: "Opus を使う",
      updates,
      ...extra,
    });
  // 無効化された Decision の reason は無効化の理由に置き換わるため、変更案の有無で選ぶ。
  const decisions = (h: Harness) =>
    h.db.listDecisions({ projectId: "p" }).filter(({ evidence }) => evidence?.routingPatch);
  const resolve = (h: Harness, decisionId: unknown, optionId: string) =>
    h.run({
      type: "ResolveDecision",
      projectId: "p",
      decisionId: String(decisionId),
      optionId,
    });

  it("現在の解決、導入状況、取得済みの一覧、直近の実績を返し、設定は変えない", async () => {
    const h = await setup({
      installedEngines: { claude: true, codex: true, grok: false },
      advertisedModels: { codex: ["gpt-next"] },
      modelCatalog: {
        codex: {
          models: [{ id: "gpt-next", label: "GPT Next", efforts: ["high"] }],
          defaultModel: "gpt-next",
          routingAuthoritative: true,
        },
      },
    });
    await h.run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: { visual: opus, implement: { engine: "codex", model: "gpt-gone" } },
    });
    const outcomes = h.queue.getState().routingOutcomes as Record<string, RoutingOutcome>;
    for (const [index, finalVerified] of [true, true, false, null].entries()) {
      outcomes[`o${index}`] = {
        id: `o${index}`,
        projectId: "p",
        slot: "implement",
        profileId: "impl-codex-high",
        finalVerified,
        recordedAt: index,
      } as unknown as RoutingOutcome;
    }
    outcomes["other"] = {
      projectId: "other",
      slot: "implement",
      finalVerified: false,
      recordedAt: 9,
    } as unknown as RoutingOutcome;
    const before = h.project();
    const { isError, payload } = await h.callTool("get_routing_config");
    expect(isError).toBe(false);
    expect(payload).toMatchObject({
      routingPreset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      slotRouteOverrides: { visual: { ...opus, source: "user" } },
      recentOutcomes: { maxSamplesPerSlot: 50 },
    });
    const slots = payload["slots"] as RoutingSlotPreview[];
    expect(slots.map(({ slot }) => slot)).toEqual([...ALL_ROUTING_SLOTS]);
    expect(slots.find(({ slot }) => slot === "visual")?.resolved).toMatchObject(opus);
    const implement = slots.find(({ slot }) => slot === "implement");
    expect(implement?.skipped).toContainEqual(
      expect.objectContaining({ model: "gpt-gone", reason: "model_not_advertised" }),
    );
    expect(implement?.skipped).toContainEqual(
      expect.objectContaining({ engine: "grok", reason: "not_installed" }),
    );
    expect(payload["engines"]).toEqual([
      expect.objectContaining({ engine: "claude", installed: true, modelsFetched: false }),
      expect.objectContaining({
        engine: "codex",
        modelsFetched: true,
        routingAuthoritative: true,
        defaultModel: "gpt-next",
        models: [{ id: "gpt-next", label: "GPT Next", efforts: ["high"] }],
      }),
      expect.objectContaining({ engine: "antigravity", installed: null, modelsFetched: false }),
      expect.objectContaining({ engine: "grok", installed: false, models: [] }),
    ]);
    const summary = (payload["recentOutcomes"] as { slots: unknown[] }).slots;
    expect(summary).toContainEqual(
      expect.objectContaining({
        slot: "implement",
        sampleSize: 4,
        verdictCount: 3,
        verifiedCount: 2,
        passRate: 2 / 3,
        generations: [
          expect.objectContaining({ actualModel: null, sampleSize: 4, passRate: 2 / 3 }),
        ],
        omittedGenerations: 0,
      }),
    );
    expect(summary).toContainEqual(
      expect.objectContaining({ slot: "review", sampleSize: 0, passRate: null }),
    );
    expect(h.project()).toBe(before);
    expect(decisions(h)).toEqual([]);
  });

  it("Worker にはどちらのツールも許可しない", async () => {
    const h = await setup();
    const worker = (await h.spawn()).thread;
    const { token } = h.mcp.issueCapabilityToken({
      projectId: "p",
      threadId: String(worker?.id),
      role: "worker",
      trustLevel: "trusted",
      turnId: null,
    });
    for (const name of ["get_routing_config", "propose_routing_update"]) {
      const args = { source: "research", summary: "x", updates: [update("visual")] };
      const { isError, payload } = await h.callTool(name, args, token);
      expect(isError).toBe(true);
      expect(payload["message"]).toContain("not allowed for role");
    }
    // カタログを通り抜けたコマンドも状態機械で止める。
    const command = {
      type: "ProposeRoutingUpdateFromMcp",
      projectId: "p",
      decisionId: "direct",
      coordinatorThreadId: "coord",
      callerRole: "coordinator",
      trustLevel: "trusted",
      patch: { source: "research", summary: "x", updates: [update("visual")] },
    } as const;
    await expect(h.run({ ...command, callerRole: "worker" })).rejects.toThrow("coordinator");
    await expect(h.run({ ...command, coordinatorThreadId: "nobody" })).rejects.toThrow(
      "coordinator",
    );
    await expect(h.run({ ...command, trustLevel: "untrusted" })).rejects.toThrow("untrusted");
    expect(decisions(h)).toEqual([]);
  });

  it("untrusted ターンの提案を拒否し、読み取りは許可する", async () => {
    const h = await setup();
    const { token } = h.mcp.issueCapabilityToken({
      projectId: "p",
      threadId: "coord",
      role: "coordinator",
      trustLevel: "untrusted",
      turnId: "turn",
    });
    const args = { source: "user_request", summary: "x", updates: [update("visual")] };
    const result = await h.callTool("propose_routing_update", args, token);
    expect(result).toMatchObject({ isError: true, payload: { error: "FORBIDDEN" } });
    expect((await h.callTool("get_routing_config", {}, token)).isError).toBe(false);
    expect(decisions(h)).toEqual([]);
  });

  it("使えないエンジンやモデル、不正な入力、変更のない提案を拒否する", async () => {
    const h = await setup({
      installedEngines: { grok: false },
      advertisedModels: { codex: ["gpt-next", "gpt-mini"] },
    });
    await h.run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: { visual: opus },
    });
    const rejected = async (updates: unknown, extra: Record<string, unknown> = {}) => {
      const { isError, payload } = await propose(h, updates, extra);
      expect(isError).toBe(true);
      return payload;
    };
    expect((await rejected([update("explore", { engine: "grok" })]))["message"]).toContain(
      "not installed",
    );
    const missing = await rejected([
      update("implement"),
      update("implement_hard", { engine: "codex", model: "gpt-imaginary" }),
    ]);
    expect(missing).toMatchObject({
      slot: "implement_hard",
      model: "gpt-imaginary",
      availableModels: ["gpt-next", "gpt-mini"],
    });
    expect((await rejected([update("implement"), update("implement", null)]))["message"]).toContain(
      "duplicate slot",
    );
    await rejected([]);
    await rejected([update("review")], { summary: "x".repeat(501) });
    await rejected([update("review")], { summary: "a\u0000b" });
    await rejected([update("review")], { projectId: "other" });
    await rejected([{ slot: "review", engine: "claude" }]);
    await rejected([JSON.parse('{"slot":"review","target":{"engine":"claude","__proto__":{}}}')]);
    expect((await rejected([update("visual"), update("review", null)]))["message"]).toContain(
      "already matches",
    );
    expect(decisions(h)).toEqual([]);
    // 一覧の照合は大文字と小文字を区別しない。
    expect(
      (await propose(h, [update("implement", { engine: "codex", model: "GPT-Next" })])).isError,
    ).toBe(false);
  });

  it("3 スロットを 1 枚の Decision で承認し、次の Worker から使う", async () => {
    const h = await setup();
    const before = h.project();
    const slots = ["implement", "implement_hard", "visual"] as const;
    const { payload } = await propose(
      h,
      slots.map((slot) => update(slot)),
    );
    expect(payload).toMatchObject({
      status: "pending",
      updatesCount: 3,
      summary: "Opus を使う",
    });
    expect(h.project()).toBe(before);
    const [decision, ...rest] = decisions(h) as [Decision, ...Decision[]];
    expect(rest).toEqual([]);
    expect(decision).toMatchObject({
      id: payload["decisionId"],
      kind: "question",
      status: "pending",
      trustLevel: "trusted",
      riskLevel: "medium",
      recommendedOptionId: "apply",
      evidence: {
        summary: "Opus を使う",
        routingPatch: {
          source: "user_request",
          updates: slots.map((slot) => ({ slot, target: opus })),
        },
      },
    });
    expect(decision.options.map(({ id }) => id)).toEqual(["apply", "dismiss"]);
    // 再起動後に承認しても、変更案が失われていない。
    expect(h.db.readOrchestratorState().decisions[decision.id]?.evidence).toEqual(
      decision.evidence,
    );

    const result = await resolve(h, decision.id, "apply");
    expect(result.events.map(({ eventType }) => eventType)).toEqual([
      "DecisionResolved",
      "ProjectSettingsUpdated",
    ]);
    for (const slot of slots) {
      expect(h.project().slotRouteOverrides?.[slot]).toMatchObject({
        ...opus,
        source: "user",
        onUnavailable: "fallback",
      });
    }
    expect((await h.spawn()).thread).toMatchObject({
      preferredEngine: "claude",
      preferredModel: "claude-opus-5-6",
      preferredEffort: "high",
    });
    expect((await h.spawn(visualArgs)).thread?.preferredModel).toBe("claude-opus-5-6");
  });

  it("ID を省いた Fable の提案を承認すると、スロット別の組み込み ID を保存して使う", async () => {
    const h = await setup();
    const target = { engine: "claude", model: "fable", effort: "high" } as const;
    const { payload } = await propose(
      h,
      [update("implement", target), update("visual", target), update("review", target)],
      { source: "research", summary: "Fable を使う" },
    );
    await resolve(h, payload["decisionId"], "apply");
    const ids = {
      implement: "impl-claude-fable-high",
      visual: "visual-claude-fable-high",
      review: "review-claude-fable-high",
    };
    expect(h.project().slotProfileOverrides).toEqual(ids);
    const saved = h.db.readOrchestratorState().projects["p"];
    expect(saved?.slotProfileOverrides).toEqual(ids);
    for (const slot of ["implement", "visual", "review"] as const) {
      expect(saved?.slotRouteOverrides?.[slot]).toMatchObject({
        ...target,
        profileId: ids[slot],
        source: "research",
      });
    }
    expect((await h.spawn()).thread?.routing).toMatchObject({
      ...target,
      profileId: ids.implement,
    });
  });

  it("却下では設定を変えず、research の承認では由来を残して旧形式とも同期する", async () => {
    const h = await setup();
    await h.run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: { visual: opus },
    });
    const settings = h.project();
    const dismissed = await propose(h, [update("visual", null)]);
    const result = await resolve(h, dismissed.payload["decisionId"], "dismiss");
    expect(result.events.map(({ eventType }) => eventType)).toEqual(["DecisionResolved"]);
    expect(h.project()).toBe(settings);

    // target を省略した更新は固定の解除として扱う。
    const applied = await propose(
      h,
      [
        { slot: "visual" },
        update("implement", {
          profileId: "impl-claude-max",
          engine: "claude",
          model: null,
          effort: "max",
          onUnavailable: "strict",
          source: "user",
        }),
      ],
      { source: "research" },
    );
    await resolve(h, applied.payload["decisionId"], "apply");
    expect(h.project().slotRouteOverrides).toEqual({
      implement: expect.objectContaining({ source: "research", onUnavailable: "strict" }),
    });
    expect(h.project().slotProfileOverrides).toEqual({ implement: "impl-claude-max" });
  });

  it("同じスロットを含む古い提案だけを superseded にする", async () => {
    const h = await setup();
    const first = await propose(h, [update("implement"), update("visual")]);
    const other = await propose(h, [update("review")]);
    // 拒否された提案は、保留中の提案に影響しない。
    expect((await propose(h, [update("implement", null)])).isError).toBe(true);
    const status = () =>
      Object.fromEntries(decisions(h).map(({ id, status }) => [id, status] as const));
    const id = (result: typeof first) => String(result.payload["decisionId"]);
    expect(status()).toEqual({ [id(first)]: "pending", [id(other)]: "pending" });
    const next = await propose(h, [update("visual", codexCustom)]);
    expect(status()).toEqual({
      [id(first)]: "superseded",
      [id(other)]: "pending",
      [id(next)]: "pending",
    });
    await expect(resolve(h, id(first), "apply")).rejects.toThrow();
    expect(h.project().slotRouteOverrides).toBeUndefined();
  });

  const recommend = (h: Harness, id: string, slot: RoutingSlot = "implement") =>
    h.run({
      type: "RecordRoutingRecommendationDecision",
      projectId: "p",
      recommendation: {
        id,
        projectId: "p",
        slot,
        currentProfileId: "impl-codex-high",
        recommendedProfileId: "impl-claude-high",
        recommendedEngine: "claude",
        recommendedFamily: "anthropic",
        advantageScore: 0.2,
      } as unknown as RoutingRecommendation,
    });

  const userPins: [string, (h: Harness) => Promise<unknown>][] = [
    [
      "提案の承認",
      async (h) => {
        const { payload } = await propose(h, [update("implement")]);
        return resolve(h, payload["decisionId"], "apply");
      },
    ],
    [
      "Project Settings",
      (h) =>
        h.run({
          type: "UpdateProjectSettings",
          projectId: "p",
          slotRouteOverrides: { implement: opus },
        }),
    ],
    [
      "旧形式の Project Settings",
      (h) =>
        h.run({
          type: "UpdateProjectSettings",
          projectId: "p",
          slotProfileOverrides: { implement: "impl-codex-high" },
        }),
    ],
  ];
  it.each(userPins)("%sでユーザーが固定すると、先に出た推薦では上書きできない", async (_, pin) => {
    const h = await setup();
    await recommend(h, "same-slot");
    await recommend(h, "other-slot", "review");
    // 推薦の対象を sourceRefId だけに持つ Decision も同じ扱いにする。
    await h.run({
      type: "EscalateDecision",
      projectId: "p",
      decisionId: "ref-only",
      coordinatorThreadId: "coord",
      sourceRefId: "implement:impl-claude-high",
      question: "Switch?",
      options: [
        { id: "apply", label: "Apply", riskLevel: "low" },
        { id: "dismiss", label: "Dismiss", riskLevel: "low" },
      ],
      recommendedOptionId: "apply",
      blockedThreadIds: [String((await h.spawn()).payload["workerThreadId"])],
      reason: "routing_recommendation",
    });
    const find = (ref: string) => {
      const found = h.db
        .listDecisions({ projectId: "p" })
        .find(({ sourceRefId }) => sourceRefId === ref);
      if (!found) throw new Error(`${ref} not found`);
      return found;
    };
    const stale = [find("same-slot"), find("implement:impl-claude-high")];
    expect(stale.map(({ status }) => status)).toEqual(["pending", "pending"]);

    await pin(h);
    const pinned = h.project();
    expect(pinned.slotRouteOverrides?.implement?.source).toBe("user");
    for (const { id, sourceRefId } of stale) {
      expect(find(String(sourceRefId)).status).toBe("superseded");
      expect(h.queue.getState().decisions[id]?.status).toBe("superseded");
      await expect(resolve(h, id, "apply")).rejects.toThrow();
    }
    expect(h.project()).toBe(pinned);
    expect(find("other-slot").status).toBe("pending");
  });

  it("ユーザー以外の固定では推薦を残し、固定より前から残る推薦の適用は拒否する", async () => {
    const h = await setup();
    const { events } = await recommend(h, "kept");
    const id = events[0]?.aggregateId;
    const research = await propose(h, [update("implement")], { source: "research" });
    await resolve(h, research.payload["decisionId"], "apply");
    expect(h.queue.getState().decisions[String(id)]?.status).toBe("pending");

    // 無効化の仕組みが入る前に保存された状態を再現する。
    const pin = h.project().slotRouteOverrides?.implement as { source: SlotOverrideSource };
    pin.source = "user";
    await expect(resolve(h, id, "apply")).rejects.toThrow("pinned by the user");
    expect(h.project().slotRouteOverrides?.implement?.source).toBe("user");
    expect((await resolve(h, id, "dismiss")).events.map(({ eventType }) => eventType)).toEqual([
      "DecisionResolved",
    ]);
  });

  it("一括適用しても、経路が同じスロットの組み込み profileId と旧形式の写しを保つ", async () => {
    const h = await setup();
    const max: SlotRouteOverrideInput = { engine: "claude", effort: "max" };
    await h.run({
      type: "UpdateProjectSettings",
      projectId: "p",
      slotRouteOverrides: {
        implement: { ...max, profileId: "impl-claude-max", source: "research" },
      },
    });
    const before = h.project().slotRouteOverrides?.implement;
    expect(before?.profileId).toBe("impl-claude-max");

    const same = await propose(h, [update("implement", max), update("visual")], {
      source: "research",
    });
    await resolve(h, same.payload["decisionId"], "apply");
    expect(h.project().slotRouteOverrides?.implement).toEqual(before);
    expect(h.project().slotRouteOverrides?.visual).toMatchObject(opus);
    expect(h.project().slotProfileOverrides).toEqual({ implement: "impl-claude-max" });

    // 由来と動作だけが変わる場合も custom: にはならない。
    const strict = await propose(h, [update("implement", { ...max, onUnavailable: "strict" })]);
    await resolve(h, strict.payload["decisionId"], "apply");
    expect(h.project().slotRouteOverrides?.implement).toMatchObject({
      profileId: "impl-claude-max",
      source: "user",
      onUnavailable: "strict",
    });
    expect(h.project().slotProfileOverrides).toEqual({ implement: "impl-claude-max" });
  });

  it("推薦の計算後にユーザーが固定したスロットには承認カードを作らない", async () => {
    const h = await setup();
    const pin = (source: SlotOverrideSource) =>
      h.run({
        type: "UpdateProjectSettings",
        projectId: "p",
        slotRouteOverrides: { implement: { ...opus, source } },
      });
    await pin("user");
    expect((await recommend(h, "first")).events).toEqual([]);
    await pin("research");
    expect((await recommend(h, "second")).events).toHaveLength(1);
  });
});

describe("role: chore の Worker", () => {
  it("書き込み可能な chore スロットで起動し、高リスクのパスでも昇格しない", async () => {
    const { spawn } = await setup();
    const { isError, payload, thread } = await spawn({
      role: "chore",
      targetPaths: ["db/migrations/1.sql"],
    });
    expect(isError).toBe(false);
    expect(payload).toMatchObject({ readOnly: false, routing: { slot: "chore" } });
    expect(thread?.readOnly).not.toBe(true);
    expect(thread).toMatchObject({
      preferredEngine: "grok",
      preferredEffort: "low",
      routing: { slot: "chore", slotReason: "role:chore", profileId: "chore-grok-fast" },
    });
    const invalid = await spawn({
      role: "chore",
      workClass: "high_repair_cost",
      workClassReason: "x",
    });
    expect(invalid.isError).toBe(true);
    expect(JSON.stringify(invalid.payload)).toContain('only valid when role=\\"implement\\"');
    expect((await spawn({ role: "errand" })).isError).toBe(true);
  });

  it("提案の承認で固定でき、fallback と strict、設定の表示に反映する", async () => {
    const h = await setup({ installedEngines: { claude: false, grok: true, codex: true } });
    const pin = (onUnavailable: "fallback" | "strict") =>
      h.run({
        type: "UpdateProjectSettings",
        projectId: "p",
        slotRouteOverrides: { chore: { ...opus, onUnavailable } },
      });
    const proposed = await h.callTool("propose_routing_update", {
      source: "user_request",
      summary: "軽作業は Codex で行う",
      updates: [{ slot: "chore", target: codexCustom }],
    });
    expect(proposed.isError).toBe(false);
    await h.run({
      type: "ResolveDecision",
      projectId: "p",
      decisionId: String(proposed.payload["decisionId"]),
      optionId: "apply",
    });
    expect((await h.spawn({ role: "chore" })).thread?.preferredModel).toBe("gpt-next");
    expect((await h.spawn({ role: "explore" })).thread?.routing?.profileId).toBe(
      "explore-grok-fast",
    );
    const config = await h.callTool("get_routing_config");
    expect(
      (config.payload["slots"] as RoutingSlotPreview[]).find(({ slot }) => slot === "chore"),
    ).toMatchObject({ resolved: { model: "gpt-next" }, pinned: { source: "user" } });

    await pin("fallback");
    expect((await h.spawn({ role: "chore" })).thread?.routing).toMatchObject({
      slot: "chore",
      profileId: "chore-grok-fast",
      skipped: [{ reason: "not_installed" }, { reason: "not_installed" }],
    });
    await pin("strict");
    expect(await h.spawn({ role: "chore" })).toMatchObject({
      isError: true,
      payload: { error: "NO_ROUTE" },
    });
  });
});

describe("実際に動いたモデルごとの実績", () => {
  type Harness = Awaited<ReturnType<typeof setup>>;

  async function withWorker(route?: SlotRouteOverrideInput) {
    const h = await setup();
    await h.run({
      type: "UpdateRepositoryVerificationSpec",
      projectId: "p",
      repoId: "r",
      commands: [
        { id: "test", label: "test", executable: "true", args: [], networkMode: "loopback" },
      ],
    });
    if (route)
      await h.run({
        type: "UpdateProjectSettings",
        projectId: "p",
        slotRouteOverrides: { implement: route },
      });
    const worker = String((await h.spawn()).thread?.id);
    await h.run({
      type: "CreateThread",
      projectId: "p",
      threadId: "reviewer",
      repoId: "r",
      role: "worker",
      origin: "spawned",
      title: "Reviewer",
      preferredEngine: "codex",
    });
    return { h, worker };
  }

  /** 返信とターンを完了させ、始まった検証の ID を返す。 */
  async function complete(h: Harness, worker: string, models: readonly (string | null)[]) {
    const scope = { projectId: "p", threadId: worker };
    let turn = Object.values(h.queue.getState().turns).find(
      ({ threadId, status: current }) => threadId === worker && current === "requested",
    )?.id;
    if (!turn) {
      turn = `turn-${worker}-${Object.keys(h.queue.getState().turns).length}`;
      await h.run({
        type: "SendPrompt",
        ...scope,
        turnId: turn,
        userMessageId: `${turn}-user`,
        text: "続けて",
      });
    }
    await h.run({ type: "DispatchTurn", ...scope, turnId: turn, engineSessionId: null });
    for (const [index, model] of models.entries()) {
      const message = { ...scope, turnId: turn, messageId: `${turn}-${index}` };
      await h.run({ type: "StartMessage", ...message, role: "assistant" });
      await h.run({ type: "CompleteMessage", ...message, text: "done", model });
    }
    const completed = await h.run({
      type: "CompleteTurn",
      ...scope,
      turnId: turn,
      endCheckpointRef: `refs/anyprojects/checkpoints/${worker}/${turn}`,
    });
    const queued = completed.events.find(({ eventType }) => eventType === "VerificationQueued");
    if (queued?.eventType !== "VerificationQueued") throw new Error("検証が始まっていない");
    return queued.payload.run.id;
  }

  async function record(
    h: Harness,
    worker: string,
    runId: string,
    status: "passed" | "failed" = "passed",
  ) {
    await h.run({
      type: "RecordVerificationResult",
      projectId: "p",
      threadId: worker,
      repoId: "r",
      runId,
      status,
      baseRef: "refs/heads/main",
      baseSha: "base",
      headTreeHash: "head",
      mergedTreeHash: "tree",
      sandboxMode: "os_sandbox",
    });
    return `ro:${runId}`;
  }

  const verify = async (
    h: Harness,
    worker: string,
    models: readonly (string | null)[],
    status: "passed" | "failed" = "passed",
  ) => record(h, worker, await complete(h, worker, models), status);

  const review = (
    h: Harness,
    worker: string,
    verdictId: string,
    verdict: "approve" | "request_changes" | "comment",
    targetTreeHash = "tree",
  ) =>
    h.run({
      type: "RecordReviewVerdict",
      projectId: "p",
      verdictId,
      reviewerThreadId: "reviewer",
      targetThreadId: worker,
      targetTreeHash,
      verdict,
      independence: "independent",
      reviewerFamily: "anthropic",
      summary: verdict,
      findings: [],
    });
  const outcome = (h: Harness, id: string) => {
    const live = h.queue.getState().routingOutcomes[id];
    // メモリと、再起動後に読む DB の内容が常に一致する。
    expect(h.db.readOrchestratorState().routingOutcomes[id]).toEqual(live);
    return live;
  };

  it("最新の返信で使われたモデルを、設定上のモデルより優先して記録する", async () => {
    const { h, worker } = await withWorker({ ...opus, model: "claude-pinned" });
    const id = await verify(h, worker, ["claude-sonnet-4-5", "claude-opus-5-6"]);
    expect(outcome(h, id)).toMatchObject({
      slot: "implement",
      engine: "claude",
      actualModel: "claude-opus-5-6",
      actualEffort: "high",
      reviewRejectCount: 0,
    });
  });

  it("返信からモデルがわからなければ設定値を使い、設定もなければ null にする", async () => {
    const pinned = await withWorker(opus);
    // 最新の返信で不明なら、それ以前の返信のモデルは使わない。
    const id = await verify(pinned.h, pinned.worker, ["claude-sonnet-4-5", null]);
    expect(outcome(pinned.h, id)).toMatchObject({ actualModel: "claude-opus-5-6" });
    const preset = await withWorker();
    const presetId = await verify(preset.h, preset.worker, []);
    expect(outcome(preset.h, presetId)).toMatchObject({ actualModel: null, actualEffort: "high" });
  });

  it("エンジンを切り替えた後は、旧エンジンのモデルと effort を新エンジンの実績に記録しない", async () => {
    const { h, worker } = await withWorker(opus);
    await verify(h, worker, ["claude-opus-5-6"]);
    await h.run({ type: "SwitchEngine", projectId: "p", threadId: worker, engine: "codex" });
    const unknown = await verify(h, worker, [null]);
    expect(outcome(h, unknown)).toMatchObject({
      engine: "codex",
      family: "openai",
      actualModel: null,
      actualEffort: null,
    });
    const resolved = await verify(h, worker, ["gpt-6"]);
    expect(outcome(h, resolved)).toMatchObject({ engine: "codex", actualModel: "gpt-6" });
  });

  it.each(["codex", "antigravity"] as const)(
    "検証中に %s へ切り替えても、実際に動いた Claude の実績として記録する",
    async (engine) => {
      const { h, worker } = await withWorker(opus);
      const turnOf = (runId: string) => h.queue.getState().verificationRuns[runId]?.turnId ?? "";
      const switchTo = (next: EngineId, model: string | null = null) =>
        h.run({
          type: "SwitchEngine",
          projectId: "p",
          threadId: worker,
          engine: next,
          model,
          effort: "low",
        });
      const claude = { engine: "claude", family: "anthropic", actualEffort: "high" };

      const replied = await complete(h, worker, ["claude-sonnet-4-5"]);
      await switchTo(engine);
      expect(outcome(h, await record(h, worker, replied))).toMatchObject({
        ...claude,
        actualModel: "claude-sonnet-4-5",
      });
      const route = { executionEngine: "claude", executionModel: "claude-opus-5-6" };
      expect(h.queue.getState().turns[turnOf(replied)]).toMatchObject(route);

      // 返信からモデルがわからない場合も、切り替え先ではなく起動時のモデルを使う。
      await switchTo("claude", "claude-opus-5-6");
      const unknown = await complete(h, worker, [null]);
      await switchTo(engine, "next-model");
      expect(outcome(h, await record(h, worker, unknown))).toMatchObject({
        ...claude,
        actualModel: "claude-opus-5-6",
        actualEffort: "low",
      });

      // 切り替えた後のターンは、切り替え先の実績になる。
      const next = await verify(h, worker, [null]);
      expect(outcome(h, next)).toMatchObject({ engine, actualModel: "next-model" });
    },
  );

  it("検証中に Antigravity から切り替えても、Antigravity で動いた他社モデルを記録する", async () => {
    const { h, worker } = await withWorker({ engine: "antigravity", model: "gemini-3-pro" });
    const runId = await complete(h, worker, ["claude-opus-5-6"]);
    await h.run({ type: "SwitchEngine", projectId: "p", threadId: worker, engine: "codex" });
    expect(outcome(h, await record(h, worker, runId))).toMatchObject({
      engine: "antigravity",
      family: "anthropic",
      actualModel: "claude-opus-5-6",
    });
  });

  it("ターンの経路は作成時に記録し、起動時の値で確定して DB にも残す", async () => {
    const { h, worker } = await withWorker(opus);
    const find = () => {
      const live = Object.values(h.queue.getState().turns).find(
        ({ threadId }) => threadId === worker,
      );
      if (!live) throw new Error("ターンがない");
      expect(h.db.readOrchestratorState().turns[live.id]).toEqual(live);
      return live;
    };
    expect(find()).toMatchObject({
      status: "requested",
      executionEngine: "claude",
      executionModel: "claude-opus-5-6",
      executionEffort: "high",
    });
    const scope = { projectId: "p", threadId: worker };
    await h.run({ type: "SwitchEngine", ...scope, engine: "codex" });
    expect(find().executionEngine).toBe("claude");
    const dispatched = {
      executionEngine: "antigravity",
      executionModel: "gemini-3-pro",
      executionEffort: null,
    } as const;
    await h.run({
      type: "DispatchTurn",
      ...scope,
      turnId: find().id,
      engineSessionId: null,
      ...dispatched,
    });
    expect(find()).toMatchObject({ status: "dispatched", ...dispatched });

    // 経路を指定しない起動では、起動時点の設定を記録する。
    const other = await withWorker(opus);
    const switched = { projectId: "p", threadId: other.worker, engine: "codex" } as const;
    await other.h.run({ type: "SwitchEngine", ...switched, model: "gpt-6" });
    const id = await verify(other.h, other.worker, [null]);
    expect(outcome(other.h, id)).toMatchObject({ engine: "codex", actualModel: "gpt-6" });
  });

  describe("推薦の根拠にした世代の交代", () => {
    const codexModel = "gpt-5";
    const claudeModel = "claude-sonnet-4-5";

    /** Claude への切り替えを勧める承認カードが出た状態を、実際の検証結果から作る。 */
    async function withRecommendation() {
      const { h } = await withWorker();
      const spawn = async (profile: string) => String((await h.spawn({ profile })).thread?.id);
      for (let index = 0; index < 3; index += 1) {
        await verify(h, await spawn("impl-codex-high"), [codexModel], "failed");
        await verify(h, await spawn("impl-claude-high"), [claudeModel]);
      }
      const compute = () =>
        computeSlotRoutingRecommendations({
          projectId: "p",
          currentPolicy: buildPresetPolicy("balanced", "codex"),
          outcomes: Object.values(h.queue.getState().routingOutcomes),
          now: Date.now(),
        });
      const [recommendation] = compute();
      if (!recommendation) throw new Error("推薦が出ていない");
      expect(recommendation).toMatchObject({
        currentProfileId: "impl-codex-high",
        currentActualModel: codexModel,
        recommendedProfileId: "impl-claude-high",
        recommendedActualModel: claudeModel,
      });
      const send = (value: RoutingRecommendation) =>
        h.run({
          type: "RecordRoutingRecommendationDecision",
          projectId: "p",
          recommendation: value,
        });
      const id = String((await send(recommendation)).events[0]?.aggregateId);
      const card = () => {
        const live = h.queue.getState().decisions[id];
        expect(h.db.readOrchestratorState().decisions[id]?.status).toBe(live?.status);
        return live as Decision;
      };
      const resolve = (optionId: "apply" | "dismiss") =>
        h.run({ type: "ResolveDecision", projectId: "p", decisionId: id, optionId });
      expect(card().status).toBe("pending");
      return { h, spawn, recommendation, send, card, resolve };
    }

    it.each([
      ["候補", "impl-claude-high", "claude-opus-5-6"],
      ["現行", "impl-codex-high", "gpt-6"],
    ])(
      "%sのプロファイルのモデルが変わると、旧世代の推薦を無効にする",
      async (_, profile, model) => {
        const { h, spawn, recommendation, send, card, resolve } = await withRecommendation();
        const worker = await spawn(profile);
        const runId = await complete(h, worker, [model]);
        expect(card().status).toBe("pending");
        await record(h, worker, runId);
        expect(card().status).toBe("superseded");
        await expect(resolve("apply")).rejects.toThrow();
        expect(h.project().slotRouteOverrides).toBeUndefined();
        // 世代が変わる前に計算した推薦は、後から届いてもカードにしない。
        expect((await send({ ...recommendation, id: "late" })).events).toEqual([]);

        // 無効化の仕組みが入る前から残るカードも適用できず、却下だけできる。
        Object.assign(card(), { status: "pending", reason: "routing_recommendation" });
        await expect(resolve("apply")).rejects.toMatchObject({ code: "INVALID_STATE" });
        expect(h.project().slotRouteOverrides).toBeUndefined();
        expect((await resolve("dismiss")).events.map(({ eventType }) => eventType)).toEqual([
          "DecisionResolved",
        ]);
      },
    );

    it("同じ世代の実績や、別エンジンへ引き継いだ実績では推薦を残し、適用できる", async () => {
      const { h, spawn, card, resolve } = await withRecommendation();
      await verify(h, await spawn("impl-claude-high"), [claudeModel]);
      const handedOver = await spawn("impl-claude-high");
      await h.run({
        type: "SwitchEngine",
        projectId: "p",
        threadId: handedOver,
        engine: "antigravity",
      });
      const id = await verify(h, handedOver, ["claude-opus-5-6"]);
      expect(outcome(h, id)).toMatchObject({
        profileId: "impl-claude-high",
        engine: "antigravity",
      });
      expect(card().status).toBe("pending");
      await resolve("apply");
      expect(h.project().slotRouteOverrides?.implement?.profileId).toBe("impl-claude-high");
    });
  });

  describe("buildRoutingOutcomeForRun", () => {
    /**
     * Claude に固定した Worker の実績を、返信と設定だけを変えて組み立てる。
     * ターンに経路の記録がない旧形式の状態を使う。
     */
    async function builder() {
      const { h, worker } = await withWorker(opus);
      const id = (await verify(h, worker, [])).slice("ro:".length);
      const state = h.queue.getState();
      const thread = state.threads[worker];
      const run = state.verificationRuns[id];
      if (!thread || !run?.turnId) throw new Error("検証結果がない");
      const reply = (
        messageId: string,
        model: string | null,
        ordinal: number,
        extra: Partial<MessageItem> = {},
      ): MessageItem => ({
        kind: "message",
        id: messageId,
        threadId: worker,
        turnId: run.turnId ?? "",
        role: "assistant",
        status: "complete",
        text: "",
        ordinal,
        model,
        ...extra,
      });
      const build = (
        replies: readonly MessageItem[],
        threadPatch: Partial<typeof thread> = {},
        turnId: string | null = run.turnId,
      ) =>
        buildRoutingOutcomeForRun(
          {
            ...state,
            turns: {},
            messages: Object.fromEntries(replies.map((item) => [item.id, item])),
          },
          { ...thread, ...threadPatch },
          { ...run, turnId },
          0,
          1,
        );
      return { reply, build };
    }

    it("検証対象のターンの返信だけを見て、ターンが不明ならスレッドの最新の返信を見る", async () => {
      const { reply, build } = await builder();
      const replies = [
        reply("before", "claude-haiku-4-5", 1, { turnId: "before" }),
        reply("target", "claude-sonnet-4-5", 2),
        reply("streaming", "claude-haiku-4-5", 3, { status: "streaming" }),
        reply("after", "claude-opus-4-1", 4, { turnId: "after" }),
      ];
      expect(build(replies)?.actualModel).toBe("claude-sonnet-4-5");
      expect(build(replies, {}, null)?.actualModel).toBe("claude-opus-4-1");
      // 対象ターンに返信がなければ、ほかのターンではなく設定値を使う。
      expect(build(replies.filter(({ id }) => id !== "target"))?.actualModel).toBe(
        "claude-opus-5-6",
      );
    });

    it("並び順が同じ返信は、渡された順によらず ID で選ぶ", async () => {
      const { reply, build } = await builder();
      const replies = [reply("a", "claude-haiku-4-5", 1), reply("b", "claude-sonnet-4-5", 1)];
      expect(build(replies)?.actualModel).toBe("claude-sonnet-4-5");
      expect(build([...replies].reverse())?.actualModel).toBe("claude-sonnet-4-5");
    });

    it("Routing に旧エンジンの指定が残っていても、現在のエンジンの設定だけを使う", async () => {
      const { reply, build } = await builder();
      const switched = {
        preferredEngine: "codex",
        preferredModel: null,
        preferredEffort: null,
      } as const;
      const codex = { engine: "codex", family: "openai" };
      expect(build([reply("a", null, 1)], switched)).toMatchObject({
        ...codex,
        actualModel: null,
        actualEffort: null,
      });
      expect(
        build([], { ...switched, preferredModel: "gpt-next", preferredEffort: "low" }),
      ).toMatchObject({ ...codex, actualModel: "gpt-next", actualEffort: "low" });
      expect(build([reply("a", "gpt-6", 1)], switched)).toMatchObject({
        ...codex,
        actualModel: "gpt-6",
      });
      // 旧エンジンの返信が対象ターンに残っていても採用しない。
      expect(build([reply("a", "claude-opus-5-6", 1)], switched)?.actualModel).toBeNull();
    });

    it("実行エンジンと系統が合わないモデルを採用しない", async () => {
      const { reply, build } = await builder();
      for (const model of ["gpt-6", "grok-4", "gemini-3-pro"])
        expect(build([reply("a", model, 1)])?.actualModel).toBe("claude-opus-5-6");
      expect(build([reply("a", "custom-model", 1)])?.actualModel).toBe("custom-model");
    });

    it("Antigravity では他社のモデルもそのまま記録し、family を実際のモデルに合わせる", async () => {
      const { reply, build } = await builder();
      const { h, worker } = await withWorker({
        engine: "antigravity",
        model: "gemini-3-pro",
        effort: "high",
      });
      const thread = h.queue.getState().threads[worker];
      if (!thread?.routing) throw new Error("Routing がない");
      const { routing, preferredEngine, preferredModel, preferredEffort } = thread;
      const antigravity = { routing, preferredEngine, preferredModel, preferredEffort };
      expect(routing).toMatchObject({ engine: "antigravity", family: "google" });
      for (const [model, family] of [
        ["claude-opus-5-6", "anthropic"],
        ["gpt-6", "openai"],
        ["gemini-3-flash", "google"],
      ] as const)
        expect(build([reply("a", model, 1)], antigravity)).toMatchObject({
          engine: "antigravity",
          actualModel: model,
          family,
        });
      // 返信からわからなければ、指定モデルとその系統を記録する。
      expect(build([reply("a", null, 1)], antigravity)).toMatchObject({
        actualModel: "gemini-3-pro",
        family: "google",
      });
      // どこにもモデルがなければ、エンジンの系統を使う。
      expect(
        build([], { ...antigravity, routing: { ...routing, model: null }, preferredModel: null }),
      ).toMatchObject({ actualModel: null, family: "google" });
    });
  });

  it("検証前と検証後の request_changes を数え、最新の実績だけを更新する", async () => {
    const { h, worker } = await withWorker();
    await review(h, worker, "early", "request_changes");
    const first = await verify(h, worker, ["gpt-5"]);
    expect(outcome(h, first)?.reviewRejectCount).toBe(1);

    await review(h, worker, "approve", "approve", "fixed");
    await review(h, worker, "comment", "comment");
    const before = outcome(h, first);
    await review(h, worker, "late", "request_changes", "next");
    expect(outcome(h, first)).toEqual({ ...before, reviewRejectCount: 2 });
    const second = await verify(h, worker, ["gpt-6"]);
    await review(h, worker, "again", "request_changes", "another");
    expect(outcome(h, second)?.reviewRejectCount).toBe(3);
    expect(outcome(h, first)?.reviewRejectCount).toBe(2);
  });
  it("同一ツリーの再差し戻しは件数を増やさず最終判定を更新する", async () => {
    const { h, worker } = await withWorker();
    await review(h, worker, "reject", "request_changes");
    await review(h, worker, "ok", "approve");
    await review(h, worker, "again", "request_changes");
    expect(outcome(h, `ro:review:${worker}:1`)).toMatchObject({
      finalReviewVerdict: "request_changes",
      reviewRejectCount: 1,
    });
  });
  it("検証なしでもレビュー開始時に固定したターンを使う", async () => {
    const { h, worker } = await withWorker();
    const runId = await complete(h, worker, ["gpt-5"]);
    await complete(h, worker, ["gpt-6"]);
    await review(h, worker, "pin", "approve", "snapshot");
    const state = h.queue.getState();
    const author = state.threads[worker],
      reviewer = state.threads["reviewer"],
      verdict = state.reviewVerdicts["pin"],
      turnId = state.verificationRuns[runId]?.turnId;
    if (!author?.routing || !reviewer || !verdict || !turnId)
      throw new Error("レビューの準備に失敗");
    const pinned = {
      ...reviewer,
      routing: {
        ...author.routing,
        reviewOfThreadId: worker,
        reviewTargetTreeHash: "snapshot",
        reviewTargetTurnId: turnId,
      },
    };
    expect(
      buildReviewOutcome(
        { ...state, threads: { ...state.threads, reviewer: pinned }, verificationRuns: {} },
        author,
        verdict,
        undefined,
      ),
    ).toMatchObject({ actualModel: "gpt-5", reviewCycle: { turnId } });
  });
  it("次のターン後に到着した承認を対象ツリーのモデルとサイクルに帰属させる", async () => {
    const { h, worker } = await withWorker();
    const first = await verify(h, worker, ["gpt-5"]);
    const second = await complete(h, worker, ["gpt-6"]);
    await review(h, worker, "first", "approve", "head");
    await review(h, worker, "second", "approve", "next");
    const runs = h.queue.getState().verificationRuns;
    expect(outcome(h, `ro:review:${worker}:1`)).toMatchObject({
      actualModel: "gpt-5",
      reviewCycle: { turnId: runs[first.slice(3)]?.turnId },
    });
    expect(outcome(h, `ro:review:${worker}:2`)).toMatchObject({
      actualModel: "gpt-6",
      reviewCycle: { turnId: runs[second]?.turnId },
    });
  });
  it("レビューだけの差し戻しと修正を同一サイクルに保存し検証率には含めない", async () => {
    const { h, worker } = await withWorker();
    await review(h, worker, "early", "request_changes");
    await review(h, worker, "duplicate", "request_changes");
    await review(h, worker, "fixed", "approve", "fixed");
    const id = `ro:review:${worker}:1`;
    expect(outcome(h, id)).toMatchObject({
      source: "review",
      firstPassVerified: null,
      finalVerified: null,
      firstPassReviewed: false,
      finalReviewVerdict: "approve",
      reviewRejectCount: 1,
      repairAttempts: 1,
      targetTreeHash: "fixed",
    });
    expect(h.db.listRoutingOutcomes("p")).toHaveLength(1);
    const { payload } = await h.callTool("get_routing_config");
    const { slots } = payload["recentOutcomes"] as { slots: { slot: string }[] };
    expect(slots.find((s) => s.slot === "implement")).toMatchObject({
      sampleSize: 0,
      passRate: null,
    });
    await verify(h, worker, ["gpt-5"]);
    await verify(h, worker, ["gpt-6"]);
    await review(h, worker, "same", "approve", "fixed");
    expect(outcome(h, `ro:review:${worker}:2`)).toBeUndefined();
    await review(h, worker, "next", "approve", "next");
    expect(outcome(h, `ro:review:${worker}:2`)).toMatchObject({
      firstPassReviewed: true,
      reviewRejectCount: 0,
      repairAttempts: 0,
    });
  });

  it("get_routing_config がモデルごとの内訳を返す", async () => {
    const { h, worker } = await withWorker();
    await verify(h, worker, ["gpt-5"], "failed");
    await verify(h, worker, ["gpt-6"]);
    await review(h, worker, "late", "request_changes");
    const { payload } = await h.callTool("get_routing_config");
    const { slots } = payload["recentOutcomes"] as { slots: { slot: string }[] };
    expect(slots.find(({ slot }) => slot === "implement")).toMatchObject({
      sampleSize: 2,
      passRate: 0.5,
      generations: expect.arrayContaining([
        expect.objectContaining({
          engine: "codex",
          actualModel: "gpt-5",
          actualEffort: "high",
          passRate: 0,
          avgReviewRejects: 0,
        }),
        expect.objectContaining({
          profileId: "impl-codex-high",
          actualModel: "gpt-6",
          isCurrentGeneration: true,
          passRate: 1,
          firstPassRate: 0,
          cleanReviewRate: 0,
          avgReviewRejects: 1,
        }),
      ]),
    });
  });

  it("経路のない旧形式の TurnRequested と TurnDispatched を、不明のまま読み込む", async () => {
    const { h, worker } = await withWorker(opus);
    const [live] = Object.values(h.queue.getState().turns).filter(
      ({ threadId }) => threadId === worker,
    );
    if (!live) throw new Error("ターンがない");
    const {
      executionEngine: _engine,
      executionModel: _model,
      executionEffort: _effort,
      ...legacy
    } = live;
    const base = {
      projectId: "p",
      repoId: "r",
      aggregateKind: "turn",
      eventVersion: 1,
      commandId: "legacy",
      createdAt: 1,
    } as const;
    const dispatched = (turnId: string) =>
      ({
        ...base,
        eventId: `dispatched-${turnId}`,
        aggregateId: turnId,
        eventType: "TurnDispatched",
        payload: {
          turnId,
          threadId: worker,
          engineSessionId: null,
          startCheckpointRef: null,
          preambleBlobSha256: null,
        },
      }) as const;
    new EventSink(h.db).commit({
      commandId: "legacy",
      commandType: "DispatchTurn",
      projectId: "p",
      events: [
        {
          ...base,
          eventId: "requested",
          aggregateId: "old-turn",
          eventType: "TurnRequested",
          payload: { turn: { ...legacy, id: "old-turn" } },
        },
        dispatched("old-turn"),
        dispatched(live.id),
      ],
      outboxEffects: [],
      now: 1,
    });
    const { turns } = h.db.readOrchestratorState();
    expect(turns["old-turn"]).toEqual({ ...legacy, id: "old-turn", status: "dispatched" });
    // 作成時の記録は、経路のない起動イベントで消さない。
    expect(turns[live.id]).toEqual({ ...live, status: "dispatched" });
  });

  it("v23 の DB に実績とターンの列を追加し、既存の行と旧形式のイベントを既定値で読む", async () => {
    const { h, worker } = await withWorker();
    const id = await verify(h, worker, ["gpt-5"]);
    const recorded = outcome(h, id) as RoutingOutcome;
    const turnId = h.queue.getState().verificationRuns[id.slice("ro:".length)]?.turnId ?? "";
    const {
      executionEngine: _engine,
      executionModel: _executionModel,
      executionEffort: _executionEffort,
      ...legacyTurn
    } = h.queue.getState().turns[turnId] as Turn;
    h.db.writer.exec(`
      ALTER TABLE turns DROP COLUMN execution_engine;
      ALTER TABLE turns DROP COLUMN execution_model;
      ALTER TABLE turns DROP COLUMN execution_effort;
      ALTER TABLE routing_outcomes DROP COLUMN actual_model;
      ALTER TABLE routing_outcomes DROP COLUMN actual_effort;
      ALTER TABLE routing_outcomes DROP COLUMN review_reject_count;
      PRAGMA user_version = 23;
    `);
    h.close();
    const defaults = { actualModel: null, actualEffort: null, reviewRejectCount: 0 };
    const {
      actualModel: _model,
      actualEffort: _effort,
      reviewRejectCount: _count,
      ...legacy
    } = recorded;
    const open = (inspect: (db: MainDb) => void) => {
      const db = new MainDb(h.path);
      try {
        expect(db.writer.pragma("user_version", { simple: true })).toBe(28);
        inspect(db);
      } finally {
        db.close();
      }
    };
    open((db) => {
      expect(db.listRoutingOutcomes("p")).toEqual([{ ...legacy, ...defaults }]);
      expect(db.readOrchestratorState().turns[turnId]).toEqual(legacyTurn);
    });
    // 途中まで追加された DB からでも、記録済みの値を残して移行を終える。
    open((db) =>
      db.writer.exec(`
        UPDATE routing_outcomes SET actual_model = 'gpt-5';
        ALTER TABLE routing_outcomes DROP COLUMN review_reject_count;
        UPDATE turns SET execution_engine = 'codex' WHERE id = '${turnId}';
        ALTER TABLE turns DROP COLUMN execution_effort;
        PRAGMA user_version = 23;
      `),
    );
    open((db) => {
      expect(db.listRoutingOutcomes("p")).toEqual([
        { ...legacy, ...defaults, actualModel: "gpt-5" },
      ]);
      const partial = { executionEngine: "codex", executionModel: null, executionEffort: null };
      expect(db.readOrchestratorState().turns[turnId]).toEqual({ ...legacyTurn, ...partial });
      const commit = (eventId: string, value: RoutingOutcome) =>
        new EventSink(db).commit({
          commandId: eventId,
          commandType: "RecordVerificationResult",
          projectId: "p",
          events: [
            {
              eventId,
              projectId: "p",
              repoId: "r",
              aggregateKind: "verification",
              aggregateId: value.id,
              eventType: "RoutingOutcomeRecorded",
              eventVersion: 1,
              commandId: eventId,
              createdAt: 1,
              payload: { outcome: value },
            },
          ],
          outboxEffects: [],
          now: 1,
        });
      commit("legacy", { ...legacy, id: "old-event" });
      commit("update", { ...recorded, reviewRejectCount: 2 });
      // 更新しても行の並びは変わらない。
      expect(db.listRoutingOutcomes("p")).toEqual([
        { ...recorded, reviewRejectCount: 2 },
        { ...legacy, ...defaults, id: "old-event" },
      ]);
    });
  });
});
