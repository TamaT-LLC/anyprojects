import { normalizeBranchName } from "../../git/worktree.js";
import { isAutoIntegrationTrain, resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import { computeSlotRoutingRecommendations } from "../../orchestrator/routing-recommendations.js";
import { generatedAudit } from "../../orchestrator/state-machine/review-baton.js";
import { OrchestratorError } from "../../orchestrator/state-machine.js";
import { composeDecisionResolutionPreamble } from "../../prompt/composer.js";
import type { ApprovedVerificationSnapshot } from "../../verification/runner.js";
import type { ExecutedCommandResult } from "../command-queue.js";
import {
  ALL_ENGINE_IDS,
  buildPresetPolicy,
  type ClientCommandPayload,
  type Decision,
  type EngineId,
  type MediaArtifact,
  type OutboxEffect,
} from "./contracts.js";
import { existsSync } from "./filesystem.js";
import type { SessionRuntime } from "./runtime.js";
import { runReadOnlyGit } from "./workspace.js";

export async function runManualVerification(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "RunVerification" }>,
): Promise<ExecutedCommandResult> {
  const state = runtime.commandQueue.getState();
  const thread = state.threads[payload.threadId];
  if (!thread || thread.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${payload.threadId} not found in project ${payload.projectId}`,
    );
  }
  if (runtime.commandQueue.getActiveTurnForThread(thread.id)) {
    throw new OrchestratorError(
      "THREAD_BUSY",
      `Cannot run verification while a turn is active on thread ${thread.id}`,
    );
  }
  const pendingWorktree = runtime.pendingWorktrees.get(thread.id);
  if (pendingWorktree) {
    await pendingWorktree;
  }
  const effectiveRepoId = payload.repoId !== undefined ? payload.repoId : thread.repoId;
  const repo = effectiveRepoId
    ? runtime.commandQueue.selectRepository(payload.projectId, effectiveRepoId)
    : undefined;
  if (repo?.kind === "folder")
    throw new OrchestratorError(
      "INVALID_STATE",
      "Local folders require workspace manifest verification.",
    );
  const worktree = runtime.mainDb.getThreadWorktree(thread.id, repo?.id);
  const runId = runtime.nextId();
  let capturedCheckpoint: {
    readonly checkpointRef: string;
    readonly headTreeHash: string;
  } | null = null;
  if (repo && worktree && existsSync(worktree.worktreePath)) {
    const manualRes = await runtime.gitCheckpoint.captureManualCheckpoint({
      repoId: repo.id,
      worktreePath: worktree.worktreePath,
      threadId: thread.id,
      runId,
      latestCheckpointRef: thread.latestCheckpointRef,
    });
    if (manualRes.ok && manualRes.captured) {
      capturedCheckpoint = {
        checkpointRef: manualRes.checkpointRef,
        headTreeHash: manualRes.treeSha,
      };
    }
  }

  const command = {
    type: "RunVerification" as const,
    projectId: payload.projectId,
    ...(payload.repoId !== undefined ? { repoId: payload.repoId } : {}),
    threadId: payload.threadId,
    runId,
    ...(payload.baseTarget !== undefined ? { baseTarget: payload.baseTarget } : {}),
    ...(payload.proofMode !== undefined ? { proofMode: payload.proofMode } : {}),
    ...(payload.reproCommandIds !== undefined ? { reproCommandIds: payload.reproCommandIds } : {}),
    ...(capturedCheckpoint ?? {}),
  };
  return runtime.commandQueue.enqueue({
    commandId,
    source: "external",
    command,
  });
}

export async function syncAndRepairFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
): Promise<ExecutedCommandResult> {
  if (!decision.threadId) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Decision ${decision.id} is missing target threadId for sync_and_repair`,
    );
  }
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    decision.threadId,
  );
  try {
    const state = runtime.commandQueue.getState();
    const thread = state.threads[decision.threadId];
    const worktree = thread ? runtime.mainDb.getThreadWorktree(thread.id) : null;
    const repo = thread ? runtime.commandQueue.getRepositoryForThread(thread, state) : undefined;
    if (!thread || !worktree || !repo || !existsSync(worktree.worktreePath)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Cannot sync_and_repair thread ${decision.threadId}: repository or worktree is unavailable`,
      );
    }

    const cleanBaseBranch = normalizeBranchName(worktree.baseBranch);
    const localBaseSha = await runReadOnlyGit(repo.rootPath, [
      "rev-parse",
      "--verify",
      "--quiet",
      `refs/heads/${cleanBaseBranch}^{commit}`,
    ]);
    const remoteBaseSha =
      !localBaseSha && worktree.baseRemoteRef
        ? await runReadOnlyGit(repo.rootPath, [
            "rev-parse",
            "--verify",
            "--quiet",
            `${worktree.baseRemoteRef}^{commit}`,
          ])
        : null;
    const newBaseSha =
      localBaseSha ?? remoteBaseSha ?? state.repoBaseShaByRepoId[repo.id] ?? worktree.baseCommit;

    const prep = await runtime.gitCheckpoint.prepareWorktreeBaseMerge({
      repoId: repo.id,
      repoPath: repo.rootPath,
      worktreePath: worktree.worktreePath,
      threadId: thread.id,
      newBaseSha,
      latestCheckpointRef: thread.latestCheckpointRef,
      signal: runtime.shutdownAbortController.signal,
    });

    const preamble = composeDecisionResolutionPreamble({
      decision,
      chosenOptionId: payload.optionId,
      responseNote: payload.responseNote ?? null,
      conflictingFiles: prep.conflictedPaths,
      targetBaseSha: prep.baseSha,
    });
    return await runtime.commandQueue.enqueue({
      commandId,
      source: "runtime",
      command: {
        type: "ResolveDecision",
        projectId: payload.projectId,
        decisionId: payload.decisionId,
        optionId: payload.optionId,
        responseNote: preamble,
        ...(payload.recordToDecisionsDoc !== undefined
          ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
          : {}),
        gitActionCompleted: true,
      },
    });
  } finally {
    release();
  }
}

export async function rerunVerificationFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
): Promise<ExecutedCommandResult> {
  if (!decision.threadId) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Decision ${decision.id} is missing target threadId for rerun`,
    );
  }
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    decision.threadId,
  );
  try {
    const state = runtime.commandQueue.getState();
    const thread = state.threads[decision.threadId];
    const worktree = thread ? runtime.mainDb.getThreadWorktree(thread.id) : null;
    const repo = thread ? runtime.commandQueue.getRepositoryForThread(thread, state) : undefined;
    let capturedCheckpoint: {
      readonly checkpointRef: string;
      readonly headTreeHash: string;
    } | null = null;
    const train = state.integrationTrains[decision.sourceRefId];
    if (
      !isAutoIntegrationTrain(state, train) &&
      thread &&
      repo &&
      worktree &&
      existsSync(worktree.worktreePath)
    ) {
      const manualRes = await runtime.gitCheckpoint.captureManualCheckpoint({
        repoId: repo.id,
        worktreePath: worktree.worktreePath,
        threadId: thread.id,
        runId: runtime.nextId(),
        latestCheckpointRef: thread.latestCheckpointRef,
      });
      if (!manualRes.ok) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Unresolved merge conflicts remain in: ${manualRes.conflictedPaths.join(", ")}`,
        );
      }
      if (manualRes.captured || !thread.latestCheckpointRef) {
        capturedCheckpoint = {
          checkpointRef: manualRes.checkpointRef,
          headTreeHash: manualRes.treeSha,
        };
      }
    }
    return await runtime.commandQueue.enqueue({
      commandId,
      source: "runtime",
      command: {
        type: "ResolveDecision",
        projectId: payload.projectId,
        decisionId: payload.decisionId,
        optionId: payload.optionId,
        ...(payload.responseNote !== undefined ? { responseNote: payload.responseNote } : {}),
        ...(payload.recordToDecisionsDoc !== undefined
          ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
          : {}),
        ...(capturedCheckpoint ?? {}),
        gitActionCompleted: true,
      },
    });
  } finally {
    release();
  }
}

export function enqueueVerificationExecution(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_VERIFICATION" }>,
): void {
  if (runtime.shuttingDown) {
    return;
  }
  const repoKey = effect.payload.repoId;
  const previous = runtime.verificationQueueByRepo.get(repoKey) ?? Promise.resolve();
  const runPromise = previous
    .catch(() => undefined)
    .then(async () => {
      await executeVerificationRun(runtime, effect);
    });
  const tracked = runPromise.finally(() => {
    runtime.activeVerificationPromises.delete(tracked);
    if (runtime.verificationQueueByRepo.get(repoKey) === tracked) {
      runtime.verificationQueueByRepo.delete(repoKey);
    }
  });
  runtime.activeVerificationPromises.add(tracked);
  runtime.verificationQueueByRepo.set(repoKey, tracked);
}

async function executeVerificationRun(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_VERIFICATION" }>,
): Promise<void> {
  const { runId, repoId, threadId, turnId, checkpointRef, requestedScope, baseTarget, baseRef } =
    effect.payload;
  const projectId = effect.projectId;

  if (runtime.shuttingDown) {
    runtime.safeUpdateOutboxStatus(effect.id, "abandoned", "shutting_down");
    return;
  }

  const existingRun =
    runtime.mainDb.getVerificationRun(runId) ??
    runtime.commandQueue.getState().verificationRuns[runId];
  if (!existingRun || (existingRun.status !== "queued" && existingRun.status !== "running")) {
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  runtime.safeUpdateOutboxStatus(effect.id, "processing", null);

  const pendingWorktree = runtime.pendingWorktrees.get(threadId);
  if (pendingWorktree) {
    await pendingWorktree.catch(() => undefined);
  }

  const state = runtime.commandQueue.getState();
  const thread = state.threads[threadId];
  const repo = state.repositories[repoId];
  const spec =
    runtime.mainDb.getRepositoryVerificationSpec(repoId) ?? state.verificationSpecs[repoId] ?? null;

  if (
    !thread ||
    !repo ||
    !existsSync(repo.rootPath) ||
    !spec ||
    spec.specHash !== effect.payload.specHash
  ) {
    const errorKind = !spec
      ? "spec_unavailable"
      : spec.specHash !== effect.payload.specHash
        ? "spec_hash_mismatch"
        : "repo_unavailable";
    await runtime.commandQueue
      .enqueue({
        source: "runtime",
        command: {
          type: "RecordVerificationResult",
          projectId,
          repoId,
          runId,
          threadId,
          status: "error",
          errorKind,
        },
      })
      .catch(() => undefined);
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  const worktree = runtime.mainDb.getThreadWorktree(threadId, repoId);
  const planNode =
    thread.planId && thread.planNodeId
      ? state.executionPlanNodes[thread.planId]?.find((n) => n.nodeId === thread.planNodeId)
      : undefined;
  // implement の祖先は単親の鎖。承認した run の参照だけを古い順で使う。
  const scopeParentRefs: string[] = [];
  const scopeHints = generatedAudit(state, planNode) ? planNode?.scopeHints : undefined;
  if (planNode && scopeHints?.length) {
    const nodes = state.executionPlanNodes[planNode.planId] ?? [];
    let parentId = planNode.dependsOn[0];
    while (parentId) {
      const parent = nodes.find((n) => n.nodeId === parentId);
      if (!parent || parent.repoId !== repoId) break;
      const run = parent.verifiedRunId
        ? (state.verificationRuns[parent.verifiedRunId] ??
          runtime.mainDb.getVerificationRun(parent.verifiedRunId))
        : null;
      scopeParentRefs.unshift(run?.checkpointRef ?? "");
      parentId = parent.dependsOn[0];
    }
  }
  let contractCheckpointRef: string | null = null;
  if (planNode?.lockUpstreamTests && thread.planId && planNode.dependsOn.length > 0) {
    const parentNode = state.executionPlanNodes[thread.planId]?.find(
      (n) => n.nodeId === planNode.dependsOn[0],
    );
    if (parentNode?.verifiedRunId) {
      contractCheckpointRef =
        runtime.mainDb.getVerificationRun(parentNode.verifiedRunId)?.checkpointRef ?? null;
    }
    if (!contractCheckpointRef && parentNode?.assignedThreadId) {
      contractCheckpointRef =
        state.threads[parentNode.assignedThreadId]?.latestCheckpointRef ?? null;
    }
  }

  const trustLevel = resolveThreadTrustLevel(state, threadId, turnId);
  const approvedSnapshot: ApprovedVerificationSnapshot | null =
    effect.payload.approvedMergedTreeHash &&
    effect.payload.approvedSpecHash &&
    effect.payload.approvedSandboxMode &&
    effect.payload.approvedRequestedScope
      ? {
          mergedTreeHash: effect.payload.approvedMergedTreeHash,
          baseSha: effect.payload.approvedBaseSha ?? null,
          specHash: effect.payload.approvedSpecHash,
          sandboxMode: effect.payload.approvedSandboxMode,
          requestedScope: effect.payload.approvedRequestedScope,
          reasons: effect.payload.approvedReasons ?? null,
        }
      : null;
  const captureManualCheckpointIfChanged =
    effect.payload.captureManualCheckpoint === true && approvedSnapshot === null;

  const daemonPorts = Array.from(
    new Set(
      [
        runtime.wsGateway.port,
        ...runtime.wsGateway.getActivePreviewPorts(),
        ...(runtime.getDaemonPorts?.() ?? []),
      ].filter((p) => Number.isInteger(p) && p > 0),
    ),
  );
  const blockedSocketPaths = runtime.getBlockedSocketPaths?.() ?? [];

  const baseBranch =
    (baseRef?.startsWith("refs/heads/") ? baseRef.slice("refs/heads/".length) : null) ??
    worktree?.baseBranch ??
    repo.defaultBaseBranch;

  const effectiveProofMode =
    planNode?.proofMode === "red_green"
      ? "red_green"
      : (effect.payload.proofMode ?? planNode?.proofMode);
  const effectiveReproCommandIds = effect.payload.reproCommandIds ?? planNode?.reproCommandIds;
  const effectiveLockUpstreamTests =
    effect.payload.lockUpstreamTests ?? planNode?.lockUpstreamTests;
  const effectiveLockedTestPaths = effect.payload.lockedTestPaths ?? planNode?.lockedTestPaths;
  const effectiveContractCheckpointRef =
    effect.payload.contractCheckpointRef !== undefined
      ? effect.payload.contractCheckpointRef
      : contractCheckpointRef;

  const controller = new AbortController();
  runtime.activeVerificationControllers.set(runId, controller);
  let harvestedMedia: readonly MediaArtifact[] = [];
  let harvestWarnings: readonly string[] = [];
  let releaseMediaLeases: (() => void) | undefined;

  try {
    const finalRun = await runtime.verificationRunner.run({
      runId,
      projectId,
      repoId,
      repoPath: repo.rootPath,
      threadId,
      turnId,
      worktreePath: worktree?.worktreePath ?? null,
      checkpointRef,
      captureManualCheckpointIfChanged,
      baseBranch,
      baseRemoteRef: worktree?.baseRemoteRef ?? null,
      baseTarget: baseTarget ?? "local",
      spec,
      requestedScope,
      planStage: planNode?.stage ?? null,
      ...(scopeHints?.length ? { scopeHints, scopeParentRefs } : {}),
      trustLevel,
      ...(effectiveProofMode !== undefined ? { proofMode: effectiveProofMode } : {}),
      ...(effectiveReproCommandIds !== undefined
        ? { reproCommandIds: effectiveReproCommandIds }
        : {}),
      ...(effectiveLockUpstreamTests !== undefined
        ? { lockUpstreamTests: effectiveLockUpstreamTests }
        : {}),
      ...(effectiveLockedTestPaths ? { lockedTestPaths: effectiveLockedTestPaths } : {}),
      contractCheckpointRef: effectiveContractCheckpointRef,
      humanApproved: approvedSnapshot !== null,
      approvedSnapshot,
      dataDir: runtime.dataDir,
      verifyRoot: runtime.verifyRoot,
      processScope: runtime.processScope,
      daemonPorts,
      blockedSocketPaths,
      ...(runtime.osSandboxAvailableOverride !== undefined
        ? { osSandboxAvailableOverride: runtime.osSandboxAvailableOverride }
        : {}),
      ...(runtime.extraEnv ? { hostEnv: runtime.extraEnv } : {}),
      ...(runtime.shimPath ? { shimPath: runtime.shimPath } : {}),
      signal: controller.signal,
      casStore: runtime.mediaCasStore,
      onMediaHarvested: (artifacts, warnings, release) => {
        harvestedMedia = artifacts;
        harvestWarnings = warnings;
        releaseMediaLeases = release;
      },
      onVerificationStarted: async (info) => {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordVerificationStarted",
            projectId,
            repoId,
            runId,
            threadId,
            baseRef: info.baseRef,
            baseSha: info.baseSha,
            headTreeHash: info.headTreeHash,
            checkpointRef: info.checkpointRef,
            manualCheckpointCaptured: info.manualCheckpointCaptured,
          },
        });
      },
      onApprovalRequired: async (info) => {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RequestVerificationApproval",
            projectId,
            repoId,
            runId,
            threadId,
            baseRef: info.baseRef,
            baseSha: info.baseSha,
            headTreeHash: info.headTreeHash,
            mergedTreeHash: info.mergedTreeHash,
            verifiedCommitSha: info.verifiedCommitSha,
            testDelta: info.testDelta,
            sandboxMode: info.sandboxMode,
            reason: info.reason,
          },
        });
      },
      onLogOutput: (logBuffer) => {
        if (logBuffer.byteLength === 0) {
          return null;
        }
        return runtime.mainDb.putBlob(logBuffer.toString("utf8"), "text/plain", runtime.now())
          .sha256;
      },
    });

    if (
      finalRun.status === "awaiting_approval" ||
      finalRun.status === "interrupted" ||
      finalRun.status === "queued" ||
      finalRun.status === "running"
    ) {
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return;
    }

    const currentLocalBaseSha =
      finalRun.baseTarget !== "remote"
        ? await runReadOnlyGit(repo.rootPath, [
            "rev-parse",
            "--verify",
            "--quiet",
            `refs/heads/${normalizeBranchName(baseBranch)}^{commit}`,
          ])
        : null;

    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordVerificationResult",
        projectId,
        repoId,
        runId,
        threadId,
        status: finalRun.status,
        baseRef: finalRun.baseRef,
        baseSha: finalRun.baseSha,
        headTreeHash: finalRun.headTreeHash,
        mergedTreeHash: finalRun.mergedTreeHash,
        verifiedCommitSha: finalRun.verifiedCommitSha,
        executedCommandIds: finalRun.executedCommandIds,
        failureKind: finalRun.failureKind,
        exitCode: finalRun.exitCode,
        failedCommandId: finalRun.failedCommandId,
        errorKind: finalRun.errorKind,
        logBlobSha256: finalRun.logBlobSha256,
        logDigest: finalRun.logDigest,
        testDelta: finalRun.testDelta,
        conflictingFiles: finalRun.conflictingFiles,
        sandboxMode: finalRun.sandboxMode,
        envFingerprint: finalRun.envFingerprint,
        ...(finalRun.redGreenProof !== undefined ? { redGreenProof: finalRun.redGreenProof } : {}),
        ...(harvestedMedia.length > 0 ? { mediaArtifacts: harvestedMedia } : {}),
        ...(harvestWarnings.length > 0 ? { harvestWarnings } : {}),
        endedAt: finalRun.endedAt ?? runtime.now(),
        ...(currentLocalBaseSha ? { currentLocalBaseSha } : {}),
      },
    });

    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
  } catch (err) {
    if (controller.signal.aborted || runtime.shuttingDown) {
      runtime.safeUpdateOutboxStatus(effect.id, "abandoned", "aborted_on_shutdown");
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    await runtime.commandQueue
      .enqueue({
        source: "runtime",
        command: {
          type: "RecordVerificationResult",
          projectId,
          repoId,
          runId,
          threadId,
          status: "error",
          errorKind: "verification_runner_error",
        },
      })
      .catch(() => undefined);
    runtime.safeUpdateOutboxStatus(effect.id, "failed", message);
  } finally {
    releaseMediaLeases?.();
    runtime.activeVerificationControllers.delete(runId);
  }
}

export function evaluateRoutingRecommendationsForProjects(
  runtime: SessionRuntime,
  result: ExecutedCommandResult,
  projectIds: ReadonlySet<string>,
): void {
  const configuredEngines = Object.keys(runtime.engineSpecs) as EngineId[];
  const installedEngines: Partial<Record<EngineId, boolean>> | undefined =
    configuredEngines.length > 0 && !runtime.engineSpecFactory
      ? Object.fromEntries(
          ALL_ENGINE_IDS.map((engineId) => [engineId, Boolean(runtime.engineSpecs[engineId])]),
        )
      : undefined;
  const outcomes = Object.values(result.state.routingOutcomes);
  const existingDecisions = Object.values(result.state.decisions);
  const now = runtime.now();

  for (const projectId of projectIds) {
    const project = result.state.projects[projectId];
    if (!project) {
      continue;
    }
    const currentPolicy = buildPresetPolicy(
      project.routingPreset ?? "balanced",
      project.defaultWorkerEngine,
      project.requireIndependentReview ?? true,
    );
    const recs = computeSlotRoutingRecommendations({
      projectId,
      currentPolicy,
      ...(project.slotProfileOverrides
        ? { slotProfileOverrides: project.slotProfileOverrides }
        : {}),
      ...(project.slotRouteOverrides ? { slotRouteOverrides: project.slotRouteOverrides } : {}),
      outcomes,
      existingDecisions,
      dismissCooldownMs: 24 * 60 * 60 * 1000,
      ...(installedEngines ? { installedEngines } : {}),
      now,
    });
    for (const recommendation of recs) {
      void runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "RecordRoutingRecommendationDecision",
            projectId,
            recommendation,
            dismissCooldownMs: 24 * 60 * 60 * 1000,
          },
        })
        .catch(() => undefined);
    }
  }
}
