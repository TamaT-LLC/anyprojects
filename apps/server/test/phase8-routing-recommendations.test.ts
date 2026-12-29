import {
  authorizeDecisionResolution,
  buildPresetPolicy,
  type Decision,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RoutingOutcome,
  type RoutingSlot,
  type Thread,
} from "@anyprojects/contracts";
import { describe, expect, it } from "vitest";
import type { EvidenceDecisionContext } from "../src/orchestrator/evidence.js";
import {
  buildRoutingRecommendationDecision,
  computeRoutingOutcomeUtility,
  computeSlotRoutingRecommendations,
  parseRoutingRecommendationMetadata,
  ROUTING_RECOMMENDATION_DECISION_REASON,
  summarizeRecentRoutingOutcomes,
} from "../src/orchestrator/routing-recommendations.js";

let outcomeCounter = 0;

function makeOutcome(overrides: Partial<RoutingOutcome> = {}): RoutingOutcome {
  outcomeCounter += 1;
  return {
    id: `ro-${outcomeCounter}`,
    projectId: "proj-1",
    repoId: "repo-a",
    threadId: `thread-${outcomeCounter}`,
    slot: "implement",
    profileId: "impl-codex-high",
    engine: "codex",
    family: "openai",
    firstPassVerified: true,
    repairAttempts: 0,
    finalVerified: true,
    adopted: false,
    arenaGroupId: null,
    recordedAt: 1_700_000_000_000 + outcomeCounter * 1000,
    ...overrides,
  };
}

function makeClaudeOutcome(overrides: Partial<RoutingOutcome> = {}): RoutingOutcome {
  return makeOutcome({
    profileId: "impl-claude-high",
    engine: "claude",
    family: "anthropic",
    ...overrides,
  });
}

function makeWorkerThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "worker-active-1",
    projectId: "proj-1",
    repoId: "repo-a",
    role: "worker",
    origin: "spawned",
    arenaGroupId: null,
    parentThreadId: "coord-1",
    forkFromSeq: null,
    title: "Active worker",
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: "running",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function makeCtx(now = 1_700_000_500_000): EvidenceDecisionContext {
  let seq = 0;
  return {
    now,
    commandId: "cmd-routing-rec",
    nextId: () => `dec-${++seq}`,
  };
}

