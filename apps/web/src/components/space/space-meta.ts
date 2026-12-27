import {
  type buildSpaceFloorViewModel,
  classifySpaceAttention,
  type ProjectThreadSummary,
  resolveSpaceAvatarSlot,
  SPACE_AVATAR_SLOTS,
  type SpaceFolderLockEntry,
  type UiLocale,
} from "@anyprojects/contracts";
import { Activity, Check, Circle, Clock, Hand, Pause, Shield, TriangleAlert } from "lucide";
import { locale as activeLocale, en, ja, type TranslationKey, t } from "../../i18n/index.js";
export function deriveSpaceAgentState(
  t: ProjectThreadSummary,
  locks: Readonly<Record<string, SpaceFolderLockEntry>>,
  nowMs: number,
  until: Readonly<Record<string, number>> = {},
) {
  const tier = classifySpaceAttention(t);
  if (tier === "needs_human" || t.status === "needs_input")
    return {
      state: "needs_human",
      motion: "hand_raise",
      tone: "privileged",
      isPrivileged: (t.pendingPrivilegedCount ?? 0) > 0,
    } as const;
  if (tier === "needs_review") return { state: "error", motion: "idle", tone: "danger" } as const;
  if (Object.values(locks).some((l) => l.waitingThreadIds?.includes(t.id)))
    return { state: "waiting_lock", motion: "idle", tone: "neutral" } as const;
  if (t.status === "running")
    return { state: "running", motion: "typing", tone: "accent" } as const;
  if (t.status === "completed" && nowMs < (until[t.id] ?? 0))
    return { state: "celebrating", motion: "celebrate", tone: "success" } as const;
  if (t.status === "queued") return { state: "queued", motion: "idle", tone: "neutral" } as const;
  if (t.status === "completed")
    return { state: "completed", motion: "idle", tone: "success" } as const;
  return { state: "idle", motion: "idle", tone: "neutral" } as const;
}

export const spaceText = (locale: UiLocale, key: Exclude<TranslationKey, `${string}{${string}`>) =>
  locale === activeLocale() ? t(key) : (locale === "ja" ? ja : en)[key];
