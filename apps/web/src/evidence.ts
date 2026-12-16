import {
  authorizeDecisionResolution,
  type Decision,
  type DecisionResolutionAuthResult,
  type ExecutionPlan,
  type ProjectRepository,
  type RemoteAuthContext,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type Thread,
  type Turn,
  type VerificationRun,
  type VerificationSandboxMode,
} from "@anyprojects/contracts";

export type EvidenceStatus =
  | "verified_full"
  | "contract_partial"
  | "stale"
  | "failed"
  | "unmergeable"
  | "awaiting_approval"
  | "running"
  | "unverifiable"
  | "unconfigured";

export const EVIDENCE_STATUS_LABELS: Readonly<Record<EvidenceStatus, string>> = {
  verified_full: "Verified (Full)",
  contract_partial: "Contract Verified (Partial — Not Adoptable)",
  stale: "Stale",
  failed: "Failed",
  unmergeable: "Unmergeable",
  awaiting_approval: "Awaiting Approval",
  running: "Running",
  unverifiable: "Unverifiable",
  unconfigured: "Unconfigured",
};

export interface EvidenceFlakySummary {
  readonly passedCount: number;
  readonly totalCount: number;
  readonly isFlaky: boolean;
  readonly label: string | null;
}

export interface ThreadEvidenceState {
  readonly status: EvidenceStatus;
  readonly badgeLabel: string;
  readonly isNonGit: boolean;
  readonly hasConfiguredSpec: boolean;
  readonly latestRun: VerificationRun | null;
  readonly latestVerdict: ReviewVerdict | null;
  readonly verdictMatchesLatestTree: boolean;
  readonly isStale: boolean;
  readonly staleReasons: readonly string[];
  readonly flakySummary: EvidenceFlakySummary | null;
  readonly adoptAllowed: boolean;
  readonly adoptDisabledReason: string | null;
}

export interface DeriveThreadEvidenceInput {
  readonly thread: Thread | undefined;
  readonly repository: ProjectRepository | undefined;
  readonly verificationSpec: RepositoryVerificationSpec | undefined;
  readonly runs: readonly VerificationRun[];
  readonly verdicts: readonly ReviewVerdict[];
  readonly latestTurn?: Turn | undefined;
  readonly observedBaseSha?: string | null | undefined;
}

const TERMINAL_RUN_STATUSES = new Set(["passed", "failed", "rejected", "unmergeable", "error"]);

export function shortEvidenceHash(hash: string | null | undefined, length = 8): string {
  if (!hash) {
    return "—";
  }
  return hash.slice(0, length);
}

export function resolveThreadRepositoryForEvidence(
  thread: Thread | undefined,
  repositories: readonly ProjectRepository[],
): ProjectRepository | undefined {
  if (!thread || thread.role === "chat" || thread.repoId === null) {
    return undefined;
  }
  if (thread.role === "coordinator") {
    return repositories.find((repo) => repo.isPrimary);
  }
  return repositories.find((repo) => repo.id === thread.repoId);
}

export function computeFlakySummaryForRun(
  runs: readonly VerificationRun[],
  latestRun: VerificationRun | null,
): EvidenceFlakySummary | null {
  if (!latestRun?.mergedTreeHash || !latestRun.baseSha || !latestRun.specHash) {
    return null;
  }
  let passedCount = 0;
  let totalCount = 0;
  for (const run of runs) {
    if (
      run.threadId === latestRun.threadId &&
      run.mergedTreeHash === latestRun.mergedTreeHash &&
      run.baseSha === latestRun.baseSha &&
      run.specHash === latestRun.specHash &&
      TERMINAL_RUN_STATUSES.has(run.status)
    ) {
      totalCount += 1;
      if (run.status === "passed") {
        passedCount += 1;
      }
    }
  }
  if (totalCount <= 1 || passedCount === 0) {
    return null;
  }
  const isFlaky = passedCount < totalCount;
  const label = isFlaky
    ? `Pass (${passedCount}/${totalCount} runs — flaky warning)`
    : `Pass (${passedCount}/${totalCount} runs)`;
  return {
    passedCount,
    totalCount,
    isFlaky,
    label,
  };
}

function pickLatestVerificationRun(
  runs: readonly VerificationRun[],
  threadId: string,
  repoId: string,
): VerificationRun | null {
  let latest: VerificationRun | null = null;
  for (const run of runs) {
    if (run.threadId !== threadId || run.repoId !== repoId) {
      continue;
    }
    if (
      !latest ||
      run.startedAt > latest.startedAt ||
      (run.startedAt === latest.startedAt && (run.endedAt ?? 0) > (latest.endedAt ?? 0))
    ) {
      latest = run;
    }
  }
  return latest;
}

