import type { ProjectThreadSummary, SpaceFolderLockEntry, UiLocale } from "@anyprojects/contracts";
export function deriveSpaceAgentState(
  t: ProjectThreadSummary,
  locks: Readonly<Record<string, SpaceFolderLockEntry>>,
  nowMs: number,
  until: Readonly<Record<string, number>> = {},
) {
  if (
    [
      t.pendingPermissionCount,
      t.pendingPrivilegedCount,
      t.pendingInteractiveCount,
      t.pendingElicitationCount,
    ].some((n) => (n ?? 0) > 0) ||
    t.status === "needs_input" ||
    t.status === "awaiting_permission"
  )
    return {
      state: "needs_human",
      motion: "hand_raise",
      tone: t.pendingPrivilegedCount ? "privileged" : "untrusted",
    } as const;
  if (t.interruptedByRestart || t.status === "failed" || t.status === "blocked")
    return { state: "error", motion: "idle", tone: "danger" } as const;
  if (Object.values(locks).some((l) => l.waitingThreadIds?.includes(t.id)))
    return { state: "waiting_lock", motion: "idle", tone: "privileged" } as const;
  if (t.status === "running" || t.status === "queued")
    return { state: "running", motion: "typing", tone: "accent" } as const;
  if (t.status === "completed" && nowMs < (until[t.id] ?? 0))
    return { state: "celebrating", motion: "celebrate", tone: "success" } as const;
  return { state: "idle", motion: "idle", tone: "neutral" } as const;
}
const labels = {
  needs_human: ["Needs input", "要対応"],
  error: ["Error", "エラー"],
  waiting_lock: ["Waiting for lock", "ロック待ち"],
  running: ["Running", "実行中"],
  celebrating: ["Completed", "完了"],
  idle: ["Idle", "待機中"],
} as const;
export function formatSpaceStateLabel(state: keyof typeof labels, locale: UiLocale) {
  return labels[state][locale === "ja" ? 1 : 0];
}
const slots = new Map(
  Object.entries({
    anthropic: "Claude",
    openai: "Codex",
    google: "Gemini",
    xai: "Grok",
    you: "YOU",
  }),
);
export function formatSpaceSlotLabel(slot: string, _locale: UiLocale) {
  return slots.get(slot) ?? slot;
}
export function formatSpaceRoleLabel(
  role: ProjectThreadSummary["role"] | "review" | "compare",
  locale: UiLocale,
) {
  return {
    worker: "Worker",
    coordinator: "Coordinator",
    chat: locale === "ja" ? "チャット" : "Chat",
    review: locale === "ja" ? "レビュー" : "Review",
    compare: "Compare",
  }[role];
}
