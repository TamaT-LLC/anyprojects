import {
  ALL_ROUTING_SLOTS,
  DEFAULT_VERIFICATION_COMMAND_STAGES,
  type ExecutionPlanNode,
  type ExecutionPlanNodeInput,
  type ExecutionPlanTemplate,
  MAX_PLAN_DEPTH,
  MAX_PLAN_NODES,
  MAX_SYNTHESIZED_AUDITS,
  MAX_TOTAL_PLAN_NODES,
  type PlanNodeStage,
  type ProjectRepository,
  type RepositoryVerificationSpec,
  type RoutingSlot,
} from "@anyprojects/contracts";
import { normalizeScopeHints, scopeHintsIntersect } from "./scope-hints.js";

export type PlanValidationErrorCode =
  | "PLAN_SCOPE_OVERLAP"
  | "PLAN_REQUIRES_VERIFIABLE_REPO"
  | "CONTRACT_STAGE_REQUIRES_VERIFICATION_COMMAND"
  | "MULTI_PARENT_DEPENDENCY_UNSUPPORTED_IN_V1"
  | "CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1"
  | "PLAN_NODE_LIMIT_EXCEEDED"
  | "PLAN_DEPTH_EXCEEDED"
  | "PLAN_CYCLE_DETECTED"
  | "INVALID_PLAN_SPEC";

export interface ValidateExecutionPlanSpecInput {
  readonly projectId: string;
  readonly planId: string;
  readonly template?: ExecutionPlanTemplate;
  readonly planVersion?: 1 | 2;
  readonly nodes: readonly ExecutionPlanNodeInput[];
  readonly allowedRepoIds?: readonly string[];
  readonly repositories: Readonly<Record<string, ProjectRepository>>;
  readonly verificationSpecs: Readonly<Record<string, RepositoryVerificationSpec>>;
  readonly primaryRepoId?: string | null;
}

export type ValidateExecutionPlanSpecResult =
  | {
      readonly ok: true;
      readonly planVersion: 1 | 2;
      readonly template: ExecutionPlanTemplate;
      readonly nodes: readonly ExecutionPlanNode[];
      readonly allowedRepoIds: readonly string[];
      readonly allowedVerificationSpecHashes: Readonly<Record<string, string>>;
      readonly maxDepth: number;
    }
  | {
      readonly ok: false;
      readonly code: PlanValidationErrorCode;
      readonly message: string;
    };

const VALID_STAGES = new Set<PlanNodeStage>(["contract", "implement", "audit"]);
const VALID_TEMPLATES = new Set<ExecutionPlanTemplate>([
  "custom",
  "parallel_implement",
  "contract_separated",
]);
const VALID_SLOTS = new Set<string>(ALL_ROUTING_SLOTS);

export function isValidPlanReview(
  stage: string,
  value: unknown,
): value is { readonly maxRounds?: number } {
  if (stage !== "implement" || !value || typeof value !== "object" || Array.isArray(value))
    return false;
  if (Object.keys(value).some((key) => key !== "maxRounds")) return false;
  if (!("maxRounds" in value)) return true;
  const rounds = value.maxRounds;
  return typeof rounds === "number" && Number.isInteger(rounds) && rounds >= 1 && rounds <= 3;
}

function fail(code: PlanValidationErrorCode, message: string): ValidateExecutionPlanSpecResult {
  return { ok: false, code, message };
}

