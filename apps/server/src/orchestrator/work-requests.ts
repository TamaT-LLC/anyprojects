import {
  type Command,
  type CoordinatorPromptIntake,
  type DomainEvent,
  getGithubPrOneShotWatch,
  isWorkRequestOutcome,
  parseGithubPrWatchRun,
  type WorkRequest,
  type WorkRequestOutcome,
  type WorkRequestWait,
} from "@anyprojects/contracts";
import { OrchestratorError } from "./errors.js";
import type { DecisionContext, OrchestratorState } from "./state-machine.js";
import { isTurnActive } from "./turn-status.js";
import {
  belongsToRequest,
  deriveWorkRequestView,
  latestUserMessage,
  requestThreads,
} from "./work-request-view.js";

function line(value: unknown, field: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.trim().length > 160 ||
    /[\r\n]/.test(value)
  )
    throw new OrchestratorError("INVALID_INPUT", `${field} must be one line of 1-160 characters`);
  return value.trim();
}

function linkPrompt(
  state: OrchestratorState,
  request: WorkRequest,
  prompt: CoordinatorPromptIntake,
): WorkRequest {
  return {
    ...request,
    closure: null,
    waits: request.waits.filter((wait) => {
      if (wait.kind !== "await_reply") return true;
      // 明示返信は SendPrompt で即時に処理する。後から整理する発話は受付順で判定する。
      if (prompt.targetWorkRequestId === request.id) return false;
      if (prompt.createdAt !== wait.requestedAt) return prompt.createdAt < wait.requestedAt;
      const asked = wait.requestedInTurnId ? state.turns[wait.requestedInTurnId] : undefined;
      const received = state.turns[prompt.turnId];
      if (
        asked?.ordinal !== undefined &&
        received?.ordinal !== undefined &&
        asked.threadId === received.threadId
      )
        return received.ordinal <= asked.ordinal;
      return true;
    }),
    originTurnId: request.originTurnId ?? prompt.turnId,
    originMessageId: request.originMessageId ?? prompt.userMessageId,
  };
}

function close(
  state: OrchestratorState,
  request: WorkRequest,
  now: number,
  closedBy: "user" | "coordinator",
  outcome: WorkRequestOutcome = "completed",
  summary?: string,
): WorkRequest {
  if (!isWorkRequestOutcome(outcome))
    throw new OrchestratorError("INVALID_INPUT", "Invalid close outcome");
  if (request.closure) throw new OrchestratorError("INVALID_STATE", "Already closed");
  const latest = latestUserMessage(state, request.projectId);
  const blockers = [...deriveWorkRequestView(state, request, latest).closeBlockers];
  if (closedBy === "coordinator" && request.next !== null) blockers.push("next");
  if (blockers.length)
    throw new OrchestratorError("INVALID_STATE", `Cannot close: ${blockers.join(", ")}`, {
      closeBlockers: blockers,
    });
  return {
    ...request,
    closure: {
      closedBy,
      outcome,
      closedAt: now,
      summary: summary ?? null,
      closedAfterUserMessageId: latest?.userMessageId ?? null,
    },
  };
}

type Watch = Extract<WorkRequestWait, { kind: "pr_watch" }>;
function samePr(a: WorkRequestWait, b: Watch) {
  return (
    a.kind === "pr_watch" &&
    a.repo.toLowerCase() === b.repo.toLowerCase() &&
    a.prNumber === b.prNumber
  );
}

type WorkTool = Extract<
  Command,
  {
    type:
      | "SpawnWorkerFromMcp"
      | "StartArena"
      | "SubmitExecutionPlan"
      | "SteerWorker"
      | "CreateSubscription"
      | "UpdateSubscription";
  }
>;

