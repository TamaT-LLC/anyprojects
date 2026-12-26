import {
  CHAT_SCOPE,
  type CircuitBreakerState,
  canBatchApprovePermission,
  type EngineCircuitStatus,
  type EngineId,
  isCommandAllowedForAuthContext,
  isHidden,
  isUntrustedPermission,
  type MaxRepairAttempts,
  type Permission,
  type PermissionEscalationReason,
  type PermissionMode,
  type Project,
  type RemoteAuthContext,
  type RouteSkipReason,
  type RoutingPreset,
  type RoutingSlot,
  type RoutingSlotPreview,
  resolveEffectivePermissionMode,
  type SkippedRouteCandidate,
  type SlotRouteOverridesPatch,
  type Thread,
  type VerificationCommandSpec,
} from "@anyprojects/contracts";
import { t as tr } from "../i18n/index.js";

export function permissionWait(createdAt: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - createdAt) / 60_000));
  const duration =
    minutes === 0
      ? tr("<1m")
      : minutes < 60
        ? tr("{count}m", { count: minutes })
        : tr("{hours}h {minutes}m", { hours: Math.floor(minutes / 60), minutes: minutes % 60 });
  return { label: tr("Waiting {p0}", { p0: duration }), overdue: minutes >= 10 };
}

function canUpgradePermission(
  permission: Permission,
  thread: Thread | undefined,
  project: Project | undefined,
  auth: RemoteAuthContext | undefined,
): boolean {
  return (
    permission.status === "pending" &&
    permission.privileged !== true &&
    permission.trustLevel === "trusted" &&
    thread !== undefined &&
    thread.status !== "archived" &&
    !isHidden(thread) &&
    thread.id === permission.threadId &&
    (thread.role === "worker" || thread.role === "chat") &&
    thread.readOnly !== true &&
    (thread.projectId === CHAT_SCOPE || thread.projectId === project?.id) &&
    auth !== undefined &&
    isCommandAllowedForAuthContext("UpdateThreadPermissionMode", auth) &&
    isCommandAllowedForAuthContext("ResolvePermission", auth)
  );
}

export function canApproveAndEnableAutoWorktree(
  permission: Permission,
  thread: Thread | undefined,
  project: Project | undefined,
  auth: RemoteAuthContext | undefined,
) {
  return (
    canUpgradePermission(permission, thread, project, auth) &&
    permission.toolKind === "execute" &&
    resolveEffectivePermissionMode(project, thread) === "standard"
  );
}
export function canApproveAndEnableAutoTrusted(
  permission: Permission,
  thread: Thread | undefined,
  project: Project | undefined,
  auth: RemoteAuthContext | undefined,
) {
  if (!canUpgradePermission(permission, thread, project, auth)) return false;
  const mode = resolveEffectivePermissionMode(project, thread);
  return mode === "auto_worktree" || (mode === "standard" && permission.toolKind !== "execute");
}

export interface PendingPermissionsByTrust {
  readonly batchIds: readonly string[];
  readonly privilegedCount: number;
  readonly untrusted: readonly Permission[];
  readonly trusted: readonly Permission[];
}

/** Untrusted (external-subscription) gates are kept apart so batch approve never includes them. */
export function partitionPendingPermissionsByTrust(
  permissions: readonly Permission[],
): PendingPermissionsByTrust {
  const untrusted: Permission[] = [];
  const trusted: Permission[] = [];
  for (const perm of permissions) {
    if (perm.status !== "pending") {
      continue;
    }
    if (isUntrustedPermission(perm)) {
      untrusted.push(perm);
    } else {
      trusted.push(perm);
    }
  }
  return {
    untrusted,
    trusted,
    batchIds: trusted.filter(canBatchApprovePermission).map((p) => p.id),
    privilegedCount: permissions.filter((p) => p.status === "pending" && p.privileged).length,
  };
}

export function describeUntrustedPermission(
  perm: Pick<Permission, "origin" | "subscriptionId" | "toolName">,
  subscriptionName: string | undefined,
): string {
  const source = subscriptionName
    ? `"${subscriptionName}"`
    : perm.subscriptionId
      ? tr("An external subscription")
      : tr("An untrusted turn");
  switch (perm.origin) {
    case "mcp_spawn_worker":
      return tr("{p0} requested a new worker. It starts only after a person explicitly approves.", {
        p0: source,
      });
    case "mcp_fork_arena":
      return tr("{p0} requested a comparison. It starts only after a person explicitly approves.", {
        p0: source,
      });
    default:
      return tr("{p0} requested {p1}. Check the full request before approving.", {
        p0: source,
        p1: perm.toolName,
      });
  }
}

