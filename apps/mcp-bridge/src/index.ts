import type { ThreadRole } from "@anyprojects/contracts";

export const CAPABILITY_TOKEN_ENV = "ANYPROJECTS_CAP_TOKEN";
export const CONTROL_SOCKET_ENV = "ANYPROJECTS_CONTROL_SOCK";

export interface BridgeIdentity {
  readonly threadId: string;
  readonly role: ThreadRole;
}

export {
  type AcquireFileLockOptions,
  acquireFileLock,
  FileLockBusyError,
  type FileLockHandle,
  tryAcquireFileLock,
} from "./flock.js";
export {
  inspectProcess,
  killProcessTarget,
  normalizeStartTime,
  type OsProcessInfo,
  type ReapedMarkerOutcome,
  type ReapedRecordOutcome,
  type ReapOptions,
  type ReapReport,
  type RecordedProcess,
  reapOrphanProcesses,
  type ScanThreadMarkersOptions,
  scanThreadMarkerProcesses,
  type ThreadMarkerProcess,
  verifyProcessIdentity,
} from "./reaper.js";
export {
  DEFAULT_SHIM_GRACE_MS,
  getProcessStartTime,
  getProcessStartTimeSync,
  PROCESS_SHIM_ENV,
  type ProcessIdentity,
  resolveProcessShimPath,
  type ShimmedProcess,
  type ShimmedProcessExit,
  type SpawnWithShimOptions,
  spawnWithShim,
  THREAD_MARKER_ENV,
} from "./shim.js";
