import { expect, it } from "vitest";
import { isClientFrameAllowedForAuthContext as allowed, LOCAL_AUTH_CONTEXT } from "./remote.js";

it("MCP の続行操作をローカルと E2EE full に限定する", () => {
  const remote = { mode: "remote", deviceId: "phone", deviceName: "phone" } as const;
  for (const action of ["continue", "retry"] as const) {
    const frame = { t: "resolveMcpReadiness", threadId: "a", turnId: "b", action } as const;
    expect(allowed(frame, LOCAL_AUTH_CONTEXT)).toBe(true);
    expect(allowed(frame, { ...remote, scope: "supervisor" }, "e2ee")).toBe(false);
    expect(allowed(frame, { ...remote, scope: "full" }, "direct_remote")).toBe(false);
    expect(allowed(frame, { ...remote, scope: "full" }, "e2ee")).toBe(true);
  }
});