function toolLinks(command: WorkTool, state: OrchestratorState) {
  const lineage: string[] = [];
  const threadIds: string[] = [];
  const planIds: string[] = [];
  const arenaIds: string[] = [];
  let watch: Watch | undefined;
  switch (command.type) {
    case "SpawnWorkerFromMcp":
      for (const id of [command.routing?.reviewOfThreadId, command.routing?.retryOfThreadId])
        if (id) lineage.push(id);
      threadIds.push(command.workerThreadId);
      break;
    case "SteerWorker":
      lineage.push(command.workerThreadId);
      threadIds.push(command.workerThreadId);
      break;
    case "StartArena":
      if (
        !command.coordinatorTurnId &&
        !command.sourceTurnId &&
        !command.workRequestId &&
        !command.newWorkRequestTitle
      )
        return;
      arenaIds.push(command.arenaGroupId);
      threadIds.push(...command.workerThreadIds);
      break;
    case "SubmitExecutionPlan":
      planIds.push(command.planId);
      break;
    case "CreateSubscription":
    case "UpdateSubscription": {
      const sub = state.subscriptions[command.subscriptionId];
      if (!sub?.enabled || sub.config.source !== "github_pr") return;
      const config = getGithubPrOneShotWatch(sub.config);
      if (!config) return;
      watch = {
        kind: "pr_watch",
        subscriptionId: sub.id,
        runId: parseGithubPrWatchRun(sub.cursorStateJson)?.runId ?? null,
        repo: sub.config.repo,
        prNumber: config.prNumber,
      };
      break;
    }
  }
  return { lineage, threadIds, planIds, arenaIds, watch };
}

export function upsertWorkRequest(ctx: DecisionContext, r: WorkRequest) {
  const workRequest = { ...r, updatedAt: ctx.now, revision: r.revision + 1 };
  return {
    projectId: r.projectId,
    repoId: null,
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
    eventId: ctx.nextId(),
    aggregateKind: "work_request",
    aggregateId: r.id,
    eventType: "WorkRequestUpserted",
    payload: { workRequest },
  } satisfies DomainEvent;
}

