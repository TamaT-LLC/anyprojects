import { mkdtemp, rm, stat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import {
  CONTROL_SOCKET_PROTOCOL_VERSION,
  type ControlSocketServerMessage,
  type DaemonStatusSnapshot,
  type DrainBeginParams,
  parseControlSocketServerMessage,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ControlSocketDaemonController,
  ControlSocketMethodError,
  ControlSocketServer,
  DesktopNotificationHub,
} from "../src/runtime/control-socket.js";

const BASE_STATUS: DaemonStatusSnapshot = {
  phase: "running",
  pid: 4242,
  version: "0.1.0",
  protocolVersion: CONTROL_SOCKET_PROTOCOL_VERSION,
  startedAt: 1,
  wsPort: 4317,
  safeMode: false,
  activeTurnCount: 1,
  pendingPermissionCount: 0,
  activeWorkerCount: 0,
};

class FakeController implements ControlSocketDaemonController {
  status: DaemonStatusSnapshot = BASE_STATUS;
  readonly shutdownRequests: { force: boolean }[] = [];
  readonly drainCalls: DrainBeginParams[] = [];
  failCancelWith: Error | null = null;

  getStatus(): DaemonStatusSnapshot {
    return this.status;
  }
  async beginDrain(params: DrainBeginParams): Promise<DaemonStatusSnapshot> {
    if (this.status.phase === "shutting_down") {
      throw new ControlSocketMethodError("INVALID_PHASE", "Daemon is already shutting down");
    }
    this.drainCalls.push(params);
    this.status = {
      ...this.status,
      phase: "draining",
      drainStartedAt: 10,
      ...(params.reason !== undefined ? { drainReason: params.reason } : {}),
      ...(params.pendingUpdateVersion !== undefined
        ? { pendingUpdateVersion: params.pendingUpdateVersion }
        : {}),
    };
    return this.status;
  }
  async cancelDrain(): Promise<DaemonStatusSnapshot> {
    if (this.failCancelWith) {
      throw this.failCancelWith;
    }
    if (this.status.phase === "shutting_down") {
      throw new ControlSocketMethodError("INVALID_PHASE", "Daemon is already shutting down");
    }
    this.status = { ...BASE_STATUS, activeTurnCount: this.status.activeTurnCount };
    return this.status;
  }
  async forceInterruptAndDrain(): Promise<DaemonStatusSnapshot> {
    this.status = { ...this.status, phase: "draining", activeTurnCount: 0 };
    return this.status;
  }
  markShuttingDown(): void {
    this.status = { ...this.status, phase: "shutting_down" };
  }
  requestShutdown(params: { readonly force: boolean }): void {
    this.shutdownRequests.push({ force: params.force });
  }
}

class LineClient {
  private buffer = "";
  private readonly queue: ControlSocketServerMessage[] = [];
  private waiters: ((message: ControlSocketServerMessage) => void)[] = [];

  constructor(readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      let newline = this.buffer.indexOf("\n");
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        const message = parseControlSocketServerMessage(line);
        if (message) {
          const waiter = this.waiters.shift();
          if (waiter) {
            waiter(message);
          } else {
            this.queue.push(message);
          }
        }
        newline = this.buffer.indexOf("\n");
      }
    });
  }

  static async open(sockPath: string): Promise<LineClient> {
    const socket = connect(sockPath);
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    return new LineClient(socket);
  }

  next(): Promise<ControlSocketServerMessage> {
    const queued = this.queue.shift();
    if (queued) {
      return Promise.resolve(queued);
    }
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  sendRaw(line: string): void {
    this.socket.write(`${line}\n`);
  }

  async request(id: string, method: string, params?: unknown) {
    this.sendRaw(
      JSON.stringify({ kind: "request", id, method, ...(params !== undefined ? { params } : {}) }),
    );
    const message = await this.next();
    if (message.kind !== "response") {
      throw new Error(`expected response, got ${JSON.stringify(message)}`);
    }
    return message;
  }

  close(): void {
    this.socket.destroy();
  }
}

let cleanup: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const fn of cleanup.reverse()) {
    await fn();
  }
  cleanup = [];
});

