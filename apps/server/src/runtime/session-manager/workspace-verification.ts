import { runWorkspaceManifestVerification } from "../../git/workspace-manifest.js";
import { resolveThreadTrustLevel } from "../../orchestrator/evidence.js";
import type { MediaArtifact, OutboxEffect } from "./contracts.js";
import type { SessionRuntime } from "./runtime.js";
import { assertLocalFolder, ensureWorkspace } from "./workspace.js";
import { refreshLiveWorkspaceManifest } from "./workspace-manifest.js";

export function enqueueWorkspaceVerificationExecution(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_WORKSPACE_VERIFICATION" }>,
): void {
  if (runtime.shuttingDown) {
    return;
  }
  const queueKey = `workspace:${effect.payload.threadId}`;
  const previous = runtime.verificationQueueByRepo.get(queueKey) ?? Promise.resolve();
  const runPromise = previous
    .catch(() => undefined)
    .then(async () => {
      await executeWorkspaceVerificationRun(runtime, effect);
    })
    .catch(() => undefined);
  const tracked = runPromise.finally(() => {
    runtime.activeVerificationPromises.delete(tracked);
    if (runtime.verificationQueueByRepo.get(queueKey) === tracked) {
      runtime.verificationQueueByRepo.delete(queueKey);
    }
  });
  runtime.activeVerificationPromises.add(tracked);
  runtime.verificationQueueByRepo.set(queueKey, tracked);
}

async function executeWorkspaceVerificationRun(
  runtime: SessionRuntime,
  effect: Extract<OutboxEffect, { effectType: "RUN_WORKSPACE_VERIFICATION" }>,
): Promise<void> {
  const { runId, threadId, turnId, commands } = effect.payload;
  const projectId = effect.projectId;

  if (runtime.shuttingDown) {
    runtime.safeUpdateOutboxStatus(effect.id, "abandoned", "shutting_down");
    return;
  }

  const existingRun =
    runtime.mainDb.getWorkspaceVerificationRun(runId) ??
    runtime.commandQueue.getState().workspaceVerificationRuns[runId];
  if (!existingRun || (existingRun.status !== "queued" && existingRun.status !== "running")) {
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  runtime.safeUpdateOutboxStatus(effect.id, "processing", null);

  const state = runtime.commandQueue.getState();
  const thread = state.threads[threadId];
  if (!thread) {
    runtime.safeUpdateOutboxStatus(effect.id, "done", null);
    return;
  }

  const worktree = runtime.mainDb.getThreadWorktree(threadId);
  const controller = new AbortController();
  runtime.activeVerificationControllers.set(`workspace:${runId}`, controller);
  let wsHarvestedMedia: readonly MediaArtifact[] = [];
  let wsHarvestWarnings: readonly string[] = [];
  let releaseWsMediaLeases: (() => void) | undefined;

  try {
    const assigned = runtime.commandQueue.getRepositoryForThread(thread, state);
    if (assigned?.kind === "folder") assertLocalFolder(assigned);
    const workspaceDir =
      (thread.role === "worker" && assigned?.kind === "folder" ? assigned.rootPath : undefined) ??
      worktree?.worktreePath ??
      runtime.sessions.get(threadId)?.cwd ??
      (await ensureWorkspace(runtime.dataDir, thread));
    const trustLevel = resolveThreadTrustLevel(state, threadId, turnId);
    const approvedSnapshot =
      effect.payload.approvedManifestSha256 && effect.payload.approvedSandboxMode
        ? {
            manifestSha256: effect.payload.approvedManifestSha256,
            sandboxMode: effect.payload.approvedSandboxMode,
            reasons: effect.payload.approvedReason ?? null,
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

    const finalRun = await runWorkspaceManifestVerification({
      runId,
      projectId,
      threadId,
      turnId,
      workspaceDir,
      commands,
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
      now: runtime.now,
      casStore: runtime.mediaCasStore,
      onMediaHarvested: (artifacts, warnings, release) => {
        wsHarvestedMedia = artifacts;
        wsHarvestWarnings = warnings;
        releaseWsMediaLeases = release;
      },
      onApprovalRequired: async (info) => {
        runtime.events.updateLiveManifestSha256(threadId, info.manifestSha256);
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RequestWorkspaceVerificationApproval",
            projectId,
            runId,
            threadId,
            turnId,
            manifestSha256: info.manifestSha256,
            fileCount: info.fileCount,
            totalBytes: info.totalBytes,
            commands,
            sandboxMode: info.sandboxMode,
            reason: info.reason,
            startedAt: existingRun.startedAt,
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

    await refreshLiveWorkspaceManifest(runtime, threadId, workspaceDir);

    if (
      finalRun.status === "awaiting_approval" ||
      finalRun.status === "interrupted" ||
      finalRun.status === "queued" ||
      finalRun.status === "running"
    ) {
      runtime.safeUpdateOutboxStatus(effect.id, "done", null);
      return;
    }

    await runtime.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorkspaceVerificationResult",
        projectId,
        run: finalRun,
        ...(wsHarvestedMedia.length > 0 ? { mediaArtifacts: wsHarvestedMedia } : {}),
        ...(wsHarvestWarnings.length > 0 ? { harvestWarnings: wsHarvestWarnings } : {}),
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
          type: "RecordWorkspaceVerificationResult",
          projectId,
          run: {
            ...existingRun,
            status: "error",
            endedAt: runtime.now(),
          },
        },
      })
      .catch(() => undefined);
    runtime.safeUpdateOutboxStatus(effect.id, "failed", message);
  } finally {
    releaseWsMediaLeases?.();
    runtime.activeVerificationControllers.delete(`workspace:${runId}`);
  }
}
