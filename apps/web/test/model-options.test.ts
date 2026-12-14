import { describe, expect, it, vi } from "vitest";
import {
  choicesFor,
  effortsFor,
  isModelCatalog,
  modelChoice,
  modelRows,
  rememberModel,
  variantsFor,
} from "../src/model-options.js";
import {
  loadDesktopModelPreferences,
  saveDesktopModelPreferences,
} from "../src/ui-session-storage.js";

const catalog = {
  codex: { models: [{ id: "mini-1", label: "Mini 1", efforts: ["low", "high"] }] },
  grok: { models: [{ id: "mini-1", label: "Mini 1" }] },
  antigravity: {
    models: [
      { id: "demo-high", label: "Demo (High)" },
      { id: "demo-low", label: "Demo (Low)" },
      { id: "second-high", label: "Second (High)" },
    ],
  },
};
const selected = { engine: "codex", model: "mini-1", effort: "high" } as const;
describe("モデル選択", () => {
  it("同名モデルはエンジンで区別し、名前、ID、エンジンで検索できる", () => {
    expect(modelRows(catalog, "claude", "mini1", selected, []).map((row) => row.engine)).toEqual([
      "codex",
      "grok",
    ]);
    expect(modelRows(catalog, "grok", "CoDeX mini", selected, [])).toEqual([
      { engine: "codex", id: "mini-1", label: "Mini 1" },
    ]);
    expect(modelRows(catalog, "claude", "no-match", selected, [])).toEqual([]);
  });
  it("最近のモデルはエンジンとIDごとにまとめ、強度と選択順を更新する", () => {
    const other = { ...selected, engine: "grok" } as const;
    const recent = rememberModel([selected, other], { ...selected, effort: "low" });
    expect(recent).toEqual([{ ...selected, effort: "low" }, other]);
    expect(modelRows(catalog, "codex", "", selected, recent).map((r) => [r.engine, r.id])).toEqual([
      ["grok", "mini-1"],
      ["codex", null],
      ["codex", "mini-1"],
    ]);
    expect(rememberModel(recent, { ...selected, model: null })).toBe(recent);
  });
  it("対応する強度だけを引き継ぎ、未対応なら既定値に戻す", () => {
    expect(effortsFor(catalog, "codex", "mini-1")).toEqual(["low", "high"]);
    expect(modelChoice(catalog, "codex", null, "high")).toEqual({
      engine: "codex",
      model: null,
      effort: null,
    });
    expect(modelChoice(catalog, "codex", "mini-1", "max").effort).toBeNull();
    expect(modelChoice(catalog, "codex", "mini-1", "high")).toEqual(selected);
    expect(modelChoice({}, "codex", "mini-1", "ultra").effort).toBe("ultra");
  });
  it("強度を含むモデルIDでは同じモデルにある選択肢のみを使う", () => {
    const choice = modelChoice(catalog, "antigravity", "demo-high", "low");
    expect(choice.effort).toBeNull();
    expect(variantsFor(catalog, choice).map((item) => item.model.id)).toEqual([
      "demo-low",
      "demo-high",
    ]);
  });
  it("同じモデルの強度違いはまとめ、選択中の強度と検索語を優先する", () => {
    const low = modelChoice(catalog, "antigravity", "demo-low", null);
    const high = modelChoice(catalog, "antigravity", "demo-high", null);
    expect(rememberModel([high], low)).toEqual([low]);
    const ids = (text: string) =>
      modelRows(catalog, "antigravity", text, low, [high]).map((item) => item.id);
    expect(ids("")).toEqual([null, "demo-low", "second-high"]);
    expect(ids("demo")).toEqual(["demo-low"]);
    expect(ids("demo high")).toEqual(["demo-high"]);
    expect(
      modelRows(catalog, "antigravity", "", selected, [{ ...selected, engine: "grok" }]).every(
        (row) => row.engine === "antigravity",
      ),
    ).toBe(true);
  });
  it("一覧がない場合にも既定値とカスタムIDを選び直せる", () => {
    expect(
      modelRows({}, "codex", "", { ...selected, model: "custom" }, []).map((r) => r.id),
    ).toEqual([null, "custom"]);
    expect(choicesFor({}, "claude").some((x) => x.id === "sonnet")).toBe(true);
    expect(
      choicesFor({ claude: { models: [{ id: "live", label: "Live" }] } }, "claude"),
    ).toHaveLength(1);
  });
  it("デスクトップでは再起動後も新しい会話の設定と履歴だけを復元できる", () => {
    let saved = "";
    const prefs = { chatOptions: { "@chats": selected }, recentModels: [selected] };
    const input = {
      ...prefs,
      draftsByThread: { chat: "private" },
      modelDraftsByKey: { d: { model: "pending" } },
    };
    try {
      vi.stubGlobal("location", { protocol: "file:" });
      vi.stubGlobal("localStorage", {
        getItem: () => saved,
        setItem: (_key: string, text: string) => {
          saved = text;
        },
      });
      saveDesktopModelPreferences(input);
      expect(JSON.parse(saved)).toEqual(prefs);
      expect(loadDesktopModelPreferences()).toEqual(prefs);
      saved = JSON.stringify({
        chatOptions: { bad: { engine: "other" } },
        recentModels: [null, selected],
      });
      expect(loadDesktopModelPreferences()).toEqual({ chatOptions: {}, recentModels: [selected] });
      saved = "invalid";
      expect(loadDesktopModelPreferences()).toEqual({});
      vi.stubGlobal("location", { protocol: "https:" });
      saveDesktopModelPreferences(input);
      expect(saved).toBe("invalid");
      expect(loadDesktopModelPreferences()).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("壊れた候補は描画前に拒否する", () => {
    expect(isModelCatalog(catalog)).toBe(true);
    expect(isModelCatalog({ other: { models: [] } })).toBe(false);
    expect(isModelCatalog({ codex: { models: [null] } })).toBe(false);
    expect(isModelCatalog({ codex: { models: [], efforts: [null] } })).toBe(false);
  });
});
