import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { authenticateClient } from "@anyprojects/contracts/ipc-auth";
import { forwardUdsRequest, PersistentUdsTransport } from "@anyprojects/mcp-bridge/cli";
import { afterEach, beforeEach, expect, it } from "vitest";
import { computeLiveWorkspaceManifest } from "../src/git/workspace-manifest.js";
import { UdsMcpServer, validateUdsSocketPathLength } from "../src/mcp/uds-mcp-server.js";
import { openVerifiedFile } from "../src/media/verified-open.js";
import { ControlSocketServer, DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { evaluatePermissionPolicy } from "../src/runtime/session-manager.js";
import { loadOrCreateControlSecret } from "../src/security/control-secret.js";
import { SECRET_PATH_DENIAL } from "../src/security/secret-paths.js";

const windows = process.platform === "win32";
const posix = it.skipIf(windows);
let dir: string;
let path: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  dir = await mkdtemp(windows ? join(tmpdir(), "ap-auth-") : "/tmp/ap-auth-");
  path = windows
    ? `\\\\.\\pipe\\ap-auth-${randomBytes(16).toString("hex")}`
    : join(dir, "test.sock");
});
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
  await rm(dir, { recursive: true, force: true });
});

const secret = randomBytes(32);
const status = { kind: "request", id: "1", method: "status" };
const token = `${randomBytes(16).toString("hex")}.${secret.toString("hex")}`;
const init = { id: 1, method: "initialize", token } as const;
const encode = (msg: unknown) => `${JSON.stringify(msg)}\n`;
async function fake(handle: (msg: Record<string, string>, socket: Socket) => void) {
  const server = createServer((socket) => {
    createInterface({ input: socket }).on("line", (line) => handle(JSON.parse(line), socket));
  });
  server.listen(path);
  await once(server, "listening");
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
}
async function start(
  channel: "control" | "mcp",
  platform: NodeJS.Platform = "win32",
  authTimeoutMs = 5000,
  controlKey: Buffer = secret,
) {
  if (channel === "control") {
    const server = new ControlSocketServer({
      platform,
      secret: controlKey,
      authTimeoutMs,
      notifications: new DesktopNotificationHub(),
      controller: { getStatus: () => ({ phase: "running" }) } as never,
    });
    await server.listen(path);
    cleanups.push(() => server.close());
    return { keyId: "control", key: controlKey };
  }
  const server = new UdsMcpServer({
    sockPath: path,
    platform,
    authTimeoutMs,
    mainDb: { dbPath: ":memory:" } as never,
    commandQueue: {} as never,
    gitWorktree: {} as never,
  });
  await server.start();
  cleanups.push(() => server.close());
  const grant = server.issueCapabilityToken({ projectId: "p", threadId: "t", role: "coordinator" });
  return {
    keyId: grant.token.slice(0, 32),
    key: Buffer.from(grant.token.slice(33), "hex"),
    grant,
    server,
  };
}

it("鍵は同時起動・再起動で共有し、不正な権限やリンク・破損を拒否する", async () => {
  const [a, b] = await Promise.all([
    loadOrCreateControlSecret(dir),
    loadOrCreateControlSecret(dir),
  ]);
  expect(a).toHaveLength(32);
  expect(a.equals(b)).toBe(true);
  expect(await loadOrCreateControlSecret(dir)).toEqual(a);
  const key = join(dir, "secrets/control.key");
  if (!windows) {
    expect((await stat(key)).mode & 0o777).toBe(0o600);
    await chmod(key, 0o644);
    await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
    await chmod(key, 0o600);
  }
  await writeFile(key, "!".repeat(64));
  await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
  await unlink(key);
  if (windows) return;
  await symlink("missing", key);
  await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
});

