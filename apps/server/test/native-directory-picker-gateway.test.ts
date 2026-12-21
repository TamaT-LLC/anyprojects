import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientCommandPayload,
  type ClientFrame,
  LOCAL_WS_TOKEN_HEADER,
  type ServerFrame,
} from "@anyprojects/contracts";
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
      dataDir: dir,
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
    return { port, dir, mainDb, commandQueue };
  }

  it("ローカルフォルダと Git の選択順を保存し、重複・保護領域・無効なブランチを拒否する", async () => {
    const { port, dir, mainDb, commandQueue } = await startGateway(async () => ({
      supported: false,
      cancelled: true,
      paths: [],
    }));
    const client = await TestWsClient.connect(`ws://127.0.0.1:${port}/ws`, {
      headers: { [LOCAL_WS_TOKEN_HEADER]: "apl_test_local_token" },
    });
    cleanups.push(() => client.close());
    let seq = 0;
    const send = async (payload: ClientCommandPayload, ok = true) => {
      const commandId = `folder-${++seq}`;
      client.send({ t: "command", commandId, payload });
      const frame = await client.waitFor(
        (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
      );
      expect(frame, JSON.stringify(frame)).toMatchObject({
        t: ok ? "command.ack" : "command.error",
      });
    };
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "ap-folders-")));
    cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
    const ref = mkdtempSync(join(temp, "docs-")),
      git = mkdtempSync(join(temp, "repo-"));
    const alias = join(temp, "link");
    symlinkSync(ref, alias);
    execFileSync("git", ["init", "-b", "main", git]);
    const project = {
      type: "CreateProject",
      name: "Folders",
      projectId: "refs",
      rootPath: alias,
    } as const;
    await send(project);
    const folder = { kind: "folder", rootPath: ref, defaultBaseBranch: "", isPrimary: true };
    expect(mainDb.listRepositories("refs")).toMatchObject([folder]);
    expect(commandQueue.selectRepository("refs")).toMatchObject(folder);
    const attach = { type: "AttachRepository", projectId: "refs", rootPath: git } as const;
    await send(attach, false);
    await send({ ...attach, kind: "folder" }, false);
    await send({ ...attach, rootPath: ref }, false);
    for (const rootPath of ["/", dir, join(dir, "attachments")])
      await send({ ...attach, rootPath, kind: "folder" }, false);
    execFileSync("git", [
      "-C",
      git,
      "-c",
      "user.email=test@example.com",
      "-c",
      "user.name=Test",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    await send({ ...project, projectId: "mixed", rootPath: ref, additionalRootPaths: [git] });
    expect(commandQueue.selectRepository("mixed")).toMatchObject(folder);
    await send({ ...project, projectId: "git-first", rootPath: git, additionalRootPaths: [ref] });
    expect(commandQueue.selectRepository("git-first")).toMatchObject({
      kind: "git",
      rootPath: git,
      isPrimary: true,
    });
    expect(mainDb.listRepositories("mixed")).toContainEqual(
      expect.objectContaining({ kind: "git", isPrimary: false, defaultBaseBranch: "main" }),
    );
    const sibling = mkdtempSync(join(temp, "docs-more-"));
    await send({ ...attach, projectId: "mixed", rootPath: sibling });
    expect(mainDb.listRepositories("mixed")).toContainEqual(
      expect.objectContaining({ ...folder, isPrimary: false, rootPath: sibling }),
    );
    const child = mkdtempSync(join(alias, "nested-"));
    await send({ ...attach, rootPath: child }, false);
    await send({ ...attach, rootPath: temp }, false);
    await send({ ...project, projectId: "parent", rootPath: temp });
    await send({ ...attach, projectId: "parent", rootPath: git }, false);
    for (const [rootPath, other] of [
      [temp, git],
      [git, temp],
      [alias, child],
      [child, ref],
    ] as const) {
      await send(
        { ...project, projectId: "nested", rootPath, additionalRootPaths: [other] },
        false,
      );
      expect(mainDb.listRepositories("nested")).toEqual([]);
      expect(commandQueue.getState().projects.nested).toBeUndefined();
    }
    await send({ ...project, projectId: "bad", rootPath: git, defaultBaseBranch: "typo" }, false);
    await send({ ...project, projectId: "dup", additionalRootPaths: [ref] }, false);
    expect(mainDb.listRepositories("dup")).toEqual([]);
  });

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
