import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isClientFrameAllowedForAuthContext } from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cliModels,
  codexModels,
  configuredModel,
  createModelCatalog,
  resolvedModel,
  withSessionModels,
} from "../src/runtime/model-catalog.js";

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
    expect(await a).toEqual({ grok: { models: [{ id: "m", label: "M" }] } });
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
      },
    });
    expect(runCli).toHaveBeenCalledTimes(1);

    // Once cached, expires -> busy again returns lastNonEmpty without spawning CLI
    busy = true;
    expect(await catalog("antigravity")).toEqual({
      antigravity: {
        defaultModel: null,
        models: [{ id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" }],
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
