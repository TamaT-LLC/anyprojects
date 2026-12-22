import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runWorkspaceManifestVerification } from "../src/git/workspace-manifest.js";
import { buildLinuxBwrapArgs, createBwrapProbe } from "../src/verification/linux-bwrap.js";
import {
  detectSandboxPolicyViolation,
  resolveSandboxBackend,
  runCommandsInVerificationSandbox,
  sandboxApprovalReason,
  sandboxFingerprint,
} from "../src/verification/sandbox.js";

let root: string;
let data: string;
let sandbox: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(process.cwd(), ".bwrap-test-")));
  data = join(root, "data");
  sandbox = join(root, "sandbox");
  await Promise.all([mkdir(data), mkdir(sandbox)]);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("userns が使えても PID 隔離で失敗したら結果をキャッシュし人間の承認を求める", async () => {
  const run = vi.fn(async (_file: string, args: string[]) => {
    if (args.includes("--unshare-pid")) throw new Error("Operation not permitted");
  });
  const probe = createBwrapProbe(run);
  const result = await Promise.all([probe(), probe()]);
  expect(result).toEqual([false, false]);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls[0]).toEqual([
    "/usr/bin/bwrap",
    [
      "--die-with-parent",
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--unshare-net",
      "--",
      expect.stringMatching(/^\/(usr\/)?bin\/true$/),
    ],
  ]);
  expect(await resolveSandboxBackend(undefined, "linux", probe)).toBe("unsandboxed");
  expect(
    await resolveSandboxBackend(
      undefined,
      "linux",
      createBwrapProbe(async () => {}),
    ),
  ).toBe("linux-bwrap");
  const onApprovalRequired = vi.fn();
  const options = {
    runId: "run",
    threadId: "thread",
    projectId: "project",
    commands: [{ id: "one", label: "one", executable: "/bin/true", args: [] }],
    dataDir: data,
    workspaceDir: sandbox,
    processScope: "scope",
    verifyRoot: join(root, "verify"),
    onApprovalRequired,
  };
  const pending = await runWorkspaceManifestVerification({
    ...options,
    osSandboxAvailableOverride: await probe(),
  });
  expect(pending.status).toBe("awaiting_approval");
  expect(onApprovalRequired).toHaveBeenCalledWith(
    expect.objectContaining({
      reason: "os_sandbox_unavailable",
      sandboxMode: "human_approved_unsandboxed",
    }),
  );
  const other = process.platform === "darwin" ? "linux-bwrap" : "macos-seatbelt";
  const replay = await runWorkspaceManifestVerification({
    ...options,
    osSandboxAvailableOverride: true,
    trustLevel: "untrusted",
    approvedSnapshot: {
      manifestSha256: pending.manifestSha256,
      sandboxMode: "os_sandbox",
      reasons: sandboxApprovalReason(other, ["untrusted_thread"]),
    },
  });
  expect(replay.status).toBe("awaiting_approval");
});

it.each(["none", "loopback", "full"] as const)(
  "%s の隔離引数と実体パスのマスクを確認する",
  async (networkMode) => {
    const home = join(root, "home");
    const runtime = join(root, "runtime");
    const ssh = join(home, ".ssh");
    const npm = join(root, "npm-config");
    const docker = join(root, "docker.sock");
    await mkdir(ssh, { recursive: true });
    await mkdir(runtime);
    await writeFile(npm, "secret");
    await symlink(npm, join(home, ".npmrc"));
    await writeFile(docker, "");
    const sockets = [
      ".colima/default/docker.sock",
      ".rd/docker.sock",
      ".orbstack/run/docker.sock",
    ].map((name) => join(home, name));
    for (const path of sockets) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
    }
    await mkdir(join(data, "secrets"));
    await mkdir(join(runtime, "anyprojects"));
    await writeFile(join(data, "local-ws.token"), "test");
    await writeFile(join(data, "secrets/control.key"), "test");
    const daemonSockets = [join(data, "control.sock"), join(runtime, "anyprojects/mcp.sock")];
    for (const path of daemonSockets) await writeFile(path, "");
    const args = buildLinuxBwrapArgs({
      realSandboxDir: sandbox,
      cwd: sandbox,
      networkMode,
      realDataDir: data,
      realHomeDir: home,
      runtimeDir: runtime,
      blockedSocketPaths: [docker, ...daemonSockets],
    });
    expect(args.includes("--unshare-net")).toBe(networkMode !== "full");
    expect(args).toContain("--unshare-pid");
    expect(args.slice(-6)).toEqual(["--bind", sandbox, sandbox, "--chdir", sandbox, "--"]);
    for (const path of [ssh, runtime, data]) expect(args[args.indexOf(path) - 1]).toBe("--tmpfs");
    for (const path of daemonSockets) expect(args).not.toContain(path);
    for (const path of [npm, docker, ...sockets])
      expect(args.slice(args.indexOf(path) - 2, args.indexOf(path))).toEqual([
        "--ro-bind",
        "/dev/null",
      ]);
    expect(() =>
      buildLinuxBwrapArgs({
        realSandboxDir: sandbox,
        cwd: sandbox,
        networkMode,
        realDataDir: root,
      }),
    ).toThrow();
  },
);

it("バックエンドの違いを承認・環境指紋に反映し、ポリシー違反を区別する", () => {
  const names = ["linux-bwrap", "macos-seatbelt", "unsandboxed"] as const;
  expect(new Set(names.map((name) => sandboxFingerprint(name, []))).size).toBe(3);
  expect(
    new Set(names.map((name) => sandboxApprovalReason(name, ["full_network_requested"]))).size,
  ).toBe(3);
  for (const output of [
    "EROFS",
    "Read-only file system",
    "ENETUNREACH",
    "Network is unreachable",
    "bwrap: permission denied",
  ]) {
    expect(detectSandboxPolicyViolation({ exitCode: 1, signal: null, output })).toBe(true);
    expect(detectSandboxPolicyViolation({ exitCode: 0, signal: null, output })).toBe(false);
  }
});

it.runIf(process.platform === "linux")(
  "実際の shim と bwrap で秘密と外側のループバックを隔離する",
  async (ctx) => {
    if ((await resolveSandboxBackend()) !== "linux-bwrap") return ctx.skip();
    const key = join(data, "control.key");
    await writeFile(key, "secret");
    const outer = createServer((socket) => socket.destroy()).listen(0, "127.0.0.1");
    ctx.onTestFinished(() => new Promise<void>((resolve) => outer.close(() => resolve())));
    await once(outer, "listening");
    const address = outer.address();
    if (!address || typeof address === "string") throw new Error("Missing loopback port");
    const result = await runCommandsInVerificationSandbox({
      runId: "real",
      threadId: "thread",
      processScope: "scope",
      dataDir: data,
      verifyRoot: sandbox,
      sandboxMode: "os_sandbox",
      materializeWorkspace: async () => {},
      commands: [
        {
          id: "test",
          label: "test",
          executable: process.execPath,
          args: [
            "-e",
            `
 const fs=require("node:fs"),net=require("node:net");
 if(fs.existsSync(${JSON.stringify(key)})) process.exit(1);
 fs.writeFileSync("output","ok");
 const port=${address.port};
 const socket=net.connect(port,"127.0.0.1",()=>process.exit(2));
 socket.once("error",()=>{
   const server=net.createServer(c=>c.end()).listen(port,"127.0.0.1",()=>net.connect(port,"127.0.0.1",()=>server.close()));
 });
 `,
          ],
        },
      ],
    });
    expect(result.status, result.logBuffer.toString()).toBe("passed");
  },
);