/** 承認を求めた理由。新しいホストから届いた未知のコードは表示しない。 */
export function describeEscalationReason(reason: PermissionEscalationReason): string | null {
  switch (reason.code) {
    case "unassigned_local_folder":
      return reason.folderName
        ? tr("Touches another connected folder ({p0})", { p0: reason.folderName })
        : tr("Touches another connected folder");
    case "outside_worktree":
      return tr("Could not confirm it stays inside the assigned work area");
    case "auto_worktree_rejected":
      return tr("Could not confirm this command is safe and limited to the work area");
    case "privileged_command":
      return tr("Requests administrator privileges");
    case "untrusted_turn":
      return tr("Comes from an untrusted turn");
    case "standard_mode":
      return tr("The current permission mode asks before this kind of action");
    case "mcp_validation_required":
      return tr("Could not verify the MCP server or its arguments");
    default:
      return null;
  }
}

export function permissionPrompt(
  perm: Pick<Permission, "origin" | "toolKind" | "toolName">,
): string {
  if (perm.origin === "mcp_spawn_worker") return tr("Start a new worker?");
  if (perm.origin === "mcp_fork_arena") return tr("Start a comparison?");
  switch (perm.toolKind.toLowerCase()) {
    case "exec":
    case "execute":
      return tr("Run this command?");
    case "read":
      return tr("Allow this read?");
    case "edit":
    case "write":
      return tr("Allow these file changes?");
    case "delete":
      return tr("Allow this deletion?");
    case "fetch":
      return tr("Allow this network request?");
    default:
      return tr("Allow {p0}?", { p0: perm.toolName });
  }
}

export function handleRoutingPresetSelectChange(
  selectEl: { value: string },
  savedPreset: RoutingPreset | undefined,
  onUpdate: (patch: { readonly routingPreset: RoutingPreset }) => void,
): void {
  const preset = selectEl.value as RoutingPreset;
  selectEl.value = savedPreset ?? "balanced";
  onUpdate({ routingPreset: preset });
}

export type ReminderPreset = "15m" | "1h" | "tomorrow_9am";

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

export function resolveEffectiveCircuitState(
  circuit: EngineCircuitStatus | undefined,
  nowMs = Date.now(),
): CircuitBreakerState {
  if (!circuit) {
    return "closed";
  }
  if (
    circuit.state === "open" &&
    circuit.cooldownUntil !== null &&
    nowMs >= circuit.cooldownUntil
  ) {
    return "half_open";
  }
  return circuit.state;
}

export function computeReminderTimestamp(preset: ReminderPreset, nowMs = Date.now()): number {
  switch (preset) {
    case "15m":
      return nowMs + FIFTEEN_MINUTES_MS;
    case "1h":
      return nowMs + ONE_HOUR_MS;
    case "tomorrow_9am": {
      const target = new Date(nowMs);
      target.setDate(target.getDate() + 1);
      target.setHours(9, 0, 0, 0);
      return target.getTime();
    }
  }
}

export function formatCircuitStateLabel(state: CircuitBreakerState): string {
  switch (state) {
    case "open":
      return tr("Open (Cooldown)");
    case "half_open":
      return tr("Half-Open");
    default:
      return tr("Closed");
  }
}

export function circuitPillClass(state: CircuitBreakerState): string {
  switch (state) {
    case "open":
      return "border-rose-500/40 bg-rose-500/15 text-rose-300";
    case "half_open":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
    default:
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-300";
  }
}

export interface SetupScriptSyncInput {
  readonly projectChanged: boolean;
  readonly serverScript: string;
  readonly currentDraft: string;
  readonly isDirty: boolean;
  readonly pendingSavedScript: string | null;
}

export interface SetupScriptSyncResult {
  readonly draft: string;
  readonly isDirty: boolean;
  readonly pendingSavedScript: string | null;
}

export function reconcileSetupScriptSync(input: SetupScriptSyncInput): SetupScriptSyncResult {
  if (input.projectChanged) {
    return {
      draft: input.serverScript,
      isDirty: false,
      pendingSavedScript: null,
    };
  }
  if (input.pendingSavedScript !== null && input.serverScript === input.pendingSavedScript) {
    return {
      draft: input.currentDraft,
      isDirty: input.currentDraft !== input.serverScript,
      pendingSavedScript: null,
    };
  }
  if (!input.isDirty) {
    return {
      draft: input.serverScript,
      isDirty: false,
      pendingSavedScript: input.pendingSavedScript,
    };
  }
  return {
    draft: input.currentDraft,
    isDirty: input.isDirty,
    pendingSavedScript: input.pendingSavedScript,
  };
}

