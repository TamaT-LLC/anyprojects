import type { DaemonStatusSnapshot, DesktopNotificationEvent } from "@anyprojects/contracts";
import { CONTROL_SOCKET_PROTOCOL_VERSION } from "@anyprojects/contracts";

/** Shared fixtures for the desktop unit tests (not exported from the package). */

export function makeStatus(overrides: Partial<DaemonStatusSnapshot> = {}): DaemonStatusSnapshot {
  return {
    phase: "running",
    pid: 4242,
    version: "1.0.0",
    protocolVersion: CONTROL_SOCKET_PROTOCOL_VERSION,
    startedAt: 1_700_000_000_000,
    wsPort: 43120,
    safeMode: false,
    activeTurnCount: 0,
    pendingPermissionCount: 0,
    activeWorkerCount: 0,
    ...overrides,
  };
}

export function makeEvent(
  overrides: Partial<DesktopNotificationEvent> & Pick<DesktopNotificationEvent, "id">,
): DesktopNotificationEvent {
  return {
    kind: "permission_requested",
    projectId: "p1",
    threadId: "t1",
    title: "Edit src/index.ts",
    body: "Worker wants to write a file",
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}