function dedupeStrings(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function hasContractVerificationCommand(spec: RepositoryVerificationSpec): boolean {
  return spec.commands.some((cmd) => {
    const stages =
      cmd.stages && cmd.stages.length > 0 ? cmd.stages : DEFAULT_VERIFICATION_COMMAND_STAGES;
    return stages.includes("contract");
  });
}

/**
 * Pure static ExecutionPlan validator enforcing docs/05 §5.1 (v1) and AC-801/AC-802 (v2):
 * - Every node targets a connected Git repo with configured VerificationSpec (`commands.length > 0`).
 * - Any `contract` node requires >= 1 VerificationCommandSpec targeting `"contract"`.
 * - `1 <= nodes.length <= MAX_PLAN_NODES (8)`, unique `nodeId`, acyclic DAG, `depth <= MAX_PLAN_DEPTH (3)`.
 * - `audit` nodes are terminal and depend only on `implement` nodes.
 * - v1 rejects `dependsOn.length > 1` and cross-repo dependencies / multiple repos.
 * - v2 permits multi-parent same-repo `implement -> audit` fan-in (AC-801) and cross-repo `contract -> implement` (AC-802).
 */
export function validateExecutionPlanSpec(
  input: ValidateExecutionPlanSpecInput,
): ValidateExecutionPlanSpecResult {
  const planVersion: 1 | 2 = input.planVersion === 2 ? 2 : 1;
  if (input.planVersion !== undefined && input.planVersion !== 1 && input.planVersion !== 2) {
    return fail("INVALID_PLAN_SPEC", `Unsupported planVersion "${String(input.planVersion)}".`);
  }

  const template: ExecutionPlanTemplate = input.template ?? "custom";
  if (!VALID_TEMPLATES.has(template)) {
    return fail("INVALID_PLAN_SPEC", `Unsupported execution plan template "${String(template)}".`);
  }

  if (input.nodes.length === 0) {
    return fail("PLAN_NODE_LIMIT_EXCEEDED", "Execution plan must contain at least 1 node.");
  }
  if (input.nodes.length > MAX_PLAN_NODES) {
    return fail(
      "PLAN_NODE_LIMIT_EXCEEDED",
      `Execution plan node count (${input.nodes.length}) exceeds MAX_PLAN_NODES (${MAX_PLAN_NODES}).`,
    );
  }

  const seenNodeIds = new Set<string>();
  const resolvedNodes: Array<{
    readonly raw: ExecutionPlanNodeInput;
    readonly nodeId: string;
    readonly repoId: string;
    readonly dependsOn: readonly string[];
    readonly scopeHints: readonly string[];
    readonly requestedSlot: RoutingSlot | null;
  }> = [];

  const allowedRepoSetFromArg =
    input.allowedRepoIds !== undefined ? new Set(dedupeStrings(input.allowedRepoIds)) : null;

  if (allowedRepoSetFromArg !== null) {
    if (allowedRepoSetFromArg.size === 0) {
      return fail(
        "PLAN_REQUIRES_VERIFIABLE_REPO",
        "allowedRepoIds must contain at least one connected verifiable Git repository.",
      );
    }
    for (const allowedRepoId of allowedRepoSetFromArg) {
      const repo = input.repositories[allowedRepoId];
      if (repo?.kind === "folder" && repo.projectId === input.projectId)
        return fail(
          "PLAN_REQUIRES_VERIFIABLE_REPO",
          "Local folders have no Git worktree. Choose a Git repository.",
        );
      if (!repo || repo.projectId !== input.projectId) {
        return fail(
          "PLAN_REQUIRES_VERIFIABLE_REPO",
          `Repository "${allowedRepoId}" is not connected to project ${input.projectId}.`,
        );
      }
      const spec = input.verificationSpecs[allowedRepoId];
      if (!spec || spec.commands.length === 0) {
        return fail(
          "PLAN_REQUIRES_VERIFIABLE_REPO",
          `Repository "${allowedRepoId}" has no configured VerificationSpec commands.`,
        );
      }
    }
  }

  const usedRepoIds = new Set<string>();
  const specHashes: Record<string, string> = {};

  // オーサーの入力と合成ノードを区別し、深さ・依存関係は展開後の DAG で検査する。
  const synthesized = new Map<string, { parent: string; rounds: number }>();
  const expanded = [...input.nodes];
  for (const node of input.nodes) {
    if (node.review == null) continue;
    if (!isValidPlanReview(node.stage, node.review) || typeof node.nodeId !== "string") {
      return fail(
        "INVALID_PLAN_SPEC",
        "Only implement nodes support review with maxRounds from 1 to 3.",
      );
    }
    const parent = node.nodeId.trim();
    if (
      input.nodes.some(
        (other) =>
          other.stage === "audit" &&
          other.dependsOn?.length === 1 &&
          typeof other.dependsOn[0] === "string" &&
          other.dependsOn[0].trim() === parent,
      )
    ) {
      return fail("INVALID_PLAN_SPEC", `Duplicate audit for "${parent}".`);
    }
    const nodeId = `${parent}__audit`;
    synthesized.set(nodeId, { parent, rounds: node.review.maxRounds ?? 2 });
    expanded.push({
      nodeId,
      stage: "audit",
      title: `Review · ${node.title}`,
      prompt: `Independently review the verified changes for "${parent}" against this task:\n${node.prompt}\nUse submit_review to approve or request changes with specific findings.`,
      ...(node.repoId !== undefined ? { repoId: node.repoId } : {}),
      dependsOn: [parent],
      requestedSlot: "review",
    });
  }
  if (synthesized.size > MAX_SYNTHESIZED_AUDITS) {
    return fail(
      "PLAN_NODE_LIMIT_EXCEEDED",
      `A plan can generate at most ${MAX_SYNTHESIZED_AUDITS} audits.`,
    );
  }
  if (expanded.length > MAX_TOTAL_PLAN_NODES) {
    return fail("PLAN_NODE_LIMIT_EXCEEDED", `Expanded plan exceeds ${MAX_TOTAL_PLAN_NODES} nodes.`);
  }
  for (const rawNode of expanded) {
    const nodeId = typeof rawNode.nodeId === "string" ? rawNode.nodeId.trim() : "";
    if (nodeId.length === 0) {
      return fail("INVALID_PLAN_SPEC", "Every plan node must have a non-empty nodeId.");
    }
    if (seenNodeIds.has(nodeId)) {
      return fail("INVALID_PLAN_SPEC", `Duplicate plan nodeId "${nodeId}".`);
    }
    seenNodeIds.add(nodeId);

    if (!VALID_STAGES.has(rawNode.stage)) {
      return fail(
        "INVALID_PLAN_SPEC",
        `Node "${nodeId}" has invalid stage "${String(rawNode.stage)}".`,
      );
    }
    if (typeof rawNode.title !== "string" || rawNode.title.trim().length === 0) {
      return fail("INVALID_PLAN_SPEC", `Node "${nodeId}" must have a non-empty title.`);
    }
    if (typeof rawNode.prompt !== "string" || rawNode.prompt.trim().length === 0) {
      return fail("INVALID_PLAN_SPEC", `Node "${nodeId}" must have a non-empty prompt.`);
    }

    if (
      rawNode.requestedSlot !== undefined &&
      rawNode.requestedSlot !== null &&
      !VALID_SLOTS.has(rawNode.requestedSlot)
    ) {
      return fail(
        "INVALID_PLAN_SPEC",
        `Node "${nodeId}" has invalid requestedSlot "${String(rawNode.requestedSlot)}".`,
      );
    }

    if (
      rawNode.proofMode !== undefined &&
      rawNode.proofMode !== "standard" &&
      rawNode.proofMode !== "red_green"
    ) {
      return fail(
        "INVALID_PLAN_SPEC",
        `Node "${nodeId}" has invalid proofMode "${String(rawNode.proofMode)}".`,
      );
    }

    let resolvedRepoId: string | null;
    if (rawNode.repoId === null) {
      resolvedRepoId = null;
    } else if (rawNode.repoId === undefined) {
      resolvedRepoId = input.primaryRepoId ?? null;
    } else {
      const trimmedRepo = rawNode.repoId.trim();
      resolvedRepoId = trimmedRepo.length > 0 ? trimmedRepo : null;
    }

    if (!resolvedRepoId) {
      return fail(
        "PLAN_REQUIRES_VERIFIABLE_REPO",
        `Node "${nodeId}" targets a non-Git workspace; ExecutionPlan requires a verifiable Git repository.`,
      );
    }

    const repo = input.repositories[resolvedRepoId];
    if (repo?.kind === "folder" && repo.projectId === input.projectId)
      return fail(
        "PLAN_REQUIRES_VERIFIABLE_REPO",
        "Local folders have no Git worktree. Choose a Git repository.",
      );
    if (!repo || repo.projectId !== input.projectId) {
      return fail(
        "PLAN_REQUIRES_VERIFIABLE_REPO",
        `Node "${nodeId}" references disconnected repository "${resolvedRepoId}".`,
      );
    }
    const spec = input.verificationSpecs[resolvedRepoId];
    if (!spec || spec.commands.length === 0) {
      return fail(
        "PLAN_REQUIRES_VERIFIABLE_REPO",
        `Repository "${resolvedRepoId}" for node "${nodeId}" has no configured VerificationSpec commands.`,
      );
    }

    if (allowedRepoSetFromArg !== null && !allowedRepoSetFromArg.has(resolvedRepoId)) {
      return fail(
        "INVALID_PLAN_SPEC",
        `Node "${nodeId}" repository "${resolvedRepoId}" is outside allowedRepoIds.`,
      );
    }

    if (rawNode.stage === "contract" && !hasContractVerificationCommand(spec)) {
      return fail(
        "CONTRACT_STAGE_REQUIRES_VERIFICATION_COMMAND",
        `Node "${nodeId}" uses stage "contract", but repository "${resolvedRepoId}" has no VerificationCommandSpec with stages including "contract".`,
      );
    }

    const rawDeps = rawNode.dependsOn ?? [];
    const seenDeps = new Set<string>();
    const deps: string[] = [];
    for (const dep of rawDeps) {
      const trimmedDep = typeof dep === "string" ? dep.trim() : "";
      if (trimmedDep.length === 0) {
        return fail("INVALID_PLAN_SPEC", `Node "${nodeId}" contains an empty dependency ID.`);
      }
      if (trimmedDep === nodeId) {
        return fail("PLAN_CYCLE_DETECTED", `Node "${nodeId}" cannot depend on itself.`);
      }
      if (seenDeps.has(trimmedDep)) {
        return fail(
          "INVALID_PLAN_SPEC",
          `Node "${nodeId}" lists duplicate dependency "${trimmedDep}".`,
        );
      }
      seenDeps.add(trimmedDep);
      deps.push(trimmedDep);
    }

    if (planVersion !== 2 && deps.length > 1) {
      return fail(
        "MULTI_PARENT_DEPENDENCY_UNSUPPORTED_IN_V1",
        `Node "${nodeId}" has ${deps.length} dependencies; planVersion 1 supports at most 1 parent dependency.`,
      );
    }

    usedRepoIds.add(resolvedRepoId);
    specHashes[resolvedRepoId] = spec.specHash;

    const requestedSlot: RoutingSlot | null =
      rawNode.requestedSlot !== undefined
        ? rawNode.requestedSlot
        : rawNode.stage === "audit"
          ? "review"
          : null;

    const scopeHints = normalizeScopeHints(rawNode.scopeHints ?? []);
    if (!scopeHints)
      return fail(
        "INVALID_PLAN_SPEC",
        `Invalid scopeHints for "${nodeId}" (no traversal or controls, up to 16 patterns of 256 characters and 24 segments each).`,
      );
    resolvedNodes.push({
      raw: rawNode,
      nodeId,
      repoId: resolvedRepoId,
      dependsOn: deps,
      scopeHints,
      requestedSlot,
    });
  }

  if (planVersion !== 2 && usedRepoIds.size > 1) {
    return fail(
      "CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1",
      `planVersion 1 requires all nodes in a plan to share a single repository (found ${usedRepoIds.size}).`,
    );
  }

  const nodeMap = new Map(resolvedNodes.map((n) => [n.nodeId, n]));

  // Validate dependency references, stage constraints, and v1/v2 repo rules
  for (const node of resolvedNodes) {
    for (const depId of node.dependsOn) {
      const parent = nodeMap.get(depId);
      if (!parent) {
        return fail(
          "INVALID_PLAN_SPEC",
          `Node "${node.nodeId}" depends on unknown node "${depId}".`,
        );
      }
      if (parent.raw.stage === "audit") {
        return fail(
          "INVALID_PLAN_SPEC",
          `Audit node "${parent.nodeId}" must be terminal; node "${node.nodeId}" cannot depend on it.`,
        );
      }
      if (planVersion !== 2 && parent.repoId !== node.repoId) {
        return fail(
          "CROSS_REPO_DEPENDENCY_UNSUPPORTED_IN_V1",
          `Cross-repo dependency "${parent.nodeId}" (${parent.repoId}) -> "${node.nodeId}" (${node.repoId}) requires planVersion 2.`,
        );
      }
      if (planVersion === 2 && parent.repoId !== node.repoId) {
        if (parent.raw.stage !== "contract" || node.raw.stage !== "implement") {
          return fail(
            "INVALID_PLAN_SPEC",
            `Cross-repo dependency "${parent.nodeId}" -> "${node.nodeId}" is only allowed from contract to implement.`,
          );
        }
      }
    }

    if (node.raw.stage === "audit") {
      if (node.dependsOn.length === 0) {
        return fail(
          "INVALID_PLAN_SPEC",
          `Audit node "${node.nodeId}" must depend on at least one implement node.`,
        );
      }
      for (const depId of node.dependsOn) {
        const parent = nodeMap.get(depId);
        if (parent?.raw.stage !== "implement") {
          return fail(
            "INVALID_PLAN_SPEC",
            `Audit node "${node.nodeId}" may depend only on implement nodes (found "${parent?.raw.stage ?? "unknown"}").`,
          );
        }
        if (node.dependsOn.length > 1 && parent.repoId !== node.repoId) {
          return fail(
            "INVALID_PLAN_SPEC",
            `Multi-parent audit fan-in node "${node.nodeId}" requires all parent implement nodes to be in the same repository.`,
          );
        }
      }
    } else if (node.raw.stage === "contract") {
      for (const depId of node.dependsOn) {
        const parent = nodeMap.get(depId);
        if (parent && parent.raw.stage !== "contract") {
          return fail(
            "INVALID_PLAN_SPEC",
            `Contract node "${node.nodeId}" cannot depend on ${parent.raw.stage} node "${parent.nodeId}".`,
          );
        }
      }
    } else if (planVersion === 2 && node.dependsOn.length > 1) {
      return fail(
        "INVALID_PLAN_SPEC",
        `Multi-parent dependencies in planVersion 2 are restricted to terminal audit fan-in nodes (node "${node.nodeId}" has stage "${node.raw.stage}").`,
      );
    }
  }

  if (usedRepoIds.size > 1) {
    let totalImplementCount = 0;
    for (const repoId of usedRepoIds) {
      const repoImplNodes = resolvedNodes.filter(
        (n) => n.repoId === repoId && n.raw.stage === "implement",
      );
      totalImplementCount += repoImplNodes.length;
      if (repoImplNodes.length > 1) {
        const repoImplIds = repoImplNodes.map((n) => n.nodeId);
        const hasCoveringFanInAudit = resolvedNodes.some(
          (n) =>
            n.repoId === repoId &&
            n.raw.stage === "audit" &&
            n.dependsOn.length > 1 &&
            repoImplIds.every((id) => n.dependsOn.includes(id)),
        );
        if (!hasCoveringFanInAudit) {
          return fail(
            "INVALID_PLAN_SPEC",
            `Repository "${repoId}" has ${repoImplNodes.length} implement nodes in a cross-repo plan and requires a fan-in audit node depending on all of them.`,
          );
        }
      }
    }
    if (totalImplementCount === 0) {
      return fail(
        "INVALID_PLAN_SPEC",
        "Cross-repo plans must contain at least one implement node.",
      );
    }
  }

  // Topological sort (Kahn) for cycle detection & max depth <= MAX_PLAN_DEPTH (3)
  const inDegree = new Map<string, number>();
  const childrenById = new Map<string, string[]>();
  for (const node of resolvedNodes) {
    inDegree.set(node.nodeId, node.dependsOn.length);
    childrenById.set(node.nodeId, []);
  }
  for (const node of resolvedNodes) {
    for (const depId of node.dependsOn) {
      childrenById.get(depId)?.push(node.nodeId);
    }
  }

  const queue: string[] = [];
  const depthById = new Map<string, number>();
  for (const node of resolvedNodes) {
    if (node.dependsOn.length === 0) {
      queue.push(node.nodeId);
      depthById.set(node.nodeId, 1);
    }
  }

  const ancestors = new Map<string, Set<string>>();
  let visitedCount = 0;
  let maxDepth = 0;
  while (queue.length > 0) {
    const currentId = queue.shift() as string;
    visitedCount += 1;
    const currentDepth = depthById.get(currentId) ?? 1;
    if (currentDepth > maxDepth) {
      maxDepth = currentDepth;
    }
    for (const childId of childrenById.get(currentId) ?? []) {
      const inherited = ancestors.get(childId) ?? new Set<string>();
      inherited.add(currentId);
      for (const id of ancestors.get(currentId) ?? []) inherited.add(id);
      ancestors.set(childId, inherited);
      const nextDepth = currentDepth + 1;
      const existingDepth = depthById.get(childId) ?? 0;
      if (nextDepth > existingDepth) {
        depthById.set(childId, nextDepth);
      }
      const nextIn = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, nextIn);
      if (nextIn === 0) {
        queue.push(childId);
      }
    }
  }

  if (visitedCount !== resolvedNodes.length) {
    return fail("PLAN_CYCLE_DETECTED", "Execution plan contains a dependency cycle.");
  }

  if (maxDepth > MAX_PLAN_DEPTH) {
    return fail(
      "PLAN_DEPTH_EXCEEDED",
      `Execution plan dependency depth (${maxDepth}) exceeds MAX_PLAN_DEPTH (${MAX_PLAN_DEPTH}).`,
    );
  }

  for (const repoId of usedRepoIds) {
    const shards = resolvedNodes.filter((n) => n.repoId === repoId && n.raw.stage === "implement");
    if (!shards.some((n) => n.raw.review != null)) continue;
    const coveringFanIn = resolvedNodes.some(
      (n) =>
        n.repoId === repoId &&
        n.raw.stage === "audit" &&
        n.dependsOn.length > 1 &&
        shards.every((shard) => n.dependsOn.includes(shard.nodeId)),
    );
    const unreviewed = shards.find((n) => n.raw.review == null);
    if (unreviewed && !coveringFanIn)
      return fail(
        "INVALID_PLAN_SPEC",
        `All implement nodes in repository "${repoId}" require review without a covering fan-in audit (missing on "${unreviewed.nodeId}").`,
      );
    for (const [i, a] of shards.entries()) {
      for (const b of shards.slice(i + 1)) {
        if (ancestors.get(a.nodeId)?.has(b.nodeId) || ancestors.get(b.nodeId)?.has(a.nodeId))
          continue;
        if ((a.raw.review || b.raw.review) && (!a.scopeHints.length || !b.scopeHints.length))
          return fail(
            "INVALID_PLAN_SPEC",
            `Parallel implement nodes "${a.nodeId}" and "${b.nodeId}" require non-empty scopeHints.`,
          );
        for (const left of a.scopeHints) {
          for (const right of b.scopeHints) {
            if (scopeHintsIntersect(left, right))
              return fail(
                "PLAN_SCOPE_OVERLAP",
                `"${a.nodeId}" (${left}) overlaps "${b.nodeId}" (${right}).`,
              );
          }
        }
      }
    }
  }

  const allowedRepoIds =
    allowedRepoSetFromArg !== null ? Array.from(allowedRepoSetFromArg) : Array.from(usedRepoIds);
  for (const rid of allowedRepoIds) {
    const spec = input.verificationSpecs[rid];
    if (spec) {
      specHashes[rid] = spec.specHash;
    }
  }

  const normalizedNodes: ExecutionPlanNode[] = resolvedNodes.map((item) => {
    const hasSameRepoContractParent =
      item.raw.stage === "implement" &&
      item.dependsOn.some((depId) => {
        const parent = nodeMap.get(depId);
        return parent?.raw.stage === "contract" && parent.repoId === item.repoId;
      });
    const lockUpstreamTests =
      item.raw.lockUpstreamTests !== undefined
        ? Boolean(item.raw.lockUpstreamTests)
        : template === "contract_separated" && hasSameRepoContractParent;
    const review = synthesized.get(item.nodeId);
    const reproCommandIds = dedupeStrings(item.raw.reproCommandIds);
    return {
      planId: input.planId,
      nodeId: item.nodeId,
      stage: item.raw.stage,
      title: item.raw.title.trim(),
      prompt: item.raw.prompt,
      repoId: item.repoId,
      dependsOn: item.dependsOn,
      scopeHints: item.scopeHints,
      lockUpstreamTests,
      lockedTestPaths: [],
      requestedSlot: item.requestedSlot,
      assignedThreadId: null,
      status: "pending",
      verifiedRunId: null,
      ...(review
        ? {
            synthesizedForNodeId: review.parent,
            maxReviewRounds: review.rounds,
            reviewRepairRemaining: review.rounds,
            rejectedHeadTreeHashes: [],
          }
        : {}),
      ...(item.raw.proofMode !== undefined ? { proofMode: item.raw.proofMode } : {}),
      ...(reproCommandIds.length > 0 ? { reproCommandIds } : {}),
    };
  });

  return {
    ok: true,
    planVersion,
    template,
    nodes: normalizedNodes,
    allowedRepoIds,
    allowedVerificationSpecHashes: specHashes,
    maxDepth,
  };
}

