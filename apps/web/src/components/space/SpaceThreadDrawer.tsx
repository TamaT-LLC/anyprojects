import type { PermissionDecision, TimelineItem } from "@anyprojects/contracts";
import { createMemo, For, onCleanup, Show } from "solid-js";
import type { ElicitationDraftManager } from "../../elicitation-form.js";
import { locale, t as tr } from "../../i18n/index.js";
import { THREAD_LABEL } from "../../project-activity.js";
import type { SpaceController } from "../../space/controller.js";
import { isPrivilegedTerminal, type WorkspaceStore } from "../../store.js";
import type { WorkspaceWsClient } from "../../ws-client.js";
import {
  ElicitationPromptDock,
  type ResolveElicitationDockInput,
} from "../ElicitationPromptDock.js";
import { EngineBadge, ToolCallStatusBadge } from "../EngineBadge.js";
import { PermissionCard } from "../PermissionCard.js";
import { PrivilegedCommandCard } from "../PrivilegedCommandCard.js";
import { Badge, Button, Card, CodeWell } from "../ui/index.js";
import { formatSpaceRoleLabel } from "./space-meta.js";

function PreviewItem(props: { item: TimelineItem }) {
  const item = props.item;
  if (item.kind === "message")
    return (
      <Card padding="sm" data-space-message={item.id}>
        <strong>
          {item.role === "user"
            ? tr("You")
            : item.role === "thought"
              ? tr("Thought")
              : tr("Assistant")}
        </strong>
        <p class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.text}</p>
      </Card>
    );
  if (item.kind === "toolCall")
    return (
      <Card padding="sm" tone="inset" data-space-tool={item.id}>
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong>{item.toolName}</strong>
          <ToolCallStatusBadge status={item.status} />
        </div>
        <CodeWell class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.inputSummary}</CodeWell>
        <Show when={item.outputSummary}>
          <p class="mt-1 whitespace-pre-wrap wrap-anywhere">{item.outputSummary}</p>
        </Show>
      </Card>
    );
  return null;
}

