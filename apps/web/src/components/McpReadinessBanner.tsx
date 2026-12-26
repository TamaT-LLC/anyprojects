import {
  isClientFrameAllowedForAuthContext,
  type McpReadiness,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";

const labels = {
  ready: "Ready",
  preparing: "Preparing…",
  startup_error: "Startup failed",
  admin_disabled: "Disabled",
  unknown: "Unknown",
} as const;
export function McpReadinessBanner(props: {
  frame: McpReadiness;
  auth: RemoteAuthContext | undefined;
  resolve: (attempt: number, action: "retry" | "continue") => void;
  cancel: () => void;
}) {
  const allowed = () =>
    props.auth &&
    isClientFrameAllowedForAuthContext(
      {
        t: "resolveMcpReadiness",
        threadId: props.frame.threadId,
        turnId: props.frame.turnId,
        action: "retry",
      },
      props.auth,
    );
  return (
    <section
      data-mcp-readiness={props.frame.phase}
      class="mb-2 min-w-0 rounded-xl border ap-line-strong ap-fill-raised p-3 text-xs"
    >
      <strong aria-live="polite">
        {props.frame.phase === "preparing"
          ? tr("Checking MCP servers…")
          : tr("Some MCP servers could not be verified.")}
      </strong>
      <ul class="ap-scroll mt-2 flex max-h-28 flex-wrap gap-2 overflow-y-auto">
        <For each={props.frame.servers}>
          {(server) => (
            <li class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
              <span class="[overflow-wrap:anywhere]">{server.name}</span>
              <span
                class="rounded-full px-2 py-0.5"
                classList={{
                  "ap-fill-privileged-surface ap-ink-privileged":
                    server.state === "startup_error" || server.detailCode === "timeout",
                  "ap-fill-success-surface ap-ink-success": server.state === "ready",
                  "ap-fill-raised":
                    server.state !== "startup_error" &&
                    server.state !== "ready" &&
                    server.detailCode !== "timeout",
                }}
              >
                {server.detailCode === "timeout" ? tr("Timed out") : tr(labels[server.state])}
              </span>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.frame.phase === "timed_out" && props.frame.canContinue && allowed()}>
        <div class="mt-2 flex flex-wrap gap-2">
          <button
            type="button"
            class="rounded-lg ap-fill-raised px-3 py-2"
            disabled={!props.frame.canRetry}
            onClick={() => props.resolve(props.frame.attempt, "retry")}
          >
            {tr("Retry")}
          </button>
          <button
            type="button"
            class="rounded-lg ap-fill-accent-surface px-3 py-2"
            onClick={() => props.resolve(props.frame.attempt, "continue")}
          >
            {tr("Continue with available tools")}
          </button>
          <button type="button" class="rounded-lg px-3 py-2" onClick={props.cancel}>
            {tr("Cancel")}
          </button>
        </div>
      </Show>
    </section>
  );
}
