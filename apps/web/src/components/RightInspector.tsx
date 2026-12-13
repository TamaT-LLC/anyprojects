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
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  Show,
  Switch,
  untrack,
} from "solid-js";
import type { ConnectionStatus } from "../ws-client.js";
import {
  type CreatePullRequestFormInput,
  DiffViewer,
  type PullRequestDraftState,
} from "./DiffViewer.js";
import {
  ConflictBadge,
  ENGINE_META,
  PermissionStatusBadge,
  TurnStatusPill,
} from "./EngineBadge.js";
import { formatReminderTime } from "./LeftSidebar.js";
import { type IssueDeviceTokenFormInput, RemoteAccessPanel } from "./RemoteAccessPanel.js";
import {
  type AppendContextEntryInput,
  type ArchEditSectionDraftState,
  type ArchNewSectionDraftState,
  type ContextEntryDraftState,
  type GoalDraftState,
  type ReplaceContextSectionInput,
  SharedContextPanel,
} from "./SharedContextPanel.js";
import {
  type CreateSubscriptionInput,
  countEnabledSubscriptions,
  SubscriptionsPanel,
  UntrustedBadge,
} from "./SubscriptionsPanel.js";
import { TaskBoard, type TaskBoardViewMode } from "./TaskBoard.js";

export type RightPaneTab = "inspector" | "tasks" | "context" | "diff" | "subs" | "remote";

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
    ? `External subscription "${subscriptionName}"`
    : perm.subscriptionId
      ? "An external subscription"
      : "An untrusted turn";
  switch (perm.origin) {
    case "mcp_spawn_worker":
      return `${source} asked the Coordinator to spawn a new worker. Nothing runs until a human explicitly approves.`;
    case "mcp_fork_arena":
      return `${source} asked the Coordinator to fork an arena. Nothing runs until a human explicitly approves.`;
    default:
      return `${source} triggered ${perm.toolName}. Review the request carefully before approving.`;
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
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly activeProject: Project | undefined;
  readonly activeTurn: Turn | undefined;
  readonly selectedThreadId: string | null;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly permissions: readonly Permission[];
  readonly tasks: readonly TaskItem[];
  readonly sharedContext: SharedContextState;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number;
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

  const pendingByTrust = createMemo(() => partitionPendingPermissionsByTrust(pendingPermissions()));

  const authContext = (): RemoteAuthContext => props.authContext ?? LOCAL_AUTH_CONTEXT;
  const isAllowed = (type: ClientCommandType): boolean =>
    isCommandAllowedForAuthContext(type, authContext());
  const canEditProjectSettings = () => props.isConnected && isAllowed("UpdateProjectSettings");

  const subscriptionsList = (): readonly SubscriptionRecord[] => props.subscriptions ?? [];
  const enabledSubscriptionCount = createMemo(() => countEnabledSubscriptions(subscriptionsList()));
  const isDaemonDraining = () => props.daemonStatus?.phase === "draining";

  const handleBatchResolve = (ids: readonly string[], decision: PermissionDecision) => {
    if (ids.length === 0 || !props.isConnected) {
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

  const activeTaskCount = createMemo(
    () => props.tasks.filter((task) => task.status !== "cancelled").length,
  );

  const pendingProposalCount = createMemo(
    () => props.sharedContext.proposals.filter((proposal) => proposal.status === "pending").length,
  );

  const hasUnhealthyCircuit = createMemo(() =>
    ALL_ENGINE_IDS.some(
      (engineId) =>
        resolveEffectiveCircuitState(props.engineCircuits[engineId], props.circuitNowMs) !==
        "closed",
    ),
  );

  const handleOpenThreadDiff = (threadId: string) => {
    props.onSelectThread(threadId);
    setActiveTab("diff");
  };

  const renderPermissionCard = (perm: Permission) => {
    const threadTitle = () => props.threads[perm.threadId]?.title ?? perm.threadId.slice(-6);
    const isCurrentThread = () => perm.threadId === props.selectedThreadId;
    const untrusted = isUntrustedPermission(perm);
    const subscriptionName = () =>
      perm.subscriptionId ? props.subscriptionsById?.[perm.subscriptionId]?.name : undefined;
    return (
      <div
        data-permission-card={perm.id}
        data-permission-trust={untrusted ? "untrusted" : "trusted"}
        class={`rounded-xl border p-3 space-y-2.5 ${
          untrusted
            ? "border-rose-500/60 bg-rose-950/30 ring-1 ring-rose-500/30"
            : isCurrentThread()
              ? "border-amber-500/45 bg-amber-950/25"
              : "border-amber-500/25 bg-zinc-900/80"
        }`}
      >
        <Show when={untrusted}>
          <div
            role="note"
            data-untrusted-approval-gate="true"
            class="space-y-1 rounded-lg border border-rose-500/45 bg-rose-500/10 px-2.5 py-2"
          >
            <div class="flex items-center gap-1.5">
              <span class="rounded bg-rose-500/30 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wide text-rose-100">
                UNTRUSTED APPROVAL GATE
              </span>
              <Show when={perm.origin}>
                {(origin) => <span class="font-mono text-[10px] text-rose-200/90">{origin()}</span>}
              </Show>
            </div>
            <p class="text-[11px] leading-snug text-rose-100/90">
              {describeUntrustedPermission(perm, subscriptionName())}
            </p>
          </div>
        </Show>
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span class="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-200">
                {perm.toolKind}
              </span>
              <span class="truncate font-mono text-[12px] font-semibold text-zinc-100">
                {perm.toolName}
              </span>
            </div>
            <button
              type="button"
              onClick={() => props.onSelectThread(perm.threadId)}
              class="mt-0.5 text-left text-[11px] text-zinc-400 hover:text-sky-300"
            >
              Thread: {threadTitle()}
            </button>
          </div>
          <PermissionStatusBadge status={perm.status} />
        </div>

        <div class="ap-scroll max-h-28 overflow-auto rounded-md border border-zinc-800/80 bg-zinc-950 px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-zinc-300 break-all">
          {perm.inputSummary}
        </div>

        <div class="grid grid-cols-2 gap-2">
          <button
            type="button"
            aria-label={untrusted ? `Approve untrusted ${perm.toolName}` : undefined}
            disabled={!props.isConnected || !isAllowed("ResolvePermission")}
            onClick={() => props.onResolvePermission(perm.id, "approved")}
            class="rounded-lg bg-emerald-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
          >
            Approve
          </button>
          <button
            type="button"
            aria-label={untrusted ? `Deny untrusted ${perm.toolName}` : undefined}
            disabled={!props.isConnected || !isAllowed("ResolvePermission")}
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
      <Show when={pendingByTrust().untrusted.length > 0}>
        <div class="flex items-center justify-between gap-2 px-0.5">
          <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-rose-300">
            <UntrustedBadge title="Triggered by an external subscription" />
            External triggers ({pendingByTrust().untrusted.length})
          </span>
          <span class="font-mono text-[10px] text-rose-300/80">never batch-approved</span>
        </div>
        <For each={pendingByTrust().untrusted}>{(perm) => renderPermissionCard(perm)}</For>
      </Show>
      <Show when={pendingByTrust().untrusted.length > 0 && pendingByTrust().trusted.length > 0}>
        <div class="px-0.5 pt-1 text-[10.5px] font-semibold uppercase tracking-wider text-amber-300">
          Trusted requests ({pendingByTrust().trusted.length})
        </div>
      </Show>
      <For each={pendingByTrust().trusted}>{(perm) => renderPermissionCard(perm)}</For>
    </div>
  );

  const renderBatchPermissionControls = () => (
    <Show when={pendingPermissions().length >= 2}>
      <fieldset
        aria-label="Batch Permission Controls"
        class="m-0 grid min-w-0 grid-cols-2 gap-2 rounded-lg border border-zinc-800/80 bg-zinc-900/60 p-2"
      >
        <button
          type="button"
          data-batch-approve-trusted="true"
          disabled={!props.isConnected || pendingByTrust().trusted.length === 0}
          onClick={() =>
            handleBatchResolve(
              pendingByTrust().trusted.map((perm) => perm.id),
              "approved",
            )
          }
          title="Approves only trusted requests; untrusted gates must be approved one by one"
          class="rounded-md border border-emerald-500/40 bg-emerald-600/20 px-2 py-1 text-[11px] font-semibold text-emerald-200 hover:bg-emerald-600/30 disabled:opacity-50"
        >
          Approve All Trusted ({pendingByTrust().trusted.length})
        </button>
        <button
          type="button"
          data-batch-deny-all="true"
          disabled={!props.isConnected || pendingPermissions().length === 0}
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

  return (
    <aside class="flex h-full w-[388px] shrink-0 flex-col border-l border-zinc-800/90 bg-zinc-950">
      {/* Header with 4-Tab Switcher */}
      <div class="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-zinc-800/90 px-2.5">
        <div
          role="tablist"
          aria-label="Right Inspector Tabs"
          class="grid flex-1 grid-cols-6 items-center gap-0.5 rounded-lg bg-zinc-900/90 p-0.5"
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
            <Show when={hasUnsavedSetupScript()}>
              <span
                title="Unsaved project settings draft"
                class="h-1.5 w-1.5 rounded-full bg-amber-400"
              />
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
            <Show when={props.hasUnsavedContextDraft}>
              <span
                title="Unsaved Shared Context draft"
                class="h-1.5 w-1.5 rounded-full bg-amber-400"
              />
            </Show>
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
            <Show when={props.hasUnsavedPrDraft}>
              <span
                title="Unsaved Pull Request draft"
                class="h-1.5 w-1.5 rounded-full bg-amber-400"
              />
            </Show>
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
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "subs"}
            aria-label="Subscriptions"
            onClick={() => setActiveTab("subs")}
            class={`flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "subs"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Subs</span>
            <Show when={enabledSubscriptionCount() > 0}>
              <span class="rounded-full bg-violet-500/20 px-1 py-0.5 font-mono text-[9.5px] font-semibold text-violet-300">
                {enabledSubscriptionCount()}
              </span>
            </Show>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab() === "remote"}
            aria-label="Remote Access"
            onClick={() => setActiveTab("remote")}
            class={`flex items-center justify-center gap-1 rounded-md px-1 py-1 text-[11px] font-medium transition-colors ${
              activeTab() === "remote"
                ? "bg-zinc-800 text-zinc-100 shadow-sm"
                : "text-zinc-400 hover:text-zinc-200"
            }`}
          >
            <span class="truncate">Remote</span>
            <Show when={isDaemonDraining() || props.issuedDeviceToken}>
              <span
                title={isDaemonDraining() ? "Daemon draining" : "Pairing token ready to copy"}
                class="h-1.5 w-1.5 rounded-full bg-sky-400"
              />
            </Show>
          </button>
        </div>
      </div>

      <div class="ap-scroll flex-1 overflow-y-auto p-3.5 space-y-4">
        <Show when={activeTab() !== "inspector" && pendingPermissions().length > 0}>
          <div class="flex items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2">
            <span class="text-[11.5px] font-medium text-amber-200">
              {pendingPermissions().length} approval{pendingPermissions().length === 1 ? "" : "s"}{" "}
              waiting
            </span>
            <button
              type="button"
              onClick={() => setActiveTab("inspector")}
              class="shrink-0 rounded-md bg-amber-500/25 px-2.5 py-1 text-[11px] font-semibold text-amber-100 hover:bg-amber-500/35"
            >
              Review now
            </button>
          </div>
        </Show>

        <Switch>
          <Match when={activeTab() === "tasks"}>
            <TaskBoard
              tasks={props.tasks}
              threads={props.threads}
              conflictsByThread={props.conflictsByThread}
              prsByThread={props.prsByThread}
              selectedThreadId={props.selectedThreadId}
              isConnected={props.isConnected}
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
              onOpenThreadDiff={handleOpenThreadDiff}
            />
          </Match>

          <Match when={activeTab() === "context"}>
            <SharedContextPanel
              projectId={props.activeProject?.id}
              projectName={props.activeProject?.name}
              sharedContext={props.sharedContext}
              threads={props.threads}
              isConnected={props.isConnected}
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
          </Match>

          <Match when={activeTab() === "diff"}>
            <DiffViewer
              projectId={props.activeProject?.id}
              projectName={props.activeProject?.name}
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
              prDraft={props.prDraft}
              onPrDraftChange={props.onPrDraftChange}
              onRequestDiff={props.onRequestDiff}
              onCreatePullRequest={props.onCreatePullRequest}
            />
          </Match>

          <Match when={activeTab() === "subs"}>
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
          </Match>

          <Match when={activeTab() === "remote"}>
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

            {/* Priority #1: Pending Approvals surface immediately at top of Perms tab */}
            <Show when={pendingPermissions().length > 0}>
              <section aria-label="Permission Approval Tray" class="space-y-2.5">
                <div class="flex items-center justify-between px-0.5">
                  <span class="text-[10.5px] font-semibold uppercase tracking-wider text-amber-300">
                    Permission Approval Tray
                  </span>
                  <span class="font-mono text-[10px] text-amber-300/90">Action required</span>
                </div>
                {renderBatchPermissionControls()}
                {renderPermissionCards()}
              </section>
            </Show>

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
                    <span>Daemon Sync</span>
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
                        disabled={!props.isConnected}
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
                        disabled={!props.isConnected}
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
                        disabled={!props.isConnected}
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
                        disabled={!props.isConnected}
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
                    <span>Engine Circuit Breakers</span>
                  </span>
                  <span
                    class={`font-mono text-[10.5px] ${
                      hasUnhealthyCircuit() ? "text-amber-300" : "text-emerald-300/90"
                    }`}
                  >
                    {hasUnhealthyCircuit() ? "Degraded" : "All closed"}
                  </span>
                </summary>
                <div class="mt-2 grid grid-cols-2 gap-1.5">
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
                          <span class="truncate font-mono text-[10.5px] text-zinc-300">
                            {ENGINE_META[engineId].shortLabel}
                          </span>
                          <span
                            title={circuit()?.lastError ?? formatCircuitStateLabel(circuitState())}
                            class={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${circuitPillClass(
                              circuitState(),
                            )}`}
                          >
                            {formatCircuitStateLabel(circuitState())}
                          </span>
                        </div>
                      );
                    }}
                  </For>
                </div>
              </details>
            </section>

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
                    <span>Auto-failover on quota limit</span>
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
                        New Worker Auto-Routing Preset
                      </label>
                      <p class="text-[10px] text-zinc-400">
                        Applies when Coordinator spawns new workers (does not change this
                        thread&apos;s manual engine).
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
                      Evaluated at spawn to exclude the implementation author&apos;s model family.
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
                        <span>Routing Slot Preview</span>
                      </span>
                      <span class="font-mono text-[10.5px] font-normal normal-case text-zinc-400">
                        default: {project().defaultWorkerEngine}
                      </span>
                    </summary>
                    <div class="mt-2 space-y-1.5">
                      <For
                        each={previewProjectRoutingSlots({
                          preset: project().routingPreset ?? "balanced",
                          defaultWorkerEngine: project().defaultWorkerEngine,
                          requireIndependentReview: project().requireIndependentReview !== false,
                          engineCircuits: props.engineCircuits,
                          ...(props.circuitNowMs !== undefined
                            ? { nowMs: props.circuitNowMs }
                            : {}),
                        })}
                      >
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

            {/* Empty-state Permission Approval Tray when 0 pending (pending cards are shown at top) */}
            <Show when={pendingPermissions().length === 0}>
              <section aria-label="Permission Approval Tray" class="space-y-2.5">
                <div class="flex items-center justify-between px-0.5">
                  <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    Permission Approval Tray
                  </span>
                </div>
                <div class="rounded-xl border border-dashed border-zinc-800 bg-zinc-900/30 px-3.5 py-4 text-center text-[12px] text-zinc-500">
                  No pending permission requests
                </div>
              </section>
            </Show>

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