function pickLatestReviewVerdict(
  verdicts: readonly ReviewVerdict[],
  threadId: string,
  preferredTreeHash: string | null,
): { readonly verdict: ReviewVerdict | null; readonly matchesTree: boolean } {
  let latestAny: ReviewVerdict | null = null;
  let latestMatchingTree: ReviewVerdict | null = null;
  for (const verdict of verdicts) {
    if (verdict.targetThreadId !== threadId) {
      continue;
    }
    if (!latestAny || verdict.createdAt > latestAny.createdAt) {
      latestAny = verdict;
    }
    if (
      preferredTreeHash &&
      verdict.targetTreeHash === preferredTreeHash &&
      (!latestMatchingTree || verdict.createdAt > latestMatchingTree.createdAt)
    ) {
      latestMatchingTree = verdict;
    }
  }
  if (latestMatchingTree) {
    return { verdict: latestMatchingTree, matchesTree: true };
  }
  if (latestAny) {
    return {
      verdict: latestAny,
      matchesTree: preferredTreeHash ? latestAny.targetTreeHash === preferredTreeHash : false,
    };
  }
  return { verdict: null, matchesTree: false };
}

function collectStaleReasons(
  latestRun: VerificationRun,
  thread: Thread,
  spec: RepositoryVerificationSpec,
  latestTurn: Turn | undefined,
  observedBaseSha: string | null | undefined,
): string[] {
  const reasons: string[] = [];
  if (latestRun.specHash !== spec.specHash) {
    reasons.push("Verification specification changed since this run.");
  }
  if (thread.latestCheckpointRef && latestRun.checkpointRef !== thread.latestCheckpointRef) {
    reasons.push("A newer checkpoint was captured after this verification run.");
  }
  if (latestTurn?.endCheckpointRef && latestRun.checkpointRef !== latestTurn.endCheckpointRef) {
    reasons.push("Latest turn checkpoint differs from the verified checkpoint.");
  }
  if (thread.pendingVerificationTurnId) {
    reasons.push("A new completed turn is awaiting verification.");
  }
  if (
    latestTurn &&
    (latestTurn.status === "requested" ||
      latestTurn.status === "dispatched" ||
      latestTurn.status === "streaming")
  ) {
    reasons.push("An active turn is in progress.");
  }
  if (observedBaseSha && latestRun.baseSha && observedBaseSha !== latestRun.baseSha) {
    reasons.push("Target base branch SHA advanced since this verification run.");
  }
  return reasons;
}

export function isAdoptionAllowedForThread(
  evidence: Pick<
    ThreadEvidenceState,
    "status" | "hasConfiguredSpec" | "isNonGit" | "latestRun" | "isStale"
  >,
): boolean {
  if (evidence.isNonGit || evidence.status === "unverifiable") {
    return false;
  }
  if (!evidence.hasConfiguredSpec || evidence.status === "unconfigured") {
    return true;
  }
  const run = evidence.latestRun;
  if (!run) {
    return false;
  }
  return (
    evidence.status === "verified_full" &&
    run.status === "passed" &&
    run.adoptable &&
    run.requestedScope === "full_adoptable" &&
    !evidence.isStale &&
    !run.testDelta.upstreamLockedTestsTouched
  );
}

function resolveAdoptDisabledReason(
  status: EvidenceStatus,
  staleReasons: readonly string[],
): string {
  switch (status) {
    case "unverifiable":
      return "Non-Git workspaces are unverifiable and cannot be merged or opened as a PR.";
    case "contract_partial":
      return "Contract verification only covers contract-stage checks; full verification is required to adopt or create a PR.";
    case "stale":
      return (
        staleReasons[0] ??
        "Verification evidence is stale or missing. Run verification before adopting."
      );
    case "failed":
      return "Verification failed. Resolve the failure and re-verify before adopting.";
    case "unmergeable":
      return "Changes conflict with the target base branch. Resolve merge conflicts before adopting.";
    case "awaiting_approval":
      return "Verification is awaiting explicit human approval.";
    case "running":
      return "Verification is currently running.";
    case "verified_full":
    case "unconfigured":
      return "";
  }
}

/**
 * Derives the unified 1-screen Evidence Card state and strict Adopt/PR gate for a thread.
 */