export function getDistinctPlanRepoIds(nodes: readonly ExecutionPlanNode[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const node of nodes) {
    if (node.status === "cancelled") {
      continue;
    }
    if (!seen.has(node.repoId)) {
      seen.add(node.repoId);
      out.push(node.repoId);
    }
  }
  return out;
}

export function isMultiRepoExecutionPlan(nodes: readonly ExecutionPlanNode[]): boolean {
  return getDistinctPlanRepoIds(nodes).length > 1;
}

export function areAllActivePlanNodesVerified(nodes: readonly ExecutionPlanNode[]): boolean {
  let activeCount = 0;
  for (const node of nodes) {
    if (node.status === "cancelled") {
      continue;
    }
    activeCount += 1;
    if (node.status !== "verified") {
      return false;
    }
  }
  return activeCount > 0;
}

export function isAutoIntegrationPlan(nodes: readonly ExecutionPlanNode[]): boolean {
  const active = nodes.filter((n) => n.status !== "cancelled");
  const shards = active.filter((n) => n.stage === "implement");
  return (
    !isMultiRepoExecutionPlan(active) &&
    shards.length >= 2 &&
    shards.every((shard) =>
      active.some((n) => n.stage === "audit" && n.synthesizedForNodeId === shard.nodeId),
    ) &&
    !active.some((n) => n.stage === "audit" && n.dependsOn.length > 1)
  );
}
