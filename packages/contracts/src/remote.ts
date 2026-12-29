import type { ClientCommandType } from "./commands.js";
import { CHAT_SCOPE, type PermissionDecision } from "./domain.js";
import type { DecisionKind, VerificationSandboxMode } from "./evidence.js";
import type { ClientFrame } from "./protocol.js";

/**
 * Phase 5 Tailscale remote access and device pairing (docs/01-product-spec.md §3 Remote View).
 *
 * Remote browsers authenticate with a device pairing token. The default scope is `supervisor`
 * (read + Permission approve/deny + autonomous-continue approval). `full` additionally allows
 * prompts and every other project command. Pairing / Tailscale configuration commands are
 * local-only for every scope so a remote device can never mint or widen its own credentials.
 */
export type RemoteScope = "supervisor" | "full" | "chat";

export const DEFAULT_REMOTE_SCOPE: RemoteScope = "supervisor";

/** Device tokens are `apd_<random>`; only `tokenPrefix` is persisted/displayed besides a hash. */
export const DEVICE_TOKEN_SCHEME = "apd_";

export const DEVICE_TOKEN_PREFIX_LENGTH = 12;

export const DEFAULT_DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** `command.error.code` used when a command is rejected by remote scope enforcement. */
export const REMOTE_SCOPE_FORBIDDEN_ERROR_CODE = "REMOTE_SCOPE_FORBIDDEN";

/** Local loopback WebSocket authentication token constants (docs/05 §2.2). */
export const LOCAL_WS_TOKEN_PREFIX = "apl_" as const;
export const LOCAL_WS_TOKEN_HEADER = "x-anyprojects-local-token" as const;
export const LOCAL_WS_TOKEN_QUERY_PARAM = "localToken" as const;

export interface PairedDeviceRecord {
  readonly id: string;
  readonly deviceName: string;
  readonly scope: RemoteScope;
  /** First `DEVICE_TOKEN_PREFIX_LENGTH` chars of the token, for display/lookup only. */
  readonly tokenPrefix: string;
  readonly authMethod?: "token" | "e2ee_key";
  readonly publicKeyFingerprint?: string;
  readonly createdAt: number;
  /** `null` = never expires. */
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
}

/** Returned exactly once to the issuing (local) client; the raw token is never re-readable. */
export interface IssuedDeviceToken {
  readonly device: PairedDeviceRecord;
  readonly token: string;
}

export interface TailscaleStatus {
  readonly installed: boolean;
  readonly running: boolean;
  readonly dnsName: string | null;
  readonly tailnetIp: string | null;
  /** `https://<dnsName>` URL published by `tailscale serve`, when active. */
  readonly serveUrl: string | null;
  readonly serveActive: boolean;
  readonly error?: string;
}

export type RemoteAuthContext =
  | { readonly mode: "local"; readonly scope: "local" }
  | {
      readonly mode: "remote";
      readonly scope: RemoteScope;
      readonly deviceId: string;
      readonly deviceName: string;
    };

export const LOCAL_AUTH_CONTEXT: RemoteAuthContext = { mode: "local", scope: "local" };

/**
 * Minimum access level per client command:
 * - `supervisor`: allowed for every remote scope.
 * - `full`: allowed only for `full` remote devices.
 * - `local`: never allowed remotely.
 */
export type RemoteCommandAccess = "supervisor" | "full" | "local";

/**
 * Exhaustive classification of every `ClientCommandPayload["type"]`. Adding a new client command
 * without classifying it here is a compile error, so server enforcement and Web UI gating cannot
 * drift apart.
 *
 * `ResumeAutonomousLoop` is the "approve autonomous continue" action (§5 暴走防止ガード).
 */
