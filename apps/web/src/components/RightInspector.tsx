import type {
  Permission,
  PermissionDecision,
  PullRequestInfo,
  SharedContextSection,
  SharedContextState,
  TaskItem,
  TaskStatus,
  Thread,
  ThreadConflictInfo,
  ThreadDiffPayload,
  ThreadWorktreeInfo,
  Turn,
} from "@anyprojects/contracts";
import { createEffect, createMemo, createSignal, For, Match, Show, Switch } from "solid-js";
import type { ConnectionStatus } from "../ws-client.js";
import { type CreatePullRequestFormInput, DiffViewer } from "./DiffViewer.js";
import { ConflictBadge, PermissionStatusBadge, TurnStatusPill } from "./EngineBadge.js";
import {
  type AppendContextEntryInput,
  type ReplaceContextSectionInput,
  SharedContextPanel,
} from "./SharedContextPanel.js";
import { TaskBoard } from "./TaskBoard.js";

export type RightPaneTab = "inspector" | "tasks" | "context" | "diff";

export interface RightInspectorProps {
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly activeTurn: Turn | undefined;
  readonly selectedThreadId: string | null;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly permissions: readonly Permission[];
  readonly tasks: readonly TaskItem[];
  readonly sharedContext: SharedContextState;
  readonly inboxPendingCount: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs: readonly PullRequestInfo[];
  readonly prsByThread: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly defaultBaseBranch: string;
  readonly isConnected: boolean;
  readonly isCreatingPr: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onReconnect: () => void;
  readonly onRequestDiff: () => void;
  readonly onCreatePullRequest: (input: CreatePullRequestFormInput) => void;
  readonly onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  readonly onUpdateGoalDocument: (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
  ) => void;
  readonly onReplaceContextSection: (input: ReplaceContextSectionInput) => void;
  readonly onAppendContextEntry: (input: AppendContextEntryInput) => void;
  readonly onReviewContextProposal: (proposalId: string, decision: "accept" | "reject") => void;
}

