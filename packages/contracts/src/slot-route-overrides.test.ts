import { describe, expect, it } from "vitest";
import { ALL_ENGINE_IDS } from "./engines.js";
import {
  ALL_ROUTING_PRESETS,
  ALL_ROUTING_SLOTS,
  buildPresetPolicy,
  computeRoutingPolicyHash,
  mirroredSlotProfileId,
  parseRoutingUpdatePatch,
  parseSlotRouteOverrideInput,
  parseSlotRouteOverrides,
  previewProjectRoutingSlots,
  type ResolveWorkerRouteInput,
  resolveWorkerRoute,
  type SlotRouteOverride,
  slotRouteOverridesFromProfiles,
  toSlotRouteOverride,
} from "./routing.js";

const opus: SlotRouteOverride = {
  engine: "claude",
  model: "claude-opus-5-6",
  effort: "high",
  source: "user",
  updatedAt: 1,
};
const codexCustom: SlotRouteOverride = {
  engine: "codex",
  model: "gpt-next",
  effort: "high",
  source: "user",
  updatedAt: 1,
};
const strict = (route: SlotRouteOverride): SlotRouteOverride => ({
  ...route,
  onUnavailable: "strict",
});

function route(input: Partial<ResolveWorkerRouteInput>) {
  return resolveWorkerRoute({
    role: "implement",
    defaultWorkerEngine: "codex",
    nowMs: 500,
    ...input,
  });
}

describe("slotRouteOverrides の経路解決", () => {
  it("visual に固定した Claude のモデルを使い、そのレビューは別のモデル系統へ割り当てる", () => {
    const visual = route({ workClass: "visual", slotRouteOverrides: { visual: opus } });
    expect(visual).toMatchObject({
      ok: true,
      routing: {
        slot: "visual",
        profileId: "custom:claude:claude-opus-5-6:high",
        engine: "claude",
        model: "claude-opus-5-6",
        effort: "high",
        family: "anthropic",
        skipped: [],
      },
    });
    if (!visual.ok) throw new Error(visual.message);
    const review = route({ role: "review", authorFamilies: [visual.routing.family] });
    expect(review).toMatchObject({ ok: true, routing: { independence: "independent" } });
    if (review.ok) expect(review.routing.family).not.toBe("anthropic");
  });

  it("family は engine ではなくモデルから導出し、独立レビューの判定に使う", () => {
    const review = { ...opus, engine: "antigravity" as const, model: "claude-opus-5-6" };
    expect(
      route({
        role: "review",
        authorFamilies: ["anthropic"],
        slotRouteOverrides: { review },
      }),
    ).toMatchObject({
      ok: true,
      routing: {
        family: "openai",
        skipped: [
          { engine: "antigravity", family: "anthropic", reason: "separation_conflict" },
          { engine: "claude", reason: "separation_conflict" },
        ],
      },
    });
    expect(
      route({
        role: "review",
        authorFamilies: ["anthropic"],
        slotRouteOverrides: { review: strict(review) },
      }),
    ).toMatchObject({ ok: false, code: "NO_INDEPENDENT_REVIEWER" });
  });

  it("提供されていないモデルは fallback なら次の候補へ進み、strict なら止まる", () => {
    const advertisedModels = { codex: ["gpt-5"] };
    const skipped = {
      profileId: "custom:codex:gpt-next:high",
      engine: "codex",
      family: "openai",
      model: "gpt-next",
      reason: "model_not_advertised",
    };
    expect(
      route({ slotRouteOverrides: { implement: codexCustom }, advertisedModels }),
    ).toMatchObject({ ok: true, routing: { profileId: "impl-codex-high", skipped: [skipped] } });
    expect(
      route({ slotRouteOverrides: { implement: strict(codexCustom) }, advertisedModels }),
    ).toMatchObject({ ok: false, code: "NO_ROUTE", skipped: [skipped] });
  });

  it.each([
    ["未取得", undefined],
    ["別エンジンだけ取得済み", { grok: ["grok-4"] }],
    ["空の一覧", { codex: [] }],
    ["大文字小文字だけが違う", { codex: ["GPT-Next"] }],
  ])("モデル一覧が%sなら固定したモデルを通す", (_label, advertisedModels) => {
    expect(
      route({
        slotRouteOverrides: { implement: strict(codexCustom) },
        ...(advertisedModels ? { advertisedModels } : {}),
      }),
    ).toMatchObject({ ok: true, routing: { model: "gpt-next", skipped: [] } });
  });

  it("エンジンがない、または利用制限中のときも onUnavailable に従う", () => {
    const open = {
      claude: {
        engine: "claude" as const,
        state: "open" as const,
        consecutiveQuotaErrors: 2,
        openedAt: 100,
        cooldownUntil: 10_000,
        lastError: "quota",
      },
    };
    const unavailable = [
      { reason: "not_installed", state: { installedEngines: { claude: false } } },
      { reason: "breaker_open", state: { engineCircuits: open } },
    ];
    for (const { reason, state } of unavailable) {
      expect(route({ slotRouteOverrides: { implement: opus }, ...state })).toMatchObject({
        ok: true,
        routing: { profileId: "impl-codex-high", skipped: [{ reason }, { reason }] },
      });
      const stopped = route({ slotRouteOverrides: { implement: strict(opus) }, ...state });
      expect(stopped).toMatchObject({ ok: false, code: "NO_ROUTE", skipped: [{ reason }] });
      expect(stopped.ok ? 0 : stopped.skipped.length).toBe(1);
    }
  });

  it("明示した profileId、slotRouteOverrides、slotProfileOverrides の順に優先する", () => {
    const overrides = {
      slotRouteOverrides: { implement: opus },
      slotProfileOverrides: { implement: "impl-grok-high", visual: "visual-claude-high" },
    };
    expect(route({ ...overrides, profileId: "impl-codex-low" })).toMatchObject({
      routing: { profileId: "impl-codex-low", requestedProfileId: "impl-codex-low" },
    });
    expect(route(overrides)).toMatchObject({ routing: { model: "claude-opus-5-6" } });
    expect(route({ ...overrides, workClass: "visual" })).toMatchObject({
      routing: { profileId: "visual-claude-high" },
    });
  });

  it("固定していても高リスクのパスと品質失敗の再試行は implement_hard へ昇格する", () => {
    const slotRouteOverrides = { implement: strict(codexCustom), implement_hard: opus };
    expect(route({ slotRouteOverrides, targetPaths: ["db/migrations/1.sql"] })).toMatchObject({
      routing: { slot: "implement_hard", model: "claude-opus-5-6" },
    });
    expect(
      route({
        slotRouteOverrides,
        retryOf: { threadId: "t", heldSlot: "implement", failureKind: "quality" },
      }),
    ).toMatchObject({
      routing: { slot: "implement_hard", slotReason: "retry_quality_escalation" },
    });
  });
});

