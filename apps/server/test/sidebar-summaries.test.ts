import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHAT_SCOPE,
  type ClientCommandPayload,
  type ClientFrame,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { type AnyProjectsServerHandle, startAnyProjectsServer } from "../src/server.js";

const tempDirs: string[] = [];
const activeServers: AnyProjectsServerHandle[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempGitRepo(baseDir: string, name: string): string {
  const repoPath = join(baseDir, name);
  execFileSync("git", ["init", "-b", "main", repoPath]);
  execFileSync("git", ["-C", repoPath, "config", "user.name", "Sidebar Test"]);
  execFileSync("git", ["-C", repoPath, "config", "user.email", "sidebar@anyprojects.local"]);
  writeFileSync(join(repoPath, "README.md"), `${name}\n`, "utf8");
  execFileSync("git", ["-C", repoPath, "add", "."]);
  execFileSync("git", ["-C", repoPath, "commit", "-m", "init"]);
  return repoPath;
}

class WsTestClient {
  readonly ws: WebSocket;
  readonly frames: ServerFrame[] = [];
  private readonly waiters: Array<() => void> = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw) => {
      const frame = JSON.parse(raw.toString("utf8")) as ServerFrame;
      this.frames.push(frame);
      while (this.waiters.length > 0) {
        this.waiters.shift()?.();
      }
    });
  }

  static async connect(wsUrl: string): Promise<WsTestClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", (err) => reject(err));
    });
    return new WsTestClient(ws);
  }

  send(frame: ClientFrame): void {
    this.ws.send(JSON.stringify(frame));
  }

  async waitFor(
    predicate: (frame: ServerFrame) => boolean,
    timeoutMs = 5_000,
  ): Promise<ServerFrame> {
    const existing = this.frames.find(predicate);
    if (existing) {
      return existing;
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((resolve) => {
        const remaining = Math.max(10, deadline - Date.now());
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      const hit = this.frames.find(predicate);
      if (hit) {
        return hit;
      }
    }
    throw new Error("Timed out waiting for matching WS frame");
  }

  close(): void {
    this.ws.close();
  }
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.shutdown();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Cross-project threadSummaries snapshots & WS push", () => {
  it("全端末の一覧から非表示にして再購読を未所属へ戻し、ローカルのリポジトリや作業ツリーを保持する", async () => {
    const baseDir = makeTempDir("anyprojects-library-");
    const repo = createTempGitRepo(baseDir, "repo");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
    const worktree = join(baseDir, "worktree");
    git("worktree", "add", "--quiet", "-b", "in-progress", worktree);
    git("update-ref", "refs/anyprojects/checkpoints/main/t1", "HEAD");
    writeFileSync(join(worktree, "local.txt"), "untracked");
    writeFileSync(join(repo, "README.md"), "staged");
    git("add", "README.md");
    writeFileSync(join(repo, "README.md"), "working");
    const repoState = () => ({
      refs: git("show-ref"),
      index: git("ls-files", "--stage"),
      worktrees: git("worktree", "list", "--porcelain"),
      main: readFileSync(join(repo, "README.md"), "utf8"),
      local: readFileSync(join(worktree, "local.txt"), "utf8"),
    });
    const before = repoState();
    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
    });
    activeServers.push(server);
    const owner = await WsTestClient.connect(server.wsUrl);
    const other = await WsTestClient.connect(server.wsUrl);
    const command = async (commandId: string, payload: ClientCommandPayload) => {
      owner.send({ t: "command", commandId, payload });
      const receipt = await owner.waitFor(
        (f) => (f.t === "command.ack" || f.t === "command.error") && f.commandId === commandId,
      );
      expect(receipt).toMatchObject({ t: "command.ack", ok: true });
    };
    const item = {
      type: "ManageLibraryItem",
      projectId: "p",
      target: { kind: "project" },
    } as const;
    try {
      owner.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
      await owner.waitFor((f) => f.t === "snapshot");
      await command("create", {
        type: "CreateProject",
        projectId: "p",
        primaryThreadId: "main",
        repoId: "r",
        name: "Sample",
        rootPath: repo,
      });
      owner.send({ t: "subscribe", projectId: "p", liveThreads: ["main"] });
      const snapshot = await owner.waitFor((f) => f.t === "snapshot" && !!f.state.threads.main);
      if (snapshot.t !== "snapshot") throw new Error("missing snapshot");
      other.send({ t: "subscribe", projectId: CHAT_SCOPE, liveThreads: [] });
      const unfiled = await other.waitFor((f) => f.t === "snapshot" && !!f.state.projects.p);
      if (unfiled.t !== "snapshot") throw new Error("missing unfiled");
      await command("archive", { ...item, action: { kind: "archive" }, expectedVersion: 0 });
      const fallback = await owner.waitFor((f) => f.t === "snapshot" && f.redirectedFrom === "p");
      if (fallback.t !== "snapshot") throw new Error("missing redirect");
      expect(fallback.state.projectId).toBe(CHAT_SCOPE);
      expect(fallback.state.projects).toEqual({});
      expect(fallback.state.repositories).toEqual({});
      expect(fallback.state.threadSummaries).toEqual({});
      const refresh = await other.waitFor(
        (f) => f.t === "threadSummaries" && f.libraryItems?.[0]?.library.status === "archived",
      );
      expect(refresh).toMatchObject({ summaries: [], projects: [] });
      owner.frames.length = 0;
      owner.send({
        t: "subscribe",
        projectId: "p",
        liveThreads: ["main"],
        lastSeq: snapshot.seq,
        epoch: snapshot.epoch,
      });
      await owner.waitFor((f) => f.t === "snapshot" && f.redirectedFrom === "p");
      await command("trash", {
        ...item,
        action: { kind: "trash", chats: "trash" },
        expectedVersion: 1,
      });
      other.frames.length = 0;
      other.send({
        t: "subscribe",
        projectId: CHAT_SCOPE,
        liveThreads: [],
        lastSeq: unfiled.seq,
        epoch: unfiled.epoch,
      });
      await other.waitFor(
        (f) => f.t === "threadSummaries" && f.libraryItems?.[0]?.library.status === "trashed",
      );
      expect(repoState()).toEqual(before);
      expect(server.mainDb.listRepositories("p")).toMatchObject([{ id: "r", isPrimary: true }]);
      await command("restore", { ...item, action: { kind: "restore" }, expectedVersion: 2 });
      await other.waitFor(
        (f) =>
          f.t === "threadSummaries" && f.libraryItems?.length === 0 && f.projects?.[0]?.id === "p",
      );
      await command("keep", {
        ...item,
        action: { kind: "trash", chats: "keep" },
        expectedVersion: 3,
      });
      expect(repoState()).toEqual(before);
      expect(server.mainDb.listAllOutbox()).toEqual([]);
    } finally {
      owner.close();
      other.close();
    }
  });

  it("populates snapshot.threadSummaries across all projects and pushes threadSummaries across project boundaries", async () => {
    const baseDir = makeTempDir("anyprojects-sidebar-");
    const repoA = createTempGitRepo(baseDir, "repo-a");
    const repoB = createTempGitRepo(baseDir, "repo-b");

    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
    });
    activeServers.push(server);

    const client = await WsTestClient.connect(server.wsUrl);
    try {
      client.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await client.waitFor((f) => f.t === "snapshot");

      client.send({
        t: "command",
        commandId: "cmd-create-a",
        payload: {
          type: "CreateProject",
          projectId: "proj-a",
          repoId: "repo-a",
          primaryThreadId: "coord-a",
          name: "Project A",
          rootPath: repoA,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-a");

      // Subscribe explicitly to proj-a while creating proj-b and a worker in proj-b
      client.send({ t: "subscribe", projectId: "proj-a", liveThreads: ["coord-a"] });
      await client.waitFor((f) => f.t === "snapshot" && f.state.projectId === "proj-a");

      client.send({
        t: "command",
        commandId: "cmd-create-b",
        payload: {
          type: "CreateProject",
          projectId: "proj-b",
          repoId: "repo-b",
          primaryThreadId: "coord-b",
          name: "Project B",
          rootPath: repoB,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "grok",
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-create-b");

      client.send({
        t: "command",
        commandId: "cmd-worker-b",
        payload: {
          type: "CreateThread",
          projectId: "proj-b",
          threadId: "worker-b-1",
          title: "Remote Worker B",
          role: "worker",
          origin: "spawned",
          preferredEngine: "grok",
          createWorktree: false,
        },
      });
      await client.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-worker-b");

      const pushFrame = await client.waitFor(
        (f) => f.t === "threadSummaries" && f.summaries.some((entry) => entry.id === "worker-b-1"),
      );
      expect(pushFrame.t).toBe("threadSummaries");

      const snapshot = server.mainDb.readWorkspaceSnapshot("proj-a");
      expect(snapshot.state.threadSummaries?.["coord-a"]?.projectId).toBe("proj-a");
      expect(snapshot.state.threadSummaries?.["coord-b"]?.projectId).toBe("proj-b");
      expect(snapshot.state.threadSummaries?.["worker-b-1"]?.title).toBe("Remote Worker B");
      expect(snapshot.state.threadSummaries?.["worker-b-1"]?.preferredEngine).toBe("grok");
    } finally {
      client.close();
    }
  });

  it("complements zero-delta reconnect with fresh cross-project threadSummaries without bumping project seq", async () => {
    const baseDir = makeTempDir("anyprojects-sidebar-reconnect-");
    const repoA = createTempGitRepo(baseDir, "repo-a");
    const repoB = createTempGitRepo(baseDir, "repo-b");

    const server = await startAnyProjectsServer({
      dataDir: join(baseDir, "data"),
      port: 0,
      enableControlSocket: false,
      scanThreadMarkersOnStartup: false,
    });
    activeServers.push(server);

    const setupClient = await WsTestClient.connect(server.wsUrl);
    let seqA = 0;
    try {
      setupClient.send({ t: "subscribe", projectId: "", liveThreads: [] });
      await setupClient.waitFor((f) => f.t === "snapshot");

      setupClient.send({
        t: "command",
        commandId: "cmd-a",
        payload: {
          type: "CreateProject",
          projectId: "proj-a",
          repoId: "repo-a",
          primaryThreadId: "coord-a",
          name: "Project A",
          rootPath: repoA,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "codex",
        },
      });
      await setupClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-a");

      setupClient.send({
        t: "command",
        commandId: "cmd-b",
        payload: {
          type: "CreateProject",
          projectId: "proj-b",
          repoId: "repo-b",
          primaryThreadId: "coord-b",
          name: "Project B",
          rootPath: repoB,
          defaultBaseBranch: "main",
          defaultCoordinatorEngine: "claude",
          defaultWorkerEngine: "grok",
        },
      });
      await setupClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-b");
      seqA = server.mainDb.readLatestSeq("proj-a");
    } finally {
      setupClient.close();
    }

    // While client A is disconnected, another client updates proj-b
    const remoteClient = await WsTestClient.connect(server.wsUrl);
    try {
      remoteClient.send({ t: "subscribe", projectId: "proj-b", liveThreads: [] });
      await remoteClient.waitFor((f) => f.t === "snapshot" && f.state.projectId === "proj-b");
      remoteClient.send({
        t: "command",
        commandId: "cmd-b-worker",
        payload: {
          type: "CreateThread",
          projectId: "proj-b",
          threadId: "worker-b-reconnect",
          title: "Completed Offline Worker",
          role: "worker",
          origin: "spawned",
          preferredEngine: "grok",
          createWorktree: false,
        },
      });
      await remoteClient.waitFor((f) => f.t === "command.ack" && f.commandId === "cmd-b-worker");
    } finally {
      remoteClient.close();
    }

    // Reconnect client viewing proj-a with matching lastSeq & server epoch -> empty delta catch-up
    const reconnectClient = await WsTestClient.connect(server.wsUrl);
    try {
      reconnectClient.send({
        t: "subscribe",
        projectId: "proj-a",
        liveThreads: ["coord-a"],
        epoch: server.epoch,
        lastSeq: seqA,
      });
      const summaryFrame = await reconnectClient.waitFor(
        (f) =>
          f.t === "threadSummaries" &&
          f.summaries.some((entry) => entry.id === "worker-b-reconnect"),
      );
      expect(summaryFrame.t).toBe("threadSummaries");
      if (summaryFrame.t === "threadSummaries") {
        expect(summaryFrame.projects?.some((p) => p.id === "proj-b")).toBe(true);
      }
      expect(server.mainDb.readLatestSeq("proj-a")).toBe(seqA);
    } finally {
      reconnectClient.close();
    }
  });
});
