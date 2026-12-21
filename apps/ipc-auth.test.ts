import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControlClient } from "./desktop/src/control-client.js";
import { forwardUdsRequest, PersistentUdsTransport } from "./mcp-bridge/src/bridge-cli.js";
import { UdsMcpServer, validateUdsSocketPathLength } from "./server/src/mcp/uds-mcp-server.js";
import {
  ControlSocketServer,
  DesktopNotificationHub,
} from "./server/src/runtime/control-socket.js";
import { evaluatePermissionPolicy } from "./server/src/runtime/session-manager.js";
import { loadOrCreateControlSecret } from "./server/src/security/control-secret.js";

let dir: string;
let path: string;
const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(async () => {
  dir = await mkdtemp("/tmp/ap-auth-");
  path = join(dir, "test.sock");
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
  expect((await stat(key)).mode & 0o777).toBe(0o600);
  await chmod(key, 0o644);
  await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
  await chmod(key, 0o600);
  await writeFile(key, "!".repeat(64));
  await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
  await unlink(key);
  await symlink("missing", key);
  await expect(loadOrCreateControlSecret(dir)).rejects.toThrow();
});

it("信頼済みでも鍵と secrets ディレクトリの参照を許可しない", () => {
  for (const command of ["cat control.key", "ls /data/secrets", "cat /data/secrets/other"]) {
    expect(
      evaluatePermissionPolicy({
        role: "worker",
        toolName: "shell",
        toolKind: "execute",
        worktreePath: dir,
        trustLevel: "trusted",
        permissionMode: "auto_trusted",
        rawInput: { command },
        secretsDir: "/data/secrets",
      }),
    ).toBe("deny_secret");
  }
  expect(() =>
    validateUdsSocketPathLength(`\\\\.\\pipe\\${"a".repeat(256)}`, "linux"),
  ).not.toThrow();
});

it("ControlClient は v2 必須のサーバーで要求と購読の両接続を認証する", async () => {
  await start("control");
  const client = new ControlClient({
    socketPath: path,
    platform: "win32",
    loadSecret: async () => secret,
  });
  cleanups.push(() => client.close());
  expect((await client.getStatus()).phase).toBe("running");
  const sub = await client.subscribeNotifications(() => undefined);
  await sub.close();
});

it("POSIX の v1 接続と鍵の自動検出を併用し、鍵の破損時には v1 に戻さない", async () => {
  const key = await loadOrCreateControlSecret(dir);
  await start("control", "linux", 5000, key);
  const v1 = new ControlClient({ socketPath: path, loadSecret: () => null });
  const v2 = new ControlClient({ socketPath: path, allowPosixV1Fallback: false });
  cleanups.push(
    () => v1.close(),
    () => v2.close(),
  );
  expect((await v1.getStatus()).phase).toBe("running");
  expect((await v2.getStatus()).phase).toBe("running");
  await chmod(join(dir, "secrets/control.key"), 0o644);
  await expect(new ControlClient({ socketPath: path }).getStatus()).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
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

it.each(["control", "mcp"] as const)(
  "%s は別チャネルのサーバー証明を拒否し、hello だけを送る",
  async (channel) => {
    const received: unknown[] = [];
    await fake((msg, socket) => {
      received.push(msg);
      const sn = randomBytes(16);
      const sp = createHmac("sha256", secret)
        .update(channel === "control" ? "AP-S:mcp" : "AP-S:control")
        .update(Buffer.from(msg.cn ?? "", "hex"))
        .update(sn)
        .digest("hex");
      socket.write(encode({ kind: "auth.challenge", v: 2, sn: sn.toString("hex"), sp }));
    });
    if (channel === "control") {
      const client = new ControlClient({ socketPath: path, loadSecret: () => secret });
      await expect(client.shutdown({ force: true })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    } else {
      const bridge = new PersistentUdsTransport(path);
      try {
        await expect(bridge.request(init, 2000)).rejects.toThrow("UNAUTHORIZED");
      } finally {
        bridge.close();
      }
    }
    expect(received).toEqual([
      {
        kind: "auth.hello",
        v: 2,
        keyId: channel === "control" ? "control" : token.slice(0, 32),
        cn: expect.stringMatching(/^[a-f0-9]{32}$/),
      },
    ]);
  },
);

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

it.each(["linux", "win32"] as const)("%s の旧 daemon への再接続条件", async (platform) => {
  const received: string[] = [];
  await fake((msg, socket) => {
    received.push(msg.kind ?? "");
    socket.write(
      encode(
        msg.kind === "auth.hello"
          ? {
              kind: "response",
              id: "",
              method: null,
              ok: false,
              error: { code: "BAD_REQUEST", message: "malformed control socket request" },
            }
          : {
              kind: "response",
              id: msg.id,
              method: "status",
              ok: true,
              result: { phase: "running" },
            },
      ),
    );
  });
  const client = new ControlClient({ socketPath: path, platform, loadSecret: () => secret });
  cleanups.push(() => client.close());
  if (platform === "linux") {
    expect((await client.getStatus()).phase).toBe("running");
    expect(received).toEqual(["auth.hello", "request"]);
  } else {
    await expect(client.getStatus()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(received).toEqual(["auth.hello"]);
    const createSocket = vi.fn();
    await expect(
      new ControlClient({
        socketPath: path,
        platform,
        createSocket,
        loadSecret: () => null,
      }).getStatus(),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(createSocket).not.toHaveBeenCalled();
    await expect(
      forwardUdsRequest(path, { ...init, token: "legacy" }, 2000, platform),
    ).rejects.toThrow("UNAUTHORIZED");
  }
});
