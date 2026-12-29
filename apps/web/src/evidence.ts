import {
  authorizeDecisionResolution,
  authorizeElicitationResolution,
  type Decision,
  type DecisionResolutionAuthResult,
  type Elicitation,
  type ExecutionPlan,
  type ProjectRepository,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type RedGreenProof,
  type RemoteAuthContext,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type Thread,
  type Turn,
  type VerificationRun,
  type VerificationSandboxMode,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";

export type EvidenceStatus =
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

export const EVIDENCE_STATUS_LABELS: Readonly<Record<EvidenceStatus, string>> = {
  get verified_full() {
    return tr("Verified (Full)");
  },
  get contract_partial() {
    return tr("Contract Verified (Partial — Not Adoptable)");
  },
  get stale() {
    return tr("Stale");
  },
  get failed() {
    return tr("Failed");
  },
  get unmergeable() {
    return tr("Unmergeable");
  },
  get awaiting_approval() {
    return tr("Awaiting Approval");
  },
  get running() {
    return tr("Running");
  },
  get workspace_manifest_verified() {
    return tr("Manifest Verified (Non-Git — No Git Adopt)");
  },
  get workspace_manifest_stale() {
    return tr("Manifest Stale (Non-Git)");
  },
  get unverifiable() {
    return tr("Unverifiable");
  },
  get unconfigured() {
    return tr("Unconfigured");
  },
};

export interface RedGreenProofSummary {
  readonly status: "verified" | "red_did_not_fail" | "failed";
  readonly label: string;
  readonly satisfied: boolean;
  readonly required: boolean;
  readonly reproCommandIds: readonly string[];
  readonly reproTestPaths: readonly string[];
  readonly redTreeHash: string | null;
  readonly redExitCode: number | null;
  readonly greenExitCode: number | null;
  readonly failureReason: string | null;
}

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
  readonly latestWorkspaceRun: WorkspaceVerificationRun | null;
  readonly verdictHistory: readonly ReviewVerdict[];
  readonly latestVerdict: ReviewVerdict | null;
  readonly verdictMatchesLatestTree: boolean;
  readonly isStale: boolean;
  readonly staleReasons: readonly string[];
  readonly flakySummary: EvidenceFlakySummary | null;
  readonly redGreenProof: RedGreenProofSummary | null;
  readonly adoptAllowed: boolean;
  readonly adoptDisabledReason: string | null;
}

