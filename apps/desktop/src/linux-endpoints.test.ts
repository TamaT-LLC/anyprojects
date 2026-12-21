import type { DaemonEndpointsRecord } from "@anyprojects/contracts";
import { beforeEach, expect, it, vi } from "vitest";
import { linuxControlPath } from "./linux-endpoints.js";

const state = vi.hoisted(() => ({ raw: "", manifest: true, runtime: true }));
vi.mock("node:fs", () => ({
  lstatSync: (file: string) => {
    const socket = file.endsWith(".sock"),
      manifest = file.endsWith(".json");
    return {
      uid: (manifest && !state.manifest) || (file === "/xdg" && !state.runtime) ? 2 : 1,
      size: Buffer.byteLength(state.raw),
      mode: socket || manifest ? 0o600 : 0o700,
      isSocket: () => socket,
      isFile: () => manifest,
      isDirectory: () => !manifest && !socket,
    };
  },
  readFileSync: () => state.raw,
}));
const record: DaemonEndpointsRecord = {
  version: 1,
  pid: 123,
  epoch: "test",
  updatedAt: 1,
  tempSocketDir: "/tmp/ap-1-abcdef",
  controlSocketPath: "/tmp/ap-1-abcdef/control.sock",
  mcpSocketPath: "/tmp/ap-1-abcdef/mcp.sock",
};
beforeEach(() => {
  state.raw = JSON.stringify(record);
  state.manifest = true;
  state.runtime = true;
});
it("再接続時に所有者を確認し、記録、XDG、既定の順で選ぶ", () => {
  const resolve = () => linuxControlPath("/data", "  /xdg/  ", 1, "/data/control.sock");
  expect(resolve()).toBe(record.controlSocketPath);
  state.manifest = false;
  expect(resolve()).toBe("/xdg/anyprojects/control.sock");
  state.runtime = false;
  expect(resolve()).toBe("/data/control.sock");
});
it("不正な公開記録や MCP ソケットを接続先にしない", () => {
  for (const raw of [
    "{",
    JSON.stringify({ controlSocketPath: record.controlSocketPath }),
    JSON.stringify({ ...record, version: 2 }),
    JSON.stringify({ ...record, mcpSocketPath: record.controlSocketPath }),
    JSON.stringify({
      ...record,
      controlSocketPath: record.mcpSocketPath,
      mcpSocketPath: record.controlSocketPath,
    }),
    JSON.stringify({ ...record, epoch: "x".repeat(4096) }),
  ]) {
    state.raw = raw;
    expect(linuxControlPath("/data", undefined, 1, "/data/control.sock")).toBe(
      "/data/control.sock",
    );
  }
});
it("未公開なら UTF-8 で 107 バイト以内の候補だけを使う", () => {
  state.manifest = false;
  const base = `/${"あ".repeat(31)}`;
  const direct = `${base}/control.sock`;
  expect(Buffer.byteLength(direct)).toBe(107);
  expect(linuxControlPath(base, "relative", 1, direct)).toBe(direct);
  expect(linuxControlPath(`${base}x`, base, 1, `${base}x/control.sock`)).toBeNull();
  expect(linuxControlPath(`${base}x`, "/xdg", 1, `${base}x/control.sock`)).toBe(
    "/xdg/anyprojects/control.sock",
  );
});
