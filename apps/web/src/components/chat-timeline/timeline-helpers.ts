import type {
  CoordinatorViolation,
  EngineId,
  PermissionMode,
  ProjectRepository,
  Thread,
  ThreadRole,
  TimelineItem,
  Turn,
} from "@anyprojects/contracts";
import { applySlashHintToDraft } from "../../command-options.js";
import { t as tr } from "../../i18n/index.js";
import {
  parseSlashCommand,
  type SlashCommandHint,
  stripLeadingSlashCommandBody,
} from "../../slash-commands.js";

export const INITIAL_VISIBLE_TIMELINE_ITEMS = 80;
export const MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS = 60;
export const LOAD_OLDER_TIMELINE_STEP = 80;
export const MAX_CACHED_COMMAND_CATALOG_KEYS = 16;

export function touchLruKeyOrder(
  order: Set<string>,
  key: string,
  maxKeys = MAX_CACHED_COMMAND_CATALOG_KEYS,
): string[] {
  order.delete(key);
  order.add(key);
  const evicted: string[] = [];
  while (order.size > maxKeys) {
    const oldest = order.values().next().value;
    if (oldest === undefined) {
      break;
    }
    order.delete(oldest);
    evicted.push(oldest);
  }
  return evicted;
}

export function applyBoundedRecordUpdate<T>(
  prev: Readonly<Record<string, T>>,
  key: string,
  value: T,
  evictedKeys: readonly string[],
): Record<string, T> {
  const next: Record<string, T> = { ...prev, [key]: value };
  for (let i = 0; i < evictedKeys.length; i += 1) {
    const evicted = evictedKeys[i];
    if (evicted !== undefined && evicted !== key) {
      delete next[evicted];
    }
  }
  return next;
}

export interface EngineModelDraft {
  readonly model: string;
  readonly effort: string;
}

export interface AppliedEngineConfig {
  readonly model: string | null;
  readonly effort: string | null;
}

export function buildEngineModelDraftKey(threadId: string, engine: EngineId): string {
  return `${threadId}:${engine}`;
}

export function formatMiddleTruncate(value: string, maxLength: number): string {
  if (value.length <= maxLength || maxLength < 5) {
    return value;
  }
  const keep = maxLength - 1;
  const tailLen = Math.ceil(keep * 0.45);
  const headLen = keep - tailLen;
  return `${value.slice(0, headLen)}…${value.slice(value.length - tailLen)}`;
}

export function applySlashCommandToDraft(currentDraft: string, hint: SlashCommandHint): string {
  return applySlashHintToDraft(currentDraft, hint);
}

export function stripLeadingSlashCommand(currentDraft: string): string {
  return stripLeadingSlashCommandBody(currentDraft);
}

export interface SwitchEngineInput {
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}

export interface BtwSlashSubmitInput {
  readonly repoId?: string | null;
  readonly prompt: string;
  readonly engine?: EngineId;
  readonly readOnly: boolean;
  readonly fromThreadId?: string;
}

export interface ForkSlashSubmitInput {
  readonly fromTurnId?: string;
  readonly engine?: EngineId;
  readonly title?: string;
}

export interface ArenaSlashSubmitInput {
  readonly permissionMode?: PermissionMode | null;
  readonly repoId?: string | null;
  readonly requestPreview?: boolean;
  readonly engines: readonly EngineId[];
  readonly prompt: string;
}

export function shouldShowTurnFailureAlert(
  thread: Pick<Thread, "id"> | undefined,
  activeTurn: Pick<Turn, "threadId" | "status"> | undefined,
  newChat?: boolean,
): boolean {
  return Boolean(
    !newChat &&
      thread &&
      activeTurn &&
      activeTurn.threadId === thread.id &&
      activeTurn.status === "failed",
  );
}

export function shouldShowTurnInterruptedAlert(
  thread: Pick<Thread, "id"> | undefined,
  activeTurn:
    | (Pick<Turn, "threadId" | "status"> & { readonly errorDetail?: string | null })
    | undefined,
  newChat?: boolean,
): boolean {
  if (!newChat && thread && activeTurn && activeTurn.threadId === thread.id) {
    if (activeTurn.status !== "interrupted") {
      return false;
    }
    if (
      activeTurn.errorDetail === "cancelled_by_user" ||
      activeTurn.errorDetail === "worktree_removed"
    ) {
      return false;
    }
    return true;
  }
  return false;
}

export const RESUME_INTERRUPTED_TURN_PROMPT =
  "The previous turn was interrupted. Inspect the worktree and latest progress, then continue and finish the remaining work.";

