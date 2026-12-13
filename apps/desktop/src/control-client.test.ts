import { mkdtempSync, rmSync } from "node:fs";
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

async function startFakeDaemon(name: string): Promise<FakeDaemon> {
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
    socket.on("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        const request = parseControlSocketRequest(line);
        if (request) {
          requests.push(request);
          const reply = daemon.handler(request, socket);
          if (reply) {
            socket.write(encodeControlSocketLine(reply));
          }
        }
        index = buffer.indexOf("\n");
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
      await expect(client.getStatus()).resolves.toMatchObject({ pid: 7 });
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
