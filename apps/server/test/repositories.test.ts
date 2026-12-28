import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ClientCommandPayload,
  type DomainEvent,
  isClientFrameAllowedForAuthContext,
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
import { describeWriteScope, ensureWorkspace } from "../src/runtime/session-manager.js";

import { buildInlineArenaPreviews, previewCandidates } from "../src/ws/arena-preview.js";

const dirs: string[] = [];
const databases: MainDb[] = [];
function open(path?: string) {
  const dir = path ?? mkdtempSync(join(tmpdir(), "anyp-targets-"));
  if (!path) dirs.push(dir);
  const db = new MainDb(join(dir, "main.db"));
  databases.push(db);
  const eventSink = new EventSink(db);
  const queue = new CommandQueue({ mainDb: db, eventSink });
  const send = (payload: ClientCommandPayload, checkoutIdentity?: string) =>
    queue.enqueueClientCommand(randomUUID(), payload, undefined, checkoutIdentity);
  const attach = (id: string) =>
    send(
      {
        type: "AttachRepository",
        projectId: "p",
        rootPath: `/repo/${id}`,
        repoId: id,
        defaultBaseBranch: `base-${id}`,
      },
      `checkout-${id}`,
    );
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
  it("フォルダ共通設定と Worker ごとの追加先を永続化する", async () => {
    const { send, attach, queue, db, dir } = open();
    await send(project);
    await attach("git");
    for (const repoId of ["z", "a", "b"])
      await send(
        {
          type: "AttachRepository",
          projectId: "p",
          repoId,
          kind: "folder",
          rootPath: `/${repoId}`,
        },
        `checkout-${repoId}`,
      );
    const update = {
      type: "SetFolderSharedWrite",
      projectId: "p",
      repoId: "a",
      sharedWrite: true,
    } as const;
    expect(isCommandAllowedForRemoteScope(update.type, "supervisor")).toBe(false);
    await expect(send({ ...update, repoId: "git" })).rejects.toThrow();
    await send(update);
    expect(db.readOrchestratorState().repositories.a?.sharedWrite).toBe(true);
    const spawn = (additionalWriteRepoIds: string[], readOnly = false) =>
      queue.enqueue({
        source: "external",
        command: {
          type: "SpawnWorkerFromMcp",
          projectId: "p",
          repoId: "b",
          coordinatorThreadId: "main",
          coordinatorTurnId: "t",
          callerRole: "coordinator",
          trustLevel: "trusted",
          workerThreadId: readOnly ? "ro" : "w",
          taskId: readOnly ? "ro-task" : "task",
          initialTurnId: readOnly ? "ro-turn" : "turn",
          initialUserMessageId: readOnly ? "ro-msg" : "msg",
          taskTitle: readOnly ? "review" : "task",
          prompt: "edit",
          promptHash: "hash",
          additionalWriteRepoIds,
          readOnly,
        },
      });
    await expect(spawn(["git"])).rejects.toThrow();
    await expect(spawn(["unknown"])).rejects.toThrow();
    await send({ ...project, projectId: "other", primaryThreadId: "other-main" });
    await send(
      {
        type: "AttachRepository",
        projectId: "other",
        repoId: "foreign",
        kind: "folder",
        rootPath: "/other",
      },
      "checkout-other",
    );
    await expect(spawn(["foreign"])).rejects.toThrow();
    await send({ type: "DetachRepository", projectId: "p", repoId: "z" });
    await expect(spawn(["z"])).rejects.toThrow();
    await send(
      { type: "AttachRepository", projectId: "p", repoId: "z", kind: "folder", rootPath: "/z" },
      "checkout-z",
    );
    await expect(spawn(["a"], true)).rejects.toThrow();
    await spawn([], true);
    expect(queue.getState().threads.ro?.readOnly).toBe(true);
    await spawn(["z", "a", "z", "b"]);
    await expect(send({ type: "DetachRepository", projectId: "p", repoId: "z" })).rejects.toThrow(
      /Finish pending/,
    );
    const thread = queue.getState().threads.w;
    if (!thread) throw new Error("Worker missing");
    const folders = ["b", "z", "shared", "other"].map((id) => ({
      id,
      projectId: "p",
      rootPath: realpathSync(dir),
      kind: "folder" as const,
      isPrimary: false,
      defaultBaseBranch: "",
      sharedWrite: id === "shared",
    }));
    const flags = (owner: typeof thread) =>
      describeWriteScope(owner, folders).map((repo) => "writable" in repo && repo.writable);
    expect(flags(thread)).toEqual([true, true, true, false]);
    expect(flags({ ...thread, readOnly: true })).toEqual([false, false, false, false]);
    expect(flags({ ...thread, role: "coordinator" })).toEqual([false, false, false, false]);
    expect(db.readOrchestratorState().threads.w?.additionalWriteRepoIds).toEqual(["a", "z"]);
  });
  it("リモートのフォルダ一覧は full 権限に限る", () => {
    const request = { t: "requestRepositoryDirectory", requestId: "1", path: "" } as const;
    const device = { mode: "remote", deviceName: "phone", deviceId: "1" } as const;
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "supervisor" })).toBe(
      false,
    );
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "full" })).toBe(true);
  });

  it("ローカルフォルダは既定にでき、再起動後も直接編集できる", async () => {
    const { send, attach, queue, db, dir } = open();
    await send(project);
    await send(
      {
        type: "AttachRepository",
        projectId: "p",
        repoId: "ref",
        kind: "folder",
        rootPath: "/samples",
      },
      "checkout-ref",
    );
    expect(queue.selectRepository("p")?.id).toBe("ref");
    expect(queue.selectRepository("p", "ref")).toMatchObject({
      kind: "folder",
      isPrimary: true,
      defaultBaseBranch: "",
    });
    const direct = await send({ ...worker, threadId: "direct" });
    expect(direct.outboxEffects).toEqual([]);
    expect(direct.state.threads.direct?.repoId).toBe("ref");
    expect(direct.state.threads.direct?.requiresWorktree).toBeFalsy();
    await expect(
      send({
        type: "StartArena",
        projectId: "p",
        repoId: "ref",
        sourceThreadId: "main",
        title: "Test",
        prompt: "compare",
        engines: ["claude", "codex"],
      }),
    ).rejects.toThrow(/Local folders/);
    await attach("a");
    await send({ type: "SetPrimaryRepository", projectId: "p", repoId: "a" });
    expect(queue.selectRepository("p")?.id).toBe("a");
    await send({ type: "DetachRepository", projectId: "p", repoId: "a" });
    expect(queue.selectRepository("p")?.id).toBe("ref");
    const before = queue.getRepositoriesForProject("p");
    db.close();
    const reloaded = open(dir);
    expect(reloaded.queue.getRepositoriesForProject("p")).toEqual(before);
    expect((await reloaded.send(worker)).state.threads.w?.repoId).toBe("ref");
  });

  it("同じプロジェクト内でローカルフォルダの親子を別々の作業先にできない", async () => {
    const { send, attach, queue } = open();
    await send(project);
    await attach("a");
    const connect = (rootPath: string, kind: "folder" | "git" = "folder") =>
      send({ type: "AttachRepository", projectId: "p", repoId: randomUUID(), rootPath, kind });
    await expect(connect("/repo")).rejects.toThrow(/Folder overlaps/);
    await expect(connect("/repo/a/notes")).rejects.toThrow(/Folder overlaps/);
    await connect("/repo/a-copy");
    await expect(connect("/repo/a-copy/code", "git")).rejects.toThrow(/Folder overlaps/);
    await expect(connect("/repo/a-copy/..notes")).rejects.toThrow(/Folder overlaps/);
    await connect("/repo/a/submodule", "git");
    expect(queue.getRepositoriesForProject("p")).toHaveLength(3);
  });

  async function activeFolderWriter() {
    const { send, queue } = open();
    await send(project);
    await send({
      type: "AttachRepository",
      projectId: "p",
      repoId: "local",
      rootPath: "/docs",
      kind: "folder",
    });
    await send(worker);
    await send({ ...worker, threadId: "other", preferredEngine: "codex" });
    await send({
      type: "SendPrompt",
      projectId: "p",
      threadId: "w",
      text: "Write",
      userMessageId: "msg",
      turnId: "active",
    });
    return { send, queue };
  }

  it("判断の回答で別の書き込み Worker を起動せず、回答を保留して再試行できる", async () => {
    const { queue, send } = await activeFolderWriter();
    await queue.enqueue({
      source: "runtime",
      command: {
        type: "EscalateDecision",
        projectId: "p",
        decisionId: "question",
        coordinatorThreadId: "main",
        question: "再開しますか？",
        options: [{ id: "yes", label: "再開", riskLevel: "low" }],
        blockedThreadIds: ["other"],
      },
    });
    const answer = {
      type: "ResolveDecision",
      projectId: "p",
      decisionId: "question",
      optionId: "yes",
    } as const;
    await expect(send(answer)).rejects.toMatchObject({ code: "THREAD_BUSY" });
    expect(queue.getState().decisions.question?.status).toBe("pending");
    expect(queue.getActiveTurnForThread("other")).toBeUndefined();
    await send({ type: "CancelTurn", projectId: "p", threadId: "w" });
    await send(answer);
    expect(queue.getActiveTurnForThread("other")?.status).toBe("requested");
  });

  it.each([true, false])(
    "他の書き込みが終わるまでフェイルオーバーを開始しない（自動 %s）",
    async (autoFailoverEnabled) => {
      const { queue, send } = await activeFolderWriter();
      await send({ type: "UpdateProjectSettings", projectId: "p", autoFailoverEnabled });
      await queue.enqueue({
        source: "runtime",
        command: {
          type: "RecordQuotaFailure",
          projectId: "p",
          threadId: "other",
          engine: "codex",
          errorDetail: "quota",
          suggestionId: "failure",
        },
      });
      const accept = { type: "AcceptFailover", projectId: "p", suggestionId: "failure" } as const;
      const flush = () =>
        queue.enqueue({
          source: "runtime",
          command: { type: "FlushPendingFailoverHandover", projectId: "p", threadId: "other" },
        });
      if (autoFailoverEnabled) {
        expect(queue.getState().pendingHandoverByThread.other?.suggestionId).toBe("failure");
        await flush();
      } else {
        await expect(send(accept)).rejects.toMatchObject({ code: "THREAD_BUSY" });
      }
      expect(queue.getActiveTurnForThread("other")).toBeUndefined();
      await send({ type: "CancelTurn", projectId: "p", threadId: "w" });
      if (autoFailoverEnabled) await flush();
      else await send(accept);
      expect(queue.getActiveTurnForThread("other")?.triggerKind).toBe("handover");
    },
  );

  it("一括作成は重複時に何も保存せず、成功時は先頭だけを既定にする", async () => {
    const { queue } = open();
    const create = (path: string) =>
      queue.enqueueClientCommand(
        randomUUID(),
        { ...project, rootPath: "/repo/a", repoId: "a", additionalRootPaths: [path] },
        undefined,
        "checkout-a",
        [{ rootPath: path, checkoutIdentity: "checkout-b" }],
      );
    await expect(create("/repo/a")).rejects.toThrow(/already connected/);
    expect(queue.getState().projects.p).toBeUndefined();
    const result = await create("/repo/b");
    expect(result.events.map((event) => event.eventType)).toEqual([
      "ProjectCreated",
      "RepositoryAttached",
    ]);
    expect(queue.getRepositoriesForProject("p")).toEqual([
      expect.objectContaining({ rootPath: "/repo/a", isPrimary: true }),
      expect.objectContaining({
        rootPath: "/repo/b",
        isPrimary: false,
        checkoutIdentity: "checkout-b",
      }),
    ]);
  });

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
    await reopened.send(
      {
        type: "AttachRepository",
        projectId: "p",
        repoId: "replacement",
        rootPath: "/repo/a",
      },
      "checkout-a",
    );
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
      "ALTER TABLE arenas DROP COLUMN repo_id; ALTER TABLE threads DROP COLUMN repo_id; ALTER TABLE threads DROP COLUMN requires_worktree; ALTER TABLE project_repositories DROP COLUMN attached; ALTER TABLE project_repositories DROP COLUMN checkout_identity; ALTER TABLE project_repositories DROP COLUMN kind",
    );
    db.close();
    const migrated = open(dir);
    expect(migrated.queue.getPrimaryRepositoryForProject("p")?.kind).toBe("git");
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

  it("Git 接続の有無にかかわらず候補ごとに別の Workspace を保持する", async () => {
    const { send, dir, db, attach } = open();
    await send(project);
    const input = {
      type: "StartArena",
      projectId: "p",
      sourceThreadId: "main",
      title: "Compare",
      prompt: "compare",
      engines: ["claude", "codex"],
    } as const;
    const first = await send(input);
    expect(first.outboxEffects.some((e) => e.effectType === "CREATE_WORKTREE")).toBe(false);
    await attach("a");
    const second = await send({ ...input, repoId: null });
    const paths = new Set<string>();
    for (const arena of db.listArenas("p")) {
      expect(arena).toMatchObject({ repoId: null, baseCommit: "" });
      for (const id of arena.workerThreadIds) {
        const thread = second.state.threads[id];
        if (!thread) throw new Error("候補なし");
        expect(thread).toMatchObject({ repoId: null, requiresWorktree: false });
        const path = await ensureWorkspace(dir, thread);
        expect(path).toBe(join(dir, "workspaces", "p", id));
        paths.add(path);
        writeFileSync(join(path, "preview.html"), `<p>${id}</p>`);
      }
      const candidates = previewCandidates(second.state, "p", arena.id, dir);
      const previews = await buildInlineArenaPreviews(candidates);
      expect(previews.map((item) => item.kind)).toEqual(["site", "site"]);
    }
    expect(paths.size).toBe(4);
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
    await attach("a");
    await attach("b");
    for (const repoId of ["a", "b", null]) {
      await expect(
        send({ ...worker, role: "coordinator", threadId: "extra", repoId }),
      ).rejects.toThrow(/Coordinator/);
    }
    expect(queue.getState().threads.extra).toBeUndefined();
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

  it("切断した Worker からは明示した対象でのみ Arena を開始できる", async () => {
    const { send, attach, queue } = open();
    await send(project);
    await attach("a");
    await attach("b");
    await send({ ...worker, repoId: "a", createWorktree: false });
    const { seq } = await queue.enqueue({
      source: "runtime",
      command: {
        type: "RecordWorktreeCreated",
        projectId: "p",
        worktree: {
          threadId: "w",
          repoId: "a",
          branchName: "old",
          worktreePath: "/repo/old",
          baseCommit: "old-sha",
          baseBranch: "base-a",
        },
      },
    });
    await send({ type: "DetachRepository", projectId: "p", repoId: "a" });
    const compare = {
      type: "StartArena",
      projectId: "p",
      sourceThreadId: "w",
      title: "Compare",
      prompt: "compare",
      engines: ["codex", "claude"],
    } as const;
    await expect(send(compare)).rejects.toMatchObject({ code: "INVALID_STATE" });
    const detach = { type: "DetachRepository", projectId: "p", repoId: "b" } as const;
    await send(detach);
    await expect(send(compare)).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect(queue.getState().arenas).toEqual({});
    await attach("b");
    await expect(send({ ...compare, repoId: "a" })).rejects.toThrow(/not connected/);
    await expect(send({ ...compare, repoId: null, fromSeq: seq })).rejects.toThrow(/checkpoint/);
    await expect(send({ ...compare, repoId: "b", fromSeq: seq })).rejects.toThrow(
      /source repository/,
    );
    expect(queue.getState().arenas).toEqual({});
    const result = await send({ ...compare, repoId: "b" });
    expect(result.state.threads.w?.repoId).toBe("a");
    expect(Object.values(result.state.arenas)).toMatchObject([{ repoId: "b", baseCommit: "" }]);
    const effects = result.outboxEffects.filter(
      (effect) => effect.effectType === "CREATE_WORKTREE",
    );
    expect(effects).toHaveLength(2);
    for (const effect of effects) {
      expect(effect.payload).toMatchObject({ repoId: "b", baseBranch: "base-b" });
      expect(effect.payload.fromCommit).toBeUndefined();
    }
    const workspace = await send({ ...compare, repoId: null });
    expect(Object.values(workspace.state.arenas)).toContainEqual(
      expect.objectContaining({ repoId: null, baseCommit: "" }),
    );
  });

  it("Workspace の /btw を許可し、Git の履歴が必要な --from は拒否する", async () => {
    const { send, attach } = open();
    await send(project);
    await attach("a");
    await send({ ...worker, repoId: null });
    const btw = {
      type: "BtwRequested",
      projectId: "p",
      coordinatorThreadId: "main",
      text: "read",
    } as const;
    const workspace = await send({ ...btw, repoId: null });
    expect(workspace.outboxEffects.some((e) => e.effectType === "CREATE_WORKTREE")).toBe(false);
    await expect(send({ ...btw, fromThreadId: "w" })).rejects.toThrow(/Git checkpoint/);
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
    const review = { role: "review", reviewOf: second.structuredContent?.workerThreadId };
    for (const retryOf of [primary, standalone]) {
      expect(
        (await call({ ...review, retryOf: retryOf.structuredContent?.workerThreadId })).isError,
      ).toBe(true);
    }
    expect((await call({ ...review, repoId: "a" })).isError).toBe(true);
    expect(
      (await call({ ...review, retryOf: second.structuredContent?.workerThreadId })).isError,
    ).toBe(true);
    const threadId = String(review.reviewOf);
    const turnId = queue.getActiveTurnsForThread(threadId)[0]?.id;
    if (!turnId) throw new Error("ターンなし");
    const target = { projectId: "p", threadId, turnId };
    await queue.enqueue({
      source: "runtime",
      command: { ...target, type: "DispatchTurn", engineSessionId: null },
    });
    await queue.enqueue({ source: "runtime", command: { ...target, type: "CompleteTurn" } });
    expect((await call(review)).isError).toBe(true);
    const retry = await call({ retryOf: second.structuredContent?.workerThreadId });
    expect(retry.structuredContent?.repoId).toBe("b");
    for (const repoId of ["docs", "images", "notes"])
      await send(
        {
          type: "AttachRepository",
          projectId: "p",
          repoId,
          kind: "folder",
          rootPath: join(dir, repoId),
        },
        repoId,
      );
    const spawn = async (additionalWriteRepoIds?: string[]) =>
      (await call({ repoId: "docs", additionalWriteRepoIds })).structuredContent?.workerThreadId;
    const original = await spawn();
    expect(original).toBeDefined();
    expect(await spawn([])).toBe(original);
    expect(await spawn(["docs"])).toBe(original);
    const expanded = await spawn(["notes", "images"]);
    expect(expanded).toBeDefined();
    expect(expanded).not.toBe(original);
    expect(await spawn(["images", "docs", "notes", "notes"])).toBe(expanded);
    expect((await call({ repoId: "a", additionalWriteRepoIds: ["a"] })).isError).toBe(true);
    expect(
      (await call({ repoId: "docs", role: "explore", additionalWriteRepoIds: ["docs"] })).isError,
    ).toBe(true);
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
  });

  it("別名や末尾空白を含むパスを解決し、同じチェックアウトだけを元の Worker に再接続する", async () => {
    const { dir, send, queue, db } = open();
    const repo = join(dir, "repository ");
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
    const original = await resolveRepositoryRoot(alias, "trunk");
    expect(original.rootPath).toBe(realpathSync(repo));
    expect(original.checkoutIdentity).toBeTruthy();
    await expect(resolveRepositoryRoot(alias, "missing")).rejects.toThrow(/no commit/);
    expect(await resolveRepositoryRoot(alias, "HEAD")).toEqual(
      await resolveRepositoryRoot(repo, "trunk"),
    );
    mkdirSync(join(repo, "sub"));
    await expect(resolveRepositoryRoot(join(repo, "sub"), "HEAD")).rejects.toThrow(/root folder/);

    await expect(resolveRepositoryRoot(repo, "trunk", [alias])).rejects.toThrow(
      /already connected/,
    );
    await send(
      { ...project, repoId: "first", rootPath: original.rootPath },
      original.checkoutIdentity,
    );
    await send({ ...worker, createWorktree: false });
    await send({ type: "DetachRepository", projectId: "p", repoId: "first" });
    expect(db.readOrchestratorState().detachedRepositories.first).toMatchObject(original);
    const other = join(dir, "other-checkout");
    execFileSync("git", ["clone", "--quiet", repo, other]);
    unlinkSync(alias);
    symlinkSync(other, alias, "dir");
    const target = await resolveRepositoryRoot(alias, "HEAD");
    expect(target.rootPath).toBe(realpathSync(other));
    expect(target.checkoutIdentity).not.toBe(original.checkoutIdentity);
    const attach = (repoId: string, rootPath: string, identity?: string) =>
      send({ type: "AttachRepository", projectId: "p", repoId, rootPath }, identity);
    await attach("second", target.rootPath, target.checkoutIdentity);
    expect(queue.getState().repositories.first).toBeUndefined();
    // 同じパスのチェックアウトを差し替えた場合も、履歴は元の実体にだけ紐づける。
    const moved = join(dir, "original");
    renameSync(repo, moved);
    execFileSync("git", ["clone", "--quiet", moved, repo]);
    const replacement = await resolveRepositoryRoot(repo, "HEAD");
    expect(replacement.checkoutIdentity).not.toBe(original.checkoutIdentity);
    await expect(attach("first", original.rootPath, replacement.checkoutIdentity)).rejects.toThrow(
      /already in use/,
    );
    await attach("replacement", original.rootPath, replacement.checkoutIdentity);
    expect(queue.getState().repositories.replacement?.rootPath).toBe(original.rootPath);
    expect(queue.getState().repositories.first).toBeUndefined();
    expect(queue.getState().threads.w?.repoId).toBe("first");
    await send({ type: "DetachRepository", projectId: "p", repoId: "replacement" });
    rmSync(repo, { recursive: true });
    renameSync(moved, repo);
    const restored = await resolveRepositoryRoot(repo, "HEAD");
    await attach("restored", restored.rootPath, restored.checkoutIdentity);
    expect(queue.getState().repositories.first).toMatchObject(original);
  });

  it("登録時の実体を確認できない旧データから ID を引き継がない", async () => {
    const { send, queue } = open();
    const rootPath = "/repo/legacy";
    await send({ ...project, repoId: "old", rootPath });
    await send({ type: "DetachRepository", projectId: "p", repoId: "old" });
    await send(
      { type: "AttachRepository", projectId: "p", repoId: "new", rootPath },
      "new-identity",
    );
    expect(Object.keys(queue.getState().repositories)).toEqual(["new"]);
    expect(queue.getState().detachedRepositories.old).toBeDefined();
  });
});