function shellPolicy(
  command: string,
  secretsDir: string,
  options: { worktreePath?: string; cwd?: string; toolCwd?: string } = {},
) {
  return evaluatePermissionPolicy({
    role: "worker",
    toolName: "shell",
    toolKind: "execute",
    worktreePath: options.worktreePath ?? dir,
    trustLevel: "trusted",
    permissionMode: "auto_trusted",
    rawInput: { command, cwd: options.cwd },
    ...(options.toolCwd ? { toolCwd: options.toolCwd } : {}),
    secretsDir,
  });
}

it("信頼済みでも鍵と secrets ディレクトリの参照を許可しない", () => {
  const check = (command: string, secretsDir: string, worktreePath = dir) => {
    const outcome = shellPolicy(command, secretsDir, { worktreePath });
    expect([command, outcome]).toEqual([command, "deny_secret"]);
  };
  for (const command of ["cat control.key", "ls /data/secrets", "cat /data/secrets/other"]) {
    check(command, "/data/secrets");
  }
  const secretsDir = join(dir, "secrets");
  check(`cat "${join(secretsDir, "other")}"`, secretsDir);
  if (windows) {
    const otherDrive = /^c:/i.test(process.cwd()) ? "D:" : "C:";
    check("ls /data/secrets", "/data/secrets", `${otherDrive}\\worktree`);
    check("cat c://data/secrets/other", "C:\\data\\secrets");
    check(`cat "${join(dir, "SECRETS", "other")}"`, secretsDir);
    check("cat ~\\secrets\\other", join(homedir(), "secrets"));
    const msys = `/${dir.charAt(0).toLowerCase()}${dir.slice(2).replaceAll("\\", "/")}`;
    check(`bash -lc "cat '${msys}/secrets/other'"`, secretsDir);
  }
  expect(() =>
    validateUdsSocketPathLength(`\\\\.\\pipe\\${"a".repeat(256)}`, "linux"),
  ).not.toThrow();
});

it("file URL の参照先を復号し、鍵と secrets 配下を保護する", () => {
  for (const command of [
    "curl file:///data/secrets/other",
    "curl file:///data/%73ecrets/other",
    "curl file:///elsewhere/control.key",
    "curl file:///data%2Fsecrets/other",
    "curl FILE:///C:/elsewhere/control%2Ekey",
  ]) {
    expect(shellPolicy(command, "/data/secrets"), command).toBe("deny_secret");
  }
  const secrets = join(dir, "private data", "secrets");
  const url = pathToFileURL(join(secrets, "other")).href;
  expect(shellPolicy(`curl --url=${url}`, secrets)).toBe("deny_secret");
  expect(shellPolicy("curl file:///data/secrets-public/other", "/data/secrets")).toBe("auto_allow");
  expect(shellPolicy("curl https://example.com/control.key", secrets)).toBe("auto_allow");
});

it.runIf(windows)("MSYS の cwd を cd・入力・toolCwd から後続の相対パスへ引き継ぐ", () => {
  const secrets = "C:\\data\\secrets";
  const command = "cat secrets/other";
  expect(shellPolicy(`cd /c/data && ${command}`, secrets)).toBe("deny_secret");
  expect(shellPolicy(command, secrets, { cwd: "/c/data" })).toBe("deny_secret");
  expect(shellPolicy(command, secrets, { toolCwd: "/c/data" })).toBe("deny_secret");
  expect(shellPolicy(command, secrets, { cwd: "\\c\\data" })).toBe("deny_secret");
  expect(shellPolicy("cd sub && cat ../secrets/other", secrets, { cwd: "/c/data" })).toBe(
    "deny_secret",
  );
  expect(shellPolicy("cat public/other", secrets, { cwd: "/c/data" })).toBe("auto_allow");
  expect(shellPolicy("curl file:///C:/data/secrets/other", secrets)).toBe("deny_secret");
  const otherDrive = /^c:/i.test(process.cwd()) ? "D:" : "C:";
  expect(
    shellPolicy(`cd ${otherDrive}\\data && ${command}`, "/data/secrets", {
      toolCwd: process.cwd(),
    }),
  ).toBe("deny_secret");
});

