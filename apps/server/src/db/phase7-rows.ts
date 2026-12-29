import {
  type Decision,
  type DecisionBlockingScope,
  type DecisionDefaultOnIdle,
  type DecisionEvidenceRef,
  type DecisionKind,
  type DecisionOption,
  type DecisionRiskLevel,
  type DecisionStatus,
  type Elicitation,
  type ElicitationAction,
  type ElicitationDeliveryMode,
  type ElicitationDeliveryStatus,
  type ElicitationFormSchema,
  type ElicitationResponseContent,
  type ElicitationSourceKind,
  type ElicitationStatus,
  EMPTY_TEST_DELTA_SUMMARY,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type ExecutionPlanNodeStatus,
  type ExecutionPlanStatus,
  type ExecutionPlanTemplate,
  type IntegrationTrain,
  type IntegrationTrainMember,
  type IntegrationTrainStatus,
  type MediaArtifact,
  type MediaAvailability,
  type MediaKind,
  type MediaSourceRef,
  type ModelFamily,
  type PermissionEnvelope,
  type PlanNodeStage,
  type ProofMode,
  parsePermissionEscalationReason,
  type RedGreenProof,
  type RepositoryVerificationSpec,
  type ReviewFinding,
  type ReviewIndependence,
  type ReviewVerdict,
  type ReviewVerdictKind,
  type RoutingOutcome,
  type RoutingSlot,
  type TestDeltaSummary,
  type TrustLevel,
  type VerificationCommandSpec,
  type VerificationFailureKind,
  type VerificationRequestedScope,
  type VerificationRun,
  type VerificationRunStatus,
  type VerificationSandboxMode,
  type WorkspaceVerificationRun,
  type WorkspaceVerificationStatus,
} from "@anyprojects/contracts";

export interface RawRepositoryVerificationSpecRow {
  repo_id: string;
  project_id: string;
  commands_json: string;
  surface_globs_json: string;
  test_globs_json: string;
  artifact_globs_json?: string | null;
  spec_hash: string;
  updated_at: number;
}

