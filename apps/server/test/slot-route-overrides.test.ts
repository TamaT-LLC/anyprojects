import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AdvertisedModels,
  buildPresetPolicy,
  type Command,
  type EngineId,
  type Project,
  type RoutingOutcome,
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
  const spawn = async (args: Record<string, unknown> = {}) => {
    request += 1;
    const response = await mcp.handleRequest({
      id: request,
      token,
      method: "tools/call",
      params: {
        name: "spawn_worker",
        arguments: { taskTitle: `Task ${request}`, prompt: "work", role: "implement", ...args },
      },
    });
    const result = response.result as { isError?: boolean; content: { text: string }[] };
    const payload = JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    const thread = queue.getState().threads[String(payload["workerThreadId"])];
    return { isError: result.isError === true, payload, thread };
  };
  const project = () => queue.getState().projects["p"] as Project;
  return { db, path, queue, run, spawn, project, close };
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
