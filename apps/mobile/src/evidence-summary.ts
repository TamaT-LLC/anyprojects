import {
  type Decision,
  type DecisionKind,
  type DecisionOption,
  type DecisionRiskLevel,
  type DecisionStatus,
  deriveExecutionPlanFourPointSummary,
  type Elicitation,
  type ExecutionPlan,
  type ExecutionPlanFourPointSummary,
  type ExecutionPlanNode,
  elicitationRequiresInteractiveReview,
  type ReviewIndependence,
  type ReviewVerdict,
  type ReviewVerdictKind,
  type TestDeltaSummary,
  type TrustLevel,
  type VerificationRun,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";

export type EvidenceBadgeKind =
  | "verified_full"
  | "contract_partial"
  | "stale"
  | "failed"
  | "unmergeable"
  | "awaiting_approval"
  | "running"
  | "workspace_manifest_verified"
  | "workspace_manifest_stale"
  | "unverifiable"
  | "unconfigured";

const BADGE_LABELS: Readonly<Record<EvidenceBadgeKind, string>> = {
  verified_full: "Verified (Full)",
  contract_partial: "Contract Verified (Partial — Not Adoptable)",
  stale: "Stale",
  failed: "Failed",
  unmergeable: "Unmergeable",
  awaiting_approval: "Awaiting Approval",
  running: "Running",
  workspace_manifest_verified: "Manifest Verified (Non-Git — No Git Adopt)",
  workspace_manifest_stale: "Manifest Stale (Non-Git)",
  unverifiable: "Unverifiable",
  unconfigured: "Unconfigured",
};

export interface EvidenceSummaryContext {
  readonly isGitRepo?: boolean;
  readonly hasVerificationSpec?: boolean;
  readonly currentBaseSha?: string | null;
  readonly currentSpecHash?: string | null;
  readonly liveWorktreeTreeHash?: string | null;
  readonly workspaceRun?: WorkspaceVerificationRun | null | undefined;
  readonly liveManifestSha256?: string | null | undefined;
}

export interface MobileRedGreenProofSummary {
  readonly required: boolean;
  readonly satisfied: boolean;
  readonly label: string;
  readonly reproTestPaths: readonly string[];
  readonly redExitCode: number | null;
  readonly greenExitCode: number | null;
  readonly failureReason: string | null;
}

export interface MobileEvidenceSummary {
  readonly badge: EvidenceBadgeKind;
  readonly badgeLabel: string;
  readonly adoptAllowed: boolean;
  readonly baseSha: string | null;
  readonly mergedTreeHash: string | null;
  readonly headTreeHash: string | null;
  readonly shortBaseSha: string | null;
  readonly shortMergedTreeHash: string | null;
  readonly manifestSha256: string | null;
  readonly shortManifestSha256: string | null;
  readonly warnings: readonly string[];
  readonly redGreenProof: MobileRedGreenProofSummary | null;
  readonly reviewAxis: {
    readonly verdict: ReviewVerdictKind;
    readonly independence: ReviewIndependence;
    readonly summary: string;
  } | null;
}

export interface MobileDecisionSummaryCard {
  readonly decisionId: string;
  readonly kind: DecisionKind;
  readonly status: DecisionStatus;
  readonly trustLevel: TrustLevel;
  readonly riskLevel: DecisionRiskLevel;
  readonly requiresInteractiveReview: boolean;
  readonly lockScreenApprovalBlocked: boolean;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly recommendedOptionId: string | null;
  readonly blockingSummary: {
    readonly blockedCount: number;
    readonly continuingCount: number;
    readonly impactSummary: string;
  };
  readonly evidence: MobileEvidenceSummary;
}

function shortHash(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.length === 0) {
    return null;
  }
  return value.slice(0, 7);
}

/** Builds deterministic TestDelta warning pills matching docs/05 §6.4. */
export function buildTestDeltaWarningPills(
  testDelta: TestDeltaSummary | null | undefined,
): readonly string[] {
  if (!testDelta) {
    return [];
  }
  const pills: string[] = [];
  if (testDelta.verificationSurfaceTouched) {
    pills.push("Surface Modified");
  }
  if (testDelta.upstreamLockedTestsTouched) {
    pills.push("Locked Test Touched");
  }
  if (testDelta.testFilesDeleted > 0) {
    pills.push("Tests Deleted");
  }
  if (testDelta.skipMarkersAdded > 0) {
    pills.push("Skip Added");
  }
  return pills;
}

