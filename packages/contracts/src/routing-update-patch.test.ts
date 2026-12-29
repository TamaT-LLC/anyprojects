import { describe, expect, it } from "vitest";
import {
  ALL_ROUTING_SLOTS,
  authorizeDecisionResolution,
  isModelAdvertised,
  isRoutingUpdateNoop,
  MAX_ROUTING_UPDATE_SUMMARY_LENGTH,
  parseRoutingUpdatePatch,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  type RoutingUpdatePatch,
  routingUpdateToOverridesPatch,
  type SlotRouteOverride,
} from "./index.js";

const opus = { engine: "claude", model: "claude-opus-5-6", effort: "high" } as const;
const patch = (overrides: Record<string, unknown> = {}) => ({
  source: "user_request",
  summary: "Use Opus for UI work",
  updates: [{ slot: "visual", target: opus }],
  ...overrides,
});

describe("parseRoutingUpdatePatch", () => {
  it("全スロットの変更と解除を受け入れ、値を正規化する", () => {
    const updates = ALL_ROUTING_SLOTS.map((slot) => ({
      slot,
      target:
        slot === "review"
          ? null
          : { ...opus, model: " claude-opus-5-6 ", note: " UI ", source: "research", updatedAt: 9 },
    }));
    const parsed = parseRoutingUpdatePatch(patch({ summary: "  理由  ", updates }));
    expect(parsed).toEqual({
      ok: true,
      value: {
        source: "user_request",
        summary: "理由",
        // 由来と時刻は承認時に決めるため、提案者の値を残さない。
        updates: ALL_ROUTING_SLOTS.map((slot) => ({
          slot,
          target: slot === "review" ? null : { ...opus, note: "UI" },
        })),
      },
    });
  });

  it.each([
    ["オブジェクト以外", null],
    ["配列", []],
    ["未知のフィールド", patch({ projectId: "other" })],
    [
      "プロトタイプキー",
      JSON.parse('{"__proto__":{},"source":"research","summary":"x","updates":[]}'),
    ],
    ["不正な source", patch({ source: "user" })],
    ["空の summary", patch({ summary: "  " })],
    ["長すぎる summary", patch({ summary: "x".repeat(MAX_ROUTING_UPDATE_SUMMARY_LENGTH + 1) })],
    ["改行を含む summary", patch({ summary: "a\nb" })],
    ["制御文字を含む summary", patch({ summary: "a\u001b[0m" })],
    ["空の updates", patch({ updates: [] })],
    ["配列でない updates", patch({ updates: { visual: opus } })],
    [
      "多すぎる updates",
      patch({ updates: [...ALL_ROUTING_SLOTS, "visual"].map((slot) => ({ slot, target: null })) }),
    ],
    [
      "重複スロット",
      patch({
        updates: [
          { slot: "visual", target: opus },
          { slot: "visual", target: null },
        ],
      }),
    ],
    ["未知のスロット", patch({ updates: [{ slot: "deploy", target: opus }] })],
    ["継承名のスロット", patch({ updates: [{ slot: "constructor", target: opus }] })],
    ["target の欠落", patch({ updates: [{ slot: "visual" }] })],
    [
      "entry の未知のフィールド",
      patch({ updates: [{ slot: "visual", target: null, engine: "codex" }] }),
    ],
    [
      "entry のプロトタイプキー",
      patch({ updates: [JSON.parse('{"slot":"visual","target":null,"__proto__":{}}')] }),
    ],
    ["不正な engine", patch({ updates: [{ slot: "visual", target: { engine: "gemini" } }] })],
    [
      "target の未知のフィールド",
      patch({ updates: [{ slot: "visual", target: { ...opus, family: "openai" } }] }),
    ],
    [
      "target のプロトタイプキー",
      patch({
        updates: [{ slot: "visual", target: JSON.parse('{"engine":"claude","__proto__":{}}') }],
      }),
    ],
    [
      "1 件だけ不正",
      patch({
        updates: [
          { slot: "implement", target: opus },
          { slot: "visual", target: { ...opus, model: "-x" } },
        ],
      }),
    ],
  ])("%s を拒否する", (_label, raw) => {
    expect(parseRoutingUpdatePatch(raw).ok).toBe(false);
  });

  it("上限ちょうどの summary を受け入れる", () => {
    const summary = "x".repeat(MAX_ROUTING_UPDATE_SUMMARY_LENGTH);
    expect(parseRoutingUpdatePatch(patch({ summary })).ok).toBe(true);
  });
});

