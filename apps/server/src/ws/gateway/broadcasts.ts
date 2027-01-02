import type { GroupProjection, ProjectIntakeCard } from "@anyprojects/contracts";
import type { ExecutedCommandResult } from "../../runtime/command-queue.js";
import { isClientStillAuthorized } from "./auth.js";
import {
  broadcastLocks,
  releasePreview,
  replayReadiness,
  sidebarFrame,
  updateClientSubscription,
} from "./client-index.js";
import type { ClientSubscriptionState, SnapshotBroadcastCache } from "./client-state.js";
import { sendSerializedFrame } from "./delivery.js";
import type { GatewayState } from "./gateway-state.js";
import { evictHiddenMediaSessions } from "./media-e2ee.js";
import { WebSocket } from "./platform.js";
import {
  CHAT_SCOPE,
  isHidden,
  type Project,
  type ProjectionOp,
  type ServerFrame,
} from "./protocol.js";
import {
  changedIntakeCards,
  createSnapshotBroadcastCache,
  flushGroupStream,
  groupClosedCounts,
  groupProjection,
  MAX_DELTA_REPLAY_BATCH,
  refreshGroupViews,
  scopedOps,
  supervisorProject,
} from "./subscriptions.js";
import { flushMessageToClients, markMessageCompleted } from "./utf16-stream.js";

const MAX_DELTA_HISTORY_PROJECTS = 12;

function projectionThreadId(op: ProjectionOp, state: ExecutedCommandResult["state"]) {
  switch (op.op) {
    case "thread.upserted":
      return op.thread.id;
    case "turn.upserted":
      return op.turn.threadId;
    case "message.completed":
    case "message.interrupted":
    case "message.modelUpdated":
      return state.messages[op.id]?.threadId;
    case "message.started":
    case "toolCall.upserted":
    case "htmlArtifact.presented":
      return op.item.threadId;
    case "permission.upserted":
      return op.permission.threadId;
    case "elicitation.upserted":
      return op.elicitation.threadId;
    case "decision.upserted":
      return op.decision.threadId;
    case "coordinator.violationRecorded":
      return op.violation.threadId;
    case "privilegedCommand.upserted":
      return op.command.threadId;
    case "btw.spawned":
    case "btw.updated":
      return op.chip.threadId;
    default:
      return "threadId" in op ? op.threadId : undefined;
  }
}

function isSupervisor(client: ClientSubscriptionState) {
  return client.authContext?.mode === "remote" && client.authContext.scope === "supervisor";
}

// サイドバーの共通 JSON を権限ごとに一度だけ作る。
function sidebarForClients(gateway: GatewayState, result: ExecutedCommandResult) {
  const sidebar = sidebarFrame(gateway);
  const full = JSON.stringify({ ...sidebar, groupClosedCounts: groupClosedCounts(result.state) });
  let limited: string | undefined;
  return (client: ClientSubscriptionState) => {
    if (!isSupervisor(client)) return full;
    limited ??= JSON.stringify({
      ...sidebar,
      projects: sidebar.projects?.map((p) => supervisorProject(result.state, p)),
    });
    return limited;
  };
}

