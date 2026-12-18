import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ClientFrame, LOCAL_WS_TOKEN_HEADER, type ServerFrame } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { WsGateway } from "../src/ws/gateway.js";
import type { NativeDirectoryPicker } from "../src/ws/native-directory-picker.js";

class TestWsClient {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const parsed = JSON.parse(raw.toString("utf8")) as ServerFrame;
      this.frames.push(parsed);
      while (this.waiters.length > 0) {
        this.waiters.shift()?.();
      }
    });
  }

  static async connect(url: string, options?: ClientOptions): Promise<TestWsClient> {
    const ws = new WebSocket(url, options);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return new TestWsClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs = 5_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame)) return frame;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for WS frame")),
          remaining,
        );
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame)) return frame;
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

describe("WsGateway native directory picker", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function startGateway(pickNativeDirectories: NativeDirectoryPicker) {
    const dir = mkdtempSync(join(tmpdir(), "anyprojects-picker-gw-"));
    const mainDb = new MainDb(join(dir, "main.db"));
    const sink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink: sink });
    const gateway = new WsGateway({
      epoch: "test-epoch",
      mainDb,
      commandQueue,
      port: 0,
      localWsToken: "apl_test_local_token",
      pickNativeDirectories,
      remoteAuthenticator: {
        authenticate: (rawToken) =>
          rawToken === "apd_remote_full"
            ? {
                id: "dev-remote-1",
                deviceName: "Remote Laptop",
                scope: "full",
                tokenPrefix: "apd_remote",
                createdAt: Date.now(),
                expiresAt: null,
                lastUsedAt: null,
                revokedAt: null,
              }
            : null,
        isDeviceActive: () => true,
      },
    });
    const { port } = await gateway.start();
    cleanups.push(async () => {
      await gateway.close();
      mainDb.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { port };
  }

  it("invokes pickNativeDirectories for local WS clients", async () => {
    const picker = vi.fn<NativeDirectoryPicker>(async (options) => ({
      supported: true,
      cancelled: false,
      paths: [options.defaultPath ?? "/tmp/repo-a"],
    }));
    const { port } = await startGateway(picker);
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_local_token" },
    });
    cleanups.push(() => client.close());

    client.send({
      t: "requestPickRepositoryDirectories",
      requestId: "req-local-1",
      defaultPath: "/tmp/repos",
      multiple: true,
    });
    const reply = await client.waitFor(
      (f) => f.t === "repositoryDirectoryPickResult" && f.requestId === "req-local-1",
    );
    expect(reply).toEqual({
      t: "repositoryDirectoryPickResult",
      requestId: "req-local-1",
      supported: true,
      cancelled: false,
      paths: ["/tmp/repos"],
    });
    expect(picker).toHaveBeenCalledExactlyOnceWith({
      defaultPath: "/tmp/repos",
      multiple: true,
    });
  });

  it("blocks remote WS clients from opening the host folder picker and returns supported=false", async () => {
    const picker = vi.fn<NativeDirectoryPicker>(async () => ({
      supported: true,
      cancelled: false,
      paths: ["/should/not/open"],
    }));
    const { port } = await startGateway(picker);
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { authorization: "Bearer apd_remote_full" },
    });
    cleanups.push(() => client.close());

    client.send({
      t: "requestPickRepositoryDirectories",
      requestId: "req-remote-1",
      multiple: false,
    });
    const reply = await client.waitFor(
      (f) => f.t === "repositoryDirectoryPickResult" && f.requestId === "req-remote-1",
    );
    expect(reply).toEqual({
      t: "repositoryDirectoryPickResult",
      requestId: "req-remote-1",
      supported: false,
      cancelled: true,
      paths: [],
    });
    expect(picker).not.toHaveBeenCalled();
  });
});
