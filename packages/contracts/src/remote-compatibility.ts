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

// 表示専用。接続可否やコマンドの認可には使用しない。
export function evaluateRemoteHostCompatibility(input: {
  desktopVersion: string | undefined;
  desktopBuildId?: string | undefined;
  desktopWsProtocolVersion: number;
  remoteStatus: RemoteStatus | null | undefined;
}): RemoteHostCompatibility {
  const { desktopVersion, desktopBuildId, desktopWsProtocolVersion, remoteStatus: remote } = input;
  const ws = remote?.wsProtocolVersion;
  const details = {
    desktopVersion,
    desktopBuildId,
    remoteVersion: remote?.version,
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
  const buildMismatch =
    order === 0 && !!desktopBuildId && !!remote.buildId && desktopBuildId !== remote.buildId;
  const protocolMismatch = ws !== undefined && ws !== desktopWsProtocolVersion;
  const affectedFeatures: RemoteHostCompatibility["affectedFeatures"][number][] = [];
  if (protocolMismatch || ws === undefined) affectedFeatures.push("ws_protocol");
  if (
    Array.isArray(remote.capabilities)
      ? !remote.capabilities.includes("privileged_commands")
      : compareSemver(remote.version, "0.3.0") < 0
  )
    affectedFeatures.push("privileged_commands");
  return {
    ...details,
    buildMismatch,
    affectedFeatures,
    status:
      majorMismatch || protocolMismatch
        ? "incompatible"
        : ws === undefined && order === 0
          ? "unknown"
          : "compatible",
    versionRelation: order < 0 ? "remote_older" : order > 0 ? "desktop_older" : "match",
    updateTarget:
      order < 0
        ? "remote"
        : order > 0
          ? "desktop"
          : protocolMismatch
            ? ws < desktopWsProtocolVersion
              ? "remote"
              : "desktop"
            : buildMismatch
              ? "either"
              : ws === undefined
                ? "unknown"
                : "none",
  };
}