describe('workClass: "perf"', () => {
  const perf = (extra: Partial<ResolveWorkerRouteInput> = {}) =>
    route({ workClass: "perf", ...extra });

  it.each(ALL_ROUTING_PRESETS)("%s では既定の Worker にかかわらず Neon を優先する", (preset) => {
    for (const engine of ALL_ENGINE_IDS) {
      const { slots } = buildPresetPolicy(preset, engine);
      expect(Object.isFrozen(slots.visual)).toBe(true);
      expect(Object.isFrozen(slots.perf)).toBe(true);
      expect(slots.perf).toEqual([
        "perf-agy-neon",
        "perf-agy",
        "impl-codex-xhigh",
        "impl-claude-high",
      ]);
      expect(perf({ preset, defaultWorkerEngine: engine })).toMatchObject({
        ok: true,
        readOnly: false,
        routing: {
          slot: "perf",
          slotReason: "workClass:perf",
          profileId: "perf-agy-neon",
          engine: "antigravity",
          model: "gemini-4-neon-high",
          effort: "high",
          family: "google",
        },
      });
    }
  });

  it("Neon が一覧にないときは同じエンジンを使い、未導入なら Codex、Claude の順に試す", () => {
    expect(perf({ advertisedModels: { antigravity: ["gemini-3-pro-high"] } })).toMatchObject({
      routing: {
        slot: "perf",
        profileId: "perf-agy",
        model: null,
        skipped: [{ profileId: "perf-agy-neon", reason: "model_not_advertised" }],
      },
    });
    expect(perf({ installedEngines: { antigravity: false } })).toMatchObject({
      routing: { slot: "perf", profileId: "impl-codex-xhigh" },
    });
    expect(perf({ installedEngines: { antigravity: false, codex: false } })).toMatchObject({
      routing: { slot: "perf", profileId: "impl-claude-high" },
    });
  });

  it.each([
    ["perf", "visual", "perf-agy"],
    ["visual", "perf", "visual-claude-high"],
  ] as const)(
    "可用性エラー後の %s に %s を指定しても元の固定を維持する",
    (heldSlot, workClass, profileId) => {
      const input = {
        workClass,
        retryOf: { threadId: "t", heldSlot, failureKind: "availability" },
        slotProfileOverrides: { perf: "perf-agy", visual: "visual-claude-high" },
      } as const;
      expect(route(input)).toMatchObject({
        routing: { slot: heldSlot, slotReason: `retry_held:${heldSlot}`, profileId },
      });
      expect(route({ ...input, targetPaths: ["src/auth/login.ts"] })).toMatchObject({
        routing: { slot: "implement_hard", slotReason: "path_rule:**/auth/**" },
      });
    },
  );

  it("可用性による再試行で perf を維持し、高リスクのパスと品質失敗では昇格する", () => {
    const retry = { threadId: "t", heldSlot: "perf" } as const;
    expect(route({ retryOf: { ...retry, failureKind: "availability" } })).toMatchObject({
      routing: { slot: "perf", slotReason: "retry_held:perf" },
    });
    expect(perf({ retryOf: { ...retry, failureKind: "quality" } })).toMatchObject({
      routing: { slot: "implement_hard", slotReason: "retry_quality_escalation" },
    });
    for (const path of [
      "db/migrations/1.sql",
      "src/auth/a.ts",
      "src/security/b.ts",
      "db/schema.ts",
    ]) {
      expect(
        perf({ targetPaths: [path], slotRouteOverrides: { perf: strict(opus) } }),
      ).toMatchObject({
        routing: { slot: "implement_hard", slotReason: expect.stringMatching(/^path_rule:/) },
      });
    }
  });

  it("保存済みの visual-agy と perf の固定を独立して扱う", () => {
    const pins = { slotProfileOverrides: { visual: "visual-agy", perf: "perf-agy" } };
    expect(route({ ...pins, workClass: "visual" })).toMatchObject({
      routing: { profileId: "visual-agy" },
    });
    expect(perf(pins)).toMatchObject({ routing: { profileId: "perf-agy" } });
  });
});

