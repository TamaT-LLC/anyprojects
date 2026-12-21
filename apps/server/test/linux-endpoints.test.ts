import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { daemonEndpointsPath, parseDaemonEndpoints } from "@anyprojects/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type AnyProjectsServerHandle,
  ServerAlreadyRunningError,
  startAnyProjectsServer,
} from "../src/server.js";

describe.runIf(process.platform === "linux")("Linux のサーバー起動", () => {
  let base: string;
  let runtime: string;
  const servers: AnyProjectsServerHandle[] = [];
  beforeEach(() => {
    base = mkdtempSync("/tmp/ap-linux-");
    runtime = join(base, "runtime");
    mkdirSync(runtime, { mode: 0o700 });
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) await server.shutdown();
    rmSync(base, { recursive: true, force: true });
  });
  async function start(dataDir: string) {
    const server = await startAnyProjectsServer({
      dataDir,
      port: 0,
      scanThreadMarkersOnStartup: false,
      env: { XDG_RUNTIME_DIR: runtime, XDG_CACHE_HOME: join(base, "cache") },
    });
    servers.push(server);
    return server;
  }
  function read(dataDir: string) {
    const path = daemonEndpointsPath({ dataDir });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dataDir, "run"))).toEqual(["endpoints.json"]);
    const record = parseDaemonEndpoints(readFileSync(path, "utf8"));
    if (!record) throw new Error("Invalid endpoints");
    return record;
  }
  it("runtime を優先し、別 dataDir の起動で既存ソケットを消さない", async () => {
    const server = await start(join(base, "one"));
    expect(server.verifyRoot.startsWith(join(base, "cache/anyprojects/verify/"))).toBe(true);
    expect(server.controlSockPath).toBe(join(runtime, "anyprojects/control.sock"));
    expect(server.mcpSockPath).toBe(join(runtime, "anyprojects/mcp.sock"));
    expect(statSync(join(runtime, "anyprojects")).mode & 0o777).toBe(0o700);
    expect(read(server.dataDir)).toMatchObject({
      pid: process.pid,
      epoch: server.epoch,
      controlSocketPath: server.controlSockPath,
      mcpSocketPath: server.mcpSockPath,
      tempSocketDir: null,
    });
    const second = await start(join(base, "two"));
    expect(second.controlSockPath).toBe(join(second.dataDir, "control.sock"));
    await server.shutdown();
    expect(existsSync(daemonEndpointsPath(server))).toBe(false);
  });
  it("runtime の空白を除き相対パスは無視する", async () => {
    const real = runtime;
    runtime = " relative/runtime ";
    const first = await start(join(base, "relative"));
    expect(first.controlSockPath).toBe(join(first.dataDir, "control.sock"));
    runtime = `  ${real}  `;
    const second = await start(join(base, "absolute"));
    expect(second.controlSockPath).toBe(join(real, "anyprojects/control.sock"));
  });
  it("不正な runtime のモードを変更せず直接配置に戻る", async () => {
    chmodSync(runtime, 0o755);
    const server = await start(join(base, "direct"));
    expect(statSync(runtime).mode & 0o777).toBe(0o755);
    expect(read(server.dataDir).mcpSocketPath).toBe(join(server.dataDir, "mcp.sock"));
  });
  it("runtime のリンクを辿らず、共有キャッシュへの書き込みを拒否する", async () => {
    const real = runtime;
    runtime = join(base, "link");
    symlinkSync(real, runtime);
    const server = await start(join(base, "direct"));
    expect(server.controlSockPath).toBe(join(server.dataDir, "control.sock"));
    expect(existsSync(join(real, "anyprojects"))).toBe(false);
    chmodSync(join(base, "cache"), 0o777);
    await expect(start(join(base, "failed"))).rejects.toThrow("writable ancestor");
  });
  it("control.sock だけが長さ制限を超える場合も実際の両パスを公開する", async () => {
    runtime = "";
    const data = join(base, "x".repeat(95 - base.length));
    const server = await start(data);
    const record = read(data);
    expect(record.controlSocketPath).toBe(join(String(record.tempSocketDir), "control.sock"));
    expect(record.mcpSocketPath).toBe(join(String(record.tempSocketDir), "mcp.sock"));
    expect(existsSync(record.controlSocketPath)).toBe(true);
    expect(existsSync(record.mcpSocketPath)).toBe(true);
    await server.simulateCrashForTest();
    await start(data);
    expect(existsSync(String(record.tempSocketDir))).toBe(false);
  });
  it("長い dataDir はロック保持者だけが前回分を回収し、再起動ごとに新しく割り当てる", async () => {
    runtime = "";
    const data = join(base, "long".repeat(30));
    const first = await start(data);
    const previous = read(data);
    const oldDir = previous.tempSocketDir;
    if (!oldDir) throw new Error("Missing temp dir");
    expect(oldDir).toMatch(/^\/tmp\/ap-\d+-\w{6}$/);
    expect(statSync(oldDir).mode & 0o777).toBe(0o700);
    await expect(start(data)).rejects.toThrow(ServerAlreadyRunningError);
    expect(read(data)).toEqual(previous);
    expect(existsSync(previous.controlSocketPath)).toBe(true);
    await first.simulateCrashForTest();
    expect(existsSync(oldDir)).toBe(true);
    const second = await start(data);
    const fresh = read(data);
    expect(fresh.tempSocketDir).not.toBe(oldDir);
    expect(existsSync(oldDir)).toBe(false);
    await second.shutdown();
    expect(existsSync(daemonEndpointsPath(second))).toBe(false);
    expect(existsSync(String(fresh.tempSocketDir))).toBe(false);
  });
  it("前回の一時ディレクトリがリンクに変わっていても辿らない", async () => {
    runtime = "";
    const data = join(base, "long".repeat(30));
    const first = await start(data);
    const dir = read(data).tempSocketDir;
    if (!dir) throw new Error("Missing temp dir");
    await first.simulateCrashForTest();
    rmSync(dir, { recursive: true });
    symlinkSync(base, dir);
    try {
      writeFileSync(join(base, "marker"), "safe");
      await start(data);
      expect(existsSync(join(base, "marker"))).toBe(true);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(dir, { force: true });
    }
  });
});
