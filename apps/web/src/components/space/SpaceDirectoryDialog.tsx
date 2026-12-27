import { classifySpaceAttention } from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import { Badge, Button, Card, Dialog, Input } from "../ui/index.js";
import type { Space2DFloorProps } from "./Space2DFloor.js";
import {
  deriveSpaceAgentState,
  formatSpaceRoleLabel,
  formatSpaceSlotLabel,
  formatSpaceStateLabel,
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
type Row = DirectoryTarget & { id: string; title: string; detail: string; tags: Filter[] };
export function directoryShortcut(e: KeyboardEvent) {
  return (
    e.key === "/" &&
    !e.isComposing &&
    !e.repeat &&
    !e.ctrlKey &&
    !e.altKey &&
    !e.metaKey &&
    !e.shiftKey &&
    e.target instanceof Element &&
    !e.target.closest("input,textarea,select,dialog,[contenteditable],#ap-right")
  );
}
export function SpaceDirectoryDialog(
  p: Space2DFloorProps & { close: () => void; locate: (target: DirectoryTarget) => void },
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
            detail: ready ? tr("Compare Ready") : tr("Running"),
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
          if (state.state === "waiting_lock") tags.push("waiting");
          const detail = [
            formatSpaceRoleLabel(t.reviewOfThreadId ? "review" : t.role, p.locale),
            formatSpaceSlotLabel(resolveSpaceBaseAvatarSlot("", t), p.locale),
            t.executionModel,
            t.worktreeBranch,
            formatSpaceStateLabel(state.state, p.locale),
          ]
            .filter(Boolean)
            .join(" · ");
          rows.push({ id: threadId, threadId, projectId, title: t.title, detail, tags });
        }
        return { name: room.name, projectId, rows };
      });
  });
  const match = (row: Row, f: Filter) => f === "all" || row.tags.includes(f);
  const results = createMemo(() => {
    const needle = query().trim().toLowerCase();
    const projects = new Map<string, { name: string; rows: Map<string, Row> }>();
    for (const group of groups()) {
      const rows = new Map<string, Row>();
      for (const row of group.rows) {
        if (
          match(row, filter()) &&
          [group.name, row.title, row.detail].join(" ").toLowerCase().includes(needle)
        )
          rows.set(row.id, row);
      }
      if (rows.size) projects.set(group.projectId, { name: group.name, rows });
    }
    return projects;
  });
  function open(row?: Row) {
    if (!row) return;
    p.close();
    if (row.threadId) p.onSelectAgent(row.projectId, row.threadId);
    else if (row.arenaId) p.onSelectBooth?.(row.projectId, row.arenaId);
    else p.onSelectRoom(row.projectId);
  }
  const title = () => tr("Find room or agent…");
  return (
    <Dialog open onClose={p.close} title={title()} size="lg">
      <div class="grid min-w-0 gap-3">
        <Input
          autofocus
          aria-label={title()}
          data-space-directory-search="true"
          type="search"
          onInput={(e) => setQuery(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) {
              e.preventDefault();
              open(results().values().next().value?.rows.values().next().value);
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
                  {groups().reduce((n, g) => n + g.rows.filter((r) => match(r, f)).length, 0)}
                </Badge>
              </Button>
            )}
          </For>
        </div>
        <div class="ap-scroll grid min-w-0 gap-2 overflow-auto" style={{ "max-height": "50dvh" }}>
          <For each={[...results().keys()]} fallback={<p>{tr("No matching rooms or agents.")}</p>}>
            {(id) => (
              <Show when={results().get(id)}>
                {(g) => (
                  <Card padding="sm">
                    <strong>{g().name}</strong>
                    <For each={[...g().rows.keys()]}>
                      {(key) => (
                        <Show when={g().rows.get(key)}>
                          {(r) => (
                            <div class="flex items-center gap-1 py-1">
                              <Button
                                size="sm"
                                variant="ghost"
                                class="min-w-0 flex-1 justify-start"
                                style={{ height: "auto" }}
                                onClick={() => open(r())}
                              >
                                <span class="grid min-w-0 text-left">
                                  <span class="truncate">{r().title}</span>
                                  <small class="truncate">{r().detail}</small>
                                </span>
                              </Button>
                              <Button
                                size="sm"
                                variant="secondary"
                                data-space-directory-locate={key}
                                onClick={() => {
                                  const target = r();
                                  p.close();
                                  p.locate(target);
                                }}
                              >
                                {tr("Locate")}
                              </Button>
                              <Button
                                size="sm"
                                data-space-directory-open={key}
                                onClick={() => open(r())}
                              >
                                {tr("Open")}
                              </Button>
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
        <Button variant="secondary" onClick={p.close}>
          {tr("Close")}
        </Button>
      </div>
    </Dialog>
  );
}
