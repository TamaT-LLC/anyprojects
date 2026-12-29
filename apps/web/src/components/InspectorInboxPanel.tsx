import {
  type Decision,
  type DecisionOption,
  type DecisionRiskLevel,
  deriveExecutionPlanFourPointSummary,
  type Elicitation,
  type EngineCircuitStatus,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  type IntegrationTrain,
  type IntegrationTrainStatus,
  LOCAL_AUTH_CONTEXT,
  type Permission,
  type PermissionDecision,
  type Project,
  type ProjectRepository,
  type RemoteAuthContext,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  ROUTING_UPDATE_PROPOSAL_DECISION_REASON,
  type SubscriptionRecord,
  summarizeExecutionPlan,
  type Thread,
  type ThreadConflictInfo,
  type ThreadWorktreeInfo,
  type VerificationRun,
  type WorkspaceVerificationRun,
} from "@anyprojects/contracts";
import { ArrowUpRight } from "lucide";
import { createMemo, createSignal, For, Show, useContext } from "solid-js";
import {
  authorizeDecisionForClient,
  deriveThreadEvidenceState,
  resolveDecisionSandboxMode,
  resolveThreadRepositoryForEvidence,
  shortEvidenceHash,
} from "../evidence.js";
import { t as tr } from "../i18n/index.js";
import { revealInline } from "../motion.js";
import { type ProjectActivity, waitingThreadLabel } from "../project-activity.js";
import { isRemoteSupervisorContext } from "../remote-auth.js";
import { PlanControlContext } from "../work-requests.js";
import { ConflictBadge, ENGINE_META, PermissionStatusBadge } from "./EngineBadge.js";
import { EvidenceCard } from "./EvidenceCard.js";
import { Icon } from "./Icon.js";
import {
  computeReminderTimestamp,
  partitionPendingPermissionsByTrust,
  resolveEffectiveCircuitState,
} from "./inspector-helpers.js";
import { formatReminderTime } from "./LeftSidebar.js";
import { EscalationReasonLine, PermissionCard, PrivilegedReview } from "./PermissionCard.js";
import { PrivilegedCommandCard } from "./PrivilegedCommandCard.js";
import { ResumeButton } from "./ProjectActivity.js";
import { RoutingPatchTable } from "./RoutingPatchTable.js";
import { UntrustedBadge } from "./subscription-meta.js";
import { Badge, type BadgeProps, Button, Input, Notice } from "./ui/index.js";
import { PlanControls } from "./WorkRequestStrip.js";

export interface ResolveDecisionFormInput {
  readonly decisionId: string;
  readonly optionId: string;
  readonly responseNote?: string | null;
  readonly recordToDecisionsDoc?: boolean;
}

export interface InspectorInboxPanelProps {
  readonly activity: ProjectActivity;
  readonly privileged: import("../ws-client.js").WorkspaceWsClient["privileged"];
  readonly project?: Project | undefined;
  readonly selectedThread: Thread | undefined;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly worktreesByThread?: Readonly<Record<string, ThreadWorktreeInfo>> | undefined;
  readonly permissions: readonly Permission[];
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly localChatsPath: string | null;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>> | undefined;
  readonly authContext?: RemoteAuthContext | undefined;
  readonly decisions?: readonly Decision[] | undefined;
  readonly elicitations?: Readonly<Record<string, Elicitation>> | undefined;
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>> | undefined;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>> | undefined;
  readonly reviewVerdicts?: Readonly<Record<string, ReviewVerdict>> | undefined;
  readonly permissionRepositories?: readonly ProjectRepository[] | undefined;
  readonly repositories?: readonly ProjectRepository[] | undefined;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>> | undefined;
  readonly executionPlanNodes?: Readonly<Record<string, readonly ExecutionPlanNode[]>> | undefined;
  readonly integrationTrains?: Readonly<Record<string, IntegrationTrain>> | undefined;
  readonly workspaceVerificationRuns?:
    | Readonly<Record<string, WorkspaceVerificationRun>>
    | undefined;
  readonly liveManifestSha256ByThread?: Readonly<Record<string, string>> | undefined;
  readonly isConnected: boolean;
  readonly isDaemonDraining: boolean;
  readonly canResolvePermissions: boolean;
  readonly canUpdateThreadPermissionMode?: boolean | undefined;
  readonly canAcceptFailover: boolean;
  readonly canDismissFailover: boolean;
  readonly canScheduleReminder: boolean;
  readonly canRunVerification?: boolean | undefined;
  readonly onLocateSurface?: ((threadId: string, id: string) => void) | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectArena: (id: string) => void;
  readonly onOpenThreadDiff: (threadId: string) => void;
  readonly onOpenTasksTab: () => void;
  readonly onToggleProposals: () => void;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onGrantFolder?: ((permissionId: string, repoId: string) => void) | undefined;
  readonly onApproveAndEnableAutoTrusted?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onApproveAndEnableAutoWorktree?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onBatchResolve: (ids: readonly string[], decision: PermissionDecision) => void;
  readonly onResolveDecision?: ((input: ResolveDecisionFormInput) => void) | undefined;
  readonly onRunVerification?:
    | ((threadId: string, baseTarget?: "local" | "remote") => void)
    | undefined;
  readonly onAcceptFailover: (suggestionId: string, targetEngine?: EngineId) => void;
  readonly onDismissFailover: (suggestionId: string) => void;
  readonly onScheduleReminder: (threadId: string, remindAt: number, note?: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
}

function decisionRiskTone(riskLevel: DecisionRiskLevel): NonNullable<BadgeProps["tone"]> {
  switch (riskLevel) {
    case "critical":
      return "danger";
    case "high":
      return "privileged";
    case "medium":
      return "accent";
    case "low":
      return "neutral";
  }
}

function isAdoptActionOption(option: DecisionOption): boolean {
  const action = (option.action ?? option.id).toLowerCase();
  const idLower = option.id.toLowerCase();
  return (
    action === "merge" ||
    action === "merge_local" ||
    action === "create_pr" ||
    action === "pr" ||
    action === "adopt" ||
    action.startsWith("adopt:") ||
    action.startsWith("adopt_") ||
    action.startsWith("merge_") ||
    idLower.startsWith("adopt:")
  );
}

function isSteerActionOption(option: DecisionOption): boolean {
  return (option.action ?? option.id).toLowerCase() === "steer";
}

function isReplyActionOption(option: DecisionOption): boolean {
  return (option.action ?? option.id).toLowerCase() === "reply";
}

function isSafeExternalUrl(url: string | null | undefined): url is string {
  return typeof url === "string" && (url.startsWith("https://") || url.startsWith("http://"));
}

function trainStatusTone(status: IntegrationTrainStatus): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "passed":
    case "adopted":
      return "success";
    case "running":
    case "queued":
      return "accent";
    case "failed":
    case "unmergeable":
    case "error":
    case "interrupted":
      return "danger";
    case "cancelled":
      return "neutral";
  }
}

function nodeStatusTone(status: ExecutionPlanNode["status"]): NonNullable<BadgeProps["tone"]> {
  switch (status) {
    case "verified":
      return "success";
    case "running":
    case "verifying":
    case "ready":
      return "accent";
    case "blocked":
    case "failed":
      return "danger";
    case "pending":
    case "cancelled":
      return "neutral";
  }
}

