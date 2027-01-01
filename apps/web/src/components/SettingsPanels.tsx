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
  type DesktopUpdateStatus,
  type EngineAccountOverridesPatch,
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
  MULTI_ACCOUNT_ENGINES,
  normalizeWorktreeCopyPaths,
  type Project,
  type ProjectRepository,
  previewProjectRoutingSlots,
  type RepositoryVerificationSpec,
  resolveProjectPermissionMode,
  resolveProjectRepairSettings,
  type ThreadWorktreeInfo,
  type Turn,
  updateDeferralLabel,
  type VerificationCommandSpec,
  type VerificationCommandStage,
  type VerificationNetworkMode,
} from "@anyprojects/contracts";
import { Shield } from "lucide";
import { createEffect, createMemo, createSignal, For, Index, on, Show, untrack } from "solid-js";
import { getUpdateBridge } from "../desktop-bridge.js";
import { manualUpdateGuidance, updateErrorText } from "../desktop-update.js";
import { locale, t as tr } from "../i18n/index.js";
import type { ModelHistory } from "../model-options.js";
import type { ConnectionStatus, WorkspaceWsClient } from "../ws-client.js";
import { AntigravityMcpPanel } from "./AntigravityMcpPanel.js";
import { EngineAuthBadge } from "./EngineAuth.js";
import { ENGINE_META, TurnStatusPill } from "./EngineBadge.js";
import { Icon } from "./Icon.js";
import {
  type ProjectSettingsUpdateInput as BaseSettingsInput,
  formatCircuitStateLabel,
  formatRoutingCandidateLabel,
  formatRoutingSelectionReason,
  formatSkippedRouteCandidate,
  handleRoutingPresetSelectChange,
  permissionModeDescriptions,
  permissionModeLabels,
  resolveEffectiveCircuitState,
  type UpdateVerificationSpecInput,
} from "./inspector-helpers.js";
import { type ChangeRepository, repositoryName } from "./RepositoryControls.js";
import { RepositorySettings } from "./RepositorySettings.js";
import { RoutingScoreboard } from "./RoutingScoreboard.js";
import { createSlotModelCatalog, formatSlotRoute, SlotRouteEditor } from "./SlotRouteEditor.js";
import { Badge, Button, Card, FieldLabel, Input, Notice, Select, Textarea } from "./ui/index.js";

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
      class="space-y-2 pt-2.5"
    >
      <div class="flex items-center justify-between gap-2">
        <div>
          <h4>{tr("Verification Commands")}</h4>
          <p>{tr("Independent checks run in an OS sandbox before merging or opening PRs.")}</p>
          <Show when={props.onOpenFormalVerification}>
            {(open) => (
              <Button size="sm" type="button" data-settings-open-verify="" onClick={open()}>
                {tr("Open Verify guide →")}
              </Button>
            )}
          </Show>
        </div>
        <Show when={dirty()}>
          <Badge tone="privileged">{tr("Unsaved")}</Badge>
        </Show>
      </div>

      <Show
        when={props.repositories.length > 0}
        fallback={<p>{tr("Connect a Git repository to configure verification commands.")}</p>}
      >
        <Show when={props.repositories.length > 1}>
          <Select
            aria-label={tr("Verification Repository")}
            value={activeRepo()?.id ?? ""}
            onChange={(ev) => setSelectedRepoId(ev.currentTarget.value)}
            class="w-full"
          >
            <For each={props.repositories}>
              {(repo) => (
                <option value={repo.id}>{repositoryName(repo, props.repositories)}</option>
              )}
            </For>
          </Select>
        </Show>

        <form onSubmit={handleSave} class="space-y-2">
          <Index each={commands()}>
            {(cmd, index) => (
              <Card padding="sm" tone="inset" data-verification-command-row={index}>
                <div class="space-y-1.5">
                  <div class="flex items-center justify-between gap-1.5">
                    <Input
                      type="text"
                      aria-label={tr("Command Label")}
                      placeholder={tr("Label (e.g. Typecheck)")}
                      value={cmd().label}
                      disabled={!props.editable}
                      onInput={(ev) => updateCommandAt(index, { label: ev.currentTarget.value })}
                      class="min-w-0 flex-1"
                    />
                    <Button
                      size="sm"
                      variant="danger"
                      type="button"
                      aria-label={tr("Remove Verification Command")}
                      disabled={!props.editable}
                      onClick={() => removeCommandAt(index)}
                      class="shrink-0"
                    >
                      {tr("Remove")}
                    </Button>
                  </div>
                  <div class="space-y-1.5">
                    <Input
                      type="text"
                      aria-label={tr("Command Executable")}
                      placeholder={tr("Executable (e.g. pnpm)")}
                      value={cmd().executable}
                      disabled={!props.editable}
                      onInput={(ev) =>
                        updateCommandAt(index, { executable: ev.currentTarget.value })
                      }
                      class="w-full"
                    />
                    <fieldset aria-label={tr("Command Args")} class="m-0 space-y-1 p-0">
                      <div class="flex items-center justify-between">
                        <span>{tr("Arguments")}</span>
                        <Button
                          size="sm"
                          type="button"
                          aria-label={tr("Add Command Arg")}
                          disabled={!props.editable}
                          onClick={() => addCommandArgAt(index)}
                        >
                          {tr("+ Arg")}
                        </Button>
                      </div>
                      <Index each={cmd().args}>
                        {(arg, argIndex) => (
                          <div class="flex items-start gap-1">
                            <Textarea
                              rows={1}
                              aria-label={tr("Command Arg {p0}", { p0: argIndex + 1 })}
                              placeholder={tr("Arg {p0}", { p0: argIndex + 1 })}
                              value={arg()}
                              disabled={!props.editable}
                              onInput={(ev) =>
                                updateCommandArgAt(index, argIndex, ev.currentTarget.value)
                              }
                              class="min-w-0 flex-1 resize-y"
                            />
                            <Button
                              size="sm"
                              variant="danger"
                              type="button"
                              aria-label={tr("Remove Command Arg {p0}", { p0: argIndex + 1 })}
                              disabled={!props.editable}
                              onClick={() => removeCommandArgAt(index, argIndex)}
                              class="shrink-0"
                            >
                              ×
                            </Button>
                          </div>
                        )}
                      </Index>
                    </fieldset>
                  </div>
                  <div class="grid grid-cols-2 gap-1.5">
                    <FieldLabel class="space-y-0.5">
                      <span>{tr("Network mode")}</span>
                      <Select
                        aria-label={tr("Network Mode")}
                        value={cmd().networkMode}
                        disabled={!props.editable}
                        onChange={(ev) =>
                          updateCommandAt(index, {
                            networkMode: ev.currentTarget.value as VerificationNetworkMode,
                          })
                        }
                        class="w-full"
                      >
                        <option value="loopback">{tr("loopback (default)")}</option>
                        <option value="none">{tr("none (offline)")}</option>
                        <option value="full">{tr("full (requires approval)")}</option>
                      </Select>
                    </FieldLabel>
                    <FieldLabel class="space-y-0.5">
                      <span>{tr("Timeout (ms)")}</span>
                      <Input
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
                        class="w-full"
                      />
                    </FieldLabel>
                  </div>
                  <div class="flex items-center gap-3">
                    <span>{tr("Stages:")}</span>
                    <FieldLabel class="inline-flex items-center gap-1">
                      <Input
                        type="checkbox"
                        aria-label={tr("Stage contract")}
                        checked={cmd().stages.includes("contract")}
                        disabled={!props.editable}
                        onChange={() => toggleStageAt(index, "contract")}
                      />
                      <span>{tr("contract")}</span>
                    </FieldLabel>
                    <FieldLabel class="inline-flex items-center gap-1">
                      <Input
                        type="checkbox"
                        aria-label={tr("Stage implement")}
                        checked={cmd().stages.includes("implement")}
                        disabled={!props.editable}
                        onChange={() => toggleStageAt(index, "implement")}
                      />
                      <span>{tr("implement")}</span>
                    </FieldLabel>
                  </div>
                </div>
              </Card>
            )}
          </Index>

          <Card padding="sm">
            <details>
              <summary class="select-none">{tr("Surface & Test Globs")}</summary>
              <div class="mt-2 space-y-2">
                <FieldLabel class="block space-y-0.5">
                  <span>{tr("Verification Surface Globs (one per line)")}</span>
                  <Textarea
                    rows={3}
                    aria-label={tr("Verification Surface Globs")}
                    value={surfaceGlobsText()}
                    disabled={!props.editable}
                    onInput={(ev) => {
                      setDirty(true);
                      setSurfaceGlobsText(ev.currentTarget.value);
                    }}
                    class="w-full resize-y"
                  />
                </FieldLabel>
                <FieldLabel class="block space-y-0.5">
                  <span>{tr("Test File Globs (one per line)")}</span>
                  <Textarea
                    rows={3}
                    aria-label={tr("Test File Globs")}
                    value={testGlobsText()}
                    disabled={!props.editable}
                    onInput={(ev) => {
                      setDirty(true);
                      setTestGlobsText(ev.currentTarget.value);
                    }}
                    class="w-full resize-y"
                  />
                </FieldLabel>
              </div>
            </details>
          </Card>

          <div class="flex items-center justify-between gap-2">
            <Button
              size="sm"
              type="button"
              data-add-verification-command="true"
              disabled={!props.editable}
              onClick={addCommand}
            >
              {tr("+ Add command")}
            </Button>
            <Button
              size="sm"
              variant="primary"
              type="submit"
              data-save-verification-spec="true"
              disabled={!props.editable}
            >
              {tr("Save Verification")}
            </Button>
          </div>
        </form>
      </Show>
    </section>
  );
}