async function startServer(options: { capacity?: number } = {}) {
  const dir = await mkdtemp(join("/tmp", "apcs-"));
  const sockPath = join(dir, "control.sock");
  const controller = new FakeController();
  let clock = 1000;
  const notifications = new DesktopNotificationHub({
    ...(options.capacity !== undefined ? { capacity: options.capacity } : {}),
    now: () => {
      clock += 1;
      return clock;
    },
  });
  const server = new ControlSocketServer({ controller, notifications });
  await server.listen(sockPath);
  const client = await LineClient.open(sockPath);
  cleanup.push(async () => {
    client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { sockPath, controller, notifications, server, client };
}

function publishPermission(hub: DesktopNotificationHub, title: string) {
  return hub.publish({ kind: "permission_requested", projectId: "p1", title, body: "body" });
}

function waitTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("ControlSocketServer over a real UDS", () => {
  it("creates a 0600 socket and answers status", async () => {
    const { sockPath, client } = await startServer();
    expect((await stat(sockPath)).mode & 0o777).toBe(0o600);
    const response = await client.request("r1", "status");
    expect(response).toEqual({
      kind: "response",
      id: "r1",
      method: "status",
      ok: true,
      result: BASE_STATUS,
    });
  });

  it("begins, cancels and force-interrupts a drain", async () => {
    const { controller, client } = await startServer();
    const begin = await client.request("d1", "drain.begin", {
      reason: "update",
      pendingUpdateVersion: "0.2.0",
    });
    expect(begin.ok && begin.result).toMatchObject({
      phase: "draining",
      drainReason: "update",
      pendingUpdateVersion: "0.2.0",
    });
    expect(controller.drainCalls).toEqual([{ reason: "update", pendingUpdateVersion: "0.2.0" }]);

    const cancel = await client.request("d2", "drain.cancel");
    expect(cancel.ok && cancel.result).toMatchObject({ phase: "running" });

    const force = await client.request("d3", "drain.force_interrupt", { reason: "now" });
    expect(force.ok && force.result).toMatchObject({ phase: "draining", activeTurnCount: 0 });

    const bad = await client.request("d4", "drain.begin", { reason: 42 });
    expect(bad).toMatchObject({ ok: false, method: "drain.begin", error: { code: "BAD_REQUEST" } });
  });

  it("rejects shutdown until the drain is ready, then accepts and requests it after replying", async () => {
    const { controller, client } = await startServer();
    const early = await client.request("s1", "shutdown");
    expect(early).toMatchObject({
      ok: false,
      method: "shutdown",
      error: { code: "INVALID_PHASE" },
    });

    await client.request("s2", "drain.begin", {});
    const stillBusy = await client.request("s3", "shutdown", { force: false });
    expect(stillBusy).toMatchObject({ ok: false, error: { code: "INVALID_PHASE" } });

    controller.status = { ...controller.status, activeTurnCount: 0 };
    const accepted = await client.request("s4", "shutdown");
    expect(accepted).toEqual({
      kind: "response",
      id: "s4",
      method: "shutdown",
      ok: true,
      result: { accepted: true },
    });
    await waitTick();
    expect(controller.shutdownRequests).toEqual([{ force: false }]);
  });

  it("accepts a forced shutdown while running", async () => {
    const { controller, client } = await startServer();
    const accepted = await client.request("f1", "shutdown", { force: true });
    expect(accepted.ok).toBe(true);
    await waitTick();
    expect(controller.shutdownRequests).toEqual([{ force: true }]);
  });

  it("maps malformed lines, unknown methods and controller errors", async () => {
    const { controller, client } = await startServer();
    client.sendRaw("{not json");
    expect(await client.next()).toMatchObject({
      kind: "response",
      id: "",
      method: null,
      ok: false,
      error: { code: "BAD_REQUEST" },
    });

    client.sendRaw(JSON.stringify({ kind: "request", id: "m1", method: "status", params: [1] }));
    expect(await client.next()).toMatchObject({ id: "m1", error: { code: "BAD_REQUEST" } });

    const unknown = await client.request("u1", "reboot");
    expect(unknown).toMatchObject({ id: "u1", method: null, error: { code: "UNKNOWN_METHOD" } });

    controller.failCancelWith = new ControlSocketMethodError("INVALID_PHASE", "not draining");
    expect(await client.request("e1", "drain.cancel")).toMatchObject({
      method: "drain.cancel",
      error: { code: "INVALID_PHASE", message: "not draining" },
    });

    controller.failCancelWith = new Error("disk on fire");
    expect(await client.request("e2", "drain.cancel")).toMatchObject({
      error: { code: "INTERNAL", message: "disk on fire" },
    });
  });

  it("pages notifications with afterId and limit", async () => {
    const { notifications, client } = await startServer();
    const empty = await client.request("p0", "notifications.poll");
    expect(empty.ok && empty.result).toEqual({ events: [], cursor: null });

    const published = ["a", "b", "c", "d", "e"].map((title) =>
      publishPermission(notifications, title),
    );
    const firstPage = await client.request("p1", "notifications.poll", { limit: 2 });
    expect(firstPage.ok && firstPage.result).toEqual({
      events: published.slice(0, 2),
      cursor: published[1]?.id,
    });

    const secondPage = await client.request("p2", "notifications.poll", {
      afterId: published[1]?.id,
      limit: 2,
    });
    expect(secondPage.ok && secondPage.result).toMatchObject({
      events: published.slice(2, 4),
      cursor: published[3]?.id,
    });

    const rest = await client.request("p3", "notifications.poll", { afterId: published[3]?.id });
    expect(rest.ok && rest.result).toMatchObject({
      events: [published[4]],
      cursor: published[4]?.id,
    });

    const drained = await client.request("p4", "notifications.poll", { afterId: published[4]?.id });
    expect(drained.ok && drained.result).toEqual({ events: [], cursor: published[4]?.id });

    expect(published.map((event) => event.createdAt)).toEqual([1001, 1002, 1003, 1004, 1005]);
    expect([...published.map((event) => event.id)].sort()).toEqual(
      published.map((event) => event.id),
    );

    const badLimit = await client.request("p5", "notifications.poll", { limit: "3" });
    expect(badLimit).toMatchObject({ error: { code: "BAD_REQUEST" } });
  });

  it("evicts the oldest notifications beyond capacity", async () => {
    const { notifications, client } = await startServer({ capacity: 3 });
    const published = ["1", "2", "3", "4", "5"].map((title) =>
      publishPermission(notifications, title),
    );
    const all = await client.request("r1", "notifications.poll");
    expect(all.ok && all.result).toEqual({
      events: published.slice(2),
      cursor: published[4]?.id,
    });
    const afterEvicted = await client.request("r2", "notifications.poll", {
      afterId: published[0]?.id,
    });
    expect(afterEvicted.ok && afterEvicted.result).toMatchObject({ events: published.slice(2) });
  });

  it("pushes live notifications and status to subscribed sessions only", async () => {
    const { sockPath, notifications, server, client } = await startServer();
    const other = await LineClient.open(sockPath);
    cleanup.push(async () => other.close());

    const subscribed = await client.request("n1", "notifications.subscribe");
    expect(subscribed).toMatchObject({ ok: true, result: { subscribed: true } });

    const event = notifications.publish({
      kind: "drain_ready",
      projectId: null,
      title: "Ready",
      body: "Drain complete",
      createdAt: 5,
    });
    expect(event.createdAt).toBe(5);
    expect(await client.next()).toEqual({ kind: "push", topic: "notification", event });

    const status = { ...BASE_STATUS, phase: "draining" as const };
    server.pushStatus(status);
    expect(await client.next()).toEqual({ kind: "push", topic: "status", status });

    // The unsubscribed session receives nothing but its own response.
    const ping = await other.request("o1", "status");
    expect(ping.id).toBe("o1");
  });

  it("stops pushing after the session closes and unlinks the socket on close", async () => {
    const dir = await mkdtemp(join("/tmp", "apcs-"));
    const sockPath = join(dir, "control.sock");
    const notifications = new DesktopNotificationHub();
    const server = new ControlSocketServer({ controller: new FakeController(), notifications });
    await server.listen(sockPath);
    try {
      const lines: string[] = [];
      const session = server.createSession((line) => lines.push(line));
      await session.handleLine(
        JSON.stringify({ kind: "request", id: "x", method: "notifications.subscribe" }),
      );
      publishPermission(notifications, "one");
      session.close();
      publishPermission(notifications, "two");
      expect(lines).toHaveLength(2);
      expect(lines.every((line) => line.endsWith("\n"))).toBe(true);
    } finally {
      await server.close();
      await expect(stat(sockPath)).rejects.toThrow();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects socket paths beyond the platform sun_path limit", async () => {
    const server = new ControlSocketServer({
      controller: new FakeController(),
      notifications: new DesktopNotificationHub(),
      platform: "darwin",
    });
    await expect(server.listen(`/tmp/${"x".repeat(120)}.sock`)).rejects.toThrow(/sun_path/);
  });

  it("marks shutting_down synchronously on shutdown before pipelined drain.cancel can run", async () => {
    const { controller, client } = await startServer();
    controller.status = { ...controller.status, phase: "draining", activeTurnCount: 0 };

    // Pipeline shutdown + drain.cancel in a single write
    client.socket.write(
      `${JSON.stringify({ kind: "request", id: "shut-sync", method: "shutdown" })}\n` +
        `${JSON.stringify({ kind: "request", id: "cancel-after", method: "drain.cancel" })}\n`,
    );

    const first = await client.next();
    const second = await client.next();
    expect(first).toEqual({
      kind: "response",
      id: "shut-sync",
      method: "shutdown",
      ok: true,
      result: { accepted: true },
    });
    expect(second).toMatchObject({
      kind: "response",
      id: "cancel-after",
      method: "drain.cancel",
      ok: false,
      error: { code: "INVALID_PHASE" },
    });
    expect(controller.getStatus().phase).toBe("shutting_down");
  });

  it("closes active notification-subscribed sockets promptly on server.close()", async () => {
    const { server, client, sockPath } = await startServer();
    const sub = await client.request("sub-open", "notifications.subscribe");
    expect(sub.ok).toBe(true);

    const closed = new Promise<void>((resolve) => {
      client.socket.once("close", () => resolve());
    });
    await server.close();
    await closed;
    await expect(stat(sockPath)).rejects.toThrow();
  });
});