const labels = {
  needs_human: "Needs input",
  error: "Error",
  waiting_lock: "Waiting for lock",
  running: "Running",
  queued: "Queued",
  celebrating: "Completed",
  completed: "Completed",
  idle: "Idle",
} as const;
export function formatSpaceStateLabel(state: keyof typeof labels, locale: UiLocale) {
  return spaceText(locale, labels[state]);
}
type State = ReturnType<typeof deriveSpaceAgentState>;
export function spaceIcon(s: State) {
  if (s.state === "needs_human" && s.isPrivileged) return Shield;
  return {
    needs_human: Hand,
    error: TriangleAlert,
    waiting_lock: Pause,
    running: Activity,
    queued: Clock,
    celebrating: Check,
    completed: Check,
    idle: Circle,
  }[s.state];
}
type Floor = ReturnType<typeof buildSpaceFloorViewModel>;
export function roomSeats(r: Floor["rooms"][number]) {
  return [
    ...[
      ...r.commandDesk,
      ...r.worktreeDesks,
      ...r.folderStudios.flatMap((s) => s.agents.map((a) => ({ ...a, index: s.index }))),
    ].flatMap((a) =>
      [a, ...a.reviewers].map((person) => ({
        threadId: person.threadId,
        deskSlot: "index" in a && typeof a.index === "number" ? a.index : -1,
      })),
    ),
    ...r.booths.flatMap((b) =>
      b.candidates.map((a) => ({ threadId: a.threadId, deskSlot: b.index ?? -1 })),
    ),
    ...r.shelved.map((a) => ({ threadId: a.threadId, deskSlot: 1_000_000 })),
  ];
}
export function buildSpaceAttentionQueue(
  floor: Floor,
  summaries: Readonly<Record<string, ProjectThreadSummary>>,
) {
  return floor.rooms
    .flatMap((r) =>
      roomSeats(r).flatMap(({ threadId, deskSlot }) => {
        const t = summaries[threadId];
        if (!t) return [];
        const tier = classifySpaceAttention(t);
        if (!tier) return [];
        return [
          {
            threadId,
            projectId: r.projectId,
            room: r.index,
            deskSlot,
            priority:
              tier === "needs_review"
                ? t.status === "needs_input"
                  ? 3
                  : 4
                : (t.pendingPrivilegedCount ?? 0) > 0
                  ? 0
                  : t.pendingPermissionCount > 0 || t.status === "awaiting_permission"
                    ? 1
                    : 2,
          },
        ];
      }),
    )
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        a.room - b.room ||
        a.deskSlot - b.deskSlot ||
        a.threadId.localeCompare(b.threadId),
    );
}
export function cycleAttention(
  queue: ReturnType<typeof buildSpaceAttentionQueue>,
  cursor: string | null,
  step: 1 | -1 = 1,
  previousIndex = 0,
) {
  if (!queue.length) return;
  const i = queue.findIndex((a) => a.threadId === cursor);
  const next = i >= 0 ? i + step : previousIndex + (step === 1 ? 0 : -1);
  return queue[(next + queue.length) % queue.length];
}
type Point = { x: number; z: number };
export type SpaceTarget = { projectId: string; threadId: string | null; arenaId?: string | null };
export type SpaceJump = SpaceTarget & { focusFloor?: boolean };
export function excludedForShortcuts(root: HTMLElement, target: EventTarget | null) {
  return (
    document.hidden ||
    root.closest("[inert],[hidden]") ||
    document.querySelector("dialog[open]") ||
    [target, document.activeElement].some(
      (el) =>
        el instanceof Element &&
        (el.closest(
          'input, textarea, select, [contenteditable="true"], [contenteditable=""], #ap-right, [role="listbox"], [role="menu"], [role="menubar"], [role="tablist"], [role="tab"], [role="radiogroup"], [role="slider"], [role="tree"]',
        ) ||
          (el.closest("#ap-left") && !el.closest("[data-space-nav]"))),
    )
  );
}
export function focusInitialFloor(el: HTMLElement) {
  if (
    typeof document !== "undefined" &&
    document.body &&
    document.activeElement === document.body &&
    !document.querySelector("dialog[open]")
  )
    el.focus({ preventScroll: true });
}
export function formatSpaceSummaryStateLabel(
  summary: ProjectThreadSummary | undefined,
  state: keyof typeof labels,
  locale: UiLocale,
) {
  if (state !== "error") return formatSpaceStateLabel(state, locale);
  if (summary?.status === "idle" && summary.interruptedByRestart)
    return spaceText(locale, "Interrupted");
  if (summary?.status === "blocked") return spaceText(locale, "Space blocked");
  if (summary?.status === "needs_input") return spaceText(locale, "Needs review");
  return spaceText(locale, "Error");
}
export function resolveSpaceProximity(
  prev: SpaceTarget | null,
  you: Point,
  people: readonly (Point & SpaceTarget & { scale: number })[],
  rooms: readonly (Point & { id: string })[],
): SpaceTarget | null {
  const distance = (a: Point) => Math.hypot(a.x - you.x, a.z - you.z);
  const current = people.find(
    (a) => a.threadId && a.threadId === prev?.threadId && distance(a) <= 3 * a.scale,
  );
  const nearest = people
    .filter((a) => a.threadId && distance(a) <= 2.6 * a.scale)
    .sort((a, b) => distance(a) - distance(b))[0];
  const agent =
    current && (!nearest || distance(nearest) + 0.35 > distance(current)) ? current : nearest;
  if (agent) return { threadId: agent.threadId, projectId: agent.projectId };
  const room =
    rooms.find((r) => Math.abs(r.x - you.x) <= 8.4 && Math.abs(r.z - you.z) <= 6.4) ??
    rooms.find((r) => r.id === prev?.projectId && distance(r) <= 14);
  return room ? { projectId: room.id, threadId: null } : null;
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
    chat: spaceText(locale, "Chat"),
    review: spaceText(locale, "Review"),
    compare: "Compare",
  }[role];
}
