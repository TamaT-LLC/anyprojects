import {
  type EngineCircuitStatus,
  type EngineId,
  isUntrustedPermission,
  type Permission,
  type PermissionDecision,
  type SubscriptionRecord,
  type Thread,
  type ThreadConflictInfo,
} from "@anyprojects/contracts";
import { ArrowUpRight } from "lucide";
import { createMemo, For, Show } from "solid-js";
import { type ProjectActivity, THREAD_LABEL } from "../project-activity.js";
import { ConflictBadge, ENGINE_META, PermissionStatusBadge } from "./EngineBadge.js";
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
  readonly isConnected: boolean;
  readonly isDaemonDraining: boolean;
  readonly canResolvePermissions: boolean;
  readonly canAcceptFailover: boolean;
  readonly canDismissFailover: boolean;
  readonly canScheduleReminder: boolean;
  readonly onSelectThread: (threadId: string) => void;
  readonly onSelectArena: (id: string) => void;
  readonly onOpenThreadDiff: (threadId: string) => void;
  readonly onOpenTasksTab: () => void;
  readonly onToggleProposals: () => void;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly onBatchResolve: (ids: readonly string[], decision: PermissionDecision) => void;
  readonly onAcceptFailover: (suggestionId: string, targetEngine?: EngineId) => void;
  readonly onDismissFailover: (suggestionId: string) => void;
  readonly onScheduleReminder: (threadId: string, remindAt: number, note?: string) => void;
  readonly onCancelReminder: (threadId: string) => void;
}

export function InspectorInboxPanel(props: InspectorInboxPanelProps) {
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
      <Show when={props.activity.attention === 0 && !pendingPermissions().length}>
        <div class="py-7 text-center">
          <h2 class="text-sm font-semibold">Nothing needs your attention</h2>
          <p class="mt-1 text-xs text-zinc-400">Approvals and review requests will appear here.</p>
        </div>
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
    </>
  );
}
