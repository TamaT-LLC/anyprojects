import {
  ALL_ENGINE_IDS,
  ALL_ROUTING_PRESETS,
  type CircuitBreakerState,
  type ClientCommandType,
  type DaemonStatusSnapshot,
  type EngineCircuitStatus,
  type EngineId,
  type IssuedDeviceToken,
  isCommandAllowedForAuthContext,
  isUntrustedPermission,
  LOCAL_AUTH_CONTEXT,
  type PairedDeviceRecord,
  type Permission,
  type PermissionDecision,
  type Project,
  type ProjectRepository,
  type PullRequestInfo,
  previewProjectRoutingSlots,
  type RemoteAuthContext,
  type RoutingPreset,
  type SharedContextDocName,
  type SharedContextEntryDocName,
  type SharedContextSection,
  type SharedContextState,
  type SubscriptionRecord,
  type TailscaleStatus,
  type TaskItem,
  type TaskStatus,
  type Thread,
  type ThreadConflictInfo,
  type ThreadDiffPayload,
  type ThreadWorktreeInfo,
  type Turn,
} from "@anyprojects/contracts";
import { ArrowLeft, ArrowUpRight, Settings2, X } from "lucide";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  Show,
  Suspense,
  Switch,
  untrack,
} from "solid-js";
import { type ProjectActivity, THREAD_LABEL } from "../project-activity.js";
import type { ConnectionStatus } from "../ws-client.js";
import type { CreatePullRequestFormInput, PullRequestDraftState } from "./diff-draft.js";
import {
  ConflictBadge,
  ENGINE_META,
  PermissionStatusBadge,
  TurnStatusPill,
} from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import { formatReminderTime } from "./LeftSidebar.js";
import type { IssueDeviceTokenFormInput } from "./RemoteAccessPanel.js";
import { type ChangeRepository, RepositorySettings, threadTarget } from "./RepositoryControls.js";
import type {
  AppendContextEntryInput,
  ArchEditSectionDraftState,
  ArchNewSectionDraftState,
  ContextEntryDraftState,
  GoalDraftState,
  ReplaceContextSectionInput,
} from "./shared-context-drafts.js";
import { type CreateSubscriptionInput, UntrustedBadge } from "./subscription-meta.js";
import type { TaskBoardViewMode } from "./task-meta.js";

const TaskBoard = lazy(() => import("./TaskBoard.js").then((m) => ({ default: m.TaskBoard })));
const SharedContextPanel = lazy(() =>
  import("./SharedContextPanel.js").then((m) => ({ default: m.SharedContextPanel })),
);
const DiffViewer = lazy(() => import("./DiffViewer.js").then((m) => ({ default: m.DiffViewer })));
const SubscriptionsPanel = lazy(() =>
  import("./SubscriptionsPanel.js").then((m) => ({ default: m.SubscriptionsPanel })),
);
const RemoteAccessPanel = lazy(() =>
  import("./RemoteAccessPanel.js").then((m) => ({ default: m.RemoteAccessPanel })),
);

const PROJECT_TABS = [
  { id: "inspector", label: "Inbox", name: "Inspector & Permissions" },
  { id: "tasks", label: "Tasks", name: "Task Board" },
  { id: "context", label: "Context", name: "Shared Context" },
  { id: "diff", label: "Changes", name: "Diff & PR" },
] as const;

const CHAT_ONLY_TABS = [PROJECT_TABS[0]] as const;

const SETTINGS_TABS = [
  { id: "settings", label: "General", name: "General settings" },
  { id: "subs", label: "Subscriptions", name: "Subscriptions" },
  { id: "remote", label: "Remote access", name: "Remote Access" },
] as const;

const CHAT_SETTINGS_TABS = [SETTINGS_TABS[0], SETTINGS_TABS[2]] as const;

export type RightPaneTab =
  | "inspector"
  | "tasks"
  | "context"
  | "diff"
  | "subs"
  | "remote"
  | "settings";

export interface PendingPermissionsByTrust {
  readonly untrusted: readonly Permission[];
  readonly trusted: readonly Permission[];
}

/** Untrusted (external-subscription) gates are kept apart so batch approve never includes them. */
export function partitionPendingPermissionsByTrust(
  permissions: readonly Permission[],
): PendingPermissionsByTrust {
  const untrusted: Permission[] = [];
  const trusted: Permission[] = [];
  for (const perm of permissions) {
    if (perm.status !== "pending") {
      continue;
    }
    if (isUntrustedPermission(perm)) {
      untrusted.push(perm);
    } else {
      trusted.push(perm);
    }
  }
  return { untrusted, trusted };
}

export function describeUntrustedPermission(
  perm: Pick<Permission, "origin" | "subscriptionId" | "toolName">,
  subscriptionName: string | undefined,
): string {
  const source = subscriptionName
    ? `"${subscriptionName}"`
    : perm.subscriptionId
      ? "An external subscription"
      : "An untrusted turn";
  switch (perm.origin) {
    case "mcp_spawn_worker":
      return `${source} requested a new worker. It starts only after a person explicitly approves.`;
    case "mcp_fork_arena":
      return `${source} requested a comparison. It starts only after a person explicitly approves.`;
    default:
      return `${source} requested ${perm.toolName}. Check the full request before approving.`;
  }
}

export function permissionPrompt(
  perm: Pick<Permission, "origin" | "toolKind" | "toolName">,
): string {
  if (perm.origin === "mcp_spawn_worker") return "Start a new worker?";
  if (perm.origin === "mcp_fork_arena") return "Start a comparison?";
  switch (perm.toolKind.toLowerCase()) {
    case "exec":
    case "execute":
      return "Run this command?";
    case "read":
      return "Allow this read?";
    case "edit":
    case "write":
      return "Allow these file changes?";
    case "delete":
      return "Allow this deletion?";
    case "fetch":
      return "Allow this network request?";
    default:
      return `Allow ${perm.toolName}?`;
  }
}

export function handleRoutingPresetSelectChange(
  selectEl: { value: string },
  savedPreset: RoutingPreset | undefined,
  onUpdate: (patch: { readonly routingPreset: RoutingPreset }) => void,
): void {
  const preset = selectEl.value as RoutingPreset;
  selectEl.value = savedPreset ?? "balanced";
  onUpdate({ routingPreset: preset });
}

export type ReminderPreset = "15m" | "1h" | "tomorrow_9am";

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export function resolveEffectiveCircuitState(
  circuit: EngineCircuitStatus | undefined,
  nowMs = Date.now(),
): CircuitBreakerState {
  if (!circuit) {
    return "closed";
  }
  if (
    circuit.state === "open" &&
    circuit.cooldownUntil !== null &&
    nowMs >= circuit.cooldownUntil
  ) {
    return "half_open";
  }
  return circuit.state;
}

export function computeReminderTimestamp(preset: ReminderPreset, nowMs = Date.now()): number {
  switch (preset) {
    case "15m":
      return nowMs + FIFTEEN_MINUTES_MS;
    case "1h":
      return nowMs + ONE_HOUR_MS;
    case "tomorrow_9am": {
      const target = new Date(nowMs);
      target.setDate(target.getDate() + 1);
      target.setHours(9, 0, 0, 0);
      return target.getTime();
    }
  }
}

export function formatCircuitStateLabel(state: CircuitBreakerState): string {
  switch (state) {
    case "open":
      return "Open (Cooldown)";
    case "half_open":
      return "Half-Open";
    default:
      return "Closed";
  }
}

