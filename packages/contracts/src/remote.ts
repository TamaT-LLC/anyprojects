import type { ClientCommandType } from "./commands.js";
import type { ClientFrame } from "./protocol.js";

/**
 * Phase 5 Tailscale remote access and device pairing (docs/01-product-spec.md §3 Remote View).
 *
 * Remote browsers authenticate with a device pairing token. The default scope is `supervisor`
 * (read + Permission approve/deny + autonomous-continue approval). `full` additionally allows
 * prompts and every other project command. Pairing / Tailscale configuration commands are
 * local-only for every scope so a remote device can never mint or widen its own credentials.
 */
export type RemoteScope = "supervisor" | "full";

export const DEFAULT_REMOTE_SCOPE: RemoteScope = "supervisor";

/** Device tokens are `apd_<random>`; only `tokenPrefix` is persisted/displayed besides a hash. */
export const DEVICE_TOKEN_SCHEME = "apd_";

export const DEVICE_TOKEN_PREFIX_LENGTH = 12;

export const DEFAULT_DEVICE_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** `command.error.code` used when a command is rejected by remote scope enforcement. */
export const REMOTE_SCOPE_FORBIDDEN_ERROR_CODE = "REMOTE_SCOPE_FORBIDDEN";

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
  ManageLibraryItem: "full",
  CreateProject: "full",
  AttachRepository: "full",
  DetachRepository: "full",
  SetPrimaryRepository: "full",
  CreateThread: "full",
  SendPrompt: "full",
  CancelTurn: "full",
  SwitchEngine: "full",
  CreatePullRequest: "full",
  UpdateGoalDocument: "full",
  AppendContextEntry: "full",
  ReplaceContextSection: "full",
  ReviewContextProposal: "full",
  UpdateTaskStatus: "full",
  BtwRequested: "full",
  ForkThread: "full",
  StartArena: "full",
  AdoptArenaWinner: "full",
  DiscardArena: "full",
  ScheduleReminder: "full",
  CancelReminder: "full",
  AcceptFailover: "full",
  DismissFailover: "full",
  UpdateProjectSettings: "full",
  CreateSubscription: "full",
  UpdateSubscription: "full",
  DeleteSubscription: "full",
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
};

/** Single source of truth for remote command gating (server enforcement + Web UI). */
export function isCommandAllowedForRemoteScope(
  commandType: ClientCommandType,
  scope: RemoteScope,
): boolean {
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
): boolean {
  return context.mode === "local" || isCommandAllowedForRemoteScope(commandType, context.scope);
}

/** Worktree previews are local capabilities. Commands defer to the command table. */
export function isClientFrameAllowedForAuthContext(
  frame: ClientFrame,
  context: RemoteAuthContext,
): boolean {
  switch (frame.t) {
    case "requestRepositoryDirectory":
      return isCommandAllowedForAuthContext("CreateProject", context);
    case "requestModelCatalog":
      return isCommandAllowedForAuthContext("SwitchEngine", context);
    case "subscribe":
    case "requestBody":
    case "requestDiff":
    case "clientPresence":
      return true;
    case "requestArenaPreview":
    case "releaseArenaPreview":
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
