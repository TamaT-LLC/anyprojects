import {
  formatCompactPermissionCommand,
  isUntrustedPermission,
  type Permission,
  type PermissionDecision,
  type PermissionEscalationReason,
  type Project,
  type ProjectRepository,
  type RemoteAuthContext,
  type Thread,
} from "@anyprojects/contracts";
import { ArrowUpRight } from "lucide";
import { createMemo, Show, useContext } from "solid-js";
import { HostLabelContext } from "../host-label.js";
import { t as tr } from "../i18n/index.js";
import { isRemoteSupervisorContext } from "../remote-auth.js";
import { Icon } from "./Icon.js";
import {
  canApproveAndEnableAutoTrusted,
  canApproveAndEnableAutoWorktree,
  describeEscalationReason,
  describeUntrustedPermission,
  permissionPrompt,
  permissionWait,
} from "./inspector-helpers.js";
import { UntrustedBadge } from "./subscription-meta.js";

const PERMISSION_CATEGORY_LABEL: Readonly<
  Record<ReturnType<typeof formatCompactPermissionCommand>["category"], string>
> = {
  get read_only() {
    return tr("Read-only");
  },
  get edit() {
    return tr("Edit");
  },
  get network() {
    return tr("Network");
  },
  execute: "Shell",
  mcp: "MCP",
};

// キーボード操作（detail = 0）は許可し、ダブルクリックの2回目以降だけを除く。
export function singleClick(action: () => void) {
  return (event: MouseEvent) => {
    if (event.detail <= 1) action();
  };
}

export function PrivilegedReview(props: {
  readonly summary: string;
  readonly supervisor: boolean;
}) {
  return (
    <div data-privileged-review="true" class="min-w-0 space-y-2">
      <span class="inline-block rounded border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-xs font-semibold text-amber-200">
        {tr("Privileged command")}
      </span>
      <pre
        dir="ltr"
        class="ap-scroll max-h-48 overflow-y-auto whitespace-pre-wrap rounded-lg bg-zinc-950 p-2.5 text-xs text-zinc-100 [overflow-wrap:anywhere]"
      >
        {props.summary}
      </pre>
      <div role="note" class="text-balance text-xs leading-relaxed text-amber-200">
        {tr(
          "Individual approval is required. Privileged execution cannot be stopped once started.",
        )}
        <Show when={props.supervisor}>
          <div>
            {tr(
              "Supervisors cannot approve privileged commands. Use a local or full-access device.",
            )}
          </div>
        </Show>
      </div>
    </div>
  );
}

export function EscalationReasonLine(props: {
  readonly reason: PermissionEscalationReason | null | undefined;
}) {
  return (
    <Show when={props.reason && describeEscalationReason(props.reason)}>
      {(label) => (
        <div
          data-escalation-reason={props.reason?.code}
          class="mt-1.5 text-xs leading-relaxed text-zinc-300 [overflow-wrap:anywhere]"
        >
          <span class="text-zinc-400">{tr("Why approval is needed:")}</span> {label()}
        </div>
      )}
    </Show>
  );
}