/** Derives the canonical 1-screen Evidence badge and adoption eligibility. */
export function deriveEvidenceBadge(
  run: VerificationRun | null | undefined,
  ctx: EvidenceSummaryContext = {},
): { readonly badge: EvidenceBadgeKind; readonly adoptAllowed: boolean } {
  if (ctx.isGitRepo === false) {
    const wsRun = ctx.workspaceRun;
    if (!wsRun) {
      return { badge: "unverifiable", adoptAllowed: false };
    }
    if (wsRun.status === "queued" || wsRun.status === "running") {
      return { badge: "running", adoptAllowed: false };
    }
    if (wsRun.status === "awaiting_approval") {
      return { badge: "awaiting_approval", adoptAllowed: false };
    }
    if (
      wsRun.status === "failed" ||
      wsRun.status === "rejected" ||
      wsRun.status === "error" ||
      wsRun.status === "interrupted"
    ) {
      return { badge: "failed", adoptAllowed: false };
    }
    if (!ctx.liveManifestSha256 || wsRun.manifestSha256 !== ctx.liveManifestSha256) {
      return { badge: "workspace_manifest_stale", adoptAllowed: false };
    }
    return { badge: "workspace_manifest_verified", adoptAllowed: false };
  }
  if (!run) {
    return {
      badge: ctx.hasVerificationSpec ? "stale" : "unconfigured",
      adoptAllowed: false,
    };
  }
  if (run.status === "queued" || run.status === "running") {
    return { badge: "running", adoptAllowed: false };
  }
  if (run.status === "awaiting_approval") {
    return { badge: "awaiting_approval", adoptAllowed: false };
  }
  if (run.status === "unmergeable") {
    return { badge: "unmergeable", adoptAllowed: false };
  }
  if (
    run.status === "failed" ||
    run.status === "rejected" ||
    run.status === "error" ||
    run.status === "interrupted"
  ) {
    return { badge: "failed", adoptAllowed: false };
  }

  const baseMismatch =
    ctx.currentBaseSha !== undefined &&
    ctx.currentBaseSha !== null &&
    run.baseSha !== ctx.currentBaseSha;
  const specMismatch =
    ctx.currentSpecHash !== undefined &&
    ctx.currentSpecHash !== null &&
    run.specHash !== ctx.currentSpecHash;
  const liveTreeMismatch =
    ctx.liveWorktreeTreeHash !== undefined &&
    ctx.liveWorktreeTreeHash !== null &&
    run.headTreeHash !== ctx.liveWorktreeTreeHash;

  if (baseMismatch || specMismatch || liveTreeMismatch) {
    return { badge: "stale", adoptAllowed: false };
  }

  if (run.redGreenProof?.required && !run.redGreenProof.satisfied) {
    return { badge: "failed", adoptAllowed: false };
  }

  if (run.adoptable && !run.testDelta.upstreamLockedTestsTouched) {
    return { badge: "verified_full", adoptAllowed: true };
  }

  return { badge: "contract_partial", adoptAllowed: false };
}

function mapRedGreenProofSummary(
  run: VerificationRun | null | undefined,
): MobileRedGreenProofSummary | null {
  const proof = run?.redGreenProof;
  if (!proof) {
    return null;
  }
  const label = proof.satisfied
    ? "Verified (Red → Green)"
    : proof.required
      ? "Red Did Not Fail"
      : "Red → Green Failed";
  return {
    required: proof.required,
    satisfied: proof.satisfied,
    label,
    reproTestPaths: [...proof.reproTestPaths],
    redExitCode: proof.redExitCode,
    greenExitCode: proof.greenExitCode,
    failureReason: proof.failureReason ?? null,
  };
}

/** Maps a `VerificationRun` and optional `ReviewVerdict` into the 1-screen Mobile Evidence summary. */
export function mapMobileEvidenceSummary(input: {
  readonly run?: VerificationRun | null | undefined;
  readonly workspaceRun?: WorkspaceVerificationRun | null | undefined;
  readonly reviewVerdict?: ReviewVerdict | null | undefined;
  readonly decision?: Decision | null | undefined;
  readonly context?: EvidenceSummaryContext | undefined;
}): MobileEvidenceSummary {
  const { run, workspaceRun, reviewVerdict, decision, context } = input;
  const effectiveWorkspaceRun = workspaceRun ?? context?.workspaceRun ?? null;
  const resolvedContext: EvidenceSummaryContext = effectiveWorkspaceRun
    ? { ...context, workspaceRun: effectiveWorkspaceRun }
    : (context ?? {});
  const { badge, adoptAllowed } = deriveEvidenceBadge(run, resolvedContext);
  const baseSha = run?.baseSha ?? decision?.evidence?.baseSha ?? null;
  const mergedTreeHash = run?.mergedTreeHash ?? decision?.evidence?.mergedTreeHash ?? null;
  const headTreeHash = run?.headTreeHash ?? decision?.evidence?.headTreeHash ?? null;
  const manifestSha256 = effectiveWorkspaceRun?.manifestSha256 ?? null;
  const redGreenProof = mapRedGreenProofSummary(run);
  const warnings = [...buildTestDeltaWarningPills(run?.testDelta)];
  if (redGreenProof?.required && !redGreenProof.satisfied) {
    warnings.push("Red Did Not Fail");
  }

  return {
    badge,
    badgeLabel: BADGE_LABELS[badge],
    adoptAllowed,
    baseSha,
    mergedTreeHash,
    headTreeHash,
    shortBaseSha: shortHash(baseSha),
    shortMergedTreeHash: shortHash(mergedTreeHash),
    manifestSha256,
    shortManifestSha256: shortHash(manifestSha256),
    warnings,
    redGreenProof,
    reviewAxis: reviewVerdict
      ? {
          verdict: reviewVerdict.verdict,
          independence: reviewVerdict.independence,
          summary: reviewVerdict.summary,
        }
      : null,
  };
}

