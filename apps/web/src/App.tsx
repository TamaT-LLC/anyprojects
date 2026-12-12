import type { EngineId, PermissionDecision, Turn } from "@anyprojects/contracts";
import { createEffect, createMemo, onCleanup } from "solid-js";
import { ChatTimeline, type SwitchEngineInput } from "./components/ChatTimeline.js";
import type { CreatePullRequestFormInput } from "./components/DiffViewer.js";
import { type CreateWorkerThreadInput, LeftSidebar } from "./components/LeftSidebar.js";
import { RightInspector } from "./components/RightInspector.js";
import { createWorkspaceStore } from "./store.js";
import { createWorkspaceWsClient, type WorkspaceWsClient } from "./ws-client.js";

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

  const primaryRepository = createMemo(() => {
    const pid = store.state.projectId;
    const repos = Object.values(store.state.repositories).filter(
      (repo) => pid === "" || repo.projectId === pid,
    );
    return repos.find((r) => r.isPrimary) ?? repos[0];
  });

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

  const selectedWorktree = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? store.state.worktrees[tid] : undefined;
  });

  const selectedDiff = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? store.state.diffs[tid] : undefined;
  });

  const selectedDiffLoading = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? Boolean(store.state.diffLoading[tid]) : false;
  });

  const selectedConflicts = createMemo(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return [];
    }
    return store.state.conflicts[tid] ?? store.state.threads[tid]?.conflictDetails ?? [];
  });

  const selectedPrs = createMemo(() => {
    const tid = store.state.selectedThreadId;
    return tid ? (store.state.prs[tid] ?? []) : [];
  });

  const isCreatingPr = createMemo(() => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return false;
    }
    return Object.values(store.state.pendingCommands).some(
      (entry) => entry.type === "CreatePullRequest" && entry.threadId === tid,
    );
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

  const handleCreateThread = (input: CreateWorkerThreadInput) => {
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
      createWorktree: input.createWorktree,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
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

  const handleSwitchEngine = (input: SwitchEngineInput) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.switchEngine({
      projectId,
      threadId,
      engine: input.engine,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.effort !== undefined ? { effort: input.effort } : {}),
    });
  };

  const handleResolvePermission = (permissionId: string, decision: PermissionDecision) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.resolvePermission({ projectId, permissionId, decision });
  };

  const handleRequestDiff = () => {
    const threadId = store.state.selectedThreadId;
    if (!threadId) {
      return;
    }
    wsClient?.requestDiff(threadId);
  };

  const handleCreatePullRequest = (input: CreatePullRequestFormInput) => {
    const projectId = store.state.projectId;
    const threadId = store.state.selectedThreadId;
    if (!projectId || !threadId) {
      return;
    }
    wsClient?.createPullRequest({
      projectId,
      threadId,
      title: input.title,
      body: input.body,
      ...(input.baseBranch !== undefined ? { baseBranch: input.baseBranch } : {}),
      draft: input.draft,
    });
  };

  return (
    <div class="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <LeftSidebar
        connectionStatus={wsClient.status()}
        projects={projectsList()}
        activeProjectId={store.state.projectId}
        threads={projectThreads()}
        threadsById={store.state.threads}
        selectedThreadId={store.state.selectedThreadId}
        pendingPermissionCountByThread={pendingPermissionCountByThread()}
        conflictsByThread={store.state.conflicts}
        worktreesByThread={store.state.worktrees}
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
        worktree={selectedWorktree()}
        diff={selectedDiff()}
        diffLoading={selectedDiffLoading()}
        conflicts={selectedConflicts()}
        prs={selectedPrs()}
        defaultBaseBranch={primaryRepository()?.defaultBaseBranch ?? "main"}
        isConnected={isConnected()}
        isCreatingPr={isCreatingPr()}
        onResolvePermission={handleResolvePermission}
        onReconnect={() => wsClient?.connect()}
        onRequestDiff={handleRequestDiff}
        onCreatePullRequest={handleCreatePullRequest}
      />
    </div>
  );
}
