import {
  isClientFrameAllowedForAuthContext,
  type McpReadiness,
  type RemoteAuthContext,
} from "@anyprojects/contracts";
import { For, Show } from "solid-js";
import { t as tr } from "../i18n/index.js";

import { Badge, Button } from "./ui/index.js";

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
      class="mb-2 min-w-0 rounded-xl border ap-line-strong ap-fill-panel p-3 text-xs"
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
              <span style={{ "overflow-wrap": "anywhere" }}>{server.name}</span>
              <Badge
                tone={
                  server.state === "startup_error" || server.detailCode === "timeout"
                    ? "privileged"
                    : server.state === "ready"
                      ? "success"
                      : "neutral"
                }
              >
                {server.detailCode === "timeout" ? tr("Timed out") : tr(labels[server.state])}
              </Badge>
            </li>
          )}
        </For>
      </ul>
      <Show when={props.frame.phase === "timed_out" && props.frame.canContinue && allowed()}>
        <div class="mt-2 flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={!props.frame.canRetry}
            onClick={() => props.resolve(props.frame.attempt, "retry")}
          >
            {tr("Retry")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="primary"
            onClick={() => props.resolve(props.frame.attempt, "continue")}
          >
            {tr("Continue with available tools")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={props.cancel}>
            {tr("Cancel")}
          </Button>
        </div>
      </Show>
    </section>
  );
}
