import type { ThreadRole } from "@anyprojects/contracts";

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
  CAPABILITY_TOKEN_ENV,
  CONTROL_SOCKET_ENV,
  type McpBridgeLaunchSpec,
  type ResolveMcpBridgeLaunchSpecOptions,
  resolveAskpassLaunchSpec,
  resolveMcpBridgeCliPath,
  resolveMcpBridgeLaunchSpec,
} from "./mcp-bridge.js";
export {
  ANYPROJECTS_MCP_PROTOCOL_VERSION,
  ANYPROJECTS_MCP_SERVER_NAME,
  ANYPROJECTS_MCP_SERVER_VERSION,
  ARCHIVE_WORKER_TOOL,
  ATTACH_ARTIFACT_TOOL,
  COORDINATOR_TOOL_NAMES,
  COORDINATOR_TOOLS,
  GET_PRIVILEGED_COMMAND_RESULT_TOOL,
  GIT_DIFF_TOOL,
  getServerInstructionsForRole,
  getToolsForRole,
  isToolAllowedForRole,
  type McpCatalogRole,
  type McpFlatScalarType,
  type McpToolDefinition,
  type McpToolInputSchema,
  type McpToolPropertySchema,
  REQUEST_PRIVILEGED_COMMAND_TOOL,
  REVIEW_WORKER_TOOL_NAMES,
  REVIEW_WORKER_TOOLS,
  SUBMIT_REVIEW_TOOL,
  WORKER_TOOL_NAMES,
  WORKER_TOOLS,
} from "./mcp-catalog.js";
export { socketPeerPid } from "./peer-pid.js";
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
  PROCESS_SCOPE_ENV,
  PROCESS_SHIM_ENV,
  type ProcessIdentity,
  resolveProcessShimPath,
  type ShimmedProcess,
  type ShimmedProcessExit,
  type SpawnWithShimOptions,
  spawnWithShim,
  THREAD_MARKER_ENV,
} from "./shim.js";
