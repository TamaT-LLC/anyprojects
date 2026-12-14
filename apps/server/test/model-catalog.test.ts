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
  it("同じCLIへの同時要求をまとめ、他のCLIは要求が来るまで実行しない", async () => {
    const load = vi.fn(async () => [{ id: "m", label: "M" }]);
    const catalog = createModelCatalog(load);
    expect(await catalog("claude")).toEqual({});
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
});