export interface ProjectSettingsUpdateInput extends BaseSettingsInput {
  readonly engineAccountOverrides?: EngineAccountOverridesPatch;
}

export function ProjectEngineAccounts(props: {
  readonly project: Project;
  readonly engineAccounts?: EngineUsageSnapshot["accounts"];
  readonly canEditProjectSettings: boolean;
  readonly onUpdateProjectSettings: (input: ProjectSettingsUpdateInput) => void;
}) {
  return (
    <section
      data-project-engine-accounts="true"
      aria-label={tr("Provider accounts")}
      class="space-y-2 pt-2.5"
    >
      <h3>{tr("Provider accounts")}</h3>
      <For each={MULTI_ACCOUNT_ENGINES}>
        {(engine) => {
          const id = `project-engine-account-${engine}`;
          const group = () => props.engineAccounts?.[engine];
          const followLabel = () => {
            const current = group();
            const active = current?.accounts.find(
              (account) => account.id === current.activeAccountId,
            );
            return active
              ? tr("Follow host active ({p0})", {
                  p0: active.isDefault ? tr("Default") : active.label,
                })
              : tr("Follow host active account");
          };
          const pin = () => props.project.engineAccountOverrides?.[engine] ?? "";
          const updatePin = (next: string) => {
            if (props.canEditProjectSettings && next !== pin())
              props.onUpdateProjectSettings({
                targetProjectId: props.project.id,
                engineAccountOverrides: { [engine]: next || null },
              });
          };
          const missing = () =>
            pin() !== "" &&
            pin() !== "default" &&
            !group()?.accounts.some((account) => account.id === pin());
          return (
            <div class="space-y-1">
              <FieldLabel for={id} class="block">
                {ENGINE_META[engine].label}
              </FieldLabel>
              <Select
                id={id}
                class="w-full min-w-0 max-w-full"
                data-project-engine-account={engine}
                aria-describedby={missing() ? `${id}-hint` : undefined}
                value={pin()}
                disabled={!props.canEditProjectSettings}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  event.currentTarget.value = pin();
                  updatePin(next);
                }}
              >
                <option value="">{followLabel()}</option>
                <option value="default">{tr("Default")}</option>
                <For each={group()?.accounts.filter((account) => !account.isDefault)}>
                  {(account) => <option value={account.id}>{account.label}</option>}
                </For>
                <Show when={missing()}>
                  <option value={pin()}>
                    {group() ? tr("Unavailable account (using host active)") : tr("Pinned account")}
                  </option>
                </Show>
              </Select>
              <Show when={missing()}>
                <Notice
                  tone={group() ? "caution" : "info"}
                  class="flex flex-wrap items-center gap-2"
                >
                  <span id={`${id}-hint`}>
                    {group()
                      ? tr("Choose another account or clear the pin to follow the host.")
                      : tr("Loading accounts…")}
                  </span>
                  <Show when={group()}>
                    <Button
                      type="button"
                      size="sm"
                      data-clear-project-engine-account={engine}
                      disabled={!props.canEditProjectSettings}
                      onClick={() => updatePin("")}
                    >
                      {tr("Clear pin")}
                    </Button>
                  </Show>
                </Notice>
              </Show>
            </div>
          );
        }}
      </For>
    </section>
  );
}

