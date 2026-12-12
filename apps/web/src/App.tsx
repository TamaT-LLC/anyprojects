import type { EngineId, PermissionDecision, Turn } from "@anyprojects/contracts";
import { createEffect, createMemo, onCleanup } from "solid-js";
import { ChatTimeline } from "./components/ChatTimeline.js";
import { LeftSidebar } from "./components/LeftSidebar.js";
import { RightInspector } from "./components/RightInspector.js";
import { createWorkspaceStore } from "./store.js";
import {
  createWorkspaceWsClient,
  type WorkspaceWsClient,
} from "./ws-client.js";

export function App() {
  let wsClient: WorkspaceWsClient | null = null;

  const store = createWorkspaceStore({
    resubscribe: () => {
      wsClient?.resubscribe();
    },
    requestBody: (mid) => {
      wsClient?.requestBody(mid);
    },
  });

  wsClient = createWorkspaceWsClient({
    store,
    autoConnect: true,
  });

  onCleanup(() => {
    wsClient?.dispose();
  });

  // Sync liveThreads subscription whenever active project or selected thread changes
  let lastSubscribedKey = "";
  createEffect(() => {
    const connected = wsClient?.status() === "connected";
    const projectId = store.state.projectId;
    const selectedThreadId = store.state.selectedThreadId;
    if (!connected || !projectId) {
      return;
    }
    const liveThreads = selectedThreadId ? [selectedThreadId] : [];
    const key = `${projectId}:${liveThreads.join(",")}`;
    if (key === lastSubscribedKey) {
      return;
    }
    lastSubscribedKey = key;
    wsClient?.setSubscription(projectId, liveThreads, false);
  });

  const projectsList = createMemo(() =>
    Object.values(store.state.projects).sort((a, b) => a.createdAt - b.createdAt),
  );

  const projectThreads = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.threads)
      .filter((t) => pid === "" || t.projectId === pid)
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const selectedThread = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? store.state.threads[tid] : undefined;
  });

  const activeTimelineIds = createMemo<readonly string[]>(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return [];
    }
    return store.state.timeline[tid] ?? [];
  });

  const activeTurn = createMemo<Turn | undefined>(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return undefined;
    }
    const threadTurns = Object.values(store.state.turns)
      .filter((turn) => turn.threadId === tid)
      .sort((a, b) => b.startedAt - a.startedAt);
    return threadTurns[0];
  });

  const pendingMessageIds = createMemo<ReadonlySet<string>>(() => {
    const set = new Set<string>();
    for (const entry of Object.values(store.state.pendingCommands)) {
      if (entry.userMessageId) {
        set.add(entry.userMessageId);
      }
    }
    return set;
  });

  const allPermissions = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.permissions).filter((perm) => {
      if (!pid) {
        return true;
      }
      const thread = store.state.threads[perm.threadId];
      return !thread || thread.projectId === pid;
    });
  });

  const pendingPermissionCountByThread = createMemo<Record<string, number>>(() => {
    const counts: Record<string, number> = {};
    for (const perm of allPermissions()) {
      if (perm.status === "pending") {
        counts[perm.threadId] = (counts[perm.threadId] ?? 0) + 1;
      }
    }
    return counts;
  });

  const isConnected = () => wsClient?.status() === "connected";

  const handleSelectProject = (projectId: string) => {
    store.selectProject(projectId);
    const tid = store.state.selectedThreadId;
    lastSubscribedKey = `${projectId}:${tid ?? ""}`;
    wsClient?.setSubscription(projectId, tid ? [tid] : [], true);
  };

  const handleSelectThread = (threadId: string) => {
    store.selectThread(threadId);
  };

  const handleCreateProject = (input: {
    readonly name: string;
    readonly rootPath: string;
    readonly defaultBaseBranch: string;
    readonly defaultCoordinatorEngine: EngineId;
    readonly defaultWorkerEngine: EngineId;
  }) => {
    const created = wsClient?.createProject(input);
    if (created?.sent) {
      store.selectProject(created.projectId);
      store.selectThread(created.primaryThreadId);
      lastSubscribedKey = `${created.projectId}:${created.primaryThreadId}`;
      wsClient?.setSubscription(created.projectId, [created.primaryThreadId], true);
    }
  };

  const handleCreateThread = (input: {
    readonly title: string;
    readonly preferredEngine: EngineId;
  }) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    const created = wsClient?.createThread({
      projectId,
      title: input.title,
      role: "worker",
      origin: "spawned",
      preferredEngine: input.preferredEngine,
    });
    if (created?.sent) {
      store.selectThread(created.threadId);
    }
  };

  const handleSendPrompt = (text: string) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.sendPrompt({ projectId, threadId, text });
  };

  const handleCancelTurn = (turnId: string) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.cancelTurn({
      projectId,
      threadId,
      turnId,
      reason: "Cancelled by user",
    });
  };

  const handleSwitchEngine = (engine: EngineId) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.switchEngine({ projectId, threadId, engine });
  };

  const handleResolvePermission = (
    permissionId: string,
    decision: PermissionDecision,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolvePermission({ projectId, permissionId, decision });
  };

  return (
    <div class="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <LeftSidebar
        connectionStatus={wsClient.status()}
        projects={projectsList()}
        activeProjectId={store.state.projectId}
        threads={projectThreads()}
        selectedThreadId={store.state.selectedThreadId}
        pendingPermissionCountByThread={pendingPermissionCountByThread()}
        onSelectProject={handleSelectProject}
        onSelectThread={handleSelectThread}
        onCreateProject={handleCreateProject}
        onCreateThread={handleCreateThread}
      />

      <ChatTimeline
        thread={selectedThread()}
        activeTurn={activeTurn()}
        itemIds={activeTimelineIds()}
        items={store.state.items}
        pendingMessageIds={pendingMessageIds()}
        safeMode={store.state.safeMode}
        lastError={store.state.lastError}
        isConnected={isConnected()}
        onSendPrompt={handleSendPrompt}
        onCancelTurn={handleCancelTurn}
        onSwitchEngine={handleSwitchEngine}
        onSelectThread={handleSelectThread}
        onDismissError={() => store.clearError()}
      />

      <RightInspector
        connectionStatus={wsClient.status()}
        reconnectAttempt={wsClient.reconnectAttempt()}
        wsUrl={wsClient.wsUrl}
        epoch={store.state.epoch}
        seq={store.state.seq}
        activeTurn={activeTurn()}
        selectedThreadId={store.state.selectedThreadId}
        threads={store.state.threads}
        permissions={allPermissions()}
        isConnected={isConnected()}
        onResolvePermission={handleResolvePermission}
        onReconnect={() => wsClient?.connect()}
      />
    </div>
  );
}
