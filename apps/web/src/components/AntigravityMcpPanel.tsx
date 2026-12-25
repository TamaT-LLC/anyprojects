import { MAX_INHERITED_MCP_SERVERS } from "@anyprojects/contracts";
import { createSignal, For, onMount, Show } from "solid-js";
import { type TranslationKey, t as tr } from "../i18n/index.js";
import type { WorkspaceWsClient } from "../ws-client.js";

const labels = {
  missing: "Missing",
  empty_zero_bytes: "Empty (0 bytes)",
  managed: "Managed by AnyProjects",
  custom: "Custom (protected)",
  invalid: "Invalid",
  available: "Available",
} satisfies Record<string, TranslationKey>;
export function AntigravityMcpPanel(props: { api: WorkspaceWsClient["antigravityMcp"] }) {
  const api = props.api;
  onMount(() => api.request());
  const button =
    "rounded-md border border-zinc-700 px-2 py-1.5 hover:bg-zinc-800 disabled:opacity-50";
  return (
    <section
      aria-label="Antigravity MCP"
      class="space-y-3 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-200"
    >
      <div class="flex items-center justify-between">
        <strong>Antigravity MCP</strong>
        <button type="button" class={button} onClick={() => api.request()}>
          {tr("Refresh")}
        </button>
      </div>
      <Show when={api.error()}>
        {(error) => (
          <p role="alert">
            {error() === "limit"
              ? tr("Select up to {p0} MCP servers.", { p0: MAX_INHERITED_MCP_SERVERS })
              : tr("Could not access MCP settings.")}
          </p>
        )}
      </Show>
      <Show keyed when={api.response()} fallback={!api.error() && <p>{tr("Loading…")}</p>}>
        {(response) => {
          const status = response.status;
          const [managed, setManaged] = createSignal(status.mode === "managed_profile");
          const [selected, setSelected] = createSignal(status.inheritedServerNames);
          return (
            <Show
              when={!response.error}
              fallback={<p role="alert">{tr("Could not access MCP settings.")}</p>}
            >
              <p class="text-zinc-400">
                {tr("Reads the connected host’s own configuration.")}
                <br />
                <code class="wrap-anywhere">~/.gemini/config/mcp_config.json</code> ·{" "}
                {tr(labels[status.sourceState])}
              </p>
              <select
                aria-label={tr("Antigravity profile")}
                class="w-full rounded-md border border-zinc-700 bg-zinc-950 p-2"
                value={managed() ? "managed_profile" : "default_user"}
                onChange={(e) => setManaged(e.currentTarget.value === "managed_profile")}
              >
                <option value="default_user">{tr("Default user profile")}</option>
                <option value="managed_profile">
                  {tr("AnyProjects managed Antigravity profile")}
                </option>
              </select>
              <div class="flex flex-wrap items-center gap-2">
                {tr("Profile configuration")}
                <span
                  class={`rounded-full px-2 py-1 ${status.customConfigProtected ? "bg-amber-500/15 text-amber-300" : "bg-zinc-800 text-zinc-200"}`}
                >
                  {tr(labels[status.profileState])}
                </span>
              </div>
              <Show when={status.customConfigProtected}>
                <p class="text-amber-300">
                  {tr("Protected configuration. AnyProjects will leave this file untouched.")}
                </p>
              </Show>
              <Show when={managed() && selected().length >= MAX_INHERITED_MCP_SERVERS}>
                <p class="text-amber-300">
                  {tr("Select up to {p0} MCP servers.", { p0: MAX_INHERITED_MCP_SERVERS })}
                </p>
              </Show>
              <div class="max-h-56 divide-y divide-zinc-800 overflow-auto">
                <For each={status.sourceServers}>
                  {(server) => (
                    <label class="flex items-center gap-2 py-2">
                      <input
                        type="checkbox"
                        disabled={
                          !managed() ||
                          status.customConfigProtected ||
                          server.reserved ||
                          (selected().length >= MAX_INHERITED_MCP_SERVERS &&
                            !selected().includes(server.name))
                        }
                        checked={managed() && selected().includes(server.name)}
                        onChange={(e) =>
                          setSelected(
                            e.currentTarget.checked
                              ? [...selected(), server.name]
                              : selected().filter((n) => n !== server.name),
                          )
                        }
                      />
                      <span class="min-w-0 flex-1 wrap-anywhere">
                        {server.name}
                        <Show when={server.reserved}>
                          <small class="block text-zinc-400">
                            {tr("Reserved · Managed per session")}
                          </small>
                        </Show>
                      </span>
                      <code class="rounded bg-zinc-800 px-1.5 py-0.5">{server.transport}</code>
                    </label>
                  )}
                </For>
              </div>
              <p class="text-zinc-400">{tr("Changes apply to new Antigravity sessions.")}</p>
              <div class="flex flex-wrap gap-2">
                <button
                  type="button"
                  class="rounded-md bg-zinc-100 px-3 py-1.5 font-medium text-zinc-950 disabled:opacity-40"
                  disabled={
                    managed()
                      ? selected().length > MAX_INHERITED_MCP_SERVERS ||
                        status.customConfigProtected ||
                        status.sourceState !== "available"
                      : !status.canUnlink
                  }
                  onClick={() =>
                    api.request({
                      mode: managed() ? "managed_profile" : "default_user",
                      inheritedServerNames: managed() ? selected() : [],
                    })
                  }
                >
                  {tr("Save & Apply")}
                </button>
                <Show when={status.canUnlink}>
                  <button
                    type="button"
                    class={button}
                    onClick={() =>
                      api.request({
                        mode: "default_user",
                        inheritedServerNames: [],
                        action: "unlink",
                      })
                    }
                  >
                    {tr("Unlink / Revert")}
                  </button>
                </Show>
              </div>
            </Show>
          );
        }}
      </Show>
    </section>
  );
}