// supervisor の投影が変わるのは、利用中の親の表示名または可視性が変わったときだけ。
// 非表示になった ID は削除通知にも載せず、可視リストを置換する。
function supervisorGroupChanges(result: ExecutedCommandResult): GroupProjection | undefined {
  const { state, previousState } = result;
  const ids = new Set<string>();
  for (const e of result.events) {
    if (e.eventType === "RepoGroupCreated" || e.eventType === "RepoGroupUpdated")
      ids.add(e.payload.group.id);
    if (
      e.eventType === "ProjectCreated" ||
      e.eventType === "ProjectGroupAssigned" ||
      e.eventType === "ProjectClosed" ||
      (e.eventType === "LibraryItemChanged" && e.payload.target.kind === "project")
    ) {
      const old = previousState?.projects[e.projectId]?.repoGroupId;
      const next = state.projects[e.projectId]?.repoGroupId;
      if (old) ids.add(old);
      if (next) ids.add(next);
    }
  }
  if (!ids.size) return;
  if (!previousState) return groupProjection(state, true, "");
  const visible = (s: typeof state, id: string) => {
    const g = s.repoGroups[id];
    return g &&
      !isHidden(g) &&
      Object.values(s.projects).some((p) => p.repoGroupId === id && !isHidden(p))
      ? g.name
      : undefined;
  };
  const repoGroups: Record<string, { id: string; name: string }> = {};
  for (const id of ids) {
    const name = visible(state, id);
    if (visible(previousState, id) === name) continue;
    if (name === undefined) return groupProjection(state, true, "");
    repoGroups[id] = { id, name };
  }
  if (Object.keys(repoGroups).length) return { groupPatch: true, repoGroups };
}

function broadcastGroupChanges(
  gateway: GatewayState,
  result: ExecutedCommandResult,
  opsByProject?: Map<string, ProjectionOp[]>,
) {
  const changes = changedIntakeCards(result);
  const groups = result.events.filter(
    (e) => e.eventType === "RepoGroupCreated" || e.eventType === "RepoGroupUpdated",
  );
  const limited = opsByProject ? undefined : supervisorGroupChanges(result);
  if (!changes.size && !groups.length && !limited) return;
  const metadata: GroupProjection = groups.length
    ? {
        groupPatch: true,
        repoGroups: Object.fromEntries(groups.map((e) => [e.payload.group.id, e.payload.group])),
        repoGroupRepositories: Object.fromEntries(
          groups.flatMap((e) => e.payload.repositories.map((r) => [r.id, r])),
        ),
      }
    : {};
  if (opsByProject)
    for (const [id, change] of changes) {
      const list = opsByProject.get(id) ?? [];
      list.push({ op: "repoGroups.changed", ...change });
      opsByProject.set(id, list);
    }
  // 他の Project の配送カードは現在の購読 seq を進めずサイドバーへ送る。
  const frames = new Map<string, string>();
  for (const client of gateway.subscribedClients) {
    if (client.ws.readyState !== WebSocket.OPEN || !isClientStillAuthorized(gateway, client))
      continue;
    const supervisor = isSupervisor(client);
    if (supervisor ? !limited : !groups.length && !changes.size) continue;
    const own = opsByProject && changes.has(client.projectId) ? client.projectId : undefined;
    if (own && changes.size === 1 && !groups.length) continue;
    const global = client.projectId === "@global";
    const key = JSON.stringify([supervisor, global, own]);
    let json = frames.get(key);
    if (!json) {
      const cards: Record<string, ProjectIntakeCard> = {};
      const removed: string[] = [];
      if (!supervisor)
        for (const [projectId, change] of changes) {
          if (projectId === own) continue;
          for (const card of Object.values(change.projectIntakes ?? {})) {
            const { excerpt, excerptTurnId, ...safe } = card;
            cards[card.id] = global ? safe : card;
          }
          if (change.removedIntakeIds) removed.push(...change.removedIntakeIds);
        }
      const patch = supervisor
        ? limited
        : ({
            ...metadata,
            groupPatch: true,
            ...(Object.keys(cards).length ? { projectIntakes: cards } : {}),
            ...(removed.length ? { removedIntakeIds: removed } : {}),
          } satisfies GroupProjection);
      json = JSON.stringify({
        t: "threadSummaries",
        summaries: [],
        ...patch,
      } satisfies ServerFrame);
      frames.set(key, json);
    }
    sendSerializedFrame(gateway, client, json);
  }
}

