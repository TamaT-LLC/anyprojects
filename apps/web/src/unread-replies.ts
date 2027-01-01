import type { Thread, ThreadRole, Turn } from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js";
import type { WorkspaceStoreState } from "./store.js";

export interface Reply {
  at: number;
  turnId: string | null;
}
interface Reads {
  baselineAt: number;
  evictedThrough?: number;
  pending?: Record<string, number>;
  readByThread: Record<string, Reply>;
}
export function eligible(
  role: ThreadRole,
  turn: Pick<Turn, "triggerKind" | "disposition" | "ordinal">,
  thread?: Partial<Thread>,
) {
  return (
    role === "chat" ||
    (role === "coordinator" && turn.disposition !== "silent") ||
    (role === "worker" &&
      turn.triggerKind === "user" &&
      !!thread &&
      !thread.readOnly &&
      thread.origin !== "arena" &&
      thread.arenaGroupId == null &&
      ((turn.ordinal ?? 0) > 1 ||
        (!(thread.origin === "spawned" && thread.parentThreadId != null) &&
          thread.scheduledBy !== "coordinator" &&
          !thread.routing &&
          !thread.planId)))
  );
}
export function isUnread(reads: Reads, id: string, r: Reply) {
  const prev = reads.readByThread[id];
  const threshold = prev?.at ?? reads.pending?.[id] ?? reads.evictedThrough ?? reads.baselineAt;
  return r.at > threshold && (!prev?.turnId || r.turnId !== prev.turnId);
}
export function remember(
  reads: Reads,
  id: string,
  r: Reply,
  latest: ReadonlyMap<string, Reply> = new Map(),
): Reads {
  const entries = Object.entries(reads.readByThread).filter(([key]) => key !== id);
  let evictedThrough = reads.evictedThrough ?? reads.baselineAt;
  const pending = { ...reads.pending };
  delete pending[id];
  while (entries.length >= 500) {
    const removed = entries.shift();
    if (!removed) break;
    evictedThrough = Math.max(evictedThrough, removed[1].at);
    // 退避の境界を跨ぐ未読だけは元の判定位置を維持する。
    for (const [key, reply] of latest) {
      if (key !== id && reply.at <= evictedThrough && isUnread(reads, key, reply))
        pending[key] = reads.readByThread[key]?.at ?? reads.pending?.[key] ?? reads.baselineAt;
    }
  }
  return {
    ...reads,
    evictedThrough,
    pending,
    readByThread: { ...Object.fromEntries(entries), [id]: r },
  };
}
function mergeReads(
  memory: Reads,
  saved: Reads | undefined,
  latest: ReadonlyMap<string, Reply>,
): Reads {
  if (!saved) return memory;
  const baselineAt = Math.max(memory.baselineAt, saved.baselineAt);
  const evictedThrough = Math.max(
    baselineAt,
    memory.evictedThrough ?? 0,
    saved.evictedThrough ?? 0,
  );
  const pending = { ...memory.pending };
  for (const [id, at] of Object.entries(saved.pending ?? {})) {
    pending[id] = Math.max(pending[id] ?? baselineAt, at);
  }
  const entries = new Map(Object.entries(memory.readByThread));
  for (const [id, r] of Object.entries(saved.readByThread)) {
    const prior = entries.get(id);
    if (!prior || prior.at < r.at) {
      entries.delete(id);
      entries.set(id, r);
    }
  }
  for (const id of entries.keys()) delete pending[id];
  const merged = { baselineAt, evictedThrough, pending, readByThread: Object.fromEntries(entries) };
  if (entries.size <= 500) return merged;
  // タブ間の和集合にも通常の退避規則を適用する。
  const newest = Array.from(entries).at(-1);
  return newest ? remember(merged, newest[0], newest[1], latest) : merged;
}