// 起動コマンドの純粋な決定と同じトランザクションにだけ関連を追加する。
// エラー時には元の決定も Outbox もコミットされない。
export function workRequestEvents(
  state: OrchestratorState,
  command: Command,
  ctx: DecisionContext,
): DomainEvent[] {
  const { projectId } = command;
  if (
    (command.type === "CompleteMessage" ||
      command.type === "SendPrompt" ||
      command.type === "DeliverInboxBatch") &&
    state.threads[command.threadId]?.role !== "coordinator"
  )
    return [];
  if (command.type === "CompleteMessage" && state.messages[command.messageId]?.role !== "assistant")
    return [];
  const events: DomainEvent[] = [];
  const base = {
    projectId,
    repoId: null,
    eventVersion: 1,
    commandId: ctx.commandId,
    createdAt: ctx.now,
  };
  const requests = new Map(
    Object.values(state.workRequests)
      .filter((r) => r.projectId === projectId)
      .map((r) => [r.id, r]),
  );
  const prompts = new Map(
    Object.values(state.promptIntakes)
      .filter((p) => p.projectId === projectId)
      .map((p) => [p.userMessageId, p]),
  );
  function reject(reason: string): never {
    const candidates = Array.from(requests.values())
      .filter((r) => !r.closure)
      .map(({ id, title }) => ({ id, title }));
    throw new OrchestratorError(
      "INVALID_INPUT",
      `${reason}. Specify workRequestId or newWorkRequestTitle. Open requests: ${JSON.stringify(candidates)}`,
      { candidates },
    );
  }
  function lookup(id: string | undefined) {
    return (id && requests.get(id)) || reject("Unknown work request in this project");
  }
  function save(r: WorkRequest) {
    const event = upsertWorkRequest(ctx, r);
    requests.set(r.id, event.payload.workRequest);
    events.push(event);
  }
  function record(intake: CoordinatorPromptIntake) {
    prompts.set(intake.userMessageId, intake);
    events.push({
      ...base,
      eventId: ctx.nextId(),
      aggregateKind: "prompt_intake",
      aggregateId: intake.userMessageId,
      eventType: "CoordinatorPromptIntakeUpserted",
      payload: { intake },
    });
  }
  function create(title: unknown): WorkRequest {
    return {
      id: ctx.nextId(),
      projectId,
      title: line(title, "title"),
      originMessageId: null,
      originTurnId: null,
      threadIds: [],
      planIds: [],
      arenaIds: [],
      waits: [],
      next: null,
      closure: null,
      revision: 0,
      createdAt: ctx.now,
      updatedAt: ctx.now,
    };
  }

  switch (command.type) {
    case "CompleteMessage":
      for (const r of requests.values())
        if (r.latestCoordinatorTurnId === command.turnId)
          save({
            ...r,
            latestReportTurnId: command.turnId,
            latestReportMessageId: command.messageId,
          });
      break;
    case "SendPrompt": {
      if ((command.triggerKind ?? "user") !== "user") break;
      const id = command.targetWorkRequestId ?? null;
      const intake: CoordinatorPromptIntake = {
        projectId,
        turnId: command.turnId,
        userMessageId: command.userMessageId,
        targetWorkRequestId: id,
        workRequestId: id,
        status: id === null ? "unrouted" : "linked",
        createdAt: ctx.now,
      };
      if (id !== null)
        save({ ...linkPrompt(state, lookup(id), intake), latestCoordinatorTurnId: command.turnId });
      record(intake);
      break;
    }
    case "DeliverInboxBatch": {
      for (const request of requests.values()) {
        if (request.closure) continue;
        const ids = requestThreads(state, request);
        if (
          command.itemIds.some((id) => {
            const item = state.inboxItems[id];
            return item?.deliveredTurnId === command.turnId && belongsToRequest(item, request, ids);
          })
        )
          save({ ...request, latestCoordinatorTurnId: command.turnId });
      }
      break;
    }
    case "CloseWorkRequest":
    case "ReopenWorkRequest": {
      const request = lookup(command.workRequestId);
      save(
        command.type === "CloseWorkRequest"
          ? close(state, request, ctx.now, "user", command.outcome)
          : { ...request, closure: null },
      );
      break;
    }
    case "UpdateWorkRequests": {
      const caller = state.threads[command.coordinatorThreadId];
      const turn = state.turns[command.coordinatorTurnId];
      if (
        caller?.role !== "coordinator" ||
        caller.projectId !== projectId ||
        command.trustLevel !== "trusted" ||
        (turn && (turn.threadId !== caller.id || turn.trustLevel !== "trusted"))
      )
        throw new OrchestratorError("FORBIDDEN", "Trusted Coordinator required");
      if (!Array.isArray(command.updates) || !command.updates.length || command.updates.length > 32)
        throw new OrchestratorError("INVALID_INPUT", "Expected 1-32 work request updates");
      for (const update of command.updates) {
        if (
          !update ||
          !["create", "update", "close", "reopen", "chat_only"].includes(update.action)
        )
          throw new OrchestratorError("INVALID_INPUT", "Invalid update action");
        if (update.action !== "close" && update.outcome !== undefined)
          reject("Only close accepts an outcome");
        const prompt =
          update.userMessageId !== undefined ? prompts.get(update.userMessageId) : undefined;
        if (update.userMessageId !== undefined && prompt?.status !== "unrouted")
          reject("Unknown or already routed userMessageId");
        if (update.action === "chat_only") {
          if (!prompt || update.workRequestId !== undefined)
            reject("chat_only requires an unrouted message");
          record({ ...prompt, status: "chat_only" });
          continue;
        }
        if (update.action === "create" && update.workRequestId !== undefined)
          reject("Unexpected workRequestId for create");
        let r = update.action === "create" ? create(update.title) : lookup(update.workRequestId);
        if (prompt) {
          record({ ...prompt, status: "linked", workRequestId: r.id });
          r = linkPrompt(state, r, prompt);
        }
        if (update.action === "reopen") r = { ...r, closure: null };
        if (update.title !== undefined) r = { ...r, title: line(update.title, "title") };
        if (update.next !== undefined)
          r = { ...r, next: update.next === null ? null : line(update.next, "next") };
        if (update.awaitReply !== undefined) {
          const waits: WorkRequestWait[] = r.waits.filter((w) => w.kind !== "await_reply");
          if (update.awaitReply !== false && update.awaitReply !== null)
            waits.push({
              kind: "await_reply",
              requestedAt: ctx.now,
              requestedInTurnId: command.coordinatorTurnId,
              note: update.awaitReply === true ? null : line(update.awaitReply, "awaitReply"),
            });
          r = { ...r, waits };
        }
        if (update.action === "close") {
          if (typeof update.summary !== "string" || !update.summary.trim())
            reject("A close summary is required");
          r = close(state, r, ctx.now, "coordinator", update.outcome, update.summary.trim());
        }
        save({ ...r, latestCoordinatorTurnId: command.coordinatorTurnId });
      }
      break;
    }
    case "SpawnWorkerFromMcp":
    case "StartArena":
    case "SteerWorker":
    case "SubmitExecutionPlan":
    case "CreateSubscription":
    case "UpdateSubscription": {
      const links = toolLinks(command, state);
      if (!links) break;
      const { lineage, threadIds, planIds, arenaIds, watch } = links;
      const { workRequestId: id, newWorkRequestTitle: title } = command;
      if (id !== undefined && title !== undefined) reject("Conflicting work request arguments");
      const turnId =
        command.coordinatorTurnId ??
        (command.type === "StartArena" ? command.sourceTurnId : undefined) ??
        ("coordinatorThreadId" in command
          ? Object.values(state.turns).find(
              (t) => t.threadId === command.coordinatorThreadId && isTurnActive(t.status),
            )?.id
          : undefined);
      const all = Array.from(requests.values());
      const open = all.filter((r) => !r.closure);
      const inherited = all.filter((r) => lineage.some((t) => requestThreads(state, r).has(t)));
      if (
        inherited.length > 1 ||
        (inherited.length && (title !== undefined || (id !== undefined && inherited[0]?.id !== id)))
      )
        reject("Worker lineage belongs to another request");
      // 旧版や /btw で起動した未所属 Worker は、返信先への紐付けや自動起票を行わず続行できる。
      if (
        command.type === "SteerWorker" &&
        !inherited.length &&
        id === undefined &&
        title === undefined
      )
        break;
      const owners = watch ? open.filter((r) => r.waits.some((w) => samePr(w, watch))) : [];
      const current = Array.from(prompts.values()).find((p) => p.turnId === turnId);
      if (watch && !turnId && !id && title === undefined && !owners.length) break;
      const chosen =
        id !== undefined
          ? lookup(id)
          : title !== undefined
            ? create(title)
            : (inherited[0] ??
              owners[0] ??
              (current?.targetWorkRequestId ? lookup(current.targetWorkRequestId) : undefined));
      if (chosen?.closure) reject("Work request is closed. Reopen it before starting work");
      let request = chosen;
      if (!request && !open.length && current?.status === "unrouted") {
        const text = state.messages[current.userMessageId]?.text.trim().replace(/\s+/g, " ");
        request = create(text?.slice(0, 160) || "添付ファイル");
      }
      if (!request) {
        // 人間の発話も台帳も存在しない従来の単独実行は、依頼を捏造しない。
        if (
          (!turnId || !state.turns[turnId]) &&
          !prompts.size &&
          !all.length &&
          !Object.values(state.turns).some(
            (t) =>
              t.triggerKind === "user" &&
              state.threads[t.threadId]?.role === "coordinator" &&
              state.threads[t.threadId]?.projectId === projectId,
          )
        )
          break;
        return reject("Ambiguous work request");
      }
      if (
        current?.status === "unrouted" &&
        (id !== undefined || title !== undefined || (!inherited.length && !owners.length))
      ) {
        record({ ...current, status: "linked", workRequestId: request.id });
        request = linkPrompt(state, request, current);
      }
      const replaceWatch = (r: WorkRequest) =>
        watch ? [...r.waits.filter((w) => !samePr(w, watch)), watch] : r.waits;
      for (const owner of owners)
        if (owner.id !== request.id)
          save({
            ...owner,
            waits: replaceWatch(owner),
            ...(turnId ? { latestCoordinatorTurnId: turnId } : {}),
          });
      save({
        ...request,
        ...(turnId ? { latestCoordinatorTurnId: turnId } : {}),
        threadIds: [...new Set([...request.threadIds, ...threadIds])],
        planIds: [...new Set([...request.planIds, ...planIds])],
        arenaIds: [...new Set([...request.arenaIds, ...arenaIds])],
        waits: replaceWatch(request),
      });
      break;
    }
  }
  return events;
}
