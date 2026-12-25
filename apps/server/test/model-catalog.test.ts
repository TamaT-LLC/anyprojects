import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  advertisedModelsFromCatalog,
  type EngineId,
  isClientFrameAllowedForAuthContext,
  type ModelCatalog,
  previewProjectRoutingSlots,
  resolveWorkerRoute,
  type SlotRouteOverride,
} from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cliModels,
  codexModels,
  configuredModel,
  createModelCatalog,
  resolvedModel,
  withSessionModels,
} from "../src/runtime/model-catalog.js";

const pin = (engine: EngineId, model: string): SlotRouteOverride => ({
  engine,
  model,
  effort: null,
  source: "user",
  onUnavailable: "strict",
  updatedAt: 1,
});

describe("経路判定に使うモデル一覧", () => {
  function deferred() {
    let resolve: (value: { stdout: string }) => void = () => {};
    let reject: (error: Error) => void = () => {};
    const promise = new Promise<{ stdout: string }>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  }
  const listing = (id: string) => ({ stdout: `* ${id} (default)` });
  const lease = (generationKey: string) => ({
    source: "local_cli" as const,
    executablePath: "/bin/grok",
    envOverrides: {},
    generationKey,
    release() {},
  });
  type Catalog = ReturnType<typeof createModelCatalog>;
  const routeWith = (catalog: Catalog, model: string) =>
    resolveWorkerRoute({
      role: "implement",
      defaultWorkerEngine: "codex",
      slotRouteOverrides: { implement: pin("grok", model) },
      advertisedModels: catalog.getCachedAdvertisedModels(),
    });
  const blocked = {
    ok: false,
    code: "NO_ROUTE",
    skipped: [{ model: "grok-next", reason: "model_not_advertised" }],
  };

  async function pendingRefresh(trigger: "force" | "ttl") {
    const refresh = deferred();
    const runCli = vi
      .fn()
      .mockResolvedValueOnce(listing("grok-5"))
      .mockReturnValueOnce(refresh.promise);
    const catalog = createModelCatalog(undefined, {
      runCli,
      ...(trigger === "ttl" ? { ttlMs: 0 } : {}),
    });
    await catalog("grok", lease("one"));
    expect(routeWith(catalog, "grok-next")).toMatchObject(blocked);
    const pending = catalog("grok", lease("one"), trigger === "force");
    expect(runCli).toHaveBeenCalledTimes(2);
    return { catalog, refresh, pending };
  }

  it.each(["force", "ttl"] as const)(
    "再取得中（%s）も直近の一覧で strict を判定し、完了後に置き換える",
    async (trigger) => {
      const { catalog, refresh, pending } = await pendingRefresh(trigger);
      expect(catalog.getCachedAdvertisedModels()).toEqual({ grok: ["grok-5"] });
      expect(routeWith(catalog, "grok-next")).toMatchObject(blocked);
      expect(routeWith(catalog, "grok-5")).toMatchObject({ ok: true });
      refresh.resolve(listing("grok-next"));
      await pending;
      expect(catalog.getCachedAdvertisedModels()).toEqual({ grok: ["grok-next"] });
      expect(routeWith(catalog, "grok-next")).toMatchObject({ ok: true });
      expect(routeWith(catalog, "grok-5")).toMatchObject({ ok: false, code: "NO_ROUTE" });
    },
  );

  it("再取得の失敗や空の結果では無効にする", async () => {
    const failed = await pendingRefresh("force");
    failed.refresh.reject(new Error("timeout"));
    expect((await failed.pending).grok?.fetchFailed).toBe(true);
    expect(failed.catalog.getCachedAdvertisedModels()).toEqual({});

    const empty = await pendingRefresh("force");
    empty.refresh.resolve({ stdout: "" });
    await empty.pending;
    expect(empty.catalog.getCachedAdvertisedModels()).toEqual({});

    const load = vi
      .fn()
      .mockResolvedValueOnce([{ id: "a", label: "A" }])
      .mockRejectedValueOnce(new Error("offline"));
    const throwing = createModelCatalog(load);
    await throwing("grok");
    await expect(throwing("grok", undefined, true)).rejects.toThrow("offline");
    expect(throwing.getCachedAdvertisedModels()).toEqual({});
  });

  it("CLI の世代が変わったら直ちに無効にし、旧世代の結果で上書きしない", async () => {
    const { catalog, refresh, pending } = await pendingRefresh("force");
    const next = deferred();
    const runCli = vi
      .fn()
      .mockResolvedValueOnce(listing("grok-5"))
      .mockReturnValueOnce(next.promise);
    const upgraded = createModelCatalog(undefined, { runCli });
    await upgraded("grok", lease("one"));
    const upgrading = upgraded("grok", lease("two"));
    expect(upgraded.getCachedAdvertisedModels()).toEqual({});
    next.resolve(listing("grok-6"));
    await upgrading;
    expect(upgraded.getCachedAdvertisedModels()).toEqual({ grok: ["grok-6"] });

    // 旧世代の取得が残っていても、新しい世代へ移った後の結果は使わない。
    void catalog("grok", { ...lease("two"), source: "unresolved", executablePath: null });
    refresh.resolve(listing("grok-old"));
    expect((await pending).grok?.routingAuthoritative).toBeUndefined();
    expect(catalog.getCachedAdvertisedModels()).toEqual({});
  });

  it("使用中の Codex では、ローカルの候補で確定済みの一覧を置き換えない", async () => {
    const codexHome = mkdtempSync(join(tmpdir(), "anyprojects-codex-routing-"));
    vi.stubEnv("CODEX_HOME", codexHome);
    try {
      writeFileSync(
        join(codexHome, "models_cache.json"),
        JSON.stringify({ models: [{ visibility: "list", slug: "gpt-local" }] }),
      );
      let busy = false;
      const runCli = vi
        .fn()
        .mockResolvedValueOnce({
          stdout: JSON.stringify({ models: [{ visibility: "list", slug: "gpt-5" }] }),
        })
        .mockRejectedValueOnce(new Error("timeout"));
      const catalog = createModelCatalog(undefined, { runCli, isEngineBusy: () => busy });
      const confirmed = await catalog("codex", undefined, true);
      const expected = { codex: ["gpt-5", "gpt-local"] };
      expect(catalog.getCachedAdvertisedModels()).toEqual(expected);
      busy = true;
      expect(await catalog("codex", undefined, true)).toBe(confirmed);
      expect(catalog.getCachedAdvertisedModels()).toEqual(expected);
      // CLI の取得に失敗してローカルの候補だけになった一覧は、表示にだけ使う。
      busy = false;
      const partial = await catalog("codex", undefined, true);
      expect(partial.codex?.models.map(({ id }) => id)).toEqual(["gpt-local"]);
      expect(partial.codex?.routingAuthoritative).toBeUndefined();
      expect(catalog.getCachedAdvertisedModels()).toEqual({});
    } finally {
      vi.unstubAllEnvs();
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  const preview = (
    engine: EngineId,
    advertisedModels: ReturnType<typeof advertisedModelsFromCatalog>,
  ) =>
    previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      slotRouteOverrides: { implement: pin(engine, "not-listed") },
      advertisedModels,
    }).find(({ slot }) => slot === "implement");
  /** 画面が応答から求める判定と、サーバーが起動時に使う判定を比べる。 */
  const expectSameJudgement = (
    catalog: Catalog,
    response: ModelCatalog,
    engine: EngineId,
    authoritative: boolean,
  ) => {
    const server = catalog.getCachedAdvertisedModels();
    expect(response[engine]?.routingAuthoritative === true).toBe(authoritative);
    expect(Object.hasOwn(server, engine)).toBe(authoritative);
    expect(advertisedModelsFromCatalog(response)).toEqual(server);
    expect(preview(engine, advertisedModelsFromCatalog(response))).toEqual(preview(engine, server));
    expect(preview(engine, server)?.resolved === null).toBe(authoritative);
  };

  it.each([
    [127, true],
    [128, false],
  ])("候補が %i 件のとき、応答の印とサーバーの判定が一致する", async (length, authoritative) => {
    const models = Array.from({ length }, (_, i) => ({ id: `m${i}`, label: `M${i}` }));
    const catalog = createModelCatalog(async () => models);
    const response = await catalog("grok");
    expect(response.grok?.models).toHaveLength(length);
    expectSameJudgement(catalog, response, "grok", authoritative);
  });

  it("使用中のエンジンを会話の候補で補った応答には印を付けない", async () => {
    const catalog = createModelCatalog(undefined, { isEngineBusy: () => true });
    const response = withSessionModels(await catalog("grok"), {
      engine: "grok",
      models: [{ modelId: "grok-live", name: "Grok Live" }],
      efforts: undefined,
      currentModel: null,
    });
    expect(response.grok?.models).toHaveLength(1);
    expectSameJudgement(catalog, response, "grok", false);
  });

  it("会話の候補で一覧を差し替えたら印を外し、強度だけの追加では残す", async () => {
    const catalog = createModelCatalog(async () => [{ id: "a", label: "A" }]);
    const base = await catalog("grok");
    const session = { engine: "grok" as const, efforts: ["high"] };
    const replaced = withSessionModels(base, { ...session, models: [{ modelId: "b", name: "B" }] });
    expect(replaced.grok?.routingAuthoritative).toBeUndefined();
    const extended = withSessionModels(base, { ...session, models: null });
    expectSameJudgement(catalog, extended, "grok", true);
  });
});

describe("モデル一覧の取得", () => {
  it("同世代の強制更新を集約し、完了後は再取得する", async () => {
    const runCli = vi.fn(async () => ({ stdout: "* grok-5 (default)" }));
    const catalog = createModelCatalog(undefined, { runCli });
    const refresh = () => catalog("grok", undefined, true);
    const first = refresh();
    expect(refresh()).toBe(first);
    await first;
    expect(runCli).toHaveBeenCalledTimes(1);
    await refresh();
    expect(runCli).toHaveBeenCalledTimes(2);
  });
  it("取得済みの一覧だけを同期的に返し、取得を始めない", async () => {
    const runCli = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "* grok-5 (default)" })
      .mockRejectedValueOnce(new Error("timeout"));
    const catalog = createModelCatalog(undefined, { runCli, ttlMs: 0 });
    expect(catalog.getCachedAdvertisedModels()).toEqual({});
    expect(runCli).not.toHaveBeenCalled();
    await catalog("grok");
    expect(catalog.getCachedAdvertisedModels()).toEqual({ grok: ["grok-5"] });
    await catalog("claude");
    expect(catalog.getCachedAdvertisedModels()).toEqual({ grok: ["grok-5"] });
    // 再取得に失敗したら未取得として扱う。
    await catalog("grok", undefined, true);
    expect(catalog.getCachedAdvertisedModels()).toEqual({});
  });
  it("上限で切れた可能性がある一覧は判定に使わない", async () => {
    const models = Array.from({ length: 128 }, (_, i) => ({ id: `m${i}`, label: `m${i}` }));
    const catalog = createModelCatalog(async () => models);
    await catalog("grok");
    expect(catalog.getCachedAdvertisedModels()).toEqual({});
  });
  it("未選択のモデル名を除外する", () => {
    for (const value of ["", "None", "NULL", "default", "Default", "auto"])
      expect(resolvedModel(value)).toBeNull();
  });
  it("失敗と空を区別し、成功だけを再利用して再試行時に更新する", async () => {
    const runCli = vi
      .fn()
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce({ stdout: "" })
      .mockResolvedValueOnce({ stdout: "Default model: grok-4.7\n* grok-4.7 (default)" })
      .mockResolvedValueOnce({ stdout: "* grok-5 (default)" });
    const catalog = createModelCatalog(undefined, { runCli });
    expect((await catalog("grok")).grok).toEqual({ models: [], fetchFailed: true });
    expect((await catalog("grok")).grok).toEqual({ models: [], defaultModel: null });
    expect((await catalog("grok")).grok?.defaultModel).toBe("grok-4.7");
    expect((await catalog("grok")).grok?.defaultModel).toBe("grok-4.7");
    expect((await catalog("grok", undefined, true)).grok?.defaultModel).toBe("grok-5");
    expect(runCli).toHaveBeenCalledTimes(4);
  });
  it("設定の最上位にある有効なモデル名のみを読む", () => {
    expect(configuredModel("codex", 'model = "gpt-5" # comment\n[profile]')).toBe("gpt-5");
    expect(configuredModel("codex", '[profile]\nmodel = "hidden"')).toBeNull();
    expect(configuredModel("codex", 'prompt = """\nmodel = "hidden"\n"""')).toBeNull();
    expect(configuredModel("claude", '{"model":"opus","token":"hidden"}')).toBe("opus");
    expect(configuredModel("claude", '{"env":{"model":"hidden"}}')).toBeNull();
    expect(configuredModel("claude", '{"model":"/private/settings"}')).toBeNull();
  });
  it("明示選択を既定に使わず、初期の CLI 選択だけを使う", () => {
    expect(
      withSessionModels(
        {},
        {
          engine: "antigravity",
          models: [],
          efforts: [],
          currentModel: "gemini-4-carbon-low",
          sessionDefaultModel: "gemini-4-neon-high",
        },
      ).antigravity?.defaultModel,
    ).toBe("gemini-4-neon-high");
    for (const engine of ["claude", "antigravity"] as const) {
      const currentModel = engine === "claude" ? "claude-sonnet" : "gemini-4-carbon-low";
      expect(
        withSessionModels(
          { [engine]: { models: [], defaultModel: null } },
          { engine, models: [{ value: currentModel }], efforts: [], currentModel },
        )[engine]?.defaultModel,
      ).toBeNull();
    }
  });
  it("Codex の表示対象と推論強度だけを抽出し、不正な候補や内部設定を渡さない", () => {
    const entry = {
      visibility: "list",
      slug: "sample",
      display_name: "Sample",
      instructions: "private",
      supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }, { effort: "high" }],
    };
    expect(
      codexModels({
        models: [
          null,
          entry,
          entry,
          { ...entry, slug: "hidden", visibility: "hide" },
          { ...entry, slug: "bad\nvalue" },
        ],
      }),
    ).toEqual([{ id: "sample", label: "Sample", efforts: ["low", "high"] }]);
    expect(codexModels(null)).toEqual([]);
  });
  it("エンジン別に出力を読み、認証情報や診断行と既定値を除外する", () => {
    expect(
      cliModels(
        "grok",
        "You are logged in.\nAvailable models:\n  - default\n  * example (default)\n  - other\n  - other\nerror",
      ),
    ).toEqual([
      { id: "example", label: "example" },
      { id: "other", label: "other" },
    ]);
    expect(
      cliModels(
        "antigravity",
        "Fetching available models...\nmodel-low\tSample (Low)\ninvalid row\n",
      ),
    ).toEqual([{ id: "model-low", label: "Sample (Low)" }]);
  });
  it("ACP のグループ化された候補と旧形式を受け取り、キャッシュと別の会話へ混ぜない", () => {
    const base = {
      codex: {
        models: [
          { id: "one", label: "One", efforts: ["high"] },
          { id: "old", label: "Old" },
        ],
      },
    };
    const fresh = withSessionModels(base, {
      engine: "codex",
      models: [
        {
          group: "available",
          options: [{ value: "one", name: "New name", description: "hidden" }],
        },
        { modelId: "two", name: "Two" },
      ],
      efforts: [{ value: "default" }, { value: "high" }],
    });
    expect(fresh.codex).toEqual({
      models: [
        { id: "one", label: "New name", efforts: ["high"] },
        { id: "two", label: "Two" },
      ],
      efforts: ["high"],
    });
    for (const models of [null, [{ modelId: "one", name: "One" }]]) {
      const live = withSessionModels(base, {
        engine: "codex",
        currentModel: "one",
        models,
        efforts: [{ value: "low" }],
      });
      expect(live.codex?.models[0]?.efforts).toEqual(["low"]);
    }
    const switched = withSessionModels(base, {
      engine: "codex",
      currentModel: "old",
      models: null,
      efforts: [{ value: "low" }],
    });
    expect(switched.codex?.models.map((item) => item.efforts)).toEqual([["high"], ["low"]]);
    expect(base.codex.models[0]?.label).toBe("One");
    expect(withSessionModels(base, { engine: "codex", models: null, efforts: undefined })).toBe(
      base,
    );
  });
  it("Claude の基本一覧を空に保ち、稼働中の別セッションが提示した Sonnet だけを返す", async () => {
    const catalog = createModelCatalog(undefined, { isEngineBusy: () => true });
    const base = await catalog("claude");
    expect(base.claude?.models).toEqual([]);
    for (const efforts of [undefined, ["medium", "high"]]) {
      const live = withSessionModels(base, {
        engine: "claude",
        models: [{ value: "sonnet", name: "Sonnet 5.5" }],
        efforts,
      });
      expect(live.claude?.models).toEqual([{ id: "sonnet", label: "Sonnet 5.5" }]);
    }
    expect((await catalog("claude")).claude?.models).toEqual([]);
  });
  it("Claude のライブ候補から既定値と重複を除き、全5段階の強度を返す", () => {
    const base = {};
    const efforts = ["low", "medium", "high", "xhigh", "max"];
    const opus = { value: "opus", name: "Opus 5.6" };
    const live = withSessionModels(base, {
      engine: "claude",
      models: [{ value: "default" }, opus, opus, { value: "claude-opus-5-5", name: "Opus 5.5" }],
      efforts: ["default", ...efforts].map((value) => ({ value })),
    });
    expect(live.claude).toEqual({
      models: [
        { id: "opus", label: "Opus 5.6" },
        { id: "claude-opus-5-5", label: "Opus 5.5" },
      ],
      efforts,
    });
  });
  it("同じCLIへの同時要求をまとめ、他のCLIは要求が来るまで実行しない", async () => {
    const load = vi.fn(async () => [{ id: "m", label: "M" }]);
    const catalog = createModelCatalog(load);
    expect((await catalog("claude")).claude?.models).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    const a = catalog("grok");
    expect(catalog("grok")).toBe(a);
    expect(await a).toEqual({
      grok: { models: [{ id: "m", label: "M" }], routingAuthoritative: true },
    });
    expect(load).toHaveBeenCalledTimes(1);
    expect(await catalog("codex")).toHaveProperty("codex");
    expect(load).toHaveBeenCalledTimes(2);
  });
  it("リモートではモデル切替権限がある端末に限り取得を許す", () => {
    const request = { t: "requestModelCatalog", engine: "codex", requestId: "1" } as const;
    const device = { mode: "remote", deviceName: "phone", deviceId: "1" } as const;
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "supervisor" })).toBe(
      false,
    );
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "full" })).toBe(true);
  });
  it("対象エンジンがターン実行中の間はCLI起動を避け、終了後に取得を再開する", async () => {
    let busy = true;
    const runCli = vi.fn(async () => ({
      stdout: "gemini-4-neon-medium\tGemini Neon (Medium)\n",
    }));
    const catalog = createModelCatalog(undefined, {
      isEngineBusy: (engine) => engine === "antigravity" && busy,
      runCli,
      ttlMs: 0,
    });

    expect(await catalog("antigravity")).toEqual({ antigravity: { models: [] } });
    expect(runCli).not.toHaveBeenCalled();

    busy = false;
    expect(await catalog("antigravity")).toEqual({
      antigravity: {
        defaultModel: null,
        models: [{ id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" }],
        routingAuthoritative: true,
      },
    });
    expect(runCli).toHaveBeenCalledTimes(1);

    // Once cached, expires -> busy again returns lastNonEmpty without spawning CLI
    busy = true;
    expect(await catalog("antigravity")).toEqual({
      antigravity: {
        defaultModel: null,
        models: [{ id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" }],
        routingAuthoritative: true,
      },
    });
    expect(runCli).toHaveBeenCalledTimes(1);

    // Codex local models_cache.json is still read without spawning CLI even when codex is busy
    const codexHome = mkdtempSync(join(tmpdir(), "anyprojects-codex-busy-"));
    const prevCodexHome = process.env["CODEX_HOME"];
    process.env["CODEX_HOME"] = codexHome;
    try {
      writeFileSync(
        join(codexHome, "models_cache.json"),
        JSON.stringify({
          models: [
            {
              visibility: "list",
              slug: "gpt-5.4",
              display_name: "GPT 5.4",
              supported_reasoning_levels: [{ effort: "medium" }, { effort: "high" }],
            },
          ],
        }),
        "utf8",
      );
      const runCli = vi.fn().mockRejectedValue(new Error("timeout"));
      const partial = createModelCatalog(undefined, { runCli });
      const cached = await partial("codex", undefined, true);
      expect(cached.codex?.models[0]?.id).toBe("gpt-5.4");
      expect(cached.codex?.fetchFailed).toBeUndefined();
      expect(await partial("codex")).toBe(cached);
      expect(runCli).toHaveBeenCalledTimes(1);
      const defaultCatalog = createModelCatalog(undefined, {
        isEngineBusy: () => true,
      });
      expect(await defaultCatalog("codex")).toEqual({
        codex: {
          defaultModel: null,
          models: [{ id: "gpt-5.4", label: "GPT 5.4", efforts: ["medium", "high"] }],
        },
      });
    } finally {
      if (prevCodexHome === undefined) {
        delete process.env["CODEX_HOME"];
      } else {
        process.env["CODEX_HOME"] = prevCodexHome;
      }
      rmSync(codexHome, { recursive: true, force: true });
    }
  });
});
