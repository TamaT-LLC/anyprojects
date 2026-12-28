import type { ThreadRole, Turn } from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { WorkspaceStoreState } from "./store.js";

export interface Reply {
  at: number;
  turnId: string | null;
}
interface Reads {
  baselineAt: number;
  readByThread: Record<string, Reply>;
}
export function eligible(role: ThreadRole, turn: Pick<Turn, "triggerKind" | "disposition">) {
  return (
    role === "chat" ||
    (role === "coordinator" && turn.disposition !== "silent") ||
    (role === "worker" && turn.triggerKind === "user")
  );
}
export function isUnread(reads: Reads, id: string, r: Reply) {
  const prev = reads.readByThread[id];
  return r.at > (prev?.at ?? reads.baselineAt) && (!prev?.turnId || r.turnId !== prev.turnId);
}
export function remember(reads: Reads, id: string, r: Reply): Reads {
  const entries = Object.entries(reads.readByThread)
    .filter(([key]) => key !== id)
    .slice(-499);
  return { ...reads, readByThread: { ...Object.fromEntries(entries), [id]: r } };
}
function save(key: string, reads: Reads) {
  try {
    localStorage.setItem(key, JSON.stringify(reads));
  } catch {
    /* 保存不可でもメモリで継続 */
  }
}
export function initialize(key: string, replies: Iterable<Reply>, now = Date.now()): Reads {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (
      Number.isFinite(saved?.baselineAt) &&
      saved.readByThread &&
      typeof saved.readByThread === "object" &&
      Object.values(saved.readByThread as Record<string, Reply>).every((r) =>
        Number.isFinite(r?.at),
      )
    )
      return saved;
  } catch {
    /* 初回と同じ扱い */
  }
  for (const r of replies) now = Math.max(now, r.at);
  const reads = { baselineAt: now, readByThread: {} };
  save(key, reads);
  return reads;
}
export function canRead(focused: boolean, visible: boolean, covered: boolean, away: boolean) {
  return focused && visible && !covered && !away;
}
export function createUnreadReplies(state: WorkspaceStoreState, host: () => string | null) {
  const latest = createMemo(() => {
    const result = new Map<string, Reply>();
    for (const s of Object.values(state.threadSummaries)) {
      if (
        s.status === "archived" ||
        s.id.startsWith("triage:") ||
        (s.library && s.library.status !== "active")
      )
        continue;
      if (s.latestReplyAt != null)
        result.set(s.id, { at: s.latestReplyAt, turnId: s.latestReplyTurnId ?? null });
      for (const mid of state.timeline[s.id] ?? []) {
        const m = state.items[mid];
        if (m?.kind !== "message" || m.role !== "assistant" || m.status !== "complete") continue;
        const t = state.turns[m.turnId];
        if (t?.status !== "completed" || !eligible(s.role, t)) continue;
        const at = t.endedAt ?? t.startedAt;
        if (at > (result.get(s.id)?.at ?? 0) && m.text.trim())
          result.set(s.id, { at, turnId: t.id });
      }
    }
    return result;
  });
  const ready = createMemo(() => !!state.epoch || Object.keys(state.threadSummaries).length > 0);
  const session = createMemo(() => {
    const key = `anyprojects.unread.v1:${host() ?? "local"}`;
    if (!ready()) return;
    const [reads, set] = createSignal(untrack(() => initialize(key, latest().values())));
    return {
      reads,
      write(next: Reads) {
        set(next);
        save(key, next);
      },
    };
  });
  const unread = createMemo(() => {
    const ids = new Set<string>();
    const reads = session()?.reads();
    if (reads) for (const [id, r] of latest()) if (isUnread(reads, id, r)) ids.add(id);
    return ids;
  });
  const [anchor, setAnchor] = createSignal<{ id: string; mid: string }>();
  createEffect(() => {
    if (anchor()?.id !== state.selectedThreadId) setAnchor(undefined);
  });
  const update = () => setFocused(document.visibilityState === "visible" && document.hasFocus());
  const blur = () => setFocused(false);
  const [focused, setFocused] = createSignal(false);
  update();
  window.addEventListener("focus", update);
  window.addEventListener("blur", blur);
  document.addEventListener("visibilitychange", update);
  onCleanup(() => {
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", blur);
    document.removeEventListener("visibilitychange", update);
  });
  function read(id: string, sent = false) {
    const s = session();
    if (!s) return;
    const reply = latest().get(id);
    if (sent && anchor()?.id === id) setAnchor(undefined);
    if (sent || unread().has(id)) {
      const previous = s.reads().readByThread[id];
      const boundary = previous && previous.at > (reply?.at ?? 0) ? previous : reply;
      s.write(remember(s.reads(), id, boundary ?? { at: s.reads().baselineAt, turnId: null }));
    }
  }
  function view(id: string, covered: boolean, away: boolean) {
    const s = session();
    if (!s || id !== state.selectedThreadId || !unread().has(id)) return;
    let rendered = false;
    for (const mid of state.timeline[id] ?? []) {
      const m = state.items[mid];
      if (
        m?.kind !== "message" ||
        m.role !== "assistant" ||
        m.status !== "complete" ||
        !m.text.trim()
      )
        continue;
      const t = state.turns[m.turnId];
      const th = state.threadSummaries[id];
      if (!t || !th || t.status !== "completed" || !eligible(th.role, t)) continue;
      if (
        anchor()?.id !== id &&
        isUnread(s.reads(), id, { at: t.endedAt ?? t.startedAt, turnId: t.id })
      )
        setAnchor({ id, mid });
      if (t.id === latest().get(id)?.turnId) rendered = true;
    }
    if (
      rendered &&
      canRead(
        focused() && document.hasFocus(),
        document.visibilityState === "visible",
        covered,
        away,
      )
    )
      read(id);
  }
  createEffect(() => {
    const count = unread().size;
    document.title = count ? `(${count}) AnyProjects` : "AnyProjects";
  });
  const selected = () => unread().has(state.selectedThreadId ?? "");
  return {
    unread,
    selected,
    others: () => unread().size > Number(selected()),
    view,
    read,
    divider: () => anchor()?.mid,
  };
}
