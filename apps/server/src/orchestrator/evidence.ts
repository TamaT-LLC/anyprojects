import {
  CHAT_SCOPE,
  type Decision,
  type DecisionBlockingScope,
  type DecisionEvidenceRef,
  type DecisionKind,
  type DecisionOption,
  type DecisionRiskLevel,
  type DomainEvent,
  EMPTY_TEST_DELTA_SUMMARY,
  type ExecutionPlanNode,
  type Permission,
  type Project,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type RoutingOutcome,
  resolveProjectRepairSettings,
  resolveThreadEvidenceFields,
  type Thread,
  type TrustLevel,
  type Turn,
  type VerificationRequestedScope,
  type VerificationRun,
} from "@anyprojects/contracts";

/** Minimal state view needed by pure Evidence & Decision helpers. */
export interface EvidenceStateView {
  readonly projects: Readonly<Record<string, Project>>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly verificationSpecs: Readonly<Record<string, RepositoryVerificationSpec>>;
  readonly verificationRuns: Readonly<Record<string, VerificationRun>>;
  readonly decisions: Readonly<Record<string, Decision>>;
  readonly executionPlanNodes: Readonly<Record<string, readonly ExecutionPlanNode[]>>;
}

export interface EvidenceDecisionContext {
  readonly now: number;
  readonly commandId: string;
  readonly nextId: () => string;
}

export function getRepoVerificationSpec(
  state: Pick<EvidenceStateView, "verificationSpecs">,
  repoId: string | null | undefined,
): RepositoryVerificationSpec | undefined {
  if (!repoId) {
    return undefined;
  }
  const spec = state.verificationSpecs[repoId];
  return spec && spec.commands.length > 0 ? spec : undefined;
}

export function isVerificationRunInflight(status: VerificationRun["status"]): boolean {
  return status === "queued" || status === "awaiting_approval" || status === "running";
}

export function hasInflightVerificationForThread(
  state: Pick<EvidenceStateView, "verificationRuns">,
  threadId: string,
  excludeRunId?: string,
): boolean {
  for (const runId in state.verificationRuns) {
    if (runId === excludeRunId) {
      continue;
    }
    const run = state.verificationRuns[runId];
    if (run && run.threadId === threadId && isVerificationRunInflight(run.status)) {
      return true;
    }
  }
  return false;
}

export function findLatestTurnForThread(
  state: Pick<EvidenceStateView, "turns">,
  threadId: string,
): Turn | undefined {
  let latest: Turn | undefined;
  for (const turnId in state.turns) {
    const turn = state.turns[turnId];
    if (!turn || turn.threadId !== threadId) {
      continue;
    }
    if (!latest) {
      latest = turn;
      continue;
    }
    if (turn.startedAt !== latest.startedAt) {
      if (turn.startedAt > latest.startedAt) {
        latest = turn;
      }
      continue;
    }
    if ((turn.ordinal ?? -1) >= (latest.ordinal ?? -1)) {
      latest = turn;
    }
  }
  return latest;
}

export function resolveThreadTrustLevel(
  state: Pick<EvidenceStateView, "turns">,
  threadId: string,
  preferredTurnId?: string | null,
): TrustLevel {
  // INV-EVD-004: Once a thread has any untrusted turn, the thread's trust level stays "untrusted"
  // so a single subsequent Coordinator steer or prompt cannot silently elevate it to "trusted".
  if (preferredTurnId) {
    const t = state.turns[preferredTurnId];
    if (t && t.threadId === threadId && t.trustLevel === "untrusted") {
      return "untrusted";
    }
  }
  for (const tid in state.turns) {
    const turn = state.turns[tid];
    if (turn && turn.threadId === threadId && turn.trustLevel === "untrusted") {
      return "untrusted";
    }
  }
  return findLatestTurnForThread(state, threadId)?.trustLevel ?? "trusted";
}

