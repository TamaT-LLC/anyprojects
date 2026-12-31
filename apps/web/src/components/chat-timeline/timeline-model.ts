import type {
  CoordinatorViolation,
  Elicitation,
  MediaArtifact,
  TimelineItem,
} from "@anyprojects/contracts";
import { batch, createMemo, createSelector, createSignal, onCleanup, untrack } from "solid-js";
import { unwrap } from "solid-js/store";
import { createElicitationDraftManager } from "../../elicitation-form.js";
import { isMobileShell } from "../../mobile-bridge.js";
import { nextProjectAction } from "../../project-activity.js";
import { isLiveTurn } from "../../running-turn.js";
import { isPrivilegedTerminal } from "../../store.js";
import { groupCompletedSteps } from "../../timeline-groups.js";
import { resolveEffectiveCircuitState } from "../inspector-helpers.js";
import { useMediaContext } from "../MediaGallery.js";
import {
  INITIAL_VISIBLE_TIMELINE_ITEMS,
  MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS,
  partitionThreadCoordinatorViolations,
} from "./timeline-helpers.js";
import type { ChatTimelineProps } from "./timeline-props.js";

export const EMPTY_ELICITATIONS: readonly Elicitation[] = [];
const EMPTY_ELICIT_MAP: ReadonlyMap<string, readonly Elicitation[]> = new Map();

interface TurnFooterData {
  readonly turnId: string;
  readonly media?: readonly MediaArtifact[] | undefined;
  readonly elicitations?: readonly Elicitation[] | undefined;
  readonly violations?: readonly CoordinatorViolation[] | undefined;
}

const EMPTY_TURN_FOOTER_MAP: ReadonlyMap<string, TurnFooterData> = new Map();
const EMPTY_SILENT_GROUPS: ReadonlyMap<string, Map<string, string[]>> = new Map();

interface TimelineGroupsResult {
  readonly keys: readonly string[];
  readonly groups: ReadonlyMap<string, Map<string, string[]>>;
}

function areTimelineGroupsEqual(a: TimelineGroupsResult, b: TimelineGroupsResult): boolean {
  if (a === b) return true;
  if (!areStringListsEqual(a.keys, b.keys)) return false;
  if (a.groups.size !== b.groups.size) return false;
  if (a.groups.size === 0) return true;
  for (const [key, groupA] of a.groups) {
    const groupB = b.groups.get(key);
    if (!groupB || groupA.size !== groupB.size) return false;
    for (const [turnId, idsA] of groupA) {
      const idsB = groupB.get(turnId);
      if (!idsB || !areStringListsEqual(idsA, idsB)) return false;
    }
  }
  return true;
}

export function areStringListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export type TimelineModel = ReturnType<typeof createTimelineModel>;