posix("編集本文や検索パターンに鍵名や絶対パスが含まれても、対象パスだけを判定する", async () => {
  const secretsDir = join(dir, "secrets");
  const worktreePath = join(dir, "worktrees", "worker");
  const key = join(secretsDir, "control.key");
  await mkdir(worktreePath, { recursive: true });
  await loadOrCreateControlSecret(dir);
  await symlink(key, join(worktreePath, "alias"));
  await symlink(secretsDir, join(worktreePath, "linked"));
  const policy = (toolName: string, toolKind: string, rawInput: unknown) =>
    evaluatePermissionPolicy({
      role: "worker",
      worktreePath,
      toolName,
      toolKind,
      rawInput,
      secretsDir,
      trustLevel: "trusted",
      permissionMode: "auto_trusted",
    });
  const file_path = "client.ts";
  expect(policy("Edit", "edit", { file_path, old_string: "control.key", new_string: key })).toBe(
    "auto_allow",
  );
  expect(policy("Write", "write", { file_path, content: 'const name = "control.key"' })).toBe(
    "auto_allow",
  );
  expect(policy("grep", "search", { path: ".", pattern: key })).toBe("auto_allow");
  for (const command of [
    "rg -n 'control.key' client.ts",
    "grep -e control.key .",
    "rg -g '*.ts' control.key .",
    "git grep control.key",
  ]) {
    expect(policy("shell", "execute", { command }), command).toBe("auto_allow");
  }
  for (const target of [
    "secrets/control.key",
    "alias",
    "linked/another",
    "../../secrets/new",
    key,
  ]) {
    expect(policy("Edit", "edit", { file_path: target }), target).toBe("deny_secret");
    expect(policy("Write", "write", { TargetFile: target }), target).toBe("deny_secret");
    expect(policy("grep", "search", { pattern: "test", path: target }), target).toBe("deny_secret");
  }
  for (const command of [
    "grep test control.key",
    "rg -f alias client.ts",
    "echo text > linked/another",
    "grep -e pattern alias",
  ]) {
    expect(policy("shell", "execute", { command }), command).toBe("deny_secret");
  }
});

it("成果物とマニフェストは鍵を読み込む前に保護理由を返す", async () => {
  await loadOrCreateControlSecret(dir);
  expect(
    await openVerifiedFile({ rootDir: dir, relativePath: "secrets/control.key", maxBytes: 128 }),
  ).toMatchObject({ ok: false, message: SECRET_PATH_DENIAL });
  await expect(computeLiveWorkspaceManifest(dir)).rejects.toThrow(SECRET_PATH_DENIAL);
  const link = join(dir, "linked");
  await symlink(join(dir, "secrets"), link, "junction");
  await expect(computeLiveWorkspaceManifest(link, dir)).rejects.toThrow(SECRET_PATH_DENIAL);
  const worktree = join(dir, "worker");
  await mkdir(worktree);
  await writeFile(join(worktree, "code.ts"), 'const name = "control.key"');
  expect((await computeLiveWorkspaceManifest(worktree, dir)).fileCount).toBe(1);
});

posix("同じ POSIX サーバーで認証済み接続と旧クライアントの要求を処理する", async () => {
  const key = await loadOrCreateControlSecret(dir);
  await start("control", "linux", 5000, key);
  for (const legacy of [true, false]) {
    const socket = connect(path);
    try {
      await once(socket, "connect");
      if (!legacy) await authenticateClient(socket, "control", { keyId: "control", secret: key });
      const line = once(createInterface({ input: socket }), "line");
      socket.write(encode(status));
      expect(JSON.parse((await line)[0]).result.phase).toBe("running");
    } finally {
      socket.destroy();
    }
  }
});

