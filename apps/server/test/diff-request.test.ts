import { isClientFrameAllowedForAuthContext, LOCAL_AUTH_CONTEXT } from "@anyprojects/contracts";
import { expect, it } from "vitest";
import { isClientFrame } from "../src/ws/gateway/validation.js";

it("差分要求はサーバー定義のスコープと local・E2EE full に限定する", () => {
  const request = { t: "requestDiff", threadId: "w" } as const;
  const remote = { mode: "remote", scope: "full", deviceId: "d", deviceName: "phone" } as const;
  for (const frame of [
    request,
    ...(["all", "latest_turn", "since_last_review"] as const).map((scope) => ({
      ...request,
      scope,
    })),
  ]) {
    expect(isClientFrame(frame)).toBe(true);
    expect(isClientFrameAllowedForAuthContext(frame, LOCAL_AUTH_CONTEXT)).toBe(true);
    expect(isClientFrameAllowedForAuthContext(frame, remote, "e2ee")).toBe(true);
    expect(isClientFrameAllowedForAuthContext(frame, remote, "direct_remote")).toBe(false);
    expect(
      isClientFrameAllowedForAuthContext(frame, { ...remote, scope: "supervisor" }, "e2ee"),
    ).toBe(false);
  }
  for (const fields of [
    { scope: "HEAD" },
    { scope: null },
    { threadId: " " },
    { baseCommit: "HEAD" },
    { requestId: 3 },
  ]) {
    expect(isClientFrame({ ...request, ...fields })).toBe(false);
  }
});
