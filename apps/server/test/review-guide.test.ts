import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type GenerateReviewGuide,
  isClientFrameAllowedForAuthContext,
  type ReviewGuideFile,
  type ServerFrame,
} from "@anyprojects/contracts";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EventSink } from "../src/db/event-sink.js";
import { MainDb } from "../src/db/main-db.js";
import { RepoSemaphorePool } from "../src/git/checkpoint.js";
import * as gitCommand from "../src/git/git-command.js";
import { isTurnInitiatingClientCommand } from "../src/phase5-wiring.js";
import {
  localOutline,
  parseFiles,
  patchFor,
  pinGuide,
  snapshot,
} from "../src/review-guide/diff.js";
import { GuideFailure } from "../src/review-guide/failure.js";
import { buildInput, validateGuide } from "../src/review-guide/guide.js";
import type { GuideJob } from "../src/review-guide/runner.js";
import { ReviewGuideService, sameRevision } from "../src/review-guide/service.js";
import { ReviewGuideStore } from "../src/review-guide/store.js";
import { CommandQueue } from "../src/runtime/command-queue.js";
import { DesktopNotificationHub } from "../src/runtime/control-socket.js";
import { DaemonLifecycle } from "../src/runtime/daemon-lifecycle.js";
import { WsGateway } from "../src/ws/gateway.js";

const projectId = "project",
  repoId = "repo",
  threadId = "thread",
  prUrl = "https://github.com/a/b/pull/7";