function refreshLibrary(gateway: GatewayState, result: ExecutedCommandResult): void {
  evictHiddenMediaSessions(gateway, result.state);
  if (result.events.length === 0) {
    return;
  }
  const affected = new Set<string>();
  for (const event of result.events) {
    affected.add(event.projectId);
  }
  const singleAffectedSameCommand = affected.size === 1 && affected.has(result.command.projectId);
  for (const id of affected) {
    gateway.deltaHistory.delete(id);
    gateway.lastSeqByProject.set(
      id,
      singleAffectedSameCommand ? result.seq : gateway.mainDb.readLatestSeq(id),
    );
  }
  if (gateway.subscribedClients.size === 0) {
    return;
  }
  const snapshotCache = createSnapshotBroadcastCache();
  let serializedSidebar: ReturnType<typeof sidebarForClients> | undefined;
  for (const client of Array.from(gateway.subscribedClients)) {
    if (
      !gateway.clients.has(client.ws) ||
      !client.subscribed ||
      client.ws.readyState !== WebSocket.OPEN
    ) {
      continue;
    }
    if (affected.has(client.projectId)) {
      const liveThreads: string[] = [];
      for (const id of client.liveThreads) {
        const thread = result.state.threads[id];
        if (thread?.projectId === client.projectId && !isHidden(thread)) {
          liveThreads.push(id);
        }
      }
      gateway.hooks.handleSubscribe(
        client,
        {
          t: "subscribe",
          projectId: client.projectId,
          liveThreads,
          ...(client.excludeArchivedHistory ? { excludeArchivedHistory: true } : {}),
        },
        { snapshotCache },
      );
    } else {
      serializedSidebar ??= sidebarForClients(gateway, result);
      sendSerializedFrame(gateway, client, serializedSidebar(client));
    }
  }
}

