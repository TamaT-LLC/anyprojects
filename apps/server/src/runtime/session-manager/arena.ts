import { normalizeBranchName } from "../../git/worktree.js";
import { hasThreadStartedExecution, OrchestratorError } from "../../orchestrator/state-machine.js";
import { type ExecutedCommandResult, resolveArenaTarget } from "../command-queue.js";
import { type ClientCommandPayload, isPermissionMode } from "./contracts.js";
import { existsSync } from "./filesystem.js";
import type { SessionRuntime } from "./runtime.js";
import { observeRepositoryLocalBase, resolveVerificationGateContext } from "./verification-gate.js";
import { tryPromoteQueuedWorkers } from "./worker-launch.js";
import { runReadOnlyGit } from "./workspace.js";

export async function startArena(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "StartArena" }>,
): Promise<ExecutedCommandResult> {
  if (payload.permissionMode != null && !isPermissionMode(payload.permissionMode))
    throw new OrchestratorError("INVALID_STATE", "Invalid arena permission mode");
  const existingReceipt = runtime.mainDb.getCommandReceipt(commandId);
  if (existingReceipt) {
    if (existingReceipt.commandType !== "StartArena") {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
      );
    }
    return runtime.commandQueue.enqueueClientCommand(commandId, payload);
  }

  const state = runtime.commandQueue.getState();
  const { repo, sourceCommit } = resolveArenaTarget(state, payload);
  const preGitSnapshotSeq = runtime.mainDb.readLatestSeq(payload.projectId);
  const preGitSharedContextState = runtime.mainDb.readSharedContextState(payload.projectId);
  const rawExplicitBranch = typeof payload.baseBranch === "string" ? payload.baseBranch.trim() : "";
  const normalizedExplicitBranch =
    rawExplicitBranch.length > 0 ? normalizeBranchName(rawExplicitBranch) : "";
  const explicitBaseBranch = normalizedExplicitBranch.length > 0 ? normalizedExplicitBranch : null;
  let baseBranch = explicitBaseBranch ?? repo?.defaultBaseBranch ?? "main";

  let baseCommit = "";
  let baseRemoteRef: string | null = null;
  if (explicitBaseBranch !== null) {
    if (repo && existsSync(repo.rootPath)) {
      try {
        const target = await runtime.gitWorktree.resolveBranchStartTarget(
          repo.rootPath,
          rawExplicitBranch,
        );
        baseCommit = target.commit;
        baseBranch = target.baseBranch;
        baseRemoteRef = target.remoteTrackingRef;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new OrchestratorError(
          "INVALID_STATE",
          `Failed to resolve explicit baseBranch ${JSON.stringify(baseBranch)}: ${msg}`,
        );
      }
    }
  } else if (payload.fromSeq !== undefined) {
    baseCommit =
      runtime.mainDb.resolveThreadCheckpointAtSeq(
        payload.projectId,
        payload.sourceThreadId,
        payload.fromSeq,
        repo?.id,
      ) ?? "";
    if (repo && existsSync(repo.rootPath)) {
      const resolved = baseCommit
        ? await runReadOnlyGit(repo.rootPath, ["rev-parse", "--verify", `${baseCommit}^{commit}`])
        : null;
      if (!resolved) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot start Arena from sequence ${payload.fromSeq}: no resolvable checkpoint or base commit found at or before seq ${payload.fromSeq}`,
        );
      }
      baseCommit = resolved;
    }
  } else {
    baseCommit = sourceCommit;
    if (baseCommit && repo && existsSync(repo.rootPath)) {
      baseCommit =
        (await runReadOnlyGit(repo.rootPath, [
          "rev-parse",
          "--verify",
          `${baseCommit}^{commit}`,
        ])) ?? "";
    }
    if (!baseCommit && repo && existsSync(repo.rootPath)) {
      try {
        const target = await runtime.gitWorktree.resolveBranchStartTarget(
          repo.rootPath,
          baseBranch,
        );
        baseCommit = target.commit;
        baseBranch = target.baseBranch;
        baseRemoteRef = target.remoteTrackingRef;
      } catch {
        baseCommit =
          (await runReadOnlyGit(repo.rootPath, ["rev-parse", "--verify", "HEAD^{commit}"])) ?? "";
      }
    }
  }

  if (repo && !baseCommit)
    throw new OrchestratorError("INVALID_STATE", "Cannot resolve Git Compare base commit");
  const arenaCreatedAt = runtime.now();
  const contextVersion = preGitSharedContextState.version;
  const contextSnapshotSha256 =
    preGitSharedContextState.snapshotText !== null
      ? runtime.mainDb.putBlob(
          preGitSharedContextState.snapshotText,
          "text/markdown",
          arenaCreatedAt,
        ).sha256
      : null;
  const sourceSeq = payload.fromSeq ?? preGitSnapshotSeq;
  const arenaGroupId = runtime.nextId();
  const workerThreadIds = payload.engines.map(() => runtime.nextId());
  const initialTurnIds = payload.engines.map(() => runtime.nextId());
  const initialUserMessageIds = payload.engines.map(() => runtime.nextId());
  const taskIds = payload.engines.map(() => runtime.nextId());

  return runtime.commandQueue.enqueue({
    commandId,
    source: "external",
    command: {
      type: "StartArena",
      permissionMode: payload.permissionMode ?? null,
      projectId: payload.projectId,
      repoId: repo?.id ?? null,
      arenaGroupId,
      sourceThreadId: payload.sourceThreadId,
      sourceSeq,
      title: payload.title,
      prompt: payload.prompt,
      baseCommit,
      contextVersion,
      contextSnapshotSha256,
      engines: payload.engines,
      workerThreadIds,
      initialTurnIds,
      initialUserMessageIds,
      taskIds,
      ...(repo ? { baseBranch } : {}),
      ...(baseRemoteRef ? { baseRemoteRef } : {}),
    },
    beforeCommitHook: (nextState, committedEvents) => {
      if (committedEvents.length === 0) {
        return;
      }
      const permEvent = committedEvents.find((e) => e.eventType === "PermissionRequested");
      const arenaPermId =
        permEvent?.eventType === "PermissionRequested" ? permEvent.payload.permission.id : null;
      for (let i = 0; i < workerThreadIds.length; i += 1) {
        const wid = workerThreadIds[i] as string;
        const wThread = nextState.threads[wid];
        if (wThread?.status === "queued" || wThread?.status === "awaiting_permission") {
          const expectedTaskId = taskIds[i] as string;
          const expectedTask = nextState.tasks[expectedTaskId];
          const assignedTask =
            expectedTask?.assignedThreadId === wid
              ? expectedTask
              : Object.values(nextState.tasks).find((t) => t.assignedThreadId === wid);
          const isAwaitingPerm = wThread.status === "awaiting_permission";
          runtime.mainDb.upsertPendingWorkerLaunch({
            workerThreadId: wid,
            projectId: payload.projectId,
            taskId: assignedTask?.id ?? expectedTaskId ?? wid,
            prompt: payload.prompt,
            baseBranch: repo ? baseBranch : null,
            baseRemoteRef,
            fromCommit: baseCommit || null,
            reason: isAwaitingPerm ? "untrusted_approval" : "queued",
            permissionId: isAwaitingPerm ? arenaPermId : null,
            btwMetaJson: null,
            createdAt: arenaCreatedAt,
          });
        }
      }
    },
  });
}

export async function adoptArenaWinner(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "AdoptArenaWinner" }>,
): Promise<ExecutedCommandResult> {
  const strategy: "merge" | "pr" = payload.strategy ?? "merge";
  const targetKey = `${payload.projectId}:${payload.arenaGroupId}:${payload.winnerThreadId}:${strategy}`;
  const commandTargetKey = targetKey;
  const inFlightSameCommand = runtime.inFlightArenaCommandTargets.get(commandId);
  if (inFlightSameCommand) {
    if (inFlightSameCommand.kind !== "adopt" || inFlightSameCommand.targetKey !== targetKey) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} is already in progress for another Arena operation`,
      );
    }
    return inFlightSameCommand.promise;
  }

  const expectedTargetKey = targetKey;
  const existingReceipt = runtime.mainDb.getCommandReceipt(commandId);
  if (existingReceipt) {
    const committedArena = runtime.commandQueue.getState().arenas[payload.arenaGroupId];
    if (
      existingReceipt.commandType !== "FinalizeArenaAdoption" ||
      existingReceipt.targetKey !== expectedTargetKey ||
      !committedArena ||
      committedArena.projectId !== payload.projectId ||
      committedArena.status !== "adopted" ||
      committedArena.winnerThreadId !== payload.winnerThreadId
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
      );
    }
    return {
      commandId,
      command: {
        type: "FinalizeArenaAdoption",
        projectId: payload.projectId,
        arenaGroupId: payload.arenaGroupId,
        winnerThreadId: payload.winnerThreadId,
        strategy,
      },
      source: "runtime",
      duplicate: true,
      prevSeq: existingReceipt.resultSeq,
      seq: existingReceipt.resultSeq,
      events: [],
      outboxEffects: [],
      ops: [],
      state: runtime.commandQueue.getState(),
    };
  }
  if (runtime.shuttingDown) {
    throw new OrchestratorError("INVALID_STATE", "Server is shutting down");
  }
  const state = runtime.commandQueue.getState();
  const arena = state.arenas[payload.arenaGroupId];
  if (!arena || arena.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Arena ${payload.arenaGroupId} not found in project ${payload.projectId}`,
    );
  }
  if (arena.status === "adopted" || arena.winnerThreadId !== null) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${arena.id} has already been adopted (winner=${arena.winnerThreadId})`,
    );
  }
  if (arena.status === "discarded") {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${arena.id} was discarded and cannot be adopted`,
    );
  }
  if (!arena.workerThreadIds.includes(payload.winnerThreadId)) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `Thread ${payload.winnerThreadId} is not a participant of arena ${arena.id}`,
    );
  }
  const activeTurnBefore = runtime.commandQueue.getActiveTurnForThread(payload.winnerThreadId);
  if (activeTurnBefore) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot adopt Arena winner ${payload.winnerThreadId} while turn ${activeTurnBefore.id} is still active (${activeTurnBefore.status})`,
    );
  }
  const winnerThreadBefore = state.threads[payload.winnerThreadId];
  if (!hasThreadStartedExecution(state, payload.winnerThreadId)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cannot adopt Arena winner ${payload.winnerThreadId} before execution starts (status=${winnerThreadBefore?.status ?? "missing"})`,
    );
  }
  if (runtime.activeArenaOps.has(payload.arenaGroupId)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${payload.arenaGroupId} already has an adoption or discard operation in progress`,
    );
  }

  // Reserve per-arena lock and commandId target synchronously before any `await`
  runtime.activeArenaOps.add(payload.arenaGroupId);

  const opPromise = (async (): Promise<ExecutedCommandResult> => {
    const cmdReservation = await runtime.commandQueue.reserveCommandId(
      commandId,
      "FinalizeArenaAdoption",
      commandTargetKey,
      (s) => {
        const committedArena = s.arenas[payload.arenaGroupId];
        return (
          committedArena !== undefined &&
          committedArena.projectId === payload.projectId &&
          committedArena.status === "adopted" &&
          committedArena.winnerThreadId === payload.winnerThreadId
        );
      },
    );
    if (cmdReservation.alreadyCommitted) {
      return {
        commandId,
        command: {
          type: "FinalizeArenaAdoption",
          projectId: payload.projectId,
          arenaGroupId: payload.arenaGroupId,
          winnerThreadId: payload.winnerThreadId,
          strategy,
        },
        source: "runtime",
        duplicate: true,
        prevSeq: cmdReservation.receiptSeq,
        seq: cmdReservation.receiptSeq,
        events: [],
        outboxEffects: [],
        ops: [],
        state: runtime.commandQueue.getState(),
      };
    }

    try {
      if (arena.repoId === null) {
        return await runtime.commandQueue.enqueue({
          commandId,
          source: "runtime",
          command: {
            type: "FinalizeArenaAdoption",
            projectId: payload.projectId,
            arenaGroupId: payload.arenaGroupId,
            winnerThreadId: payload.winnerThreadId,
            strategy,
          },
        });
      }
      const pendingWorktree = runtime.pendingWorktrees.get(payload.winnerThreadId);
      if (pendingWorktree) {
        await pendingWorktree;
      }

      const latestState = runtime.commandQueue.getState();
      const winnerThread = latestState.threads[payload.winnerThreadId];
      const winnerWorktree = runtime.mainDb.getThreadWorktree(payload.winnerThreadId);
      const repo = winnerWorktree ? latestState.repositories[winnerWorktree.repoId] : undefined;
      if (
        !repo ||
        repo.projectId !== arena.projectId ||
        (arena.repoId && repo.id !== arena.repoId) ||
        winnerThread?.repoId !== repo.id ||
        !existsSync(repo.rootPath) ||
        !winnerWorktree?.branchName
      ) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `Cannot adopt Arena winner ${payload.winnerThreadId}: repository or winner branch/worktree is unavailable`,
        );
      }

      // Reserve winner thread synchronously inside the queue so no concurrent SendPrompt/AcceptFailover starts a turn mid-adoption
      const releaseWinner = await runtime.commandQueue.reserveArenaWinner(
        payload.projectId,
        payload.arenaGroupId,
        payload.winnerThreadId,
      );
      try {
        const { verificationSpec, verificationRun } = resolveVerificationGateContext(
          runtime,
          payload.winnerThreadId,
          repo.id,
        );
        const isVerifiedRepo = verificationSpec !== null && verificationSpec.commands.length > 0;
        const strategy = payload.strategy ?? "merge";
        let adoptedCommit: string | null = null;
        let mergedIntoBranch: string | null = null;
        let prUrl: string | null = null;

        if (strategy === "pr") {
          const prSignal = runtime.shutdownAbortController.signal;
          const existingPr = await runtime.gitHubPr.findExistingPullRequest({
            repoId: repo.id,
            worktreePath: winnerWorktree.worktreePath,
            baseBranch: winnerWorktree.baseBranch,
            ...(winnerWorktree.baseRemoteRef
              ? { baseRemoteRef: winnerWorktree.baseRemoteRef }
              : {}),
            branchName: winnerWorktree.branchName,
            signal: prSignal,
          });
          let reusedMergedPrUrl: string | null = null;
          if (!isVerifiedRepo && existingPr?.state === "merged") {
            const covered = await runtime.gitHubPr.isWorktreeCoveredByMergedPr({
              repoId: repo.id,
              worktreePath: winnerWorktree.worktreePath,
              baseBranch: winnerWorktree.baseBranch,
              ...(winnerWorktree.baseRemoteRef
                ? { baseRemoteRef: winnerWorktree.baseRemoteRef }
                : {}),
              mergedHeadRefOid: existingPr.headRefOid,
              signal: prSignal,
            });
            if (covered) {
              reusedMergedPrUrl = existingPr.prUrl;
            }
          }
          if (!isVerifiedRepo && existingPr?.state === "open") {
            await runtime.gitHubPr.syncAndPushBranch({
              repoId: repo.id,
              worktreePath: winnerWorktree.worktreePath,
              baseBranch: winnerWorktree.baseBranch,
              ...(winnerWorktree.baseRemoteRef
                ? { baseRemoteRef: winnerWorktree.baseRemoteRef }
                : {}),
              ...(existingPr.pushUrl ? { pushTargetUrl: existingPr.pushUrl } : {}),
              allowSameBranchName: existingPr.isCrossRepo,
              branchName: winnerWorktree.branchName,
              autoCommitMessage: payload.prTitle ?? `Arena winner: ${arena.title}`,
              signal: prSignal,
            });
            prUrl = existingPr.prUrl;
          } else if (reusedMergedPrUrl) {
            prUrl = reusedMergedPrUrl;
          }
          if (prUrl) {
            const alreadyRecordedUrl = (latestState.prs[payload.winnerThreadId] ?? []).some(
              (pr) =>
                pr.repoId === repo.id &&
                pr.branchName === winnerWorktree.branchName &&
                pr.prUrl === prUrl,
            );
            if (!alreadyRecordedUrl) {
              await runtime.commandQueue.enqueue({
                source: "runtime",
                command: {
                  type: "RecordPullRequestCreated",
                  projectId: payload.projectId,
                  pr: {
                    threadId: payload.winnerThreadId,
                    repoId: repo.id,
                    prUrl,
                    branchName: winnerWorktree.branchName,
                    title: payload.prTitle ?? `Arena winner: ${arena.title}`,
                    createdAt: runtime.now(),
                  },
                },
              });
            }
          } else {
            const prResult = await runtime.gitHubPr.createPullRequest({
              threadId: payload.winnerThreadId,
              repoId: repo.id,
              worktreePath: winnerWorktree.worktreePath,
              baseBranch: winnerWorktree.baseBranch,
              ...(winnerWorktree.baseRemoteRef
                ? { baseRemoteRef: winnerWorktree.baseRemoteRef }
                : {}),
              branchName: winnerWorktree.branchName,
              title: payload.prTitle ?? `Arena winner: ${arena.title}`,
              body:
                payload.prBody ??
                `Adopted Arena winner (${winnerThread?.preferredEngine ?? "worker"}) for "${arena.title}".`,
              verificationSpec,
              verificationRun,
              ...(existingPr?.state === "open"
                ? { hasExistingOpenPr: true, existingPrUrl: existingPr.prUrl }
                : {}),
              signal: prSignal,
            });
            prUrl = prResult.prUrl;
            await runtime.commandQueue.enqueue({
              source: "runtime",
              command: {
                type: "RecordPullRequestCreated",
                projectId: payload.projectId,
                pr: {
                  threadId: prResult.threadId,
                  repoId: prResult.repoId,
                  prUrl: prResult.prUrl,
                  branchName: prResult.branchName,
                  title: prResult.title,
                  createdAt: prResult.createdAt,
                },
              },
            });
          }
        } else {
          if (runtime.shuttingDown) {
            throw new OrchestratorError("INVALID_STATE", "Server is shutting down");
          }
          const adoptRes = await runtime.gitWorktree.adoptWorktreeBranch({
            adoptionId: commandId,
            repoPath: repo.rootPath,
            repoId: repo.id,
            baseBranch: winnerWorktree.baseBranch,
            ...(winnerWorktree.baseRemoteRef
              ? { baseRemoteRef: winnerWorktree.baseRemoteRef }
              : {}),
            winnerBranch: winnerWorktree.branchName,
            ...(winnerThread?.latestCheckpointRef
              ? { winnerCheckpointRef: winnerThread.latestCheckpointRef }
              : {}),
            worktreePath: winnerWorktree.worktreePath,
            commitMessage: `Adopt arena winner: ${arena.title} [${winnerThread?.preferredEngine ?? "worker"}]`,
            verificationSpec,
            verificationRun,
            signal: runtime.shutdownAbortController.signal,
          });
          adoptedCommit = adoptRes.adoptedCommit;
          mergedIntoBranch = adoptRes.mergedIntoBranch;
        }

        // Enqueue via `source: "runtime"` so an already-merged Git adoption persists even if shutdown started mid-merge
        const finalizeResult = await runtime.commandQueue.enqueue({
          commandId,
          source: "runtime",
          command: {
            type: "FinalizeArenaAdoption",
            projectId: payload.projectId,
            arenaGroupId: payload.arenaGroupId,
            winnerThreadId: payload.winnerThreadId,
            strategy,
            adoptedCommit,
            mergedIntoBranch,
            prUrl,
          },
        });
        if (strategy === "merge" && adoptedCommit && mergedIntoBranch) {
          await observeRepositoryLocalBase(
            runtime,
            payload.projectId,
            repo.id,
            mergedIntoBranch,
            adoptedCommit,
          );
        }
        return finalizeResult;
      } finally {
        releaseWinner();
        if (
          !runtime.shuttingDown &&
          runtime.isDaemonAcceptingNewTurns() &&
          runtime.commandQueue.getState().pendingHandoverByThread[payload.winnerThreadId]
        ) {
          await runtime.commandQueue
            .enqueue({
              source: "runtime",
              command: {
                type: "FlushPendingFailoverHandover",
                projectId: payload.projectId,
                threadId: payload.winnerThreadId,
              },
            })
            .catch(() => undefined);
        }
        void tryPromoteQueuedWorkers(runtime, payload.projectId);
      }
    } finally {
      cmdReservation.release();
    }
  })();

  runtime.inFlightArenaCommandTargets.set(commandId, {
    kind: "adopt",
    targetKey,
    promise: opPromise,
  });
  const trackingSet =
    (payload.strategy ?? "merge") === "pr"
      ? runtime.activeExternalArenaPromises
      : runtime.activeLocalArenaPromises;
  trackingSet.add(opPromise);
  try {
    return await opPromise;
  } finally {
    trackingSet.delete(opPromise);
    if (runtime.inFlightArenaCommandTargets.get(commandId)?.promise === opPromise) {
      runtime.inFlightArenaCommandTargets.delete(commandId);
    }
    runtime.activeArenaOps.delete(payload.arenaGroupId);
  }
}

