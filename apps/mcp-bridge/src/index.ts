import type { ThreadRole } from "@anyprojects/contracts";

export const CAPABILITY_TOKEN_ENV = "ANYPROJECTS_CAP_TOKEN";
export const CONTROL_SOCKET_ENV = "ANYPROJECTS_CONTROL_SOCK";
export const THREAD_MARKER_ENV = "ANYPROJECTS_THREAD_ID";

export interface BridgeIdentity {
  readonly threadId: string;
  readonly role: ThreadRole;
}