export function InspectorInboxPanel(props: InspectorInboxPanelProps) {
  const [decisionNotesById, setDecisionNotesById] = createSignal<Record<string, string>>({});
  const [recordToDocById, setRecordToDocById] = createSignal<Record<string, boolean>>({});
  const authContext = (): RemoteAuthContext => props.authContext ?? LOCAL_AUTH_CONTEXT;
  const isSupervisor = () => isRemoteSupervisorContext(authContext());
  const allRunsList = createMemo(() => Object.values(props.verificationRuns ?? {}));
  const allVerdictsList = createMemo(() => Object.values(props.reviewVerdicts ?? {}));
  const allWorkspaceRunsList = createMemo(() =>
    Object.values(props.workspaceVerificationRuns ?? {}),
  );
  const allTrainsList = createMemo(() =>
    Object.values(props.integrationTrains ?? {}).sort((a, b) => b.updatedAt - a.updatedAt),
  );
  const pendingDecisions = createMemo<readonly Decision[]>(() => {
    const fromActivity = props.activity.decisions;
    if (fromActivity && fromActivity.length > 0) {
      return fromActivity;
    }
    const list = (props.decisions ?? []).filter((d) => d.status === "pending");
    if (list.length <= 1) return list;
    return [...list].sort((a, b) => a.createdAt - b.createdAt);
  });

  const resolvedDecisions = createMemo<readonly Decision[]>(() => {
    const resolved = (props.decisions ?? []).filter((d) => d.status !== "pending");
    if (resolved.length <= 1) return resolved;
    return [...resolved]
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))
      .slice(0, 12);
  });

  const selectedThreadEvidence = createMemo(() => {
    const thread = props.selectedThread;
    if (!thread) return null;
    const repos = props.repositories ?? [];
    const repo = resolveThreadRepositoryForEvidence(thread, repos);
    const spec = repo ? props.verificationSpecs?.[repo.id] : undefined;
    return deriveThreadEvidenceState({
      thread,
      repository: repo,
      verificationSpec: spec,
      runs: allRunsList(),
      verdicts: allVerdictsList(),
      workspaceRuns: allWorkspaceRunsList(),
      liveManifestSha256: props.liveManifestSha256ByThread?.[thread.id],
    });
  });

  const activePlans = createMemo(() =>
    Object.values(props.executionPlans ?? {})
      .filter((plan) => plan.status !== "completed" && plan.status !== "cancelled")
      .sort((a, b) => b.updatedAt - a.updatedAt),
  );

  const activePlanIdSet = createMemo(() => new Set(activePlans().map((p) => p.id)));

  const standaloneTrains = createMemo(() =>
    allTrainsList().filter((train) => !train.planId || !activePlanIdSet().has(train.planId)),
  );

  const pendingPermissions = createMemo<readonly Permission[]>(() => {
    const list = props.activity.permissions;
    if (list.length <= 1) return list;
    return [...list].sort((a, b) => a.createdAt - b.createdAt);
  });

  const pendingByTrust = createMemo(() => partitionPendingPermissionsByTrust(pendingPermissions()));

  const resolvedPermissions = createMemo<readonly Permission[]>(() => {
    const resolved = props.permissions.filter((p) => p.status !== "pending");
    if (resolved.length <= 1) return resolved;
    return resolved
      .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt))
      .slice(0, 12);
  });

  const hasConflicts = createMemo(() => {
    const t = props.selectedThread;
    return props.conflicts.length > 0 || (t?.conflictThreadIds.length ?? 0) > 0;
  });

  const chatWorkspacePath = () => {
    const thread = props.selectedThread;
    return thread?.role === "chat" && props.localChatsPath
      ? `${props.localChatsPath}/${thread.id}/workspace`
      : undefined;
  };

  const renderPermissionCard = (perm: Permission) => (
    <PermissionCard
      repositories={props.permissionRepositories ?? props.repositories}
      onGrantFolder={props.onGrantFolder}
      permission={perm}
      thread={props.threads[perm.threadId]}
      project={props.project}
      authContext={props.authContext}
      nowMs={props.circuitNowMs}
      subscriptionName={
        perm.subscriptionId ? props.subscriptionsById?.[perm.subscriptionId]?.name : undefined
      }
      worktreePath={props.worktreesByThread?.[perm.threadId]?.worktreePath}
      canResolvePermissions={props.canResolvePermissions}
      canUpdateThreadPermissionMode={props.canUpdateThreadPermissionMode}
      onResolvePermission={props.onResolvePermission}
      onApproveAndEnableAutoTrusted={props.onApproveAndEnableAutoTrusted}
      onApproveAndEnableAutoWorktree={props.onApproveAndEnableAutoWorktree}
      onSelectThread={props.onSelectThread}
    />
  );

  return (
    <>
      <Show
        when={
          props.activity.attention === 0 &&
          !props.activity.privilegedCommands.length &&
          !pendingPermissions().length &&
          !pendingDecisions().length
        }
      >
        <div class="py-7 text-center">
          <h2 class="text-sm font-semibold">{tr("Nothing needs your attention")}</h2>
          <p class="mt-1 text-xs text-(--fg-muted)">
            {tr("Approvals and review requests will appear here.")}
          </p>
        </div>
      </Show>

      {/* 4-Point Static Execution Plan Summary (Goal / Progress / Blockers / Next Decision) */}
      <ExecutionPlanCards
        plans={activePlans()}
        trains={allTrainsList()}
        pending={pendingDecisions()}
        executionPlanNodes={props.executionPlanNodes}
        repositories={props.repositories}
        onSelectThread={props.onSelectThread}
      />
      <Show when={standaloneTrains().length > 0}>
        <section
          aria-label={tr("Integration Trains")}
          data-integration-trains="true"
          class="space-y-1.5"
        >
          <For each={standaloneTrains()}>
            {(train) => (
              <div
                data-integration-train={train.id}
                data-train-status={train.status}
                class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) px-3 py-2 text-xs space-y-1"
              >
                <div class="flex items-center justify-between gap-2">
                  <span class="font-mono text-xs text-(--fg-default)">
                    {tr("Integration Train · {p0} members", { p0: train.members.length })}
                  </span>
                  <Badge
                    data-integration-train-badge={train.id}
                    data-train-status={train.status}
                    tone={trainStatusTone(train.status)}
                    class="font-mono text-xs"
                  >
                    {tr(train.status)}
                  </Badge>
                </div>
                <Show when={train.conflictingFiles.length > 0}>
                  <div class="flex flex-wrap gap-1" data-train-conflicts={train.id}>
                    <For each={train.conflictingFiles}>
                      {(filePath) => (
                        <span class="rounded border border-(--danger-border) bg-(--danger-surface) px-1.5 py-0.5 font-mono text-xs text-(--danger-fg)">
                          {filePath}
                        </span>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            )}
          </For>
        </section>
      </Show>

      {/* Unified Decision Queue Cards */}
      <Show when={pendingDecisions().length > 0}>
        <section aria-label={tr("Decision Queue")} class="space-y-2.5">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-sm font-semibold text-(--fg-default)">{tr("Decision Queue")}</h2>
            <span class="text-xs text-(--privileged-fg)">
              {tr("{p0} pending", { p0: pendingDecisions().length })}
            </span>
          </div>
          <div class="space-y-2.5">
            <For each={pendingDecisions()}>
              {(decision) => {
                const permissionReason = () =>
                  decision.kind === "permission"
                    ? (props.permissions.find((p) => p.id === decision.sourceRefId)
                        ?.escalationReason ?? decision.evidence?.escalationReason)
                    : decision.evidence?.escalationReason;
                const privileged = () => decision.reason === "privileged_command";
                const routingPatch = () =>
                  decision.reason === ROUTING_UPDATE_PROPOSAL_DECISION_REASON
                    ? decision.evidence?.routingPatch
                    : undefined;
                const optionText = (option: DecisionOption) => {
                  if (privileged()) {
                    const label = option.id === "approve" ? tr("Approve once") : tr("Deny");
                    return { label, detail: undefined };
                  }
                  if (routingPatch()) {
                    return option.id === "apply"
                      ? {
                          label: tr("Apply routing changes"),
                          detail: tr("New Workers use the new routes."),
                        }
                      : {
                          label: tr("Keep current routing"),
                          detail: tr("Close this proposal without changing any slot."),
                        };
                  }
                  return {
                    label: option.label,
                    detail: option.consequenceSummary ?? option.description,
                  };
                };
                const questionText = () => {
                  if (privileged()) return tr("Run this command?");
                  const count = routingPatch()?.updates.length;
                  if (count === undefined) return decision.question;
                  return tr(
                    count === 1
                      ? "Change Worker routing for {count} slot?"
                      : "Change Worker routing for {count} slots?",
                    { count },
                  );
                };
                const sandboxMode = () =>
                  resolveDecisionSandboxMode(decision, props.verificationRuns ?? {});
                const isCriticalUnsandboxed = () =>
                  sandboxMode() === "human_approved_unsandboxed" ||
                  (decision.kind === "permission" && decision.riskLevel === "critical");
                const noteText = () => decisionNotesById()[decision.id] ?? "";
                const recordToDoc = () => recordToDocById()[decision.id] === true;
                const authResult = () =>
                  authorizeDecisionForClient({
                    authContext: authContext(),
                    decision,
                    verificationRuns: props.verificationRuns ?? {},
                    ...(props.executionPlans !== undefined
                      ? { executionPlans: props.executionPlans }
                      : {}),
                    ...(props.elicitations !== undefined
                      ? { elicitations: props.elicitations }
                      : {}),
                    hasCustomNote: noteText().trim().length > 0,
                    recordToDecisionsDoc: recordToDoc(),
                  });
                const deriveEvidenceForThread = (thread: Thread) => {
                  const repo = resolveThreadRepositoryForEvidence(thread, props.repositories ?? []);
                  const spec = repo ? props.verificationSpecs?.[repo.id] : undefined;
                  return deriveThreadEvidenceState({
                    thread,
                    repository: repo,
                    verificationSpec: spec,
                    runs: allRunsList(),
                    verdicts: allVerdictsList(),
                    workspaceRuns: allWorkspaceRunsList(),
                    liveManifestSha256: props.liveManifestSha256ByThread?.[thread.id],
                  });
                };
                const decisionThread = () =>
                  decision.threadId ? props.threads[decision.threadId] : undefined;
                const decisionEvidence = () => {
                  const thread = decisionThread();
                  return thread ? deriveEvidenceForThread(thread) : null;
                };
                const isAdoptOptionBlocked = (option: DecisionOption): boolean => {
                  if (decision.kind !== "adopt" || !isAdoptActionOption(option)) {
                    return false;
                  }
                  if (option.id.startsWith("adopt:") && option.id.length > "adopt:".length) {
                    const winnerId = option.id.slice("adopt:".length);
                    const winnerThread = props.threads[winnerId];
                    if (!winnerThread) {
                      return true;
                    }
                    return !deriveEvidenceForThread(winnerThread).adoptAllowed;
                  }
                  const train = props.integrationTrains?.[decision.sourceRefId];
                  if (train) {
                    return !(train.status === "passed" && train.adoptable);
                  }
                  const plan = props.executionPlans?.[decision.sourceRefId];
                  if (plan && decision.threadId === null) {
                    const nodes = props.executionPlanNodes?.[plan.id] ?? [];
                    const implNodes = nodes.filter((n) => n.stage === "implement");
                    return (
                      implNodes.length === 0 ||
                      implNodes.some((n) => n.status !== "verified") ||
                      nodes.some((n) => n.status === "blocked" || n.status === "failed")
                    );
                  }
                  const ev = decisionEvidence();
                  if (ev) {
                    return !ev.adoptAllowed;
                  }
                  if (decision.threadId) {
                    return true;
                  }
                  const runId = decision.evidence?.verificationRunId ?? decision.sourceRefId;
                  const run = props.verificationRuns?.[runId];
                  if (run) {
                    return !(
                      run.status === "passed" &&
                      run.adoptable &&
                      !(run.redGreenProof?.required && !run.redGreenProof.satisfied) &&
                      !run.testDelta.upstreamLockedTestsTouched
                    );
                  }
                  return true;
                };
                const hasBlockedAdoptOption = () =>
                  decision.kind === "adopt" &&
                  decision.options.some((opt) => isAdoptOptionBlocked(opt));
                const hasSteerOption = () =>
                  decision.options.some((opt) => isSteerActionOption(opt));

                return (
                  <article
                    data-decision-card={decision.id}
                    data-decision-kind={decision.kind}
                    data-decision-trust={decision.trustLevel}
                    class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2.5"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-1.5">
                      <span class="rounded bg-(--bg-raised) px-1.5 py-0.5 font-mono text-xs uppercase text-(--fg-default)">
                        {tr(decision.kind)}
                      </span>
                      <div class="flex items-center gap-1.5">
                        <Show when={decision.trustLevel === "untrusted"}>
                          <UntrustedBadge title={tr("Untrusted external trigger")} />
                        </Show>
                        <Show when={decision.riskLevel}>
                          {(level) => (
                            <Badge
                              tone={decisionRiskTone(level())}
                              class="font-mono text-xs uppercase"
                            >
                              {tr(level())}
                            </Badge>
                          )}
                        </Show>
                      </div>
                    </div>

                    <p class="text-xs font-semibold leading-snug text-(--fg-default)">
                      {questionText()}
                    </p>

                    <Show when={privileged()}>
                      <PrivilegedReview
                        summary={decision.evidence?.summary ?? ""}
                        supervisor={isSupervisor()}
                      />
                    </Show>
                    <Show when={routingPatch()}>
                      {(patch) => (
                        <RoutingPatchTable
                          patch={patch()}
                          project={
                            props.project?.id === decision.projectId ? props.project : undefined
                          }
                        />
                      )}
                    </Show>
                    <Show when={isCriticalUnsandboxed()}>
                      <Notice
                        tone="danger"
                        role="alert"
                        data-unsandboxed-warning="true"
                        class="text-xs leading-snug"
                      >
                        <strong class="block font-semibold text-(--danger-fg)">
                          {tr("Critical: Unsandboxed Execution (human_approved_unsandboxed)")}
                        </strong>
                        {tr(
                          "OS sandbox is unavailable or bypassed. Approving executes verification directly on the host without filesystem or network isolation.",
                        )}
                      </Notice>
                    </Show>

                    <div class="rounded-lg border border-(--border-subtle) bg-(--bg-well) px-2.5 py-1.5 text-xs text-(--fg-default)">
                      <span>
                        {privileged()
                          ? tr("One thread is waiting for approval.")
                          : decision.blockingScope.impactSummary}
                      </span>
                      <Show when={decision.blockingScope.continuingCount > 0}>
                        <span class="ml-1.5 font-mono text-xs text-(--accent-fg)">
                          {tr("({p0} continuing)", { p0: decision.blockingScope.continuingCount })}
                        </span>
                      </Show>
                    </div>

                    <EscalationReasonLine reason={permissionReason()} />

                    <Show when={decision.evidence}>
                      {(ev) => (
                        <div class="flex flex-wrap items-center gap-2 font-mono text-xs text-(--fg-muted)">
                          <Show when={ev().baseSha}>
                            <span>{tr("base {p0}", { p0: shortEvidenceHash(ev().baseSha) })}</span>
                          </Show>
                          <Show when={ev().mergedTreeHash}>
                            <span>
                              {tr("merged {p0}", { p0: shortEvidenceHash(ev().mergedTreeHash) })}
                            </span>
                          </Show>
                          <Show
                            when={ev().filesChanged !== undefined && ev().filesChanged !== null}
                          >
                            <span>
                              {tr(ev().filesChanged === 1 ? "{count} file" : "{count} files", {
                                count: ev().filesChanged,
                              })}
                            </span>
                          </Show>
                          <Show when={!privileged() && ev().summary}>
                            <span class="text-(--fg-default)">{ev().summary}</span>
                          </Show>
                          <Show
                            when={
                              ev().adoptedCommitsByRepoId &&
                              Object.keys(ev().adoptedCommitsByRepoId ?? {}).length > 0
                            }
                          >
                            <span data-adopted-repos={decision.id} class="text-(--success-fg)">
                              {tr("Adopted: {commits}", {
                                commits: Object.entries(ev().adoptedCommitsByRepoId ?? {})
                                  .map(([rId, sha]) => `${rId}@${shortEvidenceHash(sha)}`)
                                  .join(", "),
                              })}
                            </span>
                          </Show>
                        </div>
                      )}
                    </Show>

                    <Show
                      when={
                        decision.reason !== "elicitation" &&
                        !routingPatch() &&
                        !decision.evidence?.proposedChange &&
                        (decision.kind === "question" || hasSteerOption()) &&
                        !isSupervisor()
                      }
                    >
                      <div class="space-y-1.5">
                        <Input
                          type="text"
                          aria-label={tr("Decision response note")}
                          placeholder={
                            decision.evidence?.sources
                              ? tr("Optional note for Coordinator…")
                              : hasSteerOption() && decision.kind !== "question"
                                ? tr("Steering instructions (required to steer)…")
                                : decision.kind === "question"
                                  ? tr("Reply instructions for worker (required to respond)…")
                                  : tr("Optional note for workers…")
                          }
                          value={noteText()}
                          disabled={!props.isConnected}
                          onInput={(ev) =>
                            setDecisionNotesById((prev) => ({
                              ...prev,
                              [decision.id]: ev.currentTarget.value,
                            }))
                          }
                          class="w-full px-2 py-1 placeholder-(--fg-muted)"
                        />
                        <Show when={decision.kind === "question" && !decision.evidence?.sources}>
                          <label class="inline-flex items-center gap-1.5 text-xs text-(--fg-default) select-none">
                            <input
                              type="checkbox"
                              aria-label={tr("Record to SharedContext decisions")}
                              checked={recordToDoc()}
                              disabled={!props.isConnected}
                              onChange={(ev) =>
                                setRecordToDocById((prev) => ({
                                  ...prev,
                                  [decision.id]: ev.currentTarget.checked,
                                }))
                              }
                              class="rounded border-(--border-strong) bg-(--bg-well) accent-(--accent-fg)"
                            />
                            <span>{tr("Record answer in Shared Context decisions")}</span>
                          </label>
                        </Show>
                      </div>
                    </Show>

                    <Show when={!privileged() && !authResult().allowed}>
                      <p role="note" class="text-xs text-(--privileged-fg)">
                        {!authResult().allowed ? (authResult() as { reason: string }).reason : ""}
                      </p>
                    </Show>

                    <Show when={hasBlockedAdoptOption()}>
                      <p role="note" class="text-xs text-(--privileged-fg)">
                        {decisionEvidence()?.adoptDisabledReason ??
                          (decision.options.some((opt) => opt.id.startsWith("adopt:"))
                            ? tr(
                                "One or more candidate adopt options are disabled until full fresh verification passes.",
                              )
                            : tr("Adoption disabled until full fresh verification passes."))}
                      </p>
                    </Show>

                    <div class="space-y-1.5">
                      <Show
                        when={
                          decision.kind === "question" &&
                          decision.reason === "elicitation" &&
                          decision.threadId
                        }
                      >
                        {(tid) => (
                          <Button
                            size="sm"
                            type="button"
                            data-elicitation-jump={decision.sourceRefId}
                            onClick={() => {
                              props.onSelectThread(tid());
                              queueMicrotask(() => {
                                if (typeof document === "undefined") return;
                                const dock =
                                  document.querySelector<HTMLElement>("[data-elicitation-dock]");
                                const disclosure = dock?.closest("details");
                                if (disclosure) disclosure.open = true;
                                dock?.focus({ preventScroll: true });
                                dock?.scrollIntoView({ block: "nearest" });
                              });
                            }}
                            class="flex w-full items-center justify-between gap-2 rounded-lg border border-(--accent-border) bg-(--accent-surface) px-3 py-1.5 text-left text-xs font-semibold text-(--accent-fg) transition-colors hover:bg-(--accent-surface)"
                          >
                            <span>{tr("Answer in thread")}</span>
                            <Icon name={ArrowUpRight} size={14} />
                          </Button>
                        )}
                      </Show>
                      <For each={decision.options}>
                        {(option) => {
                          const isRecommended = () => decision.recommendedOptionId === option.id;
                          const optionDisabled = () =>
                            !props.isConnected ||
                            !props.onResolveDecision ||
                            !authResult().allowed ||
                            (isSupervisor() &&
                              decision.kind === "permission" &&
                              permissionReason()?.code === "unassigned_local_folder" &&
                              option.id !== "deny" &&
                              option.action !== "deny") ||
                            isAdoptOptionBlocked(option) ||
                            ((isSteerActionOption(option) || isReplyActionOption(option)) &&
                              noteText().trim().length === 0);
                          return (
                            <button
                              data-size="sm"
                              type="button"
                              data-decision-option={option.id}
                              data-decision-recommended={String(isRecommended())}
                              data-decision-risk={option.riskLevel}
                              disabled={optionDisabled()}
                              onClick={() =>
                                props.onResolveDecision?.({
                                  decisionId: decision.id,
                                  optionId: option.id,
                                  ...(!isSupervisor() && noteText().trim().length > 0
                                    ? { responseNote: noteText().trim() }
                                    : {}),
                                  ...(!isSupervisor() &&
                                  decision.kind === "question" &&
                                  recordToDoc()
                                    ? { recordToDecisionsDoc: true }
                                    : {}),
                                })
                              }
                              class={`ap-ui-button flex h-auto min-w-0 whitespace-normal w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                isRecommended()
                                  ? "border-(--accent-border) bg-(--accent-surface) text-(--accent-fg) hover:bg-(--accent-surface)"
                                  : "border-(--border-strong) bg-(--bg-well) text-(--fg-default) hover:bg-(--bg-raised)"
                              }`}
                            >
                              <div class="min-w-0">
                                <div class="flex flex-wrap items-center gap-1.5 text-xs font-semibold">
                                  <span>{optionText(option).label}</span>
                                  <Show when={isRecommended()}>
                                    <span class="rounded bg-(--accent-surface) px-1.5 py-0.5 font-mono text-xs uppercase text-(--accent-fg)">
                                      {tr("Recommended")}
                                    </span>
                                  </Show>
                                </div>
                                <Show when={optionText(option).detail}>
                                  {(detail) => (
                                    <div class="text-xs text-(--fg-muted)">{detail()}</div>
                                  )}
                                </Show>
                              </div>
                              <Badge
                                tone={decisionRiskTone(option.riskLevel)}
                                class="font-mono text-xs uppercase"
                              >
                                {tr(option.riskLevel)}
                              </Badge>
                            </button>
                          );
                        }}
                      </For>
                    </div>
                  </article>
                );
              }}
            </For>
          </div>
        </section>
      </Show>

      {/* Keep approvals first, with external requests outside batch approval. */}
      <Show when={props.activity.privilegedCommands.length}>
        <section
          data-privileged-command-tray="true"
          aria-label={tr("Privileged command")}
          class="space-y-2.5"
        >
          <For each={props.activity.privilegedCommands}>
            {(command) => (
              <PrivilegedCommandCard
                command={command}
                client={props.privileged}
                now={props.circuitNowMs ?? Date.now()}
                threadTitle={props.activity.byId.get(command.threadId)?.title ?? ""}
              />
            )}
          </For>
        </section>
      </Show>
      <Show when={pendingPermissions().length > 0}>
        <section aria-label={tr("Permission Approval Tray")} class="space-y-2.5">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-sm font-semibold text-(--fg-default)">{tr("Approvals")}</h2>
            <span class="text-xs text-(--privileged-fg)">
              {tr("{p0} pending", { p0: pendingPermissions().length })}
            </span>
          </div>
          <div class="space-y-2.5">
            <For each={pendingByTrust().untrusted}>{(perm) => renderPermissionCard(perm)}</For>
            <For each={pendingByTrust().trusted}>{(perm) => renderPermissionCard(perm)}</For>
          </div>
          <Show when={pendingPermissions().length >= 2}>
            <details class="ap-batch">
              <summary>{tr("Bulk actions")}</summary>
              <Show when={pendingByTrust().privilegedCount > 0}>
                <p data-privileged-excluded="true">
                  {tr("Privileged commands excluded from bulk approval: {count}", {
                    count: pendingByTrust().privilegedCount,
                  })}
                </p>
              </Show>
              <Show when={pendingByTrust().untrusted.length}>
                <p>{tr("External requests must be approved individually.")}</p>
              </Show>
              <fieldset
                aria-label={tr("Batch Permission Controls")}
                class="m-0 grid min-w-0 grid-cols-2 gap-2 rounded-lg border border-(--border-subtle) bg-(--bg-canvas) p-2"
              >
                <Button
                  size="sm"
                  type="button"
                  data-batch-approve-trusted="true"
                  disabled={!props.canResolvePermissions || pendingByTrust().batchIds.length === 0}
                  onClick={() => props.onBatchResolve(pendingByTrust().batchIds, "approved")}
                  title={tr("Each external request needs its own approval.")}
                  class="rounded-md border border-(--accent-border) bg-(--accent-surface) px-2 py-1 text-xs font-semibold text-(--accent-fg) hover:bg-(--accent-surface) disabled:opacity-50"
                >
                  {tr("Approve All Trusted ({p0})", { p0: pendingByTrust().batchIds.length })}
                </Button>
                <Button
                  size="sm"
                  type="button"
                  data-batch-deny-all="true"
                  disabled={!props.canResolvePermissions || pendingPermissions().length === 0}
                  onClick={() =>
                    props.onBatchResolve(
                      pendingPermissions().map((perm) => perm.id),
                      "denied",
                    )
                  }
                  class="rounded-md border border-(--danger-border) bg-(--danger-surface) px-2 py-1 text-xs font-semibold text-(--danger-fg) hover:bg-(--danger-surface) disabled:opacity-50"
                >
                  {tr("Deny All ({p0})", { p0: pendingPermissions().length })}
                </Button>
              </fieldset>
            </details>
          </Show>
        </section>
      </Show>

      <Show when={props.activity.pendingInteractive.length}>
        <section class="space-y-2" data-interactive-inbox>
          <h3 class="text-xs font-semibold text-(--fg-default)">{tr("Interactive Surfaces")}</h3>
          <For each={props.activity.pendingInteractive}>
            {(surface) => (
              <article class="space-y-1 rounded-lg border border-(--border-strong) p-3 text-xs">
                <strong class="break-words">{surface.title}</strong>
                <div class="text-(--fg-muted)">
                  {props.activity.threadSummaries?.[surface.threadId]?.title}
                </div>
                <Show when={surface.untrusted}>
                  <span class="mr-2 rounded bg-(--untrusted-surface) px-1 text-(--untrusted-fg)">
                    {tr("Untrusted external source")}
                  </span>
                </Show>
                <Button
                  size="sm"
                  type="button"
                  variant="ghost"
                  class="min-w-0 h-auto py-1.5 whitespace-normal text-left text-(--accent-fg) hover:underline"
                  data-locate-surface={surface.id}
                  onClick={() =>
                    props.onLocateSurface
                      ? props.onLocateSurface(surface.threadId, surface.id)
                      : props.onSelectThread(surface.threadId)
                  }
                >
                  {tr("Open in conversation")}
                </Button>
              </article>
            )}
          </For>
        </section>
      </Show>

      <Show when={chatWorkspacePath()}>
        {(path) => (
          <section
            aria-label={tr("Chat files")}
            class="space-y-1 rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 text-xs leading-relaxed"
          >
            <h2 class="text-sm font-semibold text-(--fg-default)">{tr("Chat files")}</h2>
            <p class="text-(--fg-muted)">
              {tr("This folder stays with the chat when you move it.")}
            </p>
            <code class="block select-all break-all text-(--fg-default)">{path()}</code>
          </section>
        )}
      </Show>

      {/* Usage limit Suggestion Banners */}
      <Show when={props.activity.failovers.length > 0}>
        <section aria-label={tr("Failover Suggestions")} class="space-y-2">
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
                  !th || th.status === "archived" || th.preferredEngine !== suggestion.failedEngine
                );
              };
              const threadTitle = () => suggestionThread()?.title ?? suggestion.threadId.slice(-6);

              return (
                <div
                  tabindex="-1"
                  data-failover-id={suggestion.id}
                  data-failover-status={suggestion.status}
                  class="space-y-3 rounded-xl border border-(--privileged-border) bg-(--privileged-surface) p-3 text-xs text-(--privileged-fg)"
                >
                  <div class="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                    <span class="shrink-0 rounded bg-(--privileged-surface) px-1.5 py-0.5 font-mono text-xs font-bold uppercase text-(--privileged-fg)">
                      {tr("Usage limit")}
                    </span>
                    <span class="break-words text-(--fg-default)" title={suggestion.reason}>
                      <Show
                        when={targetLabel()}
                        fallback={tr(
                          "{p0} paused “{p1}”. Wait for the limit to reset or choose another engine.",
                          { p0: failedLabel(), p1: threadTitle() },
                        )}
                      >
                        {(nextEngineLabel) =>
                          tr("{p0} paused “{p1}”. {p2} can continue from the last saved state.", {
                            p0: failedLabel(),
                            p1: threadTitle(),
                            p2: nextEngineLabel(),
                          })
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
                          <Button
                            size="sm"
                            type="button"
                            data-failover-action="accept"
                            aria-label={tr("Switch to {p0} & Continue", {
                              p0: ENGINE_META[target()].label,
                            })}
                            disabled={
                              !props.isConnected ||
                              !props.canAcceptFailover ||
                              props.isDaemonDraining ||
                              targetBlocked() ||
                              suggestionStaleOrArchived()
                            }
                            onClick={() => props.onAcceptFailover(suggestion.id, target())}
                            class="rounded-md border border-(--accent-border) bg-(--accent-surface) px-2.5 py-1 text-xs font-semibold text-(--fg-default) transition-colors hover:bg-(--accent-surface) disabled:opacity-50"
                          >
                            {tr("Switch to {p0} & Continue", { p0: ENGINE_META[target()].label })}
                          </Button>
                        );
                      }}
                    </Show>
                    <Button
                      size="sm"
                      type="button"
                      data-failover-action="dismiss"
                      aria-label={tr("Dismiss Failover")}
                      disabled={!props.isConnected || !props.canDismissFailover}
                      onClick={() => props.onDismissFailover(suggestion.id)}
                      class="rounded-md border border-(--privileged-border) bg-(--privileged-surface) px-2 py-1 text-xs font-medium text-(--privileged-fg) hover:bg-(--privileged-surface) disabled:opacity-50"
                    >
                      {tr("Dismiss")}
                    </Button>
                  </div>
                </div>
              );
            }}
          </For>
        </section>
      </Show>

      <div class="ap-queue [&>div+*]:border-t [&>div+*]:border-(--line)">
        <For each={props.activity.waiting}>
          {(thread) => (
            <div class="flex items-center">
              <button
                type="button"
                class="min-w-0 flex-1"
                onClick={() => props.onSelectThread(thread.id)}
              >
                <span>{waitingThreadLabel(thread)}</span>
                {thread.title}
                <Icon name={ArrowUpRight} size={16} />
              </button>
              <div class="mr-3 shrink-0 empty:hidden [&>button]:w-auto! [&>button]:min-h-8! [&>button]:pointer-coarse:min-h-11! [&>button]:rounded-full! [&>button]:bg-(--accent-surface) [&>button]:px-3! [&>button]:py-1!">
                <ResumeButton threadId={thread.id} />
              </div>
            </div>
          )}
        </For>
        <For each={props.activity.ready}>
          {(arena) => (
            <button type="button" onClick={() => props.onSelectArena(arena.id)}>
              <span>{tr("Compare {p0} versions", { p0: arena.workerThreadIds.length })}</span>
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
                  : props.onOpenTasksTab()
              }
            >
              <span>{tr("Ready for review")}</span>
              {task.title}
              <Icon name={ArrowUpRight} size={16} />
            </button>
          )}
        </For>
        <Show when={props.activity.proposals.length}>
          {(count) => (
            <button type="button" onClick={props.onToggleProposals}>
              <span>{tr("Shared context")}</span>
              {tr(
                count() === 1
                  ? "Review {count} proposed update"
                  : "Review {count} proposed updates",
                { count: count() },
              )}
              <Icon name={ArrowUpRight} size={16} />
            </button>
          )}
        </Show>
      </div>
      {/* Selected Thread Evidence Summary */}
      <Show when={selectedThreadEvidence()}>
        {(ev) => (
          <EvidenceCard
            threadId={props.selectedThread?.id}
            evidence={ev()}
            isConnected={props.isConnected}
            canRunVerification={props.canRunVerification}
            isTurnActive={
              props.selectedThread?.status === "running" ||
              props.selectedThread?.status === "queued"
            }
            onRunVerification={
              props.selectedThread && props.onRunVerification
                ? (baseTarget) => {
                    const thread = props.selectedThread;
                    if (thread) {
                      props.onRunVerification?.(thread.id, baseTarget);
                    }
                  }
                : undefined
            }
          />
        )}
      </Show>
      <Show when={hasConflicts() && props.selectedThread}>
        {(t) => (
          <div class="flex items-center justify-between gap-2 rounded-xl border border-(--danger-border) bg-(--danger-surface) px-3 py-2">
            <div class="min-w-0">
              <ConflictBadge
                conflictThreadIds={t().conflictThreadIds}
                conflictDetails={props.conflicts}
                threads={props.threads}
                compact
              />
            </div>
            <Button
              size="sm"
              type="button"
              onClick={() => props.onOpenThreadDiff(t().id)}
              class="shrink-0 rounded border border-(--danger-border) bg-(--danger-surface) px-2 py-0.5 text-xs font-medium text-(--danger-fg) hover:bg-(--danger-surface)"
            >
              {tr("View Diff")}
            </Button>
          </div>
        )}
      </Show>

      {/* Worker Reminder Controls */}
      <Show
        when={
          props.selectedThread?.role === "worker" &&
          props.selectedThread?.status !== "archived" &&
          props.selectedThread
        }
      >
        {(worker) => (
          <details data-remind-disclosure="true" class="ap-batch">
            <summary>{tr("Remind Later")}</summary>
            <section
              aria-label={tr("Remind Later")}
              class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2"
            >
              <div class="flex items-center justify-between gap-2">
                <span class="text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                  {tr("Remind Later")}
                </span>
                <Show when={worker().remindAt !== null}>
                  <span class="rounded-full border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs text-(--accent-fg)">
                    {formatReminderTime(worker().remindAt)}
                  </span>
                </Show>
              </div>

              <Show
                when={worker().remindAt === null}
                fallback={
                  <Button
                    size="sm"
                    type="button"
                    aria-label={tr("Wake Worker Now")}
                    disabled={!props.isConnected || !props.canScheduleReminder}
                    onClick={() => props.onCancelReminder(worker().id)}
                    class="w-full rounded-md border border-(--accent-border) bg-(--accent-surface) px-2.5 py-1.5 text-xs font-semibold text-(--accent-fg) hover:bg-(--accent-surface) disabled:opacity-50"
                  >
                    {tr("Wake Now")}
                  </Button>
                }
              >
                <div class="grid grid-cols-3 gap-1.5">
                  <Button
                    size="sm"
                    type="button"
                    data-remind-preset="15m"
                    aria-label={tr("Remind in +15m")}
                    disabled={!props.isConnected || !props.canScheduleReminder}
                    onClick={() =>
                      props.onScheduleReminder(
                        worker().id,
                        computeReminderTimestamp("15m"),
                        "Check worker progress in 15 minutes",
                      )
                    }
                    class="rounded-md border border-(--border-strong) bg-(--bg-well) px-2 py-1 font-mono text-xs text-(--fg-default) hover:border-(--accent-border) hover:text-(--accent-fg) disabled:opacity-50"
                  >
                    {tr("+15m")}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    data-remind-preset="1h"
                    aria-label={tr("Remind in +1h")}
                    disabled={!props.isConnected || !props.canScheduleReminder}
                    onClick={() =>
                      props.onScheduleReminder(
                        worker().id,
                        computeReminderTimestamp("1h"),
                        "Check worker progress in 1 hour",
                      )
                    }
                    class="rounded-md border border-(--border-strong) bg-(--bg-well) px-2 py-1 font-mono text-xs text-(--fg-default) hover:border-(--accent-border) hover:text-(--accent-fg) disabled:opacity-50"
                  >
                    {tr("+1h")}
                  </Button>
                  <Button
                    size="sm"
                    type="button"
                    data-remind-preset="tomorrow_9am"
                    aria-label={tr("Remind Tomorrow 9:00")}
                    disabled={!props.isConnected || !props.canScheduleReminder}
                    onClick={() =>
                      props.onScheduleReminder(
                        worker().id,
                        computeReminderTimestamp("tomorrow_9am"),
                        "Resume worker tomorrow morning",
                      )
                    }
                    class="rounded-md border border-(--border-strong) bg-(--bg-well) px-2 py-1 font-mono text-xs text-(--fg-default) hover:border-(--accent-border) hover:text-(--accent-fg) disabled:opacity-50"
                  >
                    {tr("Tomorrow 9:00")}
                  </Button>
                </div>
              </Show>
            </section>
          </details>
        )}
      </Show>

      {/* Recent Resolved Permissions & Decisions */}
      <Show when={resolvedPermissions().length > 0 || resolvedDecisions().length > 0}>
        <details data-recent-decisions-disclosure="true" class="ap-batch space-y-2">
          <summary>
            {tr("Recent Decisions ({p0})", {
              p0: resolvedPermissions().length + resolvedDecisions().length,
            })}
          </summary>
          <div class="space-y-1.5">
            <For each={resolvedDecisions()}>
              {(decision) => (
                <div
                  data-resolved-decision={decision.id}
                  class="rounded-lg border border-(--border-subtle) bg-(--bg-canvas) px-2.5 py-2"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="min-w-0 truncate text-xs text-(--fg-default)">
                      {decision.question}
                    </span>
                    <span class="shrink-0 whitespace-nowrap rounded-full border border-(--border-strong) bg-(--bg-raised) px-1.5 py-0.5 font-mono text-xs uppercase text-(--fg-default)">
                      {tr(decision.status)}
                    </span>
                  </div>
                  <Show when={decision.chosenOptionId}>
                    <div class="mt-1 truncate font-mono text-xs text-(--fg-muted)">
                      {tr("chosen: {p0}", { p0: decision.chosenOptionId })}
                    </div>
                  </Show>
                </div>
              )}
            </For>
            <For each={resolvedPermissions()}>
              {(perm) => (
                <div class="rounded-lg border border-(--border-subtle) bg-(--bg-canvas) px-2.5 py-2">
                  <div class="flex items-center justify-between gap-2">
                    <span class="min-w-0 truncate font-mono text-xs text-(--fg-default)">
                      {perm.toolName}
                    </span>
                    <PermissionStatusBadge status={perm.status} />
                  </div>
                  <div class="mt-1 truncate font-mono text-xs text-(--fg-muted)">
                    {perm.inputSummary}
                  </div>
                </div>
              )}
            </For>
          </div>
        </details>
      </Show>
    </>
  );
}

