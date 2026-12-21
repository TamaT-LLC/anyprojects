import { expect, it, vi } from "vitest";
import { linuxControlPath } from "./linux-endpoints.js";

const state = vi.hoisted(() => ({ manifest: true, runtime: true }));
vi.mock("node:fs", () => ({
  lstatSync: (file: string) => {
    const socket = file.endsWith(".sock"),
      manifest = file.endsWith(".json");
    return {
      uid: (manifest && !state.manifest) || (file === "/xdg" && !state.runtime) ? 2 : 1,
      mode: socket || manifest ? 0o600 : 0o700,
      isSocket: () => socket,
      isFile: () => manifest,
      isDirectory: () => !manifest && !socket,
    };
  },
  readFileSync: () => JSON.stringify({ controlSocketPath: "/tmp/ap-1-xyz/control.sock" }),
}));
it("再接続時に所有者を確認し、記録、XDG、既定の順で選ぶ", () => {
  const resolve = () => linuxControlPath("/data", "/xdg", 1, "fallback");
  expect(resolve()).toBe("/tmp/ap-1-xyz/control.sock");
  state.manifest = false;
  expect(resolve()).toBe("/xdg/anyprojects/control.sock");
  state.runtime = false;
  expect(resolve()).toBe("fallback");
});