function circuitPillClass(state: CircuitBreakerState): string {
  switch (state) {
    case "open":
      return "border-rose-500/40 bg-rose-500/15 text-rose-300";
    case "half_open":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
    default:
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  }
}

export interface SetupScriptSyncInput {
  readonly projectChanged: boolean;
  readonly serverScript: string;
  readonly currentDraft: string;
  readonly isDirty: boolean;
  readonly pendingSavedScript: string | null;
}

export interface SetupScriptSyncResult {
  readonly draft: string;
  readonly isDirty: boolean;
  readonly pendingSavedScript: string | null;
}

export function reconcileSetupScriptSync(input: SetupScriptSyncInput): SetupScriptSyncResult {
  if (input.projectChanged) {
    return {
      draft: input.serverScript,
      isDirty: false,
      pendingSavedScript: null,
    };
  }
  if (input.pendingSavedScript !== null && input.serverScript === input.pendingSavedScript) {
    return {
      draft: input.currentDraft,
      isDirty: input.currentDraft !== input.serverScript,
      pendingSavedScript: null,
    };
  }
  if (!input.isDirty) {
    return {
      draft: input.serverScript,
      isDirty: false,
      pendingSavedScript: input.pendingSavedScript,
    };
  }
  return {
    draft: input.currentDraft,
    isDirty: input.isDirty,
    pendingSavedScript: input.pendingSavedScript,
  };
}

export function formatRoutingCandidateLabel(candidate: {
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}): string {
  const details: string[] = [];
  if (candidate.model) {
    details.push(candidate.model);
  }
  if (candidate.effort) {
    details.push(candidate.effort);
  }
  return details.length > 0 ? `${candidate.engine} (${details.join(" · ")})` : candidate.engine;
}

export function shouldClearSetupScriptDraftOnAck(
  currentDraft: string | undefined,
  submittedScript: string,
): boolean {
  if (currentDraft === undefined) {
    return false;
  }
  return currentDraft === submittedScript;
}

export interface ProjectSettingsUpdateInput {
  readonly autoFailoverEnabled?: boolean;
  readonly worktreeSetupScript?: string | null;
  readonly routingPreset?: RoutingPreset;
  readonly requireIndependentReview?: boolean;
  readonly targetProjectId?: string | undefined;
}