function planProgress(summary: ReturnType<typeof deriveExecutionPlanFourPointSummary>) {
  const stage = summary.activeStages.length
    ? summary.activeStages.map((stage) => tr(stage)).join(" + ")
    : summary.status === "completed"
      ? tr("Completed")
      : summary.status === "cancelled"
        ? tr("Cancelled")
        : summary.status === "awaiting_approval"
          ? tr("Awaiting approval")
          : "";
  const counts = { verified: summary.verifiedCount, total: summary.totalCount };
  return stage
    ? tr("{stage} · Verified {verified} / {total}", { ...counts, stage })
    : tr("Verified {verified} / {total}", counts);
}
function planBlockers(summary: ReturnType<typeof deriveExecutionPlanFourPointSummary>) {
  if (summary.nextDecisionId && summary.status !== "completed" && summary.status !== "cancelled")
    return summary.blockersLabel;
  if (summary.status === "awaiting_approval") return tr("Awaiting plan approval");
  if (summary.blockedNodeIds.length)
    return tr("Blocked nodes: {nodes}", { nodes: summary.blockedNodeIds.join(", ") });
  if (summary.status === "blocked") return tr("Blocked awaiting intervention");
  if (summary.status === "completed") return tr("Completed");
  if (summary.status === "cancelled") return tr("Cancelled");
  return tr("Running autonomously (no blockers)");
}

