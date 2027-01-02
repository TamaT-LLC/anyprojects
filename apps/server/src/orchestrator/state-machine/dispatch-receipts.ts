import {
  type GroupDispatchQuery,
  type IntakeRange,
  type IntakeReleaseGate,
  isHidden,
  MAX_GLOBAL_INTAKE_TARGETS,
  type RecordedGroupDispatch,
} from "@anyprojects/contracts";
import { OrchestratorError } from "../errors.js";
import type { OrchestratorState } from "./types.js";

function invalid(): never {
  throw new OrchestratorError("INVALID_STATE", "INVALID_INTAKE_DEPENDENCIES", {
    reason: "INVALID_INTAKE_DEPENDENCIES",
  });
}

export function hasReservationTerms(target: object | undefined) {
  return target && ("after" in target || "releaseGate" in target || "release_gate" in target);
}

export function rangeKey(range: IntakeRange) {
  return `${range.startOffset}:${range.endOffset}`;
}

// 参照の名前空間はこの一括配送の原文のみ。ID や他の発話の指定を黙って無視しない。
export function reservationTerms(
  target: object,
  repoGroupId: string,
  originMessageId: string,
): { after: IntakeRange[]; releaseGate: IntakeReleaseGate } {
  const fields = target as Record<string, unknown>;
  if (
    (fields.repoGroupId !== undefined && fields.repoGroupId !== repoGroupId) ||
    (fields.originMessageId !== undefined && fields.originMessageId !== originMessageId) ||
    (fields.releaseGate !== undefined && fields.release_gate !== undefined)
  )
    invalid();
  const gate = fields.releaseGate !== undefined ? fields.releaseGate : fields.release_gate;
  if (gate !== undefined && gate !== "landed" && gate !== "work_completed") invalid();
  const refs = fields.after === undefined ? [] : fields.after;
  if (!Array.isArray(refs) || refs.length > MAX_GLOBAL_INTAKE_TARGETS) invalid();
  const set = new Map<string, IntakeRange>();
  for (const ref of refs) {
    if (
      !ref ||
      typeof ref !== "object" ||
      Object.keys(ref).some(
        (k) => !["startOffset", "endOffset", "repoGroupId", "originMessageId"].includes(k),
      ) ||
      (ref.repoGroupId !== undefined && ref.repoGroupId !== repoGroupId) ||
      (ref.originMessageId !== undefined && ref.originMessageId !== originMessageId) ||
      !Number.isSafeInteger(ref.startOffset) ||
      !Number.isSafeInteger(ref.endOffset) ||
      ref.startOffset < 0 ||
      ref.endOffset <= ref.startOffset
    )
      invalid();
    set.set(rangeKey(ref), { startOffset: ref.startOffset, endOffset: ref.endOffset });
  }
  return {
    after: [...set.values()].sort(
      (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset,
    ),
    releaseGate: gate ?? "landed",
  };
}

export function validateDependencies(
  ranges: readonly { start: number; end: number; after: readonly IntakeRange[] }[],
) {
  const graph = new Map(ranges.map((r) => [`${r.start}:${r.end}`, r.after]));
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(key: string) {
    if (done.has(key)) return;
    const refs = graph.get(key);
    if (!refs || visiting.has(key)) invalid();
    visiting.add(key);
    for (const ref of refs) visit(rangeKey(ref));
    visiting.delete(key);
    done.add(key);
  }
  for (const key of graph.keys()) visit(key);
}

type Split = Extract<GroupDispatchQuery, { originKind: "group_coordinator" }>;

export function matchesAllocation(
  receipt: RecordedGroupDispatch,
  request: Split,
  projectId: (id: string) => string,
  retry = false,
) {
  const saved = receipt.allocation;
  const allocation = request.allocation;
  if (
    !saved ||
    !allocation ||
    allocation.sharedEndOffset !== saved.sharedEndOffset ||
    !Array.isArray(allocation.spans) ||
    allocation.spans.length !== saved.spans.length
  )
    return false;
  const spans = [...allocation.spans].sort((a, b) => a.startOffset - b.startOffset);
  return saved.spans.every((s, index) => {
    const r = spans[index];
    if (
      !r ||
      typeof r !== "object" ||
      r.startOffset !== s.startOffset ||
      r.endOffset !== s.endOffset ||
      r.projectId !== (s.createProject ? null : projectId(s.projectId))
    )
      return false;
    const terms = reservationTerms(r, request.repoGroupId, request.originMessageId);
    // v1 の MCP 再送は同じ永続メッセージの同一範囲を検証する。照会は旧送信ハッシュも要求する。
    const hash =
      s.wireBodySha256 ??
      (receipt.route === "create"
        ? receipt.createBodySha256
        : receipt.targets.find((t) => t.projectId === s.projectId)?.wireBodySha256);
    return (
      ((retry && s.wireBodySha256 === undefined) || (!!hash && r.wireBodySha256 === hash)) &&
      terms.releaseGate === s.releaseGate &&
      JSON.stringify(terms.after) === JSON.stringify(s.after)
    );
  });
}

// WS 専用。元の所属を確認する前に、照合エラーと未記録を区別しない。
export function lookupGroupDispatch(state: OrchestratorState, request: GroupDispatchQuery) {
  const receipt = Object.hasOwn(state.groupDispatchReceipts, request.dispatchId)
    ? state.groupDispatchReceipts[request.dispatchId]
    : undefined;
  if (!receipt) return null;
  const group = state.repoGroups[receipt.repoGroupId];
  if (
    !group ||
    isHidden(group) ||
    !receipt.deliveries.every((d) => {
      const p = state.projects[d.projectId];
      const t = state.threads[d.coordinatorThreadId];
      return (
        p &&
        !isHidden(p) &&
        p.repoGroupId === group.id &&
        t?.role === "coordinator" &&
        t.status !== "archived" &&
        !isHidden(t) &&
        t.projectId === p.id
      );
    })
  )
    return null;
  if (
    request.repoGroupId !== receipt.repoGroupId ||
    request.route !== receipt.route ||
    request.originKind !== receipt.originKind ||
    request.originMessageId !== receipt.originMessageId
  )
    return "DISPATCH_ID_CONFLICT";
  if (request.originKind === "group_coordinator") {
    try {
      if (
        "targets" in request ||
        "createBodySha256" in request ||
        !matchesAllocation(receipt, request, (id) => id)
      )
        return "DISPATCH_ID_CONFLICT";
    } catch (error) {
      if (error instanceof OrchestratorError) return "DISPATCH_ID_CONFLICT";
      throw error;
    }
  } else {
    if (
      "allocation" in request ||
      request.createBodySha256 !== receipt.createBodySha256 ||
      !Array.isArray(request.targets) ||
      request.targets.length !== receipt.targets.length
    )
      return "DISPATCH_ID_CONFLICT";
    const targets = [...request.targets].sort((a, b) => (a.projectId < b.projectId ? -1 : 1));
    if (
      !receipt.targets.every(
        (s, i) =>
          s.projectId === targets[i]?.projectId &&
          s.wireBodySha256 === targets[i]?.wireBodySha256 &&
          !hasReservationTerms(targets[i]),
      )
    )
      return "DISPATCH_ID_CONFLICT";
  }
  return receipt.deliveries;
}
