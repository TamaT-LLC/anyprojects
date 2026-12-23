import type { DesktopHostEventKind, ProjectThreadSummary } from "@anyprojects/contracts";

export type AttentionThread = Pick<
  ProjectThreadSummary,
  | "id"
  | "projectId"
  | "title"
  | "role"
  | "status"
  | "updatedAt"
  | "pendingPermissionCount"
  | "pendingElicitationCount"
  | "interruptedByRestart"
>;
export interface AttentionSnapshot {
  readonly epoch: string;
  readonly threads: readonly AttentionThread[];
}
export interface AttentionChange {
  readonly thread: AttentionThread;
  readonly kind: DesktopHostEventKind;
  readonly eventId: string;
}
export function terminalKind(t: AttentionThread) {
  if (t.status === "failed" || t.interruptedByRestart) return "failed";
  if (t.role === "worker" && t.status === "completed") return "completed";
  return null;
}

// 前回値は Solid の可変プロキシを共有せず、スナップショットの時点で固定する。
export function diffHostAttention(prev: AttentionSnapshot | null, next: AttentionSnapshot) {
  const changes: AttentionChange[] = [];
  const baseline = prev?.epoch !== next.epoch;
  const previous = new Map(prev?.threads.map((t) => [t.id, t]));
  let pendingApprovals = 0;
  let pendingQuestions = 0;
  for (const thread of next.threads) {
    const approvals = thread.pendingPermissionCount;
    const questions = thread.pendingElicitationCount ?? 0;
    pendingApprovals += approvals;
    pendingQuestions += questions;
    if (baseline) continue;
    const old = previous.get(thread.id);
    const emit = (kind: DesktopHostEventKind, count = 0) => {
      changes.push({
        thread,
        kind,
        eventId: `${next.epoch}:${thread.id}:${kind}:${thread.updatedAt}:${count}`,
      });
    };
    if (approvals > (old?.pendingPermissionCount ?? 0)) emit("approval", approvals);
    if (questions > (old?.pendingElicitationCount ?? 0)) emit("question", questions);
    const kind = terminalKind(thread);
    if (kind && (!old || terminalKind(old) !== kind)) emit(kind);
  }
  return { changes, pendingApprovals, pendingQuestions };
}

export type AttentionKind = DesktopHostEventKind | "needs_input" | "blocked";
const order: Record<AttentionKind, number> = {
  approval: 0,
  question: 1,
  failed: 2,
  completed: 3,
  needs_input: 4,
  blocked: 5,
};
export function attentionItems(threads: readonly AttentionThread[], unread: ReadonlySet<string>) {
  const items: { kind: AttentionKind; thread: AttentionThread }[] = [];
  for (const thread of threads) {
    const terminal = terminalKind(thread);
    const kind =
      thread.pendingPermissionCount > 0
        ? "approval"
        : thread.pendingElicitationCount
          ? "question"
          : terminal && unread.has(thread.id)
            ? terminal
            : thread.status === "needs_input" || thread.status === "blocked"
              ? thread.status
              : null;
    if (kind) items.push({ thread, kind });
  }
  return items.sort(
    (a, b) => order[a.kind] - order[b.kind] || b.thread.updatedAt - a.thread.updatedAt,
  );
}