function PlanSummary(props: {
  plan: ExecutionPlan;
  summary: ReturnType<typeof deriveExecutionPlanFourPointSummary>;
}) {
  const summary = () => props.summary;
  return (
    <>
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0 flex-1">
          <span class="block text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
            {tr("Goal")}
          </span>
          <strong
            data-plan-goal={props.plan.id}
            class="block truncate text-xs font-semibold text-(--fg-default)"
          >
            {summary().goal}
          </strong>
        </div>
        <span
          data-plan-progress={props.plan.id}
          class="shrink-0 rounded-full border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs text-(--accent-fg)"
        >
          {planProgress(summary())}
        </span>
      </div>

      <div
        data-plan-blockers={props.plan.id}
        class={`text-xs ${summary().isBlocked ? "text-(--danger-fg)" : "text-(--fg-muted)"}`}
      >
        <span class="mr-1 text-xs font-semibold uppercase text-(--fg-muted)">
          {tr("Blockers:")}
        </span>
        <span>{planBlockers(summary())}</span>
      </div>

      <div
        data-plan-next-decision={summary().nextDecisionId ?? ""}
        class={`text-xs ${
          summary().nextDecisionQuestion ? "text-(--privileged-fg)" : "text-(--fg-muted)"
        }`}
      >
        <span class="mr-1 text-xs font-semibold uppercase text-(--fg-muted)">
          {tr("Next Decision:")}
        </span>
        <span>{summary().nextDecisionQuestion ?? tr("None")}</span>
      </div>
    </>
  );
}