describe("変更案の変換と比較", () => {
  const value = (raw: unknown): RoutingUpdatePatch => {
    const parsed = parseRoutingUpdatePatch(raw);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.value;
  };
  const pinned: SlotRouteOverride = {
    ...opus,
    source: "user",
    onUnavailable: "fallback",
    updatedAt: 1,
  };

  it("source を固定の由来へ写し、解除は null のまま渡す", () => {
    const neon = { engine: "antigravity", model: "gemini-4-neon-high", effort: "high" };
    const updates = [
      { slot: "visual", target: opus },
      { slot: "perf", target: neon },
      { slot: "review", target: null },
    ];
    const current = { slotRouteOverrides: { review: pinned } };
    expect(routingUpdateToOverridesPatch(value(patch({ updates })), current)).toEqual({
      visual: { ...opus, source: "user" },
      perf: { ...neon, source: "user" },
      review: null,
    });
    expect(
      routingUpdateToOverridesPatch(value(patch({ source: "research", updates })), current).visual
        ?.source,
    ).toBe("research");
  });

  it("現在と同じ行は適用対象から除く", () => {
    const updates = [
      { slot: "visual", target: opus },
      { slot: "review", target: opus },
      { slot: "explore", target: null },
    ];
    expect(
      routingUpdateToOverridesPatch(value(patch({ updates })), {
        slotRouteOverrides: { visual: pinned },
      }),
    ).toEqual({ review: { ...opus, source: "user" } });
  });

  it("経路が同じなら組み込みの profileId を引き継ぎ、経路が変われば引き継がない", () => {
    const max = { engine: "claude", model: null, effort: "max" } as const;
    const routes = {
      slotRouteOverrides: {
        implement: {
          ...max,
          profileId: "impl-claude-max",
          source: "research",
          onUnavailable: "fallback",
          updatedAt: 1,
        },
      },
    } as const;
    const convert = (target: Record<string, unknown>, current: typeof routes | object = routes) =>
      routingUpdateToOverridesPatch(
        value(patch({ updates: [{ slot: "implement", target }] })),
        current,
      ).implement;
    // 由来、利用できないときの動作、メモだけが変わる場合。
    for (const change of [{}, { onUnavailable: "strict" }, { note: "UI" }]) {
      expect(convert({ engine: "claude", effort: "max", ...change })).toMatchObject({
        profileId: "impl-claude-max",
        source: "user",
        ...change,
      });
    }
    // 旧形式だけに残る固定も対象にする。
    expect(
      convert(
        { engine: "claude", effort: "max" },
        {
          slotProfileOverrides: { implement: "impl-claude-max" },
        },
      ),
    ).toMatchObject({ profileId: "impl-claude-max" });
    expect(convert({ engine: "claude", effort: "high" })).not.toHaveProperty("profileId");
    expect(convert(opus, { slotRouteOverrides: { implement: pinned } })).toBeUndefined();
    expect(
      convert({ ...opus, note: "UI" }, { slotRouteOverrides: { implement: pinned } }),
    ).not.toHaveProperty("profileId");
  });

  it("すべて現在と同じときだけ変更なしと判定する", () => {
    const current = { slotRouteOverrides: { visual: pinned } };
    const same = { slot: "visual", target: { ...opus, onUnavailable: "fallback" } };
    const noop = (raw: Record<string, unknown>) => isRoutingUpdateNoop(value(patch(raw)), current);
    expect(noop({ updates: [same] })).toBe(true);
    expect(noop({ updates: [same, { slot: "review", target: null }] })).toBe(true);
    expect(noop({ updates: [same, { slot: "review", target: opus }] })).toBe(false);
    expect(noop({ updates: [{ slot: "visual", target: null }] })).toBe(false);
    for (const change of [
      { engine: "codex" },
      { model: "claude-sonnet-5-6" },
      { effort: "max" },
      { onUnavailable: "strict" },
      { note: "UI" },
    ]) {
      expect(noop({ updates: [{ slot: "visual", target: { ...opus, ...change } }] })).toBe(false);
    }
    expect(noop({ source: "research", updates: [same] })).toBe(false);
    // 旧形式だけに残る固定も、解除の対象として扱う。
    expect(
      isRoutingUpdateNoop(value(patch({ updates: [{ slot: "implement", target: null }] })), {
        slotProfileOverrides: { implement: "impl-claude-max" },
      }),
    ).toBe(false);
  });

  it("モデルの照合は大文字と小文字を区別せず、一覧がなければ通す", () => {
    const advertised = { codex: ["GPT-5"] };
    expect(isModelAdvertised({ engine: "codex", model: "gpt-5" }, advertised)).toBe(true);
    expect(isModelAdvertised({ engine: "codex", model: "gpt-9" }, advertised)).toBe(false);
    expect(isModelAdvertised({ engine: "claude", model: "claude-opus-5-6" }, advertised)).toBe(
      true,
    );
    expect(isModelAdvertised({ engine: "codex", model: null }, advertised)).toBe(true);
  });
});

it("routing_update_proposal の解決は local と full だけに許可する", () => {
  const authorize = (scope: "local" | "full" | "supervisor") =>
    authorizeDecisionResolution({
      scope,
      kind: "question",
      decisionReason: ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
    });
  expect(authorize("local")).toEqual({ allowed: true });
  expect(authorize("full")).toEqual({ allowed: true });
  expect(authorize("supervisor")).toMatchObject({
    allowed: false,
    code: "REMOTE_SCOPE_FORBIDDEN",
  });
});