export function countContinuingWorkers(
  state: Pick<EvidenceStateView, "threads">,
  projectId: string | null,
  blockedThreadIds: ReadonlySet<string>,
): number {
  if (!projectId || projectId === CHAT_SCOPE) {
    return 0;
  }
  let count = 0;
  for (const tid in state.threads) {
    const t = state.threads[tid];
    if (
      t &&
      t.projectId === projectId &&
      t.role === "worker" &&
      t.status === "running" &&
      !blockedThreadIds.has(t.id)
    ) {
      count += 1;
    }
  }
  return count;
}

export function buildBlockingScope(
  state: Pick<EvidenceStateView, "threads">,
  projectId: string | null,
  blockedThreadIds: readonly string[],
  blockedNodeIds: readonly string[] = [],
  impactSummary?: string,
): DecisionBlockingScope {
  const blockedSet = new Set(blockedThreadIds);
  const continuingCount = countContinuingWorkers(state, projectId, blockedSet);
  const summary =
    impactSummary ??
    (blockedThreadIds.length === 0
      ? "No worker threads blocked"
      : `${blockedThreadIds.length} thread(s) waiting; ${continuingCount} other worker(s) continuing`);
  return {
    blockedThreadIds,
    blockedNodeIds,
    continuingCount,
    impactSummary: summary,
  };
}

export function findPlanNode(
  state: Pick<EvidenceStateView, "executionPlanNodes">,
  planId: string | null | undefined,
  nodeId: string | null | undefined,
): ExecutionPlanNode | undefined {
  if (!planId || !nodeId) {
    return undefined;
  }
  return state.executionPlanNodes[planId]?.find((n) => n.nodeId === nodeId);
}

export function hasDownstreamAuditNode(
  state: Pick<EvidenceStateView, "executionPlanNodes">,
  planId: string | null | undefined,
  nodeId: string | null | undefined,
): boolean {
  if (!planId || !nodeId) {
    return false;
  }
  const nodes = state.executionPlanNodes[planId];
  if (!nodes) {
    return false;
  }
  return nodes.some((n) => n.stage === "audit" && n.dependsOn.includes(nodeId));
}

export function findPendingDecisionsByThreadAndKind(
  state: Pick<EvidenceStateView, "decisions">,
  threadId: string,
  kind: DecisionKind,
): Decision[] {
  const matches: Decision[] = [];
  for (const id in state.decisions) {
    const dec = state.decisions[id];
    if (dec && dec.status === "pending" && dec.threadId === threadId && dec.kind === kind) {
      matches.push(dec);
    }
  }
  return matches;
}

export function findPendingDecisionBySourceRef(
  state: Pick<EvidenceStateView, "decisions">,
  kind: DecisionKind,
  sourceRefId: string,
): Decision | undefined {
  for (const id in state.decisions) {
    const dec = state.decisions[id];
    if (dec && dec.status === "pending" && dec.kind === kind && dec.sourceRefId === sourceRefId) {
      return dec;
    }
  }
  return undefined;
}

export function emitInvalidateDecision(
  ctx: EvidenceDecisionContext,
  decision: Decision,
  status: "superseded" | "expired",
  reason: string,
  events: DomainEvent[],
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: decision.projectId ?? CHAT_SCOPE,
    repoId: null,
    aggregateKind: "decision",
    aggregateId: decision.id,
    eventType: "DecisionInvalidated",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      decisionId: decision.id,
      projectId: decision.projectId,
      threadId: decision.threadId,
      status,
      reason,
      invalidatedAt: ctx.now,
    },
  });
}

export function emitResolveDecisionEvent(
  ctx: EvidenceDecisionContext,
  decision: Decision,
  optionId: string,
  responseNote: string | null,
  recordToDecisionsDoc: boolean,
  events: DomainEvent[],
): void {
  const resolvedDecision: Decision = {
    ...decision,
    status: "resolved",
    chosenOptionId: optionId,
    responseNote,
    resolvedAt: ctx.now,
  };
  events.push({
    eventId: ctx.nextId(),
    projectId: decision.projectId ?? CHAT_SCOPE,
    repoId: null,
    aggregateKind: "decision",
    aggregateId: decision.id,
    eventType: "DecisionResolved",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: {
      decision: resolvedDecision,
      optionId,
      responseNote,
      recordToDecisionsDoc,
      resolvedAt: ctx.now,
    },
  });
}