export function ExecutionPlanCards(
  props: Pick<
    InspectorInboxPanelProps,
    "repositories" | "executionPlanNodes" | "onSelectThread"
  > & {
    plans: readonly ExecutionPlan[];
    trains: readonly IntegrationTrain[];
    pending: readonly Decision[];
  },
) {
  const controls = useContext(PlanControlContext);
  const [expandedPlanIds, setExpandedPlanIds] = createSignal<Record<string, boolean>>({});
  const togglePlanExpanded = (planId: string): void => {
    setExpandedPlanIds((prev) => ({ ...prev, [planId]: !prev[planId] }));
  };

  return (
    <Show when={props.plans.length > 0}>
      <section aria-label={tr("Execution Plans")} class="space-y-2">
        <For each={props.plans}>
          {(plan) => {
            let details: HTMLDivElement | undefined;
            const nodes = () => props.executionPlanNodes?.[plan.id] ?? [];
            const summary = () => deriveExecutionPlanFourPointSummary(plan, nodes(), props.pending);
            const isExpanded = () => expandedPlanIds()[plan.id] === true;
            const planTrains = () => props.trains.filter((train) => train.planId === plan.id);
            const linkedPrEntries = () =>
              Object.entries(plan.linkedPrUrlsByRepoId ?? {}).filter(([, url]) =>
                isSafeExternalUrl(url),
              );
            const repoLabel = (repoId: string): string => {
              const match = (props.repositories ?? []).find((r) => r.id === repoId);
              if (!match) return repoId;
              const parts = match.rootPath.split("/").filter(Boolean);
              return parts[parts.length - 1] ?? repoId;
            };
            return (
              <article
                data-execution-plan-card={plan.id}
                data-plan-summary={plan.id}
                data-plan-status={plan.status}
                class="rounded-xl border border-(--border-subtle) bg-(--bg-canvas) p-3 space-y-2 text-xs"
              >
                <PlanSummary plan={plan} summary={summary()} />
                <PlanControls
                  projectId={plan.projectId}
                  summary={
                    controls?.summaryFor(plan.id) ??
                    summarizeExecutionPlan(
                      plan,
                      nodes(),
                      nodes().some((n) => n.status === "running" || n.status === "verifying") ||
                        planTrains().some((t) => t.status === "running" || t.status === "queued"),
                    )
                  }
                />
                <Show when={planTrains().length > 0}>
                  <div class="flex flex-wrap items-center gap-1.5">
                    <For each={planTrains()}>
                      {(train) => (
                        <Badge
                          data-integration-train-badge={train.id}
                          data-train-status={train.status}
                          tone={trainStatusTone(train.status)}
                          class="font-mono text-xs"
                        >
                          {tr("Train {p0} {p1} {p2}", {
                            p0: tr(train.status),
                            p1: train.adoptable ? tr(" · adoptable") : "",
                            p2:
                              train.conflictingFiles.length > 0
                                ? tr(" · {p0} conflicts", { p0: train.conflictingFiles.length })
                                : "",
                          })}
                        </Badge>
                      )}
                    </For>
                  </div>
                </Show>

                <Show when={planTrains().some((train) => train.conflictingFiles.length > 0)}>
                  <div class="flex flex-wrap gap-1" data-train-conflicts={plan.id}>
                    <For each={planTrains().flatMap((train) => train.conflictingFiles)}>
                      {(filePath) => (
                        <span class="rounded border border-(--danger-border) bg-(--danger-surface) px-1.5 py-0.5 font-mono text-xs text-(--danger-fg)">
                          {filePath}
                        </span>
                      )}
                    </For>
                  </div>
                </Show>

                <div class="flex items-center justify-between gap-2 pt-0.5">
                  <Button
                    size="sm"
                    type="button"
                    data-inspect-plan={plan.id}
                    aria-expanded={isExpanded()}
                    onClick={(ev) => {
                      togglePlanExpanded(plan.id);
                      if (isExpanded()) revealInline(ev, details);
                    }}
                    class="rounded border border-(--border-strong) bg-(--bg-well) px-2 py-0.5 text-xs font-medium text-(--fg-default) transition-colors hover:bg-(--bg-raised)"
                  >
                    {tr("Inspect plan")}
                  </Button>
                  <Show when={linkedPrEntries().length > 0}>
                    <span class="font-mono text-xs text-(--accent-fg)">
                      {tr(
                        linkedPrEntries().length === 1 ? "{count} linked PR" : "{count} linked PRs",
                        { count: linkedPrEntries().length },
                      )}
                    </span>
                  </Show>
                </div>

                <Show when={isExpanded()}>
                  <div
                    ref={details}
                    data-plan-details={plan.id}
                    class="space-y-2 border-t border-(--border-subtle) pt-2"
                  >
                    <div class="space-y-1.5">
                      <For each={nodes()}>
                        {(node) => (
                          <div
                            data-plan-node={node.nodeId}
                            class="rounded-lg border border-(--border-subtle) bg-(--bg-well) px-2 py-1.5 space-y-1"
                          >
                            <div class="flex items-center justify-between gap-2">
                              <div class="min-w-0 flex-1 flex items-center gap-1.5">
                                <span class="shrink-0 whitespace-nowrap rounded bg-(--bg-raised) px-1.5 py-0.5 font-mono text-xs uppercase text-(--fg-default)">
                                  {tr(node.stage)}
                                </span>
                                <span class="min-w-0 flex-1 truncate font-medium text-(--fg-default)">
                                  {node.title}
                                </span>
                              </div>
                              <Badge
                                tone={nodeStatusTone(node.status)}
                                class="shrink-0 whitespace-nowrap font-mono text-xs"
                              >
                                {tr(node.status)}
                              </Badge>
                            </div>
                            <div class="flex flex-wrap items-center gap-2 font-mono text-xs text-(--fg-muted)">
                              <span>{tr("repo: {p0}", { p0: repoLabel(node.repoId) })}</span>
                              <Show when={node.dependsOn.length > 0}>
                                <span>{tr("deps: {p0}", { p0: node.dependsOn.join(", ") })}</span>
                              </Show>
                              <Show when={node.proofMode === "red_green"}>
                                <span class="text-(--accent-fg)">red→green</span>
                              </Show>
                              <Show when={node.assignedThreadId}>
                                {(tid) => (
                                  <Button
                                    size="sm"
                                    type="button"
                                    onClick={() => props.onSelectThread(tid())}
                                    class="text-(--accent-fg) hover:underline"
                                  >
                                    {tr("thread:{p0}", { p0: tid().slice(-6) })}
                                  </Button>
                                )}
                              </Show>
                            </div>
                          </div>
                        )}
                      </For>
                    </div>

                    <Show when={linkedPrEntries().length > 0}>
                      <div data-plan-linked-prs={plan.id} class="space-y-1">
                        <span class="block text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                          {tr("Linked Pull Requests")}
                        </span>
                        <div class="flex flex-wrap gap-1.5">
                          <For each={linkedPrEntries()}>
                            {([repoId, prUrl]) => (
                              <a
                                href={prUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="inline-flex items-center gap-1 rounded border border-(--accent-border) bg-(--accent-surface) px-2 py-0.5 font-mono text-xs text-(--accent-fg) hover:bg-(--accent-surface)"
                              >
                                <span>{repoLabel(repoId)}</span>
                                <Icon name={ArrowUpRight} size={11} />
                              </a>
                            )}
                          </For>
                        </div>
                      </div>
                    </Show>

                    <Show when={planTrains().length > 0}>
                      <div data-plan-integration-trains={plan.id} class="space-y-1">
                        <span class="block text-xs font-semibold uppercase tracking-wider text-(--fg-muted)">
                          {tr("Integration Trains")}
                        </span>
                        <For each={planTrains()}>
                          {(train) => (
                            <div class="rounded-lg border border-(--border-subtle) bg-(--bg-well) px-2 py-1.5 font-mono text-xs text-(--fg-default) space-y-1">
                              <div class="flex items-center justify-between gap-2">
                                <span>
                                  {tr("{p0} · {p1} members", {
                                    p0: train.id,
                                    p1: train.members.length,
                                  })}
                                </span>
                                <Badge
                                  tone={trainStatusTone(train.status)}
                                  class="font-mono text-xs"
                                >
                                  {tr(train.status)}
                                </Badge>
                              </div>
                              <Show when={train.combinedTreeHash}>
                                <div class="text-(--fg-muted)">
                                  {tr("combined {combined} · base {base}", {
                                    combined: shortEvidenceHash(train.combinedTreeHash),

                                    base: shortEvidenceHash(train.baseSha),
                                  })}
                                </div>
                              </Show>
                              <Show when={isSafeExternalUrl(train.prUrl)}>
                                <a
                                  href={train.prUrl ?? undefined}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class="inline-flex items-center gap-1 text-(--accent-fg) hover:underline"
                                >
                                  {tr("Integrated PR")}
                                  <Icon name={ArrowUpRight} size={11} />
                                </a>
                              </Show>
                              <Show when={train.conflictingFiles.length > 0}>
                                <div class="text-(--danger-fg)">
                                  {tr("conflicts: {p0}", {
                                    p0: train.conflictingFiles.join(", "),
                                  })}
                                </div>
                              </Show>
                            </div>
                          )}
                        </For>
                      </div>
                    </Show>
                  </div>
                </Show>
              </article>
            );
          }}
        </For>
      </section>
    </Show>
  );
}