export function SpaceThreadDrawer(props: {
  space: SpaceController;
  store: WorkspaceStore;
  privileged: WorkspaceWsClient["privileged"];
  drafts: ElicitationDraftManager;
  submitting: boolean;
  onOpenFull: () => void;
  onResolvePermission: (id: string, decision: PermissionDecision) => void;
  onGrantFolder: (id: string, repoId: string, stillCurrent: () => boolean) => void;
  onApproveAndEnableAutoWorktree: (id: string, threadId: string) => void;
  onApproveAndEnableAutoTrusted: (id: string, threadId: string) => void;
  onResolveElicitation: (input: ResolveElicitationDockInput) => void;
}) {
  const { space, store } = props;
  const { state } = store;
  const synced = createMemo(() => {
    const item = space.stamp();
    return item && space.canAct(item) ? item : undefined;
  });
  return (
    <section
      data-space-thread-drawer="true"
      data-target-project={space.targetProjectId()}
      data-selected-thread={space.selectedThreadId()}
      data-loaded-project={state.loadedProjectId}
      data-loaded-thread={state.selectedThreadId}
      data-request-generation={space.latestReqGen()}
      data-active-generation={space.activeSubGen()}
    >
      <Show
        when={space.selectedThreadId()}
        fallback={<p>{tr("Select an agent in Space to view its thread.")}</p>}
      >
        <Show
          keyed
          when={synced()}
          fallback={
            <p role="status" data-space-drawer-syncing="true">
              {tr("Syncing…")}
            </p>
          }
        >
          {(item) => {
            const { itemThreadId: tid, itemProjectId: pid } = item;
            let mounted = true;
            onCleanup(() => {
              mounted = false;
            });
            const current = () => mounted && space.canAct(item);
            const thread = () => state.threads[tid];
            const privileged: WorkspaceWsClient["privileged"] = {
              ...props.privileged,
              canSend: () => current() && props.privileged.canSend(),
              request: (command, kind, input) =>
                current() &&
                command.projectId === pid &&
                command.threadId === tid &&
                props.privileged.request(command, kind, input),
              dismiss: (id) => {
                if (current() && state.privilegedCommands[id]?.threadId === tid)
                  props.privileged.dismiss(id);
              },
            };
            const questions = createMemo(() =>
              Object.values(state.elicitations)
                .filter((e) => e.threadId === tid && e.status === "pending")
                .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)),
            );
            return (
              <div
                class="grid min-w-0 gap-3"
                data-item-host={item.itemHostId}
                data-item-project={pid}
                data-item-thread={tid}
                data-item-gen={item.itemGen}
              >
                <header class="grid min-w-0 gap-2">
                  <h2 class="font-semibold">{thread()?.title}</h2>
                  <Show when={thread()}>
                    {(t) => (
                      <div class="flex flex-wrap items-center gap-2">
                        <Badge>{formatSpaceRoleLabel(t().role, locale())}</Badge>
                        <EngineBadge engine={t().preferredEngine} compact />
                        <Badge tone="accent">{THREAD_LABEL[t().status]}</Badge>
                      </div>
                    )}
                  </Show>
                  <Button
                    data-space-open-full-thread="true"
                    onClick={() => {
                      if (current()) props.onOpenFull();
                    }}
                  >
                    {tr("Open full thread")}
                  </Button>
                </header>
                <For
                  each={Object.values(state.permissions).filter(
                    (p) => p.threadId === tid && p.status === "pending",
                  )}
                >
                  {(permission) => {
                    const valid = () =>
                      current() &&
                      state.permissions[permission.id] === permission &&
                      permission.status === "pending" &&
                      permission.threadId === tid;
                    return (
                      <PermissionCard
                        permission={permission}
                        thread={thread()}
                        project={state.projects[pid]}
                        authContext={state.authContext}
                        nowMs={store.circuitNowMs()}
                        worktreePath={state.worktrees[tid]?.worktreePath}
                        subscriptionName={
                          permission.subscriptionId
                            ? state.subscriptions[permission.subscriptionId]?.name
                            : undefined
                        }
                        repositories={Object.values(state.repositories)}
                        canResolvePermissions={store.isCommandAllowed("ResolvePermission")}
                        canUpdateThreadPermissionMode={store.isCommandAllowed(
                          "UpdateThreadPermissionMode",
                        )}
                        onResolvePermission={(id, decision) => {
                          if (valid()) props.onResolvePermission(id, decision);
                        }}
                        onApproveAndEnableAutoWorktree={(id, threadId) => {
                          if (valid() && threadId === tid)
                            props.onApproveAndEnableAutoWorktree(id, threadId);
                        }}
                        onGrantFolder={(id, repoId) => {
                          if (valid()) props.onGrantFolder(id, repoId, valid);
                        }}
                        onApproveAndEnableAutoTrusted={(id, threadId) => {
                          if (valid() && threadId === tid)
                            props.onApproveAndEnableAutoTrusted(id, threadId);
                        }}
                      />
                    );
                  }}
                </For>
                <div data-privileged-command-tray="true" class="grid gap-2 empty:hidden">
                  <For
                    each={Object.values(state.privilegedCommands).filter(
                      (c) => c.projectId === pid && c.threadId === tid && !isPrivilegedTerminal(c),
                    )}
                  >
                    {(command) => (
                      <PrivilegedCommandCard
                        command={command}
                        client={privileged}
                        threadTitle={thread()?.title ?? ""}
                        now={store.circuitNowMs()}
                      />
                    )}
                  </For>
                </div>
                <Show when={questions().length}>
                  <ElicitationPromptDock
                    elicitations={questions()}
                    draftManager={props.drafts}
                    authContext={state.authContext}
                    isConnected={current() && store.isCommandAllowed("ResolveElicitation")}
                    isSubmitting={props.submitting}
                    nowMs={store.circuitNowMs()}
                    onResolve={(input) => {
                      if (current() && questions()[0]?.id === input.elicitationId)
                        props.onResolveElicitation(input);
                    }}
                  />
                </Show>
                <div class="grid min-w-0 gap-2" data-space-timeline={tid}>
                  <For each={state.timeline[tid]?.slice(-12)}>
                    {(id) => (
                      <Show keyed when={state.items[id]}>
                        {(entry) => entry.threadId === tid && <PreviewItem item={entry} />}
                      </Show>
                    )}
                  </For>
                </div>
              </div>
            );
          }}
        </Show>
      </Show>
    </section>
  );
}