it("Windows のブリッジは旧トークンを送らない", async () => {
  await expect(
    forwardUdsRequest(path, { ...init, token: "legacy" }, 2000, "win32"),
  ).rejects.toThrow("UNAUTHORIZED");
});

it("POSIX でも発行済み MCP トークンを平文で送る v1 要求を受け付けない", async () => {
  const result = await start("mcp", "linux");
  if (!result.grant) throw new Error();
  const socket = connect(path);
  const line = once(createInterface({ input: socket }), "line");
  socket.write(encode({ ...init, token: result.grant.token }));
  try {
    expect(JSON.parse((await line)[0]).error).toBeDefined();
  } finally {
    socket.destroy();
  }
});

it("MCP の単発・持続接続で認証し、接続後の失効も検出する", async () => {
  const result = await start("mcp");
  if (!result.grant) throw new Error();
  const request = { ...init, token: result.grant.token };
  const bridge = new PersistentUdsTransport(path);
  try {
    expect((await forwardUdsRequest(path, request)).result).toBeDefined();
    expect((await bridge.request(request, 2000)).result).toBeDefined();
    result.server.revokeThreadTokens("t");
    expect((await bridge.request(request, 2000)).error?.code).toBe(-32003);
    await expect(forwardUdsRequest(path, request)).rejects.toThrow("UNAUTHORIZED");
  } finally {
    bridge.close();
  }
});

it("MCP は control のサーバー証明を拒否し、hello だけを送る", async () => {
  const received: unknown[] = [];
  await fake((msg, socket) => {
    received.push(msg);
    const sn = randomBytes(16);
    const sp = createHmac("sha256", secret)
      .update("AP-S:control")
      .update(Buffer.from(msg.cn ?? "", "hex"))
      .update(sn)
      .digest("hex");
    socket.write(encode({ kind: "auth.challenge", v: 2, sn: sn.toString("hex"), sp }));
  });
  const bridge = new PersistentUdsTransport(path);
  try {
    await expect(bridge.request(init, 2000)).rejects.toThrow("UNAUTHORIZED");
  } finally {
    bridge.close();
  }
  expect(received).toEqual([
    {
      kind: "auth.hello",
      v: 2,
      keyId: token.slice(0, 32),
      cn: expect.stringMatching(/^[a-f0-9]{32}$/),
    },
  ]);
});

it.each(["control", "mcp"] as const)(
  "%s は不正な cp・後続 RPC・Windows の v1 を拒否する",
  async (channel) => {
    const { keyId, key } = await start(channel);
    for (const legacy of [false, true]) {
      const socket = connect(path);
      const output: string[] = [];
      const closed = once(socket, "close");
      createInterface({ input: socket }).on("line", (line) => {
        output.push(line);
        const frame = JSON.parse(line);
        if (frame.kind === "auth.challenge") {
          const cp = createHmac("sha256", key)
            .update(channel === "control" ? "AP-C:mcp" : "AP-C:control")
            .update(Buffer.alloc(16))
            .update(Buffer.from(frame.sn, "hex"))
            .digest("hex");
          socket.write(encode({ kind: "auth.prove", v: 2, cp }) + encode(status));
        }
      });
      socket.write(
        legacy
          ? encode(channel === "control" ? status : init)
          : encode({ kind: "auth.hello", v: 2, keyId, cn: "00".repeat(16) }),
      );
      await closed;
      expect(output).toHaveLength(legacy ? 1 : 2);
      expect(JSON.parse(output.at(-1) ?? "").error.message).toMatch(/unauthorized/i);
    }
  },
);

it.each(["control", "mcp"] as const)("%s は認証前の長大な行と無応答を切断する", async (channel) => {
  await start(channel, "linux", 150);
  const sockets = [connect(path), connect(path)];
  const closed = sockets.map((socket) => {
    socket.resume();
    return once(socket, "close");
  });
  sockets[0]?.write("あ".repeat(1366));
  await Promise.all(closed);
});