export function handleCommittedCommand(gateway: GatewayState, result: ExecutedCommandResult): void {
  if (result.events.length) {
    const affected = new Set<string>();
    for (const event of result.events) {
      affected.add(event.projectId);
      // 後続の手動操作でも先行 Project のクローズ阻害件数が変わる。
      if (
        event.eventType === "ProjectIntakeReleased" ||
        event.eventType === "ProjectIntakeReservationCancelled"
      ) {
        const receipt = result.state.groupDispatchReceipts[event.payload.dispatchId];
        for (const d of receipt?.deliveries ?? []) affected.add(d.projectId);
      }
      const group = result.state.projects[event.projectId]?.repoGroupId;
      if (group) affected.add(group);
    }
    for (const client of gateway.subscribedClients) {
      if (client.ws.readyState === WebSocket.OPEN && !isSupervisor(client))
        refreshGroupViews(gateway, client, result.state, affected);
    }
  }
  // 移動や非表示の差分だけでは履歴を再構成できない。関係する購読を同じコミットで更新する。
  if (
    result.events.some(
      (e) =>
        e.eventType === "ProjectGroupAssigned" ||
        e.eventType === "RepoGroupUpdated" ||
        e.eventType === "RepoGroupCreated" ||
        e.eventType === "ProjectClosed",
    ) ||
    result.events.some((e) => e.eventType === "ProjectCreated" && e.payload.project.repoGroupId) ||
    result.command.type === "TrashPastArenas" ||
    result.command.type === "TrashArchivedWorkers" ||
    result.command.type === "ManageLibraryItem" ||
    result.command.type === "MoveChat" ||
    (result.command.type === "SendPrompt" && result.events.some((e) => e.eventType === "ChatMoved"))
  ) {
    broadcastLocks(gateway);
    broadcastGroupChanges(gateway, result);
    refreshLibrary(gateway, result);
    return;
  }
  const roots = new Set(
    Object.values(result.state.repoGroups ?? {}).flatMap((g) =>
      g.coordinatorThreadId ? [g.coordinatorThreadId] : [],
    ),
  );
  const ops = roots.size
    ? result.ops.filter((op) => {
        const threadId = projectionThreadId(op, result.state);
        if (!threadId || !roots.has(threadId)) return true;
        if (op.op === "message.started" && op.item.status === "streaming")
          gateway.owner.registerLiveMessage(op.item.id, CHAT_SCOPE, threadId, op.item.turnId);
        if (op.op === "message.completed" || op.op === "message.interrupted") {
          const entry = gateway.liveBuffers.get(op.id);
          if (entry) {
            if (op.op === "message.completed") flushGroupStream(gateway, entry, true);
            entry.completed = true;
            gateway.dirtyLiveBuffers.delete(entry);
          }
          gateway.liveBuffers.delete(op.id);
          markMessageCompleted(gateway, op.id);
        }
        return false;
      })
    : result.ops;
  if (ops.length === 0 && result.prevSeq >= result.seq) {
    return;
  }

  // Invariant I3: Flush remaining stream tail BEFORE emitting `message.completed`,
  // and finalize/delete live buffers so no stream frame can ever follow completion.
  for (const op of ops) {
    if (op.op === "message.completed") {
      const entry = gateway.liveBuffers.get(op.id);
      if (entry && !entry.completed) {
        flushMessageToClients(gateway, entry, true);
        entry.completed = true;
      }
      if (entry) {
        gateway.dirtyLiveBuffers.delete(entry);
      }
      gateway.liveBuffers.delete(op.id);
      markMessageCompleted(gateway, op.id);
    } else if (op.op === "message.interrupted") {
      const entry = gateway.liveBuffers.get(op.id);
      if (entry) {
        entry.completed = true;
        gateway.dirtyLiveBuffers.delete(entry);
      }
      gateway.liveBuffers.delete(op.id);
      markMessageCompleted(gateway, op.id);
    }
  }

  if (gateway.previewClients.size > 0) {
    for (const client of gateway.previewClients) {
      if (
        client.preview &&
        !client.preview.isCurrent(result.state, client.projectId, gateway.dataDir)
      ) {
        releasePreview(gateway, client);
      }
    }
  }

  const defaultProjectId = result.command.projectId;
  const resolveOpProjectId = (op: ProjectionOp): string | null => {
    switch (op.op) {
      case "circuit.updated":
        return null;
      case "repositories.changed":
        return op.projectId;
      case "project.upserted":
        return op.project.id;
      case "thread.upserted":
        return op.thread.projectId;
      case "turn.upserted":
        return result.state.threads[op.turn.threadId]?.projectId ?? defaultProjectId;
      case "message.started":
        return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
      case "message.modelUpdated":
      case "message.completed":
      case "message.interrupted": {
        const msg = result.state.messages[op.id];
        return (
          (msg ? result.state.threads[msg.threadId]?.projectId : undefined) ?? defaultProjectId
        );
      }
      case "htmlArtifact.presented":
      case "toolCall.upserted":
        return result.state.threads[op.item.threadId]?.projectId ?? defaultProjectId;
      case "privilegedCommand.upserted":
        return op.command.projectId;
      case "permission.upserted":
        return result.state.threads[op.permission.threadId]?.projectId ?? defaultProjectId;
      case "elicitation.upserted":
        return result.state.threads[op.elicitation.threadId]?.projectId ?? defaultProjectId;
      case "btw.spawned":
      case "btw.updated":
        return (
          result.state.threads[op.chip.threadId]?.projectId ??
          result.state.threads[op.chip.workerThreadId]?.projectId ??
          defaultProjectId
        );
      case "workRequest.upserted":
        return op.workRequest.projectId;
      case "task.upserted":
        return op.task.projectId;
      case "arena.upserted":
        return op.arena.projectId;
      case "failover.upserted":
        return op.suggestion.projectId;
      case "pr.created":
        return result.state.threads[op.pr.threadId]?.projectId ?? defaultProjectId;
      case "worktree.created":
        return result.state.threads[op.worktree.threadId]?.projectId ?? defaultProjectId;
      case "worktree.removed":
      case "conflicts.updated":
      case "inbox.summaryUpdated":
        return result.state.threads[op.threadId]?.projectId ?? defaultProjectId;
      case "context.docUpdated":
        return op.doc.projectId;
      case "context.entryAppended":
        return op.entry.projectId;
      case "context.curated":
        return op.change.proposal.projectId;
      case "context.curationProposalUpserted":
      case "context.proposalUpserted":
        return op.proposal.projectId;
      case "coordinator.violationRecorded":
        return op.violation.projectId;
      case "verificationSpec.upserted":
        return op.spec.projectId;
      case "verificationRun.upserted":
        return op.run.projectId;
      case "reviewVerdict.recorded":
        return op.verdict.projectId;
      case "decision.upserted":
        return op.decision.projectId ?? CHAT_SCOPE;
      case "plan.upserted":
        return op.plan.projectId;
      case "integrationTrain.upserted":
        return op.train.projectId;
      case "workspaceVerificationRun.upserted":
        return op.run.projectId;
      case "mediaArtifact.recorded":
      case "mediaArtifact.evicted":
        return op.projectId ?? CHAT_SCOPE;
      default:
        return defaultProjectId;
    }
  };

  const opsByProject = new Map<string, ProjectionOp[]>();
  const globalCircuitOps: ProjectionOp[] = [];
  for (const op of ops) {
    const targetProj = resolveOpProjectId(op);
    if (targetProj === null) {
      globalCircuitOps.push(op);
      continue;
    }
    const list = opsByProject.get(targetProj) ?? [];
    list.push(op);
    opsByProject.set(targetProj, list);
  }

  if (globalCircuitOps.length > 0) {
    const targetProjects = new Set<string>([
      defaultProjectId,
      ...opsByProject.keys(),
      ...Object.keys(result.state.projects),
    ]);
    for (const client of gateway.clients.values()) {
      if (client.subscribed && client.ws.readyState === WebSocket.OPEN && client.projectId) {
        targetProjects.add(client.projectId);
      }
    }
    for (const projId of targetProjects) {
      const list = opsByProject.get(projId) ?? [];
      opsByProject.set(projId, [...globalCircuitOps, ...list]);
    }
  }

  if (opsByProject.size === 0 && result.prevSeq < result.seq) {
    // 2 通目以降は @chats のイベントだけが進む。受付スコープ @global の seq を進めない。
    opsByProject.set(result.command.type === "SendGroupPrompt" ? CHAT_SCOPE : defaultProjectId, []);
  }

  broadcastGroupChanges(gateway, result, opsByProject);
  const singleProjectSameCommand = opsByProject.size === 1 && opsByProject.has(defaultProjectId);
  const firstCommitSeq = Math.max(1, result.seq - Math.max(0, result.events.length - 1));
  let snapshotCache: SnapshotBroadcastCache | undefined;

  for (const [projId, projOps] of opsByProject.entries()) {
    const projSeq = singleProjectSameCommand ? result.seq : gateway.mainDb.readLatestSeq(projId);
    const trackedPrevSeq = gateway.lastSeqByProject.get(projId);
    const projPrevSeq =
      projId === defaultProjectId
        ? result.prevSeq
        : gateway.mainDb.readLatestSeqBefore(projId, firstCommitSeq);

    if (projPrevSeq !== undefined && projPrevSeq < projSeq) {
      let history = gateway.deltaHistory.get(projId);
      if (history) {
        gateway.deltaHistory.delete(projId);
      } else {
        history = [];
      }
      history.push({
        projectId: projId,
        prevSeq: projPrevSeq,
        seq: projSeq,
        ops: projOps,
      });
      if (history.length >= MAX_DELTA_REPLAY_BATCH * 2) {
        history.splice(0, history.length - MAX_DELTA_REPLAY_BATCH);
      }
      gateway.deltaHistory.set(projId, history);
      while (gateway.deltaHistory.size > MAX_DELTA_HISTORY_PROJECTS) {
        const oldestProjectId = gateway.deltaHistory.keys().next().value;
        if (oldestProjectId === undefined) {
          break;
        }
        gateway.deltaHistory.delete(oldestProjectId);
      }
    }
    gateway.lastSeqByProject.set(projId, Math.max(trackedPrevSeq ?? 0, projSeq));

    let hasMessageLifecycleOp = false;
    for (const op of projOps) {
      if (op.op === "message.started" && op.item.status === "streaming") {
        gateway.owner.registerLiveMessage(op.item.id, projId, op.item.threadId, op.item.turnId);
        hasMessageLifecycleOp = true;
      } else if (op.op === "message.completed" || op.op === "message.interrupted") {
        hasMessageLifecycleOp = true;
      }
    }

    // If any client was subscribed to empty "" before any project existed and a project was just created,
    // attach them to the newly created project automatically so they receive the delta seamlessly.
    if (result.command.type === "CreateProject" && projId === defaultProjectId) {
      const emptyClients = gateway.clientsByProject.get("");
      if (emptyClients && emptyClients.size > 0) {
        for (const client of Array.from(emptyClients)) {
          if (!gateway.clients.has(client.ws) || client.ws.readyState !== WebSocket.OPEN) {
            continue;
          }
          if (!isClientStillAuthorized(gateway, client)) {
            continue;
          }
          const nextThreads = new Set(client.liveThreads);
          nextThreads.add(result.command.primaryThreadId);
          updateClientSubscription(gateway, client, true, projId, nextThreads);
        }
      }
    }

    const projectClients = gateway.clientsByProject.get(projId);
    if (!projectClients || projectClients.size === 0) {
      continue;
    }

    let serializedDelta: string | null = null;
    const canSendDelta = projPrevSeq !== undefined && projPrevSeq < projSeq;

    for (const client of projectClients) {
      if (client.ws.readyState !== WebSocket.OPEN) {
        continue;
      }

      if (canSendDelta && client.lastSentSeq === projPrevSeq) {
        if (serializedDelta === null) {
          const deltaFrame: ServerFrame = {
            t: "delta",
            prevSeq: projPrevSeq,
            seq: projSeq,
            ops: projOps,
          };
          serializedDelta = JSON.stringify(deltaFrame);
        }
        const supervisor =
          client.authContext?.mode === "remote" && client.authContext.scope === "supervisor";
        const json = supervisor
          ? JSON.stringify({
              t: "delta",
              prevSeq: projPrevSeq,
              seq: projSeq,
              ops: scopedOps(result.state, true, projId, projOps),
            })
          : serializedDelta;
        if (!sendSerializedFrame(gateway, client, json)) {
          continue;
        }
        client.lastSentSeq = projSeq;

        if (hasMessageLifecycleOp) {
          for (const op of projOps) {
            if (op.op === "message.started" && op.item.status === "streaming") {
              client.sentOff.set(op.item.id, op.item.text.length);
            } else if (op.op === "message.completed" || op.op === "message.interrupted") {
              client.sentOff.delete(op.id);
            }
          }
        }
      } else if (client.lastSentSeq < projSeq) {
        snapshotCache ??= createSnapshotBroadcastCache();
        const snap = gateway.hooks.buildSerializedSnapshotFrame(
          client,
          projId,
          undefined,
          snapshotCache,
          undefined,
          client.excludeArchivedHistory === true,
          client.liveThreads,
        );
        if (!sendSerializedFrame(gateway, client, snap.json)) {
          continue;
        }
        client.lastSentSeq = snap.seq;
        gateway.lastSeqByProject.set(
          projId,
          Math.max(gateway.lastSeqByProject.get(projId) ?? 0, snap.seq),
        );
        client.sentOff.clear();
        for (const [mid, len] of snap.streamingLengths) {
          client.sentOff.set(mid, len);
        }
        replayReadiness(gateway, client);
      }
    }
  }

  if (gateway.subscribedClients.size === 0) {
    return;
  }

  if (ops.some((op) => op.op === "repositories.changed" || op.op === "arena.upserted")) {
    const sidebar = sidebarForClients(gateway, result);
    for (const client of gateway.subscribedClients)
      sendSerializedFrame(gateway, client, sidebar(client));
  }
  if (
    ops.some(
      (op) =>
        op.op === "repositories.changed" ||
        op.op === "thread.upserted" ||
        op.op === "project.upserted",
    )
  )
    broadcastLocks(gateway);
  const summaryThreadIdsByProject = new Map<string, Set<string>>();
  const addSummaryThread = (projectId: string, threadId: string) => {
    let set = summaryThreadIdsByProject.get(projectId);
    if (!set) {
      set = new Set();
      summaryThreadIdsByProject.set(projectId, set);
    }
    set.add(threadId);
  };
  const upsertedProjects = new Map<string, Project>();
  for (const op of ops) {
    if (op.op === "thread.upserted") {
      addSummaryThread(op.thread.projectId, op.thread.id);
    } else if (op.op === "turn.upserted") {
      addSummaryThread(
        result.state.threads[op.turn.threadId]?.projectId ?? defaultProjectId,
        op.turn.threadId,
      );
    } else if (op.op === "privilegedCommand.upserted") {
      addSummaryThread(op.command.projectId, op.command.threadId);
    } else if (op.op === "permission.upserted") {
      addSummaryThread(
        result.state.threads[op.permission.threadId]?.projectId ?? defaultProjectId,
        op.permission.threadId,
      );
    } else if (op.op === "htmlArtifact.presented" && op.item.kind === "interactive") {
      addSummaryThread(op.item.projectId, op.item.threadId);
    } else if (op.op === "elicitation.upserted") {
      addSummaryThread(
        result.state.threads[op.elicitation.threadId]?.projectId ?? defaultProjectId,
        op.elicitation.threadId,
      );
    } else if (op.op === "conflicts.updated") {
      addSummaryThread(
        result.state.threads[op.threadId]?.projectId ?? defaultProjectId,
        op.threadId,
      );
    } else if (op.op === "worktree.created") {
      addSummaryThread(
        result.state.threads[op.worktree.threadId]?.projectId ?? defaultProjectId,
        op.worktree.threadId,
      );
    } else if (op.op === "worktree.removed") {
      addSummaryThread(
        result.state.threads[op.threadId]?.projectId ?? defaultProjectId,
        op.threadId,
      );
    } else if (op.op === "project.upserted") {
      upsertedProjects.set(op.project.id, op.project);
    }
  }

  if (summaryThreadIdsByProject.size > 0 || upsertedProjects.size > 0) {
    // liveThreads 外の本文は届かないため、同じ購読範囲にも完了位置を配信する。
    const ids = Array.from(summaryThreadIdsByProject.values()).flatMap((set) => [...set]);
    const summaries = ids.length ? gateway.mainDb.readThreadSummariesByIds(ids) : [];
    const projects = [...upsertedProjects.values()];
    if (!summaries.length && !projects.length) return;
    const serialized = JSON.stringify({
      t: "threadSummaries",
      ...gateway.mainDb.readSpaceCatalogSummaries(),
      summaries,
      ...(projects.length ? { projects } : {}),
    } satisfies ServerFrame);
    for (const client of gateway.subscribedClients) {
      if (client.ws.readyState === WebSocket.OPEN) {
        if (
          projects.some((p) => p.repoGroupId) &&
          client.authContext?.mode === "remote" &&
          client.authContext.scope === "supervisor"
        )
          gateway.hooks.sendFrame(client.ws, {
            t: "threadSummaries",
            summaries,
            projects: projects.map((p) => supervisorProject(result.state, p)),
            ...groupProjection(result.state, true, client.projectId),
          });
        else sendSerializedFrame(gateway, client, serialized);
      }
    }
  }
}