export interface DeriveThreadEvidenceInput {
  readonly thread: Thread | undefined;
  readonly repository: ProjectRepository | undefined;
  readonly verificationSpec: RepositoryVerificationSpec | undefined;
  readonly runs: readonly VerificationRun[];
  readonly verdicts: readonly ReviewVerdict[];
  readonly workspaceRuns?: readonly WorkspaceVerificationRun[] | undefined;
  readonly liveManifestSha256?: string | null | undefined;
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
    ? tr("Pass ({p0}/{p1} runs — flaky warning)", { p0: passedCount, p1: totalCount })
    : tr("Pass ({p0}/{p1} runs)", { p0: passedCount, p1: totalCount });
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

function pickLatestWorkspaceVerificationRun(
  runs: readonly WorkspaceVerificationRun[],
  threadId: string,
): WorkspaceVerificationRun | null {
  let latest: WorkspaceVerificationRun | null = null;
  for (const run of runs) {
    if (run.threadId !== threadId) {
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

export function deriveRedGreenProofSummary(
  proof: RedGreenProof | null | undefined,
): RedGreenProofSummary | null {
  if (!proof) {
    return null;
  }
  const status = proof.satisfied ? "verified" : proof.required ? "red_did_not_fail" : "failed";
  const label = proof.satisfied
    ? tr("Verified (Red → Green)")
    : proof.required
      ? tr("Red Did Not Fail")
      : tr("Red → Green Failed");
  return {
    status,
    label,
    satisfied: proof.satisfied,
    required: proof.required,
    reproCommandIds: [...proof.reproCommandIds],
    reproTestPaths: [...proof.reproTestPaths],
    redTreeHash: proof.redTreeHash,
    redExitCode: proof.redExitCode,
    greenExitCode: proof.greenExitCode,
    failureReason: proof.failureReason ?? null,
  };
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
    reasons.push(tr("Verification specification changed since this run."));
  }
  const currentRef = thread.latestCheckpointRef ?? latestTurn?.endCheckpointRef;
  if (currentRef && latestRun.checkpointRef !== currentRef) {
    reasons.push(tr("A newer checkpoint was captured after this verification run."));
  }
  if (thread.pendingVerificationTurnId) {
    reasons.push(tr("A new completed turn is awaiting verification."));
  }
  if (
    latestTurn &&
    (latestTurn.status === "requested" ||
      latestTurn.status === "dispatched" ||
      latestTurn.status === "streaming")
  ) {
    reasons.push(tr("An active turn is in progress."));
  }
  if (observedBaseSha && latestRun.baseSha && observedBaseSha !== latestRun.baseSha) {
    reasons.push(tr("Target base branch SHA advanced since this verification run."));
  }
  return reasons;
}

export function isAdoptionAllowedForThread(
  evidence: Pick<
    ThreadEvidenceState,
    "status" | "hasConfiguredSpec" | "isNonGit" | "latestRun" | "isStale"
  >,
): boolean {
  if (
    evidence.isNonGit ||
    evidence.status === "unverifiable" ||
    evidence.status === "workspace_manifest_verified" ||
    evidence.status === "workspace_manifest_stale"
  ) {
    return false;
  }
  if (!evidence.hasConfiguredSpec || evidence.status === "unconfigured") {
    return true;
  }
  const run = evidence.latestRun;
  if (!run) {
    return false;
  }
  if (run.redGreenProof?.required && !run.redGreenProof.satisfied) {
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
      return tr("Non-Git workspaces are unverifiable and cannot be merged or opened as a PR.");
    case "workspace_manifest_verified":
    case "workspace_manifest_stale":
      return tr(
        "Non-Git workspaces use manifest verification only and cannot be merged or opened as a PR.",
      );
    case "contract_partial":
      return tr(
        "Contract verification only covers contract-stage checks; full verification is required to adopt or create a PR.",
      );
    case "stale":
      return (
        staleReasons[0] ??
        tr("Verification evidence is stale or missing. Run verification before adopting.")
      );
    case "failed":
      return tr("Verification failed. Resolve the failure and re-verify before adopting.");
    case "unmergeable":
      return tr(
        "Changes conflict with the target base branch. Resolve merge conflicts before adopting.",
      );
    case "awaiting_approval":
      return tr("Verification is awaiting explicit human approval.");
    case "running":
      return tr("Verification is currently running.");
    case "verified_full":
    case "unconfigured":
      return "";
  }
}

/**
 * Derives the unified 1-screen Evidence Card state and strict Adopt/PR gate for a thread.
 */
export function deriveThreadEvidenceState(input: DeriveThreadEvidenceInput): ThreadEvidenceState {
  const {
    thread,
    repository,
    verificationSpec,
    runs,
    verdicts,
    workspaceRuns,
    liveManifestSha256,
    latestTurn,
    observedBaseSha,
  } = input;
  const verdictHistory = verdicts
    .filter((v) => v.targetThreadId === thread?.id && v.verdict !== "comment")
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const isNonGit = !thread || thread.role === "chat" || thread.repoId === null || !repository;

  if (isNonGit) {
    const verdictInfo = thread
      ? pickLatestReviewVerdict(verdicts, thread.id, null)
      : { verdict: null, matchesTree: false };
    const latestWorkspaceRun = thread
      ? pickLatestWorkspaceVerificationRun(workspaceRuns ?? [], thread.id)
      : null;

    if (!latestWorkspaceRun) {
      return {
        status: "unverifiable",
        badgeLabel: EVIDENCE_STATUS_LABELS.unverifiable,
        isNonGit: true,
        hasConfiguredSpec: false,
        latestRun: null,
        latestWorkspaceRun: null,
        verdictHistory,
        latestVerdict: verdictInfo.verdict,
        verdictMatchesLatestTree: false,
        isStale: false,
        staleReasons: [],
        flakySummary: null,
        redGreenProof: null,
        adoptAllowed: false,
        adoptDisabledReason: resolveAdoptDisabledReason("unverifiable", []),
      };
    }

    let wsStatus: EvidenceStatus;
    let wsStale = false;
    let wsStaleReasons: string[] = [];
    switch (latestWorkspaceRun.status) {
      case "queued":
      case "running":
        wsStatus = "running";
        break;
      case "awaiting_approval":
        wsStatus = "awaiting_approval";
        break;
      case "failed":
      case "rejected":
      case "error":
      case "interrupted":
        wsStatus = "failed";
        break;
      case "passed": {
        if (!liveManifestSha256) {
          wsStatus = "workspace_manifest_stale";
          wsStale = true;
          wsStaleReasons = [
            tr(
              "Live workspace manifest freshness is unverified since the last manifest verification run.",
            ),
          ];
        } else if (latestWorkspaceRun.manifestSha256 !== liveManifestSha256) {
          wsStatus = "workspace_manifest_stale";
          wsStale = true;
          wsStaleReasons = [
            tr("Workspace files changed since the last manifest verification run."),
          ];
        } else {
          wsStatus = "workspace_manifest_verified";
        }
        break;
      }
    }

    return {
      status: wsStatus,
      badgeLabel: EVIDENCE_STATUS_LABELS[wsStatus],
      isNonGit: true,
      hasConfiguredSpec: false,
      latestRun: null,
      latestWorkspaceRun,
      verdictHistory,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: false,
      isStale: wsStale,
      staleReasons: wsStaleReasons,
      flakySummary: null,
      redGreenProof: null,
      adoptAllowed: false,
      adoptDisabledReason: resolveAdoptDisabledReason(wsStatus, wsStaleReasons),
    };
  }

  const latestRun = pickLatestVerificationRun(runs, thread.id, repository.id);
  const verdictInfo = pickLatestReviewVerdict(
    verdicts,
    thread.id,
    latestRun?.mergedTreeHash ?? latestRun?.headTreeHash ?? null,
  );
  const flakySummary = computeFlakySummaryForRun(runs, latestRun);
  const redGreenProof = deriveRedGreenProofSummary(latestRun?.redGreenProof);
  const hasConfiguredSpec = Boolean(verificationSpec && verificationSpec.commands.length > 0);

  if (!hasConfiguredSpec || !verificationSpec) {
    return {
      status: "unconfigured",
      badgeLabel: EVIDENCE_STATUS_LABELS.unconfigured,
      isNonGit: false,
      hasConfiguredSpec: false,
      latestRun,
      latestWorkspaceRun: null,
      verdictHistory,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: verdictInfo.matchesTree,
      isStale: false,
      staleReasons: [],
      flakySummary,
      redGreenProof,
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
      status === "stale" ? [tr("No verification run has been recorded for this thread yet.")] : [];
    return {
      status,
      badgeLabel: EVIDENCE_STATUS_LABELS[status],
      isNonGit: false,
      hasConfiguredSpec: true,
      latestRun: null,
      latestWorkspaceRun: null,
      verdictHistory,
      latestVerdict: verdictInfo.verdict,
      verdictMatchesLatestTree: false,
      isStale: status === "stale",
      staleReasons,
      flakySummary: null,
      redGreenProof: null,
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
      } else if (latestRun.redGreenProof?.required && !latestRun.redGreenProof.satisfied) {
        status = "failed";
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
    latestWorkspaceRun: null,
    verdictHistory,
    latestVerdict: verdictInfo.verdict,
    verdictMatchesLatestTree: verdictInfo.matchesTree,
    isStale,
    staleReasons,
    flakySummary,
    redGreenProof,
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
  readonly elicitations?: Readonly<Record<string, Elicitation>>;
  readonly hasCustomNote?: boolean;
  readonly recordToDecisionsDoc?: boolean;
}): DecisionResolutionAuthResult {
  const scope = input.authContext.mode === "local" ? "local" : input.authContext.scope;
  if (
    scope === "supervisor" &&
    input.decision.kind === "question" &&
    input.decision.reason === "elicitation"
  ) {
    const linked = input.elicitations?.[input.decision.sourceRefId];
    if (!linked) {
      return {
        allowed: false,
        code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
        reason: tr("Open this question in the thread with full or local access to review it."),
      };
    }
    const elicitAuth = authorizeElicitationResolution({
      scope: "supervisor",
      trustLevel: linked.trustLevel,
      hasSecretField: linked.hasSecretField,
      sourceKind: linked.sourceKind,
      action: "decline",
      containsFreeformInput: false,
    });
    if (!elicitAuth.allowed) {
      return elicitAuth;
    }
  }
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
    decisionReason: input.decision.reason ?? null,
    serverDerivedSandboxMode,
    hasCustomNote: input.hasCustomNote ?? false,
    recordToDecisionsDoc: input.recordToDecisionsDoc ?? false,
    hasExtraCommands,
  });
}
