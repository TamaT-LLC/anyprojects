import { classifySpaceAttention } from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from "solid-js";
import { Badge, Button, Card, Dialog, Input } from "../ui/index.js";
import type { Space2DFloorProps } from "./Space2DFloor.js";
import {
  deriveSpaceAgentState,
  formatSpaceRoleLabel,
  formatSpaceSlotLabel,
  formatSpaceSummaryStateLabel,
  resolveSpaceBaseAvatarSlot,
  roomSeats,
  spaceText,
} from "./space-meta.js";

const filters = {
  all: "All",
  attention: "Attention",
  ready: "Compare Ready",
  conflicts: "Conflicts",
  waiting: "Waiting Lock",
} as const;
type Filter = keyof typeof filters;
export type DirectoryTarget = { projectId: string; threadId?: string; arenaId?: string };
type Row = DirectoryTarget & {
  id: string;
  title: string;
  detail: string;
  tags: Filter[];
  state?: ReturnType<typeof deriveSpaceAgentState>;
  label?: string;
  conflicts?: number;
  shelved?: boolean;
};
const rowKey = (r: Row) => (r.threadId ? "thread:" : r.arenaId ? "arena:" : "room:") + r.id;
export function SpaceDirectoryDialog(
  p: Space2DFloorProps & {
    is3d?: boolean;
    close: () => void;
    locate: (target: DirectoryTarget) => void;
  },
) {
  const tr = (key: Parameters<typeof spaceText>[1]) => spaceText(p.locale, key);
  const [query, setQuery] = createSignal("");
  const [filter, setFilter] = createSignal<Filter>("all");
  const groups = createMemo(() => {
    const locks = Object.fromEntries(
      p.floor.rooms.flatMap((r) => r.folderStudios.map((s) => [s.repoId, s.lock])),
    );
    return [...p.floor.rooms]
      .sort((a, b) => a.index - b.index)
      .map((room) => {
        const projectId = room.projectId;
        const rows: Row[] = [{ id: projectId, projectId, title: room.name, detail: "", tags: [] }];
        for (const b of room.booths) {
          const ready = p.readyArenas?.has(b.id);
          rows.push({
            id: b.id,
            projectId,
            arenaId: b.id,
            title: `Compare ${(b.index ?? 0) + 1}`,
            detail: "",
            label: ready ? tr("Ready for selection") : tr("Running"),
            tags: ready ? ["ready"] : [],
          });
        }
        for (const { threadId } of roomSeats(room)) {
          const t = p.summariesById[threadId];
          if (!t) continue;
          const state = deriveSpaceAgentState(
            t,
            locks,
            p.nowMs ?? Date.now(),
            p.recentCompletedUntilByThreadId,
          );
          const tags: Filter[] = [];
          if (classifySpaceAttention(t)) tags.push("attention");
          if (t.conflictCount > 0) tags.push("conflicts");
          if (Object.values(locks).some((l) => l.waitingThreadIds?.includes(threadId)))
            tags.push("waiting");
          const detail = [
            formatSpaceRoleLabel(t.reviewOfThreadId ? "review" : t.role, p.locale),
            formatSpaceSlotLabel(resolveSpaceBaseAvatarSlot("", t), p.locale),
            t.executionModel,
            t.worktreeBranch,
          ]
            .filter(Boolean)
            .join(" · ");
          rows.push({
            id: threadId,
            threadId,
            projectId,
            title: t.title,
            detail,
            tags,
            state,
            label: formatSpaceSummaryStateLabel(t, state.state, p.locale),
            conflicts: t.conflictCount,
            shelved: p.floor.shelvedIds.has(threadId),
          });
        }
        return { name: room.name, projectId, rows };
      });
  });
  const match = (row: Row, f: Filter) => f === "all" || row.tags.includes(f);
  const needle = () => query().trim().toLowerCase();
  const searched = createMemo(() =>
    groups().map((g) => ({
      ...g,
      rows: g.rows.filter((row) =>
        [g.name, row.title, row.detail, row.label].join(" ").toLowerCase().includes(needle()),
      ),
    })),
  );
  const results = createMemo(() => {
    const projects = new Map<string, { name: string; rows: Map<string, Row> }>();
    for (const group of searched()) {
      const rows = new Map<string, Row>();
      for (const row of group.rows) {
        if (match(row, filter())) rows.set(rowKey(row), row);
      }
      if (rows.size) projects.set(group.projectId, { name: group.name, rows });
    }
    return projects;
  });
  const listboxId = createUniqueId();
  const domId = (key: string) => `${listboxId}-${encodeURIComponent(key)}`;
  const rows = createMemo(() => [...results().values()].flatMap((g) => [...g.rows.values()]));
  const [chosen, choose] = createSignal<string>();
  let previousQuery: string | undefined, previousFilter: Filter | undefined;
  createEffect(() => {
    const list = rows(),
      q = needle();
    if (
      previousQuery === query() &&
      previousFilter === filter() &&
      list.some((r) => rowKey(r) === chosen())
    )
      return;
    previousQuery = query();
    previousFilter = filter();
    const first =
      (q
        ? (list.find((r) => r.title.toLowerCase() === q) ??
          list.find((r) => r.title.toLowerCase().startsWith(q)) ??
          list.find((r) => r.title.toLowerCase().includes(q)))
        : undefined) ?? list[0];
    choose(first ? rowKey(first) : undefined);
  });
  const activeId = () => {
    const key = chosen();
    return key ? domId(key) : undefined;
  };
  createEffect(() => {
    const id = activeId();
    if (id)
      queueMicrotask(() => document.getElementById(id)?.scrollIntoView?.({ block: "nearest" }));
  });
  const canLocate = (row: Row) => !p.is3d || !row.shelved;
  function locate(row: Row) {
    if (canLocate(row)) {
      p.close();
      p.locate(row);
    }
  }
  function open(row?: Row) {
    if (!row) return;
    p.close();
    if (row.threadId) p.onSelectAgent(row.projectId, row.threadId);
    else if (row.arenaId) p.onSelectBooth?.(row.projectId, row.arenaId);
    else p.onSelectRoom(row.projectId);
  }
  const title = () => tr("Find room or agent");
  return (
    <Dialog open onClose={p.close} title={title()} size="lg">
      <div class="grid min-w-0 gap-3">
        <Input
          autofocus
          role="combobox"
          aria-expanded="true"
          aria-controls={listboxId}
          aria-activedescendant={activeId()}
          placeholder={tr("Search rooms, agents, branches, models…")}
          aria-label={title()}
          data-space-directory-search="true"
          type="search"
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) return;
            const list = rows(),
              i = list.findIndex((r) => rowKey(r) === chosen());
            if (e.key === "Enter") {
              e.preventDefault();
              const row = list[i];
              if (row) {
                if (e.shiftKey) locate(row);
                else open(row);
              }
            } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
              e.preventDefault();
              const row =
                list[Math.max(0, Math.min(list.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
              if (row) choose(rowKey(row));
            }
          }}
        />
        <div class="flex flex-wrap gap-1">
          <For each={Object.keys(filters) as Filter[]}>
            {(f) => (
              <Button
                size="sm"
                variant={filter() === f ? "primary" : "secondary"}
                aria-pressed={filter() === f}
                data-space-directory-filter={f}
                onClick={() => setFilter(f)}
              >
                {tr(filters[f])}{" "}
                <Badge>
                  {searched().reduce((n, g) => n + g.rows.filter((r) => match(r, f)).length, 0)}
                </Badge>
              </Button>
            )}
          </For>
        </div>
        <div
          id={listboxId}
          role="listbox"
          aria-label={title()}
          class="ap-scroll grid min-w-0 gap-2 overflow-auto"
          style={{ "max-height": "50dvh" }}
        >
          <For each={[...results().keys()]} fallback={<p>{tr("No matching rooms or agents.")}</p>}>
            {(id) => (
              <Show when={results().get(id)}>
                {(g) => (
                  <Card padding="sm">
                    <Show when={!g().rows.has(`room:${id}`)}>
                      <strong>{g().name}</strong>
                    </Show>
                    <For each={[...g().rows.keys()]}>
                      {(key) => (
                        <Show when={g().rows.get(key)}>
                          {(r) => (
                            <div class="flex items-center gap-1 py-1">
                              <Button
                                size="sm"
                                variant={chosen() === key ? "secondary" : "ghost"}
                                role="option"
                                id={domId(key)}
                                aria-selected={chosen() === key}
                                data-space-directory-open={r().id}
                                class="min-w-0 flex-1 justify-start"
                                style={{
                                  height: "auto",
                                  "padding-block": "0.375rem",
                                  "border-color": chosen() === key ? "var(--accent-fg)" : undefined,
                                  background:
                                    chosen() === key ? "var(--accent-surface)" : undefined,
                                }}
                                onClick={() => open(r())}
                              >
                                <span class="grid min-w-0 text-left">
                                  <span class="flex min-w-0 flex-wrap items-center gap-1.5">
                                    <span class="min-w-0 max-w-full truncate font-medium">
                                      {r().title}
                                    </span>
                                    <Show when={r().label}>
                                      <Badge
                                        class="shrink-0"
                                        tone={
                                          r().state?.tone ??
                                          (r().tags.includes("ready") ? "privileged" : "neutral")
                                        }
                                      >
                                        {r().label}
                                      </Badge>
                                    </Show>
                                    <Show when={(r().conflicts ?? 0) > 0}>
                                      <Badge class="shrink-0" tone="danger">
                                        {tr("Conflicts")} {r().conflicts}
                                      </Badge>
                                    </Show>
                                    <Show when={r().shelved}>
                                      <Badge class="shrink-0">{tr("Shelved")}</Badge>
                                    </Show>
                                  </span>
                                  <Show when={r().detail}>
                                    <small class="truncate ap-ink-muted">{r().detail}</small>
                                  </Show>
                                </span>
                              </Button>
                              <Show when={canLocate(r())}>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  tabIndex={-1}
                                  data-space-directory-locate={r().id}
                                  onClick={() => locate(r())}
                                >
                                  {tr("Locate")}
                                </Button>
                              </Show>
                            </div>
                          )}
                        </Show>
                      )}
                    </For>
                  </Card>
                )}
              </Show>
            )}
          </For>
        </div>
        <div class="flex items-center justify-between gap-2">
          <small class="ap-ink-muted">↑↓ · Enter / Shift+Enter</small>
          <Button variant="secondary" onClick={p.close}>
            {tr("Close")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
