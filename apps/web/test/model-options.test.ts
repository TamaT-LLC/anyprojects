import { describe, expect, it, vi } from "vitest";
import {
  choicesFor,
  defaultModelLabel,
  effortsFor,
  isModelCatalog,
  mergeModelCatalog,
  modelChoice,
  modelRows,
  modelVariant,
  rememberModel,
  variantsFor,
} from "../src/model-options.js";
import {
  clearDesktopModelPreferences,
  loadDesktopModelPreferences,
  saveDesktopModelPreferences,
} from "../src/ui-session-storage.js";

it("既定モデルを表示名・ID・日英の既定語で検索できる", () => {
  const source = { codex: { models: [{ id: "a1", label: "Alpha" }], defaultModel: "a1" } };
  expect(defaultModelLabel(source, "codex")).toBe("Default (Alpha)");
  expect(defaultModelLabel(source, "grok")).toBe("Default (Auto-selected by CLI)");
  for (const term of ["default", "既定", "codex", "Alpha", "a1"]) {
    expect(
      modelRows(source, "codex", term, { engine: "codex", model: null, effort: null }, []),
    ).toContainEqual({ engine: "codex", id: null, label: "Default (Alpha)" });
  }
  expect(isModelCatalog({ codex: { models: [], fetchFailed: "true" } })).toBe(false);
  expect(isModelCatalog({ codex: { models: [], defaultModel: 1 } })).toBe(false);
});
it("旧 Claude の空応答と明示的な失敗を区別する", () => {
  const failed = mergeModelCatalog({}, "claude", { claude: { models: [], fetchFailed: true } });
  expect(failed.claude?.fetchFailed).toBe(true);
  const legacy = mergeModelCatalog(failed, "claude", {});
  expect(legacy.claude?.fetchFailed).toBeUndefined();
  expect(choicesFor(legacy, "claude").length).toBeGreaterThan(0);
});
it("再取得の失敗時も既存候補と既定を維持し成功時に警告を消す", () => {
  const group = { models: [{ id: "m", label: "M" }], defaultModel: "m" };
  const failed = mergeModelCatalog({ codex: group }, "codex", {
    codex: { models: [], fetchFailed: true },
  });
  expect(failed.codex).toEqual({ ...group, fetchFailed: true });
  expect(mergeModelCatalog(failed, "codex", { codex: group }).codex).toEqual(group);
});
it("経路判定に使う一覧の印を検証し、失敗後に残した候補からは外す", () => {
  const models = [{ id: "m", label: "M" }];
  const confirmed = { models, routingAuthoritative: true };
  expect(isModelCatalog({ codex: confirmed })).toBe(true);
  expect(isModelCatalog({ codex: { models, routingAuthoritative: "true" } })).toBe(false);
  const first = mergeModelCatalog({}, "codex", { codex: confirmed });
  expect(first.codex?.routingAuthoritative).toBe(true);
  expect(mergeModelCatalog(first, "grok", { grok: { models } }).codex).toEqual(confirmed);
  for (const response of [
    { codex: { models: [], fetchFailed: true } },
    { codex: { models: [] } },
  ]) {
    const failed = mergeModelCatalog(first, "codex", response);
    expect(failed.codex).toEqual({ models, fetchFailed: true });
    expect(mergeModelCatalog(failed, "codex", { codex: confirmed }).codex).toEqual(confirmed);
  }
  // 会話から補った一覧や、印を送らない旧サーバーの一覧へ置き換わったら外れる。
  expect(mergeModelCatalog(first, "codex", { codex: { models } }).codex).toEqual({ models });
});
it("取得失敗時も設定から得た既定モデルを優先し、既存候補を維持する", () => {
  const response = { codex: { models: [], fetchFailed: true, defaultModel: "new" } };
  const initial = mergeModelCatalog({}, "codex", response);
  expect(initial.codex).toEqual(response.codex);
  expect(defaultModelLabel(initial, "codex")).toBe("Default (new)");

  const models = [{ id: "new", label: "New Model" }];
  const refreshed = mergeModelCatalog(
    { codex: { models, defaultModel: "old" } },
    "codex",
    response,
  );
  expect(refreshed.codex).toEqual({ ...response.codex, models });
  expect(defaultModelLabel(refreshed, "codex")).toBe("Default (New Model)");
});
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
  it("Claude の初期候補と強度は変更できず、Opus 5.6 を先頭で選択できる", () => {
    const models = choicesFor({}, "claude");
    const id = "claude-opus-5-6";
    expect(Object.isFrozen(models)).toBe(true);
    expect(models.every(Object.isFrozen)).toBe(true);
    expect(models.map((item) => item.id)).toEqual([id, "opus", "sonnet", "haiku", "fable"]);
    expect(choicesFor({ claude: { models: [] } }, "claude")).toBe(models);
    expect(modelRows({}, "claude", "", selected, [])[1]).toMatchObject({
      id,
      label: "Claude Opus 5.6",
    });
    const efforts = effortsFor({}, "claude", id);
    expect(Object.isFrozen(efforts)).toBe(true);
    expect(efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    for (const effort of efforts) {
      expect(modelChoice({}, "claude", id, effort).effort).toBe(effort);
    }
    expect(modelChoice({}, "claude", id, "ultra").effort).toBeNull();
    for (const query of ["opus 5.6", "5.6", "opus56", id]) {
      expect(modelRows({}, "claude", query, selected, []).map((row) => row.id)).toEqual([id]);
    }
  });
  it.each(["Opus 5.6", "Claude Opus 5.6", "CLAUDE OPUS-5-6"])(
    "ライブの %s と履歴の明示 ID を重複表示しない",
    (label) => {
      const id = "claude-opus-5-6";
      const live = {
        claude: {
          models: [{ id: "opus", label }],
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
      };
      expect(choicesFor(live, "claude")).toBe(live.claude.models);
      const explicit = modelChoice({}, "claude", id, "max");
      const alias = modelChoice(live, "claude", "opus", "high");
      for (const query of ["opus 5.6", "5.6", "opus56", id]) {
        expect(modelRows(live, "claude", query, selected, []).map((row) => row.id)).toEqual([
          "opus",
        ]);
        expect(modelRows(live, "claude", query, alias, [explicit]).map((row) => row.id)).toEqual([
          "opus",
        ]);
        expect(modelRows(live, "claude", query, explicit, [alias]).map((row) => row.id)).toEqual([
          id,
        ]);
      }
    },
  );
  it("Sonnet だけのライブ候補には初期候補を混ぜない", () => {
    const live = { claude: { models: [{ id: "sonnet", label: "Sonnet 5.5" }] } };
    expect(modelRows(live, "claude", "", selected, []).map((row) => row.id)).toEqual([
      null,
      "sonnet",
    ]);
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
      saveDesktopModelPreferences("local", input);
      expect(JSON.parse(saved)).toEqual(prefs);
      expect(loadDesktopModelPreferences("local")).toEqual(prefs);
      saved = JSON.stringify({
        chatOptions: { bad: { engine: "other" } },
        recentModels: [null, selected],
      });
      expect(loadDesktopModelPreferences("local")).toEqual({
        chatOptions: {},
        recentModels: [selected],
      });
      // __proto__ keys from JSON must not mutate prototype chain of chatOptions
      saved =
        '{"chatOptions":{"__proto__":{"engine":"claude","model":"opus","effort":"high"}},"recentModels":[]}';
      const protoLoaded = loadDesktopModelPreferences("local");
      expect(Object.getPrototypeOf(protoLoaded.chatOptions)).toBe(Object.prototype);
      expect(Object.hasOwn(protoLoaded.chatOptions ?? {}, "__proto__")).toBe(true);
      expect((protoLoaded.chatOptions as Record<string, unknown>)["engine"]).toBeUndefined();
      saved = "invalid";
      expect(loadDesktopModelPreferences("local")).toEqual({});
      vi.stubGlobal("location", { protocol: "https:" });
      saveDesktopModelPreferences("local", input);
      expect(saved).toBe("invalid");
      expect(loadDesktopModelPreferences("local")).toEqual({});
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("デスクトップのモデル設定は local でもホスト別キーだけを削除する", () => {
    const removeItem = vi.fn();
    try {
      vi.stubGlobal("localStorage", { removeItem });
      vi.stubGlobal("location", { protocol: "https:" });
      clearDesktopModelPreferences("ssh");
      vi.stubGlobal("location", { protocol: "file:" });
      clearDesktopModelPreferences("");
      expect(removeItem).not.toHaveBeenCalled();

      clearDesktopModelPreferences("local");
      expect(removeItem.mock.calls).toEqual([["anyprojects.desktop.models.v1:local"]]);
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
  it("検索の完全一致優先、共有ModelOptionオブジェクトのエンジン分離、variant境界を正しく扱う", () => {
    const sharedOption = { id: "gpt-5.4", label: "GPT-5.4" };
    const sharedCatalog = {
      codex: {
        models: [{ id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }, sharedOption],
      },
      grok: { models: [sharedOption] },
      antigravity: {
        models: [
          { id: "gemini-max", label: "Gemini (Max)" },
          { id: "gemini-none", label: "Gemini (None)" },
          { id: "gemini-xhigh", label: "Gemini (Extra high)" },
          { id: "gemini-low", label: "Gemini (Low)" },
        ],
      },
    };

    // Exact match promoted ahead of prefix matches, preserving relative order across engines
    expect(
      modelRows(sharedCatalog, "claude", "gpt-5.4", selected, []).map((r) => [r.engine, r.id]),
    ).toEqual([
      ["codex", "gpt-5.4"],
      ["grok", "gpt-5.4"],
      ["codex", "gpt-5.4-mini"],
    ]);
    // Repeated searches against the same ModelOption object keep engine-specific matching intact
    expect(
      modelRows(sharedCatalog, "claude", "grok gpt54", selected, []).map((r) => r.engine),
    ).toEqual(["grok"]);
    expect(
      modelRows(sharedCatalog, "claude", "codex gpt54", selected, []).map((r) => r.engine),
    ).toEqual(["codex", "codex"]);

    // variantsFor sorts in canonical effort order (none -> low -> medium -> high -> xhigh -> max)
    expect(
      variantsFor(sharedCatalog, { engine: "antigravity", model: "gemini-low", effort: null }).map(
        (v) => v.effort,
      ),
    ).toEqual(["none", "low", "xhigh", "max"]);
    // Missing exact model returns empty
    expect(
      variantsFor(sharedCatalog, { engine: "antigravity", model: "gemini-high", effort: null }),
    ).toEqual([]);

    // modelVariant boundary cases (including all ECMAScript line terminators excluded by `.`)
    expect(modelVariant("antigravity", "-high")).toBeUndefined();
    expect(modelVariant("antigravity", "a\nb-high")).toBeUndefined();
    expect(modelVariant("antigravity", "a\rb-high")).toBeUndefined();
    expect(modelVariant("antigravity", "a\u2028b-high")).toBeUndefined();
    expect(modelVariant("antigravity", "a\u2029b-high")).toBeUndefined();
    expect(modelVariant("antigravity", "a-b-xhigh")).toEqual({ base: "a-b", effort: "xhigh" });
    expect(modelVariant("codex", "a-b-xhigh")).toBeUndefined();

    // WeakMap search cache invalidates cleanly if a ModelOption object is mutated in place
    const mutableOption = { id: "alpha-1", label: "Alpha One" };
    const mutableCatalog = { codex: { models: [mutableOption] } };
    expect(modelRows(mutableCatalog, "codex", "alpha", selected, []).map((r) => r.id)).toEqual([
      "alpha-1",
    ]);
    mutableOption.id = "beta-2";
    mutableOption.label = "Beta Two";
    expect(modelRows(mutableCatalog, "codex", "alpha", selected, []).map((r) => r.id)).toEqual([]);
    expect(modelRows(mutableCatalog, "codex", "beta", selected, []).map((r) => r.id)).toEqual([
      "beta-2",
    ]);

    // Model IDs containing delimiter characters (`:` and `\0`) never collide
    const delimiterCatalog = {
      codex: {
        models: [
          { id: "1:foo", label: "Colon One" },
          { id: "2:foo", label: "Colon Two" },
          { id: "foo\0bar", label: "Null Key" },
        ],
      },
    };
    expect(modelRows(delimiterCatalog, "codex", "", selected, []).map((r) => r.id)).toContain(
      "1:foo",
    );
    expect(modelRows(delimiterCatalog, "codex", "", selected, []).map((r) => r.id)).toContain(
      "2:foo",
    );
    expect(modelRows(delimiterCatalog, "codex", "", selected, []).map((r) => r.id)).toContain(
      "foo\0bar",
    );

    // rememberModel caps at 6 entries and deduplicates variant bases
    let history = rememberModel([], { engine: "codex", model: "m-1", effort: null });
    for (let i = 2; i <= 8; i += 1) {
      history = rememberModel(history, { engine: "codex", model: `m-${i}`, effort: null });
    }
    expect(history).toHaveLength(6);
    expect(history.map((h) => h.model)).toEqual(["m-8", "m-7", "m-6", "m-5", "m-4", "m-3"]);
  });
});
