import { describe, expect, it } from "vitest";
import { daemonEndpointsPath, parseDaemonEndpoints, resolveDaemonSocketPath } from "./daemon.js";

describe("Linux UDS", () => {
  const options = { platform: "linux", dataDir: "/data", runtimeDir: "/run/user/123/" };
  it("XDG_RUNTIME_DIR を優先し、長過ぎると dataDir に戻る", () => {
    expect(resolveDaemonSocketPath(options)).toMatchObject({
      socketPath: "/run/user/123/anyprojects/control.sock",
      socketDir: "/run/user/123/anyprojects",
      usedRuntimeDir: true,
    });
    expect(
      resolveDaemonSocketPath({ ...options, runtimeDir: `/${"あ".repeat(32)}` }),
    ).toMatchObject({ socketPath: "/data/control.sock", usedRuntimeDir: false });
    expect(resolveDaemonSocketPath({ ...options, platform: "darwin" }).socketPath).toBe(
      "/data/control.sock",
    );
  });
  it("長いパスには割り当てたランダムディレクトリを要求する", () => {
    const long = { platform: "linux", dataDir: `/${"d".repeat(110)}` };
    expect(() => resolveDaemonSocketPath(long)).toThrow("endpoints.json");
    expect(
      resolveDaemonSocketPath({ ...long, tempSocketDir: "/tmp/ap-123-random" }).socketPath,
    ).toBe("/tmp/ap-123-random/control.sock");
  });
  it("公開ファイルの場所と形式を検証する", () => {
    expect(daemonEndpointsPath(options)).toBe("/data/run/endpoints.json");
    expect(daemonEndpointsPath({ ...options, endpointsFileName: "test.json" })).toBe(
      "/data/test.json",
    );
    const record = {
      version: 1,
      pid: 123,
      controlSocketPath: "/a",
      mcpSocketPath: "/b",
      updatedAt: 1,
    };
    expect(parseDaemonEndpoints(JSON.stringify(record))).toEqual(record);
    for (const raw of [
      "{",
      JSON.stringify({ ...record, version: 2 }),
      JSON.stringify({ ...record, mcpSocketPath: "/a" }),
    ])
      expect(parseDaemonEndpoints(raw)).toBeNull();
  });
});

it("Windows の同一世代のローカル Named Pipe ペアだけを受け付ける", () => {
  const prefix = "\\\\.\\pipe\\anyprojects-0123456789ab-0123456789abcdef-";
  const data = {
    version: 1,
    pid: 123,
    epoch: "e",
    controlSocketPath: `${prefix}control`,
    mcpSocketPath: `${prefix}mcp`,
    updatedAt: 1,
    tempSocketDir: null,
  };
  expect(parseDaemonEndpoints(JSON.stringify(data))).toEqual(data);
  for (const mcpSocketPath of [
    "/mcp.sock",
    `${prefix}control`,
    `${prefix.replace("0123", "4567")}mcp`,
    `${prefix.replace(".", "host")}mcp`,
  ]) {
    expect(parseDaemonEndpoints(JSON.stringify({ ...data, mcpSocketPath }))).toBeNull();
  }
});