export function createTimelineModel(props: ChatTimelineProps) {
  const elicitationDraftManager = props.elicitationDrafts ?? createElicitationDraftManager();
  if (!props.elicitationDrafts) onCleanup(() => elicitationDraftManager.clearAll());
  const mediaCtx = useMediaContext();
  const allMediaArtifacts = createMemo(
    () => props.mediaArtifacts ?? mediaCtx?.mediaArtifacts() ?? {},
  );
  const effectiveMediaSession = () => props.mediaSession ?? mediaCtx?.mediaSession;
  const effectiveDeliveryMode = () => props.mediaDeliveryMode ?? mediaCtx?.mediaDeliveryMode();
  const initialVisibleLimit = () =>
    isMobileShell() ? MOBILE_INITIAL_VISIBLE_TIMELINE_ITEMS : INITIAL_VISIBLE_TIMELINE_ITEMS;
  const [visibleLimit, setVisibleLimit] = createSignal(initialVisibleLimit());
  // Anchor the top rendered item while scrolled away from bottom so live tail appends
  // never evict older items out from under the reader.
  const [pinnedStartId, setPinnedStartId] = createSignal<string | null>(null);
  const resetTimelineWindow = () => {
    batch(() => {
      setPinnedStartId(null);
      setVisibleLimit(initialVisibleLimit());
    });
  };

  const timeline = createMemo(() => {
    const ids = props.itemIds;
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => groupCompletedSteps(ids, unwrap(props.items)));
    }
    return groupCompletedSteps(ids, props.items);
  });
  const visibleIds = createMemo(() => timeline().visible, undefined, {
    equals: areStringListsEqual,
  });
  const windowedIds = createMemo(
    () => {
      const ids = visibleIds();
      const limit = visibleLimit();
      let startIdx = Math.max(0, ids.length - limit);
      const pinned = pinnedStartId();
      if (pinned !== null) {
        const pinnedIdx = ids.indexOf(pinned);
        if (pinnedIdx !== -1 && pinnedIdx < startIdx) {
          startIdx = pinnedIdx;
        }
      }
      return startIdx === 0 ? ids : ids.slice(startIdx);
    },
    undefined,
    { equals: areStringListsEqual },
  );
  const timelineGroups = createMemo(
    (): TimelineGroupsResult => {
      const ids = windowedIds();
      const turns = props.turns;
      const compute = (itemsMap: Readonly<Record<string, TimelineItem>>): TimelineGroupsResult => {
        if (!turns || ids.length === 0) {
          return { keys: ids, groups: EMPTY_SILENT_GROUPS };
        }
        let hasSilent = false;
        for (let i = 0; i < ids.length; i += 1) {
          const item = itemsMap[ids[i] as string];
          const tid = item && "turnId" in item ? item.turnId : null;
          if (tid && turns[tid]?.disposition === "silent") {
            hasSilent = true;
            break;
          }
        }
        if (!hasSilent) {
          return { keys: ids, groups: EMPTY_SILENT_GROUPS };
        }
        const keys: string[] = [];
        const groups = new Map<string, Map<string, string[]>>();
        let group: Map<string, string[]> | undefined;
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i] as string;
          const item = itemsMap[id];
          const tid = item && "turnId" in item ? item.turnId : null;
          if (!tid || turns[tid]?.disposition !== "silent") {
            group = undefined;
            keys.push(id);
            continue;
          }
          if (!group) {
            group = new Map();
            const key = `silent:${id}`;
            groups.set(key, group);
            keys.push(key);
          }
          const list = group.get(tid);
          if (list) list.push(id);
          else group.set(tid, [id]);
        }
        return { keys, groups };
      };
      if (props.timelineVersion !== undefined) {
        void props.timelineVersion;
        const rawItems = untrack(() => unwrap(props.items));
        return compute(rawItems);
      }
      return compute(props.items);
    },
    undefined,
    { equals: areTimelineGroupsEqual },
  );
  const hiddenOlderCount = () => Math.max(0, visibleIds().length - windowedIds().length);
  const latestTurnId = createMemo(() => {
    if (props.activeTurn?.id) {
      return props.activeTurn.id;
    }
    const ids = visibleIds();
    const scan = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (let i = ids.length - 1; i >= 0; i -= 1) {
        const it = itemsMap[ids[i] ?? ""];
        if (it && it.kind !== "btwChip") {
          return it.turnId;
        }
      }
      return undefined;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => scan(unwrap(props.items)));
    }
    return scan(props.items);
  });
  const turnMediaByTurnId = createMemo(() => {
    const tid = props.thread?.id;
    const map = new Map<string, MediaArtifact[]>();
    if (!tid) {
      return map;
    }
    for (const artifact of Object.values(allMediaArtifacts())) {
      if (artifact.threadId !== tid || artifact.source.kind !== "turn") {
        continue;
      }
      const list = map.get(artifact.source.turnId);
      if (list) {
        list.push(artifact);
      } else {
        map.set(artifact.source.turnId, [artifact]);
      }
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.createdAt - b.createdAt);
    }
    return map;
  });
  const lastVisibleItemIdByTurn = createMemo(() => {
    const ids = visibleIds();
    const build = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      const map = new Map<string, string>();
      for (const id of ids) {
        const item = itemsMap[id];
        if (!item) {
          continue;
        }
        if (item.kind !== "btwChip") {
          if (item.kind === "message" && item.role === "thought" && map.has(item.turnId)) {
            continue;
          }
          map.set(item.turnId, id);
        }
      }
      return map;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => build(unwrap(props.items)));
    }
    return build(props.items);
  });
  const orphanTurnMediaEntries = createMemo(() => {
    const mediaMap = turnMediaByTurnId();
    if (mediaMap.size === 0) {
      return [];
    }
    const attached = lastVisibleItemIdByTurn();
    const suppressUnloaded = Boolean(props.hasMoreHistory);
    const activeTurnId = props.activeTurn?.id;
    const entries: Array<readonly [string, readonly MediaArtifact[]]> = [];
    for (const [turnId, artifacts] of mediaMap.entries()) {
      if (attached.has(turnId) || artifacts.length === 0) {
        continue;
      }
      if (suppressUnloaded && turnId !== activeTurnId) {
        continue;
      }
      entries.push([turnId, artifacts] as const);
    }
    return entries;
  });
  const threadViolations = createMemo(() =>
    partitionThreadCoordinatorViolations(
      props.coordinatorViolations ?? [],
      props.thread?.id,
      lastVisibleItemIdByTurn(),
      {
        suppressUnloadedTurns: Boolean(props.hasMoreHistory),
        activeTurnId: props.activeTurn?.id,
      },
    ),
  );
  const pendingThreadPermissions = createMemo(() =>
    props.newChat
      ? []
      : props.activity.permissions.filter(
          (p) => p.threadId === props.thread?.id && p.status === "pending",
        ),
  );
  const threadElicitations = createMemo(() => {
    const tid = props.thread?.id;
    if (!tid || props.newChat) {
      return [];
    }
    const list = (props.elicitations ?? []).filter((e) => e.threadId === tid);
    if (list.length <= 1) {
      return list;
    }
    return [...list].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  });
  const pendingThreadElicitations = createMemo(() =>
    threadElicitations().filter((e) => e.status === "pending"),
  );
  const hasPendingSyncElicitation = createMemo(() =>
    pendingThreadElicitations().some((e) => e.delivery === "sync"),
  );
  const partitionedSettledElicitations = createMemo(() => {
    const settled = threadElicitations().filter((e) => e.status !== "pending");
    if (settled.length === 0) {
      return {
        byToolCallId: EMPTY_ELICIT_MAP,
        byTurnId: EMPTY_ELICIT_MAP,
        orphan: EMPTY_ELICITATIONS,
      };
    }
    const byToolCallId = new Map<string, Elicitation[]>();
    const byTurnId = new Map<string, Elicitation[]>();
    const orphan: Elicitation[] = [];
    const canonicalToolCallIdByRef = new Map<string, string>();
    const ids = props.itemIds;
    const indexToolCalls = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (const id of ids) {
        const item = itemsMap[id];
        if (item?.kind === "toolCall") {
          canonicalToolCallIdByRef.set(item.id, item.id);
          if (item.acpToolCallId) {
            canonicalToolCallIdByRef.set(item.acpToolCallId, item.id);
          }
        }
      }
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      untrack(() => indexToolCalls(unwrap(props.items)));
    } else {
      indexToolCalls(props.items);
    }
    const lastByTurn = lastVisibleItemIdByTurn();
    const suppressUnloaded = Boolean(props.hasMoreHistory);
    const activeTurnId = props.activeTurn?.id;
    for (const elicit of settled) {
      const canonicalToolCallId = elicit.toolCallId
        ? canonicalToolCallIdByRef.get(elicit.toolCallId)
        : undefined;
      if (canonicalToolCallId) {
        const existing = byToolCallId.get(canonicalToolCallId);
        if (existing) existing.push(elicit);
        else byToolCallId.set(canonicalToolCallId, [elicit]);
      } else if (lastByTurn.has(elicit.turnId)) {
        const existing = byTurnId.get(elicit.turnId);
        if (existing) existing.push(elicit);
        else byTurnId.set(elicit.turnId, [elicit]);
      } else if (!suppressUnloaded || elicit.turnId === activeTurnId) {
        orphan.push(elicit);
      }
    }
    return { byToolCallId, byTurnId, orphan };
  });
  const turnFooterByItemId = createMemo<ReadonlyMap<string, TurnFooterData>>(() => {
    const mediaMap = turnMediaByTurnId();
    const elicitMap = partitionedSettledElicitations().byTurnId;
    const violationMap = threadViolations().byTurnId;
    if (mediaMap.size === 0 && elicitMap.size === 0 && violationMap.size === 0) {
      return EMPTY_TURN_FOOTER_MAP;
    }
    const lastByTurn = lastVisibleItemIdByTurn();
    const turnIds = new Set<string>([
      ...mediaMap.keys(),
      ...elicitMap.keys(),
      ...violationMap.keys(),
    ]);
    const out = new Map<string, TurnFooterData>();
    for (const turnId of turnIds) {
      const anchorItemId = lastByTurn.get(turnId);
      if (!anchorItemId) continue;
      const media = mediaMap.get(turnId);
      const elicitations = elicitMap.get(turnId);
      const violations = violationMap.get(turnId);
      if (
        (media && media.length > 0) ||
        (elicitations && elicitations.length > 0) ||
        (violations && violations.length > 0)
      ) {
        out.set(anchorItemId, {
          turnId,
          ...(media && media.length > 0 ? { media } : {}),
          ...(elicitations && elicitations.length > 0 ? { elicitations } : {}),
          ...(violations && violations.length > 0 ? { violations } : {}),
        });
      }
    }
    return out.size > 0 ? out : EMPTY_TURN_FOOTER_MAP;
  });
  const isChat = () => props.thread?.role === "chat";
  const contextBoundary = createMemo(() => {
    const start = props.thread?.chatContextStart;
    if (!start || !isChat()) return;
    const ids = visibleIds();
    const findBoundary = (itemsMap: Readonly<Record<string, TimelineItem>>) =>
      ids.findLast((id) => {
        const item = itemsMap[id];
        return (
          item && item.kind !== "btwChip" && item.ordinal !== undefined && item.ordinal < start
        );
      });
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => findBoundary(unwrap(props.items)));
    }
    return findBoundary(props.items);
  });
  const isContextBoundary = createSelector(contextBoundary);
  const isMain = () => props.thread?.role === "coordinator";
  const currentThreadPrivileged = createMemo(() =>
    props.activity.privilegedCommands.find(
      (command) => command.threadId === props.thread?.id && !isPrivilegedTerminal(command),
    ),
  );
  const next = createMemo(() =>
    !props.newChat && props.showApprovalNotice !== false && props.thread
      ? nextProjectAction(props.activity, props.thread.id)
      : null,
  );
  const welcome = () =>
    props.newChat ||
    (isMain() &&
      !props.historyLoading &&
      !props.hasMoreHistory &&
      !props.itemIds.length &&
      !props.activity.tasks.length &&
      !props.activity.independent.length &&
      !props.activity.comparing.length &&
      !props.activity.ready.length &&
      !isTurnActive());

  const canControlThread = () => props.canControlThread !== false;
  const currentEngineCircuitState = createMemo(() => {
    const eng = props.thread?.preferredEngine;
    return resolveEffectiveCircuitState(
      eng ? props.engineCircuits[eng] : undefined,
      props.circuitNowMs,
    );
  });

  const isTurnActive = () => isLiveTurn(props.activeTurn);
  const runningTool = createMemo(() => {
    if (!isTurnActive() || props.thread?.status !== "running") return;
    const ids = props.itemIds;
    const turnId = props.activeTurn?.id;
    const findRunning = (itemsMap: Readonly<Record<string, TimelineItem>>) => {
      for (let i = ids.length - 1; i >= 0; i--) {
        const item = itemsMap[ids[i] ?? ""];
        if (item?.kind === "toolCall" && item.turnId === turnId && item.status === "running") {
          return item.toolName;
        }
      }
      return undefined;
    };
    if (props.timelineVersion !== undefined) {
      void props.timelineVersion;
      return untrack(() => findRunning(unwrap(props.items)));
    }
    return findRunning(props.items);
  });

  const isPendingMessage = createSelector<ReadonlySet<string>, string>(
    () => props.pendingMessageIds,
    (id, pending) => pending.has(id),
  );

  const attachmentTarget = () =>
    props.thread
      ? { projectId: props.thread.projectId, threadId: props.uploadThreadId ?? props.thread.id }
      : undefined;
  return {
    effectiveMediaSession,
    effectiveDeliveryMode,
    timeline,
    visibleIds,
    windowedIds,
    pinnedStartId,
    setPinnedStartId,
    setVisibleLimit,
    resetTimelineWindow,
    hiddenOlderCount,
    timelineGroups,
    latestTurnId,
    turnMediaByTurnId,
    orphanTurnMediaEntries,
    threadViolations,
    pendingThreadPermissions,
    pendingThreadElicitations,
    hasPendingSyncElicitation,
    partitionedSettledElicitations,
    turnFooterByItemId,
    lastVisibleItemIdByTurn,
    isChat,
    isContextBoundary,
    isMain,
    currentThreadPrivileged,
    next,
    welcome,
    canControlThread,
    currentEngineCircuitState,
    isTurnActive,
    runningTool,
    isPendingMessage,
    attachmentTarget,
    elicitationDraftManager,
  };
}
