import type { ThreadRole } from "@anyprojects/contracts";

export const CAPABILITY_TOKEN_ENV = "ANYPROJECTS_CAP_TOKEN";
export const CONTROL_SOCKET_ENV = "ANYPROJECTS_CONTROL_SOCK";

export interface BridgeIdentity {
  readonly threadId: string;
  readonly role: ThreadRole;
}

export {
  DEFAULT_SHIM_GRACE_MS,
  PROCESS_SHIM_ENV,
  THREAD_MARKER_ENV,
  getProcessStartTime,
  getProcessStartTimeSync,
  resolveProcessShimPath,
  spawnWithShim,
  type ProcessIdentity,
  type ShimmedProcess,
  type ShimmedProcessExit,
  type SpawnWithShimOptions,
} from "./shim.js";

export {
  FileLockBusyError,
  acquireFileLock,
  tryAcquireFileLock,
  type AcquireFileLockOptions,
  type FileLockHandle,
} from "./flock.js";

export {
  inspectProcess,
  killProcessTarget,
  normalizeStartTime,
  reapOrphanProcesses,
  scanThreadMarkerProcesses,
  verifyProcessIdentity,
  type OsProcessInfo,
  type ReapOptions,
  type ReapReport,
  type ReapedMarkerOutcome,
  type ReapedRecordOutcome,
  type RecordedProcess,
  type ScanThreadMarkersOptions,
  type ThreadMarkerProcess,
} from "./reaper.js";