function save(key: string, reads: Reads) {
  try {
    localStorage.setItem(key, JSON.stringify(reads));
  } catch {
    /* 保存不可でもメモリで継続 */
  }
}
function loadReads(key: string): Reads | undefined {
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
  return undefined;
}
export function initialize(key: string, replies: Iterable<Reply>): Reads {
  const saved = loadReads(key);
  if (saved) return saved;
  let baselineAt = 0;
  for (const r of replies) baselineAt = Math.max(baselineAt, r.at);
  const reads = { baselineAt, readByThread: {} };
  save(key, reads);
  return reads;
}
export function canRead(focused: boolean, visible: boolean, covered: boolean, away: boolean) {
  return focused && visible && !covered && !away;
}
export function createUnreadReplies(
  state: WorkspaceStoreState,
  host: () => string | null,
  obscured: () => boolean = () => false,
) {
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
        if (t?.status !== "completed" || !eligible(s.role, t, state.threads[s.id])) continue;
        const at = t.endedAt ?? t.startedAt;
        if (at > (result.get(s.id)?.at ?? 0) && m.text.trim())
          result.set(s.id, { at, turnId: t.id });
      }
    }
    return result;
  });
  const ready = createMemo(() => !!state.epoch || Object.keys(state.threadSummaries).length > 0);
  const session = createMemo(() => {
    const key = `anyprojects.unread.v2:${host() ?? "local"}`;
    if (!ready()) return;
    const [reads, set] = createSignal(untrack(() => initialize(key, latest().values())));
    const sync = (event: StorageEvent) => {
      if (event.key !== key) return;
      const saved = loadReads(key);
      if (saved) set((current) => mergeReads(current, saved, latest()));
    };
    window.addEventListener("storage", sync);
    onCleanup(() => window.removeEventListener("storage", sync));
    return {
      reads,
      write(id: string, reply: Reply) {
        // 同じホストの別タブが保存した他スレッドの位置を引き継ぐ。
        const base = mergeReads(reads(), loadReads(key), latest());
        const prev = base.readByThread[id];
        const next = remember(base, id, prev && prev.at > reply.at ? prev : reply, latest());
        save(key, next);
        set(next);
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
  // 子コンポーネントのモーダルも対象。返信と開閉が同じ描画に重なる場合はDOMを直接確認する。
  const [modalRevision, refreshModal] = createSignal(0, { equals: false });
  const changed = () => refreshModal(0);
  const modalSelector = 'dialog[open], [aria-modal="true"]:not(dialog):not([hidden])';
  let blocked = false;
  function modalOpen() {
    modalRevision();
    blocked = !!document.querySelector?.(modalSelector);
    return blocked;
  }
  const observer =
    typeof MutationObserver !== "undefined" && document.body
      ? new MutationObserver((records) => {
          if (
            records.some((record) =>
              record.type === "attributes"
                ? record.attributeName === "aria-modal" ||
                  (record.target as Element).tagName === "DIALOG"
                : blocked && record.removedNodes.length > 0,
            )
          )
            changed();
        })
      : undefined;
  observer?.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["open", "aria-modal"],
  });
  document.addEventListener("close", changed, true);
  update();
  window.addEventListener("focus", update);
  window.addEventListener("blur", blur);
  document.addEventListener("visibilitychange", update);
  onCleanup(() => {
    observer?.disconnect();
    document.removeEventListener("close", changed, true);
    document.title = "AnyProjects";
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
      s.write(id, boundary ?? { at: s.reads().baselineAt, turnId: null });
    }
  }
  let watching: string | undefined;
  function leave() {
    watching = undefined;
  }
  function visible(covered: boolean, away: boolean) {
    return canRead(
      focused() && document.hasFocus(),
      document.visibilityState === "visible",
      covered || obscured() || modalOpen(),
      away,
    );
  }
  function drawer(id: string, away: boolean) {
    if (visible(false, away) && unread().has(id)) read(id);
  }
  function view(id: string, covered: boolean, away: boolean) {
    const s = session();
    const live = visible(covered, away) && id === state.selectedThreadId;
    const alreadyWatching = watching === id;
    watching = live ? id : undefined;
    if (!s || id !== state.selectedThreadId || !unread().has(id)) return;
    if (!alreadyWatching || !live) {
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
        if (!t || !th || t.status !== "completed" || !eligible(th.role, t, state.threads[id]))
          continue;
        if (isUnread(s.reads(), id, { at: t.endedAt ?? t.startedAt, turnId: t.id })) {
          if (anchor()?.id !== id) setAnchor({ id, mid });
          break;
        }
      }
    }
    // 直近80件から返信が外れていてもサマリーの位置まで進める。
    if (live) read(id);
  }
  createEffect(() => {
    const count = unread().size;
    document.title = count ? `(${count}) AnyProjects` : "AnyProjects";
  });
  const selected = () => unread().has(state.selectedThreadId ?? "");
  return {
    unread,
    unreadTurnId: (id: string) => (unread().has(id) ? latest().get(id)?.turnId : undefined),
    selected,
    others: () => unread().size > Number(selected()),
    view,
    leave,
    drawer,
    read,
    divider: () => anchor()?.mid,
  };
}
