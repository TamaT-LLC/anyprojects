import type {
  EngineId,
  PermissionDecision,
  SharedContextSection,
  TaskStatus,
  Turn,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, onCleanup, Show } from "solid-js";
import { type ArenaAdoptionStrategy, ArenaSplitView } from "./components/ArenaSplitView.js";
import {
  type ArenaSlashSubmitInput,
  type BtwSlashSubmitInput,
  ChatTimeline,
  type ForkSlashSubmitInput,
  type SwitchEngineInput,
} from "./components/ChatTimeline.js";
import type { CreatePullRequestFormInput } from "./components/DiffViewer.js";
import {
  type CreateWorkerThreadInput,
  computePendingPermissionCountsForLoadedProject,
  LeftSidebar,
} from "./components/LeftSidebar.js";
import { type ProjectSettingsUpdateInput, RightInspector } from "./components/RightInspector.js";
import type {
  AppendContextEntryInput,
  ReplaceContextSectionInput,
} from "./components/SharedContextPanel.js";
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

  const [draftsByThread, setDraftsByThread] = createSignal<Record<string, string>>({});

  const currentThreadDraft = () => {
    const tid = store.state.selectedThreadId;
    return tid ? (draftsByThread()[tid] ?? "") : "";
  };

  const handleDraftChange = (value: string) => {
    const tid = store.state.selectedThreadId;
    if (!tid) {
      return;
    }
    setDraftsByThread((prev) => ({
      ...prev,
      [tid]: value,
    }));
  };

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

  const activeProject = createMemo(() => {
    const pid = store.state.projectId;
    return pid ? store.state.projects[pid] : undefined;
  });

  const projectArenas = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.arenas)
      .filter((arena) => pid === "" || arena.projectId === pid)
      .sort((a, b) => b.createdAt - a.createdAt);
  });

  const selectedArena = createMemo(() => {
    const aid = store.state.selectedArenaId;
    return aid ? store.state.arenas[aid] : undefined;
  });

  const pendingFailovers = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.failoverSuggestions)
      .filter((item) => item.status === "pending" && (pid === "" || item.projectId === pid))
      .sort((a, b) => a.createdAt - b.createdAt);
  });

  const projectPendingFailoverIds = createMemo(() =>
    pendingFailovers()
      .map((item) => item.id)
      .join(","),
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

  const projectTasks = createMemo(() => {
    const pid = store.state.projectId;
    return Object.values(store.state.tasks)
      .filter((task) => pid === "" || task.projectId === pid)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  });

  const coordinatorThread = createMemo(() =>
    projectThreads().find((thread) => thread.role === "coordinator"),
  );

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

  const pendingPermissionCountByThread = createMemo<Record<string, number>>(() =>
    computePendingPermissionCountsForLoadedProject(
      store.state.permissions,
      store.state.threads,
      store.state.loadedProjectId,
    ),
  );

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

  const handleSelectProjectThread = (projectId: string, threadId: string) => {
    if (store.state.projectId === projectId) {
      if (
        store.state.loadedProjectId === projectId &&
        store.state.threads[threadId]?.projectId === projectId
      ) {
        store.selectThread(threadId);
      } else {
        // Snapshot for this project is still in flight or thread was picked from summary:
        // overwrite any pending thread selection with this latest choice.
        store.selectProjectThread(projectId, threadId);
      }
      return;
    }
    store.selectProjectThread(projectId, threadId);
    lastSubscribedKey = `${projectId}:${threadId}`;
    wsClient?.setSubscription(projectId, [threadId], true);
  };

  const handleSelectArena = (arenaId: string) => {
    store.selectArena(arenaId);
  };

  const handleBackToChat = () => {
    store.selectArena(null);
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

  const handleRequestDiffForThread = (threadId: string): boolean => {
    return wsClient?.requestDiff(threadId) ?? false;
  };

  const handleBtwRequested = (input: BtwSlashSubmitInput) => {
    const projectId = store.state.projectId;
    const coordId = coordinatorThread()?.id ?? store.state.selectedThreadId;
    if (!projectId || !coordId) {
      return;
    }
    const current = selectedThread();
    wsClient?.requestBtw({
      projectId,
      coordinatorThreadId: coordId,
      text: input.prompt,
      readOnly: input.readOnly,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.fromThreadId !== undefined ? { fromThreadId: input.fromThreadId } : {}),
      ...(current?.role === "worker" ? { selectedWorkerThreadId: current.id } : {}),
    });
  };

  const handleForkThread = (input: ForkSlashSubmitInput) => {
    const projectId = store.state.projectId;
    const sourceThreadId = store.state.selectedThreadId;
    if (!projectId || !sourceThreadId) {
      return;
    }
    wsClient?.forkThread({
      projectId,
      sourceThreadId,
      ...(input.engine !== undefined ? { engine: input.engine } : {}),
      ...(input.title !== undefined ? { title: input.title } : {}),
    });
  };

  const handleStartArena = (input: ArenaSlashSubmitInput) => {
    const projectId = store.state.projectId;
    const sourceThreadId = store.state.selectedThreadId ?? coordinatorThread()?.id;
    if (!projectId || !sourceThreadId) {
      return;
    }
    const promptChars = Array.from(input.prompt);
    const shortTitle =
      promptChars.length > 48 ? `${promptChars.slice(0, 48).join("").trim()}…` : input.prompt;
    wsClient?.startArena({
      projectId,
      sourceThreadId,
      title: `Arena: ${shortTitle}`,
      prompt: input.prompt,
      engines: input.engines,
    });
  };

  const handleAdoptArenaWinner = (
    arenaGroupId: string,
    winnerThreadId: string,
    strategy: ArenaAdoptionStrategy,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.adoptArenaWinner({
      projectId,
      arenaGroupId,
      winnerThreadId,
      strategy,
    });
  };

  const handleDiscardArena = (arenaGroupId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.discardArena({
      projectId,
      arenaGroupId,
    });
  };

  const handleScheduleReminder = (threadId: string, remindAt: number, note?: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.scheduleReminder({
      projectId,
      threadId,
      remindAt,
      ...(note !== undefined ? { note } : {}),
    });
  };

  const handleCancelReminder = (threadId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.cancelReminder({
      projectId,
      threadId,
    });
  };

  const handleAcceptFailover = (suggestionId: string, targetEngine?: EngineId) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.acceptFailover({
      projectId,
      suggestionId,
      ...(targetEngine !== undefined ? { targetEngine } : {}),
    });
  };

  const handleDismissFailover = (suggestionId: string) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.dismissFailover({
      projectId,
      suggestionId,
    });
  };

  const handleUpdateProjectSettings = (input: ProjectSettingsUpdateInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateProjectSettings({
      projectId,
      ...(input.autoFailoverEnabled !== undefined
        ? { autoFailoverEnabled: input.autoFailoverEnabled }
        : {}),
      ...(input.worktreeSetupScript !== undefined
        ? { worktreeSetupScript: input.worktreeSetupScript }
        : {}),
      ...(input.routingPreset !== undefined ? { routingPreset: input.routingPreset } : {}),
      ...(input.requireIndependentReview !== undefined
        ? { requireIndependentReview: input.requireIndependentReview }
        : {}),
    });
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

  const handleUpdateTaskStatus = (taskId: string, status: TaskStatus) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateTaskStatus({ projectId, taskId, status });
  };

  const handleUpdateGoalDocument = (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
  ) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.updateGoalDocument({
      projectId,
      sections,
      ...(expectedVersion !== undefined ? { expectedVersion } : {}),
    });
  };

  const handleReplaceContextSection = (input: ReplaceContextSectionInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.replaceContextSection({
      projectId,
      docName: input.docName,
      sectionId: input.sectionId,
      heading: input.heading,
      body: input.body,
      expectedVersion: input.expectedVersion,
    });
  };

  const handleAppendContextEntry = (input: AppendContextEntryInput) => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.appendContextEntry({
      projectId,
      docName: input.docName,
      title: input.title,
      body: input.body,
      sourceThreadId: store.state.selectedThreadId,
    });
  };

  const handleReviewContextProposal = (proposalId: string, decision: "accept" | "reject") => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    wsClient?.reviewContextProposal({ projectId, proposalId, decision });
  };

  const handleResumeAutonomousLoop = () => {
    const projectId = store.state.projectId;
    if (!projectId) {
      return;
    }
    const coordId = coordinatorThread()?.id;
    wsClient?.resumeAutonomousLoop({
      projectId,
      ...(coordId ? { threadId: coordId } : {}),
    });
  };

  return (
    <div
      data-pending-failover-ids={projectPendingFailoverIds()}
      class="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100"
    >
      <LeftSidebar
        connectionStatus={wsClient.status()}
        projects={projectsList()}
        activeProjectId={store.state.projectId}
        loadedProjectId={store.state.loadedProjectId}
        threads={projectThreads()}
        threadsById={store.state.threads}
        threadSummaries={store.state.threadSummaries}
        arenas={projectArenas()}
        selectedThreadId={store.state.selectedThreadId}
        selectedArenaId={store.state.selectedArenaId}
        inboxPendingCount={store.state.inboxPendingCount}
        pendingPermissionCountByThread={pendingPermissionCountByThread()}
        conflictsByThread={store.state.conflicts}
        worktreesByThread={store.state.worktrees}
        isConnected={isConnected()}
        onSelectProject={handleSelectProject}
        onSelectThread={handleSelectThread}
        onSelectProjectThread={handleSelectProjectThread}
        onSelectArena={handleSelectArena}
        onCancelReminder={handleCancelReminder}
        onCreateProject={handleCreateProject}
        onCreateThread={handleCreateThread}
      />

      <Show
        when={selectedArena()}
        fallback={
          <ChatTimeline
            thread={selectedThread()}
            threads={store.state.threads}
            activeTurn={activeTurn()}
            itemIds={activeTimelineIds()}
            items={store.state.items}
            pendingMessageIds={pendingMessageIds()}
            safeMode={store.state.safeMode}
            engineCircuits={store.state.engineCircuits}
            circuitNowMs={store.circuitNowMs()}
            pendingFailovers={pendingFailovers()}
            inboxPendingCount={store.state.inboxPendingCount}
            autonomousPaused={store.state.autonomousPaused}
            autonomousTurnsSinceUser={store.state.autonomousTurnsSinceUser}
            autonomousPauseReason={store.state.autonomousPauseReason}
            lastError={store.state.lastError}
            isConnected={isConnected()}
            draft={currentThreadDraft()}
            onDraftChange={handleDraftChange}
            onSendPrompt={handleSendPrompt}
            onBtwRequested={handleBtwRequested}
            onForkThread={handleForkThread}
            onStartArena={handleStartArena}
            onAcceptFailover={handleAcceptFailover}
            onDismissFailover={handleDismissFailover}
            onCancelTurn={handleCancelTurn}
            onSwitchEngine={handleSwitchEngine}
            onSelectThread={handleSelectThread}
            onResumeAutonomousLoop={handleResumeAutonomousLoop}
            onDismissError={() => store.clearError()}
          />
        }
      >
        {(arena) => (
          <ArenaSplitView
            arena={arena()}
            threads={store.state.threads}
            turns={store.state.turns}
            diffs={store.state.diffs}
            diffLoading={store.state.diffLoading}
            diffError={store.state.diffError}
            diffReceivedCount={store.state.diffReceivedCount}
            worktrees={store.state.worktrees}
            safeMode={store.state.safeMode}
            lastError={store.state.lastError}
            isConnected={isConnected()}
            onBackToChat={handleBackToChat}
            onSelectThread={handleSelectThread}
            onRequestDiff={handleRequestDiffForThread}
            onAdoptWinner={handleAdoptArenaWinner}
            onDiscardArena={handleDiscardArena}
            onDismissError={() => store.clearError()}
          />
        )}
      </Show>

      <RightInspector
        connectionStatus={wsClient.status()}
        reconnectAttempt={wsClient.reconnectAttempt()}
        wsUrl={wsClient.wsUrl}
        epoch={store.state.epoch}
        seq={store.state.seq}
        activeProject={activeProject()}
        activeTurn={activeTurn()}
        selectedThreadId={store.state.selectedThreadId}
        threads={store.state.threads}
        permissions={allPermissions()}
        tasks={projectTasks()}
        sharedContext={store.state.sharedContext}
        engineCircuits={store.state.engineCircuits}
        circuitNowMs={store.circuitNowMs()}
        inboxPendingCount={store.state.inboxPendingCount}
        autonomousPaused={store.state.autonomousPaused}
        autonomousTurnsSinceUser={store.state.autonomousTurnsSinceUser}
        worktree={selectedWorktree()}
        diff={selectedDiff()}
        diffLoading={selectedDiffLoading()}
        conflicts={selectedConflicts()}
        conflictsByThread={store.state.conflicts}
        prs={selectedPrs()}
        prsByThread={store.state.prs}
        defaultBaseBranch={primaryRepository()?.defaultBaseBranch ?? "main"}
        isConnected={isConnected()}
        isCreatingPr={isCreatingPr()}
        onSelectThread={handleSelectThread}
        onResolvePermission={handleResolvePermission}
        onReconnect={() => wsClient?.connect()}
        onRequestDiff={handleRequestDiff}
        onCreatePullRequest={handleCreatePullRequest}
        onUpdateTaskStatus={handleUpdateTaskStatus}
        onUpdateGoalDocument={handleUpdateGoalDocument}
        onReplaceContextSection={handleReplaceContextSection}
        onAppendContextEntry={handleAppendContextEntry}
        onReviewContextProposal={handleReviewContextProposal}
        onScheduleReminder={handleScheduleReminder}
        onCancelReminder={handleCancelReminder}
        onUpdateProjectSettings={handleUpdateProjectSettings}
      />
    </div>
  );
}
