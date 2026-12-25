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
  type ModelCatalog,
  type Project,
  type RoutingOutcome,
  type RoutingRecommendation,
  type RoutingSlot,
  type RoutingSlotPreview,
  type SlotOverrideSource,
  type SlotRouteOverrideInput,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { GitWorktreeService } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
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
    const visual = await spawn(visualArgs);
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
        expect(next.writer.pragma("user_version", { simple: true })).toBe(23);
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
    expect(summary).toContainEqual({
      slot: "implement",
      sampleSize: 4,
      verdictCount: 3,
      verifiedCount: 2,
      passRate: 2 / 3,
    });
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
