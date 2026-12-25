import { expect, it, vi } from "vitest";
import { createWorkspaceStore } from "../src/store.js";

it("スレッド単位で保持し、古い Turn の終了通知で新しい待機を消さない", () => {
  const store = createWorkspaceStore({ resubscribe: vi.fn(), requestBody: vi.fn() });
  const frame = {
    t: "mcpReadiness",
    attempt: 1,
    threadId: "a",
    turnId: "1",
    startedAt: 1,
    timeoutMs: 5000,
    servers: [],
    phase: "preparing",
    canRetry: false,
    canContinue: false,
  } as const;
  store.selectThread("a");
  store.updateMcpReadiness(frame);
  store.updateMcpReadiness({ ...frame, threadId: "b" });
  store.updateMcpReadiness({ ...frame, turnId: "2", phase: "timed_out" });
  store.updateMcpReadiness({ ...frame, phase: "cleared" });
  expect(store.state.mcpReadiness.a?.phase).toBe("timed_out");
  store.updateMcpReadiness({ ...frame, turnId: "2", phase: "ready" });
  expect(store.state.mcpReadiness.a).toBeUndefined();
  expect(store.state.mcpReadiness.b).toBeUndefined();
  store.updateMcpReadiness(frame);
  store.selectThread("b");
  expect(store.state.mcpReadiness.a).toBeUndefined();
  store.updateMcpReadiness(frame);
  expect(store.state.mcpReadiness).toEqual({});
  store.updateMcpReadiness({ ...frame, threadId: "b" });
  store.updateMcpReadiness();
  expect(store.state.mcpReadiness).toEqual({});
});