describe('role: "chore"', () => {
  const chores = ["chore-grok-fast", "chore-codex-low", "chore-claude-low", "chore-agy"];
  const chore = (extra: Partial<ResolveWorkerRouteInput> = {}) =>
    route({ role: "chore", ...extra });

  it.each(ALL_ROUTING_PRESETS)("%s では既定エンジンに関係なく同じ候補列を使う", (preset) => {
    for (const engine of ALL_ENGINE_IDS)
      expect(buildPresetPolicy(preset, engine).slots.chore).toEqual(chores);
    expect(chore({ preset })).toMatchObject({
      ok: true,
      readOnly: false,
      routing: {
        slot: "chore",
        slotReason: "role:chore",
        profileId: "chore-grok-fast",
        engine: "grok",
        model: null,
        effort: "low",
        family: "xai",
        independence: null,
      },
    });
  });

  it("高リスクのパス、workClass、品質失敗の再試行があっても昇格しない", () => {
    const targetPaths = ["db/migrations/1.sql"];
    expect(route({ targetPaths })).toMatchObject({ routing: { slot: "implement_hard" } });
    for (const extra of [
      { targetPaths },
      { targetPaths: ["ops/logs"], highRiskGlobs: ["**"] },
      { workClass: "high_repair_cost" },
      { workClass: "visual" },
      { retryOf: { threadId: "t", heldSlot: "chore", failureKind: "quality" } },
      { retryOf: { threadId: "t", heldSlot: "implement_hard", failureKind: "quality" } },
    ] as const)
      expect(chore(extra)).toMatchObject({
        ok: true,
        readOnly: false,
        routing: { slot: "chore", slotReason: "role:chore", profileId: "chore-grok-fast" },
      });
  });

  it("使えない候補を順に飛ばし、固定と strict にも従う", () => {
    expect(chore({ installedEngines: { grok: false, codex: false } })).toMatchObject({
      routing: {
        profileId: "chore-claude-low",
        skipped: [{ engine: "grok" }, { engine: "codex" }],
      },
    });
    expect(chore({ slotRouteOverrides: { chore: opus } })).toMatchObject({
      readOnly: false,
      routing: { slot: "chore", model: "claude-opus-5-6" },
    });
    // 別のスロットの固定は影響しない。
    expect(chore({ slotRouteOverrides: { implement: opus, explore: opus } })).toMatchObject({
      routing: { profileId: "chore-grok-fast" },
    });
    expect(chore({ slotProfileOverrides: { chore: "chore-agy" } })).toMatchObject({
      routing: { profileId: "chore-agy" },
    });
    const installedEngines = { claude: false };
    expect(chore({ slotRouteOverrides: { chore: opus }, installedEngines })).toMatchObject({
      routing: {
        profileId: "chore-grok-fast",
        skipped: [{ reason: "not_installed" }, { reason: "not_installed" }],
      },
    });
    expect(chore({ slotRouteOverrides: { chore: strict(opus) }, installedEngines })).toMatchObject({
      ok: false,
      code: "NO_ROUTE",
    });
  });

  it("保存データの読み込みと変更案の検証でも chore を受け付ける", () => {
    expect(parseSlotRouteOverrides({ chore: opus })).toEqual({
      chore: { ...opus, onUnavailable: "fallback" },
    });
    const updates = ALL_ROUTING_SLOTS.map((slot) => ({ slot, target: null }));
    expect(parseRoutingUpdatePatch({ source: "research", summary: "x", updates })).toMatchObject({
      ok: true,
      value: { updates },
    });
  });
});