export function deriveThreadEvidenceState(input: DeriveThreadEvidenceInput): ThreadEvidenceState {
  const { thread, repository, verificationSpec, runs, verdicts, latestTurn, observedBaseSha } =
    input;
  const isNonGit = !thread || thread.role === "chat" || thread.repoId === null || !repository;

  if (isNonGit) {
    const verdictInfo = thread
      ? pickLatestReviewVerdict(verdicts, thread.id, null)
      : { verdict: null, matchesTree: false };
    return {
      status: "unverifiable",
      badgeLabel: EVIDENCE_STATUS_LABELS.unverifiable,
      isNonGit: true,
      hasConfiguredSpec: false,
      latestRun: null,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: false,
      isStale: false,
      staleReasons: [],
      flakySummary: null,
      adoptAllowed: false,
      adoptDisabledReason: resolveAdoptDisabledReason("unverifiable", []),
    };
  }

  const latestRun = pickLatestVerificationRun(runs, thread.id, repository.id);
  const verdictInfo = pickLatestReviewVerdict(
    verdicts,
    thread.id,
    latestRun?.mergedTreeHash ?? latestRun?.headTreeHash ?? null,
  );
  const flakySummary = computeFlakySummaryForRun(runs, latestRun);
  const hasConfiguredSpec = Boolean(verificationSpec && verificationSpec.commands.length > 0);

  if (!hasConfiguredSpec || !verificationSpec) {
    return {
      status: "unconfigured",
      badgeLabel: EVIDENCE_STATUS_LABELS.unconfigured,
      isNonGit: false,
      hasConfiguredSpec: false,
      latestRun,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: verdictInfo.matchesTree,
      isStale: false,
      staleReasons: [],
      flakySummary,
      adoptAllowed: true,
      adoptDisabledReason: null,
    };
  }

  if (!latestRun) {
    const isTurnActive =
      latestTurn?.status === "requested" ||
      latestTurn?.status === "dispatched" ||
      latestTurn?.status === "streaming";
    const status: EvidenceStatus =
      isTurnActive || thread.pendingVerificationTurnId ? "running" : "stale";
    const staleReasons =
      status === "stale" ? ["No verification run has been recorded for this thread yet."] : [];
    return {
      status,
      badgeLabel: EVIDENCE_STATUS_LABELS[status],
      isNonGit: false,
      hasConfiguredSpec: true,
      latestRun: null,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: false,
      isStale: status === "stale",
      staleReasons,
      flakySummary: null,
      adoptAllowed: false,
      adoptDisabledReason: resolveAdoptDisabledReason(status, staleReasons),
    };
  }

  let status: EvidenceStatus;
  let staleReasons: string[] = [];
  let isStale = false;

  switch (latestRun.status) {
    case "queued":
    case "running":
      status = "running";
      break;
    case "awaiting_approval":
      status = "awaiting_approval";
      break;
    case "unmergeable":
      status = "unmergeable";
      break;
    case "failed":
    case "rejected":
    case "error":
    case "interrupted":
      status = "failed";
      break;
    case "passed": {
      staleReasons = collectStaleReasons(
        latestRun,
        thread,
        verificationSpec,
        latestTurn,
        observedBaseSha,
      );
      isStale = staleReasons.length > 0;
      if (isStale) {
        status = "stale";
      } else if (
        latestRun.requestedScope === "contract_partial" ||
        !latestRun.adoptable ||
        latestRun.testDelta.upstreamLockedTestsTouched
      ) {
        status = latestRun.testDelta.upstreamLockedTestsTouched ? "failed" : "contract_partial";
      } else {
        status = "verified_full";
      }
      break;
    }
  }

  const baseState = {
    status,
    badgeLabel: EVIDENCE_STATUS_LABELS[status],
    isNonGit: false,
    hasConfiguredSpec: true,
    latestRun,
    latestVerdict: verdictInfo.verdict,
    verdictMatchesLatestTree: verdictInfo.matchesTree,
    isStale,
    staleReasons,
    flakySummary,
  };
  const adoptAllowed = isAdoptionAllowedForThread(baseState);
  return {
    ...baseState,
    adoptAllowed,
    adoptDisabledReason: adoptAllowed ? null : resolveAdoptDisabledReason(status, staleReasons),
  };
}

export function resolveDecisionSandboxMode(
  decision: Decision,
  verificationRuns: Readonly<Record<string, VerificationRun>>,
): VerificationSandboxMode | null {
  const linkedRun =
    verificationRuns[decision.sourceRefId] ??
    (decision.evidence?.verificationRunId
      ? verificationRuns[decision.evidence.verificationRunId]
      : undefined);
  if (linkedRun?.sandboxMode) {
    return linkedRun.sandboxMode;
  }
  if (decision.kind === "permission" && decision.riskLevel === "critical") {
    return "human_approved_unsandboxed";
  }
  return null;
}

export function authorizeDecisionForClient(input: {
  readonly authContext: RemoteAuthContext;
  readonly decision: Decision;
  readonly verificationRuns: Readonly<Record<string, VerificationRun>>;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>>;
  readonly hasCustomNote?: boolean;
  readonly recordToDecisionsDoc?: boolean;
}): DecisionResolutionAuthResult {
  const scope = input.authContext.mode === "local" ? "local" : input.authContext.scope;
  const serverDerivedSandboxMode = resolveDecisionSandboxMode(
    input.decision,
    input.verificationRuns,
  );
  const linkedPlan =
    input.decision.kind === "plan_approval"
      ? input.executionPlans?.[input.decision.sourceRefId]
      : undefined;
  const hasExtraCommands = Boolean(
    linkedPlan && linkedPlan.permissionEnvelope.extraAllowedCommands.length > 0,
  );
  return authorizeDecisionResolution({
    scope,
    kind: input.decision.kind,
    serverDerivedSandboxMode,
    hasCustomNote: input.hasCustomNote ?? false,
    recordToDecisionsDoc: input.recordToDecisionsDoc ?? false,
    hasExtraCommands,
  });
}