export function PermissionCard(props: {
  readonly permission: Permission;
  readonly thread: Thread | undefined;
  readonly project: Project | undefined;
  readonly authContext: RemoteAuthContext | undefined;
  readonly nowMs: number | undefined;
  readonly subscriptionName?: string | undefined;
  readonly worktreePath?: string | undefined;
  readonly canResolvePermissions: boolean;
  readonly canUpdateThreadPermissionMode: boolean | undefined;
  readonly onSelectThread?: (threadId: string) => void;
  readonly onResolvePermission: (permissionId: string, decision: PermissionDecision) => void;
  readonly repositories?: readonly ProjectRepository[] | undefined;
  readonly onGrantFolder?: ((permissionId: string, repoId: string) => void) | undefined;
  readonly onApproveAndEnableAutoTrusted?:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
  readonly onApproveAndEnableAutoWorktree:
    | ((permissionId: string, threadId: string) => void)
    | undefined;
}) {
  const hostLabel = useContext(HostLabelContext);
  const perm = props.permission;
  const untrusted = isUntrustedPermission(perm);
  const supervisor = () => !!props.authContext && isRemoteSupervisorContext(props.authContext);
  const compact = createMemo(() =>
    formatCompactPermissionCommand(perm.inputSummary || perm.toolName, props.worktreePath),
  );
  const category = () => (perm.privileged ? "execute" : compact().category);
  const wait = createMemo(() => permissionWait(perm.createdAt, props.nowMs ?? Date.now()));
  const grantFolder = () => {
    const reason = perm.escalationReason;
    const thread = props.thread;
    if (
      !props.onGrantFolder ||
      !props.authContext ||
      supervisor() ||
      untrusted ||
      perm.privileged ||
      perm.status !== "pending" ||
      !thread ||
      thread.id !== perm.threadId ||
      thread.status === "archived" ||
      thread.readOnly ||
      thread.role === "coordinator" ||
      reason?.code !== "unassigned_local_folder"
    )
      return;
    return props.repositories?.find(
      (repo) =>
        repo.id === reason.folderRepoId &&
        repo.projectId === thread.projectId &&
        repo.kind === "folder" &&
        !repo.sharedWrite,
    );
  };
  const canSwitch = () =>
    props.canUpdateThreadPermissionMode &&
    props.onApproveAndEnableAutoWorktree &&
    canApproveAndEnableAutoWorktree(perm, props.thread, props.project, props.authContext);
  return (
    <div
      tabindex="-1"
      data-permission-card={perm.id}
      data-permission-trust={untrusted ? "untrusted" : "trusted"}
      class="ap-permission"
    >
      <header class="flex-wrap">
        <Show when={hostLabel()}>
          {(host) => (
            <span class="ap-host-label" data-host-id={host().id} title={host().name}>
              {host().name}
            </span>
          )}
        </Show>
        <span
          class={`rounded-full px-2 py-0.5 text-xs font-medium tabular-nums ${wait().overdue ? "bg-amber-500/20 text-amber-200" : "bg-zinc-800 text-zinc-300"}`}
        >
          {wait().label}
        </span>
        <strong>{perm.privileged ? tr("Run this command?") : permissionPrompt(perm)}</strong>
        <span
          data-permission-category={category()}
          class={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${
            category() === "read_only"
              ? "bg-sky-500/20 text-sky-200"
              : category() === "network"
                ? "bg-amber-500/20 text-amber-200"
                : "bg-zinc-800 text-zinc-300"
          }`}
        >
          {PERMISSION_CATEGORY_LABEL[category()]}
        </span>
        <Show when={untrusted}>
          <UntrustedBadge title={tr("External request. Approve individually.")} />
        </Show>
      </header>
      <Show when={untrusted}>
        <p role="note" data-untrusted-approval-gate="true">
          {describeUntrustedPermission(perm, props.subscriptionName)}
        </p>
      </Show>
      <EscalationReasonLine reason={perm.escalationReason} />
      <Show when={props.onSelectThread}>
        {(select) => (
          <button
            type="button"
            class="ap-permission-source"
            onClick={() => select()(perm.threadId)}
          >
            {props.thread?.title ?? perm.threadId.slice(-6)} <Icon name={ArrowUpRight} size={14} />
          </button>
        )}
      </Show>
      <Show
        when={perm.privileged}
        fallback={<pre class="ap-scroll">{compact().primaryCommand}</pre>}
      >
        <PrivilegedReview summary={perm.inputSummary} supervisor={supervisor()} />
      </Show>
      <details>
        <summary>{tr("Tool details")}</summary>
        <code>{[perm.toolName, perm.toolKind, perm.origin].filter(Boolean).join(" · ")}</code>
        <Show when={!perm.privileged && compact().hadPrefixStripped}>
          <pre class="ap-scroll mt-1">{compact().fullSummary}</pre>
        </Show>
      </details>
      <div class="space-y-1.5">
        <div class="flex items-center gap-2">
          <button
            type="button"
            aria-label={
              untrusted
                ? tr("Approve untrusted {p0}", { p0: perm.toolName })
                : tr("Approve {p0}", { p0: perm.toolName })
            }
            disabled={
              !props.canResolvePermissions ||
              ((perm.privileged || perm.escalationReason?.code === "unassigned_local_folder") &&
                supervisor())
            }
            onClick={singleClick(() => props.onResolvePermission(perm.id, "approved"))}
            class="flex-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-[13px] font-semibold text-white transition-colors hover:bg-emerald-600 disabled:opacity-50"
          >
            {perm.privileged ? tr("Approve once") : tr("Approve")}
          </button>
          <button
            type="button"
            aria-label={
              untrusted
                ? tr("Deny untrusted {p0}", { p0: perm.toolName })
                : tr("Deny {p0}", { p0: perm.toolName })
            }
            disabled={!props.canResolvePermissions}
            onClick={singleClick(() => props.onResolvePermission(perm.id, "denied"))}
            class="shrink-0 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-[12px] font-semibold text-rose-200 transition-colors hover:bg-rose-500/25 disabled:opacity-50"
          >
            {tr("Deny")}
          </button>
        </div>
        <Show when={grantFolder()}>
          {(folder) => (
            <button
              type="button"
              data-approve-folder-write={perm.id}
              disabled={!props.canResolvePermissions}
              onClick={singleClick(() => props.onGrantFolder?.(perm.id, folder().id))}
              class="w-full rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-200 disabled:opacity-50"
            >
              {tr("Approve & allow writes to {p0} in this project", {
                p0: folder().rootPath.split(/[\\/]/).at(-1) ?? folder().id,
              })}
            </button>
          )}
        </Show>
        <Show when={canSwitch()}>
          <button
            type="button"
            data-approve-auto-worktree={perm.id}
            disabled={!props.canResolvePermissions}
            onClick={singleClick(() =>
              props.onApproveAndEnableAutoWorktree?.(perm.id, perm.threadId),
            )}
            class="w-full rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-200 transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
          >
            {tr("Approve & switch this thread to Auto (Worktree)")}
          </button>
        </Show>
        <Show
          when={
            props.canUpdateThreadPermissionMode &&
            props.onApproveAndEnableAutoTrusted &&
            canApproveAndEnableAutoTrusted(perm, props.thread, props.project, props.authContext)
          }
        >
          <button
            type="button"
            data-approve-auto-trusted={perm.id}
            disabled={!props.canResolvePermissions}
            onClick={singleClick(() =>
              props.onApproveAndEnableAutoTrusted?.(perm.id, perm.threadId),
            )}
            class="w-full rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-200 transition-colors hover:bg-emerald-500/20 disabled:opacity-50"
          >
            {tr("Approve & switch this thread to Auto (Trusted)")}
          </button>
        </Show>
      </div>
    </div>
  );
}
