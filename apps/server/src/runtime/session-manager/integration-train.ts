import type {
  IntegrationTrainAdoptMemberInput,
  IntegrationTrainMemberInput,
} from "../../git/integration-train.js";
import { isAutoIntegrationTrain, resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import { OrchestratorError } from "../../orchestrator/state-machine.js";
import type { ApprovedVerificationSnapshot } from "../../verification/runner.js";
import type { ExecutedCommandResult } from "../command-queue.js";
import type {
  ClientCommandPayload,
  Decision,
  IntegrationTrain,
  MediaArtifact,
  OutboxEffect,
  ProjectRepository,
  RepositoryVerificationSpec,
  ThreadWorktreeInfo,
  TrustLevel,
  VerificationRun,
} from "./contracts.js";
import { existsSync } from "./filesystem.js";
import type { SessionRuntime } from "./runtime.js";
import { observeRepositoryLocalBase, resolveVerificationGateContext } from "./verification-gate.js";

export function enqueueIntegrationTrainExecution(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_INTEGRATION_TRAIN" }>,
): void {
  if (runtime.shuttingDown) {
    return;
  }
  const repoKey = effect.payload.repoId;
  const previous = runtime.verificationQueueByRepo.get(repoKey) ?? Promise.resolve();
  const runPromise = previous
    .catch(() => undefined)
    .then(async () => {
      await executeIntegrationTrainRun(runtime, effect);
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

async function executeIntegrationTrainRun(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_INTEGRATION_TRAIN" }>,
): Promise<void> {
  const { trainId, repoId, threadIds } = effect.payload;
  const projectId = effect.projectId;

  if (runtime.shuttingDown) {
    runtime.safeUpdateOutboxStatus(effect.id, "abandoned", "shutting_down");
    return;
  }

  const existingTrain =
    runtime.mainDb.getIntegrationTrain(trainId) ??
    runtime.commandQueue.getState().integrationTrains[trainId];
  if (!existingTrain || (existingTrain.status !== "queued" && existingTrain.status !== "running")) {
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  runtime.safeUpdateOutboxStatus(effect.id, "processing", null);

  for (const threadId of threadIds) {
    const pendingWt = runtime.pendingWorktrees.get(threadId);
    if (pendingWt) {
      await pendingWt.catch(() => undefined);
    }
  }

  const state = runtime.commandQueue.getState();
  const repo = state.repositories[repoId];
  const spec =
    runtime.mainDb.getRepositoryVerificationSpec(repoId) ?? state.verificationSpecs[repoId] ?? null;
  if (!repo || !existsSync(repo.rootPath) || !spec) {
    await runtime.commandQueue
      .enqueue({
        source: "runtime",
        command: {
          type: "RecordIntegrationTrain",
          projectId,
          train: {
            ...existingTrain,
            status: "error",
            adoptable: false,
            updatedAt: runtime.now(),
          },
        },
      })
      .catch(() => undefined);
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  const members: IntegrationTrainMemberInput[] = [];
  let firstWorktree: ThreadWorktreeInfo | null = null;
  let trustLevel: TrustLevel = "trusted";

  for (const threadId of threadIds) {
    const thread = state.threads[threadId];
    const existingMember = existingTrain.members.find((m) => m.threadId === threadId);
    const fromPlan = existingTrain.planId != null;
    if (!thread || (!thread.latestCheckpointRef && !fromPlan)) {
      await runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "RecordIntegrationTrain",
            projectId,
            train: {
              ...existingTrain,
              conflictingThreadId: threadId,
              status: "error",
              adoptable: false,
              updatedAt: runtime.now(),
            },
          },
        })
        .catch(() => undefined);
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return;
    }
    if (resolveThreadTrustLevel(state, threadId) === "untrusted") {
      trustLevel = "untrusted";
    }
    const worktree = runtime.mainDb.getThreadWorktree(threadId, repoId);
    if (!firstWorktree && worktree) {
      firstWorktree = worktree;
    }
    const planNode =
      thread.planId && thread.planNodeId
        ? state.executionPlanNodes[thread.planId]?.find((n) => n.nodeId === thread.planNodeId)
        : undefined;
    const pinnedId = fromPlan ? existingMember?.verificationRunId : null;
    const verificationRun = pinnedId
      ? (runtime.mainDb.getVerificationRun(pinnedId) ?? state.verificationRuns[pinnedId])
      : resolveVerificationGateContext(
          runtime,
          threadId,
          repoId,
          existingMember?.verificationRunId ?? planNode?.verifiedRunId ?? null,
        ).verificationRun;
    const checkpointRef = fromPlan
      ? (existingMember?.checkpointRef ??
        verificationRun?.checkpointRef ??
        thread.latestCheckpointRef)
      : thread.latestCheckpointRef;
    if (!verificationRun || !checkpointRef) {
      await runtime.commandQueue
        .enqueue({
          source: "runtime",
          command: {
            type: "RecordIntegrationTrain",
            projectId,
            train: {
              ...existingTrain,
              conflictingThreadId: threadId,
              status: "failed",
              adoptable: false,
              updatedAt: runtime.now(),
            },
          },
        })
        .catch(() => undefined);
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return;
    }
    members.push({
      threadId,
      checkpointRef,
      headTreeHash: verificationRun.headTreeHash ?? null,
      worktreePath: worktree?.worktreePath ?? null,
      nodeId: thread.planNodeId ?? null,
      verificationRun,
    });
  }

  const runId = existingTrain.verificationRunId ?? runtime.nextId();
  const approvedSnapshot: ApprovedVerificationSnapshot | null =
    effect.payload.approvedCombinedTreeHash &&
    effect.payload.approvedSpecHash &&
    effect.payload.approvedSandboxMode
      ? {
          mergedTreeHash: effect.payload.approvedCombinedTreeHash,
          baseSha: effect.payload.approvedBaseSha ?? null,
          specHash: effect.payload.approvedSpecHash,
          sandboxMode: effect.payload.approvedSandboxMode,
          requestedScope: "full_adoptable",
          reasons: effect.payload.approvedReasons ?? null,
        }
      : null;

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
  const baseBranch = firstWorktree?.baseBranch ?? repo.defaultBaseBranch;

  const controller = new AbortController();
  runtime.activeVerificationControllers.set(`train:${trainId}`, controller);
  const effectiveBaseTarget =
    effect.payload.baseTarget ??
    existingTrain.baseTarget ??
    (existingTrain.baseRef?.startsWith("refs/remotes/") ? "remote" : "local");
  let trainHarvestedMedia: readonly MediaArtifact[] = [];
  let releaseTrainLeases: (() => void) | undefined;

  try {
    const verifyRes = await runtime.integrationTrainService.verifyIntegrationTrain({
      trainId,
      projectId,
      repoId,
      repoPath: repo.rootPath,
      planId: effect.payload.planId ?? existingTrain.planId ?? null,
      targetNodeId: effect.payload.targetNodeId ?? existingTrain.targetNodeId ?? null,
      baseBranch,
      baseRemoteRef: firstWorktree?.baseRemoteRef ?? null,
      baseTarget: effectiveBaseTarget,
      spec,
      members,
      runId,
      trustLevel,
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
      onMediaHarvested: (artifacts, _warnings, release) => {
        trainHarvestedMedia = artifacts;
        releaseTrainLeases = release;
      },
      onApprovalRequired: async (info) => {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RequestIntegrationTrainApproval",
            projectId,
            repoId,
            trainId,
            runId,
            threadId: members[0]?.threadId ?? `train-${trainId}`,
            baseTarget: effectiveBaseTarget,
            baseRef: info.baseRef,
            baseSha: info.baseSha,
            combinedTreeHash: info.combinedTreeHash,
            verifiedCommitSha: info.verifiedCommitSha,
            testDelta: info.testDelta,
            sandboxMode: info.sandboxMode,
            reason: info.reason,
            specHash: spec.specHash,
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

    if (verifyRes.status === "awaiting_approval") {
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return;
    }

    // Base がキュー投入後に進んだ場合は、古い構成での失敗を通知する前に各シャードを追従させる。
    if (
      isAutoIntegrationTrain(state, existingTrain) &&
      effectiveBaseTarget === "local" &&
      verifyRes.errorKind === "stale_base" &&
      verifyRes.baseSha
    ) {
      await observeRepositoryLocalBase(runtime, projectId, repoId, baseBranch, verifyRes.baseSha);
    }
    const mappedStatus = verifyRes.status === "conflict" ? "unmergeable" : verifyRes.status;
    const recordedTrain: IntegrationTrain = {
      ...existingTrain,
      members: members.map((m) => ({
        threadId: m.threadId,
        checkpointRef: m.checkpointRef,
        headTreeHash: m.headTreeHash ?? null,
        verificationRunId: m.verificationRun.id,
        nodeId: m.nodeId ?? null,
        baseSha: m.verificationRun.baseSha ?? null,
      })),
      baseTarget: effectiveBaseTarget,
      baseRef: verifyRes.baseRef,
      baseSha: verifyRes.baseSha,
      combinedTreeHash: verifyRes.combinedTreeHash,
      verifiedCommitSha: verifyRes.verifiedCommitSha,
      verificationRunId: verifyRes.verificationRun?.id ?? existingTrain.verificationRunId,
      specHash: spec.specHash,
      adoptable: verifyRes.adoptable,
      conflictingThreadId: verifyRes.conflictingThreadId,
      conflictingFiles: verifyRes.conflictingFiles,
      status: mappedStatus,
      updatedAt: runtime.now(),
    };

    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordIntegrationTrain",
        projectId,
        train: recordedTrain,
        ...(verifyRes.verificationRun ? { verificationRun: verifyRes.verificationRun } : {}),
        ...(trainHarvestedMedia.length > 0 ? { mediaArtifacts: trainHarvestedMedia } : {}),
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
          type: "RecordIntegrationTrain",
          projectId,
          train: {
            ...existingTrain,
            status: "error",
            adoptable: false,
            updatedAt: runtime.now(),
          },
        },
      })
      .catch(() => undefined);
    runtime.safeUpdateOutboxStatus(effect.id, "failed", message);
  } finally {
    releaseTrainLeases?.();
    runtime.activeVerificationControllers.delete(`train:${trainId}`);
  }
}

export async function resolveTrainAdoptContext(
  runtime: SessionRuntime,
  projectId: string,
  train: IntegrationTrain,
): Promise<{
  readonly repo: ProjectRepository;
  readonly spec: RepositoryVerificationSpec;
  readonly verificationRun: VerificationRun | null;
  readonly members: readonly IntegrationTrainAdoptMemberInput[];
  readonly baseBranch: string;
  readonly baseRemoteRef: string | null;
}> {
  const state = runtime.commandQueue.getState();
  const repo = state.repositories[train.repoId];
  const spec =
    runtime.mainDb.getRepositoryVerificationSpec(train.repoId) ??
    state.verificationSpecs[train.repoId] ??
    null;
  if (!repo || !existsSync(repo.rootPath) || !spec) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot adopt integration train ${train.id}: repository or verification spec is unavailable`,
    );
  }
  const members: IntegrationTrainAdoptMemberInput[] = [];
  let baseBranch: string | null = null;
  let baseRemoteRef: string | null = null;
  for (const member of train.members) {
    const pendingWt = runtime.pendingWorktrees.get(member.threadId);
    if (pendingWt) {
      await pendingWt;
    }
    const wt = runtime.mainDb.getThreadWorktree(member.threadId, train.repoId);
    if (!baseBranch && wt?.baseBranch) {
      baseBranch = wt.baseBranch;
    }
    if (!baseRemoteRef && wt?.baseRemoteRef) {
      baseRemoteRef = wt.baseRemoteRef;
    }
    const { verificationRun: memberRun } = resolveVerificationGateContext(
      runtime,
      member.threadId,
      train.repoId,
      member.verificationRunId ?? null,
    );
    members.push({
      threadId: member.threadId,
      checkpointRef: member.checkpointRef,
      headTreeHash: member.headTreeHash ?? memberRun?.headTreeHash ?? null,
      worktreePath: wt?.worktreePath ?? null,
    });
  }
  const verificationRun = train.verificationRunId
    ? (runtime.mainDb.getVerificationRun(train.verificationRunId) ??
      state.verificationRuns[train.verificationRunId] ??
      null)
    : null;
  if (verificationRun && verificationRun.projectId !== projectId) {
    throw new OrchestratorError("INVALID_STATE", `Verification run project mismatch`);
  }
  return {
    repo,
    spec,
    verificationRun,
    members,
    baseBranch: baseBranch ?? repo.defaultBaseBranch,
    baseRemoteRef,
  };
}

export async function adoptIntegrationTrainFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
  train: IntegrationTrain,
): Promise<ExecutedCommandResult> {
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    decision.threadId ?? train.members[0]?.threadId ?? null,
  );
  try {
    const ctx = await resolveTrainAdoptContext(runtime, payload.projectId, train);
    const adoptRes = await runtime.integrationTrainService.adoptIntegrationTrainMerge({
      repoPath: ctx.repo.rootPath,
      repoId: ctx.repo.id,
      baseBranch: ctx.baseBranch,
      train,
      members: ctx.members,
      verificationSpec: ctx.spec,
      verificationRun: ctx.verificationRun,
      adoptionId: commandId,
      commitMessage: payload.responseNote?.trim() || `Adopt integration train ${train.id}`,
      signal: runtime.shutdownAbortController.signal,
    });

    const result = await runtime.commandQueue.enqueue({
      commandId,
      source: "runtime",
      command: {
        type: "FinalizeIntegrationTrainAdoption",
        projectId: payload.projectId,
        trainId: train.id,
        strategy: "merge",
        adoptedCommit: adoptRes.adoptedCommit,
        mergedIntoBranch: adoptRes.mergedIntoBranch,
        decisionResolution: {
          decisionId: decision.id,
          optionId: payload.optionId,
          ...(payload.responseNote !== undefined ? { responseNote: payload.responseNote } : {}),
          ...(payload.recordToDecisionsDoc !== undefined
            ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
            : {}),
        },
      },
    });
    await observeRepositoryLocalBase(
      runtime,
      payload.projectId,
      ctx.repo.id,
      adoptRes.mergedIntoBranch,
      adoptRes.adoptedCommit,
    );
    return result;
  } finally {
    release();
  }
}

export async function createIntegrationTrainPullRequestFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
): Promise<ExecutedCommandResult> {
  const preState = runtime.commandQueue.getState();
  const train =
    preState.integrationTrains[decision.sourceRefId] ??
    runtime.mainDb.getIntegrationTrain(decision.sourceRefId);
  if (!train || train.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `IntegrationTrain ${decision.sourceRefId} not found in project ${payload.projectId}`,
    );
  }
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    decision.threadId ?? train.members[0]?.threadId ?? null,
  );
  try {
    const ctx = await resolveTrainAdoptContext(runtime, payload.projectId, train);
    const title =
      typeof payload.responseNote === "string" && payload.responseNote.trim().length > 0
        ? payload.responseNote.trim()
        : `Adopt verified integration train (${train.members.length} workers)`;
    const body = decision.evidence?.summary ?? "";
    const prRes = await runtime.integrationTrainService.createIntegrationTrainPullRequest({
      repoPath: ctx.repo.rootPath,
      repoId: ctx.repo.id,
      baseBranch: ctx.baseBranch,
      ...(ctx.baseRemoteRef ? { baseRemoteRef: ctx.baseRemoteRef } : {}),
      train,
      members: ctx.members,
      verificationSpec: ctx.spec,
      verificationRun: ctx.verificationRun,
      title,
      body,
      ...(train.prUrl ? { hasExistingOpenPr: true, existingPrUrl: train.prUrl } : {}),
      signal: runtime.shutdownAbortController.signal,
    });

    return await runtime.commandQueue.enqueue({
      commandId,
      source: "runtime",
      command: {
        type: "FinalizeIntegrationTrainAdoption",
        projectId: payload.projectId,
        trainId: train.id,
        strategy: "pr",
        prUrl: prRes.prUrl,
        decisionResolution: {
          decisionId: decision.id,
          optionId: payload.optionId,
          ...(payload.responseNote !== undefined ? { responseNote: payload.responseNote } : {}),
          ...(payload.recordToDecisionsDoc !== undefined
            ? { recordToDecisionsDoc: payload.recordToDecisionsDoc }
            : {}),
        },
      },
    });
  } finally {
    release();
  }
}
