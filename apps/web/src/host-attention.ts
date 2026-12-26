import type { DesktopHostEventKind, ProjectThreadSummary } from "@anyprojects/contracts";

export interface PendingItem {
  readonly id: string;
  readonly untrusted?: boolean;
}

export interface AttentionThread
  extends Pick<
    ProjectThreadSummary,
    | "id"
    | "projectId"
    | "title"
    | "role"
    | "status"
    | "updatedAt"
    | "pendingPermissionCount"
    | "pendingPrivilegedCount"
    | "pendingInteractiveCount"
    | "pendingElicitationCount"
    | "interruptedByRestart"
  > {
  readonly pending?: {
    readonly approval: readonly PendingItem[];
    readonly question: readonly PendingItem[];
  };
}
export interface AttentionState {
  readonly epoch: string;
  readonly threads: ReadonlyMap<string, AttentionThread>;
  readonly generations: ReadonlyMap<string, number>;
}
export interface AttentionSnapshot {
  readonly epoch: string;
  readonly threads: readonly AttentionThread[];
}
export interface AttentionChange {
  readonly thread: AttentionThread;
  readonly kind: DesktopHostEventKind;
  readonly eventId: string;
  readonly untrusted?: boolean;
}
export function terminalKind(t: AttentionThread) {
  if (t.status === "failed" || t.interruptedByRestart) return "failed";
  if (t.role === "worker" && t.status === "completed") return "completed";
  return null;
}

// 前回値は Solid の可変プロキシを共有せず、スナップショットの時点で固定する。
export function diffHostAttention(prev: AttentionState | null, next: AttentionSnapshot) {
  const changes: AttentionChange[] = [];
  const previous = prev?.epoch === next.epoch ? prev : null;
  const generations = new Map(previous?.generations);
  const threads = new Map<string, AttentionThread>();
  let pendingApprovals = 0;
  let pendingQuestions = 0;
  for (const thread of next.threads) {
    threads.set(thread.id, thread);
    const approvals = thread.pendingPermissionCount + (thread.pendingPrivilegedCount ?? 0);
    const questions = (thread.pendingElicitationCount ?? 0) + (thread.pendingInteractiveCount ?? 0);
    pendingApprovals += approvals;
    pendingQuestions += questions;
    if (!previous) continue;
    const old = previous.threads.get(thread.id);
    const observe = (kind: "approval" | "question", count: number, before: number) => {
      const pending = thread.pending?.[kind];
      if (pending) {
        // 詳細の初回取得では、件数だけで既に観測した待ちを再通知しない。
        if (!pending.length) return;
        const known = old?.pending?.[kind];
        const knownIds = known && new Set(known.map((item) => item.id));
        const added = knownIds
          ? pending.filter((item) => !knownIds.has(item.id))
          : pending.slice(before);
        for (const item of added) {
          changes.push({
            thread,
            kind,
            eventId: `${kind}:${item.id}`,
            ...(item.untrusted ? { untrusted: true } : {}),
          });
        }
        return;
      }
      if (count <= before) return;
      // 同一ターンの質問は updatedAt が不変。増加を観測した回数で区別する。
      const key = `${thread.id}:${kind}`;
      const generation = (generations.get(key) ?? 0) + 1;
      generations.set(key, generation);
      changes.push({
        thread,
        kind,
        eventId: `${next.epoch}:${key}:${thread.updatedAt}:${count}:${generation}`,
      });
    };
    observe(
      "approval",
      approvals,
      (old?.pendingPermissionCount ?? 0) + (old?.pendingPrivilegedCount ?? 0),
    );
    observe(
      "question",
      questions,
      (old?.pendingElicitationCount ?? 0) + (old?.pendingInteractiveCount ?? 0),
    );
    const kind = terminalKind(thread);
    if (kind && old && !terminalKind(old)) {
      changes.push({
        thread,
        kind,
        eventId: `${next.epoch}:${thread.id}:${kind}:${thread.updatedAt}:0`,
      });
    }
  }
  const state: AttentionState = { epoch: next.epoch, threads, generations };
  return { state, changes, pendingApprovals, pendingQuestions };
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
      thread.pendingPermissionCount + (thread.pendingPrivilegedCount ?? 0) > 0
        ? "approval"
        : thread.pendingElicitationCount || thread.pendingInteractiveCount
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
