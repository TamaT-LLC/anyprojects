import {
  ALL_ENGINE_IDS,
  ALL_ROUTING_PRESETS,
  type CircuitBreakerState,
  type EngineCircuitStatus,
  type EngineId,
  type Project,
  type ProjectRepository,
  previewProjectRoutingSlots,
  type ThreadWorktreeInfo,
  type Turn,
} from "@anyprojects/contracts";
import { createMemo, createSignal, For, Show } from "solid-js";
import type { ConnectionStatus } from "../ws-client.js";
import { ENGINE_META, TurnStatusPill } from "./EngineBadge.js";
import {
  circuitPillClass,
  formatCircuitStateLabel,
  formatRoutingCandidateLabel,
  handleRoutingPresetSelectChange,
  type ProjectSettingsUpdateInput,
  resolveEffectiveCircuitState,
} from "./inspector-helpers.js";
import type { ChangeRepository } from "./RepositoryControls.js";
import { RepositorySettings } from "./RepositorySettings.js";

export { RepositorySettings };

export function ProjectSettingsExtraFields(props: {
  readonly project: Project;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly canEditProjectSettings: boolean;
  readonly effectiveSetupScriptDraft: string;
  readonly serverSetupScript: string;
  readonly hasUnsavedSetupScript: boolean;
  readonly onUpdateProjectSettings: (input: ProjectSettingsUpdateInput) => void;
  readonly onSetupScriptInput: (value: string) => void;
  readonly onSaveProjectSettings: (ev: SubmitEvent) => void;
}) {
  const [routingPreviewOpen, setRoutingPreviewOpen] = createSignal(false);
  const routingSlotsPreview = createMemo(() => {
    if (!routingPreviewOpen()) return [];
    return previewProjectRoutingSlots({
      preset: props.project.routingPreset ?? "balanced",
      defaultWorkerEngine: props.project.defaultWorkerEngine,
      requireIndependentReview: props.project.requireIndependentReview !== false,
      engineCircuits: props.engineCircuits,
      ...(props.circuitNowMs !== undefined ? { nowMs: props.circuitNowMs } : {}),
    });
  });

  return (
    <>
      <div class="space-y-1.5 border-t border-zinc-800/80 pt-2">
        <div>
          <label for="project-routing-preset" class="block text-[10.5px] font-medium text-zinc-300">
            Engine selection for new workers
          </label>
          <p class="text-[10px] text-zinc-400">Existing conversations keep their current engine.</p>
        </div>
        <select
          id="project-routing-preset"
          aria-label="Routing Preset"
          value={props.project.routingPreset ?? "balanced"}
          disabled={!props.canEditProjectSettings}
          onChange={(ev) => {
            handleRoutingPresetSelectChange(
              ev.currentTarget,
              props.project.routingPreset,
              props.onUpdateProjectSettings,
            );
          }}
          class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
        >
          <For each={ALL_ROUTING_PRESETS}>
            {(preset) => (
              <option value={preset}>
                {preset === "balanced"
                  ? "Balanced"
                  : preset === "speed"
                    ? "Speed-First"
                    : "Quality-First"}
              </option>
            )}
          </For>
        </select>
      </div>
      <div class="space-y-0.5">
        <label class="flex items-center justify-between gap-2 text-[11.5px] text-zinc-200 select-none">
          <span>Require independent review</span>
          <input
            type="checkbox"
            aria-label="Require independent review"
            checked={props.project.requireIndependentReview !== false}
            disabled={!props.canEditProjectSettings}
            onChange={(ev) => {
              const nextValue = ev.currentTarget.checked;
              ev.currentTarget.checked = props.project.requireIndependentReview !== false;
              props.onUpdateProjectSettings({
                requireIndependentReview: nextValue,
              });
            }}
            class="rounded border-zinc-700 bg-zinc-950 accent-emerald-500"
          />
        </label>
        <p class="text-[10px] leading-snug text-zinc-400">
          Assign reviews to a different model family from the one that wrote the code.
        </p>
      </div>
      <details
        class="group rounded-lg border border-zinc-800/80 bg-zinc-950/70 p-2"
        data-routing-preview="true"
        onToggle={(ev) => setRoutingPreviewOpen(ev.currentTarget.open)}
      >
        <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
          <span class="flex items-center gap-1.5">
            <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
              ▸
            </span>
            <span>See which engine handles each task</span>
          </span>
          <span class="font-mono text-[10.5px] font-normal normal-case text-zinc-400">
            default: {props.project.defaultWorkerEngine}
          </span>
        </summary>
        <Show when={routingPreviewOpen()}>
          <div class="mt-2 space-y-1.5">
            <For each={routingSlotsPreview()}>
              {(entry) => (
                <div class="rounded border border-zinc-800/60 bg-zinc-900/50 px-2 py-1.5 space-y-1">
                  <div class="flex items-center justify-between gap-2 text-[11px]">
                    <span class="font-mono text-zinc-300">{entry.slot}</span>
                    <Show
                      when={entry.resolved}
                      fallback={<span class="font-mono text-rose-400">unavailable</span>}
                    >
                      {(resolved) => (
                        <span class="font-mono font-medium text-zinc-100">
                          {resolved().engine}
                          {resolved().effort ? ` · ${resolved().effort}` : ""}
                        </span>
                      )}
                    </Show>
                  </div>
                  <div class="text-[10.5px] text-zinc-300">{entry.selectionReason}</div>
                  <Show when={entry.fallbacks.length > 0}>
                    <div class="font-mono text-[10.5px] text-zinc-400">
                      next: {entry.fallbacks.map((f) => formatRoutingCandidateLabel(f)).join(" → ")}
                    </div>
                  </Show>
                  <Show when={entry.skipped.length > 0}>
                    <div class="font-mono text-[10.5px] text-amber-300/90">
                      skipped: {entry.skipped.map((s) => `${s.engine} (${s.reason})`).join(", ")}
                    </div>
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Show>
      </details>
      <details
        class="group rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-2"
        open={props.hasUnsavedSetupScript}
      >
        <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none text-[10.5px] font-medium text-zinc-300">
          <span class="flex items-center gap-1.5">
            <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
              ▸
            </span>
            <span>Worktree Setup Script</span>
          </span>
          <Show
            when={props.hasUnsavedSetupScript}
            fallback={
              <span class="font-mono text-[10px] text-zinc-400">
                {props.serverSetupScript.trim().length > 0 ? "Configured" : "None"}
              </span>
            }
          >
            <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">
              Unsaved
            </span>
          </Show>
        </summary>
        <form onSubmit={props.onSaveProjectSettings} class="mt-2 space-y-1.5">
          <div class="flex items-start gap-1.5">
            <textarea
              id="project-worktree-setup-script"
              rows={2}
              aria-label="Worktree Setup Script"
              placeholder="e.g. cp .env.example .env && pnpm install --offline"
              value={props.effectiveSetupScriptDraft}
              disabled={!props.canEditProjectSettings}
              onInput={(ev) => props.onSetupScriptInput(ev.currentTarget.value)}
              class="min-w-0 flex-1 resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-400 outline-none focus:border-sky-500 disabled:opacity-50"
            />
            <button
              type="submit"
              disabled={!props.canEditProjectSettings}
              class="shrink-0 rounded-md border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
            >
              Save
            </button>
          </div>
        </form>
      </details>
    </>
  );
}

export function SettingsTelemetrySections(props: {
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly inboxPendingCount: number;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly activeTurn: Turn | undefined;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly onReconnect: () => void;
}) {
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

  const hasUnhealthyCircuit = createMemo(() =>
    ALL_ENGINE_IDS.some(
      (engineId) =>
        resolveEffectiveCircuitState(props.engineCircuits[engineId], props.circuitNowMs) !==
        "closed",
    ),
  );

  return (
    <>
      {/* Connection & Turn Telemetry (compact when connected & idle/completed, auto-expanded when active/abnormal) */}
      <section class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3 space-y-2">
        <details
          class="group"
          open={
            props.connectionStatus !== "connected" ||
            props.activeTurn?.status === "requested" ||
            props.activeTurn?.status === "dispatched" ||
            props.activeTurn?.status === "streaming" ||
            props.activeTurn?.status === "failed" ||
            props.activeTurn?.status === "interrupted"
          }
        >
          <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                ▸
              </span>
              <span>Connection details</span>
            </span>
            <span
              class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] uppercase ${statusBadgeClass()}`}
            >
              {props.connectionStatus}
              {props.connectionStatus === "reconnecting" && props.reconnectAttempt > 0
                ? ` #${props.reconnectAttempt}`
                : ""}
            </span>
          </summary>

          <div class="mt-2.5 space-y-1 font-mono text-[11px]">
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
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">inbox pending</span>
              <span class={props.inboxPendingCount > 0 ? "text-amber-300" : "text-zinc-300"}>
                {props.inboxPendingCount}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">autonomous</span>
              <span class={props.autonomousPaused ? "text-amber-300" : "text-zinc-300"}>
                {props.autonomousPaused
                  ? `paused (${props.autonomousTurnsSinceUser})`
                  : `${props.autonomousTurnsSinceUser} turns`}
              </span>
            </div>
            <Show when={props.worktree}>
              {(wt) => (
                <div class="flex items-center justify-between gap-2 text-zinc-400">
                  <span class="text-zinc-500">worktree</span>
                  <span class="truncate text-emerald-300/90">
                    {wt().branchName ?? wt().worktreePath}
                  </span>
                </div>
              )}
            </Show>
          </div>

          <Show when={props.connectionStatus !== "connected"}>
            <button
              type="button"
              onClick={props.onReconnect}
              class="mt-2.5 w-full rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11.5px] font-medium text-zinc-200 hover:bg-zinc-700"
            >
              Reconnect Now
            </button>
          </Show>

          <Show when={props.activeTurn}>
            {(turn) => (
              <div class="mt-2.5 border-t border-zinc-800 pt-2.5 space-y-1.5">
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
        </details>
      </section>

      {/* Engine Circuit Breakers (compact when all closed, auto-expanded when unhealthy) */}
      <section
        aria-label="Engine Circuit Breakers"
        class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <details class="group" open={hasUnhealthyCircuit()}>
          <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                ▸
              </span>
              <span>Engine availability</span>
            </span>
            <span
              class={`font-mono text-[10.5px] ${
                hasUnhealthyCircuit() ? "text-amber-300" : "text-emerald-300/90"
              }`}
            >
              {hasUnhealthyCircuit() ? "Some limited" : "All available"}
            </span>
          </summary>
          <div class="mt-2 grid gap-1.5">
            <For each={ALL_ENGINE_IDS}>
              {(engineId) => {
                const circuit = () => props.engineCircuits[engineId];
                const circuitState = (): CircuitBreakerState =>
                  resolveEffectiveCircuitState(circuit(), props.circuitNowMs);
                return (
                  <div
                    data-circuit-engine={engineId}
                    data-circuit-state={circuitState()}
                    class="flex items-center justify-between gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-2 py-1.5"
                  >
                    <span class="truncate text-xs text-zinc-300">
                      {ENGINE_META[engineId].label}
                    </span>
                    <span
                      title={circuit()?.lastError ?? formatCircuitStateLabel(circuitState())}
                      class={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${circuitPillClass(
                        circuitState(),
                      )}`}
                    >
                      {circuitState() === "closed"
                        ? "Available"
                        : circuitState() === "open"
                          ? "Limited"
                          : "Retry"}
                    </span>
                  </div>
                );
              }}
            </For>
          </div>
        </details>
      </section>
    </>
  );
}

export interface RepositorySettingsPanelProps {
  readonly projectId: string;
  readonly repositories: readonly ProjectRepository[];
  readonly editable: boolean;
  readonly onChange: ChangeRepository;
}