export function isEmptyCompletedTurn(
  turn:
    | (Pick<Turn, "id" | "threadId" | "status"> & {
        readonly triggerKind?: Turn["triggerKind"];
      })
    | undefined,
  itemIds: readonly string[],
  items: Readonly<Record<string, TimelineItem>>,
  hasTurnMedia: boolean,
): boolean {
  if (turn?.status !== "completed" || hasTurnMedia) {
    return false;
  }
  if (turn.triggerKind !== undefined && turn.triggerKind !== "user") {
    return false;
  }
  let sawUserMessage = false;
  for (const id of itemIds) {
    const item = items[id];
    if (!item || item.kind === "btwChip" || item.turnId !== turn.id) {
      continue;
    }
    if (item.kind !== "message") {
      return false;
    }
    if (item.role === "user") {
      sawUserMessage = true;
    } else if (
      (item.role === "assistant" || item.role === "thought") &&
      item.text.trim().length > 0
    ) {
      return false;
    }
  }
  return sawUserMessage;
}

export function findLastUserPromptForTurn(
  turnId: string | undefined,
  itemIds: readonly string[],
  items: Readonly<Record<string, TimelineItem>>,
): string | null {
  if (!turnId) {
    return null;
  }
  let lastText: string | null = null;
  for (const id of itemIds) {
    const item = items[id];
    if (item?.kind === "message" && item.turnId === turnId && item.role === "user") {
      const trimmed = item.text.trim();
      if (trimmed.length > 0) {
        lastText = trimmed;
      }
    }
  }
  return lastText;
}

export function formatCoordinatorViolationHeading(
  violation: Pick<CoordinatorViolation, "kind" | "revertedFiles">,
  threadRole?: ThreadRole,
): string {
  switch (violation.kind) {
    case "disallowed_tool":
      return threadRole === "worker"
        ? tr("Read-only worker policy blocked tool")
        : tr("Tool blocked by Coordinator policy");
    case "dirty_worktree":
      return violation.revertedFiles && violation.revertedFiles.length > 0
        ? tr("Coordinator edits reverted")
        : tr("Coordinator read-only worktree modified");
    case "wall_clock_exceeded":
      return tr("Coordinator turn time budget exceeded");
  }
}

export function partitionThreadCoordinatorViolations(
  violations: readonly CoordinatorViolation[],
  threadId: string | undefined,
  lastVisibleItemIdByTurn: ReadonlyMap<string, string>,
  options?: {
    readonly suppressUnloadedTurns?: boolean;
    readonly activeTurnId?: string | undefined;
  },
): {
  readonly byTurnId: ReadonlyMap<string, readonly CoordinatorViolation[]>;
  readonly orphan: readonly CoordinatorViolation[];
} {
  const byTurnId = new Map<string, CoordinatorViolation[]>();
  const orphan: CoordinatorViolation[] = [];
  if (!threadId || violations.length === 0) {
    return { byTurnId, orphan };
  }
  const suppressUnloaded = options?.suppressUnloadedTurns === true;
  const activeTurnId = options?.activeTurnId;
  for (const violation of violations) {
    if (violation.threadId !== threadId) {
      continue;
    }
    if (violation.turnId && lastVisibleItemIdByTurn.has(violation.turnId)) {
      const existing = byTurnId.get(violation.turnId);
      if (existing) {
        existing.push(violation);
      } else {
        byTurnId.set(violation.turnId, [violation]);
      }
    } else if (!suppressUnloaded || !violation.turnId || violation.turnId === activeTurnId) {
      orphan.push(violation);
    }
  }
  return { byTurnId, orphan };
}

/** 切断した Worker 自体への送信と、独立した新しい作業の開始を区別する。 */
export function resolveDraftRepository(
  thread: Pick<Thread, "id" | "repoId"> | undefined,
  repositories: readonly Pick<ProjectRepository, "id" | "isPrimary" | "kind">[],
  selected: string | null | undefined,
  text: string,
) {
  const parsed = parseSlashCommand(text);
  const primary = repositories.find((repo) => repo.isPrimary)?.id;
  const inherited = thread?.repoId === undefined ? primary : thread.repoId;
  const repoId = selected === undefined ? inherited : selected;
  const disconnected = !!thread?.repoId && !repositories.some((repo) => repo.id === thread.repoId);
  const needsReconnect =
    disconnected &&
    (parsed.kind === "prompt" ||
      parsed.kind === "fork" ||
      (parsed.kind === "btw" && parsed.fromThreadId === thread.id));
  const isArena =
    parsed.kind === "arena" || (parsed.kind === "error" && parsed.command === "/arena");
  const sideTask =
    parsed.kind === "btw"
      ? !parsed.fromThreadId
      : parsed.kind === "error" &&
        (parsed.command === "/btw" || parsed.command === "/ask") &&
        !/\s--from(?:=|\s|$)/.test(text);
  const git = repositories.filter((r) => r.kind !== "folder");
  const arenaRepoId = repositories.some((r) => r.id === repoId && r.kind === "folder")
    ? git[0]?.id
    : (repoId ?? git.find((r) => r.isPrimary)?.id ?? git[0]?.id);
  const showTarget = isArena
    ? git.length > 0
    : sideTask && (repositories.length > 0 || disconnected || !!repoId);
  return { parsed, repoId, arenaRepoId, isArena, showTarget, needsReconnect };
}
