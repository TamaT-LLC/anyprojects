import type { DesktopUpdateStatus } from "@anyprojects/contracts";
import {
  ALL_ENGINE_IDS,
  ALL_PERMISSION_MODES,
  ALL_ROUTING_PRESETS,
  ALL_ROUTING_SLOTS,
  BUILTIN_EXECUTION_PROFILES,
  type CircuitBreakerState,
  DEFAULT_MAX_AUTONOMOUS_TURNS,
  DEFAULT_TEST_FILE_GLOBS,
  DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
  DEFAULT_VERIFICATION_NETWORK_MODE,
  DEFAULT_VERIFICATION_SURFACE_GLOBS,
  type EngineCircuitStatus,
  type EngineId,
  type EngineUsageSnapshot,
  isAutonomousTurnLimitEnabled,
  isPermissionMode,
  isValidAutonomousTurnLimit,
  MAX_AUTONOMOUS_TURNS_LIMIT,
  MAX_VERIFICATION_COMMAND_TIMEOUT_MS,
  type MaxRepairAttempts,
  MIN_FINITE_MAX_AUTONOMOUS_TURNS,
  type Project,
  type ProjectRepository,
  previewProjectRoutingSlots,
  type RepositoryVerificationSpec,
  resolveProjectPermissionMode,
  resolveProjectRepairSettings,
  resolveSlotPin,
  type ThreadWorktreeInfo,
  type Turn,
  type VerificationCommandSpec,
  type VerificationCommandStage,
  type VerificationNetworkMode,
} from "@anyprojects/contracts";
import { Shield } from "lucide";
import { createEffect, createMemo, createSignal, For, Index, on, Show, untrack } from "solid-js";
import { getUpdateBridge } from "../desktop-bridge.js";
import { manualUpdateGuidance, updateErrorText } from "../desktop-update.js";
import { t as tr } from "../i18n/index.js";
import type { ModelHistory } from "../model-options.js";
import type { ConnectionStatus, WorkspaceWsClient } from "../ws-client.js";
import { AntigravityMcpPanel } from "./AntigravityMcpPanel.js";
import { EngineAuthBadge } from "./EngineAuth.js";
import { ENGINE_META, TurnStatusPill } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import {
  circuitPillClass,
  formatCircuitStateLabel,
  formatRoutingCandidateLabel,
  formatRoutingSelectionReason,
  formatSkippedRouteCandidate,
  handleRoutingPresetSelectChange,
  type ProjectSettingsUpdateInput,
  permissionModeDescriptions,
  permissionModeLabels,
  resolveEffectiveCircuitState,
  type UpdateVerificationSpecInput,
} from "./inspector-helpers.js";
import { type ChangeRepository, repositoryName } from "./RepositoryControls.js";
import { RepositorySettings } from "./RepositorySettings.js";
import { RoutingScoreboard } from "./RoutingScoreboard.js";
import { createSlotModelCatalog, formatSlotRoute, SlotRouteEditor } from "./SlotRouteEditor.js";

export { RepositorySettings };

export interface EditableVerificationCommand {
  readonly id: string;
  readonly label: string;
  readonly executable: string;
  readonly args: readonly string[];
  readonly networkMode: VerificationNetworkMode;
  readonly stages: readonly VerificationCommandStage[];
  readonly timeoutMs: number;
  readonly envAllowlist?: readonly string[];
}

export function toEditableCommand(cmd: VerificationCommandSpec): EditableVerificationCommand {
  return {
    id: cmd.id,
    label: cmd.label,
    executable: cmd.executable,
    args: [...cmd.args],
    networkMode: cmd.networkMode ?? DEFAULT_VERIFICATION_NETWORK_MODE,
    stages: cmd.stages && cmd.stages.length > 0 ? [...cmd.stages] : ["implement"],
    timeoutMs: cmd.timeoutMs ?? DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
    ...(cmd.envAllowlist !== undefined ? { envAllowlist: [...cmd.envAllowlist] } : {}),
  };
}

export function nextVerificationCommandId(
  existing: readonly Pick<EditableVerificationCommand, "id">[],
): string {
  const used = new Set(existing.map((item) => item.id));
  let seq = existing.length + 1;
  while (used.has(`cmd-${seq}`)) {
    seq += 1;
  }
  return `cmd-${seq}`;
}

