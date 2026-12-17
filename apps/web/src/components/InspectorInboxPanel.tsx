import {
  type Decision,
  type DecisionOption,
  type DecisionRiskLevel,
  type EngineCircuitStatus,
  type EngineId,
  type ExecutionPlan,
  type ExecutionPlanNode,
  isUntrustedPermission,
  LOCAL_AUTH_CONTEXT,
  type Permission,
  type PermissionDecision,
  type ProjectRepository,
  type RemoteAuthContext,
  type RepositoryVerificationSpec,
  type ReviewVerdict,
  type SubscriptionRecord,
  type Thread,
  type ThreadConflictInfo,
  type VerificationRun,
} from "@anyprojects/contracts";
import { ArrowUpRight } from "lucide";
import { createMemo, createSignal, For, Show } from "solid-js";
import {
  authorizeDecisionForClient,
  deriveThreadEvidenceState,
  resolveDecisionSandboxMode,
  resolveThreadRepositoryForEvidence,
  shortEvidenceHash,
} from "../evidence.js";
import { type ProjectActivity, THREAD_LABEL } from "../project-activity.js";
import { isRemoteSupervisorContext } from "../remote-auth.js";
import { ConflictBadge, ENGINE_META, PermissionStatusBadge } from "./EngineBadge.js";
import { EvidenceCard } from "./EvidenceCard.js";
import { Icon } from "./Icon.js";
import {
  computeReminderTimestamp,
  describeUntrustedPermission,
  partitionPendingPermissionsByTrust,
  permissionPrompt,
  resolveEffectiveCircuitState,
} from "./inspector-helpers.js";
import { formatReminderTime } from "./LeftSidebar.js";
import { UntrustedBadge } from "./subscription-meta.js";

export interface ResolveDecisionFormInput {
  readonly decisionId: string;
  readonly optionId: string;
  readonly responseNote?: string | null;
  readonly recordToDecisionsDoc?: boolean;
}

