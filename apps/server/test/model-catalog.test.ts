import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isClientFrameAllowedForAuthContext } from "@anyprojects/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  cliModels,
  codexModels,
  createModelCatalog,
  withSessionModels,
} from "../src/runtime/model-catalog.js";

describe("モデル一覧の取得", () => {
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
  it("Claude のライブ一覧に未掲載の Opus 5.6 も一度だけ表示し、別モデルの強度を引き継がない", async () => {
    const catalog = createModelCatalog();
    const base = await catalog("claude");
    const id = "claude-opus-5-6";
    const opus = { value: "opus", name: "Opus 5.5" };
    const explicit = { value: id, name: id };
    for (const models of [[opus], [explicit, opus, explicit]]) {
      const live = withSessionModels(base, {
        engine: "claude",
        models,
        efforts: [{ value: "high" }, { value: "max" }],
      });
      expect(live.claude).toEqual({
        models: [
          { id, label: "Claude Opus 5.6", efforts: [] },
          { id: "opus", label: "Opus 5.5" },
        ],
        efforts: ["high", "max"],
      });
    }
    const advertised = withSessionModels(base, {
      engine: "claude",
      models: [{ value: id, name: "Opus 5.6" }],
      efforts: [{ value: "xhigh" }],
    });
    expect(advertised.claude).toEqual({ models: [{ id, label: "Opus 5.6" }], efforts: ["xhigh"] });
    expect((await catalog("claude")).claude?.models).toHaveLength(5);
  });
  it("同じCLIへの同時要求をまとめ、他のCLIは要求が来るまで実行しない", async () => {
    const load = vi.fn(async () => [{ id: "m", label: "M" }]);
    const catalog = createModelCatalog(load);
    const claude = await catalog("claude");
    expect(claude.claude?.models.map((model) => model.id)).toEqual([
      "claude-opus-5-6",
      "opus",
      "sonnet",
      "haiku",
      "fable",
    ]);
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
      antigravity: { models: [{ id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" }] },
    });
    expect(runCli).toHaveBeenCalledTimes(1);

    // Once cached, expires -> busy again returns lastNonEmpty without spawning CLI
    busy = true;
    expect(await catalog("antigravity")).toEqual({
      antigravity: { models: [{ id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)" }] },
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
      const defaultCatalog = createModelCatalog(undefined, {
        isEngineBusy: () => true,
      });
      expect(await defaultCatalog("codex")).toEqual({
        codex: {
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
