import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ControlSocketRequest,
  type ControlSocketServerMessage,
  type DaemonStatusSnapshot,
  type DesktopNotificationEvent,
  encodeControlSocketLine,
  parseControlSocketRequest,
} from "@anyprojects/contracts";
import { ServerHandshake } from "@anyprojects/contracts/ipc-auth";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ControlClient, ControlClientError } from "./control-client.js";
import { makeEvent, makeStatus } from "./test-fixtures.js";

type Handler = (request: ControlSocketRequest, socket: Socket) => ControlSocketServerMessage | null;

interface FakeDaemon {
  readonly socketPath: string;
  readonly requests: ControlSocketRequest[];
  readonly sockets: Set<Socket>;
  handler: Handler;
  push(message: ControlSocketServerMessage): void;
  close(): Promise<void>;
}

let dir = "";

function respondOk(request: ControlSocketRequest, result: unknown): ControlSocketServerMessage {
  return {
    kind: "response",
    id: request.id,
    method: request.method,
    ok: true,
    result,
  } as ControlSocketServerMessage;
}

async function startFakeDaemon(
  name: string,
  auth?: {
    key: Buffer;
    onFrame: (msg: Record<string, string>, socket: Socket) => void;
    rejectHello?: boolean;
  },
): Promise<FakeDaemon> {
  const socketPath = path.join(dir, `${name}.sock`);
  const requests: ControlSocketRequest[] = [];
  const sockets = new Set<Socket>();
  const daemon: FakeDaemon = {
    socketPath,
    requests,
    sockets,
    handler: (request) => respondOk(request, makeStatus()),
    push(message) {
      for (const socket of sockets) {
        socket.write(encodeControlSocketLine(message));
      }
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        server.close(() => resolve());
      }),
  };
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    const handshake =
      auth &&
      new ServerHandshake({
        channel: "control",
        lookup: (id) => (id === "control" ? auth.key : undefined),
        write: (line) => socket.write(line),
        expire: () => socket.destroy(),
      });
    socket.on("close", () => handshake?.close());
    let ready = !handshake;
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf("\n");
        auth?.onFrame(JSON.parse(line), socket);
        if (!ready && handshake) {
          if (auth?.rejectHello) continue;
          const result = handshake.receive(line);
          if (result === "denied" || result === "legacy") socket.destroy();
          ready = typeof result === "object";
          continue;
        }
        const request = parseControlSocketRequest(line);
        if (request) {
          requests.push(request);
          const reply = daemon.handler(request, socket);
          if (reply) {
            socket.write(encodeControlSocketLine(reply));
          }
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return daemon;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "apd-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ControlClient over a real Unix domain socket", () => {
  it("performs typed request/response calls with params", async () => {
    const daemon = await startFakeDaemon("rpc");
    daemon.handler = (request) => {
      switch (request.method) {
        case "drain.begin":
          return respondOk(request, makeStatus({ phase: "draining", drainReason: "update" }));
        case "shutdown":
          return respondOk(request, { accepted: true });
        case "notifications.poll":
          return respondOk(request, { events: [makeEvent({ id: "e1" })], cursor: "e1" });
        default:
          return respondOk(request, makeStatus());
      }
    };
    const client = new ControlClient({ socketPath: daemon.socketPath });
    try {
      await expect(client.getStatus()).resolves.toMatchObject({ phase: "running" });
      await expect(
        client.beginDrain({ reason: "update", pendingUpdateVersion: "2.0.0" }),
      ).resolves.toMatchObject({ phase: "draining" });
      await expect(client.shutdown({ force: false })).resolves.toEqual({ accepted: true });
      await expect(client.pollNotifications({ afterId: null, limit: 10 })).resolves.toMatchObject({
        cursor: "e1",
      });
      await client.cancelDrain();
      await client.forceInterruptAndDrain({ reason: "user" });
      expect(daemon.requests.map((request) => request.method)).toEqual([
        "status",
        "drain.begin",
        "shutdown",
        "notifications.poll",
        "drain.cancel",
        "drain.force_interrupt",
      ]);
      expect(daemon.requests[1]).toMatchObject({
        params: { reason: "update", pendingUpdateVersion: "2.0.0" },
      });
      expect(daemon.requests[0]).not.toHaveProperty("params");
      // All calls reuse one shared connection.
      expect(daemon.sockets.size).toBe(1);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("reassembles responses split across chunks and batched in one chunk", async () => {
    const daemon = await startFakeDaemon("chunks");
    const pendingIds: string[] = [];
    daemon.handler = (request, socket) => {
      pendingIds.push(request.id);
      if (pendingIds.length === 2) {
        const lines = pendingIds
          .map((id) =>
            encodeControlSocketLine({
              kind: "response",
              id,
              method: "status",
              ok: true,
              result: makeStatus({ version: "日本語-✓" }),
            }),
          )
          .join("");
        const bytes = Buffer.from(lines, "utf8");
        // Split inside a multi-byte character to exercise UTF-8 reassembly.
        const cut = bytes.indexOf(Buffer.from("本", "utf8")) + 1;
        socket.write(bytes.subarray(0, cut));
        setTimeout(() => socket.write(bytes.subarray(cut)), 20);
      }
      return null;
    };
    const client = new ControlClient({ socketPath: daemon.socketPath });
    try {
      const [a, b] = await Promise.all([client.getStatus(), client.getStatus()]);
      expect(a.version).toBe("日本語-✓");
      expect(b.version).toBe("日本語-✓");
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("rejects error responses with the daemon error code", async () => {
    const daemon = await startFakeDaemon("errors");
    daemon.handler = (request) => ({
      kind: "response",
      id: request.id,
      method: request.method,
      ok: false,
      error: { code: "INVALID_PHASE", message: "turns still running" },
    });
    const client = new ControlClient({ socketPath: daemon.socketPath });
    try {
      const error = await client.shutdown().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ControlClientError);
      expect(error).toMatchObject({ code: "INVALID_PHASE", method: "shutdown" });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("times out unanswered requests and keeps the connection usable", async () => {
    const daemon = await startFakeDaemon("timeout");
    let answer = false;
    daemon.handler = (request) => (answer ? respondOk(request, makeStatus()) : null);
    const client = new ControlClient({ socketPath: daemon.socketPath, requestTimeoutMs: 50 });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "TIMEOUT" });
      answer = true;
      await expect(client.getStatus()).resolves.toMatchObject({ phase: "running" });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("fails pending requests on disconnect and reconnects lazily", async () => {
    const daemon = await startFakeDaemon("disconnect");
    let drop = true;
    daemon.handler = (request, socket) => {
      if (drop) {
        drop = false;
        socket.destroy();
        return null;
      }
      return respondOk(request, makeStatus({ pid: 7 }));
    };
    const client = new ControlClient({ socketPath: daemon.socketPath });
    try {
      await expect(client.getStatus()).rejects.toMatchObject({ code: "DISCONNECTED" });
      // Concurrent requests after disconnect must coalesce onto a single shared reconnect socket.
      const [first, second] = await Promise.all([client.getStatus(), client.getStatus()]);
      expect(first).toMatchObject({ pid: 7 });
      expect(second).toMatchObject({ pid: 7 });
      expect(daemon.sockets.size).toBe(1);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("reports CONNECT_FAILED when no daemon is listening", async () => {
    const client = new ControlClient({ socketPath: path.join(dir, "missing.sock") });
    await expect(client.getStatus()).rejects.toMatchObject({ code: "CONNECT_FAILED" });
  });

  it("delivers notification and status pushes to subscribers and reports closure", async () => {
    const daemon = await startFakeDaemon("subscribe");
    daemon.handler = (request, socket) => {
      if (request.method !== "notifications.subscribe") {
        return respondOk(request, makeStatus());
      }
      // Push immediately after the ack in the same chunk.
      socket.write(
        encodeControlSocketLine(respondOk(request, { subscribed: true })) +
          encodeControlSocketLine({
            kind: "push",
            topic: "notification",
            event: makeEvent({ id: "n1", kind: "untrusted_approval" }),
          }),
      );
      return null;
    };
    const client = new ControlClient({ socketPath: daemon.socketPath });
    const events: DesktopNotificationEvent[] = [];
    const statuses: DaemonStatusSnapshot[] = [];
    let closeReported = false;
    try {
      const subscription = await client.subscribeNotifications(
        (event) => events.push(event),
        (status) => statuses.push(status),
        { onClose: () => (closeReported = true) },
      );
      await expect.poll(() => events.length).toBe(1);
      daemon.push({ kind: "push", topic: "status", status: makeStatus({ activeTurnCount: 3 }) });
      await expect.poll(() => statuses.length).toBe(1);
      expect(statuses[0]?.activeTurnCount).toBe(3);
      expect(events[0]).toMatchObject({ id: "n1", kind: "untrusted_approval" });
      for (const socket of daemon.sockets) {
        socket.end();
      }
      await expect(subscription.closed).resolves.toBeNull();
      expect(closeReported).toBe(true);
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it("closes subscriptions cleanly from the client side", async () => {
    const daemon = await startFakeDaemon("unsubscribe");
    daemon.handler = (request) => respondOk(request, { subscribed: true });
    const client = new ControlClient({ socketPath: daemon.socketPath });
    try {
      const subscription = await client.subscribeNotifications(() => undefined);
      await subscription.close();
      await expect(subscription.closed).resolves.toBeNull();
      await expect.poll(() => daemon.sockets.size).toBe(0);
    } finally {
      await client.close();
      await daemon.close();
    }
  });
});

describe("制御ソケットの相互認証", () => {
  const key = randomBytes(32);
  function provision() {
    const dataDir = path.join(dir, "data");
    mkdirSync(path.join(dataDir, "secrets"), { recursive: true, mode: 0o700 });
    const keyPath = path.join(dataDir, "secrets", "control.key");
    writeFileSync(keyPath, key.toString("hex"), { mode: 0o600 });
    return { dataDir, keyPath };
  }

  it("dataDir の外にあるソケットでも要求と購読をそれぞれ v2 で認証する", async () => {
    const { dataDir, keyPath } = provision();
    const frames: string[] = [];
    const daemon = await startFakeDaemon("runtime", {
      key,
      onFrame: (msg) => frames.push(msg.kind ?? ""),
    });
    const client = new ControlClient({ socketPath: daemon.socketPath, dataDir });
    try {
      await client.getStatus();
      const sub = await client.subscribeNotifications(() => undefined);
      await sub.close();
      expect(frames).toEqual([
        "auth.hello",
        "auth.prove",
        "request",
        "auth.hello",
        "auth.prove",
        "request",
      ]);
      await client.close();
      chmodSync(keyPath, 0o644);
      await expect(client.getStatus()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    } finally {
      await client.close();
      await daemon.close();
    }
  });

  it.each(["secret", "secretKeyPath"] as const)(
    "明示的な %s で Windows モードの接続を認証する",
    async (source) => {
      const { keyPath } = provision();
      const frames: string[] = [];
      const daemon = await startFakeDaemon("explicit", {
        key,
        onFrame: (msg) => frames.push(msg.kind ?? ""),
      });
      const client = new ControlClient({
        socketPath: daemon.socketPath,
        platform: "win32",
        ...(source === "secret" ? { secret: key } : { secretKeyPath: keyPath }),
      });
      try {
        await client.getStatus();
        expect(frames).toEqual(["auth.hello", "auth.prove", "request"]);
        expect(daemon.requests).toHaveLength(1);
      } finally {
        await client.close();
        await daemon.close();
      }
    },
  );

  it.each(["BAD_REQUEST", "UNSUPPORTED_PROTOCOL", "wrong-channel"])(
    "%s を返す相手には hello 以外を送らず再接続しない",
    async (error) => {
      const { dataDir } = provision();
      const frames: unknown[] = [];
      const daemon = await startFakeDaemon("rogue", {
        key,
        rejectHello: true,
        onFrame: (msg, socket) => {
          frames.push(msg);
          const sn = randomBytes(16);
          const sp = createHmac("sha256", key)
            .update("AP-S:mcp")
            .update(Buffer.from(msg.cn ?? "", "hex"))
            .update(sn)
            .digest("hex");
          const reply =
            error === "wrong-channel"
              ? { kind: "auth.challenge", v: 2, sn: sn.toString("hex"), sp }
              : {
                  kind: "response",
                  id: "",
                  method: null,
                  ok: false,
                  error: { code: error, message: "malformed control socket request" },
                };
          socket.write(`${JSON.stringify(reply)}\n`);
        },
      });
      const client = new ControlClient({
        socketPath: daemon.socketPath,
        platform: "linux",
        dataDir,
      });
      try {
        await expect(client.shutdown({ force: true })).rejects.toMatchObject({
          code: "UNAUTHORIZED",
        });
        expect(frames).toEqual([
          {
            kind: "auth.hello",
            v: 2,
            keyId: "control",
            cn: expect.stringMatching(/^[a-f0-9]{32}$/),
          },
        ]);
      } finally {
        await client.close();
        await daemon.close();
      }
    },
  );

  it("鍵のない POSIX だけが v1 を使用し、ソケットの隣の鍵を参照しない", async () => {
    const daemon = await startFakeDaemon("legacy");
    mkdirSync(path.join(dir, "secrets"));
    writeFileSync(path.join(dir, "secrets/control.key"), "broken");
    const options = { socketPath: daemon.socketPath, dataDir: path.join(dir, "old") };
    const client = new ControlClient(options);
    try {
      await client.getStatus();
      await expect(
        new ControlClient({ ...options, platform: "win32" }).getStatus(),
      ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
      expect(daemon.requests).toHaveLength(1);
    } finally {
      await client.close();
      await daemon.close();
    }
  });
});