export interface RawVerificationRunRow {
  id: string;
  project_id: string;
  repo_id: string;
  thread_id: string;
  turn_id: string | null;
  checkpoint_ref: string;
  base_ref: string | null;
  base_target?: string | null;
  base_sha: string | null;
  head_tree_hash: string | null;
  merged_tree_hash: string | null;
  verified_commit_sha: string | null;
  spec_hash: string;
  requested_scope: string;
  adoptable: number;
  executed_command_ids_json: string;
  status: string;
  failure_kind: string | null;
  exit_code: number | null;
  failed_command_id: string | null;
  error_kind: string | null;
  log_blob_sha256: string | null;
  log_digest: string | null;
  surface_touched: number;
  upstream_locked_tests_touched: number;
  touched_surface_paths_json: string;
  test_delta_json: string;
  conflicting_files_json: string;
  sandbox_mode: string | null;
  env_fingerprint: string | null;
  red_green_proof_json?: string | null;
  harvest_warnings_json?: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface RawReviewVerdictRow {
  id: string;
  project_id: string;
  repo_id: string | null;
  reviewer_thread_id: string;
  target_thread_id: string;
  target_tree_hash: string;
  verdict: string;
  independence: string;
  reviewer_family: string;
  summary: string;
  findings_json: string;
  created_at: number;
}

export interface RawDecisionRow {
  id: string;
  project_id: string | null;
  thread_id: string | null;
  kind: string;
  status: string;
  trust_level: string;
  source_ref_id: string;
  risk_level?: string | null;
  reason?: string | null;
  question: string;
  options_json: string;
  recommended_option_id: string | null;
  evidence_json: string | null;
  blocking_scope_json: string;
  default_on_idle: string;
  chosen_option_id: string | null;
  response_note: string | null;
  created_at: number;
  resolved_at: number | null;
}

export interface RawExecutionPlanRow {
  hold?: number;
  id: string;
  project_id: string;
  coordinator_thread_id: string;
  title: string;
  goal: string;
  template: string;
  status: string;
  permission_envelope_json: string;
  revision: number;
  plan_version?: number | null;
  linked_pr_urls_json?: string | null;
  created_at: number;
  updated_at: number;
}

export interface RawExecutionPlanNodeRow {
  plan_id: string;
  node_id: string;
  stage: string;
  title: string;
  prompt: string;
  repo_id: string;
  depends_on_json: string;
  scope_hints_json: string;
  lock_upstream_tests: number;
  locked_test_paths_json: string;
  requested_slot: string | null;
  assigned_thread_id: string | null;
  status: string;
  verified_run_id: string | null;
  pending_repair_run_id?: string | null;
  proof_mode?: string | null;
  repro_command_ids_json?: string | null;
  synthesized_for_node_id?: string | null;
  max_review_rounds?: number | null;
  review_repair_remaining?: number | null;
  rejected_head_tree_hashes_json?: string;
}

export interface RawIntegrationTrainRow {
  id: string;
  project_id: string;
  repo_id: string;
  plan_id: string | null;
  target_node_id: string | null;
  members_json: string;
  base_ref: string | null;
  base_sha: string | null;
  combined_tree_hash: string | null;
  verified_commit_sha: string | null;
  verification_run_id: string | null;
  spec_hash: string;
  adoptable: number;
  conflicting_thread_id: string | null;
  conflicting_files_json: string;
  pr_url: string | null;
  adopted_commit: string | null;
  status: string;
  created_at: number;
  updated_at: number;
}

export interface RawWorkspaceVerificationRunRow {
  id: string;
  project_id: string;
  thread_id: string;
  turn_id: string | null;
  manifest_sha256: string;
  file_count: number;
  total_bytes: number;
  commands_json: string;
  executed_command_ids_json: string;
  status: string;
  exit_code: number | null;
  failed_command_id: string | null;
  log_blob_sha256: string | null;
  log_digest: string | null;
  sandbox_mode: string | null;
  harvest_warnings_json?: string | null;
  started_at: number;
  ended_at: number | null;
}

export interface RawMediaArtifactRow {
  id: string;
  project_id: string | null;
  repo_id: string | null;
  thread_id: string;
  source_kind: string;
  source_id: string;
  command_id: string | null;
  kind: string;
  relative_path: string;
  label: string | null;
  mime_type: string;
  byte_length: number;
  sha256: string;
  width: number | null;
  height: number | null;
  duration_ms: number | null;
  trust_level: string;
  availability: string;
  created_at: number;
}

export interface RawRoutingOutcomeRow {
  id: string;
  project_id: string;
  repo_id: string | null;
  thread_id: string;
  slot: string;
  profile_id: string;
  engine: string;
  family: string;
  first_pass_verified: number | null;
  repair_attempts: number;
  final_verified: number | null;
  adopted: number;
  arena_group_id: string | null;
  recorded_at: number;
  actual_model: string | null;
  actual_effort: string | null;
  review_reject_count: number;
  source: "verification" | "review" | null;
  first_pass_reviewed: number | null;
  final_review_verdict: "approve" | "request_changes" | null;
  target_tree_hash: string | null;
  review_cycle_json: string | null;
}

export interface RawElicitationRow {
  id: string;
  thread_id: string;
  turn_id: string;
  engine_generation: number;
  acp_request_id: string;
  tool_call_id: string | null;
  source_kind: string;
  delivery: string;
  trust_level: string;
  subscription_id?: string | null;
  message: string;
  requested_schema_json: string;
  has_secret_field: number;
  has_freeform_field: number;
  auto_resolution_at: number | null;
  status: string;
  delivery_status: string;
  response_action: string | null;
  response_content_json: string | null;
  created_at: number;
  resolved_at: number | null;
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function parseStringArraySafe(raw: string | null | undefined): string[] {
  const parsed = parseJsonSafe<unknown>(raw, []);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((v): v is string => typeof v === "string");
}

function isDecisionRiskLevel(value: unknown): value is DecisionRiskLevel {
  return value === "low" || value === "medium" || value === "high" || value === "critical";
}

export function mapVerificationSpecRow(
  row: RawRepositoryVerificationSpecRow,
): RepositoryVerificationSpec {
  const commandsRaw = parseJsonSafe<unknown>(row.commands_json, []);
  const commands = Array.isArray(commandsRaw) ? (commandsRaw as VerificationCommandSpec[]) : [];
  const artifactGlobs =
    row.artifact_globs_json !== undefined && row.artifact_globs_json !== null
      ? parseStringArraySafe(row.artifact_globs_json)
      : undefined;
  return {
    repoId: row.repo_id,
    projectId: row.project_id,
    commands,
    surfaceGlobs: parseStringArraySafe(row.surface_globs_json),
    testGlobs: parseStringArraySafe(row.test_globs_json),
    ...(artifactGlobs !== undefined ? { artifactGlobs } : {}),
    specHash: row.spec_hash,
    updatedAt: Number(row.updated_at),
  };
}

export function mapVerificationRunRow(row: RawVerificationRunRow): VerificationRun {
  const parsedDelta = parseJsonSafe<Partial<TestDeltaSummary>>(row.test_delta_json, {});
  const touchedSurfacePaths = parseStringArraySafe(row.touched_surface_paths_json);
  const touchedTestPaths = Array.isArray(parsedDelta.touchedTestPaths)
    ? parsedDelta.touchedTestPaths.filter((v): v is string => typeof v === "string")
    : undefined;
  const testDelta: TestDeltaSummary = {
    verificationSurfaceTouched: row.surface_touched !== 0,
    touchedSurfacePaths:
      touchedSurfacePaths.length > 0
        ? touchedSurfacePaths
        : (parsedDelta.touchedSurfacePaths ?? EMPTY_TEST_DELTA_SUMMARY.touchedSurfacePaths),
    ...(Array.isArray(parsedDelta.outOfScopePaths)
      ? {
          outOfScopePaths: parsedDelta.outOfScopePaths.filter(
            (p): p is string => typeof p === "string",
          ),
        }
      : {}),
    ...(touchedTestPaths !== undefined ? { touchedTestPaths } : {}),
    upstreamLockedTestsTouched: row.upstream_locked_tests_touched !== 0,
    testFilesAdded: Number(parsedDelta.testFilesAdded ?? 0),
    testFilesModified: Number(parsedDelta.testFilesModified ?? 0),
    testFilesDeleted: Number(parsedDelta.testFilesDeleted ?? 0),
    skipMarkersAdded: Number(parsedDelta.skipMarkersAdded ?? 0),
    skipMarkersRemoved: Number(parsedDelta.skipMarkersRemoved ?? 0),
  };

  const redGreenProof = row.red_green_proof_json
    ? parseJsonSafe<RedGreenProof | null>(row.red_green_proof_json, null)
    : undefined;
  const harvestWarnings =
    row.harvest_warnings_json !== undefined && row.harvest_warnings_json !== null
      ? parseStringArraySafe(row.harvest_warnings_json)
      : undefined;

  return {
    id: row.id,
    projectId: row.project_id,
    repoId: row.repo_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    checkpointRef: row.checkpoint_ref,
    baseRef: row.base_ref,
    ...(row.base_target === "local" || row.base_target === "remote"
      ? { baseTarget: row.base_target }
      : {}),
    baseSha: row.base_sha,
    headTreeHash: row.head_tree_hash,
    mergedTreeHash: row.merged_tree_hash,
    verifiedCommitSha: row.verified_commit_sha,
    specHash: row.spec_hash,
    requestedScope: row.requested_scope as VerificationRequestedScope,
    adoptable: row.adoptable !== 0,
    executedCommandIds: parseStringArraySafe(row.executed_command_ids_json),
    status: row.status as VerificationRunStatus,
    failureKind: (row.failure_kind as VerificationFailureKind | null) ?? null,
    exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
    failedCommandId: row.failed_command_id,
    errorKind: row.error_kind,
    logBlobSha256: row.log_blob_sha256,
    logDigest: row.log_digest,
    testDelta,
    conflictingFiles: parseStringArraySafe(row.conflicting_files_json),
    sandboxMode: (row.sandbox_mode as VerificationSandboxMode | null) ?? null,
    envFingerprint: row.env_fingerprint,
    ...(redGreenProof !== undefined ? { redGreenProof } : {}),
    ...(harvestWarnings !== undefined ? { harvestWarnings } : {}),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at !== null && row.ended_at !== undefined ? Number(row.ended_at) : null,
  };
}

export function mapReviewVerdictRow(row: RawReviewVerdictRow): ReviewVerdict {
  const findingsRaw = parseJsonSafe<unknown>(row.findings_json, []);
  const findings = Array.isArray(findingsRaw) ? (findingsRaw as ReviewFinding[]) : [];
  return {
    id: row.id,
    projectId: row.project_id,
    repoId: row.repo_id,
    reviewerThreadId: row.reviewer_thread_id,
    targetThreadId: row.target_thread_id,
    targetTreeHash: row.target_tree_hash,
    verdict: row.verdict as ReviewVerdictKind,
    independence: row.independence as ReviewIndependence,
    reviewerFamily: row.reviewer_family as ModelFamily,
    summary: row.summary,
    findings,
    createdAt: Number(row.created_at),
  };
}

function parseDecisionEvidence(raw: string | null): DecisionEvidenceRef | null {
  const evidence = parseJsonSafe<DecisionEvidenceRef | null>(raw, null);
  if (!evidence?.escalationReason) return evidence;
  const { escalationReason: stored, ...rest } = evidence;
  const escalationReason = parsePermissionEscalationReason(stored);
  return escalationReason ? { ...rest, escalationReason } : rest;
}

export function mapDecisionRow(row: RawDecisionRow): Decision {
  const optionsRaw = parseJsonSafe<unknown>(row.options_json, []);
  const options = Array.isArray(optionsRaw) ? (optionsRaw as DecisionOption[]) : [];
  const evidence = parseDecisionEvidence(row.evidence_json);
  const blockingScope = parseJsonSafe<DecisionBlockingScope>(row.blocking_scope_json, {
    blockedThreadIds: [],
    blockedNodeIds: [],
    continuingCount: 0,
    impactSummary: "",
  });

  return {
    id: row.id,
    projectId: row.project_id ?? null,
    threadId: row.thread_id ?? null,
    kind: row.kind as DecisionKind,
    status: row.status as DecisionStatus,
    trustLevel: (row.trust_level === "untrusted" ? "untrusted" : "trusted") as TrustLevel,
    sourceRefId: row.source_ref_id,
    ...(isDecisionRiskLevel(row.risk_level) ? { riskLevel: row.risk_level } : {}),
    ...(row.reason !== undefined && row.reason !== null ? { reason: row.reason } : {}),
    question: row.question,
    options,
    recommendedOptionId: row.recommended_option_id ?? null,
    evidence,
    blockingScope,
    defaultOnIdle: (row.default_on_idle || "hold_blocked_continue_others") as DecisionDefaultOnIdle,
    chosenOptionId: row.chosen_option_id ?? null,
    responseNote: row.response_note ?? null,
    createdAt: Number(row.created_at),
    resolvedAt:
      row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
  };
}

export function mapExecutionPlanRow(row: RawExecutionPlanRow): ExecutionPlan {
  const permissionEnvelope = parseJsonSafe<PermissionEnvelope>(row.permission_envelope_json, {
    allowedRepoIds: [],
    allowWorktreeMutations: true,
    allowedVerificationSpecHashes: {},
    extraAllowedCommands: [],
  });
  const linkedPrUrlsParsed = row.linked_pr_urls_json
    ? parseJsonSafe<Record<string, unknown> | null>(row.linked_pr_urls_json, null)
    : null;
  let linkedPrUrlsByRepoId: Record<string, string> | undefined;
  if (linkedPrUrlsParsed && typeof linkedPrUrlsParsed === "object") {
    const valid: Record<string, string> = {};
    for (const [k, v] of Object.entries(linkedPrUrlsParsed)) {
      if (typeof v === "string") {
        valid[k] = v;
      }
    }
    linkedPrUrlsByRepoId = valid;
  }
  const planVersion: 1 | 2 | undefined =
    row.plan_version === 2 ? 2 : row.plan_version === 1 ? 1 : undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    coordinatorThreadId: row.coordinator_thread_id,
    title: row.title,
    goal: row.goal,
    template: row.template as ExecutionPlanTemplate,
    status: row.status as ExecutionPlanStatus,
    hold: row.hold === 1,
    permissionEnvelope,
    revision: Number(row.revision),
    ...(planVersion !== undefined ? { planVersion } : {}),
    ...(linkedPrUrlsByRepoId !== undefined ? { linkedPrUrlsByRepoId } : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapExecutionPlanNodeRow(row: RawExecutionPlanNodeRow): ExecutionPlanNode {
  const proofMode: ProofMode | undefined =
    row.proof_mode === "red_green" || row.proof_mode === "standard" ? row.proof_mode : undefined;
  const reproCommandIds =
    row.repro_command_ids_json !== undefined && row.repro_command_ids_json !== null
      ? parseStringArraySafe(row.repro_command_ids_json)
      : undefined;
  return {
    planId: row.plan_id,
    nodeId: row.node_id,
    stage: row.stage as PlanNodeStage,
    title: row.title,
    prompt: row.prompt,
    repoId: row.repo_id,
    dependsOn: parseStringArraySafe(row.depends_on_json),
    scopeHints: parseStringArraySafe(row.scope_hints_json),
    lockUpstreamTests: row.lock_upstream_tests !== 0,
    lockedTestPaths: parseStringArraySafe(row.locked_test_paths_json),
    requestedSlot: (row.requested_slot as RoutingSlot | null) ?? null,
    assignedThreadId: row.assigned_thread_id ?? null,
    status: row.status as ExecutionPlanNodeStatus,
    verifiedRunId: row.verified_run_id ?? null,
    ...(row.pending_repair_run_id ? { pendingRepairRunId: row.pending_repair_run_id } : {}),
    ...(row.synthesized_for_node_id
      ? {
          synthesizedForNodeId: row.synthesized_for_node_id,
          maxReviewRounds: row.max_review_rounds ?? null,
          reviewRepairRemaining: row.review_repair_remaining ?? null,
          rejectedHeadTreeHashes: parseStringArraySafe(row.rejected_head_tree_hashes_json ?? "[]"),
        }
      : {}),
    ...(proofMode !== undefined ? { proofMode } : {}),
    ...(reproCommandIds !== undefined ? { reproCommandIds } : {}),
  };
}

export function mapIntegrationTrainRow(row: RawIntegrationTrainRow): IntegrationTrain {
  const membersRaw = parseJsonSafe<unknown>(row.members_json, []);
  const members = Array.isArray(membersRaw) ? (membersRaw as IntegrationTrainMember[]) : [];
  return {
    id: row.id,
    projectId: row.project_id,
    repoId: row.repo_id,
    planId: row.plan_id ?? null,
    targetNodeId: row.target_node_id ?? null,
    members,
    ...(row.base_ref?.startsWith("refs/remotes/") ? { baseTarget: "remote" as const } : {}),
    baseRef: row.base_ref ?? null,
    baseSha: row.base_sha ?? null,
    combinedTreeHash: row.combined_tree_hash ?? null,
    verifiedCommitSha: row.verified_commit_sha ?? null,
    verificationRunId: row.verification_run_id ?? null,
    specHash: row.spec_hash,
    adoptable: row.adoptable !== 0,
    conflictingThreadId: row.conflicting_thread_id ?? null,
    conflictingFiles: parseStringArraySafe(row.conflicting_files_json),
    prUrl: row.pr_url ?? null,
    adoptedCommit: row.adopted_commit ?? null,
    status: row.status as IntegrationTrainStatus,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function mapWorkspaceVerificationRunRow(
  row: RawWorkspaceVerificationRunRow,
): WorkspaceVerificationRun {
  const commandsRaw = parseJsonSafe<unknown>(row.commands_json, []);
  const commands = Array.isArray(commandsRaw) ? (commandsRaw as VerificationCommandSpec[]) : [];
  const harvestWarnings =
    row.harvest_warnings_json !== undefined && row.harvest_warnings_json !== null
      ? parseStringArraySafe(row.harvest_warnings_json)
      : undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id,
    turnId: row.turn_id ?? null,
    manifestSha256: row.manifest_sha256,
    fileCount: Number(row.file_count),
    totalBytes: Number(row.total_bytes),
    commands,
    executedCommandIds: parseStringArraySafe(row.executed_command_ids_json),
    status: row.status as WorkspaceVerificationStatus,
    exitCode: row.exit_code !== null && row.exit_code !== undefined ? Number(row.exit_code) : null,
    failedCommandId: row.failed_command_id ?? null,
    logBlobSha256: row.log_blob_sha256 ?? null,
    logDigest: row.log_digest ?? null,
    sandboxMode: (row.sandbox_mode as VerificationSandboxMode | null) ?? null,
    ...(harvestWarnings !== undefined ? { harvestWarnings } : {}),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at !== null && row.ended_at !== undefined ? Number(row.ended_at) : null,
  };
}

function mapMediaSourceRef(sourceKind: string, sourceId: string): MediaSourceRef {
  switch (sourceKind) {
    case "repository_verification":
      return { kind: "repository_verification", runId: sourceId };
    case "workspace_verification":
      return { kind: "workspace_verification", runId: sourceId };
    default:
      return { kind: "turn", turnId: sourceId };
  }
}

export function mapMediaArtifactRow(row: RawMediaArtifactRow): MediaArtifact {
  return {
    id: row.id,
    projectId: row.project_id ?? null,
    repoId: row.repo_id ?? null,
    threadId: row.thread_id,
    source: mapMediaSourceRef(row.source_kind, row.source_id),
    ...(row.command_id !== null && row.command_id !== undefined
      ? { commandId: row.command_id }
      : {}),
    kind: row.kind as MediaKind,
    relativePath: row.relative_path,
    ...(row.label !== null && row.label !== undefined ? { label: row.label } : {}),
    mimeType: row.mime_type,
    byteLength: Number(row.byte_length),
    sha256: row.sha256,
    ...(row.width !== null && row.width !== undefined ? { width: Number(row.width) } : {}),
    ...(row.height !== null && row.height !== undefined ? { height: Number(row.height) } : {}),
    ...(row.duration_ms !== null && row.duration_ms !== undefined
      ? { durationMs: Number(row.duration_ms) }
      : {}),
    trustLevel: (row.trust_level === "untrusted" ? "untrusted" : "trusted") as TrustLevel,
    availability: (row.availability === "evicted" ? "evicted" : "available") as MediaAvailability,
    createdAt: Number(row.created_at),
  };
}

export function mapRoutingOutcomeRow(row: RawRoutingOutcomeRow): RoutingOutcome {
  const reviewCycle = parseJsonSafe<RoutingOutcome["reviewCycle"]>(
    row.review_cycle_json,
    undefined,
  );
  return {
    id: row.id,
    projectId: row.project_id,
    repoId: row.repo_id ?? null,
    threadId: row.thread_id,
    slot: row.slot,
    profileId: row.profile_id,
    engine: row.engine as EngineId,
    family: row.family as ModelFamily,
    firstPassVerified: row.first_pass_verified === null ? null : row.first_pass_verified !== 0,
    repairAttempts: Number(row.repair_attempts),
    finalVerified: row.final_verified === null ? null : row.final_verified !== 0,
    adopted: row.adopted !== 0,
    arenaGroupId: row.arena_group_id ?? null,
    recordedAt: Number(row.recorded_at),
    actualModel: row.actual_model ?? null,
    actualEffort: row.actual_effort ?? null,
    reviewRejectCount: Number(row.review_reject_count),
    ...(row.source ? { source: row.source } : {}),
    ...(row.first_pass_reviewed !== null ? { firstPassReviewed: !!row.first_pass_reviewed } : {}),
    ...(row.final_review_verdict ? { finalReviewVerdict: row.final_review_verdict } : {}),
    ...(row.target_tree_hash ? { targetTreeHash: row.target_tree_hash } : {}),
    ...(reviewCycle ? { reviewCycle } : {}),
  };
}

export function mapElicitationRow(row: RawElicitationRow): Elicitation {
  const requestedSchema = parseJsonSafe<ElicitationFormSchema>(row.requested_schema_json, {
    type: "object",
    properties: {},
  });
  const responseContent = row.response_content_json
    ? parseJsonSafe<ElicitationResponseContent | null>(row.response_content_json, null)
    : null;
  return {
    id: row.id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    engineGeneration: Number(row.engine_generation),
    acpRequestId: row.acp_request_id,
    toolCallId: row.tool_call_id ?? null,
    sourceKind: row.source_kind as ElicitationSourceKind,
    delivery: (row.delivery === "async" ? "async" : "sync") as ElicitationDeliveryMode,
    trustLevel: (row.trust_level === "untrusted" ? "untrusted" : "trusted") as TrustLevel,
    ...(row.subscription_id !== undefined ? { subscriptionId: row.subscription_id } : {}),
    message: row.message,
    requestedSchema,
    hasSecretField: row.has_secret_field !== 0,
    hasFreeformField: row.has_freeform_field !== 0,
    autoResolutionAt:
      row.auto_resolution_at !== null && row.auto_resolution_at !== undefined
        ? Number(row.auto_resolution_at)
        : null,
    status: row.status as ElicitationStatus,
    deliveryStatus: row.delivery_status as ElicitationDeliveryStatus,
    responseAction: (row.response_action as ElicitationAction | null) ?? null,
    responseContent,
    createdAt: Number(row.created_at),
    resolvedAt:
      row.resolved_at !== null && row.resolved_at !== undefined ? Number(row.resolved_at) : null,
  };
}
