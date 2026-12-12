import type {
  ArenaGroup,
  ArenaStatus,
  DiffFileEntry,
  EngineId,
  SafeModeState,
  Thread,
  ThreadDiffPayload,
  Turn,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, Show } from "solid-js";
import { detectShikiLang } from "../diff-parser.js";
import { getSharedShikiHighlightClient, type ShikiHighlightClient } from "../shiki-client.js";
import type { CommandErrorNotice } from "../store.js";
import { statusBadgeStyle, UnifiedFilePatch } from "./DiffViewer.js";
import { ENGINE_META, EngineBadge, ThreadStatusDot, TurnStatusPill } from "./EngineBadge.js";

export type ArenaAdoptionStrategy = "merge" | "pr";

export interface ArenaDiffTotals {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
}

export interface ArenaWorkerEntry {
  readonly threadId: string;
  readonly engine: EngineId;
  readonly thread: Thread | undefined;
  readonly latestTurn: Turn | undefined;
  readonly hasActiveTurn: boolean;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly isWinner: boolean;
}

export function computeArenaDiffTotals(diff: ThreadDiffPayload | undefined): ArenaDiffTotals {
  if (!diff) {
    return { fileCount: 0, additions: 0, deletions: 0 };
  }
  let additions = 0;
  let deletions = 0;
  for (const file of diff.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return {
    fileCount: diff.files.length,
    additions,
    deletions,
  };
}

export function buildArenaWorkerEntries(
  arena: ArenaGroup,
  threads: Readonly<Record<string, Thread>>,
  turns: Readonly<Record<string, Turn>>,
  diffs: Readonly<Record<string, ThreadDiffPayload>>,
  diffLoading: Readonly<Record<string, boolean>>,
): readonly ArenaWorkerEntry[] {
  const allTurns = Object.values(turns);
  return arena.workerThreadIds.map((threadId, idx) => {
    const thread = threads[threadId];
    const engine = thread?.preferredEngine ?? arena.engines[idx] ?? "claude";
    const threadTurns = allTurns
      .filter((turn) => turn.threadId === threadId)
      .sort((a, b) => b.startedAt - a.startedAt);
    const latestTurn = threadTurns[0];
    const hasActiveTurn = threadTurns.some(
      (turn) =>
        turn.status === "requested" || turn.status === "dispatched" || turn.status === "streaming",
    );
    return {
      threadId,
      engine,
      thread,
      latestTurn,
      hasActiveTurn,
      diff: diffs[threadId],
      diffLoading: Boolean(diffLoading[threadId]),
      isWinner: arena.winnerThreadId === threadId,
    };
  });
}

function arenaStatusClass(status: ArenaStatus): string {
  switch (status) {
    case "running":
      return "border-sky-500/35 bg-sky-500/15 text-sky-300";
    case "ready":
      return "border-indigo-500/35 bg-indigo-500/15 text-indigo-200";
    case "adopted":
      return "border-emerald-500/40 bg-emerald-500/15 text-emerald-300";
    case "discarded":
      return "border-zinc-700 bg-zinc-800/80 text-zinc-400";
  }
}

export interface ArenaSplitViewProps {
  readonly arena: ArenaGroup;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly turns: Readonly<Record<string, Turn>>;
  readonly diffs: Readonly<Record<string, ThreadDiffPayload>>;
  readonly diffLoading: Readonly<Record<string, boolean>>;
  readonly safeMode: SafeModeState;
  readonly lastError: CommandErrorNotice | null;
  readonly isConnected: boolean;
  readonly onBackToChat: () => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onRequestDiff: (threadId: string) => void;
  readonly onAdoptWinner: (
    arenaGroupId: string,
    winnerThreadId: string,
    strategy: ArenaAdoptionStrategy,
  ) => void;
  readonly onDiscardArena: (arenaGroupId: string) => void;
  readonly onDismissError: () => void;
  readonly highlightClient?: ShikiHighlightClient;
}

function ArenaWorkerColumn(props: {
  readonly arena: ArenaGroup;
  readonly entry: ArenaWorkerEntry;
  readonly isFinalized: boolean;
  readonly strategy: ArenaAdoptionStrategy;
  readonly isConnected: boolean;
  readonly highlightClient: ShikiHighlightClient;
  readonly onSelectThread: (threadId: string) => void;
  readonly onRequestDiff: (threadId: string) => void;
  readonly onAdoptWinner: (
    arenaGroupId: string,
    winnerThreadId: string,
    strategy: ArenaAdoptionStrategy,
  ) => void;
}) {
  const [selectedFilePath, setSelectedFilePath] = createSignal<string | null>(null);

  const files = createMemo<readonly DiffFileEntry[]>(() => props.entry.diff?.files ?? []);
  const totals = createMemo(() => computeArenaDiffTotals(props.entry.diff));

  const activeFile = createMemo<DiffFileEntry | undefined>(() => {
    const list = files();
    if (list.length === 0) {
      return undefined;
    }
    const chosen = selectedFilePath();
    if (chosen) {
      const match = list.find((f) => f.path === chosen);
      if (match) {
        return match;
      }
    }
    return list[0];
  });

  const summaryText = () =>
    props.entry.thread?.finishSummary ??
    props.entry.thread?.latestCheckpointSummary ??
    "Awaiting checkpoint or finish summary…";

  const engineLabel = () => ENGINE_META[props.entry.engine].label;

  return (
    <article
      data-arena-worker-id={props.entry.threadId}
      data-arena-engine={props.entry.engine}
      data-arena-winner={props.entry.isWinner ? "true" : "false"}
      class={`flex min-w-0 flex-col rounded-xl border bg-zinc-900/45 ${
        props.entry.isWinner
          ? "border-emerald-500/50 ring-1 ring-emerald-500/30"
          : "border-zinc-800/90"
      }`}
    >
      {/* Column Header */}
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 px-3.5 py-2.5">
        <div class="flex min-w-0 items-center gap-2">
          <ThreadStatusDot status={props.entry.thread?.status ?? "queued"} />
          <EngineBadge engine={props.entry.engine} />
          <Show when={props.entry.latestTurn}>
            {(turn) => <TurnStatusPill status={turn().status} />}
          </Show>
          <Show when={props.entry.isWinner}>
            <span class="rounded-full border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold uppercase text-emerald-300">
              Winner
            </span>
          </Show>
          <Show when={props.entry.thread?.status === "archived" && !props.entry.isWinner}>
            <span class="rounded border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-400">
              archived
            </span>
          </Show>
        </div>

        <button
          type="button"
          onClick={() => props.onSelectThread(props.entry.threadId)}
          class="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1 text-[11px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
        >
          Open Thread
        </button>
      </div>

      {/* Finish / Checkpoint Summary */}
      <div class="border-b border-zinc-800/70 bg-zinc-950/50 px-3.5 py-2.5 space-y-1">
        <div class="flex items-center justify-between gap-2">
          <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
            {props.entry.thread?.finishSummary ? "Finish Summary" : "Checkpoint Summary"}
          </span>
          <span class="font-mono text-[10px] text-zinc-500">
            {props.entry.thread?.status ?? "queued"}
          </span>
        </div>
        <p class="text-[12px] leading-relaxed text-zinc-200">{summaryText()}</p>
        <Show when={props.entry.thread?.finishNextSteps}>
          {(next) => (
            <p class="text-[11px] text-zinc-400">
              <span class="font-semibold text-zinc-500">Next:</span> {next()}
            </p>
          )}
        </Show>
      </div>

      {/* Diff Header & File Switcher */}
      <div class="flex flex-1 flex-col gap-2.5 p-3.5">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-2 font-mono text-[11px]">
            <span class="text-zinc-400">
              {totals().fileCount} {totals().fileCount === 1 ? "file" : "files"}
            </span>
            <span class="text-emerald-400">+{totals().additions}</span>
            <span class="text-rose-400">-{totals().deletions}</span>
          </div>
          <button
            type="button"
            disabled={!props.isConnected || props.entry.diffLoading}
            onClick={() => props.onRequestDiff(props.entry.threadId)}
            class="rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 text-[10.5px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
          >
            {props.entry.diffLoading ? "Loading…" : "Refresh Diff"}
          </button>
        </div>

        <Show when={props.entry.diff?.truncated}>
          <div class="rounded border border-amber-500/30 bg-amber-950/30 px-2 py-1 text-[11px] text-amber-200">
            Diff output truncated for size safety. Inspect full diff locally before adopting.
          </div>
        </Show>

        <Show
          when={files().length > 0}
          fallback={
            <div class="rounded-lg border border-dashed border-zinc-800 bg-zinc-950/60 px-3 py-4 text-center text-[11.5px] text-zinc-500">
              {props.entry.diffLoading
                ? "Loading checkpoint diff…"
                : props.entry.diff
                  ? "No file changes yet"
                  : "Click Refresh Diff to inspect candidate patch"}
            </div>
          }
        >
          <div class="flex flex-wrap gap-1">
            <For each={files()}>
              {(file) => {
                const badge = () => statusBadgeStyle(file.status);
                const selected = () => activeFile()?.path === file.path;
                return (
                  <button
                    type="button"
                    onClick={() => setSelectedFilePath(file.path)}
                    class={`inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors ${
                      selected()
                        ? "border-sky-500/50 bg-zinc-800 text-zinc-100"
                        : "border-zinc-800 bg-zinc-950/60 text-zinc-400 hover:text-zinc-200"
                    }`}
                  >
                    <span
                      class={`inline-flex h-3.5 w-3.5 items-center justify-center rounded border text-[9px] font-bold ${badge().cls}`}
                    >
                      {badge().label}
                    </span>
                    <span class="truncate">{file.path}</span>
                  </button>
                );
              }}
            </For>
          </div>

          <Show when={activeFile()}>
            {(file) => (
              <div class="overflow-hidden rounded-lg border border-zinc-800 bg-zinc-950">
                <div class="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/70 px-2.5 py-1">
                  <span class="truncate font-mono text-[10.5px] text-zinc-200">{file().path}</span>
                  <span class="shrink-0 font-mono text-[9.5px] uppercase text-zinc-500">
                    {detectShikiLang(file().path)}
                  </span>
                </div>
                <div class="max-h-72 overflow-y-auto ap-scroll">
                  <UnifiedFilePatch file={file()} highlightClient={props.highlightClient} />
                </div>
              </div>
            )}
          </Show>
        </Show>
      </div>

      {/* Adopt Footer */}
      <div class="flex items-center justify-between gap-2 border-t border-zinc-800/80 px-3.5 py-2.5">
        <button
          type="button"
          data-arena-adopt={props.entry.threadId}
          aria-label={`Adopt Winner: ${engineLabel()}`}
          title={
            props.entry.hasActiveTurn
              ? "Cannot adopt while this worker turn is still running"
              : undefined
          }
          disabled={!props.isConnected || props.isFinalized || props.entry.hasActiveTurn}
          onClick={() => props.onAdoptWinner(props.arena.id, props.entry.threadId, props.strategy)}
          class="flex-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
        >
          {props.entry.isWinner
            ? "Adopted Winner"
            : props.entry.hasActiveTurn
              ? "Running…"
              : props.strategy === "pr"
                ? "Adopt Winner (PR)"
                : "Adopt Winner"}
        </button>
      </div>
    </article>
  );
}

export function ArenaSplitView(props: ArenaSplitViewProps) {
  const highlightClient = props.highlightClient ?? getSharedShikiHighlightClient();
  const [adoptStrategy, setAdoptStrategy] = createSignal<ArenaAdoptionStrategy>("merge");

  const entries = createMemo(() =>
    buildArenaWorkerEntries(
      props.arena,
      props.threads,
      props.turns,
      props.diffs,
      props.diffLoading,
    ),
  );
  const entriesById = createMemo<Record<string, ArenaWorkerEntry>>(() => {
    const map: Record<string, ArenaWorkerEntry> = {};
    for (const entry of entries()) {
      map[entry.threadId] = entry;
    }
    return map;
  });

  const isFinalized = createMemo(
    () => props.arena.status === "adopted" || props.arena.status === "discarded",
  );

  const fetchedTerminalTurnByWorker = new Map<string, string>();
  let trackedArenaId: string | null = null;

  // Auto-request diffs for arena candidates when uncached or after a turn reaches a terminal state
  createEffect(() => {
    const arenaId = props.arena.id;
    if (trackedArenaId !== arenaId) {
      fetchedTerminalTurnByWorker.clear();
      trackedArenaId = arenaId;
    }
    if (!props.isConnected) {
      fetchedTerminalTurnByWorker.clear();
      return;
    }
    const latestTurnByWorker = new Map<string, Turn>();
    for (const turn of Object.values(props.turns)) {
      if (!props.arena.workerThreadIds.includes(turn.threadId)) {
        continue;
      }
      const prev = latestTurnByWorker.get(turn.threadId);
      if (!prev || turn.startedAt > prev.startedAt) {
        latestTurnByWorker.set(turn.threadId, turn);
      }
    }
    for (const workerId of props.arena.workerThreadIds) {
      if (props.diffLoading[workerId]) {
        continue;
      }
      const latestTurn = latestTurnByWorker.get(workerId);
      const isTerminal =
        latestTurn !== undefined &&
        (latestTurn.status === "completed" ||
          latestTurn.status === "failed" ||
          latestTurn.status === "interrupted");
      const terminalKey = isTerminal ? `${latestTurn.id}:${latestTurn.status}` : null;

      if (props.diffs[workerId] === undefined) {
        if (terminalKey !== null) {
          fetchedTerminalTurnByWorker.set(workerId, terminalKey);
        } else {
          fetchedTerminalTurnByWorker.delete(workerId);
        }
        props.onRequestDiff(workerId);
        continue;
      }

      if (terminalKey !== null && fetchedTerminalTurnByWorker.get(workerId) !== terminalKey) {
        fetchedTerminalTurnByWorker.set(workerId, terminalKey);
        props.onRequestDiff(workerId);
      }
    }
  });

  return (
    <main
      aria-label="Arena Split Comparison"
      data-arena-view={props.arena.id}
      data-arena-status={props.arena.status}
      class="flex h-full min-w-0 flex-1 flex-col bg-zinc-950"
    >
      {/* Safe Mode Alert Banner */}
      <Show when={props.safeMode.active}>
        <div class="flex items-center justify-between border-b border-amber-500/30 bg-amber-950/50 px-4 py-2 text-[12px] text-amber-200">
          <div class="flex items-center gap-2">
            <span class="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-300">
              Safe Mode
            </span>
            <span>
              {props.safeMode.reason ??
                "Crash-loop detected; autonomous outbox workers and subscriptions are paused."}
            </span>
          </div>
        </div>
      </Show>

      {/* Command Error Banner */}
      <Show when={props.lastError}>
        {(err) => (
          <div
            role="alert"
            data-command-error="true"
            class="flex items-center justify-between border-b border-rose-500/30 bg-rose-950/40 px-4 py-2 text-[12px] text-rose-200"
          >
            <div class="flex min-w-0 items-center gap-2">
              <span class="rounded bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] uppercase text-rose-300">
                {err().code}
              </span>
              <span class="truncate">{err().message}</span>
            </div>
            <button
              type="button"
              onClick={props.onDismissError}
              class="ml-3 shrink-0 rounded px-1.5 py-0.5 text-[11px] text-rose-300 hover:bg-rose-900/50"
            >
              Dismiss
            </button>
          </div>
        )}
      </Show>

      {/* Arena Split Header */}
      <header class="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/90 px-4">
        <div class="flex min-w-0 items-center gap-2">
          <button
            type="button"
            aria-label="Back to Chat"
            onClick={props.onBackToChat}
            class="shrink-0 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11.5px] font-medium text-zinc-300 hover:bg-zinc-800 hover:text-zinc-100"
          >
            ← Back to Chat
          </button>
          <h1 class="truncate text-[13.5px] font-semibold text-zinc-100">{props.arena.title}</h1>
          <span
            class={`shrink-0 rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${arenaStatusClass(
              props.arena.status,
            )}`}
          >
            {props.arena.status}
          </span>
          <span class="hidden shrink-0 rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] text-zinc-400 xl:inline">
            base {props.arena.baseCommit.slice(0, 8)} · ctx v{props.arena.contextVersion}
          </span>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <select
            aria-label="Adoption Strategy"
            value={adoptStrategy()}
            disabled={!props.isConnected || isFinalized()}
            onChange={(ev) => setAdoptStrategy(ev.currentTarget.value as ArenaAdoptionStrategy)}
            class="rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
          >
            <option value="merge">Adopt: Merge</option>
            <option value="pr">Adopt: Create PR</option>
          </select>

          <button
            type="button"
            aria-label="Discard Arena"
            disabled={!props.isConnected || isFinalized()}
            onClick={() => props.onDiscardArena(props.arena.id)}
            class="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11.5px] font-medium text-rose-200 transition-colors hover:bg-rose-500/25 disabled:cursor-not-allowed disabled:opacity-45"
          >
            Discard Arena
          </button>
        </div>
      </header>

      {/* Shared Fairness Prompt Strip */}
      <div class="shrink-0 border-b border-zinc-800/80 bg-zinc-900/40 px-4 py-2">
        <div class="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
          <div class="min-w-0 flex-1 text-zinc-300">
            <span class="mr-2 font-mono text-[10px] font-semibold uppercase tracking-wider text-indigo-300">
              Arena Prompt
            </span>
            <span>{props.arena.prompt}</span>
          </div>
          <span class="shrink-0 font-mono text-[10.5px] text-zinc-500">
            {props.arena.engines.length} engines · shared snapshot
          </span>
        </div>
      </div>

      {/* Side-by-Side Comparison Columns */}
      <div class="ap-scroll flex-1 overflow-y-auto p-4">
        <div class="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <For each={props.arena.workerThreadIds}>
            {(workerId) => (
              <Show when={entriesById()[workerId]}>
                {(entryAccessor) => (
                  <ArenaWorkerColumn
                    arena={props.arena}
                    entry={entryAccessor()}
                    isFinalized={isFinalized()}
                    strategy={adoptStrategy()}
                    isConnected={props.isConnected}
                    highlightClient={highlightClient}
                    onSelectThread={props.onSelectThread}
                    onRequestDiff={props.onRequestDiff}
                    onAdoptWinner={props.onAdoptWinner}
                  />
                )}
              </Show>
            )}
          </For>
        </div>
      </div>
    </main>
  );
}