export const REMOTE_COMMAND_ACCESS: Readonly<Record<ClientCommandType, RemoteCommandAccess>> = {
  ResolvePermission: "supervisor",
  BatchResolvePermissions: "supervisor",
  ResumeAutonomousLoop: "supervisor",
  StartChat: "full",
  MoveChat: "full",
  TrashPastArenas: "full",
  TrashArchivedWorkers: "full",
  ManageLibraryItem: "full",
  CreateProject: "full",
  AttachRepository: "full",
  DetachRepository: "full",
  SetFolderSharedWrite: "full",
  SetPrimaryRepository: "full",
  CreateThread: "full",
  SendPrompt: "full",
  ClearQueuedThreadPrompt: "full",
  CloseWorkRequest: "full",
  ReopenWorkRequest: "full",
  RecordBackgroundTurnFeedback: "full",
  CancelTurn: "full",
  UpdateThreadPermissionMode: "full",
  SwitchEngine: "full",
  CreatePullRequest: "full",
  UpdateGoalDocument: "full",
  AppendContextEntry: "full",
  ReplaceContextSection: "full",
  ReviewContextCuration: "full",
  RevertContextCuration: "full",
  ReviewContextProposal: "full",
  UpdateTaskStatus: "full",
  BtwRequested: "full",
  ForkThread: "full",
  StartArena: "full",
  AdoptArenaWinner: "full",
  DiscardArena: "full",
  ArchiveWorkers: "full",
  ScheduleReminder: "full",
  CancelReminder: "full",
  AcceptFailover: "full",
  DismissFailover: "full",
  UpdateProjectSettings: "full",
  CreateSubscription: "full",
  UpdateSubscription: "full",
  DeleteSubscription: "full",
  PruneStoppedPrWatch: "full",
  GenerateReviewGuide: "full",
  TriggerSubscriptionPoll: "full",
  BeginDaemonDrain: "full",
  CancelDaemonDrain: "full",
  ForceInterruptAndDrain: "full",
  IssueDeviceToken: "local",
  RevokeDeviceToken: "local",
  ConfigureTailscaleServe: "local",
  IssueMobilePairingTicket: "local",
  ConfigureCompanionTransports: "local",
  RegisterPushSubscription: "supervisor",
  UnregisterPushSubscription: "supervisor",
  UpdateRepositoryVerificationSpec: "full",
  RunVerification: "full",
  RunIntegrationTrain: "full",
  RunWorkspaceVerification: "full",
  ResolveDecision: "supervisor",
  ResolveElicitation: "supervisor",
};

export type DecisionAuthorizationScope = RemoteScope | "local";

export interface AuthorizeDecisionResolutionInput {
  readonly scope: DecisionAuthorizationScope;
  readonly kind: DecisionKind;
  readonly decisionReason?: string | null;
  readonly serverDerivedSandboxMode?: VerificationSandboxMode | null;
  readonly hasCustomNote?: boolean;
  readonly recordToDecisionsDoc?: boolean;
  readonly hasExtraCommands?: boolean;
}

export type DecisionResolutionAuthResult =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: typeof REMOTE_SCOPE_FORBIDDEN_ERROR_CODE;
      readonly reason: string;
    };

export function authorizePermissionResolution(input: {
  readonly scope: DecisionAuthorizationScope;
  readonly privileged?: boolean | undefined;
  readonly decision: PermissionDecision;
}): DecisionResolutionAuthResult {
  return input.scope === "supervisor" && input.privileged && input.decision === "approved"
    ? rejectDecisionResolution("Privileged commands require local or full access.")
    : { allowed: true };
}

function rejectDecisionResolution(reason: string): DecisionResolutionAuthResult {
  return {
    allowed: false,
    code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    reason,
  };
}

/**
 * Pure server-side payload authorization for `ResolveDecision` (docs/05 §4.1).
 * Prevents `supervisor` tokens from escalating to unsandboxed execution approval,
 * free-text prompt injection, SharedContext mutations, extra command envelopes, or adoption.
 */
export function authorizeDecisionResolution(
  input: AuthorizeDecisionResolutionInput,
): DecisionResolutionAuthResult {
  if (input.scope === "local" || input.scope === "full") {
    return { allowed: true };
  }
  if (input.scope !== "supervisor") {
    return rejectDecisionResolution("Unknown remote scope cannot resolve decisions.");
  }

  if (input.hasCustomNote || input.recordToDecisionsDoc || input.hasExtraCommands) {
    return rejectDecisionResolution(
      "Supervisor scope cannot attach custom notes, record to SharedContext, or supply extraAllowedCommands.",
    );
  }
  if (input.serverDerivedSandboxMode === "human_approved_unsandboxed") {
    return rejectDecisionResolution(
      "Supervisor scope cannot approve unsandboxed verification execution.",
    );
  }
  if (
    ["goal_proposal", "subscription_proposal", "untrusted_briefing", "untrusted_triage"].includes(
      input.decisionReason ?? "",
    )
  )
    return rejectDecisionResolution("Owner approval required.");
  if (input.decisionReason === "privileged_command") {
    return rejectDecisionResolution("Privileged commands require local or full access.");
  }
  if (input.decisionReason === "routing_recommendation") {
    return rejectDecisionResolution(
      "Supervisor scope cannot approve routing recommendation changes; full or local access is required.",
    );
  }
  if (input.decisionReason === "routing_update_proposal") {
    return rejectDecisionResolution(
      "Supervisor scope cannot resolve routing update proposals; full or local access is required.",
    );
  }

  switch (input.kind) {
    case "plan_approval":
    case "permission":
    case "question":
      return { allowed: true };
    case "adopt":
    case "repair_exhausted":
    case "failover":
    case "context_proposal":
      return rejectDecisionResolution(
        `Supervisor scope cannot resolve '${input.kind}' decisions; full or local access is required.`,
      );
    default:
      return rejectDecisionResolution("Unsupported decision kind for supervisor scope.");
  }
}

