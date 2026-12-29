import type {
  ArenaGroup,
  EngineId,
  Thread,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
  ToolCallItem,
  Turn,
} from "@anyprojects/contracts";
import { t as tr } from "./i18n/index.js";
import { parseSlashCommand } from "./slash-commands.js";

import { startupStatus } from "./thread-startup.js";

/** Only consume the draft that the user actually sent, regardless of checkbox order. */
export function matchesArenaDraft(
  draft: string,
  input: { prompt: string; engines: readonly EngineId[] },
) {
  const parsed = parseSlashCommand(draft);
  if (parsed.kind === "prompt") return parsed.text === input.prompt;
  return (
    parsed.kind === "arena" &&
    parsed.prompt === input.prompt &&
    parsed.engines.length === input.engines.length &&
    parsed.engines.every((engine) => input.engines.includes(engine))
  );
}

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
  readonly diffError: string | null;
  readonly hasAdoptableWorktree: boolean;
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

export function compareTurnsNewestFirst(a: Turn, b: Turn): number {
  if (a.ordinal !== undefined && b.ordinal !== undefined && a.ordinal !== b.ordinal) {
    return b.ordinal - a.ordinal;
  }
  if (b.startedAt !== a.startedAt) {
    return b.startedAt - a.startedAt;
  }
  if (a.ordinal !== undefined || b.ordinal !== undefined) {
    return (b.ordinal ?? -1) - (a.ordinal ?? -1);
  }
  return 0;
}

