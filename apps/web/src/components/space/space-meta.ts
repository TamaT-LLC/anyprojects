import {
  type ProjectThreadSummary,
  resolveSpaceAvatarSlot,
  SPACE_AVATAR_SLOTS,
  type SpaceFolderLockEntry,
  type UiLocale,
} from "@anyprojects/contracts";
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
type BaseSlot = (typeof SPACE_AVATAR_SLOTS)[number];
// モデル別の割当 ID はアセット取得専用。表示と配色には基本枠だけを使う。
export function resolveSpaceBaseAvatarSlot(slot: string, summary?: ProjectThreadSummary): BaseSlot {
  const base = SPACE_AVATAR_SLOTS.find((s) => s === slot);
  if (base) return base;
  const family =
    summary &&
    resolveSpaceAvatarSlot(summary.preferredEngine, summary.executionModel, summary.modelFamily);
  return SPACE_AVATAR_SLOTS.find((s) => s === family) ?? "openai";
}
export function formatSpaceSlotLabel(slot: BaseSlot, _locale: UiLocale) {
  return slots.get(slot) ?? "Codex";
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
