import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientCommandPayload,
  type DomainEvent,
  isCommandAllowedForRemoteScope,
} from "@anyprojects/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { EventSink, MainDb } from "../src/db/index.js";
import { GitWorktreeService, resolveRepositoryRoot } from "../src/git/worktree.js";
import { UdsMcpServer } from "../src/mcp/uds-mcp-server.js";
import {
  applyEventToState,
  createEmptyOrchestratorState,
} from "../src/orchestrator/state-machine.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { ensureWorkspace } from "../src/runtime/session-manager.js";

const dirs: string[] = [];
const databases: MainDb[] = [];
function open(path?: string) {
  const dir = path ?? mkdtempSync(join(tmpdir(), "anyp-targets-"));
  if (!path) dirs.push(dir);
  const db = new MainDb(join(dir, "main.db"));
  databases.push(db);
  const eventSink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink });
  const send = (payload: ClientCommandPayload) => queue.enqueueClientCommand(randomUUID(), payload);
  const attach = (id: string) =>
    send({
      type: "AttachRepository",
      projectId: "p",
      rootPath: `/repo/${id}`,
      repoId: id,
      defaultBaseBranch: `base-${id}`,
    });
  return { db, dir, queue, eventSink, send, attach };
}

afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const project = {
  type: "CreateProject",
  projectId: "p",
  primaryThreadId: "main",
  name: "Example",
} as const;
const worker = {
  type: "CreateThread",
  projectId: "p",
  title: "Research",
  threadId: "w",
  createWorktree: true,
} as const;