function highestOptionRisk(options: readonly DecisionOption[]): DecisionRiskLevel {
  let highest: DecisionRiskLevel = "low";
  for (const opt of options) {
    if (opt.riskLevel === "critical") {
      return "critical";
    }
    if (opt.riskLevel === "high") {
      highest = "high";
    } else if (opt.riskLevel === "medium" && highest === "low") {
      highest = "medium";
    }
  }
  return highest;
}

/** Maps a `Decision` + optional `VerificationRun`/`ReviewVerdict` into the 1-screen Mobile card model. */
export function mapMobileDecisionSummaryCard(input: {
  readonly decision: Decision;
  readonly elicitation?: Elicitation | null | undefined;
  readonly run?: VerificationRun | null | undefined;
  readonly workspaceRun?: WorkspaceVerificationRun | null | undefined;
  readonly reviewVerdict?: ReviewVerdict | null | undefined;
  readonly context?: EvidenceSummaryContext | undefined;
}): MobileDecisionSummaryCard {
  const { decision, elicitation, run, workspaceRun, reviewVerdict, context } = input;
  const effectiveWorkspaceRun = workspaceRun ?? context?.workspaceRun ?? null;
  const riskLevel: DecisionRiskLevel = decision.riskLevel ?? highestOptionRisk(decision.options);
  const surfaceTouched = run?.testDelta.verificationSurfaceTouched === true;
  const unsandboxed =
    run?.sandboxMode === "human_approved_unsandboxed" ||
    effectiveWorkspaceRun?.sandboxMode === "human_approved_unsandboxed";
  const lockScreenApprovalBlocked =
    decision.trustLevel === "untrusted" ||
    riskLevel === "high" ||
    riskLevel === "critical" ||
    surfaceTouched ||
    unsandboxed ||
    (decision.kind === "question" &&
      decision.reason === "elicitation" &&
      elicitationRequiresInteractiveReview(elicitation));

  return {
    decisionId: decision.id,
    kind: decision.kind,
    status: decision.status,
    trustLevel: decision.trustLevel,
    riskLevel,
    requiresInteractiveReview: lockScreenApprovalBlocked,
    lockScreenApprovalBlocked,
    question: decision.question,
    options: decision.options,
    recommendedOptionId: decision.trustLevel === "untrusted" ? null : decision.recommendedOptionId,
    blockingSummary: {
      blockedCount:
        decision.blockingScope.blockedThreadIds.length +
        decision.blockingScope.blockedNodeIds.length,
      continuingCount: decision.blockingScope.continuingCount,
      impactSummary: decision.blockingScope.impactSummary,
    },
    evidence: mapMobileEvidenceSummary({
      run,
      workspaceRun: effectiveWorkspaceRun,
      reviewVerdict,
      decision,
      context,
    }),
  };
}

/** Derives canonical 4-point ExecutionPlan summaries (Goal / Progress / Blockers / Next Decision) for Mobile. */
export function deriveMobileExecutionPlanSummaries(
  plans: Readonly<Record<string, ExecutionPlan>> | readonly ExecutionPlan[],
  nodesByPlanId: Readonly<Record<string, readonly ExecutionPlanNode[]>>,
  decisions: Readonly<Record<string, Decision>> | readonly Decision[],
  options?: { readonly includeTerminal?: boolean },
): readonly ExecutionPlanFourPointSummary[] {
  const planList = Array.isArray(plans) ? plans : Object.values(plans);
  const decisionList = Array.isArray(decisions) ? decisions : Object.values(decisions);
  const pendingDecisions = decisionList.filter((d) => d.status === "pending");
  const includeTerminal = options?.includeTerminal === true;
  return planList
    .filter(
      (plan) => includeTerminal || (plan.status !== "completed" && plan.status !== "cancelled"),
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((plan) =>
      deriveExecutionPlanFourPointSummary(plan, nodesByPlanId[plan.id] ?? [], pendingDecisions),
    );
}
