import {
  ALL_ENGINE_IDS,
  CHAT_SCOPE,
  type ClientFrame,
  chatHandoffPrompt,
  createEmptyEngineUsageSnapshot,
  type EngineAccountsState,
  type EngineAuthStatus,
  type EngineId,
  isEngineAccountOverridesPatch,
  mergeEngineAccountOverrides,
  normalizeWorktreeCopyPaths,
  type ServerFrame,
  type Thread,
  type TimelineItem,
  type Turn,
  type WorkspaceProjectionSnapshot,
} from "@anyprojects/contracts";
import { DEMO_HOST_ID, DEMO_PROJECT_ID as projectId } from "@anyprojects/web/mobile-bridge.js";
import type { WebSocketLike } from "./e2ee-transport.js";

export { DEMO_HOST_ID };
export const demoHost = {
  hostId: DEMO_HOST_ID,
  hostName: "Demo Mac Studio",
  hostKeyFingerprint: "SHA256:demo-offline-sample",
  activeRouteLabel: "Offline Demo",
  wsUrl: "wss://offline.invalid/ws",
  connected: true,
};

const demoConnection = {
  authContext: { mode: "remote", scope: "full", deviceId: "demo", deviceName: "Offline Demo" },
  mediaDeliveryMode: "direct_http",
} as const;

function thread(id: string, title: string, role: Thread["role"], scope = projectId): Thread {
  const now = Date.now();
  return {
    id,
    title,
    projectId: scope,
    role,
    origin: role === "worker" ? "spawned" : "primary",
    repoId: role === "worker" ? "shop" : null,
    arenaGroupId: null,
    parentThreadId: role === "worker" ? "lead" : null,
    forkFromSeq: null,
    preferredEngine: "codex",
    preferredModel: null,
    preferredEffort: null,
    status: id === "cart" ? "awaiting_permission" : "idle",
    remindAt: null,
    finishSummary: null,
    finishNextSteps: null,
    latestCheckpointSummary: null,
    latestCheckpointRef: null,
    conflictThreadIds: [],
    revision: 1,
    createdAt: now,
    updatedAt: now,
  };
}

function demoTurn(id: string, threadId: string, now: number): Turn {
  return {
    id,
    threadId,
    engineSessionId: null,
    triggerKind: "user",
    trustLevel: "trusted",
    status: "completed",
    preambleBlobSha256: null,
    startCheckpointRef: null,
    endCheckpointRef: null,
    errorKind: null,
    errorDetail: null,
    startedAt: now,
    endedAt: now,
  };
}

