import { appendLinkedPrSection, type LinkedPullRequestItem } from "../../git/pr.js";
import { OrchestratorError } from "../../orchestrator/state-machine.js";
import type { ExecutedCommandResult } from "../command-queue.js";
import type {
  ClientCommandPayload,
  Decision,
  ExecutionPlan,
  IntegrationTrain,
  ProjectRepository,
  RepositoryVerificationSpec,
  Thread,
  ThreadWorktreeInfo,
  VerificationRun,
} from "./contracts.js";
import { existsSync } from "./filesystem.js";
import { resolveTrainAdoptContext } from "./integration-train.js";
import type { SessionRuntime } from "./runtime.js";
import { observeRepositoryLocalBase, resolveVerificationGateContext } from "./verification-gate.js";

async function collectCrossRepoPlanAdoptTargets(
  runtime: SessionRuntime,
  projectId: string,
  plan: ExecutionPlan,
): Promise<
  Array<
    | {
        readonly kind: "train";
        readonly repo: ProjectRepository;
        readonly train: IntegrationTrain;
      }
    | {
        readonly kind: "thread";
        readonly repo: ProjectRepository;
        readonly thread: Thread;
        readonly worktree: ThreadWorktreeInfo & { readonly branchName: string };
        readonly spec: RepositoryVerificationSpec;
        readonly verificationRun: VerificationRun;
      }
  >