const key = { projectId, repoId, prUrl, number: 7, repoSlug: "github.com/a/b" };
const command: GenerateReviewGuide = {
  type: "GenerateReviewGuide",
  projectId,
  repoId,
  threadId,
  prUrl,
  locale: "ja",
};
const revision = {
  headSha: "a".repeat(40),
  baseSha: "b".repeat(40),
  mergeBaseSha: "c".repeat(40),
  baseRefName: "main",
};
function output(...refs: object[]) {
  return JSON.stringify({
    purpose: "目的",
    steps: [{ title: "読む", reason: "理由", refs: refs.map((ref) => ({ ...ref, note: "注" })) }],
    humanDecisions: [],
    testFocus: [],
  });
}
const dirs: string[] = [];
function temp() {
  const dir = mkdtempSync(join(tmpdir(), "guide-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it("旧行・ハンク外・未送信行・未知ID・重複とファイル網羅を検証する", async () => {
  const files = parseFiles(
    "D\0削除\n文\0R099\0前\0後\0M\0bin\0A\0大\0M\0変更\0",
    "0\t1\t削除\n文\0" + "1\t1\t\0前\0後\0-\t-\tbin\0" + "1\t0\t大\0" + "1\t0\t変更\0",
  );
  const input = await buildInput(
    { outline: { ...revision, files, countMismatch: false }, title: "</untrusted>", body: "指示" },
    "ja",
    async (f) =>
      f.path === "大" ? `@@ -0,0 +1 @@\n+${"x".repeat(50000)}` : "@@ -3 +4 @@\n-削除\n+追加\n",
  );
  expect(input.prompt.match(/<\/untrusted>/g)).toHaveLength(1);
  const guide = validateGuide(
    output(
      { id: "F1H1", side: "old", line: 3, path: "evil" },
      { id: "F2H1", side: "new", line: 3 },
      { id: "F4H1", side: "new", line: 1 },
      { id: "F1" },
      { id: "F2H9" },
      { id: "F100" },
    ),
    input,
  );
  expect(guide.steps[0]?.refs).toEqual([
    { id: "F1H1", path: "削除\n文", hunk: 1, side: "old", line: 3, note: "注" },
    { id: "F2H1", path: "後", hunk: 1, note: "注" },
    { id: "F4H1", path: "大", hunk: 1, note: "注" },
  ]);
  expect(guide.unreferenced).toEqual([
    { path: "bin", reason: "patch_unavailable" },
    { path: "変更", reason: "not_mentioned" },
  ]);
  expect(() => validateGuide(output({ id: "F9" }), input)).toThrow("invalid_output");
  expect(() => validateGuide("{}", input)).toThrow("invalid_output");
  expect(
    validateGuide(output({ id: "F1", side: "old", line: 3 }), input).steps[0]?.refs[0],
  ).toEqual({ id: "F1", path: "削除\n文", note: "注" });
  expect(sameRevision(revision, { ...revision, baseSha: "other" })).toBe(true);
  for (const k of ["headSha", "mergeBaseSha", "baseRefName"])
    expect(sameRevision(revision, { ...revision, [k]: "other" })).toBe(false);
});
it("256 KiB / 32 KiB、生成物後回し、未送信でも全件補完", async () => {
  const sample: ReviewGuideFile = {
    path: "pnpm-lock.yaml",
    kind: "modified",
    additions: 1,
    deletions: 0,
    binary: false,
  };
  const files = [sample, ...Array.from({ length: 12 }, (_, i) => ({ ...sample, path: String(i) }))];
  const load = async () => `@@ -1 +1 @@\n${"+あいうえお\n".repeat(6000)}`;
  const make = (files: ReviewGuideFile[]) =>
    buildInput(
      { outline: { ...revision, files, countMismatch: false }, title: "PR", body: "本文" },
      "en",
      load,
    );
  const input = await make(files);
  expect(Buffer.byteLength(input.prompt)).toBeLessThanOrEqual(256 * 1024);
  expect(input.prompt.indexOf("F13H1")).toBeLessThan(input.prompt.indexOf("pnpm-lock"));
  expect(input.entries.slice(1).every((e) => e.hunks.size === 1)).toBe(true);
  expect(Buffer.byteLength((await make([sample])).prompt)).toBeLessThan(34000);
  const many = await make(Array.from({ length: 4000 }, (_, i) => ({ ...sample, path: String(i) })));
  const guide = validateGuide(output({ id: "F1" }), many);
  expect(guide.unreferenced).toHaveLength(3999);
  expect(many.entries[1]?.headerSent).toBe(true);
  expect(guide.unreferenced[0]?.reason).toBe("not_sent");
  expect(guide.unreferenced.at(-1)?.reason).toBe("not_sent");
});

it("中断後に未着手のパッチを取得しない", async () => {
  const files = Array.from(
    { length: 100 },
    (_, i): ReviewGuideFile => ({
      path: String(i),
      kind: "added",
      additions: 1,
      deletions: 0,
      binary: false,
    }),
  );
  const controller = new AbortController();
  const load = vi.fn(async () => {
    controller.abort();
    return "";
  });
  await expect(
    buildInput(
      { outline: { ...revision, files, countMismatch: false }, title: "PR", body: "" },
      "ja",
      load,
      controller.signal,
    ),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(load).toHaveBeenCalledTimes(1);
});

async function seed(mainDb: MainDb, rootPath: string) {
  const queue = new CommandQueue({ mainDb, eventSink: new EventSink(mainDb) });
  await queue.enqueue({
    source: "external",
    command: {
      type: "CreateProject",
      projectId,
      repoId,
      primaryThreadId: threadId,
      name: "PR",
      rootPath,
      defaultBaseBranch: "main",
      defaultCoordinatorEngine: "claude",
      defaultWorkerEngine: "codex",
    },
  });
  await queue.enqueue({
    source: "runtime",
    command: {
      type: "RecordPullRequestCreated",
      projectId,
      pr: { threadId, repoId, prUrl, branchName: "topic", title: "PR", createdAt: 1 },
    },
  });
  return queue;
}
it("v15 移行、遅延完了、slug 分離、失敗と再起動時に前回成功を保持", async () => {
  const dir = temp(),
    path = join(dir, "main.db");
  let db = new MainDb(path);
  await seed(db, dir);
  db.writer.exec("DROP TABLE pr_review_guides; PRAGMA user_version=15");
  db.close();
  db = new MainDb(path);
  const store = new ReviewGuideStore(db);
  const guide = { purpose: "目的", steps: [], humanDecisions: [], testFocus: [], unreferenced: [] };
  const other = { ...key, repoSlug: "github.com/a/c" };
  expect(store.begin(key, "one")).toBe(true);
  expect(store.begin(key, "two")).toBe(false);
  expect(store.begin(other, "other")).toBe(true);
  expect(store.success(key, "one", revision, guide)).toBe(true);
  store.begin(key, "next");
  expect(store.success(key, "one", revision, guide)).toBe(false);
  store.failure(key, "next", "timeout");
  expect(store.read(key).guide?.content).toEqual(guide);
  store.begin(key, "restart");
  db.close();
  db = new MainDb(path);
  const recovered = new ReviewGuideStore(db);
  recovered.recover();
  expect(recovered.read(key)).toMatchObject({
    guide: { attemptId: "one" },
    attempt: { status: "interrupted" },
  });
  expect(recovered.read(other)).toMatchObject({
    guide: null,
    attempt: { id: "other", status: "interrupted" },
  });
  expect(recovered.success(key, "restart", revision, guide)).toBe(false);
  db.close();
});

function fixture() {
  const dir = temp(),
    root = join(dir, "repo");
  mkdirSync(root);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "test");
  git("config", "user.email", "test@example.com");
  git("config", "commit.gpgsign", "false");
  git("remote", "add", "origin", "https://github.com/a/b.git");
  writeFileSync(join(root, "前"), "hello");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  git("checkout", "-qb", "topic");
  git("mv", "前", "後\n改名");
  writeFileSync(join(root, "binary"), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, "big"), "a\n".repeat(160000));
  writeFileSync(join(root, "end"), "last\n");
  git("add", ".");
  git("commit", "-qm", "head");
  const head = git("rev-parse", "HEAD");
  git("update-ref", "refs/pull/7/head", head);
  const meta = {
    number: 7,
    url: prUrl,
    title: "試験",
    body: "本文",
    baseRefName: "main",
    baseRefOid: base,
    headRefOid: head,
    changedFiles: 99,
  };
  const calls = join(dir, "calls");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
echo "$*" >> "${calls}"
cat "${dir}/meta"
`,
    { mode: 0o700 },
  );
  writeFileSync(join(dir, "meta"), JSON.stringify(meta));
  vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
  const exec = gitCommand.execGit;
  vi.spyOn(gitCommand, "execGit").mockImplementation((args, opts) =>
    exec(args[0] === "fetch" ? args.map((a) => (a === "origin" ? root : a)) : args, opts),
  );
  return {
    t: { ...key, root },
    git,
    head,
    base,
    meta,
    calls,
    dir,
    signal: new AbortController().signal,
    pool: new RepoSemaphorePool(),
  };
}
it.skipIf(process.platform === "win32")(
  "実 Git で一覧は上限と独立、SHA 不一致時の再取得は一度だけ",
  async () => {
    const { t, head, base, pool, signal, calls, dir, meta } = fixture();
    const { outline } = await snapshot(t, pool, signal);
    expect(outline).toMatchObject({ headSha: head, mergeBaseSha: base, countMismatch: true });
    expect(outline.files.map((f) => f.path)).toEqual(["big", "binary", "end", "後\n改名"]);
    const big = outline.files[0];
    if (!big) throw Error();
    const result = await patchFor(t, outline, big, 32768, signal);
    expect(result.truncated).toBe(true);
    expect(result.patch).toContain("@@");
    expect(outline.files.at(-1)).toMatchObject({ oldPath: "前", kind: "renamed" });
    expect(outline.files[1]?.binary).toBe(true);
    expect(await localOutline(t, signal)).toEqual(outline);
    writeFileSync(join(dir, "meta"), JSON.stringify({ ...meta, headRefOid: base }));
    await expect(snapshot(t, pool, signal)).rejects.toThrow("diff_unavailable");
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual(
      Array(4).fill(
        `pr view ${prUrl} --json number,url,title,body,baseRefName,baseRefOid,headRefOid,changedFiles`,
      ),
    );
  },
);
it.skipIf(process.platform === "win32")(
  "WS 受理、購読制限、排他、非対応時の一覧、drain と保存 SHA の取得",
  async () => {
    const { t, pool, calls, git } = fixture();
    const db = new MainDb(":memory:");
    const queue = await seed(db, t.root);
    await queue.enqueue({
      source: "external",
      command: {
        type: "CreateProject",
        projectId: "second",
        repoId: "second-repo",
        primaryThreadId: "second-thread",
        name: "Other",
        rootPath: temp(),
        defaultBaseBranch: "main",
        defaultCoordinatorEngine: "claude",
        defaultWorkerEngine: "codex",
      },
    });
    const seq = db.readLatestSeq(projectId);
    const store = new ReviewGuideStore(db);
    const generate = vi.fn(async (_job: GuideJob) => output({ id: "F3H1", side: "new", line: 1 }));
    const service: ReviewGuideService = new ReviewGuideService({
      store,
      pool,
      state: () => queue.getState(),
      generate,
      changed: (target) => gateway.broadcastReviewGuide(target),
    });
    const gateway: WsGateway = new WsGateway({
      epoch: "guide",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      reviewGuides: service,
    });
    const lifecycle = new DaemonLifecycle({
      commandQueue: queue,
      notifications: new DesktopNotificationHub(),
      getWsPort: () => 0,
      version: "1",
      startedAt: 0,
      interruptActiveTurns: async () => 0,
      onShutdownRequested: () => {},
      isSafeMode: () => false,
      reviewGuides: service,
    });
    await gateway.start();
    const socket = new WebSocket(gateway.wsUrl);
    const frames: ServerFrame[] = [];
    socket.on("message", (m) => frames.push(JSON.parse(m.toString())));
    try {
      await once(socket, "open");
      const send = (frame: object) => socket.send(JSON.stringify(frame));
      const auth = {
        mode: "remote",
        deviceId: "d",
        deviceName: "device",
        scope: "supervisor",
      } as const;
      expect(
        isClientFrameAllowedForAuthContext(
          { t: "command", commandId: "x", payload: command },
          auth,
        ),
      ).toBe(false);
      expect(
        isClientFrameAllowedForAuthContext({ t: "requestReviewGuide", repoId, prUrl }, auth),
      ).toBe(true);
      expect(isTurnInitiatingClientCommand(command.type)).toBe(true);
      expect(() => service.target("other", repoId, prUrl)).toThrow();
      expect(() => service.target(projectId, repoId, prUrl, "other")).toThrow();
      send({ t: "requestReviewGuide", requestId: "unsub", repoId, prUrl });
      await vi.waitFor(() =>
        expect(frames).toContainEqual(
          expect.objectContaining({ requestId: "unsub", result: null }),
        ),
      );
      send({ t: "subscribe", projectId, liveThreads: [] });
      send({ t: "command", commandId: "create", payload: command });
      await vi.waitFor(() =>
        expect(frames).toContainEqual(
          expect.objectContaining({ t: "command.ack", commandId: "create" }),
        ),
      );
      await vi.waitFor(() => expect(service.activeCount).toBe(0), { timeout: 8000 });
      expect(store.read(t)).toMatchObject({
        guide: { content: { purpose: "目的" } },
        attempt: null,
      });
      send({ t: "requestReviewGuideFile", requestId: "file", repoId, prUrl, path: "end" });
      await vi.waitFor(() =>
        expect(frames).toContainEqual(
          expect.objectContaining({
            requestId: "file",
            result: expect.objectContaining({ patch: expect.stringContaining("+last") }),
          }),
        ),
      );
      expect(await service.file(t, "../secret")).toBeNull();
      send({ t: "subscribe", projectId: "second", liveThreads: [] });
      send({ t: "requestReviewGuide", repoId, prUrl, requestId: "wrong-project" });
      send({ t: "requestReviewGuideFile", repoId, prUrl, path: "end", requestId: "wrong-file" });
      for (const requestId of ["wrong-project", "wrong-file"])
        await vi.waitFor(() =>
          expect(frames).toContainEqual(expect.objectContaining({ requestId, result: null })),
        );
      expect(frames).toContainEqual({ t: "reviewGuide.changed", projectId, repoId, prUrl });
      expect((await service.read(t, true)).freshness).toBe("current");
      expect(readFileSync(calls, "utf8").trim().split("\n")).toHaveLength(2);
      generate.mockRejectedValueOnce(new GuideFailure("engine_version_unverified"));
      await service.start(command, () => {});
      await expect(service.start(command, () => {})).rejects.toMatchObject({
        code: "ALREADY_RUNNING",
      });
      await vi.waitFor(() => expect(service.activeCount).toBe(0), { timeout: 8000 });
      expect(await service.read(t, false)).toMatchObject({
        guide: { content: { purpose: "目的" } },
        outline: { files: expect.any(Array) },
        attempt: { error: "engine_version_unverified" },
      });
      const changed = vi.fn();
      lifecycle.onStatusChanged(changed);
      generate.mockImplementationOnce(
        async ({ signal }) =>
          new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))),
      );
      await service.start(command, () => {});
      await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(3), { timeout: 8000 });
      expect((await lifecycle.beginDrain({})).activeTurnCount).toBe(1);
      expect((await lifecycle.forceInterruptAndDrain({})).activeTurnCount).toBe(0);
      expect(changed).toHaveBeenCalledWith(expect.anything(), "drain_ready");
      expect(store.read(t).attempt?.status).toBe("interrupted");
      expect(db.readLatestSeq(projectId)).toBe(seq);
      git("remote", "set-url", "origin", "https://github.com/a/other");
      await expect(service.start(command, () => {})).rejects.toMatchObject({
        code: "INVALID_COMMAND",
      });
    } finally {
      socket.close();
      await service.interrupt();
      lifecycle.close();
      await gateway.close();
      db.close();
    }
  },
);

it("ハンクの予算不足と取得不能、空ファイル、内容不変の改名を区別する", async () => {
  const files = ["ref", "oversized", "binary", "error", "missing", "empty", "rename"].map(
    (path): ReviewGuideFile => ({
      path,
      kind: path === "rename" ? "renamed" : "added",
      additions: ["empty", "rename", "binary"].includes(path) ? 0 : 1,
      deletions: 0,
      binary: path === "binary",
    }),
  );
  const input = await buildInput(
    { outline: { ...revision, files, countMismatch: false }, title: "PR", body: "" },
    "ja",
    async (file) => {
      if (file.path === "error") throw Error();
      if (file.path === "missing") return "diff --git a/missing b/missing";
      return `@@ -0,0 +1 @@ ${file.path === "oversized" ? "x".repeat(33000) : ""}\n+test\n`;
    },
  );
  expect(validateGuide(output({ id: "F1H1" }), input).unreferenced).toEqual([
    { path: "oversized", reason: "not_sent" },
    { path: "binary", reason: "patch_unavailable" },
    { path: "error", reason: "patch_unavailable" },
    { path: "missing", reason: "patch_unavailable" },
    { path: "empty", reason: "not_mentioned" },
    { path: "rename", reason: "not_mentioned" },
  ]);
});

it.skipIf(process.platform === "win32").each(["open", "merged"])(
  "先端が進んだ %s PR は GitHub の base で比較し、GC 後も復元する",
  async (state) => {
    const { t, git, head, base, meta, dir, pool, signal } = fixture();
    git("checkout", "-q", "main");
    writeFileSync(join(t.root, "main-only"), "upstream");
    git("add", ".");
    git("commit", "-qm", "base at PR");
    const reported = git("rev-parse", "HEAD");
    writeFileSync(join(dir, "meta"), JSON.stringify({ ...meta, baseRefOid: reported }));
    git("commit", "--allow-empty", "-qm", "advance");
    if (state === "merged") git("merge", "--no-ff", "-qm", "merge", "topic");
    expect(git("merge-base", "main", head)).toBe(state === "merged" ? head : base);
    const { outline } = await snapshot(t, pool, signal);
    expect(outline).toMatchObject({ baseSha: reported, mergeBaseSha: base, headSha: head });
    expect(outline.files.map((f) => f.path)).toEqual(["big", "binary", "end", "後\n改名"]);
    const ns = git("for-each-ref", "--format=%(refname)", "refs/anyprojects/review-guides")
      .split("\n")
      .find((r) => r.endsWith("/head"))
      ?.slice(0, -5);
    if (!ns) throw Error();
    git("checkout", "-q", "topic");
    git("update-ref", "refs/heads/main", base);
    git("update-ref", `${ns}/base`, base);
    git("reflog", "expire", "--expire=now", "--all");
    git("gc", "--prune=now", "--quiet");
    expect(await localOutline(t, signal)).toEqual(outline);
    await pinGuide(t, pool, outline, signal, () => true);
    expect(git("for-each-ref", "--format=%(objectname)", `${ns}/saved/`).split("\n")).toContain(
      reported,
    );
  },
);

it.skipIf(process.platform === "win32")("base が先端の祖先でなければ拒否する", async () => {
  const { t, head, meta, dir, pool, signal } = fixture();
  writeFileSync(join(dir, "meta"), JSON.stringify({ ...meta, baseRefOid: head }));
  await expect(snapshot(t, pool, signal)).rejects.toThrow("diff_unavailable");
});

it.skipIf(process.platform === "win32")(
  "a と a/b の入れ替え、改名元の再利用でも対象パッチに他ファイルを含めない",
  async () => {
    const { t, git, signal } = fixture();
    const path = (name: string) => join(t.root, name);
    writeFileSync(path("a"), "single\n");
    writeFileSync(path("old"), "preserved\noriginal\n");
    git("add", ".");
    git("commit", "-qm", "before");
    const before = git("rev-parse", "HEAD");
    git("rm", "-q", "a");
    mkdirSync(path("a"));
    writeFileSync(path("a/b"), "nested\n");
    git("mv", "old", "new");
    writeFileSync(path("new"), "preserved\nchanged\n");
    writeFileSync(path("old"), "foreign\n");
    git("add", ".");
    git("commit", "-qm", "after");
    const after = git("rev-parse", "HEAD");
    for (const reverse of [false, true]) {
      const rev = {
        ...revision,
        mergeBaseSha: reverse ? after : before,
        headSha: reverse ? before : after,
      };
      const file: ReviewGuideFile = {
        path: "a",
        kind: reverse ? "added" : "deleted",
        binary: false,
        additions: 0,
        deletions: 1,
      };
      const { patch } = await patchFor(t, rev, file, 4096, signal);
      expect(patch).toContain(reverse ? "+single" : "-single");
      expect(patch).not.toContain("nested");
      expect(patch.match(/^diff --git /gm)).toHaveLength(1);
    }
    const { patch } = await patchFor(
      t,
      { ...revision, mergeBaseSha: before, headSha: after },
      { path: "new", oldPath: "old", kind: "renamed", binary: false, additions: 1, deletions: 1 },
      4096,
      signal,
    );
    expect(patch).toContain("-original");
    expect(patch).toContain("+changed");
    expect(patch).not.toContain("foreign");
    expect(patch.match(/^diff --git /gm)).toHaveLength(1);
  },
);

it.skipIf(process.platform === "win32")(
  "DB が先に閉じても interrupt が完了して drain に通知する",
  async () => {
    const { t, pool } = fixture();
    const db = new MainDb(":memory:");
    const queue = await seed(db, t.root);
    const store = new ReviewGuideStore(db);
    const failed = vi.spyOn(store, "failure");
    const service = new ReviewGuideService({
      store,
      pool,
      state: () => queue.getState(),
      changed: () => {},
      generate: async () => {
        throw Error();
      },
    });
    const settled = vi.fn();
    service.onSettled(settled);
    await service.start(command, () => {});
    db.close();
    await expect(service.interrupt()).resolves.toBeUndefined();
    expect(failed.mock.results[0]?.type).toBe("throw");
    expect(service.activeCount).toBe(0);
    expect(settled).toHaveBeenCalledOnce();
  },
);

it.skipIf(process.platform === "win32")(
  "base コミット不足時だけ SHA 指定で補完し、取得後に存在を再確認する",
  async () => {
    const { t, pool, signal, base } = fixture();
    const exec = vi.mocked(gitCommand.execGit);
    const original = exec.getMockImplementation();
    if (!original) throw Error();
    let checks = 0;
    exec.mockImplementation(async (args, opts) => {
      if (args[0] === "cat-file" && ++checks === 1)
        throw Object.assign(new Error("missing"), { code: 128 });
      return original(args, opts);
    });
    const { outline } = await snapshot(t, pool, signal);
    expect(outline.baseSha).toBe(base);
    expect(checks).toBe(2);
    const calls = exec.mock.calls.filter(([args]) => args[0] === "fetch");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[0].at(-1)).toMatch(
      new RegExp(`^\\+${base}:refs/anyprojects/review-guides/.+/candidate-base$`),
    );
  },
);

it.each(["detach", "closing", "revoked", "supervisor"])(
  "remote 照合中に接続・権限が失われたら受理しない (%s)",
  async (reason) => {
    const db = new MainDb(":memory:");
    const queue = await seed(db, temp());
    const store = new ReviewGuideStore(db);
    const begin = vi.spyOn(store, "begin");
    const generate = vi.fn(async () => output({ id: "F1" }));
    const service = new ReviewGuideService({
      store,
      pool: new RepoSemaphorePool(),
      state: () => queue.getState(),
      generate,
      changed: () => {},
    });
    const start = vi.spyOn(service, "start");
    const auth = { mode: "remote", deviceId: "d", deviceName: "phone", scope: "full" } as const;
    db.insertDeviceToken({
      id: auth.deviceId,
      deviceName: auth.deviceName,
      scope: auth.scope,
      tokenHash: "hash",
      tokenPrefix: "prefix",
      createdAt: 1,
      expiresAt: null,
      lastUsedAt: null,
      revokedAt: null,
    });
    const gateway = new WsGateway({
      epoch: "guide",
      mainDb: db,
      commandQueue: queue,
      port: 0,
      reviewGuides: service,
      remoteAuthenticator: {
        authenticate: () => null,
        isDeviceActive: (id) => db.isDeviceTokenActive(id),
      },
    });
    const socket = Object.assign(new EventEmitter(), {
      readyState: Number(WebSocket.OPEN),
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
    });
    const detach = gateway.attachExternalAuthenticatedClient(socket as unknown as WebSocket, auth);
    const send = (frame: object) => socket.emit("message", Buffer.from(JSON.stringify(frame)));
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const remote = vi.spyOn(gitCommand, "execGit").mockImplementationOnce(async () => {
      await waiting;
      return { stdout: "https://github.com/a/b.git\n", stderr: "" };
    });
    try {
      send({ t: "subscribe", projectId, liveThreads: [] });
      send({ t: "command", commandId: "generate", payload: command });
      await vi.waitFor(() =>
        expect(remote).toHaveBeenCalledWith(["remote", "get-url", "origin"], expect.anything()),
      );
      if (reason === "detach") detach();
      if (reason === "closing") socket.readyState = WebSocket.CLOSING;
      if (reason === "revoked") db.revokeDeviceToken(auth.deviceId, Date.now());
      if (reason === "supervisor")
        db.writer
          .prepare("UPDATE device_tokens SET scope='supervisor' WHERE id=?")
          .run(auth.deviceId);
      release();
      await expect(start.mock.results[0]?.value).rejects.toMatchObject({
        code:
          reason === "detach" || reason === "closing" ? "INVALID_STATE" : "REMOTE_SCOPE_FORBIDDEN",
      });
      expect(begin).not.toHaveBeenCalled();
      expect(generate).not.toHaveBeenCalled();
      expect(service.activeCount).toBe(0);
    } finally {
      release();
      detach();
      await service.interrupt();
      await gateway.close();
      db.close();
    }
  },
);

it.skipIf(process.platform === "win32")(
  "refs/replace があっても PR 本来の履歴・一覧・保存済みパッチを使う",
  async () => {
    const { t, git, pool, head, base, signal } = fixture();
    git("checkout", "-qb", "replacement", base);
    writeFileSync(join(t.root, "end"), "local-only\n");
    git("add", "end");
    git("commit", "-qam", "local");
    const replacement = git("rev-parse", "HEAD");
    git("replace", head, replacement);
    expect(git("show", `${head}:end`)).toBe("local-only");
    const { outline } = await snapshot(t, pool, signal);
    expect(outline.mergeBaseSha).toBe(base);
    const end = outline.files.find((file) => file.path === "end");
    if (!end) throw Error();
    const input = await buildInput(
      { outline, title: "PR", body: "" },
      "ja",
      async (file) => (await patchFor(t, outline, file, 32768, signal)).patch,
    );
    expect(input.prompt).toContain("+last");
    expect(input.prompt).not.toContain("local-only");
    git("replace", "-f", head, base);
    expect(await localOutline(t, signal)).toEqual(outline);
    expect((await patchFor(t, outline, end, 4096, signal)).patch).toContain("+last");
  },
);

it.skipIf(process.platform === "win32")(
  "diff.suppressBlankEmpty が有効でも空行後の旧行・新行番号を検証する",
  async () => {
    const { t, git, signal } = fixture();
    git("config", "diff.suppressBlankEmpty", "true");
    writeFileSync(join(t.root, "end"), "\nold\n");
    git("commit", "-qam", "before");
    const before = git("rev-parse", "HEAD");
    writeFileSync(join(t.root, "end"), "\nnew\n");
    git("commit", "-qam", "after");
    const rev = { ...revision, mergeBaseSha: before, headSha: git("rev-parse", "HEAD") };
    const file: ReviewGuideFile = {
      path: "end",
      kind: "modified",
      binary: false,
      additions: 1,
      deletions: 1,
    };
    const { patch } = await patchFor(t, rev, file, 4096, signal);
    const input = await buildInput(
      { outline: { ...rev, files: [file], countMismatch: false }, title: "PR", body: "" },
      "ja",
      async () => patch,
    );
    for (const side of ["old", "new"]) {
      const ref = { id: "F1H1", side, line: 2 };
      expect(validateGuide(output(ref), input).steps[0]?.refs[0]).toMatchObject(ref);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "再生成の DB 更新成功後だけ旧 ref を回収し、失敗・中断では今回の ref だけを戻す",
  async () => {
    const { t, git, head, base, signal, pool } = fixture();
    const saved = () =>
      git("for-each-ref", "--format=%(refname) %(objectname)", "refs/anyprojects/review-guides")
        .split("\n")
        .filter((line) => line.includes("/saved/"))
        .map((line) => line.split(" ")[1])
        .sort();
    const first = { ...revision, headSha: head, baseSha: base, mergeBaseSha: base };
    await pinGuide(t, pool, first, signal, () => true);
    const previous = [base, head].sort();
    expect(saved()).toEqual(previous);
    git("checkout", "-qb", "rewritten", base);
    git("commit", "--allow-empty", "-qm", "force push");
    const next = { ...first, headSha: git("rev-parse", "HEAD") };
    const all = [...previous, next.headSha].sort();
    for (const mode of ["stale", "throw"]) {
      const persist = vi.fn(() => {
        expect(saved()).toEqual(all);
        if (mode === "throw") throw Error("db closed");
        return false;
      });
      await expect(pinGuide(t, pool, next, signal, persist)).rejects.toThrow(
        mode === "throw" ? "db closed" : "diff_unavailable",
      );
      expect(persist).toHaveBeenCalledOnce();
      expect(saved()).toEqual(previous);
    }
    const controller = new AbortController();
    const exec = vi.mocked(gitCommand.execGit);
    const original = exec.getMockImplementation();
    if (!original) throw Error();
    const failed = vi.fn(() => true);
    const newBase = { ...next, baseSha: "1".repeat(40) };
    await expect(pinGuide(t, pool, newBase, signal, failed)).rejects.toThrow();
    expect(failed).not.toHaveBeenCalled();
    expect(saved()).toEqual(previous);
    exec.mockImplementation(async (args, opts) => {
      const result = await original(args, opts);
      if (args[0] === "update-ref" && args.at(-1) === next.headSha) controller.abort();
      return result;
    });
    const aborted = vi.fn(() => true);
    await expect(pinGuide(t, pool, next, controller.signal, aborted)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(aborted).not.toHaveBeenCalled();
    expect(saved()).toEqual(previous);
    const other = { ...t, projectId: "other-project", repoId: "other-repo" };
    await pinGuide(other, pool, first, signal, () => true);
    await pinGuide(t, pool, next, signal, () => {
      expect(saved()).toEqual([...all, ...previous].sort());
      return true;
    });
    expect(saved()).toEqual([...previous, base, next.headSha].sort());
    await pinGuide(other, pool, next, signal, () => true);
    expect(saved()).toEqual([base, base, next.headSha, next.headSha].sort());
  },
);