function sample(): WorkspaceProjectionSnapshot {
  const now = Date.now();
  const items: Record<string, TimelineItem> = {};
  const timeline: Record<string, string[]> = {};
  for (const [id, text, inputSummary, outputSummary] of [
    [
      "lead",
      "Welcome to the offline demo. Check Inbox to review the cart test, or ask for an update.",
      "list_files src",
      "cart.ts, checkout.ts",
    ],
    [
      "cart",
      "I added a quantity limit. May I run the cart tests?",
      "read src/cart.ts",
      "Found the quantity handler.",
    ],
    [
      "checkout",
      "Checkout now displays the shipping cost before payment.",
      "pnpm test checkout",
      "12 tests passed.",
    ],
  ] as const) {
    const turnId = `turn-${id}`;
    items[id] = {
      kind: "message",
      id,
      threadId: id,
      turnId,
      role: "assistant",
      status: "complete",
      text,
      createdAt: now,
    };
    const tool = `tool-${id}`;
    items[tool] = {
      kind: "toolCall",
      id: tool,
      threadId: id,
      turnId,
      acpToolCallId: tool,
      toolName: "Shell",
      toolKind: "execute",
      status: "completed",
      inputSummary,
      outputSummary,
      outputBlobSha256: null,
      createdAt: now,
    };
    timeline[id] = [tool, id];
  }
  return {
    projectId,
    ...demoConnection,
    projects: {
      [projectId]: {
        id: projectId,
        name: projectId,
        defaultCoordinatorEngine: "codex",
        defaultWorkerEngine: "codex",
        autoFailoverEnabled: false,
        maxConcurrentWorkers: 3,
        maxAutonomousTurns: 10,
        worktreeSetupScript: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    repositories: {
      shop: {
        id: "shop",
        projectId,
        rootPath: "/demo/acme-shop",
        defaultBaseBranch: "main",
        isPrimary: true,
      },
    },
    threads: {
      lead: thread("lead", "Store launch", "coordinator"),
      cart: thread("cart", "Cart quantity limit", "worker"),
      checkout: thread("checkout", "Shipping costs", "worker"),
    },
    worktrees: Object.fromEntries(
      ["cart", "checkout"].map((threadId) => [
        threadId,
        {
          threadId,
          repoId: "shop",
          worktreePath: `/demo/${threadId}`,
          branchName: `demo/${threadId}`,
          baseBranch: "main",
          baseCommit: "dc13f44",
        },
      ]),
    ),
    turns: {
      "turn-lead": demoTurn("turn-lead", "lead", now),
      "turn-checkout": demoTurn("turn-checkout", "checkout", now),
    },
    timeline,
    items,
    permissions: {
      test: {
        id: "test",
        threadId: "cart",
        turnId: "turn-cart",
        engineGeneration: 1,
        acpRequestId: "req",
        toolName: "Shell",
        toolKind: "execute",
        inputSummary: "pnpm test cart",
        status: "pending",
        createdAt: now,
        resolvedAt: null,
      },
    },
    decisions: {
      run: {
        id: "run",
        projectId,
        threadId: "cart",
        kind: "permission",
        status: "pending",
        trustLevel: "trusted",
        sourceRefId: "test",
        question: "Run pnpm test cart? (simulation)",
        options: [
          { id: "approve", label: "Approve", riskLevel: "low", action: "approve" },
          { id: "deny", label: "Deny", riskLevel: "low", action: "deny" },
        ],
        recommendedOptionId: null,
        evidence: null,
        blockingScope: {
          blockedThreadIds: ["cart"],
          blockedNodeIds: [],
          continuingCount: 1,
          impactSummary: "Cart tests are waiting.",
        },
        defaultOnIdle: "hold_blocked_continue_others",
        chosenOptionId: null,
        responseNote: null,
        createdAt: now,
        resolvedAt: null,
      },
    },
    tasks: {
      limit: {
        id: "limit",
        projectId,
        title: "Limit each product to 10 units",
        assignedThreadId: "cart",
        arenaGroupId: null,
        status: "in_progress",
        createdAt: now,
        updatedAt: now,
      },
      shipping: {
        id: "shipping",
        projectId,
        title: "Show shipping before payment",
        assignedThreadId: "checkout",
        arenaGroupId: null,
        status: "review",
        createdAt: now,
        updatedAt: now,
      },
    },
    sharedContext: {
      overallVersion: 3,
      proposals: [],
      docs: {
        goal: {
          projectId,
          docName: "goal",
          version: 1,
          sections: [
            {
              sectionId: "launch",
              heading: "Launch",
              body: "Make checkout totals predictable before Friday.",
            },
          ],
        },
        architecture: {
          projectId,
          docName: "architecture",
          version: 2,
          sections: [
            {
              sectionId: "pricing",
              heading: "Pricing",
              body: "Use integer cents for all amounts.",
            },
          ],
        },
      },
      entries: [
        {
          id: "units",
          projectId,
          docName: "decisions",
          authorRole: "coordinator",
          sourceThreadId: "lead",
          title: "Quantity limit",
          body: "Limit each product to ten units per order.",
          versionAdded: 3,
          createdAt: now,
        },
      ],
    },
  };
}

export function createDemoWorkspace() {
  let state = sample();
  const auth = {} as Record<EngineId, EngineAuthStatus>;
  const accounts = {} as Record<EngineId, EngineAccountsState>;
  for (const engine of ALL_ENGINE_IDS) {
    const profilePath = engine === "antigravity" ? "~/.gemini/antigravity-cli" : `~/.${engine}`;
    auth[engine] = {
      state: "authenticated",
      reason: "turn_completed",
      nextAction: "none",
      profilePath,
      checking: false,
      importsOtherClients: false,
      retention: "persist_profile_and_credential_store",
    };
    accounts[engine] = {
      supportsMultiple: engine !== "antigravity",
      activeAccountId: "default",
      accounts: [
        {
          id: "default",
          label: "Default",
          isDefault: true,
          profilePath,
          authState: "authenticated",
        },
        ...(engine === "codex"
          ? [
              {
                id: "00000000-0000-4000-8000-000000000001",
                label: "Demo",
                isDefault: false,
                profilePath: "engine-accounts/codex/00000000-0000-4000-8000-000000000001",
              },
            ]
          : []),
      ],
    };
  }
  const engineUsage = { ...createEmptyEngineUsageSnapshot(Date.now()), auth, accounts };
  let chats: WorkspaceProjectionSnapshot = {
    projectId: CHAT_SCOPE,
    projects: state.projects,
    ...demoConnection,
    repositories: {},
    threads: {},
    turns: {},
    timeline: {},
    items: {},
    permissions: {},
  };
  const extraProjects = new Map<string, WorkspaceProjectionSnapshot>();
  function workspace(id: string) {
    return id === CHAT_SCOPE ? chats : (extraProjects.get(id) ?? state);
  }
  function save(next: WorkspaceProjectionSnapshot) {
    if (next.projectId === CHAT_SCOPE) chats = next;
    else if (next.projectId === projectId) state = next;
    else extraProjects.set(next.projectId, next);
  }
  let seq = 0;
  const terminalSeqs = new Map(Object.keys(state.turns).map((id) => [id, 1]));
  return (): WebSocketLike => {
    let scope = projectId;
    const emit = (frame: ServerFrame) =>
      queueMicrotask(() => {
        if (socket.readyState === 1)
          socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(frame) }));
      });
    const snapshot = () =>
      emit({
        t: "snapshot",
        epoch: "offline",
        seq: ++seq,
        state: { ...workspace(scope), projects: state.projects, engineUsage },
      });
    const socket: WebSocketLike & { readyState: number; readonly offlineDemo: true } = {
      offlineDemo: true,
      readyState: 0,
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      close() {
        if (socket.readyState === 3) return;
        socket.readyState = 3;
        socket.onclose?.(new CloseEvent("close", { code: 1000 }));
      },
      send(data) {
        if (socket.readyState !== 1) return;
        const frame: ClientFrame = JSON.parse(data);
        if (frame.t === "subscribe") {
          scope = workspace(frame.projectId).projectId;
          snapshot();
        } else if (frame.t === "requestEngineUsage") {
          emit({ t: "engineUsage", requestId: frame.requestId, usage: engineUsage });
        } else if (frame.t === "requestDiff" && scope === projectId) {
          const cart = frame.threadId === "cart";
          emit({
            t: "diff",
            ...(frame.requestId ? { requestId: frame.requestId } : {}),
            diff: {
              threadId: frame.threadId,
              repoId: "shop",
              baseCommit: "dc13f44",
              headRef: `demo/${frame.threadId}`,
              truncated: false,
              files: [
                {
                  path: cart ? "src/cart.ts" : "src/checkout.ts",
                  status: "modified",
                  binary: false,
                  additions: 1,
                  deletions: 1,
                  patch: cart
                    ? "@@ -1 +1 @@\n-return count;\n+return Math.min(count, 10);"
                    : "@@ -1 +1 @@\n-return subtotal;\n+return subtotal + shipping;",
                },
              ],
            },
          });
        } else if (frame.t === "command") {
          const { commandId } = frame;
          let p = frame.payload;
          const reject = () =>
            emit({
              t: "command.error",
              commandId,
              code: "OFFLINE_DEMO",
              message: "Unavailable in the offline demo.",
            });
          const now = Date.now();
          let targetScope = scope;
          if (p.type === "HandoffChatToCoordinator") {
            const current = workspace(scope);
            const source = current.threads[p.threadId];
            const dest = p.destination;
            if (
              source?.role !== "chat" ||
              source.projectId !== p.projectId ||
              (p.expectedRevision !== undefined && source.revision !== p.expectedRevision) ||
              (scope === CHAT_SCOPE
                ? !dest
                : dest && (dest.kind !== "project" || dest.projectId !== scope))
            )
              return reject();
            const ids = current.timeline[source.id] ?? [];
            const text = chatHandoffPrompt(
              source,
              ids.map((id) => current.items[id]),
            );
            if (!text) return reject();
            targetScope = dest?.projectId ?? scope;
            if (dest?.kind === "new") {
              const template = state.projects[projectId];
              if (!template || state.projects[targetScope]) return reject();
              const project = {
                ...template,
                id: targetScope,
                name: dest.name,
                createdAt: now,
                updatedAt: now,
              };
              state = { ...state, projects: { ...state.projects, [targetScope]: project } };
              const lead = thread(dest.primaryThreadId, "Coordinator", "coordinator", targetScope);
              save({
                ...demoConnection,
                projectId: targetScope,
                projects: state.projects,
                threads: { [lead.id]: lead },
                timeline: { [lead.id]: [] },
                turns: {},
                items: {},
                permissions: {},
                repositories: {},
              });
            }
            const target = workspace(targetScope);
            const lead = Object.values(target.threads).find((t) => t.role === "coordinator");
            if (
              !lead ||
              target.projectId !== targetScope ||
              lead.queuedPrompt ||
              lead.status === "awaiting_permission"
            )
              return reject();
            if (scope === CHAT_SCOPE) {
              const threads = { ...chats.threads };
              const timeline = { ...chats.timeline };
              delete threads[source.id];
              delete timeline[source.id];
              const items = Object.values(chats.items).filter(
                (item) => item.threadId === source.id,
              );
              const turns = Object.values(chats.turns).filter(
                (turn) => turn.threadId === source.id,
              );
              save({
                ...target,
                threads: {
                  ...target.threads,
                  [source.id]: { ...source, projectId: targetScope, revision: source.revision + 1 },
                },
                timeline: { ...target.timeline, [source.id]: ids },
                items: {
                  ...target.items,
                  ...Object.fromEntries(items.map((item) => [item.id, item])),
                },
                turns: {
                  ...target.turns,
                  ...Object.fromEntries(turns.map((turn) => [turn.id, turn])),
                },
              });
              const remainingItems = { ...chats.items };
              const remainingTurns = { ...chats.turns };
              for (const item of items) delete remainingItems[item.id];
              for (const turn of turns) delete remainingTurns[turn.id];
              chats = { ...chats, threads, timeline, items: remainingItems, turns: remainingTurns };
            }
            p = {
              type: "SendPrompt",
              projectId: targetScope,
              threadId: lead.id,
              text,
              userMessageId: p.userMessageId ?? commandId,
              turnId: p.turnId ?? commandId,
            };
          }
          if (p.type === "ResolveDecision" || p.type === "ResolvePermission") {
            const permission = state.permissions.test,
              decision = state.decisions?.run,
              worker = state.threads.cart;
            if (
              p.projectId !== projectId ||
              (p.type === "ResolveDecision" && !["approve", "deny"].includes(p.optionId)) ||
              !worker ||
              !decision ||
              permission?.status !== "pending" ||
              (p.type === "ResolveDecision"
                ? p.decisionId !== decision.id
                : p.permissionId !== permission.id)
            )
              return reject();
            terminalSeqs.set("turn-cart", seq + 1);
            const approve =
              p.type === "ResolveDecision" ? p.optionId === "approve" : p.decision === "approved";
            state = {
              ...state,
              turns: { ...state.turns, "turn-cart": demoTurn("turn-cart", "cart", now) },
              permissions: {
                test: { ...permission, status: approve ? "approved" : "denied", resolvedAt: now },
              },
              decisions: {
                run: {
                  ...decision,
                  status: "resolved",
                  chosenOptionId: approve ? "approve" : "deny",
                  resolvedAt: now,
                },
              },
              threads: { ...state.threads, cart: { ...worker, status: "idle" } },
              timeline: { ...state.timeline, cart: [...(state.timeline.cart ?? []), "result"] },
              items: {
                ...state.items,
                result: {
                  kind: "message",
                  id: "result",
                  turnId: "turn-cart",
                  threadId: "cart",
                  role: "assistant",
                  status: "complete",
                  text: approve
                    ? "Cart tests passed (simulation)."
                    : "Test request denied. No tests ran.",
                  createdAt: now,
                },
              },
            };
          } else if (p.type === "ForkThread" && scope === projectId) {
            const source = state.threads[p.sourceThreadId];
            const turn = p.fromTurnId ? state.turns[p.fromTurnId] : undefined;
            if (
              !source ||
              source.role === "chat" ||
              source.projectId !== p.projectId ||
              (p.fromTurnId !== undefined &&
                (turn?.threadId !== source.id || !turn.endedAt || p.fromSeq !== undefined))
            )
              return reject();
            const id = `fork-${commandId}`;
            const fork: Thread = {
              ...thread(id, p.title?.trim() || `Fork: ${source.title}`, "worker"),
              origin: "fork",
              parentThreadId: source.id,
              preferredEngine: p.engine ?? source.preferredEngine,
              forkFromSeq: turn ? (terminalSeqs.get(turn.id) ?? seq) : (p.fromSeq ?? seq),
              latestCheckpointRef: turn?.endCheckpointRef ?? turn?.startCheckpointRef ?? null,
            };
            state = {
              ...state,
              threads: { ...state.threads, [id]: fork },
              timeline: { ...state.timeline, [id]: [] },
            };
            snapshot();
            emit({ t: "command.ack", commandId, seq, ok: true });
            return;
          } else if (
            p.type === "UpdateProjectSettings" &&
            (p.worktreeCopyPaths !== undefined || p.engineAccountOverrides !== undefined) &&
            scope === projectId
          ) {
            const project = state.projects[projectId];
            if (!project || p.projectId !== projectId) return reject();
            const paths = normalizeWorktreeCopyPaths(
              p.worktreeCopyPaths ?? project.worktreeCopyPaths ?? [],
            );
            const patch = p.engineAccountOverrides ?? {};
            if (!paths || !isEngineAccountOverridesPatch(patch)) return reject();
            const { engineAccountOverrides: current, ...base } = project;
            const engineAccountOverrides = mergeEngineAccountOverrides(current, patch);
            state = {
              ...state,
              projects: {
                ...state.projects,
                [projectId]: {
                  ...base,
                  worktreeCopyPaths: paths,
                  ...(engineAccountOverrides ? { engineAccountOverrides } : {}),
                },
              },
            };
          } else if (p.type === "ClearQueuedThreadPrompt") {
            const current = workspace(targetScope);
            const target = current.threads[p.threadId];
            if (
              !target ||
              target.projectId !== p.projectId ||
              target.queuedPrompt?.id !== p.queuedPromptId
            )
              return reject();
            const next = {
              ...current,
              threads: { ...current.threads, [target.id]: { ...target, queuedPrompt: null } },
            };
            save(next);
          } else if (p.type === "SendPrompt" || p.type === "StartChat") {
            const current = workspace(targetScope);
            const { threadId, userMessageId: id, text } = p;
            const target =
              p.type === "StartChat"
                ? thread(threadId, text.slice(0, 48), "chat", scope)
                : current.threads[threadId];
            if (!target || target.status === "awaiting_permission") return reject();
            if (p.type === "SendPrompt") {
              if (
                p.projectId !== target.projectId ||
                p.consumeQueuedPromptId !== target.queuedPrompt?.id
              )
                return reject();
              if (target.status === "running" || target.status === "queued") {
                if (target.queuedPrompt || p.surfaceSubmission) return reject();
                const queuedPrompt = {
                  ...p,
                  turnId: p.turnId ?? id,
                  id: commandId,
                  phase: "waiting" as const,
                  createdAt: now,
                  updatedAt: now,
                };
                const next = {
                  ...current,
                  threads: { ...current.threads, [threadId]: { ...target, queuedPrompt } },
                };
                save(next);
                emit({ t: "command.ack", commandId, seq: seq + 1, ok: true });
                snapshot();
                return;
              }
            }
            const reply = `reply-${id}`;
            const base = {
              kind: "message",
              turnId: p.turnId ?? id,
              threadId,
              status: "complete",
              createdAt: now,
            } as const;
            if (scope === projectId) terminalSeqs.set(base.turnId, seq + 1);
            const next: WorkspaceProjectionSnapshot = {
              ...current,
              turns: { ...current.turns, [base.turnId]: demoTurn(base.turnId, threadId, now) },
              threads: { ...current.threads, [threadId]: { ...target, queuedPrompt: null } },
              timeline: {
                ...current.timeline,
                [threadId]: [...(current.timeline[threadId] ?? []), id, reply],
              },
              items: {
                ...current.items,
                [id]: { ...base, id, text, role: "user" as const },
                [reply]: {
                  ...base,
                  id: reply,
                  role: "assistant" as const,
                  text: `Offline demo · “${text}” — Shipping is ready for review. Cart tests: ${state.permissions.test?.status}.`,
                },
              },
            };
            save(next);
          } else return reject();
          if (targetScope !== scope) snapshot();
          emit({ t: "command.ack", commandId, seq: seq + 1, ok: true });
          if (targetScope === scope) snapshot();
        }
      },
    };
    queueMicrotask(() => {
      if (socket.readyState !== 0) return;
      socket.readyState = 1;
      socket.onopen?.(new Event("open"));
      if (seq === 0 && scope === projectId) snapshot();
    });
    return socket;
  };
}