/** Single source of truth for remote command gating (server enforcement + Web UI). */
export function isCommandAllowedForRemoteScope(
  commandType: ClientCommandType,
  scope: RemoteScope,
  projectId?: string | null,
): boolean {
  if (scope === "chat")
    return (
      projectId === CHAT_SCOPE &&
      (commandType === "SendPrompt" || commandType === "ClearQueuedThreadPrompt")
    );
  if (!Object.hasOwn(REMOTE_COMMAND_ACCESS, commandType)) {
    return false;
  }
  const access = REMOTE_COMMAND_ACCESS[commandType];
  switch (access) {
    case "supervisor":
      return true;
    case "full":
      return scope === "full";
    case "local":
      return false;
  }
}

/** Local connections may issue every command; remote ones are gated by scope. */
export function isCommandAllowedForAuthContext(
  commandType: ClientCommandType,
  context: RemoteAuthContext,
  projectId?: string | null,
): boolean {
  return (
    context.mode === "local" ||
    isCommandAllowedForRemoteScope(commandType, context.scope, projectId)
  );
}

export function isDiffRequest(value: object): value is Extract<ClientFrame, { t: "requestDiff" }> {
  const frame = value as Record<string, unknown>;
  return (
    frame.t === "requestDiff" &&
    typeof frame.threadId === "string" &&
    frame.threadId.trim().length > 0 &&
    frame.threadId.length <= 256 &&
    (frame.requestId === undefined || typeof frame.requestId === "string") &&
    (frame.scope === undefined ||
      frame.scope === "all" ||
      frame.scope === "latest_turn" ||
      frame.scope === "since_last_review") &&
    Object.keys(frame).every((key) => ["t", "threadId", "requestId", "scope"].includes(key))
  );
}

/** Arena プレビューは全スコープで購読先に限定し、リモートにはインラインで配信する。ディレクトリ選択はローカル専用。コマンドは認可表に従う。 */
export function isClientFrameAllowedForAuthContext(
  frame: ClientFrame,
  context: RemoteAuthContext,
  transport?: import("./media.js").DeliveryTransport,
): boolean {
  if (context.mode === "remote" && context.scope === "chat") {
    if (frame.t === "subscribe") return frame.projectId === CHAT_SCOPE;
    if (frame.t !== "command") return false;
    const p = frame.payload;
    return (
      (p.type === "SendPrompt" || p.type === "ClearQueuedThreadPrompt") &&
      isCommandAllowedForAuthContext(p.type, context, p.projectId)
    );
  }
  switch (frame.t) {
    case "requestDiff":
      if (!isDiffRequest(frame)) return false;
      return context.mode === "local"
        ? transport === undefined || transport === "local"
        : context.scope === "full" && transport === "e2ee";
    case "requestAntigravityMcpStatus":
    case "updateAntigravityMcpInheritance":
    case "privileged.request":
      return context.mode === "local"
        ? transport === undefined || transport === "local"
        : context.scope === "full" && transport === "e2ee";
    case "resolveMcpReadiness":
    case "engineAuth.request":
    // Skill 名などリポジトリの内部構成を supervisor に渡さない。
    case "requestProjectInstructions":
      return context.mode === "local" || context.scope === "full";
    case "filePreview.request":
      if (frame.action.kind === "share" || frame.action.kind === "revoke") {
        return context.mode === "local";
      }
      if (frame.action.kind === "read")
        return context.mode === "remote" && context.scope === "full";
      return context.mode === "local" || context.scope === "full";
    case "requestRepositoryDirectory":
      return isCommandAllowedForAuthContext("CreateProject", context);
    case "requestModelCatalog":
      return isCommandAllowedForAuthContext("SwitchEngine", context);
    case "saveSurfaceDraft":
    case "attachment":
    case "requestCommandCatalog":
      return isCommandAllowedForAuthContext("SendPrompt", context);
    case "requestEngineUsage":
    case "requestRoutingOutcomes":
    case "subscribe":
    case "requestBody":
    case "requestSurfaceDraft":
    case "requestHtmlArtifact":
    case "requestThreadHistory":
    case "requestTimelinePage":
    case "requestVerificationCatalog":
    case "requestVerificationArtifact":
    case "requestReviewGuide":
    case "requestReviewGuideFile":
    case "clientPresence":
    case "media.issueTicket":
    case "media.open":
    case "media.readChunk":
    case "media.close":
    case "media.listHistory":
    case "requestArenaPreview":
    case "releaseArenaPreview":
      return true;
    case "requestPickRepositoryDirectories":
      return context.mode === "local";
    case "command":
      return isCommandAllowedForAuthContext(frame.payload.type, context);
  }
}

export function deriveDeviceTokenPrefix(token: string): string {
  return token.slice(0, DEVICE_TOKEN_PREFIX_LENGTH);
}

/** A device authenticates only while not revoked and not expired. */
export function isPairedDeviceActive(device: PairedDeviceRecord, nowMs: number): boolean {
  return device.revokedAt === null && (device.expiresAt === null || nowMs < device.expiresAt);
}
