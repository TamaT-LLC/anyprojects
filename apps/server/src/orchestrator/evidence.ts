import {
  ALL_ROUTING_SLOTS,
  BUILTIN_EXECUTION_PROFILES,
  CHAT_SCOPE,
  type Decision,
  type DecisionBlockingScope,
  type DecisionEvidenceRef,
  type DecisionKind,
  type DecisionOption,
  type DecisionRiskLevel,
  type DomainEvent,
  type Elicitation,
  EMPTY_TEST_DELTA_SUMMARY,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type ExecutionPlanPendingPatch,
  type IntegrationTrain,
  inferModelFamily,
  type MessageItem,
  type Permission,
  type Project,
  type ProofMode,
  type RedGreenProof,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type RoutingOutcome,
  type RoutingSlot,
  resolveProjectRepairSettings,
  resolveThreadEvidenceFields,
  type SharedContextState,
  type Thread,
  type TrustLevel,
  type Turn,
  type VerificationCommandSpec,
  type VerificationRequestedScope,
  type VerificationRun,
  type VerificationSandboxMode,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { isAutoIntegrationPlan } from "./execution-plan.js";

/** Minimal state view needed by pure Evidence & Decision helpers. */
export interface EvidenceStateView {
  readonly projects: Readonly<Record<string, Project>>;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly verificationSpecs: Readonly<Record<string, RepositoryVerificationSpec>>;
  readonly verificationRuns: Readonly<Record<string, VerificationRun>>;
  readonly reviewVerdicts: Readonly<Record<string, ReviewVerdict>>;
  readonly messages: Readonly<Record<string, MessageItem>>;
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

export function isIntegrationTrainRun(run: Pick<VerificationRun, "checkpointRef">): boolean {
  return run.checkpointRef.startsWith("refs/anyprojects/trains/");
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
    if (
      run &&
      run.threadId === threadId &&
      !isIntegrationTrainRun(run) &&
      isVerificationRunInflight(run.status)
    ) {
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
  return nodes.some(
    (n) => n.stage === "audit" && n.status !== "cancelled" && n.dependsOn.includes(nodeId),
  );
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
  // Train の先頭 Worker はメンバー経由とスレッド経由の両方で同じ採用判断に到達する。
  if (
    decision.kind === "adopt" &&
    decision.reason === "integration_train_passed" &&
    events.some(
      (event) =>
        event.eventType === "DecisionInvalidated" && event.payload.decisionId === decision.id,
    )
  )
    return;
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
  const riskLevel: DecisionRiskLevel =
    permission.privileged || trustLevel === "untrusted" ? "high" : "medium";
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
    reason: permission.privileged ? "privileged_command" : (permission.origin ?? "acp"),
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
    recommendedOptionId: permission.privileged || trustLevel === "untrusted" ? null : "approve",
    evidence: {
      summary: permission.inputSummary,
      ...(permission.escalationReason ? { escalationReason: permission.escalationReason } : {}),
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
    reason === "scope_violation" ||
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
  readonly proofMode?: ProofMode;
  readonly reproCommandIds?: readonly string[];
  readonly startedAt: number;
}): VerificationRun {
  const redGreenProof: RedGreenProof | undefined =
    input.proofMode === "red_green"
      ? {
          required: true,
          satisfied: false,
          reproCommandIds: input.reproCommandIds ? [...input.reproCommandIds] : [],
          reproTestPaths: [],
          baseSha: null,
          redTreeHash: null,
          mergedTreeHash: null,
          redExitCode: null,
          greenExitCode: null,
          failureReason: null,
        }
      : undefined;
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
    ...(redGreenProof !== undefined ? { redGreenProof } : {}),
    startedAt: input.startedAt,
    endedAt: null,
  };
}

interface GoalState {
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>>;
  readonly sharedContextByProject?: Readonly<Record<string, SharedContextState>>;
}
export function hasActiveInFlightGoalOrPlan(
  state: GoalState,
  projectId: string,
  thread: Thread,
): boolean {
  return (
    (!!thread.planId && state.executionPlans?.[thread.planId]?.status === "running") ||
    !!state.sharedContextByProject?.[projectId]?.docs.goal?.sections.some(
      (s) => s.body.trim().length > 0,
    )
  );
}
export function effectiveMaxRepairAttempts(state: GoalState, project: Project, thread: Thread) {
  const settings = resolveProjectRepairSettings(project);
  return settings.autoRepairEnabled
    ? settings.maxRepairAttempts
    : hasActiveInFlightGoalOrPlan(state, project.id, thread)
      ? 1
      : 0;
}
export function evaluateRepairHaltReason(input: {
  readonly state: GoalState &
    Pick<EvidenceStateView, "projects" | "threads" | "turns" | "verificationRuns"> & {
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

  const limit = effectiveMaxRepairAttempts(input.state, input.project, input.thread);
  const threadEvidence = resolveThreadEvidenceFields(input.thread);

  // 明示設定または進行中の目標に応じた残り回数を確認する。
  if (limit === 0) {
    return "auto_repair_disabled";
  }
  if (threadEvidence.repairAttemptsSinceUser >= limit) {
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

/**
 * 検証対象のターン（不明ならスレッド全体）の、最新の完了済み返信で実際に使われたモデル。
 * 最新の返信で特定できていなければ、エンジン切り替え前の古いモデルを拾わないよう、
 * それ以前の返信は見ない。`engine` と系統が合わないモデルも採用しない。
 * Antigravity は複数の提供元のモデルを動かせるため、系統では除外しない。
 */
function latestReplyModel(
  messages: Readonly<Record<string, MessageItem>>,
  threadId: string,
  turnId: string | null,
  engine: EngineId,
): string | null {
  let latest: MessageItem | null = null;
  for (const id in messages) {
    const message = messages[id];
    if (
      message?.threadId === threadId &&
      (turnId === null || message.turnId === turnId) &&
      message.role === "assistant" &&
      message.status === "complete" &&
      (!latest || isLaterMessage(message, latest))
    ) {
      latest = message;
    }
  }
  const model = latest?.model;
  if (!model) {
    return null;
  }
  return engine === "antigravity" || inferModelFamily(engine, model) === inferModelFamily(engine)
    ? model
    : null;
}

function isLaterMessage(a: MessageItem, b: MessageItem): boolean {
  const diff = (a.ordinal ?? -1) - (b.ordinal ?? -1);
  return diff !== 0 ? diff > 0 : a.id > b.id;
}

export function countReviewRejects(
  verdicts: Readonly<Record<string, ReviewVerdict>>,
  threadId: string,
): number {
  const rejected = new Set<string>();
  for (const id in verdicts) {
    const verdict = verdicts[id];
    if (verdict?.targetThreadId === threadId && verdict.verdict === "request_changes") {
      rejected.add(verdict.targetTreeHash);
    }
  }
  return rejected.size;
}

/**
 * 検証対象のターンを動かした経路。検証中にエンジンを切り替えても、起動時の記録を使う。
 * 記録のない旧形式のターンでは現在の設定から推定し、エンジンの異なる古い Routing は使わない。
 */
function resolveRunRoute(
  turn: Turn | undefined,
  thread: Thread,
): Pick<RoutingOutcome, "engine" | "family"> & {
  readonly model: string | null;
  readonly effort: string | null;
} {
  if (turn?.executionEngine) {
    return {
      engine: turn.executionEngine,
      family: inferModelFamily(turn.executionEngine),
      model: turn.executionModel ?? null,
      effort: turn.executionEffort ?? null,
    };
  }
  const engine = thread.preferredEngine;
  const routing = thread.routing?.engine === engine ? thread.routing : null;
  return {
    engine,
    family: routing?.family ?? inferModelFamily(engine, thread.preferredModel),
    model: routing?.model ?? thread.preferredModel ?? null,
    effort: routing?.effort ?? thread.preferredEffort ?? null,
  };
}

export function buildReviewOutcome(
  state: Pick<EvidenceStateView, "messages" | "turns" | "threads" | "verificationRuns">,
  thread: Thread,
  verdict: ReviewVerdict,
  last: RoutingOutcome | undefined,
): RoutingOutcome | null {
  if (!thread.routing || thread.role !== "worker" || verdict.verdict === "comment") return null;
  const turns = Object.values(state.turns)
    .filter((t) => t.threadId === thread.id)
    .sort(
      (a, b) =>
        (b.ordinal ?? 0) - (a.ordinal ?? 0) ||
        b.startedAt - a.startedAt ||
        b.id.localeCompare(a.id),
    );
  const reviewer = state.threads[verdict.reviewerThreadId]?.routing;
  const pinned =
    reviewer?.reviewOfThreadId === thread.id &&
    reviewer.reviewTargetTreeHash === verdict.targetTreeHash
      ? reviewer.reviewTargetTurnId
      : undefined;
  // 旧形式や検証起点のレビューでは、同じツリーを検証したターンを使う。
  const targetId =
    pinned !== undefined
      ? pinned
      : Object.values(state.verificationRuns)
          .filter(
            (run) =>
              run.threadId === thread.id &&
              run.turnId &&
              (run.headTreeHash === verdict.targetTreeHash ||
                run.mergedTreeHash === verdict.targetTreeHash),
          )
          .sort((a, b) => b.startedAt - a.startedAt || b.id.localeCompare(a.id))[0]?.turnId;
  const index = targetId === undefined ? 0 : turns.findIndex((t) => t.id === targetId);
  const turn = turns[index];
  const taskTurnId =
    (index < 0 ? [] : turns.slice(index)).find(
      (t) => t.triggerKind === "user" || t.triggerKind === "coordinator_steer",
    )?.id ?? null;
  const next =
    last?.finalReviewVerdict === "approve" &&
    last.targetTreeHash !== verdict.targetTreeHash &&
    taskTurnId !== null &&
    taskTurnId !== last.reviewCycle?.taskTurnId;
  const prior = next ? undefined : last;
  const cycle = prior?.reviewCycle?.number ?? (last?.reviewCycle?.number ?? 0) + 1;
  const rejected = prior?.reviewCycle?.rejectedTrees ?? [];
  if (
    prior?.targetTreeHash === verdict.targetTreeHash &&
    prior.finalReviewVerdict === verdict.verdict
  )
    return null;
  const route = resolveRunRoute(turn, thread);
  const actualModel =
    (turn ? latestReplyModel(state.messages, thread.id, turn.id, route.engine) : null) ??
    route.model;
  const rejectedTrees =
    verdict.verdict === "request_changes" && !rejected.includes(verdict.targetTreeHash)
      ? [...rejected, verdict.targetTreeHash]
      : rejected;
  return {
    id: `ro:review:${thread.id}:${cycle}`,
    source: "review",
    projectId: thread.projectId,
    repoId: thread.repoId ?? null,
    threadId: thread.id,
    slot: thread.routing.slot,
    profileId: thread.routing.profileId,
    engine: route.engine,
    family: actualModel ? inferModelFamily(route.engine, actualModel) : route.family,
    actualModel,
    actualEffort: route.effort,
    arenaGroupId: thread.arenaGroupId,
    adopted: prior?.adopted ?? false,
    recordedAt: verdict.createdAt,
    firstPassVerified: null,
    finalVerified: null,
    firstPassReviewed: prior?.firstPassReviewed ?? verdict.verdict === "approve",
    finalReviewVerdict: verdict.verdict,
    targetTreeHash: verdict.targetTreeHash,
    reviewRejectCount: rejectedTrees.length,
    repairAttempts:
      (prior?.repairAttempts ?? 0) +
      (prior?.finalReviewVerdict === "request_changes" &&
      prior.targetTreeHash !== verdict.targetTreeHash
        ? 1
        : 0),
    reviewCycle: { number: cycle, taskTurnId, turnId: turn?.id ?? null, rejectedTrees },
  };
}

export function buildRoutingOutcomeForRun(
  state: Pick<EvidenceStateView, "verificationRuns" | "reviewVerdicts" | "messages" | "turns">,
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
  const route = resolveRunRoute(run.turnId ? state.turns[run.turnId] : undefined, thread);
  const { engine } = route;
  const actualModel =
    latestReplyModel(state.messages, thread.id, run.turnId, engine) ?? route.model;
  return {
    source: "verification",
    id: `ro:${run.id}`,
    projectId: thread.projectId,
    repoId: thread.repoId ?? null,
    threadId: thread.id,
    slot: thread.routing.slot,
    profileId: thread.routing.profileId,
    engine,
    family: actualModel !== null ? inferModelFamily(engine, actualModel) : route.family,
    firstPassVerified: hadPriorTerminalRun ? null : run.status === "passed",
    repairAttempts,
    finalVerified: run.status === "passed",
    adopted: false,
    arenaGroupId: thread.arenaGroupId,
    recordedAt: now,
    actualModel,
    actualEffort: route.effort,
    reviewRejectCount: countReviewRejects(state.reviewVerdicts, thread.id),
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

const VALID_ROUTING_SLOT_SET = new Set<string>(ALL_ROUTING_SLOTS);

export interface RoutingOverrideTarget {
  readonly slot: RoutingSlot;
  readonly profileId: string;
}

function tryValidateRoutingPair(
  rawSlot: unknown,
  rawProfileId: unknown,
): RoutingOverrideTarget | null {
  if (typeof rawSlot !== "string" || typeof rawProfileId !== "string") {
    return null;
  }
  const slot = rawSlot.trim();
  const profileId = rawProfileId.trim();
  if (VALID_ROUTING_SLOT_SET.has(slot) && Object.hasOwn(BUILTIN_EXECUTION_PROFILES, profileId)) {
    return { slot: slot as RoutingSlot, profileId };
  }
  return null;
}

function tryExtractFromRecord(
  record: Readonly<Record<string, unknown>>,
): RoutingOverrideTarget | null {
  const direct =
    tryValidateRoutingPair(record["slot"], record["profileId"]) ??
    tryValidateRoutingPair(record["slot"], record["recommendedProfileId"]);
  if (direct) {
    return direct;
  }
  const overrides = record["slotProfileOverrides"];
  if (typeof overrides === "object" && overrides !== null && !Array.isArray(overrides)) {
    for (const [k, v] of Object.entries(overrides as Record<string, unknown>)) {
      const pair = tryValidateRoutingPair(k, v);
      if (pair) {
        return pair;
      }
    }
  }
  return null;
}

function tryExtractFromText(raw: string | null | undefined): RoutingOverrideTarget | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        const recHit = tryExtractFromRecord(parsed as Record<string, unknown>);
        if (recHit) {
          return recHit;
        }
      }
    } catch {
      // Fall through to token parsing
    }
  }

  // Delimited token scan (supports "rec:<slot>:<profileId>", "apply:<slot>=<profileId>", "slot -> profileId", etc.)
  const tokens = trimmed
    .split(/[\s:,;/|=()[\]{}'"`]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0);

  let foundSlot: RoutingSlot | null = null;
  let foundProfileId: string | null = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i] as string;
    if (VALID_ROUTING_SLOT_SET.has(tok)) {
      const next = tokens[i + 1];
      if (next && Object.hasOwn(BUILTIN_EXECUTION_PROFILES, next)) {
        return { slot: tok as RoutingSlot, profileId: next };
      }
      if (!foundSlot) {
        foundSlot = tok as RoutingSlot;
      }
    } else if (Object.hasOwn(BUILTIN_EXECUTION_PROFILES, tok) && !foundProfileId) {
      foundProfileId = tok;
    }
  }
  if (foundSlot && foundProfileId) {
    return { slot: foundSlot, profileId: foundProfileId };
  }
  return null;
}

/**
 * Extracts the target `{ slot, profileId }` for `AC-803` `routing_recommendation` decisions
 * from `chosenOption`, `decision.sourceRefId`, or `decision.evidence`.
 */
export function extractRoutingRecommendationOverride(
  decision: Pick<Decision, "sourceRefId" | "evidence" | "question">,
  chosenOption: DecisionOption,
): RoutingOverrideTarget | null {
  const optionRecord = chosenOption as unknown as Record<string, unknown>;
  const fromOptionRecord = tryExtractFromRecord(optionRecord);
  if (fromOptionRecord) {
    return fromOptionRecord;
  }
  const fromOptionAction = tryExtractFromText(chosenOption.action);
  if (fromOptionAction) {
    return fromOptionAction;
  }

  // Prefer structured machine fields (sourceRefId / evidence) before free-form prose
  // like consequenceSummary ("Override slot ... from <old> to <new>").
  const fromSourceRef = tryExtractFromText(decision.sourceRefId);
  if (fromSourceRef) {
    return fromSourceRef;
  }

  if (decision.evidence) {
    const evRecord = decision.evidence as unknown as Record<string, unknown>;
    const fromEvRecord = tryExtractFromRecord(evRecord);
    if (fromEvRecord) {
      return fromEvRecord;
    }
    const fromEvText = tryExtractFromText(decision.evidence.summary);
    if (fromEvText) {
      return fromEvText;
    }
  }

  const fromOptionProse =
    tryExtractFromText(chosenOption.consequenceSummary) ??
    tryExtractFromText(chosenOption.description);
  if (fromOptionProse) {
    return fromOptionProse;
  }

  return tryExtractFromText(decision.question);
}

export function buildDecisionAnswerPromptText(input: {
  readonly decision: Pick<Decision, "id" | "kind" | "question" | "options" | "reason">;
  readonly chosenOptionId: string;
  readonly responseNote?: string | null;
  readonly recordedToDecisionsDoc?: boolean;
}): string {
  const option = input.decision.options.find((o) => o.id === input.chosenOptionId);
  const optionLabel = option?.label ?? input.chosenOptionId;
  const lines: string[] = [
    `[Decision Answer] ${input.decision.question}`,
    `- Decision ID: ${input.decision.id}`,
    `- Selected Option: ${optionLabel} (${input.chosenOptionId})`,
  ];
  if (option?.consequenceSummary) {
    lines.push(`- Expected Action: ${option.consequenceSummary}`);
  }
  const trimmedNote = input.responseNote?.trim() ?? "";
  if (trimmedNote.length > 0) {
    lines.push(`- Note: ${trimmedNote}`);
  }
  if (input.recordedToDecisionsDoc) {
    lines.push("- Recorded to Shared Context: decisions");
  }
  lines.push(
    '- Continue your assigned task incorporating this decision and call finish({ status: "done", summary, nextSteps? }) when ready.',
  );
  return lines.join("\n");
}

export function buildPlanApprovalDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly decisionId: string;
  readonly plan: ExecutionPlan;
  readonly nodes: readonly ExecutionPlanNode[];
  readonly trustLevel: TrustLevel;
  readonly isPatch: boolean;
  readonly patchReason?: string;
  readonly planPatch?: ExecutionPlanPendingPatch | null;
}): Decision {
  const extraCommands = input.plan.permissionEnvelope.extraAllowedCommands;
  const hasExtra = extraCommands.length > 0;
  const extraCommandsDesc = extraCommands
    .map((rule) => [rule.executable, ...rule.argsPrefix].join(" "))
    .join(", ");
  const riskLevel: DecisionRiskLevel =
    input.trustLevel === "untrusted" || hasExtra ? "high" : "medium";
  const pendingNodeIds = input.nodes
    .filter((n) => n.status === "pending" || n.status === "ready")
    .map((n) => n.nodeId);
  const patchAddIds = input.planPatch?.addNodes.map((n) => n.nodeId) ?? [];
  const patchCancelIds = input.planPatch?.cancelNodeIds ?? [];
  const repoCount = input.plan.permissionEnvelope.allowedRepoIds.length;
  const patchSummary = input.planPatch
    ? `; patch add=[${patchAddIds.join(", ")}] cancel=[${patchCancelIds.join(", ")}]`
    : "";
  const extraSummary = hasExtra ? `; extraAllowedCommands=[${extraCommandsDesc}]` : "";
  return {
    id: input.decisionId,
    projectId: input.plan.projectId,
    threadId: input.plan.coordinatorThreadId,
    kind: "plan_approval",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.plan.id,
    riskLevel,
    reason: input.isPatch ? "plan_patch" : "plan_approval",
    question: input.isPatch
      ? `Approve patch to plan "${input.plan.title}": ${input.patchReason ?? "update nodes"}?`
      : `Approve execution plan "${input.plan.title}" (${input.nodes.length} node(s))?`,
    options: [
      {
        id: "approve",
        label: input.isPatch ? "Approve plan patch" : "Approve plan & envelope",
        consequenceSummary: `Allow worktree execution across ${repoCount} repo(s) and launch ready nodes${extraSummary}${patchSummary}`,
        riskLevel,
        action: "approve",
      },
      {
        id: "reject",
        label: "Reject",
        consequenceSummary: input.isPatch ? "Reject patch" : "Cancel execution plan",
        riskLevel: "low",
        action: "reject",
      },
    ],
    recommendedOptionId: input.trustLevel === "untrusted" ? null : "approve",
    evidence: {
      summary: `${input.plan.goal} (${input.nodes.length} node(s), rev=${input.plan.revision}${extraSummary}${patchSummary})`,
      ...(input.planPatch ? { planPatch: input.planPatch } : {}),
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.plan.projectId,
      [],
      pendingNodeIds,
      `${pendingNodeIds.length} pending plan node(s) awaiting plan approval`,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

export function buildEscalateQuestionDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly decisionId: string;
  readonly projectId: string;
  readonly sourceRefId: string;
  readonly question: string;
  readonly options: readonly DecisionOption[];
  readonly recommendedOptionId: string | null;
  readonly blockedThreadIds: readonly string[];
  readonly blockedNodeIds: readonly string[];
  readonly impactSummary?: string;
  readonly reason: string;
  readonly trustLevel: TrustLevel;
}): Decision {
  const rank: Readonly<Record<DecisionRiskLevel, number>> = {
    low: 0,
    medium: 1,
    high: 2,
    critical: 3,
  };
  let maxRisk: DecisionRiskLevel = input.trustLevel === "untrusted" ? "high" : "low";
  for (const opt of input.options) {
    if (rank[opt.riskLevel] > rank[maxRisk]) {
      maxRisk = opt.riskLevel;
    }
  }
  return {
    id: input.decisionId,
    projectId: input.projectId,
    threadId: input.blockedThreadIds.length === 1 ? (input.blockedThreadIds[0] ?? null) : null,
    kind: "question",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.sourceRefId,
    riskLevel: maxRisk,
    reason: input.reason,
    question: input.question,
    options: input.options,
    recommendedOptionId: input.trustLevel === "untrusted" ? null : input.recommendedOptionId,
    evidence: {
      summary: `Compressed question blocking ${input.blockedThreadIds.length} worker(s)`,
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.projectId,
      input.blockedThreadIds,
      input.blockedNodeIds,
      input.impactSummary,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

export function buildIntegrationTrainAdoptDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly train: IntegrationTrain;
  readonly trustLevel: TrustLevel;
  readonly reviewVerdict?: ReviewVerdict;
}): Decision {
  const requestChanges = input.reviewVerdict?.verdict === "request_changes";
  const commentOnly = input.reviewVerdict?.verdict === "comment";
  const memberThreadIds = input.train.members.map((m) => m.threadId);
  return {
    id: input.ctx.nextId(),
    projectId: input.train.projectId,
    threadId: memberThreadIds[0] ?? null,
    kind: "adopt",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.train.id,
    riskLevel: requestChanges ? "medium" : "low",
    reason: "integration_train_passed",
    question: requestChanges
      ? `Integration train (${memberThreadIds.length} workers) passed verification, but audit requested changes.`
      : commentOnly
        ? `Integration train (${memberThreadIds.length} workers) passed verification with audit comments. Adopt combined changes?`
        : `Integration train (${memberThreadIds.length} workers) passed verification & audit. Adopt combined changes?`,
    options: [
      {
        id: "merge",
        label: "Merge integrated tree",
        consequenceSummary: "Atomically adopt integration train combinedTreeHash into base branch",
        riskLevel: "low",
        action: "merge",
      },
      {
        id: "pr",
        label: "Create integrated PR",
        consequenceSummary: "Push integration train verified tree to PR branch",
        riskLevel: "low",
        action: "pr",
      },
      {
        id: "steer",
        label: "Steer implement worker",
        consequenceSummary: "Send follow-up edits to a member implement worker",
        riskLevel: "low",
        action: "steer",
      },
      {
        id: "discard",
        label: "Discard",
        consequenceSummary: "Close integration train without adopting",
        riskLevel: "medium",
        action: "discard",
      },
    ],
    recommendedOptionId: input.trustLevel === "trusted" && !requestChanges ? "merge" : null,
    evidence: {
      verificationRunId: input.train.verificationRunId,
      ...(input.reviewVerdict ? { reviewVerdictId: input.reviewVerdict.id } : {}),
      baseSha: input.train.baseSha,
      mergedTreeHash: input.train.combinedTreeHash,
      summary: input.reviewVerdict
        ? `Integration train passed (${memberThreadIds.length} members); review=${input.reviewVerdict.verdict}`
        : `Integration train passed (${memberThreadIds.length} members)`,
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.train.projectId,
      [],
      [],
      `Combined ${memberThreadIds.length} verified branch(es) ready for adoption`,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

export function buildCrossRepoAdoptDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly plan: ExecutionPlan;
  readonly nodes: readonly ExecutionPlanNode[];
  readonly trustLevel: TrustLevel;
  readonly reviewVerdict?: ReviewVerdict;
  readonly steerThreadId?: string | null;
  readonly adoptedCommitsByRepoId?: Readonly<Record<string, string>>;
}): Decision {
  const repoIds = Array.from(
    new Set(input.nodes.filter((n) => n.status !== "cancelled").map((n) => n.repoId)),
  );
  const requestChanges = input.reviewVerdict?.verdict === "request_changes";
  const commentOnly = input.reviewVerdict?.verdict === "comment";
  const fallbackSteerThreadId =
    input.steerThreadId ??
    input.nodes.find(
      (n) => n.status !== "cancelled" && n.stage === "implement" && n.assignedThreadId,
    )?.assignedThreadId ??
    null;
  const options: DecisionOption[] = [
    {
      id: "create_linked_prs",
      label: "Create linked PRs",
      consequenceSummary: `Push verified trees and link PRs across ${repoIds.length} repositories`,
      riskLevel: "low",
      action: "pr",
    },
    {
      id: "merge",
      label: "Merge all verified repos",
      consequenceSummary: `Atomically adopt verified trees across ${repoIds.length} repositories`,
      riskLevel: "medium",
      action: "merge",
    },
    ...(fallbackSteerThreadId !== null
      ? [
          {
            id: "steer",
            label: "Steer implement worker",
            consequenceSummary: "Send follow-up edits before cross-repo adoption",
            riskLevel: "low" as const,
            action: "steer" as const,
          },
        ]
      : []),
    {
      id: "discard",
      label: "Discard",
      consequenceSummary: "Close cross-repo plan adoption without merging",
      riskLevel: "medium",
      action: "discard",
    },
  ];
  const adoptedEntries = Object.entries(input.adoptedCommitsByRepoId ?? {});
  const baseCrossSummary = input.reviewVerdict
    ? `Cross-repo plan "${input.plan.title}" (${repoIds.join(", ")}); review=${input.reviewVerdict.verdict}`
    : `Cross-repo plan "${input.plan.title}" verified across ${repoIds.join(", ")}`;
  const adoptedSummarySuffix =
    adoptedEntries.length > 0
      ? ` (Already adopted: ${adoptedEntries.map(([rId, sha]) => `${rId}@${sha.slice(0, 7)}`).join(", ")})`
      : "";
  return {
    id: input.ctx.nextId(),
    projectId: input.plan.projectId,
    threadId: fallbackSteerThreadId,
    kind: "adopt",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.plan.id,
    riskLevel: requestChanges ? "medium" : "low",
    reason: "cross_repo_plan_verified",
    question: requestChanges
      ? `Cross-repo plan "${input.plan.title}" audit requested changes (${input.reviewVerdict?.summary ?? ""}). Steer worker or adopt?`
      : commentOnly
        ? `Cross-repo plan "${input.plan.title}" received audit comments. Create linked PRs, adopt, or steer?`
        : `All ${repoIds.length} repositories in "${input.plan.title}" verified. Create linked PRs or adopt?`,
    options,
    recommendedOptionId:
      input.trustLevel === "trusted" && !requestChanges ? "create_linked_prs" : null,
    evidence: {
      ...(input.reviewVerdict ? { reviewVerdictId: input.reviewVerdict.id } : {}),
      ...(adoptedEntries.length > 0
        ? { adoptedCommitsByRepoId: { ...input.adoptedCommitsByRepoId } }
        : {}),
      summary: `${baseCrossSummary}${adoptedSummarySuffix}`,
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.plan.projectId,
      [],
      [],
      `Verified across ${repoIds.length} repositories`,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

// WorkRequest が planId だけで追跡する従来の Train と区別する。
export function isAutoIntegrationTrain(
  state: Pick<EvidenceStateView, "executionPlanNodes">,
  train: IntegrationTrain | undefined,
): train is IntegrationTrain & { readonly planId: string; readonly targetNodeId: null } {
  return (
    !!train?.planId &&
    train.targetNodeId === null &&
    isAutoIntegrationPlan(state.executionPlanNodes[train.planId] ?? [])
  );
}

export function buildIntegrationTrainRepairDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads" | "executionPlanNodes">;
  readonly ctx: EvidenceDecisionContext;
  readonly train: IntegrationTrain;
  readonly reason: string;
  readonly trustLevel: TrustLevel;
}): Decision {
  const blockedThreadIds = input.train.conflictingThreadId
    ? [input.train.conflictingThreadId]
    : input.train.members.map((m) => m.threadId);
  const automatic = isAutoIntegrationTrain(input.state, input.train);
  const blockedNodeIds = input.train.targetNodeId
    ? [input.train.targetNodeId]
    : automatic
      ? input.train.members.flatMap((m) =>
          m.nodeId && blockedThreadIds.includes(m.threadId) ? [m.nodeId] : [],
        )
      : [];
  return {
    id: input.ctx.nextId(),
    projectId: input.train.projectId,
    threadId: blockedThreadIds[0] ?? null,
    kind: "repair_exhausted",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.train.id,
    riskLevel: "medium",
    reason: input.reason,
    question:
      input.train.status === "unmergeable"
        ? `Integration train "${input.train.id}" encountered merge conflicts.`
        : `Integration train "${input.train.id}" halted (${input.reason}).`,
    options: [
      ...(automatic
        ? [
            {
              id: "steer",
              label: "Steer implement worker",
              consequenceSummary: "Resume the affected shard and repeat independent review",
              riskLevel: "low" as const,
              action: "steer" as const,
            },
          ]
        : []),
      {
        id: automatic ? "retry_verification" : "rerun",
        label: "Re-run integration train",
        consequenceSummary: automatic
          ? "Re-run verification of the pinned member checkpoints"
          : "Queue a fresh integration train run across current member checkpoints",
        riskLevel: "low",
        action: "rerun",
      },
      {
        id: "rerun_remote",
        label: "Re-run train against remote base",
        consequenceSummary:
          "Fetch remote base branch and run integration train against remote HEAD",
        riskLevel: "low",
        action: "rerun_remote",
      },
      {
        id: "dismiss",
        label: "Dismiss",
        consequenceSummary: "Leave integration train halted",
        riskLevel: "low",
        action: "dismiss",
      },
    ],
    recommendedOptionId: null,
    evidence: {
      verificationRunId: input.train.verificationRunId,
      baseSha: input.train.baseSha,
      mergedTreeHash: input.train.combinedTreeHash,
      summary:
        input.train.conflictingFiles.length > 0
          ? `Conflicting files: ${input.train.conflictingFiles.join(", ")}`
          : `Integration train status=${input.train.status} (${input.reason})`,
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.train.projectId,
      blockedThreadIds,
      blockedNodeIds,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

export function buildWorkspaceVerificationApprovalDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly decisionId: string;
  readonly run: WorkspaceVerificationRun;
  readonly threadTitle: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly sandboxMode: VerificationSandboxMode;
  readonly reason: string;
  readonly trustLevel: TrustLevel;
}): Decision {
  const isUnsandboxed = input.sandboxMode === "human_approved_unsandboxed";
  const riskLevel: DecisionRiskLevel = isUnsandboxed
    ? "critical"
    : input.trustLevel === "untrusted"
      ? "high"
      : "medium";
  return {
    id: input.decisionId,
    projectId: input.run.projectId,
    threadId: input.run.threadId,
    kind: "permission",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.run.id,
    riskLevel,
    reason: input.reason,
    question: isUnsandboxed
      ? `Approve UNSANDBOXED workspace verification for "${input.threadTitle}"?`
      : `Approve workspace verification for "${input.threadTitle}" (${input.reason})?`,
    options: [
      {
        id: "approve",
        label: isUnsandboxed ? "Approve unsandboxed execution" : "Approve workspace verification",
        consequenceSummary: `${input.reason} (${input.commands.length} command(s))`,
        riskLevel,
        action: "approve",
      },
      {
        id: "deny",
        label: "Deny verification",
        consequenceSummary: "Reject workspace verification execution",
        riskLevel: "low",
        action: "deny",
      },
    ],
    recommendedOptionId: input.trustLevel === "untrusted" || isUnsandboxed ? null : "approve",
    evidence: {
      summary: `${input.reason} (manifest=${input.run.manifestSha256.slice(0, 12)}, files=${input.run.fileCount}, bytes=${input.run.totalBytes})`,
    },
    blockingScope: buildBlockingScope(input.state, input.run.projectId, [input.run.threadId], []),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

export function buildIntegrationTrainPermissionDecision(input: {
  readonly state: Pick<EvidenceStateView, "threads">;
  readonly ctx: EvidenceDecisionContext;
  readonly decisionId: string;
  readonly train: IntegrationTrain;
  readonly runId: string;
  readonly baseSha: string;
  readonly combinedTreeHash: string;
  readonly sandboxMode: VerificationSandboxMode;
  readonly reason: string;
  readonly trustLevel: TrustLevel;
  readonly verificationSurfaceTouched: boolean;
}): Decision {
  const isUnsandboxed = input.sandboxMode === "human_approved_unsandboxed";
  const riskLevel: DecisionRiskLevel = isUnsandboxed
    ? "critical"
    : input.trustLevel === "untrusted" || input.verificationSurfaceTouched
      ? "high"
      : "medium";
  const recommendedOptionId =
    input.trustLevel === "untrusted" || isUnsandboxed || input.verificationSurfaceTouched
      ? null
      : "approve";
  return {
    id: input.decisionId,
    projectId: input.train.projectId,
    threadId: input.train.members[0]?.threadId ?? null,
    kind: "permission",
    status: "pending",
    trustLevel: input.trustLevel,
    sourceRefId: input.train.id,
    riskLevel,
    reason: input.reason,
    question: isUnsandboxed
      ? `Approve UNSANDBOXED integration train verification (${input.train.members.length} workers)?`
      : `Approve integration train verification (${input.train.members.length} workers, ${input.reason})?`,
    options: [
      {
        id: "approve",
        label: isUnsandboxed ? "Approve unsandboxed execution" : "Approve train verification",
        consequenceSummary: input.reason,
        riskLevel,
        action: "approve",
      },
      {
        id: "deny",
        label: "Deny verification",
        consequenceSummary: "Reject integration train verification",
        riskLevel: "low",
        action: "deny",
      },
    ],
    recommendedOptionId,
    evidence: {
      verificationRunId: input.runId,
      baseSha: input.baseSha,
      headTreeHash: input.combinedTreeHash,
      mergedTreeHash: input.combinedTreeHash,
      summary: input.reason,
    },
    blockingScope: buildBlockingScope(
      input.state,
      input.train.projectId,
      [],
      input.train.targetNodeId ? [input.train.targetNodeId] : [],
      `Integration train awaiting verification approval (${input.reason})`,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: input.ctx.now,
    resolvedAt: null,
  };
}

function truncateSingleLine(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function buildElicitationDecision(
  state: Pick<EvidenceStateView, "threads">,
  ctx: EvidenceDecisionContext,
  projectId: string,
  elicitation: Elicitation,
): Decision {
  const thread = state.threads[elicitation.threadId];
  const nodeIds = thread?.planNodeId ? [thread.planNodeId] : [];
  const propEntries = Object.entries(elicitation.requestedSchema.properties).filter(
    ([, prop]) => !(prop.type === "string" && prop.companionOf),
  );
  const firstPropTitle = propEntries[0]?.[1].title ?? propEntries[0]?.[1].description ?? null;
  const rawQuestion =
    elicitation.message.trim() ||
    elicitation.requestedSchema.title?.trim() ||
    firstPropTitle?.trim() ||
    "Agent requested form input";
  const question = truncateSingleLine(rawQuestion, 240);

  const fieldSummaries = propEntries.slice(0, 6).map(([key, prop]) => {
    const label = prop.title?.trim() || key;
    return prop.isSecret ? `${label} (secret)` : `${label} (${prop.type})`;
  });
  const moreSuffix = propEntries.length > 6 ? `, +${propEntries.length - 6} more` : "";
  const summaryText = truncateSingleLine(
    `${propEntries.length} field(s) [${elicitation.delivery}]: ${fieldSummaries.join(", ")}${moreSuffix}`,
    500,
  );

  const riskLevel: DecisionRiskLevel =
    elicitation.trustLevel === "untrusted" ||
    elicitation.hasSecretField ||
    elicitation.sourceKind === "dialog"
      ? "high"
      : "low";

  const threadLabel = thread?.title ?? elicitation.threadId;
  const impactSummary =
    elicitation.delivery === "sync"
      ? `Thread "${threadLabel}" waiting for form response`
      : `Async question pending on "${threadLabel}"`;

  return {
    id: `decision:elicit:${elicitation.id}`,
    projectId: projectId === CHAT_SCOPE ? null : projectId,
    threadId: elicitation.threadId,
    kind: "question",
    status: "pending",
    trustLevel: elicitation.trustLevel,
    sourceRefId: elicitation.id,
    riskLevel,
    reason: "elicitation",
    question,
    options: [
      {
        id: "open_thread",
        label: "Answer in thread",
        consequenceSummary: "Open the thread form to review and submit answers",
        riskLevel: "low",
        action: "open_thread",
      },
      {
        id: "decline",
        label: "Skip question",
        consequenceSummary: "Decline the form question and let the agent continue",
        riskLevel: "low",
        action: "decline",
      },
    ],
    recommendedOptionId: elicitation.trustLevel === "untrusted" ? null : "open_thread",
    evidence: {
      summary: summaryText,
    },
    blockingScope: buildBlockingScope(
      state,
      projectId === CHAT_SCOPE ? null : projectId,
      [],
      nodeIds,
      impactSummary,
    ),
    defaultOnIdle: "hold_blocked_continue_others",
    chosenOptionId: null,
    responseNote: null,
    createdAt: ctx.now,
    resolvedAt: null,
  };
}
