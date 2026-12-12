import type {
  Permission,
  PermissionDecision,
  Thread,
  Turn,
} from "@anyprojects/contracts";
import { For, Show, createMemo } from "solid-js";
import type { ConnectionStatus } from "../ws-client.js";
import { PermissionStatusBadge, TurnStatusPill } from "./EngineBadge.js";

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
  readonly isConnected: boolean;
  readonly onResolvePermission: (
    permissionId: string,
    decision: PermissionDecision,
  ) => void;
  readonly onReconnect: () => void;
}

export function RightInspector(props: RightInspectorProps) {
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
    <aside class="flex h-full w-[340px] shrink-0 flex-col border-l border-zinc-800/90 bg-zinc-950">
      {/* Header */}
      <div class="flex h-12 items-center justify-between border-b border-zinc-800/90 px-4">
        <span class="text-[12.5px] font-semibold tracking-tight text-zinc-100">
          Permissions &amp; Status
        </span>
        <Show when={pendingPermissions().length > 0}>
          <span class="rounded-full bg-amber-500/20 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-300">
            {pendingPermissions().length} pending
          </span>
        </Show>
      </div>

      <div class="ap-scroll flex-1 overflow-y-auto p-3.5 space-y-4">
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
              {props.connectionStatus === "reconnecting" &&
              props.reconnectAttempt > 0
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
                        {(turn().endCheckpointRef ?? turn().startCheckpointRef ?? "").slice(-16)}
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
                  const isCurrentThread = () =>
                    perm.threadId === props.selectedThreadId;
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
                          onClick={() =>
                            props.onResolvePermission(perm.id, "approved")
                          }
                          class="rounded-lg bg-emerald-600 px-3 py-1.5 text-[12px] font-semibold text-white transition-colors hover:bg-emerald-500 disabled:opacity-50"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          disabled={!props.isConnected}
                          onClick={() =>
                            props.onResolvePermission(perm.id, "denied")
                          }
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
      </div>
    </aside>
  );
}