export function emitUpsertDecisionEvent(
  ctx: EvidenceDecisionContext,
  decision: Decision,
  events: DomainEvent[],
): void {
  events.push({
    eventId: ctx.nextId(),
    projectId: decision.projectId ?? CHAT_SCOPE,
    repoId: null,
    aggregateKind: "decision",
    aggregateId: decision.id,
    eventType: "DecisionUpserted",
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    payload: { decision },
  });
}

export function buildPermissionDecisionFromAcp(
  state: Pick<EvidenceStateView, "threads">,
  ctx: EvidenceDecisionContext,
  projectId: string,
  permission: Permission,
): Decision {
  const trustLevel: TrustLevel = permission.trustLevel ?? "trusted";
  const riskLevel: DecisionRiskLevel = trustLevel === "untrusted" ? "high" : "medium";
  const thread = state.threads[permission.threadId];
  const nodeIds = thread?.planNodeId ? [thread.planNodeId] : [];
  return {
    id: `decision:perm:${permission.id}`,
    projectId: projectId === CHAT_SCOPE ? null : projectId,
    threadId: permission.threadId,
    kind: "permission",
    status: "pending",
    trustLevel,
    sourceRefId: permission.id,
    riskLevel,
    reason: permission.origin ?? "acp",
    question: `Approve ${permission.toolName} (${permission.toolKind})?`,
    options: [
      {
        id: "approve",
        label: "Approve once",
        consequenceSummary: permission.inputSummary,
        riskLevel,
        action: "approve",
      },
      {
        id: "deny",
        label: "Deny",
        consequenceSummary: "Reject this tool call",
        riskLevel: "low",
        action: "deny",
      },
    ],
    recommendedOptionId: trustLevel === "untrusted" ? null : "approve",
    evidence: {
      summary: permission.inputSummary,
    },
    blockingScope: buildBlockingScope(
      state,
      projectId === CHAT_SCOPE ? null : projectId,
      [permission.threadId],
      nodeIds,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
}

export function buildAdoptDecisionForVerification(
  state: Pick<EvidenceStateView, "threads">,
  ctx: EvidenceDecisionContext,
  thread: Thread,
  run: VerificationRun,
  trustLevel: TrustLevel,
  reviewVerdict?: ReviewVerdict,
): Decision {
  const nodeIds = thread.planNodeId ? [thread.planNodeId] : [];
  const requestChanges = reviewVerdict?.verdict === "request_changes";
  const options: DecisionOption[] = [
    {
      id: "merge",
      label: "Merge into base branch",
      consequenceSummary: "Atomically adopt verified mergedTreeHash into base branch",
      riskLevel: "low",
      action: "merge",
    },
    {
      id: "pr",
      label: "Create PR",
      consequenceSummary: "Push verified tree to PR branch",
      riskLevel: "low",
      action: "pr",
    },
    {
      id: "steer",
      label: "Steer worker",
      consequenceSummary: "Request follow-up edits from worker",
      riskLevel: "low",
      action: "steer",
    },
    {
      id: "discard",
      label: "Discard",
      consequenceSummary: "Close without adopting changes",
      riskLevel: "medium",
      action: "discard",
    },
  ];
  const evidence: DecisionEvidenceRef = {
    verificationRunId: run.id,
    ...(reviewVerdict ? { reviewVerdictId: reviewVerdict.id } : {}),
    baseSha: run.baseSha,
    headTreeHash: run.headTreeHash,
    mergedTreeHash: run.mergedTreeHash,
    summary: reviewVerdict
      ? `Verified (${run.executedCommandIds.length} checks); review=${reviewVerdict.verdict}`
      : `All ${run.executedCommandIds.length} verification command(s) passed`,
  };
  return {
    id: ctx.nextId(),
    projectId: thread.projectId === CHAT_SCOPE ? null : thread.projectId,
    threadId: thread.id,
    kind: "adopt",
    status: "pending",
    trustLevel,
    sourceRefId: run.id,
    riskLevel: requestChanges ? "medium" : "low",
    reason: requestChanges ? "review_request_changes" : "verification_passed",
    question: requestChanges
      ? `Verification passed but review requested changes for "${thread.title}".`
      : `Verification passed for "${thread.title}". Adopt verified changes?`,
    options,
    recommendedOptionId: trustLevel === "trusted" && !requestChanges ? "merge" : null,
    evidence,
    blockingScope: buildBlockingScope(state, thread.projectId, [thread.id], nodeIds),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
}

export function buildRepairExhaustedDecision(
  state: Pick<EvidenceStateView, "threads">,
  ctx: EvidenceDecisionContext,
  thread: Thread,
  run: VerificationRun | null,
  reason: string,
  trustLevel: TrustLevel,
): Decision {
  const nodeIds = thread.planNodeId ? [thread.planNodeId] : [];
  const highRisk =
    reason === "untrusted_thread" ||
    reason === "verification_surface_touched" ||
    reason === "locked_tests_touched";
  const riskLevel: DecisionRiskLevel = highRisk ? "high" : "medium";
  const options: DecisionOption[] =
    reason === "merge_conflict_unresolved"
      ? [
          {
            id: "sync_and_repair",
            label: "Sync base & instruct worker",
            consequenceSummary: "Keep or restart base merge in worktree and resume conflict repair",
            riskLevel: "medium",
            action: "sync_and_repair",
          },
          {
            id: "rerun",
            label: "Re-run verification",
            consequenceSummary: "Finalize resolved merge checkpoint and queue fresh verification",
            riskLevel: "low",
            action: "rerun",
          },
          {
            id: "steer",
            label: "Steer worker",
            consequenceSummary: "Reset repair attempts and send manual instructions",
            riskLevel: "low",
            action: "steer",
          },
          {
            id: "dismiss",
            label: "Dismiss",
            consequenceSummary: "Leave worker halted",
            riskLevel: "low",
            action: "dismiss",
          },
        ]
      : reason === "merge_conflict" || reason === "base_advanced_failure"
        ? [
            {
              id: "sync_and_repair",
              label: "Sync base & instruct worker",
              consequenceSummary: "Merge latest baseSha into worker worktree and resume repair",
              riskLevel: "medium",
              action: "sync_and_repair",
            },
            {
              id: "steer",
              label: "Steer worker",
              consequenceSummary: "Reset repair attempts and send manual instructions",
              riskLevel: "low",
              action: "steer",
            },
            {
              id: "dismiss",
              label: "Dismiss",
              consequenceSummary: "Leave worker halted",
              riskLevel: "low",
              action: "dismiss",
            },
          ]
        : reason === "verification_rejected" ||
            reason === "infrastructure_error" ||
            reason === "checkpoint_unavailable" ||
            reason === "daemon_restarted" ||
            reason === "verification_spec_changed"
          ? [
              {
                id: "rerun",
                label: "Re-run verification",
                consequenceSummary: "Queue fresh verification on current checkpoint",
                riskLevel: "low",
                action: "rerun",
              },
              {
                id: "steer",
                label: "Steer worker",
                consequenceSummary: "Reset repair attempts and send manual instructions",
                riskLevel: "low",
                action: "steer",
              },
              {
                id: "dismiss",
                label: "Dismiss",
                consequenceSummary: "Leave worker halted",
                riskLevel: "low",
                action: "dismiss",
              },
            ]
          : [
              {
                id: "steer",
                label: "Steer worker",
                consequenceSummary: "Reset repair attempts and resume with guidance",
                riskLevel: "low",
                action: "steer",
              },
              {
                id: "escalate",
                label: "Escalate to Coordinator",
                consequenceSummary: "Hand issue back to Coordinator",
                riskLevel: "low",
                action: "escalate",
              },
              {
                id: "dismiss",
                label: "Dismiss",
                consequenceSummary: "Leave worker halted",
                riskLevel: "low",
                action: "dismiss",
              },
            ];

  return {
    id: ctx.nextId(),
    projectId: thread.projectId === CHAT_SCOPE ? null : thread.projectId,
    threadId: thread.id,
    kind: "repair_exhausted",
    status: "pending",
    trustLevel,
    sourceRefId: run?.id ?? thread.id,
    riskLevel,
    reason,
    question: `Auto-repair halted for "${thread.title}" (${reason}).`,
    options,
    recommendedOptionId: null,
    evidence: run
      ? {
          verificationRunId: run.id,
          baseSha: run.baseSha,
          headTreeHash: run.headTreeHash,
          mergedTreeHash: run.mergedTreeHash,
          summary:
            run.conflictingFiles.length > 0
              ? `Conflicting files: ${run.conflictingFiles.join(", ")}`
              : run.errorKind
                ? `Verification error: ${run.errorKind}`
                : `Failed command=${run.failedCommandId ?? "none"} exit=${run.exitCode ?? "n/a"}`,
        }
      : { summary: reason },
    blockingScope: buildBlockingScope(state, thread.projectId, [thread.id], nodeIds),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
}

export function buildQueuedVerificationRun(input: {
  readonly id: string;
  readonly projectId: string;
  readonly repoId: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly checkpointRef: string;
  readonly specHash: string;
  readonly requestedScope: VerificationRequestedScope;
  readonly baseRef?: string | null;
  readonly baseTarget?: "local" | "remote";
  readonly startedAt: number;
}): VerificationRun {
  return {
    id: input.id,
    projectId: input.projectId,
    repoId: input.repoId,
    threadId: input.threadId,
    turnId: input.turnId,
    checkpointRef: input.checkpointRef,
    baseRef: input.baseRef ?? null,
    ...(input.baseTarget !== undefined ? { baseTarget: input.baseTarget } : {}),
    baseSha: null,
    headTreeHash: null,
    mergedTreeHash: null,
    verifiedCommitSha: null,
    specHash: input.specHash,
    requestedScope: input.requestedScope,
    adoptable: false,
    executedCommandIds: [],
    status: "queued",
    failureKind: null,
    exitCode: null,
    failedCommandId: null,
    errorKind: null,
    logBlobSha256: null,
    logDigest: null,
    testDelta: EMPTY_TEST_DELTA_SUMMARY,
    conflictingFiles: [],
    sandboxMode: null,
    envFingerprint: null,
    startedAt: input.startedAt,
    endedAt: null,
  };
}

export function evaluateRepairHaltReason(input: {
  readonly state: Pick<EvidenceStateView, "projects" | "threads" | "turns" | "verificationRuns"> & {
    readonly engineCircuits: Readonly<Record<string, { readonly state: string } | undefined>>;
  };
  readonly project: Project;
  readonly thread: Thread;
  readonly run: VerificationRun;
  readonly trustLevel: TrustLevel;
  readonly engineCanDispatch: boolean;
  readonly hasAvailabilityError: boolean;
}): string | null {
  if (input.run.status !== "failed") {
    return null;
  }
  if (input.run.failureKind !== "command_exit") {
    return input.run.failureKind ?? "verification_failed";
  }

  const repairSettings = resolveProjectRepairSettings(input.project);
  const threadEvidence = resolveThreadEvidenceFields(input.thread);

  // Guard 1: opt-in enabled & attempts remaining
  if (!repairSettings.autoRepairEnabled) {
    return "auto_repair_disabled";
  }
  if (threadEvidence.repairAttemptsSinceUser >= repairSettings.maxRepairAttempts) {
    return "max_repair_attempts_reached";
  }

  // Guard 2: verification surface touched, locked tests touched, or untrusted
  if (input.run.testDelta.upstreamLockedTestsTouched) {
    return "locked_tests_touched";
  }
  if (input.run.testDelta.verificationSurfaceTouched) {
    return "verification_surface_touched";
  }
  if (input.trustLevel === "untrusted") {
    return "untrusted_thread";
  }

  // Guard 3: repeated identical logDigest from previous failed run on this thread
  if (input.run.logDigest !== null) {
    const prevFailed = findLatestPreviousFailedRun(
      input.state.verificationRuns,
      input.thread.id,
      input.run.id,
    );
    if (prevFailed && prevFailed.logDigest === input.run.logDigest) {
      return "repeated_log_digest";
    }
  }

  // Guard 4: previous turn ended in TurnInterrupted
  const runTurn = input.run.turnId ? input.state.turns[input.run.turnId] : undefined;
  const latestTurn = findLatestTurnForThread(input.state, input.thread.id);
  if (runTurn?.status === "interrupted" || latestTurn?.status === "interrupted") {
    return "previous_turn_interrupted";
  }

  // Guard 5: engine circuit open or recent availability error
  if (!input.engineCanDispatch || input.hasAvailabilityError) {
    return "engine_unavailable";
  }

  // Guard 6: same headTreeHash previously passed on an older baseSha (semantic base-advance conflict)
  if (input.run.headTreeHash !== null && input.run.baseSha !== null) {
    for (const runId in input.state.verificationRuns) {
      const other = input.state.verificationRuns[runId];
      if (
        other &&
        other.id !== input.run.id &&
        other.threadId === input.thread.id &&
        other.status === "passed" &&
        other.headTreeHash === input.run.headTreeHash &&
        other.baseSha !== null &&
        other.baseSha !== input.run.baseSha
      ) {
        return "base_advanced_failure";
      }
    }
  }

  return null;
}

function findLatestPreviousFailedRun(
  runs: Readonly<Record<string, VerificationRun>>,
  threadId: string,
  currentRunId: string,
): VerificationRun | undefined {
  const current = runs[currentRunId];
  let latest: VerificationRun | undefined;
  for (const runId in runs) {
    if (runId === currentRunId) {
      continue;
    }
    const r = runs[runId];
    if (!r || r.threadId !== threadId || r.status !== "failed") {
      continue;
    }
    if (current && r.startedAt > current.startedAt) {
      continue;
    }
    if (!latest || r.startedAt >= latest.startedAt) {
      latest = r;
    }
  }
  return latest;
}

export function buildRoutingOutcomeForRun(
  state: Pick<EvidenceStateView, "verificationRuns">,
  thread: Thread,
  run: VerificationRun,
  repairAttempts: number,
  now: number,
): RoutingOutcome | null {
  if (!thread.routing || (run.status !== "passed" && run.status !== "failed")) {
    return null;
  }
  let hadPriorTerminalRun = false;
  for (const id in state.verificationRuns) {
    if (id === run.id) {
      continue;
    }
    const other = state.verificationRuns[id];
    if (
      other &&
      other.threadId === thread.id &&
      (other.status === "passed" || other.status === "failed")
    ) {
      hadPriorTerminalRun = true;
      break;
    }
  }
  return {
    id: `ro:${run.id}`,
    projectId: thread.projectId,
    repoId: thread.repoId ?? null,
    threadId: thread.id,
    slot: thread.routing.slot,
    profileId: thread.routing.profileId,
    engine: thread.routing.engine,
    family: thread.routing.family,
    firstPassVerified: hadPriorTerminalRun ? null : run.status === "passed",
    repairAttempts,
    finalVerified: run.status === "passed",
    adopted: false,
    arenaGroupId: thread.arenaGroupId,
    recordedAt: now,
  };
}

export function isLocalBaseRef(
  baseRef: string | null | undefined,
  baseTarget?: "local" | "remote",
): boolean {
  if (baseTarget === "remote") {
    return false;
  }
  if (!baseRef) {
    return true;
  }
  return baseRef.startsWith("refs/heads/");
}
