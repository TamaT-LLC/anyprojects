import { MAX_INHERITED_MCP_SERVERS } from "@anyprojects/contracts";
import { createSignal, For, onMount, Show } from "solid-js";
import { type TranslationKey, t as tr } from "../i18n/index.js";
import type { WorkspaceWsClient } from "../ws-client.js";
import { Badge, Button, Card, FieldLabel, Input, Notice, Select } from "./ui/index.js";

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

  return (
    <section aria-label="Antigravity MCP">
      <Card padding="sm">
        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <strong>Antigravity MCP</strong>
            <Button size="sm" type="button" onClick={() => api.request()}>
              {tr("Refresh")}
            </Button>
          </div>
          <Show when={api.error()}>
            {(error) => (
              <Notice tone="danger" role="alert">
                {error() === "limit"
                  ? tr("Select up to {p0} MCP servers.", { p0: MAX_INHERITED_MCP_SERVERS })
                  : tr("Could not access MCP settings.")}
              </Notice>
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
                  fallback={
                    <Notice tone="danger" role="alert">
                      {tr("Could not access MCP settings.")}
                    </Notice>
                  }
                >
                  <p>
                    {tr("Reads the connected host’s own configuration.")}
                    <br />
                    <code>~/.gemini/config/mcp_config.json</code> · {tr(labels[status.sourceState])}
                  </p>
                  <Select
                    aria-label={tr("Antigravity profile")}
                    class="w-full"
                    value={managed() ? "managed_profile" : "default_user"}
                    onChange={(e) => setManaged(e.currentTarget.value === "managed_profile")}
                  >
                    <option value="default_user">{tr("Default user profile")}</option>
                    <option value="managed_profile">
                      {tr("AnyProjects managed Antigravity profile")}
                    </option>
                  </Select>
                  <div class="flex flex-wrap items-center gap-2">
                    {tr("Profile configuration")}
                    <Badge tone={status.customConfigProtected ? "privileged" : "neutral"}>
                      {tr(labels[status.profileState])}
                    </Badge>
                  </div>
                  <Show when={status.customConfigProtected}>
                    <Notice tone="caution">
                      {tr("Protected configuration. AnyProjects will leave this file untouched.")}
                    </Notice>
                  </Show>
                  <Show when={managed() && selected().length >= MAX_INHERITED_MCP_SERVERS}>
                    <Notice tone="caution">
                      {tr("Select up to {p0} MCP servers.", { p0: MAX_INHERITED_MCP_SERVERS })}
                    </Notice>
                  </Show>
                  <div class="max-h-56 overflow-auto">
                    <For each={status.sourceServers}>
                      {(server) => (
                        <FieldLabel class="flex items-center gap-2 py-2">
                          <Input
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
                          <span class="min-w-0 flex-1">
                            {server.name}
                            <Show when={server.reserved}>
                              <small class="block">{tr("Reserved · Managed per session")}</small>
                            </Show>
                          </span>
                          <code class="px-1.5 py-0.5">{server.transport}</code>
                        </FieldLabel>
                      )}
                    </For>
                  </div>
                  <p>{tr("Changes apply to new Antigravity sessions.")}</p>
                  <div class="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      type="button"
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
                    </Button>
                    <Show when={status.canUnlink}>
                      <Button
                        size="sm"
                        type="button"
                        onClick={() =>
                          api.request({
                            mode: "default_user",
                            inheritedServerNames: [],
                            action: "unlink",
                          })
                        }
                      >
                        {tr("Unlink / Revert")}
                      </Button>
                    </Show>
                  </div>
                </Show>
              );
            }}
          </Show>
        </div>
      </Card>
    </section>
  );
}