export interface InspectorInboxPanelProps {
  readonly activity: ProjectActivity;
  readonly selectedThread: Thread | undefined;
  readonly threads: Readonly<Record<string, Thread>>;
  readonly permissions: readonly Permission[];
  readonly conflicts: readonly ThreadConflictInfo[];
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly localChatsPath: string | null;
  readonly subscriptionsById?: Readonly<Record<string, SubscriptionRecord>> | undefined;
  readonly authContext?: RemoteAuthContext | undefined;
  readonly decisions?: readonly Decision[] | undefined;
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>> | undefined;
  readonly verificationRuns?: Readonly<Record<string, VerificationRun>> | undefined;
  readonly reviewVerdicts?: Readonly<Record<string, ReviewVerdict>> | undefined;
  readonly repositories?: readonly ProjectRepository[] | undefined;
  readonly executionPlans?: Readonly<Record<string, ExecutionPlan>> | undefined;
  readonly executionPlanNodes?: Readonly<Record<string, readonly ExecutionPlanNode[]>> | undefined;
  readonly isConnected: boolean;
  readonly isDaemonDraining: boolean;
  readonly canResolvePermissions: boolean;
  readonly canAcceptFailover: boolean;
  readonly canDismissFailover: boolean;
  readonly canScheduleReminder: boolean;
  readonly canRunVerification?: boolean | undefined;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectArena: (id: string) => void;
  readonly onOpenThreadDiff: (threadId: string) => void;
  readonly onOpenTasksTab: () => void;
  readonly onToggleProposals: () => void;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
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

function decisionRiskBadgeClasses(riskLevel: DecisionRiskLevel): string {
  switch (riskLevel) {
    case "critical":
      return "border-rose-500/50 bg-rose-500/20 text-rose-200";
    case "high":
      return "border-amber-500/45 bg-amber-500/20 text-amber-200";
    case "medium":
      return "border-sky-500/35 bg-sky-500/15 text-sky-200";
    case "low":
      return "border-zinc-700 bg-zinc-800/80 text-zinc-300";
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

export function InspectorInboxPanel(props: InspectorInboxPanelProps) {
  const [decisionNotesById, setDecisionNotesById] = createSignal<Record<string, string>>({});
  const [recordToDocById, setRecordToDocById] = createSignal<Record<string, boolean>>({});
  const authContext = (): RemoteAuthContext => props.authContext ?? LOCAL_AUTH_CONTEXT;
  const isSupervisor = () => isRemoteSupervisorContext(authContext());
  const allRunsList = createMemo(() => Object.values(props.verificationRuns ?? {}));
  const allVerdictsList = createMemo(() => Object.values(props.reviewVerdicts ?? {}));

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
    });
  });

  const activePlans = createMemo(() =>
    Object.values(props.executionPlans ?? {})
      .filter((plan) => plan.status !== "completed" && plan.status !== "cancelled")
      .sort((a, b) => b.updatedAt - a.updatedAt),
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
            disabled={!props.canResolvePermissions}
            onClick={() => props.onResolvePermission(perm.id, "approved")}
            class="rounded-lg bg-emerald-700 px-3 py-1.5 text-[13px] font-semibold text-white transition-colors hover:bg-emerald-600 disabled:opacity-50"
          >
            Approve
          </button>
          <button
            type="button"
            aria-label={untrusted ? `Deny untrusted ${perm.toolName}` : `Deny ${perm.toolName}`}
            disabled={!props.canResolvePermissions}
            onClick={() => props.onResolvePermission(perm.id, "denied")}
            class="rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
          >
            Deny
          </button>
        </div>
      </div>
    );
  };

  return (
    <>
      <Show
        when={
          props.activity.attention === 0 &&
          !pendingPermissions().length &&
          !pendingDecisions().length
        }
      >
        <div class="py-7 text-center">
          <h2 class="text-sm font-semibold">Nothing needs your attention</h2>
          <p class="mt-1 text-xs text-zinc-400">Approvals and review requests will appear here.</p>
        </div>
      </Show>

      {/* 4-Point Static Execution Plan Summary (Goal / Progress / Blockers / Next Decision) */}
      <Show when={activePlans().length > 0}>
        <section aria-label="Execution Plans" class="space-y-2">
          <For each={activePlans()}>
            {(plan) => {
              const nodes = () => props.executionPlanNodes?.[plan.id] ?? [];
              const verifiedCount = () => nodes().filter((n) => n.status === "verified").length;
              const blockedNodes = () =>
                nodes().filter((n) => n.status === "blocked" || n.status === "failed");
              const nextDecision = () =>
                pendingDecisions().find(
                  (d) =>
                    d.sourceRefId === plan.id ||
                    d.blockingScope.blockedNodeIds.some((nid) =>
                      nodes().some((n) => n.nodeId === nid),
                    ),
                );
              return (
                <div
                  data-plan-summary={plan.id}
                  class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-1.5 text-xs"
                >
                  <div class="flex items-center justify-between gap-2">
                    <strong class="truncate text-zinc-100">{plan.goal}</strong>
                    <span class="shrink-0 rounded-full border border-sky-500/35 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] text-sky-200">
                      Verified {verifiedCount()} / {nodes().length}
                    </span>
                  </div>
                  <div class="text-[11px] text-zinc-400">
                    {blockedNodes().length > 0
                      ? `Blocked: ${blockedNodes()
                          .map((n) => n.title)
                          .join(", ")}`
                      : plan.status === "awaiting_approval"
                        ? "Awaiting initial plan & permission envelope approval"
                        : "Autonomous execution active"}
                  </div>
                  <Show when={nextDecision()}>
                    {(d) => (
                      <div class="text-[11px] text-amber-200">Next decision: {d().question}</div>
                    )}
                  </Show>
                </div>
              );
            }}
          </For>
        </section>
      </Show>

      {/* Unified Decision Queue Cards */}
      <Show when={pendingDecisions().length > 0}>
        <section aria-label="Decision Queue" class="space-y-2.5">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-sm font-semibold text-zinc-100">Decision Queue</h2>
            <span class="text-xs text-amber-200">{pendingDecisions().length} pending</span>
          </div>
          <div class="space-y-2.5">
            <For each={pendingDecisions()}>
              {(decision) => {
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
                    class="rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3 space-y-2.5"
                  >
                    <div class="flex flex-wrap items-center justify-between gap-1.5">
                      <span class="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-200">
                        {decision.kind}
                      </span>
                      <div class="flex items-center gap-1.5">
                        <Show when={decision.trustLevel === "untrusted"}>
                          <UntrustedBadge title="Untrusted external trigger" />
                        </Show>
                        <Show when={decision.riskLevel}>
                          {(level) => (
                            <span
                              class={`rounded-full border px-1.5 py-0.5 font-mono text-[10px] uppercase ${decisionRiskBadgeClasses(
                                level(),
                              )}`}
                            >
                              {level()}
                            </span>
                          )}
                        </Show>
                      </div>
                    </div>

                    <p class="text-[13px] font-semibold leading-snug text-zinc-100">
                      {decision.question}
                    </p>

                    <Show when={isCriticalUnsandboxed()}>
                      <div
                        role="alert"
                        data-unsandboxed-warning="true"
                        class="rounded-lg border border-rose-500/50 bg-rose-950/50 px-2.5 py-2 text-[11px] leading-snug text-rose-100"
                      >
                        <strong class="block font-semibold text-rose-200">
                          Critical: Unsandboxed Execution (human_approved_unsandboxed)
                        </strong>
                        OS sandbox is unavailable or bypassed. Approving executes verification
                        directly on the host without filesystem or network isolation.
                      </div>
                    </Show>

                    <div class="rounded-lg border border-zinc-800/80 bg-zinc-950/60 px-2.5 py-1.5 text-[11px] text-zinc-300">
                      <span>{decision.blockingScope.impactSummary}</span>
                      <Show when={decision.blockingScope.continuingCount > 0}>
                        <span class="ml-1.5 font-mono text-[10px] text-emerald-300">
                          ({decision.blockingScope.continuingCount} continuing)
                        </span>
                      </Show>
                    </div>

                    <Show when={decision.evidence}>
                      {(ev) => (
                        <div class="flex flex-wrap items-center gap-2 font-mono text-[10px] text-zinc-400">
                          <Show when={ev().baseSha}>
                            <span>base {shortEvidenceHash(ev().baseSha)}</span>
                          </Show>
                          <Show when={ev().mergedTreeHash}>
                            <span>merged {shortEvidenceHash(ev().mergedTreeHash)}</span>
                          </Show>
                          <Show
                            when={ev().filesChanged !== undefined && ev().filesChanged !== null}
                          >
                            <span>{ev().filesChanged} files</span>
                          </Show>
                          <Show when={ev().summary}>
                            <span class="text-zinc-300">{ev().summary}</span>
                          </Show>
                        </div>
                      )}
                    </Show>

                    <Show
                      when={(decision.kind === "question" || hasSteerOption()) && !isSupervisor()}
                    >
                      <div class="space-y-1.5">
                        <input
                          type="text"
                          aria-label="Decision response note"
                          placeholder={
                            hasSteerOption() && decision.kind !== "question"
                              ? "Steering instructions (required to steer)…"
                              : "Optional note for workers…"
                          }
                          value={noteText()}
                          disabled={!props.isConnected}
                          onInput={(ev) =>
                            setDecisionNotesById((prev) => ({
                              ...prev,
                              [decision.id]: ev.currentTarget.value,
                            }))
                          }
                          class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11.5px] text-zinc-100 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                        />
                        <Show when={decision.kind === "question"}>
                          <label class="inline-flex items-center gap-1.5 text-[10.5px] text-zinc-300 select-none">
                            <input
                              type="checkbox"
                              aria-label="Record to SharedContext decisions"
                              checked={recordToDoc()}
                              disabled={!props.isConnected}
                              onChange={(ev) =>
                                setRecordToDocById((prev) => ({
                                  ...prev,
                                  [decision.id]: ev.currentTarget.checked,
                                }))
                              }
                              class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
                            />
                            <span>Record answer in Shared Context decisions</span>
                          </label>
                        </Show>
                      </div>
                    </Show>

                    <Show when={!authResult().allowed}>
                      <p role="note" class="text-[10.5px] text-amber-300">
                        {!authResult().allowed ? (authResult() as { reason: string }).reason : ""}
                      </p>
                    </Show>

                    <Show when={hasBlockedAdoptOption()}>
                      <p role="note" class="text-[10.5px] text-amber-300">
                        {decisionEvidence()?.adoptDisabledReason ??
                          (decision.options.some((opt) => opt.id.startsWith("adopt:"))
                            ? "One or more candidate adopt options are disabled until full fresh verification passes."
                            : "Adoption disabled until full fresh verification passes.")}
                      </p>
                    </Show>

                    <div class="space-y-1.5">
                      <For each={decision.options}>
                        {(option) => {
                          const isRecommended = () => decision.recommendedOptionId === option.id;
                          const optionDisabled = () =>
                            !props.isConnected ||
                            !props.onResolveDecision ||
                            !authResult().allowed ||
                            isAdoptOptionBlocked(option) ||
                            (isSteerActionOption(option) && noteText().trim().length === 0);
                          return (
                            <button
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
                              class={`flex w-full items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                                isRecommended()
                                  ? "border-emerald-500/45 bg-emerald-600/20 text-emerald-100 hover:bg-emerald-600/30"
                                  : "border-zinc-700/80 bg-zinc-950/70 text-zinc-200 hover:bg-zinc-800"
                              }`}
                            >
                              <div class="min-w-0">
                                <div class="flex flex-wrap items-center gap-1.5 text-[12px] font-semibold">
                                  <span>{option.label}</span>
                                  <Show when={isRecommended()}>
                                    <span class="rounded bg-emerald-500/25 px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-emerald-200">
                                      Recommended
                                    </span>
                                  </Show>
                                </div>
                                <Show when={option.consequenceSummary || option.description}>
                                  <div class="text-[10.5px] text-zinc-400">
                                    {option.consequenceSummary ?? option.description}
                                  </div>
                                </Show>
                              </div>
                              <span
                                class={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9.5px] uppercase ${decisionRiskBadgeClasses(
                                  option.riskLevel,
                                )}`}
                              >
                                {option.riskLevel}
                              </span>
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
      {/* Keep approvals first, with external requests outside batch approval. */}
      <Show when={pendingPermissions().length > 0}>
        <section aria-label="Permission Approval Tray" class="space-y-2.5">
          <div class="flex items-center justify-between px-0.5">
            <h2 class="text-sm font-semibold text-zinc-100">Approvals</h2>
            <span class="text-xs text-amber-200">{pendingPermissions().length} pending</span>
          </div>
          <div class="space-y-2.5">
            <For each={pendingByTrust().untrusted}>{(perm) => renderPermissionCard(perm)}</For>
            <For each={pendingByTrust().trusted}>{(perm) => renderPermissionCard(perm)}</For>
          </div>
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
                  disabled={!props.canResolvePermissions || pendingByTrust().trusted.length === 0}
                  onClick={() =>
                    props.onBatchResolve(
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
                  disabled={!props.canResolvePermissions || pendingPermissions().length === 0}
                  onClick={() =>
                    props.onBatchResolve(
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
        </section>
      </Show>

      <Show when={chatWorkspacePath()}>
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
                  !th || th.status === "archived" || th.preferredEngine !== suggestion.failedEngine
                );
              };
              const threadTitle = () => suggestionThread()?.title ?? suggestion.threadId.slice(-6);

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
                              !props.canAcceptFailover ||
                              props.isDaemonDraining ||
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
                      disabled={!props.isConnected || !props.canDismissFailover}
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
                  : props.onOpenTasksTab()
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
      <Show when={hasConflicts() && props.selectedThread}>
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
          props.selectedThread?.role === "worker" &&
          props.selectedThread?.status !== "archived" &&
          props.selectedThread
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
                  disabled={!props.isConnected || !props.canScheduleReminder}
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
                  disabled={!props.isConnected || !props.canScheduleReminder}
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
                  disabled={!props.isConnected || !props.canScheduleReminder}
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
                  disabled={!props.isConnected || !props.canScheduleReminder}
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

      {/* Recent Resolved Permissions & Decisions */}
      <Show when={resolvedPermissions().length > 0 || resolvedDecisions().length > 0}>
        <details class="ap-batch space-y-2">
          <summary>
            Recent Decisions ({resolvedPermissions().length + resolvedDecisions().length})
          </summary>
          <div class="space-y-1.5">
            <For each={resolvedDecisions()}>
              {(decision) => (
                <div
                  data-resolved-decision={decision.id}
                  class="rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-2.5 py-2"
                >
                  <div class="flex items-center justify-between gap-2">
                    <span class="truncate text-[11.5px] text-zinc-200">{decision.question}</span>
                    <span class="shrink-0 rounded-full border border-zinc-700 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-300">
                      {decision.status}
                    </span>
                  </div>
                  <Show when={decision.chosenOptionId}>
                    <div class="mt-1 truncate font-mono text-[10.5px] text-zinc-400">
                      chosen: {decision.chosenOptionId}
                    </div>
                  </Show>
                </div>
              )}
            </For>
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
    </>
  );
}
