import type { DaemonStatusSnapshot } from "./daemon.js";
import { compareSemver, semver } from "./version.js";

type RemoteStatus = Pick<
  DaemonStatusSnapshot,
  "version" | "buildId" | "wsProtocolVersion" | "capabilities"
>;
export interface RemoteHostCompatibility {
  readonly status: "compatible" | "incompatible" | "unknown";
  readonly versionRelation: "match" | "remote_older" | "desktop_older" | "unknown";
  readonly buildMismatch: boolean;
  readonly affectedFeatures: readonly ("privileged_commands" | "ws_protocol")[];
  readonly updateTarget: "remote" | "desktop" | "either" | "none" | "unknown";
  readonly desktopVersion: string | undefined;
  readonly desktopBuildId: string | undefined;
  readonly remoteVersion: string | undefined;
  readonly remoteBuildId: string | undefined;
  readonly remoteWsProtocolVersion: number | undefined;
}

function metadata(value: unknown) {
  if (typeof value !== "string" || value.length > 64) return undefined;
  return value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() || undefined;
}

export function sanitizeDaemonStatus(status: DaemonStatusSnapshot): DaemonStatusSnapshot;
export function sanitizeDaemonStatus(status: RemoteStatus): RemoteStatus;
export function sanitizeDaemonStatus(status: RemoteStatus): RemoteStatus {
  const { version, buildId, wsProtocolVersion: ws, capabilities, ...rest } = status;
  const build = metadata(buildId);
  return {
    ...rest,
    version: metadata(version) ?? "",
    ...(build ? { buildId: build } : {}),
    ...(typeof ws === "number" && Number.isSafeInteger(ws) && ws >= 0
      ? { wsProtocolVersion: ws }
      : {}),
    ...(Array.isArray(capabilities)
      ? {
          capabilities: capabilities
            .slice(0, 64)
            .filter(
              (item): item is string =>
                typeof item === "string" && item.length > 0 && metadata(item) === item,
            ),
        }
      : {}),
  };
}

// バンドルのハッシュは同じコミットでも OS・アーキテクチャごとに異なる。
function commitPrefix(build: string | undefined) {
  return /^([a-f\d]{7,40})-[a-z\d]+$/i.exec(build ?? "")?.[1]?.toLowerCase();
}

// 表示専用。接続可否やコマンドの認可には使用しない。
export function evaluateRemoteHostCompatibility(input: {
  desktopVersion: string | undefined;
  desktopBuildId?: string | undefined;
  desktopWsProtocolVersion: number;
  remoteStatus: RemoteStatus | null | undefined;
}): RemoteHostCompatibility {
  const { desktopVersion, desktopBuildId, desktopWsProtocolVersion, remoteStatus } = input;
  const remote = remoteStatus ? sanitizeDaemonStatus(remoteStatus) : undefined;
  const ws = remote?.wsProtocolVersion;
  const details = {
    desktopVersion,
    desktopBuildId,
    remoteVersion: remote?.version || undefined,
    remoteBuildId: remote?.buildId,
    remoteWsProtocolVersion: ws,
  };
  const unknown: RemoteHostCompatibility = {
    ...details,
    status: "unknown",
    versionRelation: "unknown",
    buildMismatch: false,
    affectedFeatures: [],
    updateTarget: "unknown",
  };
  if (!desktopVersion || !remote?.version) return unknown;
  let order: number;
  let majorMismatch: boolean;
  try {
    order = compareSemver(remote.version, desktopVersion);
    majorMismatch = semver(remote.version).core[0] !== semver(desktopVersion).core[0];
  } catch {
    return unknown;
  }
  const localCommit = commitPrefix(desktopBuildId);
  const remoteCommit = commitPrefix(remote.buildId);
  const buildMismatch =
    order === 0 &&
    !!localCommit &&
    !!remoteCommit &&
    !localCommit.startsWith(remoteCommit) &&
    !remoteCommit.startsWith(localCommit);
  const protocolMismatch = ws !== undefined && ws !== desktopWsProtocolVersion;
  const affectedFeatures: RemoteHostCompatibility["affectedFeatures"][number][] = [];
  if (protocolMismatch || ws === undefined) affectedFeatures.push("ws_protocol");
  if (
    Array.isArray(remote.capabilities)
      ? !remote.capabilities.includes("privileged_commands")
      : compareSemver(remote.version, "0.3.0") < 0
  )
    affectedFeatures.push("privileged_commands");
  let updateTarget: RemoteHostCompatibility["updateTarget"] = "none";
  if (order < 0) updateTarget = "remote";
  else if (ws === undefined) updateTarget = "unknown";
  else if (order > 0) updateTarget = "desktop";
  else if (protocolMismatch) updateTarget = ws < desktopWsProtocolVersion ? "remote" : "desktop";
  else if (buildMismatch) updateTarget = "either";
  return {
    ...details,
    buildMismatch,
    affectedFeatures,
    updateTarget,
    status:
      ws === undefined
        ? "unknown"
        : majorMismatch || protocolMismatch
          ? "incompatible"
          : "compatible",
    versionRelation: order < 0 ? "remote_older" : order > 0 ? "desktop_older" : "match",
  };
}