export function ProjectSettingsExtraFields(props: {
  readonly engineAccounts?: EngineUsageSnapshot["accounts"];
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
  const savedPaths = () => (props.project.worktreeCopyPaths ?? []).join("\n");
  const [copyDraft, setCopyDraft] = createSignal(savedPaths());
  createEffect(on([() => props.project.id, savedPaths], () => setCopyDraft(savedPaths())));
  const copyPaths = createMemo(() => normalizeWorktreeCopyPaths(copyDraft().split(/\r?\n/)));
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
  // 固定の有無にかかわらず、プレビューの候補に指定されたモデルを一覧と照合する。
  createEffect(() => {
    if (!routingPreviewOpen() || !modelsConnected()) return;
    const catalog = untrack(slotModels.catalog);
    for (const { resolved, fallbacks, skipped } of routingSlotsPreview()) {
      for (const candidate of [resolved, ...fallbacks, ...skipped]) {
        if (candidate?.model && !catalog[candidate.engine])
          untrack(() => slotModels.load(candidate.engine));
      }
    }
  });

  return (
    <>
      <div class="space-y-1.5 pt-2">
        <FieldLabel for="project-turn-limit" class="block">
          {tr("Autonomous turn limit")}
        </FieldLabel>
        <div class="flex flex-wrap items-center gap-2">
          <Select
            id="project-turn-limit"
            class="min-w-0 max-w-full flex-1"
            disabled={!props.canEditProjectSettings}
            value={custom() ? "custom" : "0"}
            onChange={(ev) => setCustom(ev.currentTarget.value === "custom")}
          >
            <option value="0">{tr("Unlimited (Default)")}</option>
            <option value="custom">{tr("Custom limit")}</option>
          </Select>
          <Button
            size="sm"
            type="button"
            id="save-turn-limit"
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
          </Button>
        </div>
        <Show when={custom()}>
          <div class="flex items-center gap-2">
            <Input
              id="project-turn-count"
              type="number"
              min={MIN_FINITE_MAX_AUTONOMOUS_TURNS}
              max={MAX_AUTONOMOUS_TURNS_LIMIT}
              step="1"
              aria-label={tr("Autonomous turn limit")}
              aria-invalid={!valid()}
              aria-describedby="turn-count-help"
              class="w-16 shrink-0"
              disabled={!props.canEditProjectSettings}
              value={draft()}
              onInput={(ev) => setDraft(ev.currentTarget.value)}
            />
            <span id="turn-count-help" aria-live="polite">
              {valid() ? tr("1–100 turns") : tr("Enter a whole number from 1 to 100.")}
            </span>
          </div>
        </Show>
      </div>
      <div class="space-y-1.5 pt-2">
        <FieldLabel for="project-permission-mode" class="flex items-center gap-1.5">
          <Icon name={Shield} size={14} />
          {tr("Default tool execution permissions")}
        </FieldLabel>
        <Select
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
          class="w-full"
        >
          <For each={ALL_PERMISSION_MODES}>
            {(mode) => <option value={mode}>{permissionModeLabels[mode]}</option>}
          </For>
        </Select>
        <p id="project-permission-mode-help">
          {permissionModeDescriptions[permissionMode()]}{" "}
          {tr(
            "The Coordinator stays read-only. Untrusted turns from external subscriptions still require approval for changes and external tools.",
          )}
        </p>
      </div>
      <ProjectEngineAccounts {...props} />
      <div class="space-y-1.5 pt-2">
        <div>
          <FieldLabel for="project-routing-preset" class="block">
            {tr("Engine selection for new workers")}
          </FieldLabel>
          <p>{tr("Existing conversations keep their current engine.")}</p>
        </div>
        <Select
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
          class="w-full"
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
        </Select>
      </div>
      <div class="space-y-0.5">
        <FieldLabel class="flex items-center justify-between gap-2 select-none">
          <span>{tr("Require independent review")}</span>
          <Input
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
          />
        </FieldLabel>
        <p>{tr("Assign reviews to a different model family from the one that wrote the code.")}</p>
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
        >
          <Card padding="sm">
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2">
                <span>{tr("Approved Slot Overrides")}</span>
                <span>
                  {approvedSlotOverrides().length} {tr("active")}
                </span>
              </div>
              <div class="space-y-1">
                <For each={approvedSlotOverrides()}>
                  {(entry) => {
                    return (
                      <Card padding="sm" tone="inset" data-slot-override-row={entry.slot}>
                        <div class="flex items-center justify-between gap-2">
                          <div class="min-w-0">
                            <span>{entry.slot}</span>
                            <span class="mx-1.5">→</span>
                            <span>{entry.label}</span>
                            <Show when={entry.detail}>
                              <span class="ml-1.5">({entry.detail})</span>
                            </Show>
                            <Show when={entry.strict}>
                              <span class="ml-1.5">{tr("Stops if unavailable")}</span>
                            </Show>
                          </div>
                          <Button
                            size="sm"
                            type="button"
                            data-clear-slot-override={entry.slot}
                            aria-label={tr("Clear {p0} override", { p0: entry.slot })}
                            disabled={!props.canEditProjectSettings}
                            onClick={() => props.onUpdateProjectSettings(entry.clear)}
                            class="shrink-0"
                          >
                            {tr("Clear")}
                          </Button>
                        </div>
                      </Card>
                    );
                  }}
                </For>
              </div>
            </div>
          </Card>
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
      <Card padding="sm">
        <details
          class="group"
          data-routing-preview="true"
          onToggle={(ev) => setRoutingPreviewOpen(ev.currentTarget.open)}
        >
          <summary class="flex items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-1.5">
              <span class="inline-block group-open:rotate-90">▸</span>
              <span>{tr("See which engine handles each task")}</span>
            </span>
            <span>
              {tr("default:")} {props.project.defaultWorkerEngine}
            </span>
          </summary>
          <Show when={routingPreviewOpen()}>
            <div class="mt-2 space-y-1.5">
              <For each={routingSlotsPreview()}>
                {(entry) => (
                  <Card padding="sm" tone="inset" data-routing-preview-slot={entry.slot}>
                    <div class="space-y-1">
                      <div class="flex items-center justify-between gap-2">
                        <span>{entry.slot}</span>
                        <Show when={entry.resolved} fallback={<span>{tr("unavailable")}</span>}>
                          {(resolved) => <span>{formatSlotRoute(resolved())}</span>}
                        </Show>
                      </div>
                      <div>{formatRoutingSelectionReason(entry)}</div>
                      <Show when={entry.fallbacks.length > 0}>
                        <div>
                          {tr("next:")}{" "}
                          {entry.fallbacks.map((f) => formatRoutingCandidateLabel(f)).join(" → ")}
                        </div>
                      </Show>
                      <Show when={entry.skipped.length > 0}>
                        <Notice tone="caution">
                          {tr("skipped:")}{" "}
                          {entry.skipped.map(formatSkippedRouteCandidate).join(", ")}
                        </Notice>
                      </Show>
                    </div>
                  </Card>
                )}
              </For>
            </div>
          </Show>
        </details>
      </Card>
      <Card padding="sm">
        <details class="group" open={props.hasUnsavedSetupScript}>
          <summary class="flex items-center justify-between gap-2 select-none">
            <span class="flex items-center gap-1.5">
              <span class="inline-block group-open:rotate-90">▸</span>
              <span>{tr("Worktree Setup Script")}</span>
            </span>
            <Show
              when={props.hasUnsavedSetupScript}
              fallback={
                <span>
                  {props.serverSetupScript.trim().length > 0 ? tr("Configured") : tr("None")}
                </span>
              }
            >
              <Badge tone="privileged">{tr("Unsaved")}</Badge>
            </Show>
          </summary>
          <form onSubmit={props.onSaveProjectSettings} class="mt-2 space-y-1.5">
            <div class="flex items-start gap-1.5">
              <Textarea
                id="project-worktree-setup-script"
                rows={2}
                aria-label={tr("Worktree Setup Script")}
                placeholder="e.g. cp .env.example .env && pnpm install --offline"
                value={props.effectiveSetupScriptDraft}
                disabled={!props.canEditProjectSettings}
                onInput={(ev) => props.onSetupScriptInput(ev.currentTarget.value)}
                class="min-w-0 flex-1 resize-y"
              />
              <Button
                size="sm"
                type="submit"
                disabled={!props.canEditProjectSettings}
                class="shrink-0"
              >
                {tr("Save")}
              </Button>
            </div>
          </form>
        </details>
      </Card>

      <Card padding="sm">
        <form
          class="space-y-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            const paths = copyPaths();
            if (props.canEditProjectSettings && paths)
              props.onUpdateProjectSettings({
                targetProjectId: props.project.id,
                worktreeCopyPaths: paths,
              });
          }}
        >
          <FieldLabel class="flex flex-col gap-1">
            {tr("Worktree copy paths (Copy-on-Write)")}
            <Textarea
              id="project-worktree-copy-paths"
              rows={3}
              placeholder={".env.local\nnode_modules"}
              value={copyDraft()}
              disabled={!props.canEditProjectSettings}
              onInput={(ev) => setCopyDraft(ev.currentTarget.value)}
            />
          </FieldLabel>
          <p class="text-xs ap-ink-muted">
            {tr(
              "One relative path per line. Copy untracked settings and caches into new writable Worktrees using Copy-on-Write where available. Read-only reviews are excluded.",
            )}
          </p>
          <Show when={!copyPaths()}>
            <Notice tone="danger" role="alert">
              {tr(
                "Use up to 32 relative paths of 256 characters each. Avoid .., .git and backslashes.",
              )}
            </Notice>
          </Show>
          <Button
            type="submit"
            size="sm"
            disabled={
              !props.canEditProjectSettings ||
              !copyPaths() ||
              copyPaths()?.join("\n") === savedPaths()
            }
          >
            {tr("Save")}
          </Button>
        </form>
      </Card>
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
        class="space-y-2 pt-2.5"
      >
        <FieldLabel class="flex items-center justify-between gap-2 select-none">
          <span>{tr("Bounded Self-Healing (Auto-Repair)")}</span>
          <Input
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
          />
        </FieldLabel>
        <p>
          {tr(
            "Opt-in: automatically schedules bounded repair turns on command failures unless verification surface files or locked tests were modified.",
          )}
        </p>
        <div class="flex items-center justify-between gap-2">
          <FieldLabel for="project-max-repair-attempts">{tr("Max repair attempts")}</FieldLabel>
          <Select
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
          >
            <option value="1">1</option>
            <option value="2">{tr("2 (default)")}</option>
            <option value="3">3</option>
          </Select>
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
  readonly engineBinaries?: EngineUsageSnapshot["binaries"];
  readonly canUpdateProviders?: boolean | undefined;
  readonly onUpdateProvider?: ((engine?: EngineId) => void) | undefined;
  readonly engineAuth?: EngineUsageSnapshot["auth"];
  readonly onOpenUsage?: ((anchor: HTMLElement) => void) | undefined;
}) {
  const statusTone = (): "success" | "privileged" | "danger" => {
    switch (props.connectionStatus) {
      case "connected":
        return "success";
      case "connecting":
      case "reconnecting":
        return "privileged";
      case "disconnected":
        return "danger";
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
          >
            <Card padding="sm">
              <div class="space-y-2">
                <div>AnyProjects v{update().bootVersion}</div>
                <div>
                  {tr("Build")} {update().bootBuildId}
                </div>
                <div>
                  {tr("Last checked ·")}{" "}
                  {update().lastCheckedAt
                    ? new Date(update().lastCheckedAt ?? 0).toLocaleString()
                    : tr("Never")}
                </div>
                <Show when={manualUpdateGuidance(update())}>{(message) => <p>{message()}</p>}</Show>
                <Show when={update().deferredReason}>
                  {(reason) => <p>{updateDeferralLabel(reason(), locale())}</p>}
                </Show>
                <Show when={update().error}>
                  {(message) => (
                    <Notice tone="danger" role="alert">
                      {updateErrorText(message())}
                    </Notice>
                  )}
                </Show>
                <Button
                  size="sm"
                  type="button"
                  disabled={
                    update().checking ||
                    update().kind === "in_progress" ||
                    update().manualUpdate === "rollback_failed"
                  }
                  onClick={() => void getUpdateBridge()?.checkForUpdates()}
                >
                  {update().checking ? tr("Checking…") : tr("Check for updates")}
                </Button>
                <FieldLabel class="flex items-center gap-2">
                  <Input
                    type="checkbox"
                    checked={update().autoApplyLocalBuilds}
                    onChange={(event) => {
                      const input = event.currentTarget;
                      const enabled = input.checked;
                      input.checked = !enabled;
                      void getUpdateBridge()?.setAutoApplyLocalBuilds(enabled);
                    }}
                  />
                  {tr("Auto-apply new local .app builds when idle")}
                </FieldLabel>
              </div>
            </Card>
          </section>
        )}
      </Show>
      {/* Connection & Turn Telemetry (compact when connected & idle/completed, auto-expanded when active/abnormal) */}
      <section>
        <Card padding="sm">
          <div class="space-y-2">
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
              <summary class="flex items-center justify-between gap-2 select-none">
                <span class="flex items-center gap-1.5">
                  <span class="inline-block group-open:rotate-90">▸</span>
                  <span>{tr("Connection details")}</span>
                </span>
                <Badge tone={statusTone()}>
                  {tr(props.connectionStatus)}
                  {props.connectionStatus === "reconnecting" && props.reconnectAttempt > 0
                    ? ` #${props.reconnectAttempt}`
                    : ""}
                </Badge>
              </summary>

              <div class="mt-2.5 space-y-1">
                <div class="flex items-center justify-between gap-2">
                  <span class="shrink-0">{tr("endpoint")}</span>
                  <span class="min-w-0 truncate">{props.wsUrl}</span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span class="shrink-0">{tr("epoch")}</span>
                  <span class="min-w-0 truncate">
                    {props.epoch ? props.epoch.slice(0, 12) : "—"}
                  </span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span>{tr("durable seq")}</span>
                  <span>{props.seq}</span>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span>{tr("inbox pending")}</span>
                  <Badge tone={props.inboxPendingCount > 0 ? "privileged" : "neutral"}>
                    {props.inboxPendingCount}
                  </Badge>
                </div>
                <div class="flex items-center justify-between gap-2">
                  <span>{tr("autonomous")}</span>
                  <Badge tone={props.autonomousPaused ? "privileged" : "neutral"}>
                    {props.autonomousPaused
                      ? tr("paused ({count})", { count: props.autonomousTurnsSinceUser })
                      : props.maxAutonomousTurns === DEFAULT_MAX_AUTONOMOUS_TURNS
                        ? tr("unlimited")
                        : tr("{count} turns", { count: props.autonomousTurnsSinceUser })}
                  </Badge>
                </div>
                <Show when={props.worktree}>
                  {(wt) => (
                    <div class="flex items-center justify-between gap-2">
                      <span class="shrink-0">worktree</span>
                      <span class="min-w-0 truncate">{wt().branchName ?? wt().worktreePath}</span>
                    </div>
                  )}
                </Show>
              </div>

              <Show when={props.connectionStatus !== "connected"}>
                <Button size="sm" type="button" onClick={props.onReconnect} class="mt-2.5 w-full">
                  {tr("Reconnect Now")}
                </Button>
              </Show>

              <Show when={props.activeTurn}>
                {(turn) => (
                  <div class="mt-2.5 pt-2.5 space-y-1.5">
                    <div class="flex items-center justify-between">
                      <span>{tr("Latest Turn")}</span>
                      <TurnStatusPill status={turn().status} />
                    </div>
                    <div class="space-y-1">
                      <div class="flex items-center justify-between gap-2">
                        <span>{tr("trigger")}</span>
                        <span>
                          {turn().triggerKind} ({turn().trustLevel})
                        </span>
                      </div>
                      <Show when={turn().endCheckpointRef || turn().startCheckpointRef}>
                        <div class="flex items-center justify-between gap-2">
                          <span class="shrink-0">{tr("checkpoint")}</span>
                          <span class="min-w-0 truncate">
                            {(turn().endCheckpointRef ?? turn().startCheckpointRef ?? "").slice(
                              -16,
                            )}
                          </span>
                        </div>
                      </Show>
                      <Show when={turn().errorDetail}>
                        <Notice tone="danger" class="break-words">
                          {turn().errorKind ? `[${turn().errorKind}] ` : ""}
                          {turn().errorDetail}
                        </Notice>
                      </Show>
                    </div>
                  </div>
                )}
              </Show>
            </details>
          </div>
        </Card>
      </section>

      <Show when={props.engineBinaries}>
        {(binaries) => {
          const anyUpdating = () => ALL_ENGINE_IDS.some((id) => binaries()[id].updating);
          const lastCheck = () =>
            Math.max(...ALL_ENGINE_IDS.map((id) => binaries()[id].lastCheckedAt ?? 0));
          const connected = () => props.connectionStatus === "connected";
          return (
            <section
              data-provider-updates="true"
              aria-label={tr("Provider versions & updates")}
              data-can-update={props.canUpdateProviders ? "true" : "false"}
            >
              <Card padding="sm">
                <div class="grid gap-2">
                  <strong>{tr("Provider versions & updates")}</strong>
                  <div>
                    {tr("Last checked ·")}{" "}
                    {lastCheck() ? new Date(lastCheck()).toLocaleString(locale()) : tr("Never")}
                  </div>
                  <Button
                    size="sm"
                    data-update-all-providers="true"
                    disabled={!connected() || !props.canUpdateProviders || anyUpdating()}
                    onClick={() => props.onUpdateProvider?.()}
                  >
                    {anyUpdating() ? tr("Updating…") : tr("Check for provider updates")}
                  </Button>
                  <For each={ALL_ENGINE_IDS}>
                    {(engine) => {
                      const status = () => binaries()[engine];
                      const source = () => {
                        if (status().selfUpdateBlockedReason === "externally_managed")
                          return tr("Externally managed");
                        switch (status().source) {
                          case "managed":
                            return tr("Auto-updated");
                          case "bundled":
                            return tr("Bundled");
                          case "local_cli":
                            return tr("Local CLI");
                          case "explicit":
                            return tr("Custom path");
                          case "unresolved":
                            return null;
                        }
                      };
                      return (
                        <Card
                          padding="sm"
                          tone="inset"
                          data-provider-card={engine}
                          data-updating={status().updating ? "true" : "false"}
                        >
                          <div class="grid gap-1">
                            <div class="flex flex-wrap items-center justify-between gap-1">
                              <strong>
                                {engine[0]?.toUpperCase()}
                                {engine.slice(1)}
                              </strong>
                              <span data-provider-version={engine}>
                                {status().version
                                  ? `v${status().version}`
                                  : status().source === "unresolved"
                                    ? tr("Not installed")
                                    : tr("Unknown")}
                              </span>
                            </div>
                            <div class="flex flex-wrap items-center justify-between gap-1">
                              <Show when={source()}>{(label) => <Badge>{label()}</Badge>}</Show>
                              <Show when={status().updating || status().pendingIdle}>
                                <Badge tone="accent">
                                  {status().updating
                                    ? tr("Updating…")
                                    : tr("Waiting for active turn")}
                                </Badge>
                              </Show>
                              <Show when={props.canUpdateProviders && status().selfUpdateSupported}>
                                <Button
                                  size="sm"
                                  data-update-provider={engine}
                                  disabled={
                                    !connected() || status().updating || status().pendingIdle
                                  }
                                  onClick={() => props.onUpdateProvider?.(engine)}
                                >
                                  {tr("Update")}
                                </Button>
                              </Show>
                            </div>
                            <Show when={status().updateError}>
                              <Notice tone="danger" role="alert">
                                {tr("Provider update failed. Try again.")}
                              </Notice>
                            </Show>
                          </div>
                        </Card>
                      );
                    }}
                  </For>
                </div>
              </Card>
            </section>
          );
        }}
      </Show>
      {/* Engine Circuit Breakers (compact when all closed, auto-expanded when unhealthy) */}
      <section data-engine-circuit-breakers="" aria-label={tr("Engine Circuit Breakers")}>
        <Card padding="sm">
          <div>
            <details class="group" open={hasUnhealthyCircuit()}>
              <summary class="flex items-center justify-between gap-2 select-none">
                <span class="flex items-center gap-1.5">
                  <span class="inline-block group-open:rotate-90">▸</span>
                  <span>{tr("Engine availability")}</span>
                </span>
                <Badge tone={hasUnhealthyCircuit() ? "privileged" : "success"}>
                  {hasUnhealthyCircuit() ? tr("Some limited") : tr("All available")}
                </Badge>
              </summary>
              <div class="mt-2 grid gap-1.5">
                <For each={ALL_ENGINE_IDS}>
                  {(engineId) => {
                    const circuit = () => props.engineCircuits[engineId];
                    const circuitState = (): CircuitBreakerState =>
                      resolveEffectiveCircuitState(circuit(), props.circuitNowMs);
                    return (
                      <Card
                        padding="sm"
                        tone="inset"
                        data-circuit-engine={engineId}
                        data-circuit-state={circuitState()}
                      >
                        <div class="flex flex-wrap items-center justify-between gap-1.5">
                          <span class="min-w-0 max-w-full truncate">
                            {ENGINE_META[engineId].label}
                          </span>
                          <Show when={props.engineAuth?.[engineId]}>
                            {(auth) => <EngineAuthBadge auth={auth()} />}
                          </Show>
                          <Badge
                            tone={
                              circuitState() === "closed"
                                ? "success"
                                : circuitState() === "open"
                                  ? "danger"
                                  : "privileged"
                            }
                            title={circuit()?.lastError ?? formatCircuitStateLabel(circuitState())}
                          >
                            {circuitState() === "closed"
                              ? tr("Available")
                              : circuitState() === "open"
                                ? tr("Limited")
                                : tr("Retry")}
                          </Badge>
                        </div>
                      </Card>
                    );
                  }}
                </For>
              </div>
              <Show when={props.onOpenUsage}>
                {(openUsage) => (
                  <Button
                    size="sm"
                    type="button"
                    onClick={(ev) => openUsage()(ev.currentTarget)}
                    class="mt-2 w-full"
                  >
                    {tr("Open usage & quotas")}
                  </Button>
                )}
              </Show>
            </details>
          </div>
        </Card>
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