export function toVerificationCommandSpec(
  cmd: EditableVerificationCommand,
  index: number,
  usedIds?: Set<string>,
): VerificationCommandSpec | null {
  const executable = cmd.executable.trim();
  if (!executable) {
    return null;
  }
  const label = cmd.label.trim() || executable;
  const idBase = label
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const candidateBase = cmd.id.trim() || `${idBase || "verify"}-${index + 1}`;
  let id = candidateBase;
  if (usedIds) {
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${candidateBase}-${suffix}`;
      suffix += 1;
    }
    usedIds.add(id);
  }
  const args = [...cmd.args];
  const stages: readonly VerificationCommandStage[] =
    cmd.stages.length > 0 ? cmd.stages : ["implement"];
  const timeoutMs =
    Number.isFinite(cmd.timeoutMs) && cmd.timeoutMs > 0
      ? Math.min(Math.round(cmd.timeoutMs), MAX_VERIFICATION_COMMAND_TIMEOUT_MS)
      : DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS;
  return {
    id,
    label,
    executable,
    args,
    networkMode: cmd.networkMode,
    stages,
    timeoutMs,
    ...(cmd.envAllowlist !== undefined ? { envAllowlist: [...cmd.envAllowlist] } : {}),
  };
}

function parseGlobLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function RepositoryVerificationCommandsEditor(props: {
  readonly repositories: readonly ProjectRepository[];
  readonly verificationSpecs: Readonly<Record<string, RepositoryVerificationSpec>>;
  readonly editable: boolean;
  readonly onOpenFormalVerification?: (() => void) | undefined;
  readonly onUpdateVerificationSpec: (input: UpdateVerificationSpecInput) => void;
}) {
  const [selectedRepoId, setSelectedRepoId] = createSignal<string>("");
  const activeRepo = createMemo(() => {
    const chosen = selectedRepoId();
    return (
      props.repositories.find((r) => r.id === chosen) ??
      props.repositories.find((r) => r.isPrimary) ??
      props.repositories[0]
    );
  });
  const activeSpec = createMemo(() => {
    const repo = activeRepo();
    return repo ? props.verificationSpecs[repo.id] : undefined;
  });

  const [commands, setCommands] = createSignal<readonly EditableVerificationCommand[]>([]);
  const [surfaceGlobsText, setSurfaceGlobsText] = createSignal<string>(
    DEFAULT_VERIFICATION_SURFACE_GLOBS.join("\n"),
  );
  const [testGlobsText, setTestGlobsText] = createSignal<string>(
    DEFAULT_TEST_FILE_GLOBS.join("\n"),
  );
  const [dirty, setDirty] = createSignal(false);

  createEffect(
    on(
      () => [activeRepo()?.id, activeSpec()?.specHash, activeSpec()?.updatedAt] as const,
      ([repoId]) => {
        if (!repoId) {
          setCommands([]);
          setDirty(false);
          return;
        }
        const spec = props.verificationSpecs[repoId];
        setCommands((spec?.commands ?? []).map(toEditableCommand));
        setSurfaceGlobsText((spec?.surfaceGlobs ?? DEFAULT_VERIFICATION_SURFACE_GLOBS).join("\n"));
        setTestGlobsText((spec?.testGlobs ?? DEFAULT_TEST_FILE_GLOBS).join("\n"));
        setDirty(false);
      },
    ),
  );

  const updateCommandAt = (index: number, patch: Partial<EditableVerificationCommand>): void => {
    setDirty(true);
    setCommands((prev) => prev.map((item, idx) => (idx === index ? { ...item, ...patch } : item)));
  };

  const toggleStageAt = (index: number, stage: VerificationCommandStage): void => {
    const current = commands()[index];
    if (!current) return;
    const hasStage = current.stages.includes(stage);
    const nextStages = hasStage
      ? current.stages.filter((s) => s !== stage)
      : [...current.stages, stage];
    if (nextStages.length === 0) return;
    updateCommandAt(index, { stages: nextStages });
  };

  const updateCommandArgAt = (index: number, argIndex: number, value: string): void => {
    setDirty(true);
    setCommands((prev) =>
      prev.map((item, idx) =>
        idx === index
          ? { ...item, args: item.args.map((a, i) => (i === argIndex ? value : a)) }
          : item,
      ),
    );
  };

  const addCommandArgAt = (index: number): void => {
    setDirty(true);
    setCommands((prev) =>
      prev.map((item, idx) => (idx === index ? { ...item, args: [...item.args, ""] } : item)),
    );
  };

  const removeCommandArgAt = (index: number, argIndex: number): void => {
    setDirty(true);
    setCommands((prev) =>
      prev.map((item, idx) =>
        idx === index ? { ...item, args: item.args.filter((_, i) => i !== argIndex) } : item,
      ),
    );
  };

  const addCommand = (): void => {
    setDirty(true);
    setCommands((prev) => [
      ...prev,
      {
        id: nextVerificationCommandId(prev),
        label: "",
        executable: "",
        args: [],
        networkMode: DEFAULT_VERIFICATION_NETWORK_MODE,
        stages: ["implement"],
        timeoutMs: DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
      },
    ]);
  };

  const removeCommandAt = (index: number): void => {
    setDirty(true);
    setCommands((prev) => prev.filter((_, idx) => idx !== index));
  };

  const handleSave = (ev: SubmitEvent): void => {
    ev.preventDefault();
    const repo = activeRepo();
    if (!repo || !props.editable) {
      return;
    }
    const specs: VerificationCommandSpec[] = [];
    const usedIds = new Set<string>();
    const list = commands();
    for (let i = 0; i < list.length; i += 1) {
      const cmd = list[i];
      if (!cmd) continue;
      const normalized = toVerificationCommandSpec(cmd, i, usedIds);
      if (normalized) {
        specs.push(normalized);
      }
    }
    const surfaceGlobs = parseGlobLines(surfaceGlobsText());
    const testGlobs = parseGlobLines(testGlobsText());
    props.onUpdateVerificationSpec({
      repoId: repo.id,
      commands: specs,
      surfaceGlobs:
        surfaceGlobs.length > 0 ? surfaceGlobs : [...DEFAULT_VERIFICATION_SURFACE_GLOBS],
      testGlobs: testGlobs.length > 0 ? testGlobs : [...DEFAULT_TEST_FILE_GLOBS],
    });
    setDirty(false);
  };

  return (
    <section
      aria-label={tr("Verification Commands")}
      data-verification-spec-editor={activeRepo()?.id ?? ""}
      class="space-y-2 border-t border-zinc-800/80 pt-2.5"
    >
      <div class="flex items-center justify-between gap-2">
        <div>
          <h4 class="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
            {tr("Verification Commands")}
          </h4>
          <p class="text-[10px] text-zinc-400">
            {tr("Independent checks run in an OS sandbox before merging or opening PRs.")}
          </p>
          <Show when={props.onOpenFormalVerification}>
            {(open) => (
              <button
                type="button"
                class="py-1 text-xs text-sky-300 hover:underline"
                data-settings-open-verify=""
                onClick={open()}
              >
                {tr("Open Verify guide →")}
              </button>
            )}
          </Show>
        </div>
        <Show when={dirty()}>
          <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
            {tr("Unsaved")}
          </span>
        </Show>
      </div>

      <Show
        when={props.repositories.length > 0}
        fallback={
          <p class="text-[10.5px] text-zinc-400">
            {tr("Connect a Git repository to configure verification commands.")}
          </p>
        }
      >
        <Show when={props.repositories.length > 1}>
          <select
            aria-label={tr("Verification Repository")}
            value={activeRepo()?.id ?? ""}
            onChange={(ev) => setSelectedRepoId(ev.currentTarget.value)}
            class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500"
          >
            <For each={props.repositories}>
              {(repo) => (
                <option value={repo.id}>{repositoryName(repo, props.repositories)}</option>
              )}
            </For>
          </select>
        </Show>

        <form onSubmit={handleSave} class="space-y-2">
          <Index each={commands()}>
            {(cmd, index) => (
              <div
                data-verification-command-row={index}
                class="space-y-1.5 rounded-lg border border-zinc-800 bg-zinc-950/70 p-2"
              >
                <div class="flex items-center justify-between gap-1.5">
                  <input
                    type="text"
                    aria-label={tr("Command Label")}
                    placeholder={tr("Label (e.g. Typecheck)")}
                    value={cmd().label}
                    disabled={!props.editable}
                    onInput={(ev) => updateCommandAt(index, { label: ev.currentTarget.value })}
                    class="min-w-0 flex-1 rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                  />
                  <button
                    type="button"
                    aria-label={tr("Remove Verification Command")}
                    disabled={!props.editable}
                    onClick={() => removeCommandAt(index)}
                    class="shrink-0 rounded border border-zinc-700/70 px-1.5 py-0.5 text-[10px] text-zinc-400 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                  >
                    {tr("Remove")}
                  </button>
                </div>
                <div class="space-y-1.5">
                  <input
                    type="text"
                    aria-label={tr("Command Executable")}
                    placeholder={tr("Executable (e.g. pnpm)")}
                    value={cmd().executable}
                    disabled={!props.editable}
                    onInput={(ev) => updateCommandAt(index, { executable: ev.currentTarget.value })}
                    class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                  />
                  <fieldset aria-label={tr("Command Args")} class="m-0 space-y-1 border-0 p-0">
                    <div class="flex items-center justify-between text-[10px] text-zinc-400">
                      <span>{tr("Arguments")}</span>
                      <button
                        type="button"
                        aria-label={tr("Add Command Arg")}
                        disabled={!props.editable}
                        onClick={() => addCommandArgAt(index)}
                        class="rounded border border-zinc-700/70 px-1.5 py-0.5 text-[9.5px] text-zinc-300 hover:border-sky-500/50 hover:text-sky-200 disabled:opacity-50"
                      >
                        {tr("+ Arg")}
                      </button>
                    </div>
                    <Index each={cmd().args}>
                      {(arg, argIndex) => (
                        <div class="flex items-start gap-1">
                          <textarea
                            rows={1}
                            aria-label={tr("Command Arg {p0}", { p0: argIndex + 1 })}
                            placeholder={tr("Arg {p0}", { p0: argIndex + 1 })}
                            value={arg()}
                            disabled={!props.editable}
                            onInput={(ev) =>
                              updateCommandArgAt(index, argIndex, ev.currentTarget.value)
                            }
                            class="min-w-0 flex-1 resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 placeholder-zinc-500 outline-none focus:border-sky-500 disabled:opacity-50"
                          />
                          <button
                            type="button"
                            aria-label={tr("Remove Command Arg {p0}", { p0: argIndex + 1 })}
                            disabled={!props.editable}
                            onClick={() => removeCommandArgAt(index, argIndex)}
                            class="shrink-0 rounded border border-zinc-700/70 px-1.5 py-1 text-[10px] text-zinc-400 hover:border-rose-500/40 hover:text-rose-300 disabled:opacity-50"
                          >
                            ×
                          </button>
                        </div>
                      )}
                    </Index>
                  </fieldset>
                </div>
                <div class="grid grid-cols-2 gap-1.5">
                  <label class="space-y-0.5 text-[10px] text-zinc-400">
                    <span>{tr("Network mode")}</span>
                    <select
                      aria-label={tr("Network Mode")}
                      value={cmd().networkMode}
                      disabled={!props.editable}
                      onChange={(ev) =>
                        updateCommandAt(index, {
                          networkMode: ev.currentTarget.value as VerificationNetworkMode,
                        })
                      }
                      class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 font-mono text-[10.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                    >
                      <option value="loopback">{tr("loopback (default)")}</option>
                      <option value="none">{tr("none (offline)")}</option>
                      <option value="full">{tr("full (requires approval)")}</option>
                    </select>
                  </label>
                  <label class="space-y-0.5 text-[10px] text-zinc-400">
                    <span>{tr("Timeout (ms)")}</span>
                    <input
                      type="number"
                      min={1000}
                      max={MAX_VERIFICATION_COMMAND_TIMEOUT_MS}
                      step={1000}
                      aria-label={tr("Timeout (ms)")}
                      value={cmd().timeoutMs}
                      disabled={!props.editable}
                      onInput={(ev) => {
                        const parsed = Number.parseInt(ev.currentTarget.value, 10);
                        if (Number.isFinite(parsed)) {
                          updateCommandAt(index, { timeoutMs: parsed });
                        }
                      }}
                      class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-1.5 py-1 font-mono text-[10.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                    />
                  </label>
                </div>
                <div class="flex items-center gap-3 text-[10.5px] text-zinc-300">
                  <span class="text-zinc-500">{tr("Stages:")}</span>
                  <label class="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      aria-label={tr("Stage contract")}
                      checked={cmd().stages.includes("contract")}
                      disabled={!props.editable}
                      onChange={() => toggleStageAt(index, "contract")}
                      class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
                    />
                    <span>{tr("contract")}</span>
                  </label>
                  <label class="inline-flex items-center gap-1">
                    <input
                      type="checkbox"
                      aria-label={tr("Stage implement")}
                      checked={cmd().stages.includes("implement")}
                      disabled={!props.editable}
                      onChange={() => toggleStageAt(index, "implement")}
                      class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
                    />
                    <span>{tr("implement")}</span>
                  </label>
                </div>
              </div>
            )}
          </Index>

          <details class="rounded-lg border border-zinc-800/80 bg-zinc-950/60 p-2">
            <summary class="cursor-pointer select-none text-[10.5px] font-medium text-zinc-300">
              {tr("Surface & Test Globs")}
            </summary>
            <div class="mt-2 space-y-2">
              <label class="block space-y-0.5 text-[10px] text-zinc-400">
                <span>{tr("Verification Surface Globs (one per line)")}</span>
                <textarea
                  rows={3}
                  aria-label={tr("Verification Surface Globs")}
                  value={surfaceGlobsText()}
                  disabled={!props.editable}
                  onInput={(ev) => {
                    setDirty(true);
                    setSurfaceGlobsText(ev.currentTarget.value);
                  }}
                  class="w-full resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[10.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                />
              </label>
              <label class="block space-y-0.5 text-[10px] text-zinc-400">
                <span>{tr("Test File Globs (one per line)")}</span>
                <textarea
                  rows={3}
                  aria-label={tr("Test File Globs")}
                  value={testGlobsText()}
                  disabled={!props.editable}
                  onInput={(ev) => {
                    setDirty(true);
                    setTestGlobsText(ev.currentTarget.value);
                  }}
                  class="w-full resize-y rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[10.5px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
                />
              </label>
            </div>
          </details>

          <div class="flex items-center justify-between gap-2">
            <button
              type="button"
              data-add-verification-command="true"
              disabled={!props.editable}
              onClick={addCommand}
              class="rounded border border-zinc-700 bg-zinc-900 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
            >
              {tr("+ Add command")}
            </button>
            <button
              type="submit"
              data-save-verification-spec="true"
              disabled={!props.editable}
              class="rounded-md bg-sky-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-sky-500 disabled:opacity-50"
            >
              {tr("Save Verification")}
            </button>
          </div>
        </form>
      </Show>
    </section>
  );
}

export function ProjectSettingsExtraFields(props: {
  readonly project: Project;
  readonly repositories?: readonly ProjectRepository[] | undefined;
  readonly verificationSpecs?: Readonly<Record<string, RepositoryVerificationSpec>> | undefined;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly canEditProjectSettings: boolean;
  readonly modelHistory?: ModelHistory | undefined;
  readonly connected?: boolean | undefined;
  readonly visible?: boolean | undefined;
  readonly requestRoutingOutcomes?: WorkspaceWsClient["requestRoutingOutcomes"] | undefined;
  readonly canEditVerificationSpec?: boolean | undefined;
  readonly effectiveSetupScriptDraft: string;
  readonly serverSetupScript: string;
  readonly hasUnsavedSetupScript: boolean;
  readonly onUpdateProjectSettings: (input: ProjectSettingsUpdateInput) => void;
  readonly onOpenFormalVerification?: (() => void) | undefined;
  readonly onUpdateVerificationSpec?: ((input: UpdateVerificationSpecInput) => void) | undefined;
  readonly onSetupScriptInput: (value: string) => void;
  readonly onSaveProjectSettings: (ev: SubmitEvent) => void;
}) {
  const savedLimit = () => props.project.maxAutonomousTurns;
  const [custom, setCustom] = createSignal(isAutonomousTurnLimitEnabled(savedLimit()));
  const [draft, setDraft] = createSignal(String(savedLimit() || 20));
  createEffect(
    on([() => props.project.id, savedLimit], () => {
      setCustom(isAutonomousTurnLimitEnabled(savedLimit()));
      setDraft(String(savedLimit() || 20));
    }),
  );
  const nextLimit = () => (custom() ? Number(draft()) : DEFAULT_MAX_AUTONOMOUS_TURNS);
  const valid = () =>
    !custom() ||
    (isAutonomousTurnLimitEnabled(nextLimit()) && isValidAutonomousTurnLimit(nextLimit()));
  const canSave = () => props.canEditProjectSettings && valid() && nextLimit() !== savedLimit();
  const permissionMode = () => resolveProjectPermissionMode(props.project);
  const repairSettings = () => resolveProjectRepairSettings(props.project);
  const [routingPreviewOpen, setRoutingPreviewOpen] = createSignal(false);
  const slotModels = createSlotModelCatalog(() => props.modelHistory);
  const modelsConnected = () => props.modelHistory?.connected === true;
  const approvedSlotOverrides = createMemo(() =>
    ALL_ROUTING_SLOTS.flatMap((slot) => {
      const route = props.project.slotRouteOverrides?.[slot];
      const profileId = route ? route.profileId : props.project.slotProfileOverrides?.[slot];
      const profile = route ?? (profileId ? BUILTIN_EXECUTION_PROFILES[profileId] : undefined);
      const detail = profile ? formatSlotRoute(profile) : null;
      const label = profileId ?? detail;
      return label
        ? [
            {
              slot,
              label,
              detail: profileId ? detail : null,
              strict: route?.onUnavailable === "strict",
              clear: route
                ? { slotRouteOverrides: { [slot]: null } }
                : { slotProfileOverrides: { [slot]: null } },
            },
          ]
        : [];
    }),
  );
  // 固定したモデルが現在の一覧にあるかをプレビューへ反映する。
  createEffect(() => {
    if (!routingPreviewOpen() || !modelsConnected()) return;
    for (const slot of ALL_ROUTING_SLOTS) {
      const pin = resolveSlotPin(slot, props.project);
      if (pin?.profile.model && !untrack(slotModels.catalog)[pin.profile.engine])
        untrack(() => slotModels.load(pin.profile.engine));
    }
  });
  const routingSlotsPreview = createMemo(() => {
    if (!routingPreviewOpen()) return [];
    return previewProjectRoutingSlots({
      preset: props.project.routingPreset ?? "balanced",
      defaultWorkerEngine: props.project.defaultWorkerEngine,
      requireIndependentReview: props.project.requireIndependentReview !== false,
      ...(props.project.slotProfileOverrides !== undefined
        ? { slotProfileOverrides: props.project.slotProfileOverrides }
        : {}),
      ...(props.project.slotRouteOverrides !== undefined
        ? { slotRouteOverrides: props.project.slotRouteOverrides }
        : {}),
      advertisedModels: slotModels.advertised(),
      engineCircuits: props.engineCircuits,
      ...(props.circuitNowMs !== undefined ? { nowMs: props.circuitNowMs } : {}),
    });
  });

  return (
    <>
      <div class="space-y-1.5 border-t border-zinc-800/80 pt-2 text-[11px] text-zinc-300">
        <label for="project-turn-limit" class="block font-medium">
          {tr("Autonomous turn limit")}
        </label>
        <div class="flex flex-wrap items-center gap-2">
          <select
            id="project-turn-limit"
            class="min-w-0 max-w-full flex-1 rounded border border-zinc-700 bg-zinc-950 px-2 py-1.5 disabled:opacity-50"
            disabled={!props.canEditProjectSettings}
            value={custom() ? "custom" : "0"}
            onChange={(ev) => setCustom(ev.currentTarget.value === "custom")}
          >
            <option value="0">{tr("Unlimited (Default)")}</option>
            <option value="custom">{tr("Custom limit")}</option>
          </select>
          <button
            type="button"
            id="save-turn-limit"
            class="rounded border border-zinc-700 bg-zinc-800 px-3 py-1.5 hover:bg-zinc-700 disabled:opacity-50"
            disabled={!canSave()}
            onClick={() => {
              if (canSave())
                props.onUpdateProjectSettings({
                  targetProjectId: props.project.id,
                  maxAutonomousTurns: nextLimit(),
                });
            }}
          >
            {tr("Save")}
          </button>
        </div>
        <Show when={custom()}>
          <div class="flex items-center gap-2">
            <input
              id="project-turn-count"
              type="number"
              min={MIN_FINITE_MAX_AUTONOMOUS_TURNS}
              max={MAX_AUTONOMOUS_TURNS_LIMIT}
              step="1"
              aria-label={tr("Autonomous turn limit")}
              aria-invalid={!valid()}
              aria-describedby="turn-count-help"
              class="w-16 shrink-0 rounded border border-zinc-700 bg-zinc-950 px-2 py-1 font-mono aria-invalid:border-amber-400 disabled:opacity-50"
              disabled={!props.canEditProjectSettings}
              value={draft()}
              onInput={(ev) => setDraft(ev.currentTarget.value)}
            />
            <span
              id="turn-count-help"
              aria-live="polite"
              class={valid() ? "text-zinc-400" : "text-amber-300"}
            >
              {valid() ? tr("1–100 turns") : tr("Enter a whole number from 1 to 100.")}
            </span>
          </div>
        </Show>
      </div>
      <div class="space-y-1.5 border-t border-zinc-800/80 pt-2">
        <label
          for="project-permission-mode"
          class="flex items-center gap-1.5 text-[10.5px] font-medium text-zinc-300"
        >
          <Icon name={Shield} size={14} />
          {tr("Default tool execution permissions")}
        </label>
        <select
          id="project-permission-mode"
          aria-label={tr("Default tool execution permissions")}
          aria-describedby="project-permission-mode-help"
          data-permission-mode-select="project"
          value={permissionMode()}
          disabled={!props.canEditProjectSettings}
          onChange={(ev) => {
            const next = ev.currentTarget.value;
            ev.currentTarget.value = permissionMode();
            if (props.canEditProjectSettings && isPermissionMode(next) && next !== permissionMode())
              props.onUpdateProjectSettings({ permissionMode: next });
          }}
          class="w-full rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
        >
          <For each={ALL_PERMISSION_MODES}>
            {(mode) => <option value={mode}>{permissionModeLabels[mode]}</option>}
          </For>
        </select>
        <p id="project-permission-mode-help" class="text-[10px] text-zinc-400">
          {permissionModeDescriptions[permissionMode()]}{" "}
          {tr(
            "The Coordinator stays read-only. Untrusted turns from external subscriptions still require approval for changes and external tools.",
          )}
        </p>
      </div>
      <div class="space-y-1.5 border-t border-zinc-800/80 pt-2">
        <div>
          <label for="project-routing-preset" class="block text-[10.5px] font-medium text-zinc-300">
            {tr("Engine selection for new workers")}
          </label>
          <p class="text-[10px] text-zinc-400">
            {tr("Existing conversations keep their current engine.")}
          </p>
        </div>
        <select
          id="project-routing-preset"
          aria-label={tr("Routing Preset")}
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
                  ? tr("Balanced")
                  : preset === "speed"
                    ? tr("Speed-First")
                    : tr("Quality-First")}
              </option>
            )}
          </For>
        </select>
      </div>
      <div class="space-y-0.5">
        <label class="flex items-center justify-between gap-2 text-[11.5px] text-zinc-200 select-none">
          <span>{tr("Require independent review")}</span>
          <input
            type="checkbox"
            aria-label={tr("Require independent review")}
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
          {tr("Assign reviews to a different model family from the one that wrote the code.")}
        </p>
      </div>
      <SlotRouteEditor
        project={props.project}
        editable={props.canEditProjectSettings}
        connected={modelsConnected()}
        models={slotModels}
        onUpdate={(slot, input) =>
          props.onUpdateProjectSettings({
            targetProjectId: props.project.id,
            slotRouteOverrides: { [slot]: input },
          })
        }
      />
      <Show when={approvedSlotOverrides().length > 0}>
        <section
          aria-label={tr("Approved Slot Profile Overrides")}
          data-slot-profile-overrides="true"
          class="space-y-1.5 rounded-lg border border-sky-500/30 bg-sky-950/20 p-2"
        >
          <div class="flex items-center justify-between gap-2">
            <span class="text-[10.5px] font-semibold uppercase tracking-wider text-sky-200">
              {tr("Approved Slot Overrides")}
            </span>
            <span class="font-mono text-[10px] text-sky-300/80">
              {approvedSlotOverrides().length} {tr("active")}
            </span>
          </div>
          <div class="space-y-1">
            <For each={approvedSlotOverrides()}>
              {(entry) => {
                return (
                  <div
                    data-slot-override-row={entry.slot}
                    class="flex items-center justify-between gap-2 rounded border border-zinc-800/80 bg-zinc-950/70 px-2 py-1 text-[11px]"
                  >
                    <div class="min-w-0">
                      <span class="font-mono font-semibold text-zinc-200">{entry.slot}</span>
                      <span class="mx-1.5 text-zinc-500">→</span>
                      <span class="font-mono text-sky-300">{entry.label}</span>
                      <Show when={entry.detail}>
                        <span class="ml-1.5 font-mono text-[10px] text-zinc-400">
                          ({entry.detail})
                        </span>
                      </Show>
                      <Show when={entry.strict}>
                        <span class="ml-1.5 text-[10px] text-amber-300">
                          {tr("Stops if unavailable")}
                        </span>
                      </Show>
                    </div>
                    <button
                      type="button"
                      data-clear-slot-override={entry.slot}
                      aria-label={tr("Clear {p0} override", { p0: entry.slot })}
                      disabled={!props.canEditProjectSettings}
                      onClick={() => props.onUpdateProjectSettings(entry.clear)}
                      class="shrink-0 rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[10px] font-medium text-zinc-200 hover:border-amber-500/50 hover:text-amber-200 disabled:opacity-50"
                    >
                      {tr("Clear")}
                    </button>
                  </div>
                );
              }}
            </For>
          </div>
        </section>
      </Show>
      <Show when={props.requestRoutingOutcomes}>
        {(request) => (
          <RoutingScoreboard
            projectId={props.project.id}
            connected={props.connected === true}
            visible={props.visible === true}
            request={request()}
          />
        )}
      </Show>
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
            <span>{tr("See which engine handles each task")}</span>
          </span>
          <span class="font-mono text-[10.5px] font-normal normal-case text-zinc-400">
            {tr("default:")} {props.project.defaultWorkerEngine}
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
                      fallback={<span class="font-mono text-rose-400">{tr("unavailable")}</span>}
                    >
                      {(resolved) => (
                        <span class="font-mono font-medium text-zinc-100">
                          {formatSlotRoute(resolved())}
                        </span>
                      )}
                    </Show>
                  </div>
                  <div class="text-[10.5px] text-zinc-300">
                    {formatRoutingSelectionReason(entry)}
                  </div>
                  <Show when={entry.fallbacks.length > 0}>
                    <div class="font-mono text-[10.5px] text-zinc-400">
                      {tr("next:")}{" "}
                      {entry.fallbacks.map((f) => formatRoutingCandidateLabel(f)).join(" → ")}
                    </div>
                  </Show>
                  <Show when={entry.skipped.length > 0}>
                    <div class="font-mono text-[10.5px] text-amber-300/90">
                      {tr("skipped:")} {entry.skipped.map(formatSkippedRouteCandidate).join(", ")}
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
            <span>{tr("Worktree Setup Script")}</span>
          </span>
          <Show
            when={props.hasUnsavedSetupScript}
            fallback={
              <span class="font-mono text-[10px] text-zinc-400">
                {props.serverSetupScript.trim().length > 0 ? tr("Configured") : tr("None")}
              </span>
            }
          >
            <span class="rounded-full bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-amber-300">
              {tr("Unsaved")}
            </span>
          </Show>
        </summary>
        <form onSubmit={props.onSaveProjectSettings} class="mt-2 space-y-1.5">
          <div class="flex items-start gap-1.5">
            <textarea
              id="project-worktree-setup-script"
              rows={2}
              aria-label={tr("Worktree Setup Script")}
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
              {tr("Save")}
            </button>
          </div>
        </form>
      </details>

      <Show when={props.onUpdateVerificationSpec}>
        {(onUpdateSpec) => (
          <RepositoryVerificationCommandsEditor
            repositories={props.repositories ?? []}
            verificationSpecs={props.verificationSpecs ?? {}}
            editable={props.canEditVerificationSpec ?? props.canEditProjectSettings}
            onUpdateVerificationSpec={onUpdateSpec()}
            onOpenFormalVerification={props.onOpenFormalVerification}
          />
        )}
      </Show>

      {/* Bounded Self-Healing (Auto-Repair) directly underneath Verification Commands */}
      <section
        aria-label={tr("Bounded Self-Healing")}
        data-auto-repair-settings="true"
        class="space-y-2 border-t border-zinc-800/80 pt-2.5"
      >
        <label class="flex items-center justify-between gap-2 text-[11.5px] text-zinc-200 select-none">
          <span>{tr("Bounded Self-Healing (Auto-Repair)")}</span>
          <input
            type="checkbox"
            aria-label={tr("Enable Bounded Auto-Repair")}
            checked={repairSettings().autoRepairEnabled}
            disabled={!props.canEditProjectSettings}
            onChange={(ev) => {
              const nextValue = ev.currentTarget.checked;
              ev.currentTarget.checked = repairSettings().autoRepairEnabled;
              props.onUpdateProjectSettings({
                autoRepairEnabled: nextValue,
              });
            }}
            class="rounded border-zinc-700 bg-zinc-950 accent-sky-500"
          />
        </label>
        <p class="text-[10px] leading-snug text-zinc-400">
          {tr(
            "Opt-in: automatically schedules bounded repair turns on command failures unless verification surface files or locked tests were modified.",
          )}
        </p>
        <div class="flex items-center justify-between gap-2">
          <label for="project-max-repair-attempts" class="text-[10.5px] text-zinc-300">
            {tr("Max repair attempts")}
          </label>
          <select
            id="project-max-repair-attempts"
            aria-label={tr("Max Repair Attempts")}
            value={String(repairSettings().maxRepairAttempts)}
            disabled={!props.canEditProjectSettings}
            onChange={(ev) => {
              const parsed = Number.parseInt(ev.currentTarget.value, 10);
              const nextMax: MaxRepairAttempts =
                parsed === 1 || parsed === 2 || parsed === 3 ? parsed : 2;
              ev.currentTarget.value = String(repairSettings().maxRepairAttempts);
              props.onUpdateProjectSettings({ maxRepairAttempts: nextMax });
            }}
            class="rounded border border-zinc-700/80 bg-zinc-950 px-2 py-1 font-mono text-[11px] text-zinc-200 outline-none focus:border-sky-500 disabled:opacity-50"
          >
            <option value="1">1</option>
            <option value="2">{tr("2 (default)")}</option>
            <option value="3">3</option>
          </select>
        </div>
      </section>
    </>
  );
}

export function SettingsTelemetrySections(props: {
  readonly desktopUpdate?: DesktopUpdateStatus | null;
  readonly connectionStatus: ConnectionStatus;
  readonly reconnectAttempt: number;
  readonly wsUrl: string;
  readonly epoch: string | null;
  readonly seq: number;
  readonly inboxPendingCount: number;
  readonly maxAutonomousTurns?: number | undefined;
  readonly autonomousPaused: boolean;
  readonly autonomousTurnsSinceUser: number;
  readonly worktree: ThreadWorktreeInfo | undefined;
  readonly activeTurn: Turn | undefined;
  readonly engineCircuits: Readonly<Partial<Record<EngineId, EngineCircuitStatus>>>;
  readonly circuitNowMs?: number | undefined;
  readonly onReconnect: () => void;
  readonly antigravityMcp?:
    | import("../ws-client.js").WorkspaceWsClient["antigravityMcp"]
    | undefined;
  readonly engineAuth?: EngineUsageSnapshot["auth"];
  readonly onOpenUsage?: ((anchor: HTMLElement) => void) | undefined;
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
      <Show keyed when={props.antigravityMcp?.allowed() && props.antigravityMcp}>
        {(api) => <AntigravityMcpPanel api={api} />}
      </Show>
      <Show when={!!props.desktopUpdate?.bootVersion && props.desktopUpdate}>
        {(update) => (
          <section
            aria-label={tr("Desktop updates")}
            data-desktop-update-manual={
              update().kind === "available" ? update().manualUpdate : undefined
            }
            class="space-y-2 rounded-xl border border-zinc-800 bg-zinc-900/50 p-3 text-xs text-zinc-200"
          >
            <div class="font-semibold">AnyProjects v{update().bootVersion}</div>
            <div class="wrap-anywhere font-mono text-zinc-400">
              {tr("Build")} {update().bootBuildId}
            </div>
            <div class="text-zinc-400">
              {tr("Last checked ·")}{" "}
              {update().lastCheckedAt
                ? new Date(update().lastCheckedAt ?? 0).toLocaleString()
                : tr("Never")}
            </div>
            <Show when={manualUpdateGuidance(update())}>
              {(message) => <p class="wrap-anywhere leading-relaxed text-sky-200">{message()}</p>}
            </Show>
            <Show when={update().error}>
              {(message) => (
                <p role="alert" class="wrap-anywhere text-rose-300">
                  {updateErrorText(message())}
                </p>
              )}
            </Show>
            <button
              type="button"
              class="rounded-md border border-zinc-600 px-3 py-1.5 hover:bg-zinc-800 disabled:opacity-50"
              disabled={
                update().checking ||
                update().kind === "in_progress" ||
                update().manualUpdate === "rollback_failed"
              }
              onClick={() => void getUpdateBridge()?.checkForUpdates()}
            >
              {update().checking ? tr("Checking…") : tr("Check for updates")}
            </button>
            <label class="flex items-center gap-2">
              <input
                type="checkbox"
                class="accent-sky-500"
                checked={update().autoApplyLocalBuilds}
                onChange={(event) => {
                  const input = event.currentTarget;
                  const enabled = input.checked;
                  input.checked = !enabled;
                  void getUpdateBridge()?.setAutoApplyLocalBuilds(enabled);
                }}
              />
              {tr("Auto-apply new local .app builds when idle")}
            </label>
          </section>
        )}
      </Show>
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
              <span>{tr("Connection details")}</span>
            </span>
            <span
              class={`rounded-full border px-2 py-0.5 font-mono text-[10.5px] uppercase ${statusBadgeClass()}`}
            >
              {tr(props.connectionStatus)}
              {props.connectionStatus === "reconnecting" && props.reconnectAttempt > 0
                ? ` #${props.reconnectAttempt}`
                : ""}
            </span>
          </summary>

          <div class="mt-2.5 space-y-1 font-mono text-[11px]">
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">{tr("endpoint")}</span>
              <span class="truncate text-zinc-300">{props.wsUrl}</span>
            </div>
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">{tr("epoch")}</span>
              <span class="truncate text-zinc-300">
                {props.epoch ? props.epoch.slice(0, 12) : "—"}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">{tr("durable seq")}</span>
              <span class="text-zinc-200">{props.seq}</span>
            </div>
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">{tr("inbox pending")}</span>
              <span class={props.inboxPendingCount > 0 ? "text-amber-300" : "text-zinc-300"}>
                {props.inboxPendingCount}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 text-zinc-400">
              <span class="text-zinc-500">{tr("autonomous")}</span>
              <span class={props.autonomousPaused ? "text-amber-300" : "text-zinc-300"}>
                {props.autonomousPaused
                  ? tr("paused ({count})", { count: props.autonomousTurnsSinceUser })
                  : props.maxAutonomousTurns === DEFAULT_MAX_AUTONOMOUS_TURNS
                    ? tr("unlimited")
                    : tr("{count} turns", { count: props.autonomousTurnsSinceUser })}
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
              {tr("Reconnect Now")}
            </button>
          </Show>

          <Show when={props.activeTurn}>
            {(turn) => (
              <div class="mt-2.5 border-t border-zinc-800 pt-2.5 space-y-1.5">
                <div class="flex items-center justify-between">
                  <span class="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                    {tr("Latest Turn")}
                  </span>
                  <TurnStatusPill status={turn().status} />
                </div>
                <div class="space-y-1 font-mono text-[11px]">
                  <div class="flex items-center justify-between gap-2">
                    <span class="text-zinc-500">{tr("trigger")}</span>
                    <span class="text-zinc-300">
                      {turn().triggerKind} ({turn().trustLevel})
                    </span>
                  </div>
                  <Show when={turn().endCheckpointRef || turn().startCheckpointRef}>
                    <div class="flex items-center justify-between gap-2">
                      <span class="text-zinc-500">{tr("checkpoint")}</span>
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
        data-engine-circuit-breakers=""
        aria-label={tr("Engine Circuit Breakers")}
        class="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3"
      >
        <details class="group" open={hasUnhealthyCircuit()}>
          <summary class="flex cursor-pointer list-none items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-1.5 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-300">
              <span class="inline-block text-[10px] text-zinc-400 transition-transform group-open:rotate-90">
                ▸
              </span>
              <span>{tr("Engine availability")}</span>
            </span>
            <span
              class={`font-mono text-[10.5px] ${
                hasUnhealthyCircuit() ? "text-amber-300" : "text-emerald-300/90"
              }`}
            >
              {hasUnhealthyCircuit() ? tr("Some limited") : tr("All available")}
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
                    class="flex flex-wrap items-center justify-between gap-1.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-2 py-1.5"
                  >
                    <span class="truncate text-xs text-zinc-300">
                      {ENGINE_META[engineId].label}
                    </span>
                    <Show when={props.engineAuth?.[engineId]}>
                      {(auth) => <EngineAuthBadge auth={auth()} />}
                    </Show>
                    <span
                      title={circuit()?.lastError ?? formatCircuitStateLabel(circuitState())}
                      class={`shrink-0 rounded-full border px-1.5 py-0.5 font-mono text-[9px] font-semibold ${circuitPillClass(
                        circuitState(),
                      )}`}
                    >
                      {circuitState() === "closed"
                        ? tr("Available")
                        : circuitState() === "open"
                          ? tr("Limited")
                          : tr("Retry")}
                    </span>
                  </div>
                );
              }}
            </For>
          </div>
          <Show when={props.onOpenUsage}>
            {(openUsage) => (
              <button
                type="button"
                onClick={(ev) => openUsage()(ev.currentTarget)}
                class="mt-2 w-full rounded-md border border-zinc-800 bg-zinc-950/70 px-2.5 py-1.5 text-[11px] font-medium text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
              >
                {tr("Open usage & quotas")}
              </button>
            )}
          </Show>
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
