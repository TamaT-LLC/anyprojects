import { For, Show } from "solid-js";
import type { AttentionKind } from "../host-attention.js";
import type { HostSessionPool } from "../host-session-pool.js";
import { t as tr } from "../i18n/index.js";
import { Badge } from "./ui/index.js";

const titles = {
  approval: "Approvals",
  question: "Questions",
  failed: "Failed",
  completed: "Completed",
  needs_input: "Needs input",
  blocked: "Blocked",
} as const satisfies Record<AttentionKind, string>;

export function HostAttentionList(props: { pool: HostSessionPool }) {
  return (
    <section
      aria-label={tr("Other hosts")}
      data-host-attention-list=""
      class="mb-3 space-y-1 border-b border-(--border-subtle) pb-3"
    >
      <h3 class="px-2 pb-1 text-xs font-semibold text-(--fg-muted)">{tr("Other hosts")}</h3>
      <For each={props.pool.otherHosts().map((row) => row.id)}>
        {(id) => {
          const row = () => props.pool.otherHosts().find((host) => host.id === id);
          const item = () => row()?.item;
          const detail = () => {
            const host = row();
            if (host?.issue) return host.issue;
            return host?.item
              ? `${tr(host.item.kind === "question" && host.item.thread.pendingInteractiveCount ? "Interactive Surfaces" : titles[host.item.kind])} · ${host.projectName} · ${host.item.thread.title}`
              : tr("No action needed");
          };
          return (
            <button
              type="button"
              data-host-id={id}
              title={`${row()?.name ?? id} · ${detail()}`}
              class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs hover:bg-(--bg-raised) focus-visible:outline-(--accent-fg)"
              onClick={() => {
                const thread = item()?.thread;
                props.pool.navigate({
                  hostId: id,
                  projectId: thread?.projectId ?? null,
                  threadId: thread?.id ?? null,
                });
              }}
            >
              <span class="min-w-0 flex-1">
                <span class="block truncate font-medium text-(--fg-default)">
                  {row()?.name ?? id}
                </span>
                <Badge
                  tone={
                    row()?.issue || item()?.kind === "failed"
                      ? "danger"
                      : item()
                        ? "accent"
                        : "neutral"
                  }
                  class="max-w-full"
                >
                  <span class="truncate">{detail()}</span>
                </Badge>
              </span>
              <Show when={item()}>
                <span aria-hidden="true" class="text-(--fg-muted)">
                  ›
                </span>
              </Show>
            </button>
          );
        }}
      </For>
    </section>
  );
}
