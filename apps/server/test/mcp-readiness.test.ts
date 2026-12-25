import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpReadiness } from "@anyprojects/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { waitForMcp } from "../src/runtime/mcp-readiness.js";

const http = {
  server: { name: "remote", transport: "http" },
  address: "https://example.org/?secret=hidden",
} as const;
afterEach(() => {
  vi.unstubAllGlobals();
});
it("実行ファイルと HTTP を確認しフレームには認証情報やパスを含めない", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response())
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const frames: McpReadiness[] = [];
  await waitForMcp(
    [
      http,
      { ...http, server: { name: "fail", transport: "sse" } },
      { ...http, address: "invalid" },
      { server: { name: "cli", transport: "stdio" }, address: process.execPath },
      { server: { name: "missing", transport: "stdio" }, address: "/hidden/missing" },
      { ...http, server: { ...http.server, disabled: true } },
    ],
    process.cwd(),
    "a",
    "b",
    false,
    new AbortController().signal,
    (frame, choose) => {
      frames.push(frame);
      choose?.("continue");
    },
  );
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(frames.at(-2)?.servers.map((s) => s.state)).toEqual([
    "ready",
    "startup_error",
    "startup_error",
    "unknown",
    "startup_error",
    "admin_disabled",
  ]);
  expect(JSON.stringify(frames)).not.toContain("hidden");
  expect(JSON.stringify(frames)).not.toContain(process.execPath);
});
it.each(["retry", "continue", "cancel", "worker"])("時間切れ時の処理 %s", async (action) => {
  const fetch = vi
    .fn()
    .mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValue(new Response());
  vi.stubGlobal("fetch", fetch);
  const controller = new AbortController();
  const frames: McpReadiness[] = [];
  await waitForMcp(
    [http],
    ".",
    "a",
    "b",
    action === "worker",
    controller.signal,
    (frame, choose) => {
      frames.push(frame);
      if (action === "cancel" && choose) controller.abort();
      else choose?.(action === "retry" ? "retry" : "continue");
    },
    25,
  );
  expect(frames.find((f) => f.phase === "timed_out")?.servers[0]?.detailCode).toBe("timeout");
  expect(frames.at(-1)?.phase).toBe("cleared");
  expect(frames.some((f) => f.phase === "ready")).toBe(action === "retry");
  expect(controller.signal.aborted).toBe(action === "cancel");
});
it.each([200, 302, 400, 401, 403, 404, 405, 406, 500, 503, "ECONNREFUSED"])(
  "HEAD 応答 %s で到達性を判定する",
  async (status) => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const fetch = vi.fn().mockImplementation(async () => {
      if (typeof status === "string") throw Error(status);
      return { status, body: { cancel } };
    });
    vi.stubGlobal("fetch", fetch);
    const frames: McpReadiness[] = [];
    await waitForMcp(
      [http],
      ".",
      "thread",
      "turn",
      false,
      new AbortController().signal,
      (frame, choose) => {
        frames.push(frame);
        choose?.("continue");
      },
    );
    expect(fetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ method: "HEAD", redirect: "manual" }),
    );
    expect(frames.at(-2)?.servers[0]?.state).toBe(
      typeof status === "number" && status < 500 ? "ready" : "startup_error",
    );
    if (typeof status === "number") expect(cancel).toHaveBeenCalledOnce();
  },
);

it("stdio は指定された PATH だけを探索し、フレームに含めない", async () => {
  const path = mkdtempSync(join(tmpdir(), "mcp-path-"));
  try {
    const address = "custom-mcp";
    writeFileSync(join(path, address + (process.platform === "win32" ? ".EXE" : "")), "", {
      mode: 0o700,
    });
    const server = { name: "cli", transport: "stdio" } as const;
    const frames: McpReadiness[] = [];
    await waitForMcp(
      [
        { server, address, path },
        { server, address, path: join(path, "missing") },
      ],
      ".",
      "a",
      "b",
      false,
      new AbortController().signal,
      (frame, choose) => {
        frames.push(frame);
        choose?.("continue");
      },
    );
    expect(frames.at(-2)?.servers.map((s) => s.state)).toEqual(["unknown", "startup_error"]);
    expect(JSON.stringify(frames)).not.toContain(path);
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
});