export function formatRoutingCandidateLabel(candidate: {
  readonly engine: EngineId;
  readonly model?: string | null;
  readonly effort?: string | null;
}): string {
  const details: string[] = [];
  if (candidate.model) {
    details.push(candidate.model);
  }
  if (candidate.effort) {
    details.push(candidate.effort);
  }
  return details.length > 0 ? `${candidate.engine} (${details.join(" · ")})` : candidate.engine;
}

export function shouldClearSetupScriptDraftOnAck(
  currentDraft: string | undefined,
  submittedScript: string,
): boolean {
  if (currentDraft === undefined) {
    return false;
  }
  return currentDraft === submittedScript;
}

export const permissionModeLabels: Record<PermissionMode, string> = {
  get standard() {
    return tr("Standard: ask as needed");
  },
  get auto_worktree() {
    return tr("Auto: local commands");
  },
  get auto_trusted() {
    return tr("Auto: all permitted tools");
  },
};

export const permissionModeDescriptions: Record<PermissionMode, string> = {
  get standard() {
    return tr("Uses the usual approval rules; commands may need your approval.");
  },
  get auto_worktree() {
    return tr(
      "For trusted requests, automatically allows recognized local commands within the worktree or workspace. Project scripts can run code.",
    );
  },
  get auto_trusted() {
    return tr(
      "For trusted requests, automatically allows all permitted tools, including network access and changes outside the worktree.",
    );
  },
};

export function formatRouteSkipReason(reason: RouteSkipReason): string {
  switch (reason) {
    case "not_installed":
      return tr("not_installed");
    case "unauthenticated":
      return tr("unauthenticated");
    case "breaker_open":
      return tr("breaker_open");
    case "model_not_advertised":
      return tr("model_not_advertised");
    case "separation_conflict":
      return tr("separation_conflict");
  }
}

/** contracts が返す英語の選択理由を、表示中の言語へ置き換える。 */
export function formatRoutingSelectionReason(
  preview: Pick<RoutingSlotPreview, "selectionReason" | "skipped">,
): string {
  switch (preview.selectionReason) {
    case "No eligible candidate available":
      return tr("No eligible candidate available");
    case "Pinned slot route":
      return tr("Pinned slot route");
    case "Approved slot override":
      return tr("Approved slot override");
    case "Default worker preference":
      return tr("Default worker preference");
    case "Preset default":
      return tr("Preset default");
    case "Preset default · independent family enforced at spawn":
      return tr("Preset default · independent family enforced at spawn");
    case "Preset default · independent review optional":
      return tr("Preset default · independent review optional");
  }
  const first = preview.skipped[0];
  return first && preview.selectionReason.startsWith("Fallback (")
    ? tr("Fallback ({p0}: {p1})", { p0: first.engine, p1: formatRouteSkipReason(first.reason) })
    : preview.selectionReason;
}

export function formatSkippedRouteCandidate(
  skipped: Pick<SkippedRouteCandidate, "engine" | "model" | "reason">,
): string {
  const name = skipped.model ? `${skipped.engine} · ${skipped.model}` : skipped.engine;
  return `${name} (${formatRouteSkipReason(skipped.reason)})`;
}

export interface ProjectSettingsUpdateInput {
  readonly maxAutonomousTurns?: number;
  readonly permissionMode?: PermissionMode;
  readonly autoFailoverEnabled?: boolean;
  readonly worktreeSetupScript?: string | null;
  readonly routingPreset?: RoutingPreset;
  readonly requireIndependentReview?: boolean;
  readonly slotProfileOverrides?: Readonly<Partial<Record<RoutingSlot, string | null>>>;
  readonly slotRouteOverrides?: SlotRouteOverridesPatch;
  readonly autoRepairEnabled?: boolean;
  readonly maxRepairAttempts?: MaxRepairAttempts;
  readonly targetProjectId?: string | undefined;
}

export interface UpdateVerificationSpecInput {
  readonly repoId: string;
  readonly commands: readonly VerificationCommandSpec[];
  readonly surfaceGlobs: readonly string[];
  readonly testGlobs: readonly string[];
}