export function RightInspector(props: RightInspectorProps) {
  const [activeTab, setActiveTab] = createSignal<RightPaneTab>("inspector");

  const selectedThread = createMemo(() =>
    props.selectedThreadId ? props.threads[props.selectedThreadId] : undefined,
  );

  // Auto-fetch diff when user opens Diff & PR tab on a thread with no cached diff yet
  createEffect(() => {
    const tab = activeTab();
    const tid = props.selectedThreadId;
    if (
      tab === "diff" &&
      tid &&
      props.isConnected &&
      props.diff === undefined &&
      !props.diffLoading
    ) {
      props.onRequestDiff();
    }
  });

  const pendingPermissions = createMemo(() =>
    props.permissions
      .filter((p) => p.status === "pending")
      .sort((a, b) => a.createdAt - b.createdAt),
  );

  const resolvedPermissions = createMemo(() =>
    props.permissions
      .filter((p) => p.status !== "pending")
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))
      .slice(0, 12),
  );

  const hasConflicts = createMemo(() => {
    const t = selectedThread();
    return props.conflicts.length > 0 || (t?.conflictThreadIds.length ?? 0) > 0;
  });

  const activeTaskCount = createMemo(
    () => props.tasks.filter((task) => task.status !== "cancelled").length,
  );

  const pendingProposalCount = createMemo(
    () => props.sharedContext.proposals.filter((proposal) => proposal.status === "pending").length,
  );

  const statusBadgeClass = () => {
    switch (props.connectionStatus) {
      case "connected":
        return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
      case "connecting":
      case "reconnecting":
        return "bg-amber-500/15 text-amber-300 border-amber-500/30";
      case "disconnected":
        return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    }
  };

  return (
    <aside class="flex h-full w-[388px] shrink-0 flex-col border-l border-zinc-800/90 bg-zinc-950">
      {/* Header with 4-Tab Switcher */}
      <div class="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/90 px-2.5">
        <div
          role="tablist"
          aria-label="Right Inspector Tabs"
          class="grid flex-1 grid-cols-4 items-center gap-0.5 rounded-lg bg-zinc-900/90 p-0.5"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "inspector"}
            aria-label="Inspector & Permissions"
            onClick={() => setActiveTab("inspector")}
            class={`flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "inspector"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Perms</span>
            <Show when={pendingPermissions().length > 0}>
              <span class="rounded-full bg-amber-500/20 px-1 py-0.5 font-mono text-[9.5px] font-semibold text-amber-300">
                {pendingPermissions().length}
              </span>
            </Show>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "tasks"}
            aria-label="Task Board"
            onClick={() => setActiveTab("tasks")}
            class={`flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "tasks"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Tasks</span>
            <Show when={activeTaskCount() > 0}>
              <span class="rounded-full bg-sky-500/20 px-1 py-0.5 font-mono text-[9.5px] font-semibold text-sky-300">
                {activeTaskCount()}
              </span>
            </Show>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "context"}
            aria-label="Shared Context"
            onClick={() => setActiveTab("context")}
            class={`flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "context"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Context</span>
            <Show when={pendingProposalCount() > 0}>
              <span class="rounded-full bg-amber-500/20 px-1 py-0.5 font-mono text-[9.5px] font-semibold text-amber-300">
                {pendingProposalCount()}
              </span>
            </Show>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "diff"}
            aria-label="Diff & PR"
            onClick={() => setActiveTab("diff")}
            class={`flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "diff"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Diff &amp; PR</span>
            <Show when={hasConflicts()}>
              <span
                title="Worktree conflicts detected"
                class="h-1.5 w-1.5 rounded-full bg-rose-400"
              />
            </Show>
            <Show when={props.diff && props.diff.files.length > 0}>
              <span class="rounded-full bg-sky-500/20 px-1 py-0.5 font-mono text-[9.5px] font-semibold text-sky-300">
                {props.diff?.files.length}
              </span>
            </Show>
          </button>
        </div>
      </div>

      <div class="ap-scroll flex-1 overflow-y-auto p-3.5 space-y-4">
        <Switch>
          <Match when={activeTab() === "tasks"}>
            <TaskBoard
              tasks={props.tasks}
              threads={props.threads}
              conflictsByThread={props.conflictsByThread}
              prsByThread={props.prsByThread}
              selectedThreadId={props.selectedThreadId}
              isConnected={props.isConnected}
              onSelectThread={props.onSelectThread}
              onUpdateTaskStatus={props.onUpdateTaskStatus}
            />
          </Match>

          <Match when={activeTab() === "context"}>
            <SharedContextPanel
              sharedContext={props.sharedContext}
              threads={props.threads}
              isConnected={props.isConnected}
              onUpdateGoalDocument={props.onUpdateGoalDocument}
              onReplaceContextSection={props.onReplaceContextSection}
              onAppendContextEntry={props.onAppendContextEntry}
              onReviewContextProposal={props.onReviewContextProposal}
            />
          </Match>

          <Match when={activeTab() === "diff"}>
            <DiffViewer
              thread={selectedThread()}
              worktree={props.worktree}
              diff={props.diff}
              diffLoading={props.diffLoading}
              conflicts={props.conflicts}
              threads={props.threads}
              prs={props.prs}
              defaultBaseBranch={props.defaultBaseBranch}
              isConnected={props.isConnected}
              isCreatingPr={props.isCreatingPr}
              onRequestDiff={props.onRequestDiff}
              onCreatePullRequest={props.onCreatePullRequest}
            />
          </Match>

          <Match when={activeTab() === "inspector"}>
            {/* Inspector Heading & Thread Conflict Alert */}
            <div class="flex items-center justify-between px-0.5">
              <span class="text-[12px] font-semibold tracking-tight text-zinc-100">
                Permissions &amp; Status
              </span>
              <Show when={pendingPermissions().length > 0}>
                <span class="rounded-full bg-amber-500/20 px-2 py-0.5 font-mono text-[10.5px] font-semibold text-amber-300">
                  {pendingPermissions().length} pending
                </span>
              </Show>
            </div>

            <Show when={hasConflicts() && selectedThread()}>
              {(t) => (
                <div class="flex items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/30 px-3 py-2">
                  <div class="min-w-0">
                    <ConflictBadge
                      conflictThreadIds={t().conflictThreadIds}
                      conflictDetails={props.conflicts}
                      threads={props.threads}
                      compact
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setActiveTab("diff")}
                    class="shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-medium text-rose-200 hover:bg-rose-500/25"
                  >
                    View Diff
                  </button>
                </div>
              )}
            </Show>

            {/* Connection & Turn Telemetry */}
            <section class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5">
              <div class="flex items-center justify-between">
                <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Daemon Sync
                </span>
                <span
                  class={`rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase ${statusBadgeClass()}`}
                >
                  {props.connectionStatus}
                  {props.connectionStatus === "reconnecting" && props.reconnectAttempt > 0
                    ? ` #${props.reconnectAttempt}`
                    : ""}
                </span>
              </div>

              <div class="space-y-1 font-mono text-[11px]">
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">endpoint</span>
                  <span class="truncate text-zinc-300">{props.wsUrl}</span>
                </div>
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">epoch</span>
                  <span class="truncate text-zinc-300">
                    {props.epoch ? props.epoch.slice(0, 12) : "—"}
                  </span>
                </div>
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">durable seq</span>
                  <span class="text-zinc-200">{props.seq}</span>
                </div>
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">inbox pending</span>
                  <span class={props.inboxPendingCount > 0 ? "text-amber-300" : "text-zinc-300"}>
                    {props.inboxPendingCount}
                  </span>
                </div>
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">autonomous</span>
                  <span class={props.autonomousPaused ? "text-amber-300" : "text-zinc-300"}>
                    {props.autonomousPaused
                      ? `paused (${props.autonomousTurnsSinceUser})`
                      : `${props.autonomousTurnsSinceUser} turns`}
                  </span>
                </div>
                <Show when={props.worktree}>
                  {(wt) => (
                    <div class="flex items-center justify-between gap-2 text-zinc-400">
                      <span class="text-zinc-500">worktree</span>
                      <span class="truncate text-emerald-300/90">
                        {wt().branchName ?? wt().worktreePath}
                      </span>
                    </div>
                  )}
                </Show>
              </div>

              <Show when={props.connectionStatus !== "connected"}>
                <button
                  type="button"
                  onClick={props.onReconnect}
                  class="w-full rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-zinc-700"
                >
                  Reconnect Now
                </button>
              </Show>

              <Show when={props.activeTurn}>
                {(turn) => (
                  <div class="border-t border-zinc-800 pt-2.5 space-y-1.5">
                    <div class="flex items-center justify-between">
                      <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                        Latest Turn
                      </span>
                      <TurnStatusPill status={turn().status} />
                    </div>
                    <div class="space-y-1 font-mono text-[11px]">
                      <div class="flex items-center justify-between gap-2">
                        <span class="text-zinc-500">trigger</span>
                        <span class="text-zinc-300">
                          {turn().triggerKind} ({turn().trustLevel})
                        </span>
                      </div>
                      <Show when={turn().endCheckpointRef || turn().startCheckpointRef}>
                        <div class="flex items-center justify-between gap-2">
                          <span class="text-zinc-500">checkpoint</span>
                          <span class="truncate text-sky-400/90">
                            {(turn().endCheckpointRef ?? turn().startCheckpointRef ?? "").slice(
                              -16,
                            )}
                          </span>
                        </div>
                      </Show>
                      <Show when={turn().errorDetail}>
                        <div class="rounded border border-rose-500/30 bg-rose-950/40 px-2 py-1 text-[11px] text-rose-300 break-words">
                          {turn().errorKind ? `[${turn().errorKind}] ` : ""}
                          {turn().errorDetail}
                        </div>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            </section>

            {/* Permission Approval Tray */}
            <section class="space-y-2.5">
              <div class="flex items-center justify-between px-0.5">
                <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Permission Approval Tray
                </span>
              </div>

              <Show
                when={pendingPermissions().length > 0}
                fallback={
                  <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-5 text-center text-[12px] text-zinc-500">
                    No pending permission requests
                  </div>
                }
              >
                <div class="space-y-2.5">
                  <For each={pendingPermissions()}>
                    {(perm) => {
                      const threadTitle = () =>
                        props.threads[perm.threadId]?.title ?? perm.threadId.slice(-6);
                      const isCurrentThread = () => perm.threadId === props.selectedThreadId;
                      return (
                        <div
                          class={`rounded-xl border p-3 space-y-2.5 ${
                            isCurrentThread()
                              ? "border-amber-500/40 bg-amber-950/20"
                              : "border-zinc-800 bg-zinc-900/70"
                          }`}
                        >
                          <div class="flex items-start justify-between gap-2">
                            <div class="min-w-0">
                              <div class="flex items-center gap-1.5">
                                <span class="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                                  {perm.toolKind}
                                </span>
                                <span class="truncate font-mono text-[12px] font-semibold text-zinc-100">
                                  {perm.toolName}
                                </span>
                              </div>
                              <div class="mt-0.5 text-[11px] text-zinc-500">
                                Thread: {threadTitle()}
                              </div>
                            </div>
                            <PermissionStatusBadge status={perm.status} />
                          </div>

                          <div class="ap-scroll max-h-28 overflow-auto rounded-md border border-zinc-800/80 bg-zinc-950 px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-zinc-300 break-all">
                            {perm.inputSummary}
                          </div>

                          <div class="grid grid-cols-2 gap-2">
                            <button
                              type="button"
                              disabled={!props.isConnected}
                              onClick={() => props.onResolvePermission(perm.id, "approved")}
                              class="rounded-lg bg-emerald-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              disabled={!props.isConnected}
                              onClick={() => props.onResolvePermission(perm.id, "denied")}
                              class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
                            >
                              Deny
                            </button>
                          </div>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </Show>
            </section>

            {/* Recent Resolved Permissions */}
            <Show when={resolvedPermissions().length > 0}>
              <section class="space-y-2">
                <div class="px-0.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                  Recent Decisions
                </div>
                <div class="space-y-1.5">
                  <For each={resolvedPermissions()}>
                    {(perm) => (
                      <div class="rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-2.5 py-2">
                        <div class="flex items-center justify-between gap-2">
                          <span class="truncate font-mono text-[11.5px] text-zinc-300">
                            {perm.toolName}
                          </span>
                          <PermissionStatusBadge status={perm.status} />
                        </div>
                        <div class="mt-1 truncate font-mono text-[10.5px] text-zinc-500">
                          {perm.inputSummary}
                        </div>
                      </div>
                    )}
                  </For>
                </div>
              </section>
            </Show>
          </Match>
        </Switch>
      </div>
    </aside>
  );
}