describe("computeRoutingPolicyHash", () => {
  const policy = buildPresetPolicy("balanced", "codex");
  const base = computeRoutingPolicyHash(policy);

  it("上書きがなければ従来の値を保ち、経路が変わる上書きで値が変わる", () => {
    expect(computeRoutingPolicyHash(policy, {})).toBe(base);
    expect(computeRoutingPolicyHash(policy, { slotRouteOverrides: {} })).toBe(base);
    const hashes = [
      base,
      computeRoutingPolicyHash(policy, { slotRouteOverrides: { visual: opus } }),
      computeRoutingPolicyHash(policy, { slotRouteOverrides: { visual: strict(opus) } }),
      computeRoutingPolicyHash(policy, { slotRouteOverrides: { implement: opus } }),
      computeRoutingPolicyHash(policy, {
        slotRouteOverrides: { visual: { ...opus, effort: "max" } },
      }),
      computeRoutingPolicyHash(policy, {
        slotProfileOverrides: { visual: "visual-claude-high" },
      }),
    ];
    expect(new Set(hashes).size).toBe(hashes.length);
    // 上書き付きの計算が、上書きなしのキャッシュを汚さない。
    expect(computeRoutingPolicyHash(policy)).toBe(base);
  });

  it("キーの順序やメモ、更新時刻には左右されない", () => {
    expect(
      computeRoutingPolicyHash(policy, {
        slotRouteOverrides: { visual: opus, implement: codexCustom },
      }),
    ).toBe(
      computeRoutingPolicyHash(policy, {
        slotRouteOverrides: {
          implement: { ...codexCustom, note: "memo", updatedAt: 99 },
          visual: opus,
        },
      }),
    );
  });

  it("resolveWorkerRoute の policyHash に反映する", () => {
    const plain = route({});
    const pinned = route({ slotRouteOverrides: { visual: opus } });
    if (!plain.ok || !pinned.ok) throw new Error("unexpected route failure");
    expect(plain.routing.policyHash).toBe(base);
    expect(pinned.routing.policyHash).not.toBe(base);
  });
});

describe("previewProjectRoutingSlots", () => {
  it("固定の内容、由来、利用不可時の動作、スキップ理由を返す", () => {
    const preview = previewProjectRoutingSlots({
      preset: "balanced",
      defaultWorkerEngine: "codex",
      requireIndependentReview: true,
      slotRouteOverrides: { visual: opus, implement: codexCustom, explore: strict(codexCustom) },
      advertisedModels: { codex: ["gpt-5"] },
    });
    const bySlot = new Map(preview.map((entry) => [entry.slot, entry]));
    expect(bySlot.get("visual")).toMatchObject({
      resolved: { engine: "claude", model: "claude-opus-5-6", effort: "high", family: "anthropic" },
      pinned: { source: "user", onUnavailable: "fallback" },
      selectionReason: "Pinned slot route",
    });
    expect(bySlot.get("implement")).toMatchObject({
      resolved: { id: "impl-codex-high" },
      selectionReason: "Fallback (codex: model_not_advertised)",
      skipped: [{ model: "gpt-next", reason: "model_not_advertised" }],
    });
    expect(bySlot.get("explore")).toMatchObject({
      resolved: null,
      fallbacks: [],
      pinned: { onUnavailable: "strict" },
    });
    expect(bySlot.get("review")?.pinned).toBeNull();
  });
});