describe("Phase 8 Confounder-Separated Outcome-Fed Routing Engine (AC-803)", () => {
  it("レビューの差し戻しを 1 回 0.08、最大 3 回まで減点し、記録がなければ従来の値を保つ", () => {
    const utility = (reviewRejectCount?: number, base: Partial<RoutingOutcome> = {}) =>
      computeRoutingOutcomeUtility(
        makeOutcome({ ...base, ...(reviewRejectCount !== undefined ? { reviewRejectCount } : {}) }),
      );
    // 従来の式をそのまま計算し、丸め誤差を含めて一致することを確かめる。
    for (const firstPassVerified of [true, false, null])
      for (const finalVerified of [true, false, null])
        for (const adopted of [true, false])
          for (const repairAttempts of [0, 1, 2, 3, 4]) {
            const base = { firstPassVerified, finalVerified, adopted, repairAttempts };
            const legacy =
              finalVerified === false
                ? 0
                : Math.max(
                    0,
                    Math.min(
                      1,
                      (firstPassVerified ? 0.5 : 0) +
                        (finalVerified ? 0.35 : 0) +
                        (adopted ? 0.25 : 0) -
                        Math.min(repairAttempts, 3) * 0.1,
                    ),
                  );
            for (const count of [undefined, 0, Number.NaN, -1, Number.POSITIVE_INFINITY])
              expect(utility(count, base)).toBe(legacy);
          }
    expect(utility(1)).toBeCloseTo(0.77, 10);
    expect(utility(3)).toBeCloseTo(0.61, 10);
    expect(utility(4)).toBe(utility(3));
    expect(utility(3, { firstPassVerified: null, finalVerified: null })).toBe(0);
    expect(utility(1, { finalVerified: false })).toBe(0);
  });

  describe("モデルの世代", () => {
    const old = { actualModel: "claude-sonnet-4-5" };
    const current = { actualModel: "claude-opus-5-6" };
    const failed = { firstPassVerified: false, finalVerified: false };
    const times = (count: number, make: () => RoutingOutcome) =>
      Array.from({ length: count }, make);
    const recommend = (
      outcomes: readonly RoutingOutcome[],
      extra: Partial<Parameters<typeof computeSlotRoutingRecommendations>[0]> = {},
    ) =>
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: buildPresetPolicy("balanced", "codex"),
        outcomes,
        now: 1,
        ...extra,
      });
    const weakCodex = () => makeOutcome({ firstPassVerified: false, repairAttempts: 2 });

    it("旧世代の失敗を、同じプロファイルで動く新世代の成績に混ぜない", () => {
      const codex = times(4, weakCodex);
      const before = times(8, () => makeClaudeOutcome({ ...old, ...failed }));
      const after = times(4, () => makeClaudeOutcome({ ...current, adopted: true }));
      expect(recommend([...codex, ...before])).toEqual([]);
      const [rec, ...rest] = recommend([...codex, ...before, ...after]);
      expect(rest).toEqual([]);
      expect(rec).toMatchObject({
        recommendedProfileId: "impl-claude-high",
        sampleSize: 4,
        slotSampleSize: 8,
        rawPassRate: 1,
      });
      // 旧世代の記録がまったくない場合と同じ結果になる。
      expect(rec).toEqual(recommend([...codex, ...after])[0]);
      // モデル不明の古い記録も、世代が分かれた後は混ぜない。
      const unknown = times(5, () => makeClaudeOutcome(failed));
      expect(recommend([...unknown, ...codex, ...before, ...after])[0]).toEqual(rec);
    });

    it("旧世代の好成績だけを根拠に、新世代を勧めない", () => {
      const codex = times(4, weakCodex);
      const before = times(8, () => makeClaudeOutcome({ ...old, adopted: true }));
      expect(recommend([...codex, ...before])).toHaveLength(1);
      expect(
        recommend([
          ...codex,
          ...before,
          ...times(4, () => makeClaudeOutcome({ ...current, ...failed })),
        ]),
      ).toEqual([]);
      expect(recommend([...codex, ...before, makeClaudeOutcome(current)])).toEqual([]);
    });

    it("使用中のモデルが切り替わった直後は、実績がたまるまで変更を勧めない", () => {
      const claude = times(6, () => makeClaudeOutcome({ ...current, adopted: true }));
      const before = times(6, () => makeOutcome({ actualModel: "gpt-5" }));
      const next = (count: number) =>
        times(count, () => makeOutcome({ actualModel: "gpt-6", ...failed }));
      expect(recommend([...claude, ...before, ...next(1)])).toEqual([]);
      expect(recommend([...claude, ...before, ...next(3)])).toHaveLength(1);
    });

    it("別エンジンへ引き継いだ Worker のモデルを、元のプロファイルの最新世代とみなさない", () => {
      const codex = times(4, weakCodex);
      const native = [
        ...times(4, () => makeClaudeOutcome({ ...old, ...failed })),
        ...times(4, () => makeClaudeOutcome({ ...current, adopted: true })),
      ];
      const handedOver = makeClaudeOutcome({
        engine: "codex",
        family: "openai",
        actualModel: "gpt-6",
        ...failed,
      });
      expect(recommend([...codex, ...native, handedOver])[0]).toMatchObject({
        recommendedProfileId: "impl-claude-high",
        sampleSize: 4,
        rawPassRate: 1,
      });
    });

    it("別エンジンへ引き継いだ記録が混ざっても、1 世代のプロファイルを分割しない", () => {
      const codex = times(4, weakCodex);
      const legacy = times(3, () => makeClaudeOutcome({ actualModel: null, adopted: true }));
      const native = times(3, () => makeClaudeOutcome({ ...current, adopted: true }));
      const handedOver = makeClaudeOutcome({
        engine: "codex",
        family: "openai",
        actualModel: "gpt-6",
        adopted: true,
      });
      const outcomes = [...codex, ...legacy, ...native, handedOver];
      const [rec] = recommend(outcomes);
      expect(rec).toMatchObject({ sampleSize: 7, slotSampleSize: 11 });
      // 根拠の世代を除き、モデルの記録がない従来の集計と同じ結果になる。
      expect(rec).toEqual({
        ...recommend(outcomes.map((outcome) => ({ ...outcome, actualModel: null })))[0],
        recommendedActualModel: current.actualModel,
      });
    });

    it("別エンジンで同じモデルが動いた実績を、最新世代の標本に数えない", () => {
      const codex = times(4, weakCodex);
      const before = times(4, () => makeClaudeOutcome({ ...old, adopted: true }));
      const native = (count: number) =>
        times(count, () => makeClaudeOutcome({ ...current, adopted: true }));
      const handedOver = times(2, () =>
        makeClaudeOutcome({ ...current, engine: "antigravity", adopted: true }),
      );
      expect(recommend([...codex, ...before, ...native(1), ...handedOver])).toEqual([]);
      expect(recommend([...codex, ...before, ...native(3), ...handedOver])).toMatchObject([
        { recommendedProfileId: "impl-claude-high", sampleSize: 3 },
      ]);
    });

    it("同時刻の実績は、渡された順によらず同じ結果になる", () => {
      const recordedAt = 1_700_000_000_000;
      const same = (outcome: RoutingOutcome, id: string) => ({ ...outcome, id, recordedAt });
      const outcomes = [
        ...times(5, () => makeOutcome({ firstPassVerified: false })).map((outcome, index) =>
          same({ ...outcome, repairAttempts: index % 4 }, `a-${index}`),
        ),
        ...times(4, () => makeClaudeOutcome({ ...old, ...failed })).map((outcome, index) =>
          same(outcome, `b-${index}`),
        ),
        ...times(4, () => makeClaudeOutcome({ ...current, adopted: true })).map((outcome, index) =>
          same({ ...outcome, reviewRejectCount: index }, `c-${index}`),
        ),
      ];
      const reversed = [...outcomes].reverse();
      const expected = recommend(outcomes);
      expect(expected).toMatchObject([{ recommendedProfileId: "impl-claude-high", sampleSize: 4 }]);
      expect(recommend(reversed)).toEqual(expected);

      // 直近 50 件の境界と内訳の並びも変わらない。
      const many = Array.from({ length: 60 }, (_, index) =>
        same(makeClaudeOutcome({ actualModel: `claude-${index % 12}` }), `d-${index}`),
      );
      const summary = summarizeRecentRoutingOutcomes(many, "proj-1");
      expect(summary.slots[0]).toMatchObject({ sampleSize: 50, omittedGenerations: 4 });
      expect(summarizeRecentRoutingOutcomes([...many].reverse(), "proj-1")).toEqual(summary);
    });

    it("記録されたモデルが 1 種類以下なら、従来の集計と一致する", () => {
      const legacy = [
        ...times(4, weakCodex),
        ...times(2, () => makeClaudeOutcome(failed)),
        ...times(6, () => makeClaudeOutcome({ adopted: true })),
      ];
      const expected = recommend(legacy);
      expect(expected).toHaveLength(1);
      const nulls = { actualModel: null, actualEffort: null, reviewRejectCount: 0 };
      expect(recommend(legacy.map((outcome) => ({ ...outcome, ...nulls })))).toEqual(expected);
      // 移行前の不明な記録と、移行後の 1 世代は分けない。
      expect(
        recommend(
          legacy.map((outcome, index) =>
            outcome.engine === "claude" && index > 7 ? { ...outcome, ...current } : outcome,
          ),
        ),
      ).toEqual([{ ...expected[0], recommendedActualModel: current.actualModel }]);
    });

    it("世代が分かれても、ユーザーが固定したスロットには推薦を出さない", () => {
      const outcomes = [
        ...times(4, weakCodex),
        ...times(4, () => makeClaudeOutcome({ ...old, ...failed })),
        ...times(4, () => makeClaudeOutcome({ ...current, adopted: true })),
      ];
      const pin = (source: "user" | "recommendation") => ({
        slotRouteOverrides: {
          implement: {
            profileId: "impl-codex-high",
            engine: "codex",
            model: null,
            effort: "high",
            source,
            updatedAt: 1,
          },
        } as const,
      });
      expect(recommend(outcomes, pin("recommendation"))).toHaveLength(1);
      expect(recommend(outcomes, pin("user"))).toEqual([]);
    });

    it("perf の代替候補の実績を実装と分け、候補外のプロファイルを推薦しない", () => {
      const slot = "perf";
      const neon = {
        slot,
        profileId: "perf-agy-neon",
        engine: "antigravity",
        family: "google",
      } as const;
      const base = times(4, () => makeOutcome({ ...neon, ...failed }));
      const good = times(4, () =>
        makeOutcome({ slot, profileId: "impl-codex-xhigh", adopted: true }),
      );
      const outcomes = [...base, ...good, makeOutcome()];
      expect(recommend(outcomes)).toMatchObject([
        { slot, recommendedProfileId: "impl-codex-xhigh" },
      ]);
      expect(recommend([...base, ...times(4, () => makeOutcome({ slot, adopted: true }))])).toEqual(
        [],
      );
      const summary = summarizeRecentRoutingOutcomes(outcomes, "proj-1");
      expect(summary.slots.find((row) => row.slot === slot)?.sampleSize).toBe(8);
      expect(summary.slots.find((row) => row.slot === "implement")?.sampleSize).toBe(1);
    });

    it("chore には chore 用のプロファイルだけを勧める", () => {
      const slot = "chore";
      const grok = { slot, profileId: "chore-grok-fast", engine: "grok", family: "xai" } as const;
      const base = times(4, () => makeOutcome({ ...grok, ...failed }));
      const good = { slot, adopted: true };
      expect(
        recommend([
          ...base,
          ...times(4, () => makeOutcome({ ...good, profileId: "chore-codex-low" })),
        ]),
      ).toMatchObject([{ slot, recommendedProfileId: "chore-codex-low" }]);
      expect(recommend([...base, ...times(4, () => makeOutcome(good))])).toEqual([]);
    });
  });

  it("実際に動いた組ごとに内訳を出し、件数に上限を設ける", () => {
    const make = (overrides: Partial<RoutingOutcome>) =>
      makeOutcome({ slot: "visual", ...overrides });
    const opus = {
      engine: "claude",
      family: "anthropic",
      profileId: "visual-claude-high",
      actualModel: "claude-opus-5-6",
      actualEffort: "high",
    } as const;
    const gemini = {
      engine: "antigravity",
      family: "google",
      profileId: "visual-agy",
      actualModel: "gemini-3-pro",
      actualEffort: "high",
    } as const;
    const outcomes = [
      make({ ...gemini, finalVerified: false, repairAttempts: 2, reviewRejectCount: 1 }),
      make({ ...gemini, adopted: true, repairAttempts: 1 }),
      make({ ...opus, adopted: true, reviewRejectCount: 1 }),
      make({ ...opus, finalVerified: null }),
      make({ engine: "claude" }),
    ];
    const visual = (list: readonly RoutingOutcome[]) =>
      summarizeRecentRoutingOutcomes(list, "proj-1").slots.find(({ slot }) => slot === "visual");
    expect(visual(outcomes)).toEqual({
      slot: "visual",
      sampleSize: 5,
      verdictCount: 4,
      verifiedCount: 3,
      passRate: 0.75,
      firstPassVerifiedCount: 4,
      firstPassRate: 1,
      adoptedCount: 2,
      cleanReviewCount: 2,
      cleanReviewRate: 0.5,
      avgRepairAttempts: 0.6,
      generations: [
        {
          profileId: "impl-codex-high",
          engine: "claude",
          actualModel: null,
          actualEffort: null,
          isCurrentGeneration: true,
          sampleSize: 1,
          verdictCount: 1,
          verifiedCount: 1,
          passRate: 1,
          firstPassVerifiedCount: 1,
          firstPassRate: 1,
          adoptedCount: 0,
          cleanReviewCount: 1,
          cleanReviewRate: 1,
          avgRepairAttempts: 0,
          adoptRate: 0,
          avgRepairs: 0,
          avgReviewRejects: 0,
        },
        {
          profileId: "visual-claude-high",
          engine: "claude",
          actualModel: "claude-opus-5-6",
          actualEffort: "high",
          isCurrentGeneration: true,
          sampleSize: 2,
          verdictCount: 1,
          verifiedCount: 1,
          passRate: 1,
          firstPassVerifiedCount: 1,
          firstPassRate: 1,
          adoptedCount: 1,
          cleanReviewCount: 0,
          cleanReviewRate: 0,
          avgRepairAttempts: 0,
          adoptRate: 0.5,
          avgRepairs: 0,
          avgReviewRejects: 0.5,
        },
        {
          profileId: "visual-agy",
          engine: "antigravity",
          actualModel: "gemini-3-pro",
          actualEffort: "high",
          isCurrentGeneration: true,
          sampleSize: 2,
          verdictCount: 2,
          verifiedCount: 1,
          passRate: 0.5,
          firstPassVerifiedCount: 2,
          firstPassRate: 1,
          adoptedCount: 1,
          cleanReviewCount: 1,
          cleanReviewRate: 0.5,
          avgRepairAttempts: 1.5,
          adoptRate: 0.5,
          avgRepairs: 1.5,
          avgReviewRejects: 0.5,
        },
      ],
      omittedGenerations: 0,
    });
    const many = Array.from({ length: 60 }, (_, index) =>
      make({ ...opus, actualModel: `${index}-${"m".repeat(300)}` }),
    );
    const bounded = visual(many);
    expect(bounded).toMatchObject({ sampleSize: 50, omittedGenerations: 42 });
    expect(bounded?.generations).toHaveLength(8);
    expect(bounded?.generations[0]?.actualModel).toMatch(/^59-m{125}$/);
  });

  it("プロファイルと世代を分け、推薦に使う世代だけを現行とする", () => {
    const old = { actualModel: "claude-sonnet-4-5" };
    const current = { actualModel: "claude-opus-5-6" };
    const implement = (list: readonly RoutingOutcome[]) => {
      const slot = summarizeRecentRoutingOutcomes(list, "proj-1").slots[0];
      if (!slot) throw new Error("スロットがない");
      return slot;
    };
    const generations = implement([
      makeClaudeOutcome({ actualModel: null }),
      makeClaudeOutcome(old),
      makeClaudeOutcome(current),
      // 同じモデルでも、別のプロファイルや別のエンジンで動いた実績は分ける。
      makeClaudeOutcome({ ...current, profileId: "impl-claude-max" }),
      makeClaudeOutcome({ ...current, engine: "antigravity" }),
      makeOutcome({ projectId: "other" }),
    ]).generations;
    expect(
      generations.map((g) => [g.profileId, g.engine, g.actualModel, g.isCurrentGeneration]),
    ).toEqual([
      ["impl-claude-high", "antigravity", "claude-opus-5-6", false],
      ["impl-claude-max", "claude", "claude-opus-5-6", true],
      ["impl-claude-high", "claude", "claude-opus-5-6", true],
      ["impl-claude-high", "claude", "claude-sonnet-4-5", false],
      ["impl-claude-high", "claude", null, false],
    ]);

    // 直近 50 件の外にある実績も、推薦と同じく世代の判定に使う。
    const beyondWindow = implement([
      makeClaudeOutcome(current),
      ...Array.from({ length: 50 }, () => makeClaudeOutcome({ ...old, engine: "antigravity" })),
      makeClaudeOutcome({ ...old, recordedAt: 1 }),
    ]);
    expect(beyondWindow.sampleSize).toBe(50);
    expect(beyondWindow.generations).toMatchObject([
      { engine: "antigravity", isCurrentGeneration: false },
    ]);
  });

  it("率の分母を結果が確定した検証に限り、未確定だけなら null にする", () => {
    const summary = (list: readonly RoutingOutcome[]) =>
      summarizeRecentRoutingOutcomes(list, "proj-1").slots[0];
    expect(
      summary([
        makeOutcome({ firstPassVerified: false, finalVerified: false, reviewRejectCount: 1 }),
        // 修復後の再検証には初回の合否がない。
        makeOutcome({ firstPassVerified: null, repairAttempts: 1, reviewRejectCount: 2 }),
        makeOutcome(),
        makeOutcome({ firstPassVerified: true, finalVerified: null }),
      ]),
    ).toMatchObject({
      sampleSize: 4,
      verdictCount: 3,
      verifiedCount: 2,
      passRate: 2 / 3,
      firstPassVerifiedCount: 1,
      firstPassRate: 1 / 3,
      cleanReviewCount: 1,
      cleanReviewRate: 1 / 3,
      avgRepairAttempts: 0.25,
    });
    expect(summary([makeOutcome({ firstPassVerified: null, finalVerified: null })])).toMatchObject({
      sampleSize: 1,
      verdictCount: 0,
      passRate: null,
      firstPassRate: null,
      cleanReviewRate: null,
    });
    expect(summary([])).toMatchObject({
      sampleSize: 0,
      passRate: null,
      avgRepairAttempts: 0,
      generations: [],
    });
  });

  it("computes bounded utility scores and zeroes out failed verifications", () => {
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: true,
          finalVerified: true,
          adopted: true,
          repairAttempts: 0,
        }),
      ),
    ).toBe(1);

    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: true,
          finalVerified: true,
          adopted: false,
          repairAttempts: 0,
        }),
      ),
    ).toBeCloseTo(0.85, 6);

    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: true,
          adopted: true,
          repairAttempts: 2,
        }),
      ),
    ).toBeCloseTo(0.4, 6);

    // Repair penalty is capped at 3 attempts (0.30)
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: true,
          adopted: false,
          repairAttempts: 10,
        }),
      ),
    ).toBeCloseTo(0.05, 6);

    // finalVerified === false always scores 0 regardless of adopted/repairAttempts
    expect(
      computeRoutingOutcomeUtility(
        makeOutcome({
          firstPassVerified: false,
          finalVerified: false,
          adopted: true,
          repairAttempts: 0,
        }),
      ),
    ).toBe(0);
  });

  it("gates recommendations below minSlotSamples or minProfileSamples", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // 5 samples < default minSlotSamples (6), even with huge gap in paired arenas
    const tooFewSlot = [
      makeOutcome({ arenaGroupId: "a1", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ repoId: "repo-a", finalVerified: false, firstPassVerified: false }),
    ];
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: tooFewSlot,
        now: 10_000,
      }),
    ).toEqual([]);

    // 6 slot samples total, but candidate only has 2 matched comparisons (< minProfileSamples = 3)
    const tooFewCandidate = [
      makeOutcome({ arenaGroupId: "a1", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", finalVerified: false, firstPassVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ repoId: "repo-solo-only", finalVerified: false, firstPassVerified: false }),
      makeOutcome({ repoId: "repo-solo-only", finalVerified: false, firstPassVerified: false }),
    ];
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: tooFewCandidate,
        now: 10_000,
      }),
    ).toEqual([]);
  });

  it("resists task-difficulty confounding when Profile B runs only on easy repos and Profile A runs on hard repos", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // Profile B (impl-claude-high) has 100% raw pass rate exclusively on repo-easy (10/10)
    // Profile A (impl-codex-high) has 60% raw pass rate exclusively on repo-hard (6/10)
    const outcomes: RoutingOutcome[] = [];
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeClaudeOutcome({
          repoId: "repo-easy",
          firstPassVerified: true,
          finalVerified: true,
          adopted: true,
        }),
      );
      outcomes.push(
        makeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 6,
          finalVerified: i < 6,
          adopted: i < 4,
        }),
      );
    }

    // Naive raw pass rate strongly favors B (100% vs 60%), yet strata are completely disjoint -> 0 recs
    const recs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 10_000,
    });
    expect(recs).toEqual([]);
  });

  it("defeats Simpson's Paradox when Profile B has higher aggregate raw pass rate via easy-repo skew but loses inside repo-hard", () => {
    const policy = buildPresetPolicy("balanced", "codex");
    const outcomes: RoutingOutcome[] = [];

    // repo-easy: both A (2/2 = 100%) and B (10/10 = 100%) pass identically
    for (let i = 0; i < 2; i += 1) {
      outcomes.push(
        makeOutcome({ repoId: "repo-easy", firstPassVerified: true, finalVerified: true }),
      );
    }
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeClaudeOutcome({ repoId: "repo-easy", firstPassVerified: true, finalVerified: true }),
      );
    }

    // repo-hard: A passes 6/10 (60%), B passes 1/5 (20%)
    for (let i = 0; i < 10; i += 1) {
      outcomes.push(
        makeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 6,
          finalVerified: i < 6,
        }),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      outcomes.push(
        makeClaudeOutcome({
          repoId: "repo-hard",
          firstPassVerified: i < 1,
          finalVerified: i < 1,
        }),
      );
    }

    // Verify naive aggregate raw pass rate favors B (11/15 = 73.3% > 8/12 = 66.7%)
    const aOutcomes = outcomes.filter((o) => o.profileId === "impl-codex-high");
    const bOutcomes = outcomes.filter((o) => o.profileId === "impl-claude-high");
    const rawPassA = aOutcomes.filter((o) => o.finalVerified).length / aOutcomes.length;
    const rawPassB = bOutcomes.filter((o) => o.finalVerified).length / bOutcomes.length;
    expect(rawPassB).toBeGreaterThan(rawPassA);

    // When current profile is A (impl-codex-high), engine MUST NOT falsely recommend B!
    const recsWhenCurrentA = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 10_000,
    });
    expect(recsWhenCurrentA).toEqual([]);

    // When current profile is overridden to B (impl-claude-high), engine recommends A (impl-codex-high)!
    const recsWhenCurrentB = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      slotProfileOverrides: { implement: "impl-claude-high" },
      outcomes,
      now: 10_000,
    });
    expect(recsWhenCurrentB).toHaveLength(1);
    const rec = recsWhenCurrentB[0];
    expect(rec?.slot).toBe("implement");
    expect(rec?.currentProfileId).toBe("impl-claude-high");
    expect(rec?.recommendedProfileId).toBe("impl-codex-high");
    expect(rec?.advantageScore).toBeGreaterThanOrEqual(0.12);
    expect(rec?.recommendedAdjustedScore).toBeGreaterThan(rec?.currentAdjustedScore ?? 0);
  });

  it("emits RoutingRecommendation and Decision on paired arena superiority and respects minPairedArenaAdvantage", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // 3 paired arenas where impl-claude-high scores 1.0 (adopted) and impl-codex-high scores 0.85 (not adopted).
    // Advantage = (3 * 2 * 0.075 / 8.5) - (-3 * 2 * 0.075 / 8.5) = 0.9 / 8.5 ≈ 0.1059
    // This passes minPairedArenaAdvantage (0.10) even though it is below solo minAdvantage (0.12)!
    const pairedOutcomes: RoutingOutcome[] = [
      makeOutcome({ arenaGroupId: "arena-1", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-1", adopted: true }),
      makeOutcome({ arenaGroupId: "arena-2", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-2", adopted: true }),
      makeOutcome({ arenaGroupId: "arena-3", adopted: false }),
      makeClaudeOutcome({ arenaGroupId: "arena-3", adopted: true }),
    ];

    const pairedRecs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes: pairedOutcomes,
      now: 50_000,
    });
    expect(pairedRecs).toHaveLength(1);
    const rec = pairedRecs[0];
    expect(rec).toBeDefined();
    if (!rec) {
      throw new Error("Expected recommendation");
    }
    expect(rec.id).toBe("routing:proj-1:implement:impl-claude-high");
    expect(rec.slot).toBe("implement");
    expect(rec.currentProfileId).toBe("impl-codex-high");
    expect(rec.recommendedProfileId).toBe("impl-claude-high");
    expect(rec.recommendedEngine).toBe("claude");
    expect(rec.recommendedFamily).toBe("anthropic");
    expect(rec.pairedArenaCount).toBe(3);
    expect(rec.sampleSize).toBe(3);
    expect(rec.slotSampleSize).toBe(6);
    expect(rec.advantageScore).toBeGreaterThanOrEqual(0.1);
    expect(rec.advantageScore).toBeLessThan(0.12);

    // Same 1.0 vs 0.85 scores in solo strata (weight 1.0 -> advantage ≈ 0.0818 < 0.12) does NOT emit
    const soloSmallGapOutcomes = pairedOutcomes.map((o) => ({ ...o, arenaGroupId: null }));
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes: soloSmallGapOutcomes,
        now: 50_000,
      }),
    ).toEqual([]);

    // Build Decision + round-trip metadata + verify supervisor rejection
    const state = {
      threads: {
        "worker-active-1": makeWorkerThread({ id: "worker-active-1", status: "running" }),
        "worker-other-proj": makeWorkerThread({
          id: "worker-other-proj",
          projectId: "proj-2",
          status: "running",
        }),
      },
    };
    const decision = buildRoutingRecommendationDecision(state, makeCtx(60_000), rec);
    expect(decision.kind).toBe("question");
    expect(decision.reason).toBe(ROUTING_RECOMMENDATION_DECISION_REASON);
    expect(decision.sourceRefId).toBe(rec.id);
    expect(decision.trustLevel).toBe("trusted");
    expect(decision.riskLevel).toBe("low");
    expect(decision.recommendedOptionId).toBe("apply");
    expect(decision.blockingScope.blockedThreadIds).toEqual([]);
    expect(decision.blockingScope.continuingCount).toBe(1);
    expect(decision.options.map((opt) => ({ id: opt.id, action: opt.action }))).toEqual([
      { id: "apply", action: "apply" },
      { id: "dismiss", action: "dismiss" },
    ]);

    const parsedMeta = parseRoutingRecommendationMetadata(decision);
    expect(parsedMeta).toEqual({
      slot: "implement",
      recommendedProfileId: "impl-claude-high",
      currentProfileId: "impl-codex-high",
      currentActualModel: null,
      recommendedActualModel: null,
      advantageScore: rec.advantageScore,
      sampleSize: 3,
    });
    // 世代の記録がない旧形式のカードも読める。
    const {
      currentActualModel: _current,
      recommendedActualModel: _recommended,
      ...legacy
    } = JSON.parse(decision.evidence?.summary ?? "{}") as Record<string, unknown>;
    expect(
      parseRoutingRecommendationMetadata({
        ...decision,
        evidence: { ...decision.evidence, summary: JSON.stringify(legacy) } as Decision["evidence"],
      }),
    ).toEqual({
      slot: "implement",
      recommendedProfileId: "impl-claude-high",
      currentProfileId: "impl-codex-high",
      advantageScore: rec.advantageScore,
      sampleSize: 3,
    });

    // Human-gated approval only: supervisor rejected, full/local allowed
    const supervisorAuth = authorizeDecisionResolution({
      scope: "supervisor",
      kind: decision.kind,
      decisionReason: decision.reason ?? null,
    });
    expect(supervisorAuth.allowed).toBe(false);
    if (!supervisorAuth.allowed) {
      expect(supervisorAuth.code).toBe(REMOTE_SCOPE_FORBIDDEN_ERROR_CODE);
    }
    expect(
      authorizeDecisionResolution({
        scope: "full",
        kind: decision.kind,
        decisionReason: decision.reason ?? null,
      }),
    ).toEqual({ allowed: true });
    expect(
      authorizeDecisionResolution({
        scope: "local",
        kind: decision.kind,
        decisionReason: decision.reason ?? null,
      }),
    ).toEqual({ allowed: true });
  });

  it("emits on solo within-stratum superiority (including Non-Git __workspace__ strata) and filters single-profile arena groups", () => {
    const policy = buildPresetPolicy("balanced", "codex");

    // Non-Git workspace outcomes (repoId: null) where impl-claude-high clearly beats impl-codex-high
    const workspaceOutcomes: RoutingOutcome[] = [
      // Single-profile arena group must NOT be counted as paired arena comparison
      makeClaudeOutcome({ repoId: null, arenaGroupId: "solo-arena-1", adopted: true }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeOutcome({ repoId: null, firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
      makeClaudeOutcome({ repoId: null, firstPassVerified: true, finalVerified: true }),
    ];

    const recs = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes: workspaceOutcomes,
      now: 70_000,
    });
    expect(recs).toHaveLength(1);
    expect(recs[0]?.recommendedProfileId).toBe("impl-claude-high");
    expect(recs[0]?.pairedArenaCount).toBe(0);
    expect(recs[0]?.sampleSize).toBe(3);
    expect(recs[0]?.slotSampleSize).toBe(7);
  });

  it("suppresses duplicate pending decisions, respects optional dismiss cooldown, and checks availability & project isolation", () => {
    const policy = buildPresetPolicy("balanced", "codex");
    const outcomes: RoutingOutcome[] = [
      // Other project outcomes must be ignored
      makeClaudeOutcome({ projectId: "proj-other", repoId: "repo-a" }),
      // Paired superiority in proj-1
      makeOutcome({ arenaGroupId: "a1", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a1", adopted: true }),
      makeOutcome({ arenaGroupId: "a2", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a2", adopted: true }),
      makeOutcome({ arenaGroupId: "a3", firstPassVerified: false, finalVerified: false }),
      makeClaudeOutcome({ arenaGroupId: "a3", adopted: true }),
    ];

    const initial = computeSlotRoutingRecommendations({
      projectId: "proj-1",
      currentPolicy: policy,
      outcomes,
      now: 100_000,
    });
    expect(initial).toHaveLength(1);
    const rec = initial[0];
    expect(rec).toBeDefined();
    if (!rec) {
      throw new Error("Expected recommendation");
    }

    const pendingDecision = buildRoutingRecommendationDecision(
      { threads: {} },
      makeCtx(100_000),
      rec,
    );

    // Pending decision for same (projectId, slot, recommendedProfileId) suppresses re-emission
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [pendingDecision],
        now: 105_000,
      }),
    ).toEqual([]);

    // Pending decision in another project does NOT suppress proj-1
    const otherProjDecision: Decision = { ...pendingDecision, projectId: "proj-other" };
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [otherProjDecision],
        now: 105_000,
      }),
    ).toHaveLength(1);

    // Dismiss cooldown suppresses within window and permits after expiry
    const dismissedDecision: Decision = {
      ...pendingDecision,
      status: "resolved",
      chosenOptionId: "dismiss",
      resolvedAt: 101_000,
    };
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [dismissedDecision],
        dismissCooldownMs: 60_000,
        now: 130_000,
      }),
    ).toEqual([]);
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        existingDecisions: [dismissedDecision],
        dismissCooldownMs: 60_000,
        now: 170_000,
      }),
    ).toHaveLength(1);

    // Unavailable engine is skipped
    expect(
      computeSlotRoutingRecommendations({
        projectId: "proj-1",
        currentPolicy: policy,
        outcomes,
        installedEngines: { claude: false },
        now: 100_000,
      }),
    ).toEqual([]);

    // parseRoutingRecommendationMetadata returns null for unrelated or malformed decisions
    expect(
      parseRoutingRecommendationMetadata({
        kind: "adopt",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: pendingDecision.evidence,
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: "other_reason",
        evidence: pendingDecision.evidence,
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: { summary: "{not valid json" },
      }),
    ).toBeNull();
    expect(
      parseRoutingRecommendationMetadata({
        kind: "question",
        reason: ROUTING_RECOMMENDATION_DECISION_REASON,
        evidence: {
          summary: JSON.stringify({
            slot: "nonexistent_slot" as RoutingSlot,
            recommendedProfileId: "impl-claude-high",
          }),
        },
      }),
    ).toBeNull();
  });
});
