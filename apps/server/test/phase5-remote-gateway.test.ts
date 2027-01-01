import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientCommandPayload,
  type ClientFrame,
  isPairedDeviceActive,
  LOCAL_WS_TOKEN_HEADER,
  REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ClientOptions, WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import {
  DevicePairingService,
  hashDeviceToken,
  toPairedDeviceRecord,
} from "../src/remote/pairing.js";
import { CommandQueue, normalizeClientCommand } from "../src/runtime/command-queue.js";
import { evaluatePermissionPolicyDetailed } from "../src/runtime/session-manager.js";
import { WsGateway } from "../src/ws/gateway.js";
import {
  type RemoteAuthenticator,
  WS_CLOSE_DEVICE_TOKEN_REVOKED,
  WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
  WS_CLOSE_REMOTE_AUTH_REQUIRED,
  WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
} from "../src/ws/remote-auth.js";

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
    predicate: (frame: ServerFrame, all: readonly ServerFrame[]) => boolean,
    timeoutMs = 5_000,
  ): Promise<ServerFrame> {
    for (const frame of this.frames) {
      if (predicate(frame, this.frames)) {
        return frame;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve, reject) => {
        const remaining = Math.max(1, deadline - Date.now());
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for WS frame: ${JSON.stringify(this.frames)}`));
        }, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      for (const frame of this.frames) {
        if (predicate(frame, this.frames)) {
          return frame;
        }
      }
    }
    throw new Error("Timed out waiting for WS frame");
  }

  waitForClose(timeoutMs = 5_000): Promise<{ readonly code: number; readonly reason: string }> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return Promise.resolve({ code: 1005, reason: "" });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for WS close")),
        timeoutMs,
      );
      this.ws.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString("utf8") });
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.CLOSED) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.ws.once("close", () => resolve());
      this.ws.close();
    });
  }
}

async function httpGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ readonly statusCode: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: "127.0.0.1", port, path, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

async function expectWsRejected(
  url: string,
  options: ClientOptions,
  expectedCode: number,
  expectedReason: string,
): Promise<void> {
  const ws = new WebSocket(url, options);
  const closed = await new Promise<{ readonly code: number; readonly reason: string }>(
    (resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for close")), 5_000);
      ws.once("close", (code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason: reason.toString("utf8") });
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    },
  );
  expect(closed).toEqual({ code: expectedCode, reason: expectedReason });
}

interface Harness {
  readonly mainDb: MainDb;
  readonly commandQueue: CommandQueue;
  readonly pairing: DevicePairingService;
  readonly gateway: WsGateway;
  readonly wsUrl: string;
  readonly baseWsUrl: string;
  readonly port: number;
  readonly clients: TestWsClient[];
}

const harnesses: Harness[] = [];
const tempDirs: string[] = [];

async function createHarness(requestEngineBinaryUpdate?: () => void): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "ap-remote-gw-"));
  tempDirs.push(dir);

  const mainDb = new MainDb(join(dir, "main.db"));
  const eventSink = new EventSink(mainDb);
  let clock = 1_000_000;
  const commandQueue = new CommandQueue({
    mainDb,
    eventSink,
    now: () => {
      clock += 10;
      return clock;
    },
  });
  const pairing = new DevicePairingService({ store: mainDb, now: () => Date.now() });
  const remoteAuthenticator: RemoteAuthenticator = {
    authenticate: (token) => pairing.authenticateToken(token),
    isDeviceActive: (id) => {
      const row = mainDb.getDeviceToken(id);
      return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), Date.now());
    },
  };

  const gateway = new WsGateway({
    epoch: "epoch-p5",
    ...(requestEngineBinaryUpdate ? { requestEngineBinaryUpdate } : {}),
    mainDb,
    commandQueue,
    port: 0,
    remoteAuthenticator,
  });

  gateway.setSnapshotExtrasProvider(() => {
    const pairedDevices: Record<string, ReturnType<typeof toPairedDeviceRecord>> = {};
    for (const device of pairing.listDevices()) {
      pairedDevices[device.id] = device;
    }
    return { pairedDevices };
  });

  const { port, wsUrl, baseWsUrl } = await gateway.start();
  const harness: Harness = {
    mainDb,
    commandQueue,
    pairing,
    gateway,
    wsUrl,
    baseWsUrl,
    port,
    clients: [],
  };
  harnesses.push(harness);
  return harness;
}

async function seedProjectWithPendingPermission(commandQueue: CommandQueue): Promise<{
  readonly projectId: string;
  readonly coordThreadId: string;
  readonly fullThreadId: string;
  readonly permissionId: string;
}> {
  const projectId = "proj-1";
  const coordThreadId = "coord-1";
  const fullThreadId = "coord-2";
  const turnId = "turn-1";
  const permissionId = "perm-1";

  await commandQueue.enqueue({
    source: "external",
    command: {
      type: "CreateProject",
      projectId,
      repoId: "repo-1",
      primaryThreadId: coordThreadId,
      name: "RemoteTest",
      rootPath: "/tmp/remote-test",
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    },
  });
  await commandQueue.enqueue({
    source: "external",
    command: {
      type: "SendPrompt",
      projectId,
      threadId: coordThreadId,
      turnId,
      userMessageId: "msg-1",
      text: "Run check",
    },
  });
  await commandQueue.enqueue({
    source: "runtime",
    command: {
      type: "RequestPermission",
      projectId,
      threadId: coordThreadId,
      turnId,
      permissionId,
      engineGeneration: 1,
      acpRequestId: "acp-req-1",
      toolName: "bash",
      toolKind: "execute",
      inputSummary: "ls -la",
    },
  });

  await commandQueue.enqueue({
    source: "external",
    command: {
      type: "CreateThread",
      projectId,
      threadId: fullThreadId,
      role: "coordinator",
      origin: "primary",
      preferredEngine: "claude",
      title: "Second thread",
      createWorktree: false,
    },
  });

  return { projectId, coordThreadId, fullThreadId, permissionId };
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const h = harnesses.pop();
    if (h) {
      for (const client of h.clients) {
        await client.close();
      }
      await h.gateway.close();
      h.mainDb.close();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

it.each(["local", "full", "supervisor"] as const)(
  "プロバイダー更新は購読済みの local / full のみ許可する (%s)",
  async (scope) => {
    const update = vi.fn();
    const h = await createHarness(update);
    const client = await TestWsClient.connect(
      scope === "local"
        ? h.wsUrl
        : `${h.baseWsUrl}?token=${h.pairing.issueToken({ deviceName: scope, scope }).token}`,
    );
    h.clients.push(client);
    const request = async (requestId: string) => {
      client.send({ t: "requestEngineBinaryUpdate", requestId, engine: "grok" });
      return client.waitFor((f) => f.t === "engineBinaryUpdateResult" && f.requestId === requestId);
    };
    expect(await request("early")).toMatchObject({ ok: false, error: "forbidden" });
    client.send({ t: "subscribe", projectId: "", liveThreads: [] });
    await client.waitFor((f) => f.t === "snapshot");
    h.gateway.setSafeMode({ active: true });
    expect(await request("safe")).toMatchObject({
      ok: false,
      error: scope === "supervisor" ? "forbidden" : "safe_mode",
    });
    expect(update).not.toHaveBeenCalled();
    h.gateway.setSafeMode({ active: false });
    expect(await request("ready")).toMatchObject(
      scope === "supervisor" ? { ok: false, error: "forbidden" } : { ok: true },
    );
    expect(update).toHaveBeenCalledTimes(scope === "supervisor" ? 0 : 1);
    if (scope !== "supervisor") expect(update).toHaveBeenCalledWith("grok");
  },
);

describe("クライアントとデーモンの世代差", () => {
  const future = {
    type: "FutureUnknownCommand",
    projectId: "a",
  } as unknown as ClientCommandPayload;
  it("単発監視の整理は supervisor から拒否し、full でも対象 ID を検証する", async () => {
    const h = await createHarness();
    for (const scope of ["supervisor", "full"] as const) {
      const { token } = h.pairing.issueToken({ deviceName: scope, scope });
      const client = await TestWsClient.connect(`${h.baseWsUrl}?token=${token}`);
      h.clients.push(client);
      client.send({
        t: "command",
        commandId: scope,
        payload: {
          type: "PruneStoppedPrWatch",
          projectId: "p",
          subscriptionId: "",
        },
      });
      expect(
        await client.waitFor((f) => f.t === "command.error" && f.commandId === scope),
      ).toMatchObject({
        code: scope === "supervisor" ? REMOTE_SCOPE_FORBIDDEN_ERROR_CODE : "INVALID_COMMAND",
      });
    }
  });
  it("正規化で未知のコマンドを拒否する", async () => {
    const h = await createHarness();
    expect(() =>
      normalizeClientCommand(future, h.commandQueue.getState(), () => "unused"),
    ).toThrowError(
      expect.objectContaining({ name: "CommandQueueError", code: "UNSUPPORTED_COMMAND" }),
    );
  });
  it("リモートの full 接続でも未知のコマンドと権限不足を区別する", async () => {
    const h = await createHarness();
    const { token } = h.pairing.issueToken({ deviceName: "Full Laptop", scope: "full" });
    const client = await TestWsClient.connect(`${h.baseWsUrl}?token=${token}`);
    h.clients.push(client);
    client.send({ t: "command", commandId: "cmd-unknown", payload: future });
    expect(
      await client.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-unknown"),
    ).toMatchObject({ code: "UNSUPPORTED_COMMAND" });
  });
  it("ローカル接続で未知のコマンドを拒否し、Worker の整理を永続化する", async () => {
    const h = await createHarness();
    const client = await TestWsClient.connect(h.wsUrl);
    h.clients.push(client);
    const send = (commandId: string, payload: ClientCommandPayload) => {
      client.send({ t: "command", commandId, payload });
      return client.waitFor(
        (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
      );
    };
    expect(await send("cmd-unknown", future)).toMatchObject({
      t: "command.error",
      commandId: "cmd-unknown",
      code: "UNSUPPORTED_COMMAND",
      message:
        'Unsupported command "FutureUnknownCommand". Restart the AnyProjects daemon to finish updating.',
    });
    const projectId = "a";
    const threadId = "w";
    await h.commandQueue.enqueueClientCommand("project", {
      type: "CreateProject",
      projectId,
      primaryThreadId: "main",
      name: "A",
    });
    await h.commandQueue.enqueueClientCommand("worker", {
      type: "CreateThread",
      projectId,
      threadId,
      role: "worker",
      title: "W",
      preferredEngine: "codex",
    });
    await h.commandQueue.enqueueClientCommand("archive", {
      type: "ArchiveWorkers",
      projectId,
      threadIds: [threadId],
    });
    const past = { type: "TrashPastArenas", projectId } as const;
    expect(await send("invalid-comparison", { ...past, arenaGroupIds: [""] })).toMatchObject({
      code: "INVALID_STATE",
    });
    expect(await send("empty-comparison", { ...past, arenaGroupIds: [] })).toMatchObject({
      t: "command.ack",
    });
    expect(
      await send("missing-comparison", {
        type: "ManageLibraryItem",
        projectId,
        target: { kind: "arena", arenaGroupId: "missing" },
        action: { kind: "trash" },
        expectedVersion: 0,
      }),
    ).toMatchObject({ code: "NOT_FOUND" });
    const batch = { type: "TrashArchivedWorkers", projectId } as const;
    expect(await send("invalid", { ...batch, workerThreadIds: [""] })).toMatchObject({
      code: "INVALID_STATE",
    });
    expect(await send("empty", { ...batch, workerThreadIds: [] })).toMatchObject({
      t: "command.ack",
    });
    expect(h.mainDb.readSidebar(1000100).libraryItems).toHaveLength(0);
    expect(await send("trash", batch)).toMatchObject({ t: "command.ack" });
    const target = { kind: "worker", threadId } as const;
    expect(h.mainDb.readSidebar(1000100).libraryItems).toMatchObject([{ target }]);
    expect(
      await send("restore", {
        type: "ManageLibraryItem",
        projectId,
        target,
        action: { kind: "restore" },
        expectedVersion: 1,
      }),
    ).toMatchObject({ t: "command.ack" });
    expect(h.mainDb.readSidebar(1000100).libraryItems).toHaveLength(0);
    expect(h.mainDb.readOrchestratorState().threads[threadId]?.status).toBe("archived");
  });
});

describe("WsGateway Phase 5 remote authentication and scope enforcement", () => {
  it("persists only token hash and prefix in SQLite device_tokens, never the raw token", async () => {
    const h = await createHarness();
    const issued = h.pairing.issueToken({ deviceName: "MacBook", scope: "full" });

    const rows = h.mainDb.writer.prepare("SELECT * FROM device_tokens").all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["token_hash"]).toBe(hashDeviceToken(issued.token));
    expect(rows[0]?.["token_prefix"]).toBe(issued.device.tokenPrefix);
    const dumped = JSON.stringify(rows);
    expect(dumped).not.toContain(issued.token);
    expect(dumped).not.toContain(issued.token.slice(issued.device.tokenPrefix.length));
  });

  it("requires localToken on loopback WS/HTTP and treats authenticated loopback as local", async () => {
    const h = await createHarness();
    const issued = h.pairing.issueToken({ deviceName: "Phone" });

    // Direct loopback without localToken MUST fail with 4401 / HTTP 401
    await expectWsRejected(
      h.baseWsUrl,
      {},
      WS_CLOSE_REMOTE_AUTH_REQUIRED,
      WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
    );
    const unauthHealth = await httpGet(h.port, "/health");
    expect(unauthHealth.statusCode).toBe(401);

    const client = await TestWsClient.connect(h.wsUrl);
    h.clients.push(client);
    client.send({ t: "subscribe", projectId: "", liveThreads: [] });

    const frame = await client.waitFor((f) => f.t === "snapshot");
    expect(frame.t).toBe("snapshot");
    if (frame.t === "snapshot") {
      expect(frame.state.authContext).toEqual({ mode: "local", scope: "local" });
      expect(frame.state.pairedDevices?.[issued.device.id]?.id).toBe(issued.device.id);
    }

    const health = await httpGet(h.port, "/health", {
      [LOCAL_WS_TOKEN_HEADER]: h.gateway.localWsToken,
    });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({
      ok: true,
      authContext: { mode: "local", scope: "local" },
    });
  });

  it.each([
    { label: "Tailscale-User-Login", headers: { "Tailscale-User-Login": "alice@example.com" } },
    { label: "X-Forwarded-For", headers: { "X-Forwarded-For": "100.64.0.2" } },
    { label: "Host *.ts.net", headers: { Host: "mac.tailnet.ts.net" } },
    { label: "x-anyprojects-remote: 1", headers: { "x-anyprojects-remote": "1" } },
  ])(
    "rejects remote $label requests without a valid token (WS 4401 and HTTP /health 401)",
    async ({ headers }) => {
      const h = await createHarness();
      await expectWsRejected(
        h.baseWsUrl,
        { headers },
        WS_CLOSE_REMOTE_AUTH_REQUIRED,
        WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
      );
      await expectWsRejected(
        `${h.baseWsUrl}?token=apd_invalid`,
        { headers },
        WS_CLOSE_REMOTE_AUTH_REQUIRED,
        WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
      );

      const health = await httpGet(h.port, "/health", headers);
      expect(health.statusCode).toBe(401);
      expect(JSON.parse(health.body)).toMatchObject({
        ok: false,
        error: WS_CLOSE_REMOTE_AUTH_REQUIRED_REASON,
      });
    },
  );

  it("authenticates remote clients via ?token= or Authorization: Bearer and hides pairedDevices", async () => {
    const h = await createHarness();
    const issued = h.pairing.issueToken({ deviceName: "iPad Pro", scope: "supervisor" });

    const queryClient = await TestWsClient.connect(
      `${h.baseWsUrl}?token=${encodeURIComponent(issued.token)}`,
      { headers: { "Tailscale-User-Login": "alice@ts.net" } },
    );
    h.clients.push(queryClient);
    queryClient.send({ t: "subscribe", projectId: "", liveThreads: [] });

    const snap1 = await queryClient.waitFor((f) => f.t === "snapshot");
    expect(snap1.t).toBe("snapshot");
    if (snap1.t === "snapshot") {
      expect(snap1.state.authContext).toEqual({
        mode: "remote",
        scope: "supervisor",
        deviceId: issued.device.id,
        deviceName: "iPad Pro",
      });
      expect(snap1.state.pairedDevices).toBeUndefined();
    }

    const bearerClient = await TestWsClient.connect(h.baseWsUrl, {
      headers: {
        Host: "mac.tailnet.ts.net",
        Authorization: `Bearer ${issued.token}`,
      },
    });
    h.clients.push(bearerClient);
    bearerClient.send({ t: "subscribe", projectId: "", liveThreads: [] });

    const snap2 = await bearerClient.waitFor((f) => f.t === "snapshot");
    expect(snap2.t).toBe("snapshot");
    if (snap2.t === "snapshot") {
      expect(snap2.state.authContext).toEqual({
        mode: "remote",
        scope: "supervisor",
        deviceId: issued.device.id,
        deviceName: "iPad Pro",
      });
      expect(snap2.state.pairedDevices).toBeUndefined();
    }

    const health = await httpGet(h.port, "/health", {
      Host: "mac.tailnet.ts.net",
      Authorization: `Bearer ${issued.token}`,
    });
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({
      ok: true,
      authContext: { mode: "remote", scope: "supervisor", deviceId: issued.device.id },
    });
  });

  it("enforces supervisor and full remote command scopes", async () => {
    const h = await createHarness();
    const { projectId, coordThreadId, fullThreadId, permissionId } =
      await seedProjectWithPendingPermission(h.commandQueue);

    const supToken = h.pairing.issueToken({ deviceName: "Supervisor Phone", scope: "supervisor" });
    const fullToken = h.pairing.issueToken({ deviceName: "Full Laptop", scope: "full" });

    const supClient = await TestWsClient.connect(h.baseWsUrl, {
      headers: { Authorization: `Bearer ${supToken.token}`, "x-anyprojects-remote": "1" },
    });
    const fullClient = await TestWsClient.connect(h.baseWsUrl, {
      headers: { Authorization: `Bearer ${fullToken.token}`, "x-anyprojects-remote": "1" },
    });
    h.clients.push(supClient, fullClient);
    const choose = vi.fn();
    for (const client of [supClient, fullClient]) {
      client.send({ t: "subscribe", projectId, liveThreads: [coordThreadId] });
      await client.waitFor((f) => f.t === "snapshot");
      h.gateway.broadcastMcpReadiness(
        projectId,
        {
          t: "mcpReadiness",
          attempt: 1,
          threadId: coordThreadId,
          turnId: "pending",
          phase: "timed_out",
          servers: [],
          startedAt: 1,
          timeoutMs: 5000,
          canContinue: true,
          canRetry: true,
        },
        choose,
      );
      expect(await client.waitFor((f) => f.t === "mcpReadiness")).toMatchObject({
        phase: "timed_out",
        canContinue: client === fullClient,
        canRetry: client === fullClient,
      });
    }
    const resolveFrame = {
      t: "resolveMcpReadiness",
      threadId: coordThreadId,
      turnId: "pending",
      attempt: 1,
      action: "continue",
    } as const;
    supClient.send(resolveFrame);
    supClient.send({
      t: "command",
      commandId: "sup-arena",
      payload: {
        type: "StartArena",
        projectId,
        sourceThreadId: coordThreadId,
        title: "Compare",
        prompt: "Compare",
        engines: ["claude", "codex"],
        permissionMode: "auto_trusted",
      },
    });
    expect(
      await supClient.waitFor((f) => f.t === "command.error" && f.commandId === "sup-arena"),
    ).toMatchObject({ code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE });

    expect(choose).not.toHaveBeenCalled();
    fullClient.send(resolveFrame);
    await vi.waitFor(() => expect(choose).toHaveBeenCalledWith("continue"));
    await h.commandQueue.enqueue({
      source: "external",
      command: {
        type: "CreateThread",
        projectId,
        threadId: "mode-worker",
        role: "worker",
        origin: "spawned",
        preferredEngine: "codex",
        title: "Mode worker",
        createWorktree: false,
      },
    });
    for (const payload of [
      { type: "UpdateProjectSettings", projectId, permissionMode: "auto_worktree" },
      {
        type: "UpdateThreadPermissionMode",
        projectId,
        threadId: "mode-worker",
        permissionMode: "auto_trusted",
      },
    ] as const) {
      const commandId = payload.type;
      supClient.send({ t: "command", commandId, payload });
      expect(
        await supClient.waitFor((f) => f.t === "command.error" && f.commandId === commandId),
      ).toMatchObject({ code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE });
      fullClient.send({
        t: "command",
        commandId: `${commandId}-invalid`,
        payload: { ...payload, permissionMode: "invalid" as never },
      });
      expect(
        await fullClient.waitFor(
          (f) => f.t === "command.error" && f.commandId === `${commandId}-invalid`,
        ),
      ).toMatchObject({ code: "INVALID_COMMAND" });
      fullClient.send({ t: "command", commandId: `${commandId}-full`, payload });
      expect(
        await fullClient.waitFor(
          (f) => f.t === "command.ack" && f.commandId === `${commandId}-full`,
        ),
      ).toMatchObject({ ok: true });
    }
    expect(h.commandQueue.getState().projects[projectId]?.permissionMode).toBe("auto_worktree");
    expect(h.commandQueue.getState().threads["mode-worker"]?.permissionMode).toBe("auto_trusted");

    const folderId = "folder-perm";
    const root = mkdtempSync(join(tmpdir(), "ap-folder-"));
    tempDirs.push(root);
    const docs = join(root, "docs");
    mkdirSync(docs);
    const result = evaluatePermissionPolicyDetailed({
      role: "worker",
      toolKind: "edit",
      toolName: "edit",
      rawInput: { path: join(docs, "file") },
      worktreePath: root,
      trustLevel: "untrusted",
      permissionMode: "auto_trusted",
      protectedFolderRoots: [docs],
      protectedFolderRepoIds: new Map([[docs, "docs"]]),
    });
    if (result.outcome !== "escalate") throw new Error("Expected approval");
    expect(result.escalationReason).toEqual({
      code: "unassigned_local_folder",
      folderRepoId: "docs",
      folderName: "docs",
    });
    await h.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RequestPermission",
        projectId,
        threadId: coordThreadId,
        turnId: "turn-1",
        permissionId: folderId,
        engineGeneration: 1,
        acpRequestId: folderId,
        toolName: "edit",
        toolKind: "edit",
        inputSummary: "edit docs",
        trustLevel: "untrusted",
        escalationReason: result.escalationReason,
      },
    });
    const decisionId = `decision:perm:${folderId}`;
    for (const payload of [
      { type: "ResolvePermission", projectId, permissionId: folderId, decision: "approved" },
      {
        type: "BatchResolvePermissions",
        projectId,
        permissionIds: [folderId],
        decision: "approved",
      },
      { type: "ResolveDecision", projectId, decisionId, optionId: "approve" },
    ] as const) {
      const commandId = payload.type;
      supClient.send({ t: "command", commandId, payload });
      expect(
        await supClient.waitFor((f) => f.t === "command.error" && f.commandId === commandId),
      ).toMatchObject({ code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE });
      expect(h.commandQueue.getState().permissions[folderId]?.status).toBe("pending");
    }
    supClient.send({
      t: "command",
      commandId: "deny-folder",
      payload: { type: "ResolveDecision", projectId, decisionId, optionId: "deny" },
    });
    await supClient.waitFor((f) => f.t === "command.ack" && f.commandId === "deny-folder");
    expect(h.commandQueue.getState().permissions[folderId]?.status).toBe("denied");
    supClient.send({
      t: "command",
      commandId: "cmd-sup-perm",
      payload: { type: "ResolvePermission", projectId, permissionId, decision: "approved" },
    });
    const permAck = await supClient.waitFor(
      (f) => f.t === "command.ack" && f.commandId === "cmd-sup-perm",
    );
    expect(permAck).toMatchObject({ t: "command.ack", commandId: "cmd-sup-perm", ok: true });

    supClient.send({
      t: "command",
      commandId: "cmd-sup-prompt",
      payload: {
        type: "SendPrompt",
        projectId,
        threadId: coordThreadId,
        userMessageId: "msg-sup",
        text: "blocked",
      },
    });
    expect(
      await supClient.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-sup-prompt"),
    ).toMatchObject({
      t: "command.error",
      commandId: "cmd-sup-prompt",
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });

    supClient.send({
      t: "command",
      commandId: "cmd-sup-sub",
      payload: {
        type: "CreateSubscription",
        projectId,
        name: "PRs",
        config: { source: "github_pr", repo: "owner/repo", events: ["opened"] },
      },
    });
    expect(
      await supClient.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-sup-sub"),
    ).toMatchObject({
      t: "command.error",
      commandId: "cmd-sup-sub",
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });

    fullClient.send({
      t: "command",
      commandId: "cmd-full-prompt",
      payload: {
        type: "SendPrompt",
        projectId,
        threadId: fullThreadId,
        userMessageId: "msg-full",
        text: "allowed",
      },
    });
    expect(
      await fullClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-full-prompt"),
    ).toMatchObject({ t: "command.ack", commandId: "cmd-full-prompt", ok: true });

    fullClient.send({
      t: "command",
      commandId: "cmd-full-issue",
      payload: { type: "IssueDeviceToken", deviceName: "Escalation", scope: "full" },
    });
    expect(
      await fullClient.waitFor((f) => f.t === "command.error" && f.commandId === "cmd-full-issue"),
    ).toMatchObject({
      t: "command.error",
      commandId: "cmd-full-issue",
      code: REMOTE_SCOPE_FORBIDDEN_ERROR_CODE,
    });
  });

  it("closes connections with 4403 on disconnectDevice and on live DB revocation before next frame", async () => {
    const h = await createHarness();
    const d1 = h.pairing.issueToken({ deviceName: "D1" });
    const d2 = h.pairing.issueToken({ deviceName: "D2" });

    const c1 = await TestWsClient.connect(`${h.baseWsUrl}?token=${d1.token}`);
    const c2 = await TestWsClient.connect(`${h.baseWsUrl}?token=${d2.token}`);
    h.clients.push(c1, c2);

    const closed1 = c1.waitForClose();
    expect(h.gateway.disconnectDevice(d1.device.id)).toBe(1);
    expect(await closed1).toEqual({
      code: WS_CLOSE_DEVICE_TOKEN_REVOKED,
      reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
    });

    // Revoke directly in DB without calling disconnectDevice; next client frame triggers 4403.
    h.pairing.revokeDevice(d2.device.id);
    const closed2 = c2.waitForClose();
    c2.send({ t: "subscribe", projectId: "", liveThreads: [] });
    expect(await closed2).toEqual({
      code: WS_CLOSE_DEVICE_TOKEN_REVOKED,
      reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
    });
    expect(c2.frames).toEqual([]);
  });

  it("delivers device.tokenIssued only to the issuer before command.ack and broadcasts system events to all", async () => {
    const h = await createHarness();
    const remoteIssued = h.pairing.issueToken({ deviceName: "Observer", scope: "supervisor" });

    const issuer = await TestWsClient.connect(h.wsUrl);
    const otherLocal = await TestWsClient.connect(h.wsUrl);
    const otherRemote = await TestWsClient.connect(`${h.baseWsUrl}?token=${remoteIssued.token}`);
    h.clients.push(issuer, otherLocal, otherRemote);

    const minted = h.pairing.issueToken({ deviceName: "New Device", scope: "supervisor" });
    h.gateway.setSystemCommandHandler(async () => ({ issued: minted }));

    issuer.send({
      t: "command",
      commandId: "cmd-issue",
      payload: { type: "IssueDeviceToken", deviceName: "New Device", scope: "supervisor" },
    });

    await issuer.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-issue");
    const tokenIdx = issuer.frames.findIndex(
      (f) => f.t === "device.tokenIssued" && f.commandId === "cmd-issue",
    );
    const ackIdx = issuer.frames.findIndex(
      (f) => f.t === "command.ack" && f.commandId === "cmd-issue",
    );
    expect(tokenIdx).toBeGreaterThanOrEqual(0);
    expect(ackIdx).toBeGreaterThan(tokenIdx);
    expect(issuer.frames[tokenIdx]).toEqual({
      t: "device.tokenIssued",
      commandId: "cmd-issue",
      issued: minted,
    });

    const sysEvent = {
      type: "DeviceTokenIssued" as const,
      device: minted.device,
      at: Date.now(),
    };
    h.gateway.broadcastSystemEvent(sysEvent);

    for (const client of [issuer, otherLocal]) {
      const received = await client.waitFor(
        (f) => f.t === "system" && f.event.type === "DeviceTokenIssued",
      );
      expect(received).toEqual({ t: "system", event: sysEvent });
    }

    const revokedEvent = {
      type: "DeviceTokenRevoked" as const,
      device: { ...minted.device, revokedAt: Date.now() },
      at: Date.now(),
    };
    h.gateway.broadcastSystemEvent(revokedEvent);
    for (const client of [issuer, otherLocal]) {
      const received = await client.waitFor(
        (f) => f.t === "system" && f.event.type === "DeviceTokenRevoked",
      );
      expect(received).toEqual({ t: "system", event: revokedEvent });
    }

    // Daemon-wide events still reach remote clients, while device events never do.
    const drainEvent = {
      type: "DaemonDrainChanged" as const,
      status: {
        phase: "draining" as const,
        pid: 1,
        version: "0.1.0",
        protocolVersion: 1,
        startedAt: 1,
        wsPort: h.port,
        safeMode: false,
        activeTurnCount: 0,
        pendingPermissionCount: 0,
        activeWorkerCount: 0,
      },
      at: Date.now(),
    };
    h.gateway.broadcastSystemEvent(drainEvent);
    const remoteDrain = await otherRemote.waitFor(
      (f) => f.t === "system" && f.event.type === "DaemonDrainChanged",
    );
    expect(remoteDrain).toEqual({ t: "system", event: drainEvent });
    expect(
      otherRemote.frames.some(
        (f) =>
          f.t === "system" &&
          (f.event.type === "DeviceTokenIssued" || f.event.type === "DeviceTokenRevoked"),
      ),
    ).toBe(false);
    expect(otherLocal.frames.some((f) => f.t === "device.tokenIssued")).toBe(false);
    expect(otherRemote.frames.some((f) => f.t === "device.tokenIssued")).toBe(false);
  });

  it("closes idle expired remote clients with 4403 before sending outbound frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-remote-exp-"));
    tempDirs.push(dir);
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    let nowMs = 10_000;
    const pairing = new DevicePairingService({ store: mainDb, now: () => nowMs });
    const remoteAuthenticator: RemoteAuthenticator = {
      authenticate: (token) => pairing.authenticateToken(token, nowMs),
      isDeviceActive: (id) => {
        const row = mainDb.getDeviceToken(id);
        return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), nowMs);
      },
    };
    const gateway = new WsGateway({
      epoch: "epoch-exp",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator,
    });
    const { wsUrl, baseWsUrl, port } = await gateway.start();
    const h: Harness = {
      mainDb,
      commandQueue,
      pairing,
      gateway,
      wsUrl,
      baseWsUrl,
      port,
      clients: [],
    };
    harnesses.push(h);

    const { projectId, coordThreadId } = await seedProjectWithPendingPermission(commandQueue);
    const shortLived = pairing.issueToken({
      deviceName: "Short TTL",
      scope: "supervisor",
      ttlMs: 1_000,
    });

    const remote = await TestWsClient.connect(`${baseWsUrl}?token=${shortLived.token}`);
    h.clients.push(remote);
    remote.send({ t: "subscribe", projectId, liveThreads: [coordThreadId] });
    await remote.waitFor((f) => f.t === "snapshot");

    // Advance clock past TTL without any inbound frame from the client
    nowMs += 2_000;
    const closedPromise = remote.waitForClose();
    gateway.registerLiveMessage("m-exp", projectId, coordThreadId, "turn-1");
    gateway.appendStreamDelta("m-exp", projectId, coordThreadId, "secret-after-expiry");
    gateway.flushAllStreams(true);
    gateway.broadcastSystemEvent({
      type: "TailscaleStatusUpdated",
      status: {
        installed: true,
        running: true,
        dnsName: "x.ts.net",
        tailnetIp: "100.64.0.1",
        serveUrl: "https://x.ts.net",
        serveActive: true,
      },
      at: nowMs,
    });

    expect(await closedPromise).toEqual({
      code: WS_CLOSE_DEVICE_TOKEN_REVOKED,
      reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
    });
    expect(remote.frames.some((f) => f.t === "stream")).toBe(false);
    expect(remote.frames.some((f) => f.t === "system")).toBe(false);
  });

  it("returns structured command.error on malformed command frames without crashing", async () => {
    const h = await createHarness();
    const client = await TestWsClient.connect(h.wsUrl);
    h.clients.push(client);

    client.ws.send(JSON.stringify({ t: "command", commandId: "bad-missing" }));
    expect(
      await client.waitFor((f) => f.t === "command.error" && f.commandId === "bad-missing"),
    ).toMatchObject({
      t: "command.error",
      commandId: "bad-missing",
      code: "INVALID_COMMAND",
    });

    client.ws.send(JSON.stringify({ t: "command", commandId: "bad-null", payload: null }));
    expect(
      await client.waitFor((f) => f.t === "command.error" && f.commandId === "bad-null"),
    ).toMatchObject({
      t: "command.error",
      commandId: "bad-null",
      code: "INVALID_COMMAND",
    });

    client.ws.send(JSON.stringify({ t: "command", commandId: "bad-type", payload: { type: 42 } }));
    expect(
      await client.waitFor((f) => f.t === "command.error" && f.commandId === "bad-type"),
    ).toMatchObject({
      t: "command.error",
      commandId: "bad-type",
      code: "INVALID_COMMAND",
    });
  });

  it("rejects cross-origin local WS upgrades and /health requests while allowing loopback/file:// and remote token origins", async () => {
    const h = await createHarness();
    const issued = h.pairing.issueToken({ deviceName: "Remote Origin", scope: "supervisor" });

    for (const origin of [
      "http://127.0.0.1:5173",
      "https://localhost:8443",
      "http://[::1]:5173",
      "file://",
    ]) {
      const client = await TestWsClient.connect(h.wsUrl, { headers: { Origin: origin } });
      h.clients.push(client);
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      const snap = await client.waitFor((f) => f.t === "snapshot");
      expect(snap.t).toBe("snapshot");
      if (snap.t === "snapshot") {
        expect(snap.state.authContext).toEqual({ mode: "local", scope: "local" });
      }
      const health = await httpGet(h.port, "/health", {
        Origin: origin,
        [LOCAL_WS_TOKEN_HEADER]: h.gateway.localWsToken,
      });
      expect(health.statusCode).toBe(200);
    }

    for (const badOrigin of [
      "https://evil.example",
      "http://evil.example:43120",
      "http://127.0.0.1.evil.example",
      "null",
      "",
    ]) {
      await expect(
        TestWsClient.connect(h.wsUrl, { headers: { Origin: badOrigin } }),
      ).rejects.toThrow(/403|Unexpected server response/);
      const health = await httpGet(h.port, "/health", {
        Origin: badOrigin,
        [LOCAL_WS_TOKEN_HEADER]: h.gateway.localWsToken,
      });
      expect(health.statusCode).toBe(401);
    }

    // Remote Tailscale browser origin with a valid device token is still authenticated as remote.
    const remoteClient = await TestWsClient.connect(
      `${h.baseWsUrl}?token=${encodeURIComponent(issued.token)}`,
      {
        headers: {
          Host: "mac.tailnet.ts.net",
          Origin: "https://mac.tailnet.ts.net",
        },
      },
    );
    h.clients.push(remoteClient);
    remoteClient.send({ t: "subscribe", projectId: "", liveThreads: [] });
    const remoteSnap = await remoteClient.waitFor((f) => f.t === "snapshot");
    expect(remoteSnap.t).toBe("snapshot");
    if (remoteSnap.t === "snapshot") {
      expect(remoteSnap.state.authContext?.mode).toBe("remote");
      expect(remoteSnap.state.pairedDevices).toBeUndefined();
    }
  });

  it("keeps authSweepTimer running after flushAllStreams so idle expired clients still disconnect", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ap-remote-sweep-"));
    tempDirs.push(dir);
    const mainDb = new MainDb(join(dir, "main.db"));
    const eventSink = new EventSink(mainDb);
    const commandQueue = new CommandQueue({ mainDb, eventSink });
    let nowMs = 10_000;
    const pairing = new DevicePairingService({ store: mainDb, now: () => nowMs });
    const remoteAuthenticator: RemoteAuthenticator = {
      authenticate: (token) => pairing.authenticateToken(token, nowMs),
      isDeviceActive: (id) => {
        const row = mainDb.getDeviceToken(id);
        return !!row && isPairedDeviceActive(toPairedDeviceRecord(row), nowMs);
      },
    };
    const gateway = new WsGateway({
      epoch: "epoch-sweep",
      mainDb,
      commandQueue,
      port: 0,
      remoteAuthenticator,
      authSweepIntervalMs: 25,
    });
    const { wsUrl, baseWsUrl, port } = await gateway.start();
    harnesses.push({
      mainDb,
      commandQueue,
      pairing,
      gateway,
      wsUrl,
      baseWsUrl,
      port,
      clients: [],
    });

    const shortLived = pairing.issueToken({
      deviceName: "Sweep TTL",
      scope: "supervisor",
      ttlMs: 1_000,
    });
    const remote = await TestWsClient.connect(`${baseWsUrl}?token=${shortLived.token}`);
    harnesses[harnesses.length - 1]?.clients.push(remote);

    // Flushing streams must not clear authSweepTimer.
    gateway.flushAllStreams(true);
    const closedPromise = remote.waitForClose();
    nowMs += 2_000;
    expect(await closedPromise).toEqual({
      code: WS_CLOSE_DEVICE_TOKEN_REVOKED,
      reason: WS_CLOSE_DEVICE_TOKEN_REVOKED_REASON,
    });
  });
});

describe("WS Arena preview lifecycle", () => {
  it("limits preview capabilities to the subscriber, project and lifetime of the comparison", async () => {
    const h = await createHarness();
    const { projectId, coordThreadId } = await seedProjectWithPendingPermission(h.commandQueue);
    const temp = mkdtempSync(join(tmpdir(), "ap-arena-gateway-"));
    tempDirs.push(temp);
    const arenaId = "compare";
    const worktreePath = join(temp, projectId, "a");
    mkdirSync(worktreePath, { recursive: true });
    writeFileSync(join(worktreePath, "preview.html"), "<h1>Candidate A</h1>");
    await h.commandQueue.enqueue({
      source: "external",
      command: {
        type: "StartArena",
        projectId,
        arenaGroupId: arenaId,
        sourceThreadId: coordThreadId,
        sourceSeq: 0,
        title: "Compare",
        prompt: "Improve the layout",
        baseCommit: "abc",
        contextVersion: 0,
        engines: ["codex", "claude"],
        workerThreadIds: ["a", "b"],
        initialTurnIds: ["t-a", "t-b"],
        initialUserMessageIds: ["m-a", "m-b"],
      },
    });
    await h.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId,
        worktree: {
          threadId: "a",
          repoId: "repo-1",
          worktreePath,
          branchName: "a",
          baseBranch: "main",
          baseCommit: "abc",
        },
      },
    });
    const local = await TestWsClient.connect(h.wsUrl);
    h.clients.push(local);
    const subscribe: ClientFrame = { t: "subscribe", projectId, liveThreads: [] };
    const preview: ClientFrame = { t: "requestArenaPreview", arenaId, requestId: "first" };
    const secondPath = join(temp, projectId, "b");
    mkdirSync(secondPath, { recursive: true });
    writeFileSync(join(secondPath, "preview.png"), "png");
    await h.commandQueue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId,
        worktree: {
          threadId: "b",
          repoId: "repo-1",
          worktreePath: secondPath,
          branchName: "b",
          baseBranch: "main",
          baseCommit: "abc",
        },
      },
    });
    for (const scope of ["full", "supervisor"] as const) {
      const issued = h.pairing.issueToken({ deviceName: scope, scope });
      const remote = await TestWsClient.connect(`${h.baseWsUrl}?token=${issued.token}`, {
        headers: { "Tailscale-User-Login": "tester" },
      });
      h.clients.push(remote);
      remote.send(preview);
      remote.send({ ...subscribe, projectId: "different" });
      remote.send({ ...preview, requestId: "wrong" });
      expect(
        await remote.waitFor((f) => f.t === "arenaPreview" && f.requestId === "wrong"),
      ).toMatchObject({ previews: [] });
      remote.send(subscribe);
      remote.send({ ...preview, requestId: "right" });
      const response = await remote.waitFor(
        (f) => f.t === "arenaPreview" && f.requestId === "right",
      );
      expect(response).toMatchObject({
        previews: [
          { kind: "site", srcdoc: expect.stringContaining("Candidate A") },
          { kind: "image", dataUrl: "data:image/png;base64,cG5n" },
        ],
      });
      expect(JSON.stringify(response)).not.toMatch(/localhost|127[.]0[.]0[.]1|"url"/);
      expect(remote.frames.some((f) => f.t === "arenaPreview" && f.requestId === "first")).toBe(
        false,
      );
    }
    const request = async (requestId: string) => {
      local.send({ ...preview, requestId });
      const result = await local.waitFor(
        (f) => f.t === "arenaPreview" && f.requestId === requestId,
      );
      if (result.t !== "arenaPreview") throw new Error("Missing response");
      const first = result.previews[0];
      if (!first || first.kind === "unavailable" || !first.url) return null;
      const { port, host } = new URL(first.url);
      return () => httpGet(Number(port), "/", { host, Connection: "close" });
    };
    local.send({ ...subscribe, projectId: "different" });
    expect(await request("wrong-project")).toBeNull();
    local.send(subscribe);
    const one = await request("one");
    if (!one) throw new Error("No local preview");
    expect(await one()).toMatchObject({
      statusCode: 200,
      body: expect.stringContaining("Candidate A"),
    });
    const two = await request("two");
    if (!two) throw new Error("No replacement preview");
    await expect(one()).rejects.toThrow();
    local.send({ t: "releaseArenaPreview", requestId: "one" });
    local.send(subscribe);
    expect(await two()).toMatchObject({ statusCode: 200 });
    local.send({ t: "releaseArenaPreview", requestId: "two" });
    local.send(subscribe);
    await local.waitFor((_, all) => all.filter((f) => f.t === "snapshot").length >= 4);
    await expect(two()).rejects.toThrow();
    const three = await request("three");
    if (!three) throw new Error("No preview before project switch");
    local.send({ ...subscribe, projectId: "another" });
    await local.waitFor((f) => f.t === "snapshot" && f.state.projectId === "another");
    await expect(three()).rejects.toThrow();
    local.send(subscribe);
    const four = await request("four");
    if (!four) throw new Error("No preview before discard");
    await h.commandQueue.enqueue({
      source: "external",
      command: { type: "DiscardArena", arenaGroupId: arenaId, projectId },
    });
    await expect(four()).rejects.toThrow();
    expect(await request("discarded")).toBeNull();
    for (const client of h.clients)
      if (client !== local) expect(JSON.stringify(client.frames)).not.toContain(".localhost:");
  });
});