export interface RightInspectorProps {
  readonly visible: boolean;
  readonly onClose: () => void;
  readonly activity: ProjectActivity;
  readonly onSelectArena: (id: string) => void;
  readonly onAcceptFailover: (suggestionId: string, targetEngine?: EngineId) => void;
  readonly onDismissFailover: (suggestionId: string) => void;
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly activeProject: Project | undefined;
  readonly localProjectsPath: string | null;
  readonly localChatsPath: string | null;
  readonly repositories: readonly ProjectRepository[];
  readonly onRepositoryChange: ChangeRepository;
  readonly activeTurn: Turn | undefined;
  readonly selectedThreadId: string | null;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly permissions: readonly Permission[];
  readonly tasks: readonly TaskItem[];
  readonly sharedContext: SharedContextState;
  readonly reviewProposals: boolean;
  readonly onToggleProposals: () => void;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number;
  readonly inboxPendingCount: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly reviewThread: Thread | undefined;
  readonly reviewWorktree: ThreadWorktreeInfo | undefined;
  readonly onOpenThreadDiff: (threadId: string) => void;
  readonly diffError: string | null | undefined;
  readonly diff: ThreadDiffPayload | undefined;
  readonly diffLoading: boolean;
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly conflictsByThread: Readonly<Record<string, readonly ThreadConflictInfo[]>>;
  readonly prs: readonly PullRequestInfo[];
  readonly prsByThread: Readonly<Record<string, readonly PullRequestInfo[]>>;
  readonly defaultBaseBranch: string;
  readonly isConnected: boolean;
  readonly isCreatingPr: boolean;
  readonly activeTab?: RightPaneTab | undefined;
  readonly onActiveTabChange?: ((tab: RightPaneTab) => void) | undefined;
  readonly selectedContextDoc?: SharedContextDocName | undefined;
  readonly onSelectedContextDocChange?: ((doc: SharedContextDocName) => void) | undefined;
  readonly goalDraft?: GoalDraftState | undefined;
  readonly onGoalDraftChange?:
    | ((projectId: string, next: GoalDraftState | null) => void)
    | undefined;
  readonly archNewSectionDraft?: ArchNewSectionDraftState | undefined;
  readonly onArchNewSectionDraftChange?:
    | ((projectId: string, next: ArchNewSectionDraftState | null) => void)
    | undefined;
  readonly archEditSectionDraft?: ArchEditSectionDraftState | undefined;
  readonly onArchEditSectionDraftChange?:
    | ((projectId: string, next: ArchEditSectionDraftState | null) => void)
    | undefined;
  readonly entryDraftsByDoc?:
    | Readonly<Partial<Record<SharedContextEntryDocName, ContextEntryDraftState>>>
    | undefined;
  readonly pendingEntryDocs?:
    | Readonly<Partial<Record<SharedContextEntryDocName, boolean>>>
    | undefined;
  readonly onEntryDraftChange?:
    | ((
        projectId: string,
        docName: SharedContextEntryDocName,
        next: ContextEntryDraftState | null,
      ) => void)
    | undefined;
  readonly prDraft?: PullRequestDraftState | undefined;
  readonly onPrDraftChange?:
    | ((key: string, next: PullRequestDraftState | null) => void)
    | undefined;
  readonly setupScriptDraft?: string | undefined;
  readonly isSavingSetupScript?: boolean | undefined;
  readonly onSetupScriptDraftChange?:
    | ((projectId: string, next: string | null) => void)
    | undefined;
  readonly taskViewMode?: TaskBoardViewMode | undefined;
  readonly onTaskViewModeChange?: ((mode: TaskBoardViewMode) => void) | undefined;
  readonly taskShowCancelled?: boolean | undefined;
  readonly onTaskShowCancelledChange?: ((show: boolean) => void) | undefined;
  readonly manualWorkerCount?: number | undefined;
  readonly hasUnsavedContextDraft?: boolean | undefined;
  readonly hasUnsavedPrDraft?: boolean | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onOpenCoordinatorForTask?: (() => void) | undefined;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onReconnect: () => void;
  readonly onRequestDiff: () => void;
  readonly onCreatePullRequest: (input: CreatePullRequestFormInput) => void;
  readonly onUpdateTaskStatus: (taskId: string, status: TaskStatus) => void;
  readonly onUpdateGoalDocument: (
    sections: readonly SharedContextSection[],
    expectedVersion?: number,
    targetProjectId?: string,
  ) => void;
  readonly onReplaceContextSection: (input: ReplaceContextSectionInput) => void;
  readonly onAppendContextEntry: (input: AppendContextEntryInput) => void;
  readonly onReviewContextProposal: (proposalId: string, decision: "accept" | "reject") => void;
  readonly onScheduleReminder: (threadId: string, remindAt: number, note?: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
  readonly onUpdateProjectSettings: (input: ProjectSettingsUpdateInput) => void;
  // --- Phase 5 (all optional so Phase 1-4 callers keep compiling) ---
  readonly authContext?: RemoteAuthContext | undefined;
  readonly subscriptions?: readonly SubscriptionRecord[] | undefined;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>> | undefined;
  readonly pairedDevices?: readonly PairedDeviceRecord[] | undefined;
  readonly tailscaleStatus?: TailscaleStatus | null | undefined;
  readonly daemonStatus?: DaemonStatusSnapshot | null | undefined;
  readonly issuedDeviceToken?: IssuedDeviceToken | null | undefined;
  readonly nowMs?: number | undefined;
  readonly onBatchResolvePermissions?:
    | ((permissionIds: readonly string[], decision: PermissionDecision) => void)
    | undefined;
  readonly onCreateSubscription?: ((input: CreateSubscriptionInput) => boolean) | undefined;
  readonly onToggleSubscription?: ((subscriptionId: string, enabled: boolean) => void) | undefined;
  readonly onPollSubscription?: ((subscriptionId: string) => void) | undefined;
  readonly onDeleteSubscription?: ((subscriptionId: string) => void) | undefined;
  readonly onConfigureTailscaleServe?: ((enabled: boolean) => void) | undefined;
  readonly onIssueDeviceToken?: ((input: IssueDeviceTokenFormInput) => boolean) | undefined;
  readonly onRevokeDeviceToken?: ((deviceId: string) => void) | undefined;
  readonly onDismissIssuedToken?: (() => void) | undefined;
  readonly onBeginDrain?: (() => void) | undefined;
}

export function RightInspector(props: RightInspectorProps) {
  const [localActiveTab, setLocalActiveTab] = createSignal<RightPaneTab>("inspector");
  const activeTab = () => props.activeTab ?? localActiveTab();
  const setActiveTab = (tab: RightPaneTab) => {
    if (props.onActiveTabChange) {
      props.onActiveTabChange(tab);
    } else {
      setLocalActiveTab(tab);
    }
  };
  const [localSetupScriptDraft, setLocalSetupScriptDraft] = createSignal("");
  const [setupScriptDirty, setSetupScriptDirty] = createSignal(false);
  const [pendingSavedScript, setPendingSavedScript] = createSignal<string | null>(null);
  const [localTaskViewMode, setLocalTaskViewMode] = createSignal<TaskBoardViewMode>("kanban");
  const [localTaskShowCancelled, setLocalTaskShowCancelled] = createSignal(false);
  const [localSelectedContextDoc, setLocalSelectedContextDoc] =
    createSignal<SharedContextDocName>("goal");
  let lastSyncedProjectId: string | undefined;

  const selectedThread = createMemo(() =>
    props.selectedThreadId ? props.threads[props.selectedThreadId] : undefined,
  );

  const hasReviewRepository = () =>
    props.repositories.some((repo) =>
      props.reviewThread?.repoId === undefined
        ? repo.isPrimary
        : repo.id === props.reviewThread.repoId,
    );
  const outcome = () =>
    props.reviewThread?.finishSummary?.trim() ||
    props.reviewThread?.latestCheckpointSummary?.trim();

  const chatWorkspacePath = (thread: Thread | undefined) =>
    thread?.role === "chat" && props.localChatsPath
      ? `${props.localChatsPath}/${thread.id}/workspace`
      : undefined;
  const reviewWorkspacePath = () => {
    const thread = props.reviewThread;
    if (thread?.role === "chat") return chatWorkspacePath(thread);
    if (!thread || thread.repoId || !props.localProjectsPath) return undefined;
    const suffix = thread.role === "worker" ? `workers/${thread.id}` : "workspace";
    return `${props.localProjectsPath}/${thread.projectId}/${suffix}`;
  };
  const serverSetupScript = () => props.activeProject?.worktreeSetupScript ?? "";

  const effectiveSetupScriptDraft = () => {
    if (props.onSetupScriptDraftChange) {
      return props.setupScriptDraft ?? serverSetupScript();
    }
    return localSetupScriptDraft();
  };

  const hasUnsavedSetupScript = () => effectiveSetupScriptDraft() !== serverSetupScript();

  createEffect(() => {
    if (props.onSetupScriptDraftChange) {
      return;
    }
    const projectId = props.activeProject?.id;
    const serverScript = serverSetupScript();
    const projectChanged = projectId !== lastSyncedProjectId;
    if (projectChanged) {
      lastSyncedProjectId = projectId;
    }
    const next = reconcileSetupScriptSync({
      projectChanged,
      serverScript,
      currentDraft: untrack(localSetupScriptDraft),
      isDirty: untrack(setupScriptDirty),
      pendingSavedScript: untrack(pendingSavedScript),
    });
    setPendingSavedScript(next.pendingSavedScript);
    setSetupScriptDirty(next.isDirty);
    setLocalSetupScriptDraft(next.draft);
  });

  const handleSetupScriptInput = (value: string) => {
    const pid = props.activeProject?.id;
    if (props.onSetupScriptDraftChange && pid) {
      // While a save is awaiting ACK, keep an explicit draft even if reverted to the current server value
      // so the in-flight ACK does not overwrite the user's latest edit.
      const shouldClear = value === serverSetupScript() && !props.isSavingSetupScript;
      props.onSetupScriptDraftChange(pid, shouldClear ? null : value);
      return;
    }
    setSetupScriptDirty(true);
    setLocalSetupScriptDraft(value);
  };

  const handleSaveProjectSettings = (ev: SubmitEvent) => {
    ev.preventDefault();
    const project = props.activeProject;
    if (!project || !props.isConnected) {
      return;
    }
    const raw = effectiveSetupScriptDraft();
    const isBlank = raw.trim().length === 0;
    const normalizedScript = isBlank ? "" : raw;
    if (!props.onSetupScriptDraftChange) {
      if (normalizedScript === (project.worktreeSetupScript ?? "")) {
        setPendingSavedScript(null);
        setSetupScriptDirty(false);
      } else {
        setPendingSavedScript(normalizedScript);
      }
    }
    props.onUpdateProjectSettings({
      worktreeSetupScript: isBlank ? null : raw,
      targetProjectId: project.id,
    });
  };

  // Auto-fetch diff when user opens Diff & PR tab on a thread with no cached diff yet
  createEffect(() => {
    const tab = activeTab();
    const tid = props.reviewThread?.id;
    if (
      props.visible &&
      tab === "diff" &&
      tid &&
      hasReviewRepository() &&
      props.isConnected &&
      props.diff === undefined &&
      !props.diffError &&
      !props.diffLoading
    ) {
      props.onRequestDiff();
    }
  });

  const pendingPermissions = createMemo(() =>
    [...props.activity.permissions].sort((a, b) => a.createdAt - b.createdAt),
  );

  const pendingByTrust = createMemo(() => partitionPendingPermissionsByTrust(pendingPermissions()));

  const authContext = (): RemoteAuthContext => props.authContext ?? LOCAL_AUTH_CONTEXT;
  const isAllowed = (type: ClientCommandType): boolean =>
    isCommandAllowedForAuthContext(type, authContext());
  const canResolvePermissions = () => props.isConnected && isAllowed("ResolvePermission");
  const canEditProjectSettings = () => props.isConnected && isAllowed("UpdateProjectSettings");

  const subscriptionsList = (): readonly SubscriptionRecord[] => props.subscriptions ?? [];
  const isDaemonDraining = () => props.daemonStatus?.phase === "draining";

  const handleBatchResolve = (ids: readonly string[], decision: PermissionDecision) => {
    if (ids.length === 0 || !canResolvePermissions()) {
      return;
    }
    if (props.onBatchResolvePermissions && isAllowed("BatchResolvePermissions")) {
      props.onBatchResolvePermissions(ids, decision);
      return;
    }
    for (const id of ids) {
      props.onResolvePermission(id, decision);
    }
  };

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

  const hasUnhealthyCircuit = createMemo(() =>
    ALL_ENGINE_IDS.some(
      (engineId) =>
        resolveEffectiveCircuitState(props.engineCircuits[engineId], props.circuitNowMs) !==
        "closed",
    ),
  );

  const reviewConflicts = () => {
    const t = props.reviewThread;
    return t ? (props.conflictsByThread[t.id] ?? t.conflictDetails ?? []) : [];
  };

  const renderPermissionCard = (perm: Permission) => {
    const threadTitle = () => props.threads[perm.threadId]?.title ?? perm.threadId.slice(-6);
    const untrusted = isUntrustedPermission(perm);
    const subscriptionName = () =>
      perm.subscriptionId ? props.subscriptionsById?.[perm.subscriptionId]?.name : undefined;
    return (
      <div
        tabindex="-1"
        data-permission-card={perm.id}
        data-permission-trust={untrusted ? "untrusted" : "trusted"}
        class="ap-permission"
      >
        <header>
          <strong>{permissionPrompt(perm)}</strong>
          <Show when={untrusted}>
            <UntrustedBadge title="External request. Approve individually." />
          </Show>
        </header>
        <Show when={untrusted}>
          <p role="note" data-untrusted-approval-gate="true">
            {describeUntrustedPermission(perm, subscriptionName())}
          </p>
        </Show>
        <button
          type="button"
          class="ap-permission-source"
          onClick={() => props.onSelectThread(perm.threadId)}
        >
          {threadTitle()} <Icon name={ArrowUpRight} size={14} />
        </button>
        <pre class="ap-scroll">{perm.inputSummary || perm.toolName}</pre>
        <details>
          <summary>Tool details</summary>
          <code>{[perm.toolName, perm.toolKind, perm.origin].filter(Boolean).join(" · ")}</code>
        </details>
        <div class="grid grid-cols-2 gap-2">
          <button
            type="button"
            aria-label={
              untrusted ? `Approve untrusted ${perm.toolName}` : `Approve ${perm.toolName}`
            }
            disabled={!canResolvePermissions()}
            onClick={() => props.onResolvePermission(perm.id, "approved")}
            class="rounded-lg bg-emerald-700 px-3 py-1.5 text-[13px] font-semibold text-white transition-colors hover:bg-emerald-600 disabled:opacity-50"
          >
            Approve
          </button>
          <button
            type="button"
            aria-label={untrusted ? `Deny untrusted ${perm.toolName}` : `Deny ${perm.toolName}`}
            disabled={!canResolvePermissions()}
            onClick={() => props.onResolvePermission(perm.id, "denied")}
            class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
          >
            Deny
          </button>
        </div>
      </div>
    );
  };

  const renderPermissionCards = () => (
    <div class="space-y-2.5">
      <For each={pendingByTrust().untrusted}>{(perm) => renderPermissionCard(perm)}</For>
      <For each={pendingByTrust().trusted}>{(perm) => renderPermissionCard(perm)}</For>
    </div>
  );

  const renderBatchPermissionControls = () => (
    <Show when={pendingPermissions().length >= 2}>
      <details class="ap-batch">
        <summary>Bulk actions</summary>
        <Show when={pendingByTrust().untrusted.length}>
          <p>External requests must be approved individually.</p>
        </Show>
        <fieldset
          aria-label="Batch Permission Controls"
          class="m-0 grid min-w-0 grid-cols-2 gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/60 p-2"
        >
          <button
            type="button"
            data-batch-approve-trusted="true"
            disabled={!canResolvePermissions() || pendingByTrust().trusted.length === 0}
            onClick={() =>
              handleBatchResolve(
                pendingByTrust().trusted.map((perm) => perm.id),
                "approved",
              )
            }
            title="Each external request needs its own approval."
            class="rounded-md border border-emerald-500/40 bg-emerald-600/20 px-2 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-600/30 disabled:opacity-50"
          >
            Approve All Trusted ({pendingByTrust().trusted.length})
          </button>
          <button
            type="button"
            data-batch-deny-all="true"
            disabled={!canResolvePermissions() || pendingPermissions().length === 0}
            onClick={() =>
              handleBatchResolve(
                pendingPermissions().map((perm) => perm.id),
                "denied",
              )
            }
            class="rounded-md border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-200 hover:bg-rose-500/20 disabled:opacity-50"
          >
            Deny All ({pendingPermissions().length})
          </button>
        </fieldset>
      </details>
    </Show>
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

  let scrollPane: HTMLDivElement | undefined;
  createEffect(() => {
    // A different tab or project should never inherit the last panel's scroll position.
    if (activeTab() === "diff") void props.reviewThread?.id;
    if (activeTab() === "context") void props.reviewProposals;
    void props.activeProject?.id;
    if (props.visible && scrollPane) scrollPane.scrollTop = 0;
  });

  const activeComparisons = createMemo(() => [
    ...props.activity.ready,
    ...props.activity.comparing,
  ]);

  const reviewThreadsList = createMemo(() => Array.from(props.activity.byId.values()));

  const routingSlotsPreview = createMemo(() => {
    const project = props.activeProject;
    if (!project) {
      return [];
    }
    return previewProjectRoutingSlots({
      preset: project.routingPreset ?? "balanced",
      defaultWorkerEngine: project.defaultWorkerEngine,
      requireIndependentReview: project.requireIndependentReview !== false,
      engineCircuits: props.engineCircuits,
      ...(props.circuitNowMs !== undefined ? { nowMs: props.circuitNowMs } : {}),
    });
  });

  const inSettings = () => SETTINGS_TABS.some((tab) => tab.id === activeTab());
  const tabs = (): readonly ((typeof PROJECT_TABS)[number] | (typeof SETTINGS_TABS)[number])[] =>
    inSettings()
      ? props.activeProject
        ? SETTINGS_TABS
        : CHAT_SETTINGS_TABS
      : props.activeProject
        ? PROJECT_TABS
        : CHAT_ONLY_TABS;
  let previousProjectTab: RightPaneTab = "inspector";
  createEffect(() => {
    if (!inSettings()) previousProjectTab = activeTab();
  });
  const toggleSettings = () =>
    setActiveTab(
      inSettings() ? (props.activeProject ? previousProjectTab : "inspector") : "settings",
    );
  const tabKey = (ev: KeyboardEvent, index: number) => {
    const next =
      ev.key === "ArrowRight"
        ? index + 1
        : ev.key === "ArrowLeft"
          ? index - 1
          : ev.key === "Home"
            ? 0
            : ev.key === "End"
              ? tabs().length - 1
              : null;
    if (next === null) return;
    ev.preventDefault();
    const tab = tabs()[(next + tabs().length) % tabs().length];
    if (tab) {
      setActiveTab(tab.id);
      document.getElementById(`tab-${tab.id}`)?.focus();
    }
  };
  return (
    <aside
      id="ap-right"
      tabindex="-1"
      hidden={!props.visible}
      aria-label="Project details"
      data-panel={activeTab()}
      class="ap-inspector"
    >
      <div class="ap-pane-head">
        <span class="truncate font-semibold">
          {inSettings()
            ? "Settings & status"
            : activeTab() === "inspector"
              ? props.activeProject
                ? "Project inbox"
                : "Chat inbox"
              : tabs().find((t) => t.id === activeTab())?.name}
        </span>
        <Show when={activeTab() !== "inspector" && pendingPermissions().length}>
          <button
            type="button"
            class="ap-review-link"
            onClick={() => setActiveTab("inspector")}
            title="Review requests in inbox"
          >
            {pendingPermissions().length} approval{pendingPermissions().length === 1 ? "" : "s"}
          </button>
        </Show>
        <button
          type="button"
          class="ap-icon ml-auto"
          aria-label={inSettings() ? "Back to project details" : "Project settings"}
          title={inSettings() ? "Back to project details" : "Settings & status"}
          onClick={toggleSettings}
        >
          <Show when={inSettings()} fallback={<Icon name={Settings2} size={17} />}>
            <Icon name={ArrowLeft} size={17} />
          </Show>
          <Show when={hasUnsavedSetupScript()}>
            <span class="ap-unsaved" title="Unsaved project settings draft" />
          </Show>
        </button>
        <button
          type="button"
          class="ap-icon"
          aria-label="Close details"
          title="Close details (Esc)"
          onClick={props.onClose}
        >
          <Icon name={X} size={18} />
        </button>
      </div>
      <div
        role="tablist"
        aria-label="Right Inspector Tabs"
        class="ap-panel-tabs"
        data-settings={inSettings()}
      >
        <For each={tabs()}>
          {(tab, index) => (
            <button
              type="button"
              role="tab"
              id={`tab-${tab.id}`}
              tabindex={activeTab() === tab.id ? 0 : -1}
              aria-selected={activeTab() === tab.id}
              aria-label={tab.label}
              aria-controls="ap-panel-content"
              onKeyDown={(ev) => tabKey(ev, index())}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
              <Show when={tab.id === "inspector" && props.activity.attention}>
                <span>{props.activity.attention}</span>
              </Show>
              <Show when={tab.id === "context" && props.hasUnsavedContextDraft}>
                <span class="ap-unsaved" title="Unsaved Shared Context draft" />
              </Show>
              <Show when={tab.id === "diff" && props.hasUnsavedPrDraft}>
                <span class="ap-unsaved" title="Unsaved Pull Request draft" />
              </Show>
              <Show
                when={
                  tab.id === "diff" &&
                  (reviewConflicts().length || props.reviewThread?.conflictThreadIds.length)
                }
              >
                <span class="ap-unsaved bg-rose-400" title="Worktree conflicts detected" />
              </Show>
              <Show when={tab.id === "remote" && (isDaemonDraining() || props.issuedDeviceToken)}>
                <span
                  class="ap-unsaved bg-sky-400"
                  title={isDaemonDraining() ? "Daemon draining" : "Pairing token ready to copy"}
                />
              </Show>
            </button>
          )}
        </For>
      </div>
      <div
        ref={scrollPane}
        id="ap-panel-content"
        role="tabpanel"
        aria-labelledby={`tab-${activeTab()}`}
        class="ap-scroll min-h-0 flex-1 overflow-y-auto p-3.5 space-y-4"
      >
        <Switch>
          <Match when={activeTab() === "tasks"}>
            <Suspense>
              <TaskBoard
                repositories={props.repositories}
                tasks={props.tasks}
                comparisons={activeComparisons()}
                onSelectArena={props.onSelectArena}
                threads={props.threads}
                conflictsByThread={props.conflictsByThread}
                prsByThread={props.prsByThread}
                selectedThreadId={props.selectedThreadId}
                isConnected={props.isConnected && isAllowed("UpdateTaskStatus")}
                viewMode={props.taskViewMode ?? localTaskViewMode()}
                onViewModeChange={(mode) => {
                  if (props.onTaskViewModeChange) {
                    props.onTaskViewModeChange(mode);
                  } else {
                    setLocalTaskViewMode(mode);
                  }
                }}
                showCancelled={props.taskShowCancelled ?? localTaskShowCancelled()}
                onShowCancelledChange={(show) => {
                  if (props.onTaskShowCancelledChange) {
                    props.onTaskShowCancelledChange(show);
                  } else {
                    setLocalTaskShowCancelled(show);
                  }
                }}
                manualWorkerCount={props.manualWorkerCount}
                onSelectThread={props.onSelectThread}
                onUpdateTaskStatus={props.onUpdateTaskStatus}
                onOpenCoordinatorForTask={props.onOpenCoordinatorForTask}
                onOpenThreadDiff={props.onOpenThreadDiff}
              />
            </Suspense>
          </Match>

          <Match when={activeTab() === "context"}>
            <Suspense>
              <SharedContextPanel
                visible={props.visible}
                projectId={props.activeProject?.id}
                projectName={props.activeProject?.name}
                sharedContext={props.sharedContext}
                reviewProposals={props.reviewProposals}
                onToggleProposals={props.onToggleProposals}
                threads={props.threads}
                isConnected={props.isConnected && isAllowed("ReviewContextProposal")}
                selectedDoc={props.selectedContextDoc ?? localSelectedContextDoc()}
                onSelectedDocChange={(doc) => {
                  if (props.onSelectedContextDocChange) {
                    props.onSelectedContextDocChange(doc);
                  } else {
                    setLocalSelectedContextDoc(doc);
                  }
                }}
                goalDraft={props.goalDraft}
                onGoalDraftChange={props.onGoalDraftChange}
                archNewSectionDraft={props.archNewSectionDraft}
                onArchNewSectionDraftChange={props.onArchNewSectionDraftChange}
                archEditSectionDraft={props.archEditSectionDraft}
                onArchEditSectionDraftChange={props.onArchEditSectionDraftChange}
                entryDraftsByDoc={props.entryDraftsByDoc}
                pendingEntryDocs={props.pendingEntryDocs}
                onEntryDraftChange={props.onEntryDraftChange}
                onUpdateGoalDocument={props.onUpdateGoalDocument}
                onReplaceContextSection={props.onReplaceContextSection}
                onAppendContextEntry={props.onAppendContextEntry}
                onReviewContextProposal={props.onReviewContextProposal}
              />
            </Suspense>
          </Match>

          <Match when={activeTab() === "diff"}>
            <label class="ap-review-target">
              <span>Review changes in</span>
              <select
                aria-label="Review changes in"
                value={props.reviewThread?.id ?? ""}
                onChange={(ev) => props.onOpenThreadDiff(ev.currentTarget.value)}
              >
                <For each={reviewThreadsList()}>
                  {(thread) => (
                    <option value={thread.id} selected={thread.id === props.reviewThread?.id}>
                      {thread.title} · {threadTarget(thread, props.repositories)} ·{" "}
                      {ENGINE_META[thread.preferredEngine].label}
                    </option>
                  )}
                </For>
              </select>
            </label>
            <Show
              when={
                props.reviewThread?.arenaGroupId &&
                props.activity.arenaIds.has(props.reviewThread.arenaGroupId) &&
                props.reviewThread.arenaGroupId
              }
            >
              {(id) => (
                <button type="button" class="ap-link" onClick={() => props.onSelectArena(id())}>
                  Compare all versions <Icon name={ArrowUpRight} size={14} />
                </button>
              )}
            </Show>
            <Show when={outcome() || props.reviewThread?.finishNextSteps}>
              <section class="ap-review-summary" aria-label="Result summary">
                <Show when={outcome()}>
                  {(summary) => (
                    <>
                      <h3>What changed</h3>
                      <p>{summary()}</p>
                    </>
                  )}
                </Show>
                <Show when={props.reviewThread?.finishNextSteps}>
                  {(steps) => (
                    <>
                      <h3>Next step</h3>
                      <p>{steps()}</p>
                    </>
                  )}
                </Show>
              </section>
            </Show>
            <Show when={hasReviewRepository() && props.diffError}>
              {(message) => (
                <p role="alert" class="text-sm text-rose-300">
                  {message()}
                </p>
              )}
            </Show>
            <Show
              when={hasReviewRepository()}
              fallback={
                <div class="space-y-2 text-xs leading-relaxed text-zinc-400">
                  <p>
                    {props.reviewThread?.repoId
                      ? "Reconnect this repository to review changes."
                      : "Workspace files have no Git diff or pull requests."}
                  </p>
                  <Show when={reviewWorkspacePath()}>
                    {(path) => (
                      <div>
                        <p>Local folder · Created on first use</p>
                        <code class="block select-all break-all text-zinc-200">{path()}</code>
                      </div>
                    )}
                  </Show>
                </div>
              }
            >
              <Suspense>
                <DiffViewer
                  projectId={props.activeProject?.id}
                  projectName={props.activeProject?.name}
                  thread={props.reviewThread}
                  worktree={props.reviewWorktree}
                  diff={props.diff}
                  diffLoading={props.diffLoading}
                  diffError={props.diffError}
                  conflicts={reviewConflicts()}
                  threads={props.threads}
                  prs={props.prs}
                  defaultBaseBranch={props.defaultBaseBranch}
                  isConnected={props.isConnected}
                  isCreatingPr={props.isCreatingPr}
                  canCreatePr={isAllowed("CreatePullRequest")}
                  writableCheckout={
                    props.reviewThread?.role === "worker" &&
                    !props.reviewThread.readOnly &&
                    (props.reviewWorktree
                      ? Boolean(props.reviewWorktree.branchName)
                      : !props.reviewThread.requiresWorktree)
                  }
                  prDraft={props.prDraft}
                  onPrDraftChange={props.onPrDraftChange}
                  onRequestDiff={props.onRequestDiff}
                  onCreatePullRequest={props.onCreatePullRequest}
                />
              </Suspense>
            </Show>
          </Match>

          <Match when={activeTab() === "subs"}>
            <Suspense>
              <SubscriptionsPanel
                projectId={props.activeProject?.id}
                projectName={props.activeProject?.name}
                subscriptions={subscriptionsList()}
                isConnected={props.isConnected}
                canManage={isAllowed("CreateSubscription")}
                onCreate={(input) => props.onCreateSubscription?.(input) ?? false}
                onToggleEnabled={(id, enabled) => props.onToggleSubscription?.(id, enabled)}
                onPollNow={(id) => props.onPollSubscription?.(id)}
                onDelete={(id) => props.onDeleteSubscription?.(id)}
              />
            </Suspense>
          </Match>

          <Match when={activeTab() === "remote"}>
            <Suspense>
              <RemoteAccessPanel
                authContext={authContext()}
                tailscaleStatus={props.tailscaleStatus ?? null}
                daemonStatus={props.daemonStatus ?? null}
                pairedDevices={props.pairedDevices ?? []}
                issuedDeviceToken={props.issuedDeviceToken ?? null}
                isConnected={props.isConnected}
                nowMs={props.nowMs ?? Date.now()}
                canConfigureTailscale={isAllowed("ConfigureTailscaleServe")}
                canIssueDeviceToken={isAllowed("IssueDeviceToken")}
                canRevokeDeviceToken={isAllowed("RevokeDeviceToken")}
                canBeginDrain={isAllowed("BeginDaemonDrain")}
                onConfigureTailscaleServe={(enabled) => props.onConfigureTailscaleServe?.(enabled)}
                onIssueDeviceToken={(input) => props.onIssueDeviceToken?.(input) ?? false}
                onRevokeDeviceToken={(id) => props.onRevokeDeviceToken?.(id)}
                onDismissIssuedToken={() => props.onDismissIssuedToken?.()}
                onBeginDrain={() => props.onBeginDrain?.()}
              />
            </Suspense>
          </Match>

          <Match when={activeTab() === "inspector"}>
            <Show when={props.activity.attention === 0 && !pendingPermissions().length}>
              <div class="py-7 text-center">
                <h2 class="text-sm font-semibold">Nothing needs your attention</h2>
                <p class="mt-1 text-xs text-zinc-400">
                  Approvals and review requests will appear here.
                </p>
              </div>
            </Show>
            {/* Keep approvals first, with external requests outside batch approval. */}
            <Show when={pendingPermissions().length > 0}>
              <section aria-label="Permission Approval Tray" class="space-y-2.5">
                <div class="flex items-center justify-between px-0.5">
                  <h2 class="text-sm font-semibold text-zinc-100">Approvals</h2>
                  <span class="text-xs text-amber-200">{pendingPermissions().length} pending</span>
                </div>
                {renderPermissionCards()}
                {renderBatchPermissionControls()}
              </section>
            </Show>

            <Show when={chatWorkspacePath(selectedThread())}>
              {(path) => (
                <section
                  aria-label="Chat files"
                  class="space-y-1 rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 text-xs leading-relaxed"
                >
                  <h2 class="text-sm font-semibold text-zinc-100">Chat files</h2>
                  <p class="text-zinc-400">This folder stays with the chat when you move it.</p>
                  <code class="block select-all break-all text-zinc-200">{path()}</code>
                </section>
              )}
            </Show>

            {/* Usage limit Suggestion Banners */}
            <Show when={props.activity.failovers.length > 0}>
              <section aria-label="Failover Suggestions" class="space-y-2">
                <For each={props.activity.failovers}>
                  {(suggestion) => {
                    const failedLabel = () => ENGINE_META[suggestion.failedEngine].label;
                    const targetEngine = () => suggestion.suggestedEngine;
                    const targetLabel = () => {
                      const target = targetEngine();
                      return target ? ENGINE_META[target].label : null;
                    };
                    const suggestionThread = () => props.threads[suggestion.threadId];
                    const suggestionStaleOrArchived = () => {
                      const th = suggestionThread();
                      return (
                        !th ||
                        th.status === "archived" ||
                        th.preferredEngine !== suggestion.failedEngine
                      );
                    };
                    const threadTitle = () =>
                      suggestionThread()?.title ?? suggestion.threadId.slice(-6);

                    return (
                      <div
                        tabindex="-1"
                        data-failover-id={suggestion.id}
                        data-failover-status={suggestion.status}
                        class="space-y-3 rounded-xl border border-amber-400/25 bg-amber-500/5 p-3 text-[13px] text-amber-100"
                      >
                        <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                          <span class="shrink-0 rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase text-amber-300">
                            Usage limit
                          </span>
                          <span class="break-words text-zinc-200" title={suggestion.reason}>
                            <Show
                              when={targetLabel()}
                              fallback={`${failedLabel()} paused “${threadTitle()}”. Wait for the limit to reset or choose another engine.`}
                            >
                              {(nextEngineLabel) =>
                                `${failedLabel()} paused “${threadTitle()}”. ${nextEngineLabel()} can continue from the last saved state.`
                              }
                            </Show>
                          </span>
                        </div>

                        <div class="flex flex-wrap items-center gap-1.5">
                          <Show when={targetEngine()}>
                            {(target) => {
                              const targetBlocked = () =>
                                resolveEffectiveCircuitState(
                                  props.engineCircuits[target()],
                                  props.circuitNowMs,
                                ) === "open";
                              return (
                                <button
                                  type="button"
                                  data-failover-action="accept"
                                  aria-label={`Switch to ${ENGINE_META[target()].label} & Continue`}
                                  disabled={
                                    !props.isConnected ||
                                    !isAllowed("AcceptFailover") ||
                                    isDaemonDraining() ||
                                    targetBlocked() ||
                                    suggestionStaleOrArchived()
                                  }
                                  onClick={() => props.onAcceptFailover(suggestion.id, target())}
                                  class="rounded-md border border-emerald-400/40 bg-sky-700 px-2.5 py-1 text-[11.5px] font-semibold text-white transition-colors hover:bg-sky-600 disabled:opacity-50"
                                >
                                  Switch to {ENGINE_META[target()].label} &amp; Continue
                                </button>
                              );
                            }}
                          </Show>
                          <button
                            type="button"
                            data-failover-action="dismiss"
                            aria-label="Dismiss Failover"
                            disabled={!props.isConnected || !isAllowed("DismissFailover")}
                            onClick={() => props.onDismissFailover(suggestion.id)}
                            class="rounded-md border border-amber-400/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
                          >
                            Dismiss
                          </button>
                        </div>
                      </div>
                    );
                  }}
                </For>
              </section>
            </Show>

            <div class="ap-queue">
              <For each={props.activity.waiting}>
                {(thread) => (
                  <button type="button" onClick={() => props.onSelectThread(thread.id)}>
                    <span>{THREAD_LABEL[thread.status]}</span>
                    {thread.title}
                    <Icon name={ArrowUpRight} size={16} />
                  </button>
                )}
              </For>
              <For each={props.activity.ready}>
                {(arena) => (
                  <button type="button" onClick={() => props.onSelectArena(arena.id)}>
                    <span>Compare {arena.workerThreadIds.length} versions</span>
                    {arena.title}
                    <Icon name={ArrowUpRight} size={16} />
                  </button>
                )}
              </For>
              <For each={props.activity.review}>
                {(task) => (
                  <button
                    type="button"
                    onClick={() =>
                      task.assignedThreadId && props.activity.byId.has(task.assignedThreadId)
                        ? props.onOpenThreadDiff(task.assignedThreadId)
                        : setActiveTab("tasks")
                    }
                  >
                    <span>Ready for review</span>
                    {task.title}
                    <Icon name={ArrowUpRight} size={16} />
                  </button>
                )}
              </For>
              <Show when={props.activity.proposals.length}>
                {(count) => (
                  <button type="button" onClick={props.onToggleProposals}>
                    <span>Shared context</span>Review {count()} proposed{" "}
                    {count() === 1 ? "update" : "updates"}
                    <Icon name={ArrowUpRight} size={16} />
                  </button>
                )}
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
                    onClick={() => props.onOpenThreadDiff(t().id)}
                    class="shrink-0 rounded border border-rose-500/40 bg-rose-500/15 px-2 py-0.5 text-[10.5px] font-medium text-rose-200 hover:bg-rose-500/25"
                  >
                    View Diff
                  </button>
                </div>
              )}
            </Show>

            {/* Worker Reminder Controls */}
            <Show
              when={
                selectedThread()?.role === "worker" &&
                selectedThread()?.status !== "archived" &&
                selectedThread()
              }
            >
              {(worker) => (
                <section
                  aria-label="Remind Later"
                  class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                      Remind Later
                    </span>
                    <Show when={worker().remindAt !== null}>
                      <span class="rounded-full border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] text-violet-300">
                        {formatReminderTime(worker().remindAt)}
                      </span>
                    </Show>
                  </div>

                  <Show
                    when={worker().remindAt === null}
                    fallback={
                      <button
                        type="button"
                        aria-label="Wake Worker Now"
                        disabled={!props.isConnected || !isAllowed("ScheduleReminder")}
                        onClick={() => props.onCancelReminder(worker().id)}
                        class="w-full rounded-md border border-violet-500/40 bg-violet-500/15 px-2.5 py-1.5 text-[11.5px] font-semibold text-violet-200 hover:bg-violet-500/25 disabled:opacity-50"
                      >
                        Wake Now
                      </button>
                    }
                  >
                    <div class="grid grid-cols-3 gap-1.5">
                      <button
                        type="button"
                        data-remind-preset="15m"
                        aria-label="Remind in +15m"
                        disabled={!props.isConnected || !isAllowed("ScheduleReminder")}
                        onClick={() =>
                          props.onScheduleReminder(
                            worker().id,
                            computeReminderTimestamp("15m"),
                            "Check worker progress in 15 minutes",
                          )
                        }
                        class="rounded-md border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 hover:border-violet-500/50 hover:text-violet-200 disabled:opacity-50"
                      >
                        +15m
                      </button>
                      <button
                        type="button"
                        data-remind-preset="1h"
                        aria-label="Remind in +1h"
                        disabled={!props.isConnected || !isAllowed("ScheduleReminder")}
                        onClick={() =>
                          props.onScheduleReminder(
                            worker().id,
                            computeReminderTimestamp("1h"),
                            "Check worker progress in 1 hour",
                          )
                        }
                        class="rounded-md border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 hover:border-violet-500/50 hover:text-violet-200 disabled:opacity-50"
                      >
                        +1h
                      </button>
                      <button
                        type="button"
                        data-remind-preset="tomorrow_9am"
                        aria-label="Remind Tomorrow 9:00"
                        disabled={!props.isConnected || !isAllowed("ScheduleReminder")}
                        onClick={() =>
                          props.onScheduleReminder(
                            worker().id,
                            computeReminderTimestamp("tomorrow_9am"),
                            "Resume worker tomorrow morning",
                          )
                        }
                        class="rounded-md border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[10.5px] text-zinc-200 hover:border-violet-500/50 hover:text-violet-200 disabled:opacity-50"
                      >
                        Tomorrow 9:00
                      </button>
                    </div>
                  </Show>
                </section>
              )}
            </Show>

            {/* Recent Resolved Permissions */}
            <Show when={resolvedPermissions().length > 0}>
              <details class="ap-batch space-y-2">
                <summary>Recent Decisions ({resolvedPermissions().length})</summary>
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
              </details>
            </Show>
          </Match>
          <Match when={activeTab() === "settings"}>
            <Show when={props.activeProject?.id} keyed>
              {(projectId) => (
                <RepositorySettings
                  projectId={projectId}
                  repositories={props.repositories}
                  editable={props.isConnected && isAllowed("AttachRepository")}
                  onChange={props.onRepositoryChange}
                />
              )}
            </Show>
            {/* Project Settings & New Worker Auto-Routing */}
            <Show when={props.activeProject}>
              {(project) => (
                <section
                  aria-label="Project Settings"
                  class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2.5"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-400">
                      Project Settings · {project().name}
                    </span>
                  </div>
                  <label class="flex items-center justify-between gap-2 text-[11.5px] text-zinc-200 select-none">
                    <span>Switch engines automatically at usage limits</span>
                    <input
                      type="checkbox"
                      aria-label="Auto-failover"
                      checked={project().autoFailoverEnabled}
                      disabled={!canEditProjectSettings()}
                      onChange={(ev) => {
                        const nextValue = ev.currentTarget.checked;
                        ev.currentTarget.checked = project().autoFailoverEnabled;
                        props.onUpdateProjectSettings({
                          autoFailoverEnabled: nextValue,
                        });
                      }}
                      class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
                    />
                  </label>
                  <div class="space-y-1.5 border-t border-zinc-800/80 pt-2">
                    <div>
                      <label
                        for="project-routing-preset"
                        class="block text-[10.5px] font-medium text-zinc-300"
                      >
                        Engine selection for new workers
                      </label>
                      <p class="text-[10px] text-zinc-400">
                        Existing conversations keep their current engine.
                      </p>
                    </div>
                    <select
                      id="project-routing-preset"
                      aria-label="Routing Preset"
                      value={project().routingPreset ?? "balanced"}
                      disabled={!canEditProjectSettings()}
                      onChange={(ev) => {
                        handleRoutingPresetSelectChange(
                          ev.currentTarget,
                          project().routingPreset,
                          props.onUpdateProjectSettings,
                        );
                      }}
                      class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                    >
                      <For each={ALL_ROUTING_PRESETS}>
                        {(preset) => (
                          <option value={preset}>
                            {preset === "balanced"
                              ? "Balanced"
                              : preset === "speed"
                                ? "Speed-First"
                                : "Quality-First"}
                          </option>
                        )}
                      </For>
                    </select>
                  </div>
                  <div class="space-y-0.5">
                    <label class="flex items-center justify-between gap-2 text-[11.5px] text-zinc-200 select-none">
                      <span>Require independent review</span>
                      <input
                        type="checkbox"
                        aria-label="Require independent review"
                        checked={project().requireIndependentReview !== false}
                        disabled={!canEditProjectSettings()}
                        onChange={(ev) => {
                          const nextValue = ev.currentTarget.checked;
                          ev.currentTarget.checked = project().requireIndependentReview !== false;
                          props.onUpdateProjectSettings({
                            requireIndependentReview: nextValue,
                          });
                        }}
                        class="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
                      />
                    </label>
                    <p class="text-[10px] leading-snug text-zinc-400">
                      Assign reviews to a different model family from the one that wrote the code.
                    </p>
                  </div>
                  <details
                    class="group rounded-lg border border-zinc-800/80 bg-zinc-950/70 p-2"
                    data-routing-preview="true"
                  >
                    <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
                      <span class="flex items-center gap-1.5">
                        <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                          ▸
                        </span>
                        <span>See which engine handles each task</span>
                      </span>
                      <span class="font-mono text-[10.5px] font-normal normal-case text-zinc-400">
                        default: {project().defaultWorkerEngine}
                      </span>
                    </summary>
                    <div class="mt-2 space-y-1.5">
                      <For each={routingSlotsPreview()}>
                        {(entry) => (
                          <div class="rounded border border-zinc-800/60 bg-zinc-900/50 px-2 py-1.5 space-y-1">
                            <div class="flex items-center justify-between gap-2 text-[11px]">
                              <span class="font-mono text-zinc-300">{entry.slot}</span>
                              <Show
                                when={entry.resolved}
                                fallback={<span class="font-mono text-rose-400">unavailable</span>}
                              >
                                {(resolved) => (
                                  <span class="font-mono font-medium text-zinc-100">
                                    {resolved().engine}
                                    {resolved().effort ? ` · ${resolved().effort}` : ""}
                                  </span>
                                )}
                              </Show>
                            </div>
                            <div class="text-[10.5px] text-zinc-300">{entry.selectionReason}</div>
                            <Show when={entry.fallbacks.length > 0}>
                              <div class="font-mono text-[10.5px] text-zinc-400">
                                next:{" "}
                                {entry.fallbacks
                                  .map((f) => formatRoutingCandidateLabel(f))
                                  .join(" → ")}
                              </div>
                            </Show>
                            <Show when={entry.skipped.length > 0}>
                              <div class="font-mono text-[10.5px] text-amber-300/90">
                                skipped:{" "}
                                {entry.skipped.map((s) => `${s.engine} (${s.reason})`).join(", ")}
                              </div>
                            </Show>
                          </div>
                        )}
                      </For>
                    </div>
                  </details>
                  <details
                    class="group rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-2"
                    open={hasUnsavedSetupScript()}
                  >
                    <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-[10.5px] font-medium text-zinc-300">
                      <span class="flex items-center gap-1.5">
                        <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                          ▸
                        </span>
                        <span>Worktree Setup Script</span>
                      </span>
                      <Show
                        when={hasUnsavedSetupScript()}
                        fallback={
                          <span class="font-mono text-[10px] text-zinc-400">
                            {serverSetupScript().trim().length > 0 ? "Configured" : "None"}
                          </span>
                        }
                      >
                        <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">
                          Unsaved
                        </span>
                      </Show>
                    </summary>
                    <form onSubmit={handleSaveProjectSettings} class="mt-2 space-y-1.5">
                      <div class="flex items-start gap-1.5">
                        <textarea
                          id="project-worktree-setup-script"
                          rows={2}
                          aria-label="Worktree Setup Script"
                          placeholder="e.g. cp .env.example .env && pnpm install --offline"
                          value={effectiveSetupScriptDraft()}
                          disabled={!canEditProjectSettings()}
                          onInput={(ev) => handleSetupScriptInput(ev.currentTarget.value)}
                          class="min-w-0 flex-1 resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-400 outline-none focus:border-sky-500 disabled:opacity-50"
                        />
                        <button
                          type="submit"
                          disabled={!canEditProjectSettings()}
                          class="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                        >
                          Save
                        </button>
                      </div>
                    </form>
                  </details>
                </section>
              )}
            </Show>
            {/* Connection & Turn Telemetry (compact when connected & idle/completed, auto-expanded when active/abnormal) */}
            <section class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2">
              <details
                class="group"
                open={
                  props.connectionStatus !== "connected" ||
                  props.activeTurn?.status === "requested" ||
                  props.activeTurn?.status === "dispatched" ||
                  props.activeTurn?.status === "streaming" ||
                  props.activeTurn?.status === "failed" ||
                  props.activeTurn?.status === "interrupted"
                }
              >
                <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
                  <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
                    <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                      ▸
                    </span>
                    <span>Connection details</span>
                  </span>
                  <span
                    class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] uppercase ${statusBadgeClass()}`}
                  >
                    {props.connectionStatus}
                    {props.connectionStatus === "reconnecting" && props.reconnectAttempt > 0
                      ? ` #${props.reconnectAttempt}`
                      : ""}
                  </span>
                </summary>

                <div class="mt-2.5 space-y-1 font-mono text-[11px]">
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
                    class="mt-2.5 w-full rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-zinc-700"
                  >
                    Reconnect Now
                  </button>
                </Show>

                <Show when={props.activeTurn}>
                  {(turn) => (
                    <div class="mt-2.5 border-t border-zinc-800 pt-2.5 space-y-1.5">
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
              </details>
            </section>

            {/* Engine Circuit Breakers (compact when all closed, auto-expanded when unhealthy) */}
            <section
              aria-label="Engine Circuit Breakers"
              class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
            >
              <details class="group" open={hasUnhealthyCircuit()}>
                <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
                  <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
                    <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                      ▸
                    </span>
                    <span>Engine availability</span>
                  </span>
                  <span
                    class={`font-mono text-[10.5px] ${
                      hasUnhealthyCircuit() ? "text-amber-300" : "text-emerald-300/90"
                    }`}
                  >
                    {hasUnhealthyCircuit() ? "Some limited" : "All available"}
                  </span>
                </summary>
                <div class="mt-2 grid gap-1.5">
                  <For each={ALL_ENGINE_IDS}>
                    {(engineId) => {
                      const circuit = () => props.engineCircuits[engineId];
                      const circuitState = (): CircuitBreakerState =>
                        resolveEffectiveCircuitState(circuit(), props.circuitNowMs);
                      return (
                        <div
                          data-circuit-engine={engineId}
                          data-circuit-state={circuitState()}
                          class="flex items-center justify-between gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-2 py-1.5"
                        >
                          <span class="truncate text-xs text-zinc-300">
                            {ENGINE_META[engineId].label}
                          </span>
                          <span
                            title={circuit()?.lastError ?? formatCircuitStateLabel(circuitState())}
                            class={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${circuitPillClass(
                              circuitState(),
                            )}`}
                          >
                            {circuitState() === "closed"
                              ? "Available"
                              : circuitState() === "open"
                                ? "Limited"
                                : "Retry"}
                          </span>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </details>
            </section>
          </Match>
        </Switch>
      </div>
    </aside>
  );
}