describe("プロジェクトのリポジトリと Worker の対象", () => {
  it("0 → 2 → 0 件の接続変更を履歴、再生、スナップショットで同じ状態に保つ", async () => {
    const { send, attach, db, queue, eventSink, dir } = open();
    const created = await send(project);
    expect(created.events[0]).toMatchObject({
      eventType: "ProjectCreated",
      repoId: null,
      payload: { repository: null },
    });
    const first = await send(worker);
    expect(first.outboxEffects).toEqual([]);
    expect(first.state.threads.w?.repoId).toBeNull();
    expect((await attach("a")).ops).toContainEqual({
      op: "repositories.changed",
      projectId: "p",
      repositories: [expect.objectContaining({ id: "a", isPrimary: true })],
    });
    await attach("b");
    await expect(attach("b")).rejects.toThrow(/already connected/);
    const pinned = await send({ ...worker, threadId: "fixed", repoId: "a" });
    expect(pinned.outboxEffects[0]).toMatchObject({
      effectType: "CREATE_WORKTREE",
      payload: { repoId: "a", baseBranch: "base-a" },
    });
    await send({ type: "SetPrimaryRepository", projectId: "p", repoId: "b" });
    expect(queue.getState().threads.fixed?.repoId).toBe("a");
    expect(queue.getState().threads.w?.repoId).toBeNull();
    expect((await send({ ...worker, threadId: "new" })).state.threads.new?.repoId).toBe("b");
    await expect(send({ type: "DetachRepository", projectId: "p", repoId: "b" })).rejects.toThrow(
      /worktree changes/,
    );
    for (const request of db.listResumableIdempotentOutbox()) {
      db.updateOutboxStatus(request.id, "done");
    }
    const removed = await send({ type: "DetachRepository", projectId: "p", repoId: "b" });
    expect(removed.state.repositories.a?.isPrimary).toBe(true);
    expect(removed.state.repositories.b).toBeUndefined();
    await send({ type: "DetachRepository", projectId: "p", repoId: "a" });
    expect(db.readWorkspaceSnapshot("p").state.repositories).toEqual({});
    const replayed = eventSink
      .readUpcastedEvents("p")
      .reduce((s, row) => applyEventToState(s, row as DomainEvent), createEmptyOrchestratorState());
    expect(replayed.repositories).toEqual({});
    expect(replayed.detachedRepositories).toEqual(queue.getState().detachedRepositories);
    expect(replayed.threads.fixed?.repoId).toBe("a");
    db.close();
    const reopened = open(dir);
    expect(reopened.queue.getState().threads.w?.repoId).toBeNull();
    await expect(
      reopened.send({
        type: "SendPrompt",
        projectId: "p",
        threadId: "fixed",
        userMessageId: "msg",
        text: "continue",
      }),
    ).rejects.toThrow(/not connected/);
    await reopened.send({
      type: "AttachRepository",
      projectId: "p",
      repoId: "replacement",
      rootPath: "/repo/a",
    });
    expect(Object.keys(reopened.queue.getState().repositories)).toEqual(["a"]);
    await reopened.send({
      type: "SendPrompt",
      projectId: "p",
      threadId: "fixed",
      userMessageId: "msg",
      text: "continue",
    });
    await expect(
      reopened.send({ type: "DetachRepository", projectId: "p", repoId: "a" }),
    ).rejects.toThrow(/pending work/);
  });

  it("既存 DB の Worker を一度だけ移行し、以降の Git なしの割り当てを保持する", async () => {
    const { send, db, dir } = open();
    await send({ ...project, repoId: "old", rootPath: "/repo/old" });
    await send({ ...worker, createWorktree: false });
    await send({ ...worker, threadId: "isolated" });
    await send({
      type: "StartArena",
      projectId: "p",
      sourceThreadId: "main",
      title: "Comparison",
      prompt: "choose",
      engines: ["claude", "codex"],
    });
    db.writer.exec(
      "ALTER TABLE arenas DROP COLUMN repo_id; ALTER TABLE threads DROP COLUMN repo_id; ALTER TABLE threads DROP COLUMN requires_worktree; ALTER TABLE project_repositories DROP COLUMN attached",
    );
    db.close();
    const migrated = open(dir);
    expect(migrated.queue.getState().threads.w?.repoId).toBe("old");
    expect(migrated.queue.getState().threads.w?.requiresWorktree).toBeUndefined();
    expect(migrated.queue.getState().threads.isolated?.requiresWorktree).toBe(true);
    expect(Object.values(migrated.queue.getState().arenas)[0]?.repoId).toBe("old");
    await migrated.send({ ...worker, threadId: "workspace", repoId: null });
    migrated.db.close();
    const restarted = open(dir);
    expect(restarted.queue.getState().threads.workspace?.repoId).toBeNull();
    expect(restarted.db.reader.pragma("foreign_key_check")).toEqual([]);
  });

  it("同一 Project に限定し、実行中の Main chat の対象をすり替えない", async () => {
    const { send, attach, queue } = open();
    await send(project);
    await send({
      ...project,
      projectId: "q",
      primaryThreadId: "other",
      repoId: "q-repo",
      rootPath: "/repo/q",
    });
    await expect(send({ ...worker, repoId: "q-repo" })).rejects.toThrow(/not connected/);
    await expect(
      send({
        type: "StartArena",
        projectId: "p",
        sourceThreadId: "main",
        title: "Test",
        prompt: "compare",
        engines: ["claude", "codex"],
      }),
    ).rejects.toThrow(/repository/);
    await attach("a");
    await attach("b");
    await send({
      type: "SendPrompt",
      projectId: "p",
      threadId: "main",
      userMessageId: "msg",
      text: "hello",
    });
    await expect(
      send({ type: "SetPrimaryRepository", projectId: "p", repoId: "b" }),
    ).rejects.toThrow(/Main chat/);
    await expect(send({ type: "DetachRepository", projectId: "p", repoId: "a" })).rejects.toThrow(
      /Main chat/,
    );
    for (const type of ["DetachRepository", "SetPrimaryRepository"] as const) {
      await expect(send({ type, projectId: "p", repoId: "q-repo" })).rejects.toThrow(/not found/);
      expect(isCommandAllowedForRemoteScope(type, "supervisor")).toBe(false);
    }
    expect(isCommandAllowedForRemoteScope("AttachRepository", "supervisor")).toBe(false);
    expect(queue.getState().repositories.a?.isPrimary).toBe(true);
  });

  it("既定以外の Worker の Fork・/btw・Arena は同じ Git 履歴を使う", async () => {
    const { send, attach, queue } = open();
    await send(project);
    await attach("a");
    await attach("b");
    await send({ ...worker, repoId: "b" });
    const { seq } = await queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId: "p",
        worktree: {
          threadId: "w",
          repoId: "b",
          branchName: "topic",
          worktreePath: "/repo/worktree",
          baseCommit: "base-b-sha",
          baseBranch: "base-b",
        },
      },
    });
    const fork = await send({
      type: "ForkThread",
      projectId: "p",
      sourceThreadId: "w",
      fromSeq: seq,
    });
    const stacked = await send({
      type: "BtwRequested",
      projectId: "p",
      coordinatorThreadId: "main",
      fromThreadId: "w",
      text: "next",
    });
    const arena = await send({
      type: "StartArena",
      projectId: "p",
      sourceThreadId: "w",
      title: "Test",
      prompt: "compare",
      engines: ["claude", "codex"],
    });
    expect(Object.values(arena.state.arenas)[0]?.repoId).toBe("b");
    await expect(
      send({
        type: "StartArena",
        projectId: "p",
        sourceThreadId: "w",
        repoId: "a",
        title: "Wrong target",
        prompt: "compare",
        engines: ["claude", "codex"],
        fromSeq: seq,
      }),
    ).rejects.toThrow(/source repository/);
    for (const result of [fork, stacked, arena]) {
      const effects = result.outboxEffects.filter((e) => e.effectType === "CREATE_WORKTREE");
      expect(effects).toHaveLength(result === arena ? 2 : 1);
      for (const effect of effects) {
        expect(effect.payload).toMatchObject({
          repoId: "b",
          baseBranch: "base-b",
          fromCommit: "base-b-sha",
        });
        expect(result.state.threads[effect.payload.threadId]?.repoId).toBe("b");
      }
    }
    await expect(
      send({
        type: "BtwRequested",
        projectId: "p",
        coordinatorThreadId: "main",
        fromThreadId: "w",
        repoId: "a",
        text: "next",
      }),
    ).rejects.toThrow(/source repository/);
  });

  it("MCP の同じ依頼を対象ごとに区別し、Git なしの明示指定を保持する", async () => {
    const { queue, db, dir, send, attach } = open();
    await send(project);
    await attach("a");
    await attach("b");
    const mcp = new UdsMcpServer({
      sockPath: join(dir, "mcp.sock"),
      mainDb: db,
      commandQueue: queue,
      gitWorktree: new GitWorktreeService(),
    });
    const { token } = mcp.issueCapabilityToken({
      projectId: "p",
      threadId: "main",
      turnId: "turn",
      role: "coordinator",
      trustLevel: "trusted",
    });
    const call = async (args: Record<string, unknown>) => {
      const res = await mcp.handleRequest({
        id: 1,
        token,
        method: "tools/call",
        params: {
          name: "spawn_worker",
          arguments: { taskTitle: "Research", prompt: "Read docs", ...args },
        },
      });
      return res.result as {
        isError?: boolean;
        structuredContent?: { workerThreadId: string; repoId: string | null };
      };
    };
    const primary = await call({});
    const second = await call({ repoId: "b" });
    const standalone = await call({ workspace: true });
    expect(primary.structuredContent?.repoId).toBe("a");
    expect(second.structuredContent?.repoId).toBe("b");
    expect(standalone.structuredContent?.repoId).toBeNull();
    expect((await call({ repoId: "b" })).structuredContent?.workerThreadId).toBe(
      second.structuredContent?.workerThreadId,
    );
    expect((await call({ repoId: "unknown" })).isError).toBe(true);
    expect(
      Object.values(db.readOrchestratorState().threads)
        .filter((t) => t.role === "worker")
        .map((t) => t.repoId),
    ).toEqual(["a", "b", null]);
  });

  it("ワークスペースを分離し、パスの逸脱と Git 以外の接続を拒否する", async () => {
    const { dir } = open();
    const t = { projectId: "project", role: "worker", id: "one" } as const;
    const path = await ensureWorkspace(dir, t);
    expect(await ensureWorkspace(dir, t)).toBe(path);
    expect(await ensureWorkspace(dir, { ...t, id: "two" })).not.toBe(path);
    await expect(ensureWorkspace(dir, { ...t, id: "../other" })).rejects.toThrow(/safe segment/);
    mkdirSync(join(dir, "other"));
    symlinkSync(join(dir, "other"), join(dir, "projects", "project", "workers", "link"), "dir");
    await expect(ensureWorkspace(dir, { ...t, id: "link" })).rejects.toThrow(/symbolic link/);
    await expect(resolveRepositoryRoot(dir, "main")).rejects.toThrow(/Git repository/);
    const repo = join(dir, "repository");
    execFileSync("git", ["init", "-b", "trunk", repo]);
    await expect(resolveRepositoryRoot(repo, "trunk")).rejects.toThrow(/no commit/);
    execFileSync("git", [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "baseline",
    ]);
    const alias = join(dir, "alias");
    symlinkSync(repo, alias, "dir");
    expect(await resolveRepositoryRoot(repo, "trunk", [alias])).toBe(alias);
    await expect(resolveRepositoryRoot(alias, "missing")).rejects.toThrow(/no commit/);
    expect(await resolveRepositoryRoot(alias, "HEAD")).toBe(
      await resolveRepositoryRoot(repo, "trunk"),
    );
    mkdirSync(join(repo, "sub"));
    await expect(resolveRepositoryRoot(join(repo, "sub"), "HEAD")).rejects.toThrow(/root folder/);
  });
});