export async function discardArena(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "DiscardArena" }>,
): Promise<ExecutedCommandResult> {
  const targetKey = `${payload.projectId}:${payload.arenaGroupId}`;
  const inFlightSameCommand = runtime.inFlightArenaCommandTargets.get(commandId);
  if (inFlightSameCommand) {
    if (inFlightSameCommand.kind !== "discard" || inFlightSameCommand.targetKey !== targetKey) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} is already in progress for another Arena operation`,
      );
    }
    return inFlightSameCommand.promise;
  }

  const expectedTargetKey = `${payload.projectId}:${payload.arenaGroupId}`;
  const existingReceipt = runtime.mainDb.getCommandReceipt(commandId);
  if (existingReceipt) {
    const committedArena = runtime.commandQueue.getState().arenas[payload.arenaGroupId];
    if (
      existingReceipt.commandType !== "DiscardArena" ||
      existingReceipt.targetKey !== expectedTargetKey ||
      !committedArena ||
      committedArena.projectId !== payload.projectId ||
      committedArena.status !== "discarded"
    ) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Command ID ${commandId} was already used by ${existingReceipt.commandType}`,
      );
    }
    return {
      commandId,
      command: {
        type: "DiscardArena",
        projectId: payload.projectId,
        arenaGroupId: payload.arenaGroupId,
      },
      source: "external",
      duplicate: true,
      prevSeq: existingReceipt.resultSeq,
      seq: existingReceipt.resultSeq,
      events: [],
      outboxEffects: [],
      ops: [],
      state: runtime.commandQueue.getState(),
    };
  }
  if (runtime.shuttingDown) {
    throw new OrchestratorError("INVALID_STATE", "Server is shutting down");
  }
  if (runtime.activeArenaOps.has(payload.arenaGroupId)) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Arena ${payload.arenaGroupId} already has an adoption or discard operation in progress`,
    );
  }
  runtime.activeArenaOps.add(payload.arenaGroupId);
  const opPromise = (async (): Promise<ExecutedCommandResult> => {
    const cmdReservation = await runtime.commandQueue.reserveCommandId(
      commandId,
      "DiscardArena",
      targetKey,
      (s) => {
        const committedArena = s.arenas[payload.arenaGroupId];
        return (
          committedArena !== undefined &&
          committedArena.projectId === payload.projectId &&
          committedArena.status === "discarded"
        );
      },
    );
    if (cmdReservation.alreadyCommitted) {
      return {
        commandId,
        command: {
          type: "DiscardArena",
          projectId: payload.projectId,
          arenaGroupId: payload.arenaGroupId,
        },
        source: "external",
        duplicate: true,
        prevSeq: cmdReservation.receiptSeq,
        seq: cmdReservation.receiptSeq,
        events: [],
        outboxEffects: [],
        ops: [],
        state: runtime.commandQueue.getState(),
      };
    }
    try {
      return await runtime.commandQueue.enqueueClientCommand(commandId, payload);
    } finally {
      cmdReservation.release();
    }
  })();

  runtime.inFlightArenaCommandTargets.set(commandId, {
    kind: "discard",
    targetKey,
    promise: opPromise,
  });
  runtime.activeLocalArenaPromises.add(opPromise);
  try {
    return await opPromise;
  } finally {
    runtime.activeLocalArenaPromises.delete(opPromise);
    if (runtime.inFlightArenaCommandTargets.get(commandId)?.promise === opPromise) {
      runtime.inFlightArenaCommandTargets.delete(commandId);
    }
    runtime.activeArenaOps.delete(payload.arenaGroupId);
  }
}