describe("入力の検証と変換", () => {
  it.each([
    ["オブジェクトではない", []],
    ["不正なエンジン", { engine: "constructor" }],
    ["空のモデル", { engine: "claude", model: " " }],
    ["長すぎるモデル", { engine: "claude", model: "a".repeat(129) }],
    ["ハイフンで始まるモデル", { engine: "claude", model: "--help" }],
    ["制御文字", { engine: "claude", model: "opus\u0000" }],
    ["長すぎる effort", { engine: "claude", effort: "a".repeat(33) }],
    ["長すぎるメモ", { engine: "claude", note: "a".repeat(201) }],
    ["改行を含むメモ", { engine: "claude", note: "a\nb" }],
    ["不正な由来", { engine: "claude", source: "admin" }],
    ["不正な利用不可時の動作", { engine: "claude", onUnavailable: "retry" }],
    ["未知のプロファイル", { engine: "claude", profileId: "toString" }],
    ["プロトタイプキー", JSON.parse('{"engine":"claude","__proto__":{"model":"x"}}')],
  ])("%sを拒否する", (_label, input) => {
    expect(parseSlotRouteOverrideInput(input).ok).toBe(false);
  });

  it("上限ちょうどの値を受け入れ、既知の項目だけを残す", () => {
    const parsed = parseSlotRouteOverrideInput({
      engine: "claude",
      model: "a".repeat(128),
      effort: "b".repeat(32),
      note: "c".repeat(200),
      family: "openai",
    });
    expect(parsed).toEqual({
      ok: true,
      value: {
        engine: "claude",
        model: "a".repeat(128),
        effort: "b".repeat(32),
        note: "c".repeat(200),
      },
    });
  });

  it("保存データの不正なスロットと項目だけを捨てる", () => {
    const raw = JSON.parse(
      `{"__proto__":{"engine":"claude"},"constructor":{"engine":"claude"},"unknown":{"engine":"claude"},
        "review":{"engine":"nope"},"visual":${JSON.stringify(opus)}}`,
    );
    expect(parseSlotRouteOverrides(raw)).toEqual({
      visual: { ...opus, onUnavailable: "fallback" },
    });
    expect(parseSlotRouteOverrides({ review: { engine: "nope" } })).toBeUndefined();
    expect(parseSlotRouteOverrides(null)).toBeUndefined();
  });

  it("継承されたスロットは固定として扱わない", () => {
    const inherited = Object.create({ implement: opus }) as { implement?: SlotRouteOverride };
    expect(route({ slotRouteOverrides: inherited })).toMatchObject({
      routing: { profileId: "impl-codex-high" },
    });
  });

  it("組み込みと一致する固定だけを旧形式へ写し、旧形式からも変換できる", () => {
    const builtin = toSlotRouteOverride(
      { profileId: "impl-claude-high", engine: "claude", model: null, effort: "high" },
      7,
    );
    expect(builtin).toEqual({
      profileId: "impl-claude-high",
      engine: "claude",
      model: null,
      effort: "high",
      source: "user",
      onUnavailable: "fallback",
      updatedAt: 7,
    });
    expect(mirroredSlotProfileId(builtin)).toBe("impl-claude-high");
    const mismatched = toSlotRouteOverride({ ...builtin, model: "claude-opus-5-6" }, 7);
    expect(mismatched.profileId).toBeUndefined();
    expect(mirroredSlotProfileId(mismatched)).toBeNull();
    expect(
      slotRouteOverridesFromProfiles(
        { implement: "impl-claude-high", review: "constructor" },
        "recommendation",
        7,
      ),
    ).toEqual({ implement: { ...builtin, source: "recommendation" } });
  });
});