export function resolveTerminalFetchKey(turn: Turn | undefined): string | null {
  if (
    turn !== undefined &&
    (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
  ) {
    return `${turn.id}:${turn.status}`;
  }
  return null;
}

export function isArenaDiffStale(entry: ArenaWorkerEntry, fetchedKey?: string | null): boolean {
  if (!entry.diff) {
    return false;
  }
  const terminalKey = resolveTerminalFetchKey(entry.latestTurn);
  if (terminalKey === null) {
    return false;
  }
  if (fetchedKey !== undefined) {
    return fetchedKey !== terminalKey;
  }
  const expectedCheckpoint =
    entry.latestTurn?.endCheckpointRef ?? entry.thread?.latestCheckpointRef ?? null;
  if (expectedCheckpoint && entry.diff.headRef !== expectedCheckpoint) {
    return true;
  }
  return false;
}

export function isArenaAdoptionDisabled(params: {
  readonly isConnected: boolean;
  readonly isFinalized: boolean;
  readonly entry: Pick<ArenaWorkerEntry, "hasActiveTurn" | "hasAdoptableWorktree" | "diff"> & {
    readonly diffLoading?: boolean;
    readonly diffError?: string | null;
    readonly latestTurn?: Turn | undefined;
    readonly thread?: Pick<Thread, "status"> | undefined;
  };
  readonly isDiffStale: boolean;
  readonly adoptAllowedByEvidence?: boolean;
}): boolean {
  const status = params.entry.thread?.status;
  return (
    !params.isConnected ||
    params.isFinalized ||
    params.adoptAllowedByEvidence === false ||
    params.entry.hasActiveTurn ||
    Boolean(params.entry.diffLoading) ||
    Boolean(params.entry.diffError) ||
    status === "queued" ||
    status === "awaiting_permission" ||
    params.entry.latestTurn === undefined ||
    params.isDiffStale ||
    !params.entry.hasAdoptableWorktree ||
    (params.entry.hasAdoptableWorktree && params.entry.diff === undefined)
  );
}

export function buildArenaWorkerEntries(
  arena: ArenaGroup,
  threads: Readonly<Record<string, Thread>>,
  turns: Readonly<Record<string, Turn>>,
  diffs: Readonly<Record<string, ThreadDiffPayload>>,
  diffLoading: Readonly<Record<string, boolean>>,
  worktrees?: Readonly<Record<string, ThreadWorktreeInfo>>,
  diffError: Readonly<Record<string, string | null>> = {},
): readonly ArenaWorkerEntry[] {
  const workerIdSet = new Set(arena.workerThreadIds);
  const latestTurnByWorker = new Map<string, Turn>();
  const activeWorkerIds = new Set<string>();
  for (const turn of Object.values(turns)) {
    if (!workerIdSet.has(turn.threadId)) {
      continue;
    }
    const prev = latestTurnByWorker.get(turn.threadId);
    if (!prev || compareTurnsNewestFirst(turn, prev) < 0) {
      latestTurnByWorker.set(turn.threadId, turn);
    }
    if (
      turn.status === "requested" ||
      turn.status === "dispatched" ||
      turn.status === "streaming"
    ) {
      activeWorkerIds.add(turn.threadId);
    }
  }

  return arena.workerThreadIds.map((threadId, idx) => {
    const thread = threads[threadId];
    const engine = thread?.preferredEngine ?? arena.engines[idx] ?? "claude";
    const latestTurn = latestTurnByWorker.get(threadId);
    const hasActiveTurn = activeWorkerIds.has(threadId);
    const hasAdoptableWorktree = worktrees ? Boolean(worktrees[threadId]?.branchName) : true;
    return {
      threadId,
      engine,
      thread,
      latestTurn,
      hasActiveTurn,
      diff: diffs[threadId],
      diffLoading: Boolean(diffLoading[threadId]),
      diffError: diffError[threadId] ?? null,
      hasAdoptableWorktree,
      isWinner: arena.winnerThreadId === threadId,
    };
  });
}

export function outcome(entry: ArenaWorkerEntry) {
  const startup = startupStatus(entry.thread);
  if (startup) {
    // セットアップに失敗しても Worker は実行を続けるため、成果も併記する。
    const status = entry.thread?.startup;
    const summary =
      status?.phase === "launch_failed" && status.reason === "setup"
        ? entry.thread?.finishSummary?.trim() ||
          entry.thread?.latestCheckpointSummary?.trim() ||
          entry.latestTurn?.errorDetail
        : undefined;
    return [startup.label, startup.detail, summary].filter(Boolean).join(" · ");
  }
  return (
    entry.thread?.finishSummary?.trim() ||
    entry.thread?.latestCheckpointSummary?.trim() ||
    entry.latestTurn?.errorDetail ||
    (entry.hasActiveTurn ? tr("Work is in progress.") : tr("No summary was recorded."))
  );
}

/** Reuse the same findings on the result, the summary, and the final decision. */
export function reviewCautions(entry: ArenaWorkerEntry, checks: readonly ToolCallItem[]) {
  const findings: { label: string; detail: string }[] = [];
  if (entry.thread?.conflictThreadIds.length) {
    findings.push({
      label: tr("Conflicts detected"),
      detail: tr("Another thread changed the same files. Review the overlap before merging."),
    });
  }
  if (entry.latestTurn?.status === "failed" || entry.latestTurn?.status === "interrupted") {
    findings.push({
      label: entry.latestTurn.status === "failed" ? tr("Run failed") : tr("Run interrupted"),
      detail: tr("The latest run did not finish. Some changes may be incomplete."),
    });
  }
  if (checks.some((check) => check.status === "failed")) {
    findings.push({
      label: tr("A check failed"),
      detail: tr("A check command failed in this run. Review its output in the conversation."),
    });
  }
  if (entry.diff?.truncated) {
    findings.push({
      label: tr("Partial diff"),
      detail: tr(
        "The diff is too large to display in full. Review the remaining changes in the workspace.",
      ),
    });
  } else if (
    entry.diff?.files.length === 0 &&
    !entry.diffLoading &&
    !entry.hasActiveTurn &&
    entry.latestTurn
  ) {
    findings.push({
      label: tr("No file changes"),
      detail: tr("No files appear in this diff. A generated preview may be excluded from Git."),
    });
  }
  return findings;
}