> {
  const state = runtime.commandQueue.getState();
  const planNodes = (state.executionPlanNodes[plan.id] ?? []).filter(
    (n) => n.status !== "cancelled" && n.stage !== "audit",
  );
  const repoIds = Array.from(new Set(planNodes.map((n) => n.repoId)));
  const targets: Array<
    | {
        readonly kind: "train";
        readonly repo: ProjectRepository;
        readonly train: IntegrationTrain;
      }
    | {
        readonly kind: "thread";
        readonly repo: ProjectRepository;
        readonly thread: Thread;
        readonly worktree: ThreadWorktreeInfo & { readonly branchName: string };
        readonly spec: RepositoryVerificationSpec;
        readonly verificationRun: VerificationRun;
      }
  > = [];

  for (const repoId of repoIds) {
    const repoNodes = planNodes.filter((n) => n.repoId === repoId);
    // Contract nodes produce contract_partial artifacts only and are never adoptable targets.
    if (repoNodes.every((n) => n.stage === "contract")) {
      continue;
    }
    const repo = state.repositories[repoId];
    if (!repo || !existsSync(repo.rootPath)) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Repository ${repoId} is unavailable for cross-repo adoption`,
      );
    }
    const repoImplementNodes = repoNodes.filter((n) => n.stage === "implement");
    const matchingTrain = Object.values(state.integrationTrains)
      .filter(
        (t) =>
          t.projectId === projectId &&
          t.planId === plan.id &&
          t.repoId === repoId &&
          ((t.status === "passed" && t.adoptable) ||
            (t.status === "adopted" && t.adoptedCommit !== null)),
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (matchingTrain) {
      const coveredMemberIds = new Set(matchingTrain.members.map((m) => m.threadId));
      const uncoveredImplement = repoImplementNodes.find(
        (n) => !n.assignedThreadId || !coveredMemberIds.has(n.assignedThreadId),
      );
      if (uncoveredImplement) {
        throw new OrchestratorError(
          "INVALID_STATE",
          `IntegrationTrain ${matchingTrain.id} in repo ${repoId} does not cover implement node ${uncoveredImplement.nodeId}`,
        );
      }
      targets.push({ kind: "train", repo, train: matchingTrain });
      continue;
    }

    if (repoImplementNodes.length > 1) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Repo ${repoId} has ${repoImplementNodes.length} implement nodes without a passed IntegrationTrain; run IntegrationTrain before cross-repo adoption`,
      );
    }
    const implementNode = repoImplementNodes[0];
    const implementThreadId = implementNode?.assignedThreadId;
    if (!implementNode || !implementThreadId) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Repo ${repoId} has no adoptable implement or IntegrationTrain target in cross-repo plan ${plan.id}`,
      );
    }
    const chosenNode = implementNode;
    const thread = state.threads[implementThreadId];
    if (!thread) {
      continue;
    }
    const pendingWt = runtime.pendingWorktrees.get(thread.id);
    if (pendingWt) {
      await pendingWt;
    }
    const worktree = runtime.mainDb.getThreadWorktree(thread.id, repoId);
    const { verificationSpec, verificationRun } = resolveVerificationGateContext(
      runtime,
      thread.id,
      repoId,
      chosenNode.verifiedRunId,
    );
    if (!worktree?.branchName || !verificationSpec) {
      throw new OrchestratorError(
        "INVALID_STATE",
        `Repo ${repoId} is missing worktree or verification spec for cross-repo adoption`,
      );
    }
    if (!verificationRun?.adoptable) {
      if (!implementNode) {
        continue;
      }
      throw new OrchestratorError(
        "INVALID_STATE",
        `Repo ${repoId} verification run is not adoptable for cross-repo adoption`,
      );
    }
    targets.push({
      kind: "thread",
      repo,
      thread,
      worktree: { ...worktree, branchName: worktree.branchName },
      spec: verificationSpec,
      verificationRun,
    });
  }

  if (targets.length === 0) {
    throw new OrchestratorError(
      "INVALID_STATE",
      `Cross-repo plan ${plan.id} has no adoptable repository targets`,
    );
  }
  return targets;
}

export async function createLinkedPullRequestsFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
): Promise<ExecutedCommandResult> {
  const preState = runtime.commandQueue.getState();
  const plan =
    preState.executionPlans[decision.sourceRefId] ??
    runtime.mainDb.getExecutionPlan(decision.sourceRefId);
  if (!plan || plan.projectId !== payload.projectId) {
    throw new OrchestratorError(
      "NOT_FOUND",
      `ExecutionPlan ${decision.sourceRefId} not found in project ${payload.projectId}`,
    );
  }
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    null,
  );
  try {
    const targets = await collectCrossRepoPlanAdoptTargets(runtime, payload.projectId, plan);
    const title =
      typeof payload.responseNote === "string" && payload.responseNote.trim().length > 0
        ? payload.responseNote.trim()
        : `${plan.title}`;
    const body = decision.evidence?.summary ?? plan.goal;

    const items: LinkedPullRequestItem[] = [];
    const trainTargets: Array<{
      readonly repo: ProjectRepository;
      readonly train: IntegrationTrain;
    }> = [];

    for (const target of targets) {
      if (target.kind === "train") {
        trainTargets.push({ repo: target.repo, train: target.train });
        continue;
      }
      items.push({
        repoId: target.repo.id,
        threadId: target.thread.id,
        baseBranch: target.worktree.baseBranch,
        ...(target.worktree.baseRemoteRef ? { baseRemoteRef: target.worktree.baseRemoteRef } : {}),
        branchName: target.worktree.branchName,
        worktreePath: target.worktree.worktreePath,
        title,
        body,
        verificationSpec: target.spec,
        verificationRun: target.verificationRun,
      });
    }

    const trainContexts: Array<{
      readonly repo: ProjectRepository;
      readonly train: IntegrationTrain;
      readonly ctx: Awaited<ReturnType<typeof resolveTrainAdoptContext>>;
    }> = [];
    for (const t of trainTargets) {
      const ctx = await resolveTrainAdoptContext(runtime, payload.projectId, t.train);
      trainContexts.push({ repo: t.repo, train: t.train, ctx });
    }

    // Phase 1: Preflight ALL targets (single-thread and IntegrationTrain) before pushing any PR.
    for (const item of items) {
      await runtime.gitHubPr.preflightCreatePullRequest({
        ...item,
        signal: runtime.shutdownAbortController.signal,
      });
    }
    for (const { train, ctx } of trainContexts) {
      await runtime.integrationTrainService.preflightCreateIntegrationTrainPullRequest({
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
        signal: runtime.shutdownAbortController.signal,
      });
    }

    // Phase 2: Push and create PRs across all targets.
    const totalPrCount = items.length + trainContexts.length;
    const linkedPrUrlsByRepoId: Record<string, string> = {};
    const createdPrs: Array<{
      readonly repoId: string;
      readonly prUrl: string;
      readonly worktreePath: string;
      readonly baseBody: string;
      readonly alreadyLinked: boolean;
    }> = [];

    for (const item of items) {
      const res = await runtime.gitHubPr.createPullRequest({
        ...item,
        signal: runtime.shutdownAbortController.signal,
      });
      linkedPrUrlsByRepoId[item.repoId] = res.prUrl;
      createdPrs.push({
        repoId: item.repoId,
        prUrl: res.prUrl,
        worktreePath: item.worktreePath,
        baseBody: item.body,
        alreadyLinked: false,
      });
    }
    for (let i = 0; i < trainContexts.length; i += 1) {
      const entry = trainContexts[i];
      if (!entry) continue;
      const { train, ctx } = entry;
      const isFinalOverall = items.length + i === totalPrCount - 1 && totalPrCount > 1;
      const effectiveBody = isFinalOverall
        ? appendLinkedPrSection(
            body,
            createdPrs.map((p) => ({ repoId: p.repoId, prUrl: p.prUrl })),
          )
        : body;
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
        body: effectiveBody,
        signal: runtime.shutdownAbortController.signal,
      });
      linkedPrUrlsByRepoId[ctx.repo.id] = prRes.prUrl;
      createdPrs.push({
        repoId: ctx.repo.id,
        prUrl: prRes.prUrl,
        worktreePath: ctx.repo.rootPath,
        baseBody: body,
        alreadyLinked: isFinalOverall && prRes.updated !== true,
      });
    }

    // Phase 3: Cross-link all sibling PR URLs via `gh pr edit`.
    if (createdPrs.length > 1) {
      for (const pr of createdPrs) {
        if (pr.alreadyLinked) {
          continue;
        }
        const siblings = createdPrs
          .filter((other) => other.repoId !== pr.repoId)
          .map((other) => ({ repoId: other.repoId, prUrl: other.prUrl }));
        await runtime.gitHubPr.editPullRequestBody({
          worktreePath: pr.worktreePath,
          prUrl: pr.prUrl,
          body: appendLinkedPrSection(pr.baseBody, siblings),
          signal: runtime.shutdownAbortController.signal,
        });
      }
    }

    return await runtime.commandQueue.enqueue({
      commandId,
      source: "runtime",
      command: {
        type: "RecordCrossRepoLinkedPrs",
        projectId: payload.projectId,
        planId: plan.id,
        linkedPrUrlsByRepoId,
      },
    });
  } finally {
    release();
  }
}

export async function adoptCrossRepoPlanFromDecision(
  runtime: SessionRuntime,
  commandId: string,
  payload: Extract<ClientCommandPayload, { type: "ResolveDecision" }>,
  decision: Decision,
  plan: ExecutionPlan,
): Promise<ExecutedCommandResult> {
  const { release } = await runtime.commandQueue.reserveDecisionOperation(
    payload.projectId,
    decision.id,
    payload.optionId,
    null,
  );
  try {
    const targets = await collectCrossRepoPlanAdoptTargets(runtime, payload.projectId, plan);
    const commitMessage = payload.responseNote?.trim() || `Adopt cross-repo plan: ${plan.title}`;
    const preflightAlreadyAdopted: Array<{
      readonly adoptedCommit: string;
      readonly mergedIntoBranch: string;
    } | null> = [];
    // Preflight every target repo (clean checked-out base worktrees, live tree SHA, base SHA, specHash,
    // and idempotent adoption receipts) before mutating any base branch.
    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx];
      if (!target) continue;
      const targetAdoptionId =
        target.kind === "train"
          ? `xrepo:${plan.id}:${target.repo.id}:${target.train.id}`
          : `xrepo:${plan.id}:${target.repo.id}:${target.verificationRun.id}`;
      const recordedAdoptedCommit =
        decision.evidence?.adoptedCommitsByRepoId?.[target.repo.id] ?? null;
      if (
        recordedAdoptedCommit &&
        ((target.kind === "train" &&
          target.train.status === "adopted" &&
          target.train.adoptedCommit === recordedAdoptedCommit) ||
          (target.kind === "thread" && target.thread.status === "completed"))
      ) {
        const mergedIntoBranch =
          target.kind === "train"
            ? (await resolveTrainAdoptContext(runtime, payload.projectId, target.train)).baseBranch
            : target.worktree.baseBranch;
        preflightAlreadyAdopted.push({
          adoptedCommit: recordedAdoptedCommit,
          mergedIntoBranch,
        });
        continue;
      }
      if (target.kind === "train") {
        const ctx = await resolveTrainAdoptContext(runtime, payload.projectId, target.train);
        const pre = await runtime.integrationTrainService.preflightAdoptIntegrationTrainMerge({
          repoPath: ctx.repo.rootPath,
          repoId: ctx.repo.id,
          baseBranch: ctx.baseBranch,
          train: target.train,
          members: ctx.members,
          verificationSpec: ctx.spec,
          verificationRun: ctx.verificationRun,
          adoptionId: targetAdoptionId,
          commitMessage,
          signal: runtime.shutdownAbortController.signal,
        });
        preflightAlreadyAdopted.push(pre.alreadyAdoptedResult);
      } else {
        const pre = await runtime.gitWorktree.preflightAdoptWorktreeBranch({
          adoptionId: targetAdoptionId,
          repoPath: target.repo.rootPath,
          repoId: target.repo.id,
          baseBranch: target.worktree.baseBranch,
          ...(target.worktree.baseRemoteRef
            ? { baseRemoteRef: target.worktree.baseRemoteRef }
            : {}),
          winnerBranch: target.worktree.branchName,
          ...(target.thread.latestCheckpointRef
            ? { winnerCheckpointRef: target.thread.latestCheckpointRef }
            : {}),
          worktreePath: target.worktree.worktreePath,
          commitMessage,
          verificationSpec: target.spec,
          verificationRun: target.verificationRun,
          signal: runtime.shutdownAbortController.signal,
        });
        preflightAlreadyAdopted.push(pre.alreadyAdoptedResult);
      }
    }

    for (let idx = 0; idx < targets.length; idx += 1) {
      const target = targets[idx];
      if (!target) continue;
      const targetAdoptionId =
        target.kind === "train"
          ? `xrepo:${plan.id}:${target.repo.id}:${target.train.id}`
          : `xrepo:${plan.id}:${target.repo.id}:${target.verificationRun.id}`;
      const already = preflightAlreadyAdopted[idx];
      const threadIds =
        target.kind === "train" ? target.train.members.map((m) => m.threadId) : [target.thread.id];
      let adoptedCommit: string;
      let mergedIntoBranch: string;
      if (already) {
        adoptedCommit = already.adoptedCommit;
        mergedIntoBranch = already.mergedIntoBranch;
      } else if (target.kind === "train") {
        const ctx = await resolveTrainAdoptContext(runtime, payload.projectId, target.train);
        const adoptRes = await runtime.integrationTrainService.adoptIntegrationTrainMerge({
          repoPath: ctx.repo.rootPath,
          repoId: ctx.repo.id,
          baseBranch: ctx.baseBranch,
          train: target.train,
          members: ctx.members,
          verificationSpec: ctx.spec,
          verificationRun: ctx.verificationRun,
          adoptionId: targetAdoptionId,
          commitMessage,
          signal: runtime.shutdownAbortController.signal,
        });
        adoptedCommit = adoptRes.adoptedCommit;
        mergedIntoBranch = adoptRes.mergedIntoBranch;
      } else {
        const adoptRes = await runtime.gitWorktree.adoptWorktreeBranch({
          adoptionId: targetAdoptionId,
          repoPath: target.repo.rootPath,
          repoId: target.repo.id,
          baseBranch: target.worktree.baseBranch,
          ...(target.worktree.baseRemoteRef
            ? { baseRemoteRef: target.worktree.baseRemoteRef }
            : {}),
          winnerBranch: target.worktree.branchName,
          ...(target.thread.latestCheckpointRef
            ? { winnerCheckpointRef: target.thread.latestCheckpointRef }
            : {}),
          worktreePath: target.worktree.worktreePath,
          commitMessage,
          verificationSpec: target.spec,
          verificationRun: target.verificationRun,
          signal: runtime.shutdownAbortController.signal,
        });
        adoptedCommit = adoptRes.adoptedCommit;
        mergedIntoBranch = adoptRes.mergedIntoBranch;
      }

      const latestDecision = runtime.commandQueue.getState().decisions[decision.id];
      const alreadyRecordedForRepo =
        latestDecision?.evidence?.adoptedCommitsByRepoId?.[target.repo.id] === adoptedCommit;
      if (!already || !alreadyRecordedForRepo) {
        await runtime.commandQueue.enqueue({
          source: "runtime",
          command: {
            type: "RecordCrossRepoRepoAdopted",
            projectId: payload.projectId,
            planId: plan.id,
            decisionId: decision.id,
            repoId: target.repo.id,
            threadIds,
            ...(target.kind === "train" ? { trainId: target.train.id } : {}),
            adoptedCommit,
            mergedIntoBranch,
          },
        });
      }
      await observeRepositoryLocalBase(
        runtime,
        payload.projectId,
        target.repo.id,
        mergedIntoBranch,
        adoptedCommit,
      );
    }

    const result = await runtime.commandQueue.enqueue({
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
        gitActionCompleted: true,
      },
    });
    return result;
  } finally {
    release();
  }
}
