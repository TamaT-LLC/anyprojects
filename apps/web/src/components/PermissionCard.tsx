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
import { Badge, Button, Card, CodeWell, Notice } from "./ui/index.js";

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
      <Badge tone="privileged">{tr("Privileged command")}</Badge>
      <CodeWell dir="ltr" class="min-w-0 whitespace-pre-wrap wrap-anywhere max-h-48">
        {props.summary}
      </CodeWell>
      <Notice tone="privileged" role="note">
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
      </Notice>
    </div>
  );
}

export function EscalationReasonLine(props: {
  readonly reason: PermissionEscalationReason | null | undefined;
}) {
  return (
    <Show when={props.reason && describeEscalationReason(props.reason)}>
      {(label) => (
        <div data-escalation-reason={props.reason?.code} class="mt-1.5 wrap-anywhere">
          <span>{tr("Why approval is needed:")}</span> {label()}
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
    <Card
      privileged={!!perm.privileged}
      untrusted={untrusted}
      privilegedHeader={perm.privileged && tr("Run this command?")}
      provenanceLabel={
        untrusted && (
          <>
            <UntrustedBadge title={tr("External request. Approve individually.")} />
            <p role="note" data-untrusted-approval-gate="true">
              {describeUntrustedPermission(perm, props.subscriptionName)}
            </p>
          </>
        )
      }
      tabindex="-1"
      data-permission-card={perm.id}
      data-permission-trust={untrusted ? "untrusted" : "trusted"}
    >
      <div class="space-y-2">
        <header class="flex flex-wrap items-center gap-2">
          <Show when={hostLabel()}>
            {(host) => (
              <span class="ap-host-label" data-host-id={host().id} title={host().name}>
                {host().name}
              </span>
            )}
          </Show>
          <Badge tone={wait().overdue ? "privileged" : "neutral"}>{wait().label}</Badge>
          <Show when={!perm.privileged}>
            <strong>{permissionPrompt(perm)}</strong>
          </Show>
          <Badge
            tone={
              category() === "read_only"
                ? "accent"
                : category() === "network"
                  ? "privileged"
                  : "neutral"
            }
            data-permission-category={category()}
          >
            {PERMISSION_CATEGORY_LABEL[category()]}
          </Badge>
        </header>

        <EscalationReasonLine reason={perm.escalationReason} />
        <Show when={props.onSelectThread}>
          {(select) => (
            <Button
              class="min-w-0 max-w-full"
              variant="ghost"
              type="button"
              onClick={() => select()(perm.threadId)}
            >
              <span class="truncate">{props.thread?.title ?? perm.threadId.slice(-6)}</span>
              <Icon class="shrink-0" name={ArrowUpRight} size={14} />
            </Button>
          )}
        </Show>
        <Show
          when={perm.privileged}
          fallback={
            <CodeWell class="max-h-40 min-w-0 whitespace-pre-wrap wrap-anywhere">
              {compact().primaryCommand}
            </CodeWell>
          }
        >
          <PrivilegedReview summary={perm.inputSummary} supervisor={supervisor()} />
        </Show>
        <details>
          <summary>{tr("Tool details")}</summary>
          <code>{[perm.toolName, perm.toolKind, perm.origin].filter(Boolean).join(" · ")}</code>
          <Show when={!perm.privileged && compact().hadPrefixStripped}>
            <CodeWell class="max-h-40 min-w-0 whitespace-pre-wrap wrap-anywhere">
              {compact().fullSummary}
            </CodeWell>
          </Show>
        </details>
        <div class="space-y-1.5">
          <div class="flex items-center gap-2">
            <Button
              variant="secondary"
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
              singleClick
              onClick={() => props.onResolvePermission(perm.id, "approved")}
              class="flex-1"
            >
              {perm.privileged ? tr("Approve once") : tr("Approve")}
            </Button>
            <Button
              variant="secondary"
              type="button"
              aria-label={
                untrusted
                  ? tr("Deny untrusted {p0}", { p0: perm.toolName })
                  : tr("Deny {p0}", { p0: perm.toolName })
              }
              disabled={!props.canResolvePermissions}
              singleClick
              onClick={() => props.onResolvePermission(perm.id, "denied")}
              class="flex-1"
            >
              {tr("Deny")}
            </Button>
          </div>
          <Show when={grantFolder()}>
            {(folder) => (
              <Button
                variant="secondary"
                type="button"
                data-approve-folder-write={perm.id}
                disabled={!props.canResolvePermissions}
                singleClick
                onClick={() => props.onGrantFolder?.(perm.id, folder().id)}
                class="w-full h-auto py-2 whitespace-normal text-left wrap-anywhere"
              >
                {tr("Approve & allow writes to {p0} in this project", {
                  p0: folder().rootPath.split(/[\\/]/).at(-1) ?? folder().id,
                })}
              </Button>
            )}
          </Show>
          <Show when={canSwitch()}>
            <Button
              variant="secondary"
              type="button"
              data-approve-auto-worktree={perm.id}
              disabled={!props.canResolvePermissions}
              singleClick
              onClick={() => props.onApproveAndEnableAutoWorktree?.(perm.id, perm.threadId)}
              class="w-full h-auto py-2 whitespace-normal text-left wrap-anywhere"
            >
              {tr("Approve & switch this thread to Auto (Worktree)")}
            </Button>
          </Show>
          <Show
            when={
              props.canUpdateThreadPermissionMode &&
              props.onApproveAndEnableAutoTrusted &&
              canApproveAndEnableAutoTrusted(perm, props.thread, props.project, props.authContext)
            }
          >
            <Button
              variant="secondary"
              type="button"
              data-approve-auto-trusted={perm.id}
              disabled={!props.canResolvePermissions}
              singleClick
              onClick={() => props.onApproveAndEnableAutoTrusted?.(perm.id, perm.threadId)}
              class="w-full h-auto py-2 whitespace-normal text-left wrap-anywhere"
            >
              {tr("Approve & switch this thread to Auto (Trusted)")}
            </Button>
          </Show>
        </div>
      </div>
    </Card>
  );
}
