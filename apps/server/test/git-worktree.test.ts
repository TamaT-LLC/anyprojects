import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { normalizeWorktreeCopyPaths } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildDetachedReadOnlyDirName,
  buildWorktreeBranchName,
  computeFileFingerprint,
  createIsolatedGitEnv,
  filterUnchangedStagedSetupArtifactPaths,
  GitCheckpointService,
  GitWorktreeService,
  RepoSemaphorePool,
  SETUP_ARTIFACTS_MARKER,
  SETUP_STATUS_MARKER,
  sanitizeBranchSlug,
  WorktreeBranchDeleteError,
} from "../src/git/index.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, copyFile: vi.fn(fs.copyFile) };
});

function runGitSync(args: readonly string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: createIsolatedGitEnv(),
  });
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTempRepo(): { repoPath: string; baseCommit: string } {
  const repoPath = makeTempDir("anyprojects-wt-repo-");
  const emptyExcludesDir = makeTempDir("anyprojects-wt-excludes-");
  const emptyExcludesFile = join(emptyExcludesDir, "excludes");
  writeFileSync(emptyExcludesFile, "", "utf8");

  runGitSync(["init", "-b", "main", repoPath]);
  runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);
  runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
  runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);

  writeFileSync(join(repoPath, "shared.txt"), "alpha\nbeta\ngamma\n");
  writeFileSync(join(repoPath, "rename-me.txt"), "line1\nline2\nline3\nline4\n");
  writeFileSync(join(repoPath, "delete-me.txt"), "obsolete\n");

  runGitSync(["-C", repoPath, "add", "."]);
  runGitSync(["-C", repoPath, "commit", "-m", "initial commit"]);

  const baseCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();

  return { repoPath, baseCommit };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("GitWorktreeService", () => {
  it("コピー設定は空行と重複を取り除き、絶対パスと Git 管理領域を拒否する", () => {
    expect(normalizeWorktreeCopyPaths([" a/b ", "", "a/b", " .env.local "])).toEqual([
      "a/b",
      ".env.local",
    ]);
    for (const path of [
      ".",
      "..",
      "a/../b",
      ".GiT",
      "x/.git/config",
      "x/.git./index",
      "/etc",
      "C:tmp",
      "D:\\tmp",
      "\\\\host",
      "a\0b",
      "file\n",
      "a".repeat(257),
    ]) {
      expect(normalizeWorktreeCopyPaths([path])).toBeNull();
    }
    expect(normalizeWorktreeCopyPaths(Array.from({ length: 33 }, (_, i) => String(i)))).toBeNull();
  });

  it.skipIf(process.platform === "win32")(
    "コピー単独のセットアップで追跡ファイル、外部リンク、読み取り専用 Worktree を保護し Checkpoint から除外する",
    async () => {
      const { repoPath } = createTempRepo();
      const service = new GitWorktreeService();
      const outside = makeTempDir("anyprojects-outside-");
      writeFileSync(join(outside, "secret"), "outside");
      symlinkSync(outside, join(repoPath, "dest-link"));
      runGitSync(["-C", repoPath, "add", "dest-link"]);
      runGitSync(["-C", repoPath, "commit", "-m", "destination link"]);
      unlinkSync(join(repoPath, "dest-link"));
      mkdirSync(join(repoPath, "dest-link"));
      writeFileSync(join(repoPath, "dest-link", "new"), "escape");
      writeFileSync(join(repoPath, "shared.txt"), "local edit");
      writeFileSync(join(repoPath, ".env.local"), "secret", { mode: 0o600 });
      mkdirSync(join(repoPath, "cache", "nested"), { recursive: true });
      writeFileSync(join(repoPath, "cache", "nested", "tool"), "tool", { mode: 0o755 });
      mkdirSync(join(repoPath, "cache", ".git"));
      writeFileSync(join(repoPath, "cache", ".git", "config"), "excluded");
      symlinkSync("nested/tool", join(repoPath, "cache", "bin"));
      mkdirSync(join(repoPath, "cache", ".bin"));
      symlinkSync("../nested/tool", join(repoPath, "cache", ".bin", "command"));
      symlinkSync(relative(join(repoPath, "cache"), outside), join(repoPath, "cache", "external"));
      symlinkSync(outside, join(repoPath, "parent"));
      const stages: unknown[] = [];
      const options = {
        repoPath,
        worktreesRoot: makeTempDir("anyprojects-copy-"),
        projectId: "p",
        threadId: "worker",
        baseBranch: "main",
        slug: "copy",
        worktreeCopyPaths: [
          ".env.local",
          "missing",
          "shared.txt",
          "cache",
          "dest-link/new",
          "parent/secret",
        ],
        onStartup: async (phase: unknown) => {
          stages.push(phase);
        },
      };
      const { worktreePath: wt } = await service.createWorktree(options);
      expect(stages).toEqual(["running_setup"]);
      expect(readFileSync(join(wt, "shared.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
      expect(statSync(join(wt, ".env.local")).mode & 0o777).toBe(0o600);
      expect(readlinkSync(join(wt, "cache", "bin"))).toBe("nested/tool");
      expect(readlinkSync(join(wt, "cache", ".bin", "command"))).toBe("../nested/tool");
      expect(readFileSync(join(wt, "cache", "bin"), "utf8")).toBe("tool");
      for (const path of ["cache/external", "cache/.git", "parent", "missing"])
        expect(existsSync(join(wt, path))).toBe(false);
      expect(existsSync(join(outside, "new"))).toBe(false);
      const gitDir = runGitSync(["-C", wt, "rev-parse", "--git-dir"]).trim();
      expect(JSON.parse(readFileSync(join(gitDir, SETUP_ARTIFACTS_MARKER), "utf8"))).toContainEqual(
        expect.objectContaining({ path: ".env.local" }),
      );
      writeFileSync(join(wt, "worker.txt"), "ok");
      const cp = await new GitCheckpointService().createCheckpoint({
        worktreePath: wt,
        repoId: "r",
        threadId: "worker",
        turnId: "next",
      });
      expect(runGitSync(["-C", wt, "diff", "--name-only", "HEAD", cp.refName]).trim()).toBe(
        "worker.txt",
      );
      writeFileSync(join(wt, ".env.local"), "worker");
      await service.createWorktree(options);
      expect(stages).toEqual(["running_setup"]);
      expect(readFileSync(join(repoPath, ".env.local"), "utf8")).toBe("secret");
      expect(readFileSync(join(wt, ".env.local"), "utf8")).toBe("worker");
      const scripted = await service.createWorktree({
        ...options,
        threadId: "script",
        setupScript: "test -f .env.local && test -f cache/bin",
      });
      expect(scripted.setupExitCode).toBe(0);
      const retry = { ...options, threadId: "retry", setupScript: "exit 7" };
      expect((await service.createWorktree(retry)).setupExitCode).toBe(7);
      const resumed = await service.createWorktree({ ...options, threadId: "retry" });
      expect(resumed.alreadyExisted).toBe(true);
      expect(stages).toEqual(["running_setup", "running_setup", "running_setup", "running_setup"]);
      const review = await service.createDetachedReadOnlyWorktree({
        ...options,
        threadId: "review",
      });
      const coord = await service.createCoordinatorReadOnlyWorktree({
        ...options,
        threadId: "coord",
      });
      for (const target of [review, coord])
        expect(existsSync(join(target.worktreePath, ".env.local"))).toBe(false);
    },
  );

  it("2件目のコピーで I/O エラーが発生しても、未公開の領域を消して全件再試行する", async () => {
    const { repoPath } = createTempRepo();
    const reserved = "app/.anyprojects-cow-stage-123-AbCd12";
    mkdirSync(join(repoPath, reserved), { recursive: true });
    writeFileSync(join(repoPath, reserved, "tracked"), "keep");
    writeFileSync(join(repoPath, "app/tracked"), "keep");
    runGitSync(["-C", repoPath, "add", "app"]);
    runGitSync(["-C", repoPath, "commit", "-m", "track app"]);
    mkdirSync(join(repoPath, "app/cache"));
    for (const name of ["a", "b"]) writeFileSync(join(repoPath, "app/cache", name), name);
    const service = new GitWorktreeService();
    const options = {
      repoPath,
      worktreesRoot: makeTempDir("anyprojects-io-"),
      projectId: "p",
      threadId: "w",
      baseBranch: "main",
      slug: "copy",
      worktreeCopyPaths: ["app"],
    };
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(copyFile).mockImplementationOnce(fs.copyFile).mockRejectedValueOnce(new Error("EIO"));
    await expect(service.createWorktree(options)).rejects.toThrow("EIO");
    const dest = join(options.worktreesRoot, "p", "w");
    expect(readdirSync(join(dest, "app")).sort()).toEqual([
      ".anyprojects-cow-stage-123-AbCd12",
      "tracked",
    ]);
    const stale = join(dest, "app/.anyprojects-cow-stage-111-AbCd12");
    mkdirSync(stale);
    writeFileSync(join(stale, "partial"), "partial");
    // 公開中の中断で、リンク先のディレクトリだけが先に配置された状態を再現する。
    if (process.platform !== "win32") {
      mkdirSync(join(dest, "app/cache"));
      writeFileSync(join(dest, "app/cache/a"), "a");
      symlinkSync("cache/a", join(repoPath, "app/bin"));
      symlinkSync("cache/b", join(repoPath, "app/bin2"));
      symlinkSync("tracked", join(repoPath, "app/to-tracked"));
    }
    expect((await service.createWorktree(options)).alreadyExisted).toBe(true);
    expect(existsSync(stale)).toBe(false);
    if (process.platform !== "win32") {
      expect(readlinkSync(join(dest, "app/bin"))).toBe("cache/a");
      expect(readlinkSync(join(dest, "app/bin2"))).toBe("cache/b");
      expect(existsSync(join(dest, "app/to-tracked"))).toBe(false);
    }
    expect(readFileSync(join(dest, reserved, "tracked"), "utf8")).toBe("keep");
    for (const name of ["a", "b"])
      expect(readFileSync(join(dest, "app/cache", name), "utf8")).toBe(name);
    const cp = await new GitCheckpointService().createCheckpoint({
      worktreePath: dest,
      repoId: "r",
      threadId: "w",
      turnId: "next",
    });
    expect(runGitSync(["-C", dest, "diff", "--name-only", "HEAD", cp.refName]).trim()).toBe("");
  });

  it("上限超過で未完成のキャッシュを公開せず、残骸を清掃して再試行する", async () => {
    const { repoPath } = createTempRepo();
    const cache = join(repoPath, "node_modules");
    mkdirSync(cache);
    chmodSync(cache, 0o755);
    writeFileSync(join(cache, "one"), "1");
    writeFileSync(join(cache, "two"), "2");
    const service = new GitWorktreeService();
    const options = {
      repoPath,
      worktreesRoot: makeTempDir("anyprojects-stage-"),
      projectId: "p",
      threadId: "w",
      baseBranch: "main",
      slug: "copy",
      worktreeCopyPaths: ["node_modules"],
    };
    const dest = join(options.worktreesRoot, "p", "w");
    const stages = () => readdirSync(dest).filter((n) => n.startsWith(".anyprojects-cow-stage-"));
    await expect(service.createWorktree({ ...options, copyMaxEntries: 2 })).rejects.toThrow(
      /entry limit/,
    );
    const gitDir = runGitSync(["-C", dest, "rev-parse", "--git-dir"]).trim();
    const completed = () =>
      JSON.parse(readFileSync(join(gitDir, SETUP_STATUS_MARKER), "utf8")).completed;
    expect(completed()).toBe(false);
    expect(existsSync(join(dest, "node_modules"))).toBe(false);
    expect(stages()).toEqual([]);
    const stale = join(dest, ".anyprojects-cow-stage-111-AbCd12");
    mkdirSync(stale);
    writeFileSync(join(stale, "partial"), "partial");
    await expect(service.createWorktree({ ...options, copyTimeoutMs: 0 })).rejects.toThrow(
      /timed out/,
    );
    expect(stages()).toEqual([]);
    expect(completed()).toBe(false);
    expect((await service.createWorktree(options)).alreadyExisted).toBe(true);
    expect(completed()).toBe(true);
    expect(stages()).toEqual([]);
    expect(readFileSync(join(dest, "node_modules", "one"), "utf8")).toBe("1");
    expect(readFileSync(join(dest, "node_modules", "two"), "utf8")).toBe("2");
    if (process.platform !== "win32")
      expect(statSync(join(dest, "node_modules")).mode & 0o777).toBe(0o755);
  });

  it("追跡済みディレクトリでは欠損した項目だけを複製し、未信頼なら配下の秘密ファイルも除外する", async () => {
    const { repoPath } = createTempRepo();
    const app = join(repoPath, "app");
    mkdirSync(app);
    writeFileSync(join(app, "tracked"), "committed");
    runGitSync(["-C", repoPath, "add", "app"]);
    runGitSync(["-C", repoPath, "commit", "-m", "track app"]);
    writeFileSync(join(app, "tracked"), "local");
    mkdirSync(join(app, "cache"));
    writeFileSync(join(app, "cache", "index"), "ok");
    const secrets = [
      ".env.local",
      "app/.env.test",
      "app/cache/server.pem",
      "app/cache/keys.key",
      "app/clientSecretData",
      "app/credential-store",
    ];
    for (const path of secrets) writeFileSync(join(repoPath, path), "private");
    const service = new GitWorktreeService();
    for (const trustLevel of ["trusted", "untrusted"] as const) {
      const { worktreePath } = await service.createWorktree({
        repoPath,
        worktreesRoot: makeTempDir("anyprojects-merge-"),
        projectId: "p",
        threadId: trustLevel,
        baseBranch: "main",
        slug: "merge",
        worktreeCopyPaths: [".env.local", "app"],
        trustLevel,
      });
      expect(readFileSync(join(worktreePath, "app", "tracked"), "utf8")).toBe("committed");
      expect(readFileSync(join(worktreePath, "app", "cache", "index"), "utf8")).toBe("ok");
      for (const path of secrets)
        expect(existsSync(join(worktreePath, path))).toBe(trustLevel === "trusted");
    }
  });

  it("各基点の後の未コミット変更だけを取得し、欠損したレビューでも HEAD と index を保持する", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const service = new GitWorktreeService({ semaphores });
    const input = { repoId: "r", worktreePath: repoPath, threadId: "w" };
    const index = readFileSync(join(repoPath, ".git", "index"));
    writeFileSync(join(repoPath, "before"), "previous");
    const review = await checkpoints.createCheckpoint({ ...input, turnId: "review" });
    writeFileSync(join(repoPath, "between"), "after review");
    const start = await checkpoints.createCheckpoint({ ...input, turnId: "latest-start" });
    const opts = { ...input, repoPath, headRef: start.refName };
    const latest = { ...opts, scope: "latest_turn" as const, baseCommit: start.refName };
    expect((await service.extractDiff(latest)).files).toEqual([]);
    writeFileSync(join(repoPath, "now"), "live");
    expect((await service.extractDiff(latest)).files.map((f) => f.path)).toEqual(["now"]);
    const since = { ...opts, scope: "since_last_review" as const, baseCommit: review.treeSha };
    expect((await service.extractDiff(since)).files.map((f) => f.path)).toEqual(["between", "now"]);
    expect((await service.extractDiff({ ...opts, baseCommit })).files.map((f) => f.path)).toEqual([
      "before",
      "between",
      "now",
    ]);
    for (const missing of ["0".repeat(40), "HEAD", "--cached"]) {
      expect(await service.extractDiff({ ...since, baseCommit: missing })).toMatchObject({
        files: [],
        scopeUnavailableReason: "baseline_missing",
      });
    }
    expect(runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim()).toBe(baseCommit);
    expect(readFileSync(join(repoPath, ".git", "index"))).toEqual(index);
  });
  it("sanitizes slugs and builds deterministic ap/<slug>-<shortThreadId> branch names", () => {
    expect(sanitizeBranchSlug("Fix Auth / OAuth2!!")).toBe("fix-auth-oauth2");
    expect(sanitizeBranchSlug("   ---   ")).toBe("work");
    expect(buildWorktreeBranchName("Add Diff Viewer", "thread-01JABC1234")).toBe(
      "ap/add-diff-viewer-jabc1234",
    );
  });

  it("creates isolated worktrees idempotently, disables gc.auto, and removes worktrees cleanly", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-root-");
    const semaphores = new RepoSemaphorePool();
    const service = new GitWorktreeService({ semaphores });

    const created = await service.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-worker-01",
      slug: "Implement Diff Viewer!",
      baseBranch: "main",
    });

    expect(created.alreadyExisted).toBe(false);
    expect(created.baseCommit).toBe(baseCommit);
    expect(created.baseBranch).toBe("main");
    expect(created.branchName).toBe("ap/implement-diff-viewer-worker01");
    expect(created.worktreePath).toBe(join(worktreesRoot, "proj-1", "thread-worker-01"));
    expect(existsSync(join(created.worktreePath, "shared.txt"))).toBe(true);

    // Verify gc.auto=0 was configured on the repo
    const gcAuto = runGitSync(["-C", repoPath, "config", "--get", "gc.auto"]).trim();
    expect(gcAuto).toBe("0");

    // Calling createWorktree again for the same thread is idempotent
    const second = await service.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-worker-01",
      slug: "Implement Diff Viewer!",
      baseBranch: "main",
    });
    expect(second.alreadyExisted).toBe(true);
    expect(second.worktreePath).toBe(created.worktreePath);
    expect(second.branchName).toBe(created.branchName);

    // Removing the worktree removes directory, prunes git metadata, and deletes ap/* branch
    const removed = await service.removeWorktree({
      repoPath,
      repoId: "repo-1",
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      force: true,
    });
    expect(removed.removed).toBe(true);
    expect(removed.pruned).toBe(true);
    expect(removed.deletedBranch).toBe(true);
    expect(existsSync(created.worktreePath)).toBe(false);

    // Removing again is safe & idempotent
    const removedAgain = await service.removeWorktree({
      repoPath,
      repoId: "repo-1",
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      force: true,
    });
    expect(removedAgain.removed).toBe(false);
    expect(removedAgain.pruned).toBe(true);
  });

  it("extracts added, modified, deleted, renamed, and binary diffs from invisible checkpoint refs without touching working tree", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    // Create uncommitted edits: modify, rename, delete, add text, add binary
    writeFileSync(join(repoPath, "shared.txt"), "alpha\nbeta-changed\ngamma\ndelta\n");
    unlinkSync(join(repoPath, "rename-me.txt"));
    writeFileSync(join(repoPath, "renamed-file.txt"), "line1\nline2\nline3\nline4\nline5\n");
    unlinkSync(join(repoPath, "delete-me.txt"));
    writeFileSync(join(repoPath, "added file.txt"), "hello world\n");
    writeFileSync(join(repoPath, "asset.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0x00]));

    const statusBefore = runGitSync(["-C", repoPath, "status", "--porcelain"]);
    const indexBefore = readFileSync(join(repoPath, ".git", "index"));

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "thread-diff",
      turnId: "turn-1",
    });

    const diff = await worktrees.extractDiff({
      repoPath,
      threadId: "thread-diff",
      baseCommit,
      headRef: cp.refName,
    });

    expect(diff.threadId).toBe("thread-diff");
    expect(diff.baseCommit).toBe(baseCommit);
    expect(diff.headRef).toBe(cp.refName);
    expect(diff.truncated).toBe(false);

    const byPath = new Map(diff.files.map((f) => [f.path, f]));

    const modified = byPath.get("shared.txt");
    expect(modified).toBeDefined();
    expect(modified?.status).toBe("modified");
    expect(modified?.additions).toBe(2);
    expect(modified?.deletions).toBe(1);
    expect(modified?.binary).toBe(false);
    expect(modified?.patch).toContain("+beta-changed");

    const renamed = byPath.get("renamed-file.txt");
    expect(renamed).toBeDefined();
    expect(renamed?.status).toBe("renamed");
    expect(renamed?.oldPath).toBe("rename-me.txt");
    expect(renamed?.additions).toBe(1);
    expect(renamed?.deletions).toBe(0);

    const deleted = byPath.get("delete-me.txt");
    expect(deleted).toBeDefined();
    expect(deleted?.status).toBe("deleted");
    expect(deleted?.deletions).toBe(1);

    const added = byPath.get("added file.txt");
    expect(added).toBeDefined();
    expect(added?.status).toBe("added");
    expect(added?.additions).toBe(1);

    const binary = byPath.get("asset.bin");
    expect(binary).toBeDefined();
    expect(binary?.status).toBe("added");
    expect(binary?.binary).toBe(true);
    expect(binary?.additions).toBe(0);
    expect(binary?.deletions).toBe(0);
    expect(binary?.patch).toContain("Binary file differs");

    // Verify extractDiff did NOT touch working tree or .git/index
    expect(runGitSync(["-C", repoPath, "status", "--porcelain"])).toBe(statusBefore);
    expect(readFileSync(join(repoPath, ".git", "index")).equals(indexBefore)).toBe(true);
  });

  it("truncates huge diffs cleanly when maxPatchBytes is exceeded", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const bigLines = Array.from({ length: 400 }, (_, i) => `line-${i}: ${"x".repeat(40)}`).join(
      "\n",
    );
    writeFileSync(join(repoPath, "huge.txt"), `${bigLines}\n`);

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: repoPath,
      threadId: "thread-huge",
      turnId: "turn-1",
    });

    const diff = await worktrees.extractDiff({
      repoPath,
      threadId: "thread-huge",
      baseCommit,
      headRef: cp.refName,
      maxPatchBytes: 1024,
    });

    expect(diff.truncated).toBe(true);
    expect(diff.files).toHaveLength(1);
    expect(diff.files[0]?.path).toBe("huge.txt");
    expect(diff.files[0]?.patch).toContain("(diff truncated)");
    expect(Buffer.byteLength(diff.files[0]?.patch ?? "", "utf8")).toBeLessThanOrEqual(1024);
  });

  it("skips git merge-tree for disjoint worktrees and catches uncommitted-checkpoint conflicts when intersecting", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-conflicts-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);

    const observedGitCommands: string[][] = [];
    const worktrees = new GitWorktreeService({
      semaphores,
      onGitCommand: (args) => {
        observedGitCommands.push([...args]);
      },
    });

    const wtA = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-a",
      slug: "task-a",
      baseBranch: "main",
    });
    const wtB = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-b",
      slug: "task-b",
      baseBranch: "main",
    });
    const wtC = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-c",
      slug: "task-c",
      baseBranch: "main",
    });

    // Worker A edits shared.txt (uncommitted!)
    writeFileSync(join(wtA.worktreePath, "shared.txt"), "alpha\nworker-A-change\ngamma\n");
    const cpA = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtA.worktreePath,
      threadId: "worker-a",
      turnId: "turn-1",
    });

    // Worker B edits ONLY worker-b-only.txt (disjoint from A and C!)
    writeFileSync(join(wtB.worktreePath, "worker-b-only.txt"), "totally independent\n");
    const cpB = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtB.worktreePath,
      threadId: "worker-b",
      turnId: "turn-1",
    });

    // First verify disjoint pair (A, B) runs ZERO merge-tree commands
    observedGitCommands.length = 0;
    const disjointRes = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-1",
      baseCommit,
      checkpoints: [
        { threadId: "worker-a", checkpointRef: cpA.refName },
        { threadId: "worker-b", checkpointRef: cpB.refName },
      ],
    });

    expect(disjointRes.evaluatedPairs).toBe(1);
    expect(disjointRes.skippedPairs).toBe(1);
    expect(disjointRes.mergeTreeCalls).toBe(0);
    expect(disjointRes.conflictsByThread["worker-a"]).toEqual([]);
    expect(disjointRes.conflictsByThread["worker-b"]).toEqual([]);
    expect(observedGitCommands.some((args) => args[0] === "merge-tree")).toBe(false);

    // Worker C edits the SAME line of shared.txt (uncommitted!) -> conflicts with A, disjoint from B
    writeFileSync(join(wtC.worktreePath, "shared.txt"), "alpha\nworker-C-change\ngamma\n");
    const cpC = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: wtC.worktreePath,
      threadId: "worker-c",
      turnId: "turn-1",
    });

    observedGitCommands.length = 0;
    const allRes = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-1",
      baseCommit,
      checkpoints: [
        { threadId: "worker-a", checkpointRef: cpA.refName },
        { threadId: "worker-b", checkpointRef: cpB.refName },
        { threadId: "worker-c", checkpointRef: cpC.refName },
      ],
    });

    // 3 pairs total: (A,B) disjoint, (B,C) disjoint, (A,C) intersecting -> ONLY 1 merge-tree call!
    expect(allRes.evaluatedPairs).toBe(3);
    expect(allRes.skippedPairs).toBe(2);
    expect(allRes.mergeTreeCalls).toBe(1);

    const mergeTreeInvocations = observedGitCommands.filter((args) => args[0] === "merge-tree");
    expect(mergeTreeInvocations).toHaveLength(1);

    // Also verify changed-files cache avoided re-running `git diff --name-only` for A and B
    const diffNameOnlyInvocations = observedGitCommands.filter(
      (args) => args[0] === "diff" && args[1] === "--name-only",
    );
    expect(diffNameOnlyInvocations).toHaveLength(1);

    expect(allRes.conflictsByThread["worker-a"]).toEqual([
      {
        threadId: "worker-a",
        conflictingThreadId: "worker-c",
        conflictingFiles: ["shared.txt"],
      },
    ]);
    expect(allRes.conflictsByThread["worker-c"]).toEqual([
      {
        threadId: "worker-c",
        conflictingThreadId: "worker-a",
        conflictingFiles: ["shared.txt"],
      },
    ]);
    expect(allRes.conflictsByThread["worker-b"]).toEqual([]);
  });

  it("branches a new worktree from an invisible checkpoint ref via fromCommit without touching main checkout", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-fork-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    const source = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-source-01",
      slug: "source-task",
      baseBranch: "main",
    });

    // Uncommitted edits inside source worktree captured only as an invisible checkpoint ref
    writeFileSync(join(source.worktreePath, "shared.txt"), "alpha\nfrom-checkpoint\ngamma\n");
    writeFileSync(join(source.worktreePath, "checkpoint-only.txt"), "captured in ref\n");

    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: source.worktreePath,
      threadId: "worker-source-01",
      turnId: "turn-fork-1",
    });

    const forked = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-fork-02",
      slug: "fork-from-cp",
      baseBranch: "main",
      fromCommit: cp.refName,
    });

    expect(forked.alreadyExisted).toBe(false);
    expect(forked.baseCommit).toBe(cp.commitSha);
    expect(readFileSync(join(forked.worktreePath, "shared.txt"), "utf8")).toBe(
      "alpha\nfrom-checkpoint\ngamma\n",
    );
    expect(readFileSync(join(forked.worktreePath, "checkpoint-only.txt"), "utf8")).toBe(
      "captured in ref\n",
    );

    const forkedHead = runGitSync(["-C", forked.worktreePath, "rev-parse", "HEAD"]).trim();
    expect(forkedHead).toBe(cp.commitSha);

    // Main checkout remains untouched
    expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("alpha\nbeta\ngamma\n");
    expect(existsSync(join(repoPath, "checkpoint-only.txt"))).toBe(false);
  });

  it("executes worktreeSetupScript with ANYPROJECTS_WORKTREE_PATH & ANYPROJECTS_REPO_ROOT and respects bounded timeout", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-setup-");
    const worktrees = new GitWorktreeService();

    // Untracked local env template in repo root (not committed, like .env.local)
    writeFileSync(join(repoPath, ".env.example"), "API_MODE=local\nPORT=4200\n");

    const copyEnvCmd =
      process.platform === "win32"
        ? 'copy "%ANYPROJECTS_REPO_ROOT%\\.env.example" "%ANYPROJECTS_WORKTREE_PATH%\\.env" && echo env-ready'
        : 'cp "$ANYPROJECTS_REPO_ROOT/.env.example" "$ANYPROJECTS_WORKTREE_PATH/.env" && echo "env-ready"';

    const created = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-01",
      slug: "setup-script",
      baseBranch: "main",
      setupScript: copyEnvCmd,
    });

    expect(created.alreadyExisted).toBe(false);
    expect(created.setupExitCode).toBe(0);
    expect(created.setupOutput).toContain("env-ready");
    expect(readFileSync(join(created.worktreePath, ".env"), "utf8")).toBe(
      "API_MODE=local\nPORT=4200\n",
    );

    // Idempotent second call skips setupScript
    const again = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-01",
      slug: "setup-script",
      baseBranch: "main",
      setupScript: 'echo "should-not-run"',
    });
    expect(again.alreadyExisted).toBe(true);
    expect(again.setupExitCode).toBeUndefined();
    expect(again.setupOutput).toBeUndefined();

    // Non-zero exit returns exit code & output without throwing away the worktree
    const failedSetup = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-fail",
      slug: "setup-fail",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? "echo setup failed 1>&2 & exit /b 7"
          : 'echo "setup failed" >&2; exit 7',
    });
    expect(failedSetup.setupExitCode).toBe(7);
    expect(failedSetup.setupOutput).toContain("setup failed");
    expect(existsSync(failedSetup.worktreePath)).toBe(true);

    // Bounded timeout kills runaway setup script cleanly
    const timedOut = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "worker-setup-timeout",
      slug: "setup-timeout",
      baseBranch: "main",
      setupScript: process.platform === "win32" ? "ping -n 6 127.0.0.1 >nul" : "sleep 5",
      setupTimeoutMs: 150,
    });
    expect(timedOut.setupExitCode).toBe(124);
    expect(timedOut.setupOutput).toContain("timed out");
  });

  it("adopts winning Arena branch into baseBranch (fast-forward uncommitted worktree, checkpoint merge, detached baseBranch, and conflict abort)", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-adopt-");
    const semaphores = new RepoSemaphorePool();
    const checkpoints = new GitCheckpointService(semaphores);
    const worktrees = new GitWorktreeService({ semaphores });

    // 1. Fast-forward adoption committing uncommitted winner worktree changes
    const winner1 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-01",
      slug: "arena-codex",
      baseBranch: "main",
    });
    writeFileSync(join(winner1.worktreePath, "arena-winner.txt"), "codex solution\n");

    const adopted1 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner1.branchName,
      worktreePath: winner1.worktreePath,
      commitMessage: "Adopt codex arena winner",
    });

    expect(adopted1.mergedIntoBranch).toBe("main");
    expect(adopted1.fastForward).toBe(true);
    expect(adopted1.committedWorktreeChanges).toBe(true);
    const mainHead1 = runGitSync(["-C", repoPath, "rev-parse", "refs/heads/main"]).trim();
    expect(mainHead1).toBe(adopted1.adoptedCommit);
    expect(readFileSync(join(repoPath, "arena-winner.txt"), "utf8")).toBe("codex solution\n");

    // 2. Non-FF merge from invisible winnerCheckpointRef when main has advanced concurrently
    const winner2 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-02",
      slug: "arena-claude",
      baseBranch: "main",
    });
    writeFileSync(join(winner2.worktreePath, "claude-feature.txt"), "claude checkpoint work\n");
    const winner2Cp = await checkpoints.createCheckpoint({
      repoId: "repo-1",
      worktreePath: winner2.worktreePath,
      threadId: "arena-win-02",
      turnId: "turn-1",
    });

    // Advance main on a disjoint file so merge is non-FF
    writeFileSync(join(repoPath, "main-concurrent.txt"), "main moved forward\n");
    runGitSync(["-C", repoPath, "add", "main-concurrent.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "main concurrent change"]);

    const adopted2 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner2.branchName,
      winnerCheckpointRef: winner2Cp.refName,
      commitMessage: "Merge claude arena winner",
    });

    expect(adopted2.mergedIntoBranch).toBe("main");
    expect(adopted2.fastForward).toBe(false);
    expect(adopted2.committedWorktreeChanges).toBe(true);
    expect(readFileSync(join(repoPath, "claude-feature.txt"), "utf8")).toBe(
      "claude checkpoint work\n",
    );
    expect(readFileSync(join(repoPath, "main-concurrent.txt"), "utf8")).toBe(
      "main moved forward\n",
    );

    // 3. Adopt into main while repoPath is checked out on a different branch (no checkout disturbance)
    runGitSync(["-C", repoPath, "checkout", "-b", "user-other-branch"]);
    const winner3 = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-win-03",
      slug: "arena-grok",
      baseBranch: "main",
    });
    writeFileSync(join(winner3.worktreePath, "grok-work.txt"), "grok solution\n");

    const adopted3 = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-1",
      baseBranch: "main",
      winnerBranch: winner3.branchName,
      worktreePath: winner3.worktreePath,
      commitMessage: "Adopt grok while main not checked out",
    });

    expect(adopted3.mergedIntoBranch).toBe("main");
    expect(runGitSync(["-C", repoPath, "rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(
      "user-other-branch",
    );
    expect(runGitSync(["-C", repoPath, "show", `${adopted3.adoptedCommit}:grok-work.txt`])).toBe(
      "grok solution\n",
    );

    // 4. Conflict aborts cleanly leaving main checkout clean
    runGitSync(["-C", repoPath, "checkout", "main"]);
    const conflicting = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "arena-conflict-04",
      slug: "arena-conflict",
      baseBranch: "main",
    });
    writeFileSync(join(conflicting.worktreePath, "shared.txt"), "alpha\nwinner-conflict\ngamma\n");
    writeFileSync(join(repoPath, "shared.txt"), "alpha\nmain-conflict\ngamma\n");
    runGitSync(["-C", repoPath, "add", "shared.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "main conflicting edit"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-1",
        baseBranch: "main",
        winnerBranch: conflicting.branchName,
        worktreePath: conflicting.worktreePath,
        commitMessage: "Conflicting adoption",
      }),
    ).rejects.toThrow(/Failed to merge/);

    // Verify merge was aborted cleanly (no conflict markers or dirty index on main)
    expect(runGitSync(["-C", repoPath, "status", "--porcelain"]).trim()).toBe("");
  });

  it("creates detached read-only worktrees for /btw --read-only without creating a branch", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-btw-ro-");
    const worktrees = new GitWorktreeService();

    expect(buildDetachedReadOnlyDirName("thread-btw-01JXYZ9999")).toBe(
      "btw-ro-thread-btw-01JXYZ9999",
    );
    expect(buildDetachedReadOnlyDirName("worker-a-12345678")).not.toBe(
      buildDetachedReadOnlyDirName("worker-b-12345678"),
    );

    const ro = await worktrees.createDetachedReadOnlyWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-btw-01JXYZ9999",
      baseBranch: "main",
    });

    expect(ro.alreadyExisted).toBe(false);
    expect(ro.branchName).toBeNull();
    expect(ro.baseCommit).toBe(baseCommit);
    expect(ro.worktreePath).toBe(join(worktreesRoot, "proj-1", "btw-ro-thread-btw-01JXYZ9999"));
    expect(existsSync(join(ro.worktreePath, "shared.txt"))).toBe(true);

    // HEAD is detached
    expect(runGitSync(["-C", ro.worktreePath, "rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(
      "HEAD",
    );

    // Idempotent second call
    const roAgain = await worktrees.createDetachedReadOnlyWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-btw-01JXYZ9999",
      baseBranch: "main",
    });
    expect(roAgain.alreadyExisted).toBe(true);
    expect(roAgain.worktreePath).toBe(ro.worktreePath);
  });

  it("refuses reusing existing branch when fromCommit differs, kills setup child process tree on timeout, rejects stale checkpoint overwrite, and resolves non-ASCII paths with -z", async () => {
    const parent = makeTempDir("anyprojects-wt-hardening-");
    const repoPath = join(parent, "開発-repo");
    mkdirSync(repoPath, { recursive: true });
    runGitSync(["init", "-b", "main", repoPath]);
    runGitSync(["-C", repoPath, "config", "user.name", "Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@example.com"]);
    writeFileSync(join(repoPath, "shared.txt"), "base\n", "utf8");
    runGitSync(["-C", repoPath, "add", "."]);
    runGitSync(["-C", repoPath, "commit", "-m", "initial"]);
    const baseCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();

    writeFileSync(join(repoPath, "shared.txt"), "second\n", "utf8");
    runGitSync(["-C", repoPath, "add", "shared.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "second"]);
    const secondCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();

    const worktreesRoot = makeTempDir("anyprojects-wt-hardening-out-");
    const worktrees = new GitWorktreeService();

    // 1. Existing branch tip mismatch against fromCommit must be rejected cleanly
    const mismatchWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-branch-mismatch",
      slug: "mismatch",
      baseBranch: "main",
      fromCommit: baseCommit,
    });
    await worktrees.removeWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreePath: mismatchWt.worktreePath,
      force: true,
    });
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-h1",
        worktreesRoot,
        projectId: "proj-h",
        threadId: "th-branch-mismatch",
        slug: "mismatch",
        baseBranch: "main",
        fromCommit: secondCommit,
      }),
    ).rejects.toThrow(/does not match requested fromCommit/);
    expect(runGitSync(["-C", repoPath, "rev-parse", mismatchWt.branchName]).trim()).toBe(
      baseCommit,
    );

    // 2. Non-ASCII repo checkout path is detected cleanly by --porcelain -z when adopting
    const asciiSafeWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-unicode-adopt",
      slug: "unicode-adopt",
      baseBranch: "main",
      fromCommit: secondCommit,
    });
    writeFileSync(join(asciiSafeWt.worktreePath, "feature.txt"), "unicode-ok\n", "utf8");
    runGitSync(["-C", asciiSafeWt.worktreePath, "add", "feature.txt"]);
    runGitSync(["-C", asciiSafeWt.worktreePath, "commit", "-m", "unicode feature"]);
    const adoptedUnicode = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h1",
      baseBranch: "main",
      winnerBranch: asciiSafeWt.branchName,
      worktreePath: asciiSafeWt.worktreePath,
      commitMessage: "Adopt unicode branch",
    });
    expect(adoptedUnicode.mergedIntoBranch).toBe("main");
    expect(existsSync(join(repoPath, "feature.txt"))).toBe(true);

    // 3. Stale checkpoint must NOT overwrite newer winner commits
    const winnerWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h1",
      worktreesRoot,
      projectId: "proj-h",
      threadId: "th-stale-cp",
      slug: "stale-cp",
      baseBranch: "main",
    });
    writeFileSync(join(winnerWt.worktreePath, "old-cp.txt"), "cp\n", "utf8");
    runGitSync(["-C", winnerWt.worktreePath, "add", "old-cp.txt"]);
    runGitSync(["-C", winnerWt.worktreePath, "commit", "-m", "cp commit"]);
    const staleCpRef = "refs/anyprojects/checkpoints/th-stale-cp/t1";
    const cpSha = runGitSync(["-C", repoPath, "rev-parse", winnerWt.branchName]).trim();
    runGitSync(["-C", repoPath, "update-ref", staleCpRef, cpSha]);

    runGitSync(["-C", winnerWt.worktreePath, "reset", "--hard", "HEAD~1"]);
    writeFileSync(join(winnerWt.worktreePath, "fix.txt"), "real fix\n", "utf8");
    runGitSync(["-C", winnerWt.worktreePath, "add", "fix.txt"]);
    runGitSync(["-C", winnerWt.worktreePath, "commit", "-m", "winner fix 1"]);
    writeFileSync(join(winnerWt.worktreePath, "fix2.txt"), "real fix 2\n", "utf8");
    runGitSync(["-C", winnerWt.worktreePath, "add", "fix2.txt"]);
    runGitSync(["-C", winnerWt.worktreePath, "commit", "-m", "winner fix 2"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h1",
        baseBranch: "main",
        winnerBranch: winnerWt.branchName,
        winnerCheckpointRef: staleCpRef,
        worktreePath: winnerWt.worktreePath,
        commitMessage: "Adopt stale checkpoint",
      }),
    ).rejects.toThrow(/newer commits past checkpoint/);

    // 4. Setup script timeout terminates child process tree before resolving setupExitCode 124
    if (process.platform !== "win32") {
      const pidPath = join(worktreesRoot, "late-child.pid");
      const pidTmpPath = join(worktreesRoot, "late-child.pid.tmp");
      const readyPath = join(worktreesRoot, "late-child.ready");
      const createTimeoutWorktree = worktrees.createWorktree({
        repoPath,
        repoId: "repo-h1",
        worktreesRoot,
        projectId: "proj-h",
        threadId: "th-timeout-tree",
        slug: "timeout-tree",
        baseBranch: "main",
        // Redirected stdio + trapped SIGTERM child outliving /bin/sh must still be SIGKILLed before setup finishes
        setupScript: `sh -c 'trap "" TERM; sleep 30 & child=$!; printf "%s %s\\n" "$$" "$child" > "${pidTmpPath}" && mv "${pidTmpPath}" "${pidPath}" && : > "${readyPath}"; wait' </dev/null >/dev/null 2>&1 & wait`,
        setupTimeoutMs: 1_500,
      });
      let createSettled = false;
      void createTimeoutWorktree.then(
        () => {
          createSettled = true;
        },
        () => {
          createSettled = true;
        },
      );
      const safetyDeadline = Date.now() + 10_000;
      const recordedPids: number[] = [];
      const isPidAlive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
        } catch (err) {
          return (err as NodeJS.ErrnoException).code !== "ESRCH";
        }
        if (process.platform === "linux") {
          try {
            const stat = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
              encoding: "utf8",
            }).trim();
            if (stat === "" || stat.startsWith("Z")) {
              return false;
            }
          } catch {
            try {
              process.kill(pid, 0);
              return true;
            } catch (err) {
              return (err as NodeJS.ErrnoException).code !== "ESRCH";
            }
          }
        }
        return true;
      };
      try {
        while (!existsSync(readyPath) && !createSettled && Date.now() < safetyDeadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(existsSync(readyPath)).toBe(true);
        const timeoutWt = await createTimeoutWorktree;
        expect(timeoutWt.setupExitCode).toBe(124);
        expect(existsSync(pidPath)).toBe(true);
        for (const raw of readFileSync(pidPath, "utf8").trim().split(/\s+/)) {
          recordedPids.push(Number.parseInt(raw, 10));
        }
        expect(recordedPids).toHaveLength(2);
        for (const pid of recordedPids) {
          expect(Number.isInteger(pid) && pid > 0).toBe(true);
          expect(isPidAlive(pid)).toBe(false);
        }
      } finally {
        if (recordedPids.length === 0 && existsSync(pidPath)) {
          for (const raw of readFileSync(pidPath, "utf8").trim().split(/\s+/)) {
            const parsed = Number.parseInt(raw, 10);
            if (Number.isInteger(parsed) && parsed > 0) {
              recordedPids.push(parsed);
            }
          }
        }
        for (const pid of recordedPids) {
          if (Number.isInteger(pid) && pid > 0 && isPidAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch {
              // already exited
            }
          }
        }
      }
    }
  });

  it("verifies fromCommit on existing worktree reuse, excludes setup artifacts from checkpoints/adoption, and protects baseBranch adoption", async () => {
    const { repoPath, baseCommit: commitA } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-hard2-");
    const semaphores = new RepoSemaphorePool();
    const worktrees = new GitWorktreeService({ semaphores });
    const checkpoints = new GitCheckpointService(semaphores);

    writeFileSync(join(repoPath, "commit-b.txt"), "B\n", "utf8");
    runGitSync(["-C", repoPath, "add", "commit-b.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "commit B"]);
    const commitB = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "checkout", "-q", "-B", "main", commitA]);

    // 1. Create worktree from commitA with setupScript producing unignored .env
    const envSourcePath = join(worktreesRoot, ".env.local.src");
    writeFileSync(envSourcePath, "SECRET=dev\n", "utf8");
    const envCopyScript =
      process.platform === "win32"
        ? `copy "${envSourcePath}" "%ANYPROJECTS_WORKTREE_PATH%\\.env"`
        : `cp "${envSourcePath}" "$ANYPROJECTS_WORKTREE_PATH/.env"`;
    const wtA = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
      fromCommit: commitA,
      setupScript: envCopyScript,
    });
    expect(wtA.baseCommit).toBe(commitA);
    expect(existsSync(join(wtA.worktreePath, ".env"))).toBe(true);

    // Worker creates normal source file + subsequent commit on top of commitA
    writeFileSync(join(wtA.worktreePath, "feature.ts"), "export const ok = true;\n", "utf8");
    runGitSync(["-C", wtA.worktreePath, "add", "feature.ts"]);
    runGitSync(["-C", wtA.worktreePath, "commit", "-m", "worker feature commit"]);

    // Reuse with SAME initial fromCommit A succeeds even with newer worker commits; different fromCommit B rejects
    const reusedSame = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
      fromCommit: commitA,
    });
    expect(reusedSame.alreadyExisted).toBe(true);
    expect(reusedSame.baseCommit).toBe(commitA);

    // Even if main advances to commitB and no fromCommit is passed, reuse returns original commitA
    runGitSync(["-C", repoPath, "reset", "--hard", commitB]);
    const reusedWithoutFromCommit = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h2",
      worktreesRoot,
      projectId: "proj-h2",
      threadId: "th-reuse-base",
      slug: "reuse-base",
      baseBranch: "main",
    });
    expect(reusedWithoutFromCommit.alreadyExisted).toBe(true);
    expect(reusedWithoutFromCommit.baseCommit).toBe(commitA);
    runGitSync(["-C", repoPath, "reset", "--hard", commitA]);
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-h2",
        worktreesRoot,
        projectId: "proj-h2",
        threadId: "th-reuse-base",
        slug: "reuse-base",
        baseBranch: "main",
        fromCommit: commitB,
      }),
    ).rejects.toThrow(/does not match requested fromCommit/);

    // 2. Worker creates a second normal untracked file -> checkpoint & adopt MUST include normal file but EXCLUDE .env
    writeFileSync(join(wtA.worktreePath, "extra.ts"), "export const extra = 1;\n", "utf8");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-h2",
      worktreePath: wtA.worktreePath,
      threadId: "th-reuse-base",
      turnId: "turn-1",
    });
    const cpTree = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", cp.refName]);
    expect(cpTree).toContain("extra.ts");
    expect(cpTree).not.toContain(".env");

    // 3. Winner worktree checked out on wrong branch must be rejected before commit
    runGitSync(["-C", wtA.worktreePath, "checkout", "-b", "wrong-branch"]);
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h2",
        baseBranch: "main",
        winnerBranch: wtA.branchName,
        worktreePath: wtA.worktreePath,
        commitMessage: "Adopt wrong branch",
      }),
    ).rejects.toThrow(/expected refs\/heads\//);
    runGitSync(["-C", wtA.worktreePath, "checkout", wtA.branchName]);

    // 4. Clean adoption commits extra.ts + feature.ts into main and EXCLUDES unignored setup .env
    const adoptRes = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h2",
      baseBranch: "main",
      winnerBranch: wtA.branchName,
      worktreePath: wtA.worktreePath,
      commitMessage: "Adopt clean worker",
    });
    expect(adoptRes.mergedIntoBranch).toBe("main");
    const mainTree = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", "main"]);
    expect(mainTree).toContain("feature.ts");
    expect(mainTree).toContain("extra.ts");
    expect(mainTree).not.toContain(".env");
  });

  it("treats setup artifact paths literally, tracks staged setup files, recovers incomplete setup preserving baselinePaths, and isolates baseBranch push updates", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-hard3-");
    const semaphores = new RepoSemaphorePool();
    const worktrees = new GitWorktreeService({ semaphores });
    const checkpoints = new GitCheckpointService(semaphores);

    // 1. Setup creates `.env-staged` (and on POSIX, glob-character untracked file `report?.txt`)
    const setupScript =
      process.platform === "win32"
        ? "echo local>.env-first && echo STAGED=1>.env-staged && git add .env-staged"
        : 'printf "local\\n" > "report?.txt" && printf "local\\n" > ".env-first" && printf "STAGED=1\\n" > ".env-staged" && git add ".env-staged"';
    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-lit-setup",
      slug: "lit-setup",
      baseBranch: "main",
      fromCommit: baseCommit,
      setupScript,
    });
    if (process.platform !== "win32") {
      expect(existsSync(join(wt.worktreePath, "report?.txt"))).toBe(true);
    }
    expect(existsSync(join(wt.worktreePath, ".env-first"))).toBe(true);
    expect(existsSync(join(wt.worktreePath, ".env-staged"))).toBe(true);

    // Simulate interrupted setup crash AFTER setup wrote artifacts but BEFORE SETUP_ARTIFACTS_MARKER persisted:
    // baselinePaths holds pre-setup candidates (`[]` on fresh worktree) and must stay preserved across retries.
    const wtGitDir = runGitSync(["-C", wt.worktreePath, "rev-parse", "--git-dir"]).trim();
    const resolvedWtGitDir =
      wtGitDir.startsWith("/") || /^[A-Za-z]:[\\/]/.test(wtGitDir)
        ? wtGitDir
        : join(wt.worktreePath, wtGitDir);
    const setupStatusPath = join(resolvedWtGitDir, SETUP_STATUS_MARKER);
    const prevStatus = JSON.parse(readFileSync(setupStatusPath, "utf8")) as {
      completed: boolean;
    };
    expect(prevStatus.completed).toBe(true);
    writeFileSync(
      join(wt.worktreePath, "preexisting-untracked.txt"),
      "user untracked before setup\n",
      "utf8",
    );
    rmSync(join(resolvedWtGitDir, SETUP_ARTIFACTS_MARKER), { force: true });
    writeFileSync(
      setupStatusPath,
      JSON.stringify({ completed: false, baselinePaths: ["preexisting-untracked.txt"] }),
      "utf8",
    );
    const setupRerunMarker = join(worktreesRoot, "setup-rerun.ok");
    const recoveredWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-lit-setup",
      slug: "lit-setup",
      baseBranch: "main",
      fromCommit: baseCommit,
      setupScript:
        process.platform === "win32"
          ? `echo rerun > "${setupRerunMarker}" && echo setup > setup-created.txt`
          : `printf "rerun\\n" > "${setupRerunMarker}" && printf "setup\\n" > setup-created.txt`,
    });
    expect(recoveredWt.alreadyExisted).toBe(true);
    expect(recoveredWt.setupExitCode).toBe(0);
    expect(existsSync(setupRerunMarker)).toBe(true);

    // 2. Worker writes `report1.txt` (matches `?` wildcard if unescaped on POSIX!) -> pre-existing baseline file is included, setup files excluded
    writeFileSync(join(wt.worktreePath, "report1.txt"), "real worker output\n", "utf8");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-h3",
      worktreePath: wt.worktreePath,
      threadId: "th-lit-setup",
      turnId: "turn-lit-1",
    });
    const cpTree = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", cp.refName]);
    expect(cpTree).toContain("report1.txt");
    expect(cpTree).toContain("preexisting-untracked.txt");
    expect(cpTree).not.toContain("setup-created.txt");
    expect(cpTree).not.toContain(".env-first");
    expect(cpTree).not.toContain(".env-staged");
    if (process.platform !== "win32") {
      expect(cpTree).not.toContain("report?.txt");
    }

    // 3. First adoption fails due to dirty main -> winner branch remains clean / retryable with same checkpointRef
    writeFileSync(join(repoPath, "dirty.txt"), "temp dirty\n", "utf8");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h3",
        baseBranch: "main",
        winnerBranch: wt.branchName,
        winnerCheckpointRef: cp.refName,
        worktreePath: wt.worktreePath,
        commitMessage: "Adopt lit worker",
      }),
    ).rejects.toThrow(/uncommitted changes/i);
    unlinkSync(join(repoPath, "dirty.txt"));

    // Switch checked-out repo away from `main` to `feature` BEFORE retrying adoption:
    // ONLY `main` must advance to the adopted commit; `feature` must stay on baseCommit!
    // Omit worktreePath so adoptWorktreeBranch genuinely resolves & adopts via winnerCheckpointRef.
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "feature", baseCommit]);
    const retryAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3",
      baseBranch: "main",
      winnerBranch: wt.branchName,
      winnerCheckpointRef: cp.refName,
      commitMessage: "Adopt lit worker retry",
    });
    expect(retryAdopt.mergedIntoBranch).toBe("main");
    expect(runGitSync(["-C", repoPath, "rev-parse", "refs/heads/feature"]).trim()).toBe(baseCommit);
    const mainTree = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", "main"]);
    expect(mainTree).toContain("report1.txt");
    expect(mainTree).not.toContain(".env-first");
    expect(mainTree).not.toContain(".env-staged");
    if (process.platform !== "win32") {
      expect(mainTree).not.toContain("report?.txt");
    }

    // 4. Merge-conflict adoption failure keeps winnerBranch untouched & retryable with same winnerCheckpointRef
    const wtConflict = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-h3-c",
      worktreesRoot,
      projectId: "proj-h3",
      threadId: "th-conflict-retry",
      slug: "conflict-retry",
      baseBranch: "main",
      fromCommit: baseCommit,
    });
    writeFileSync(join(wtConflict.worktreePath, "shared.txt"), "worker-version\n", "utf8");
    const cpConflict = await checkpoints.createCheckpoint({
      repoId: "repo-h3-c",
      worktreePath: wtConflict.worktreePath,
      threadId: "th-conflict-retry",
      turnId: "turn-conflict-1",
    });
    const winnerHeadBefore = runGitSync([
      "-C",
      repoPath,
      "rev-parse",
      `refs/heads/${wtConflict.branchName}`,
    ]).trim();

    // Advance main with a conflicting change on shared.txt
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    const preConflictMain = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    writeFileSync(join(repoPath, "shared.txt"), "main-conflicting-version\n", "utf8");
    runGitSync(["-C", repoPath, "add", "shared.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "main conflict commit"]);

    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-h3-c",
        baseBranch: "main",
        winnerBranch: wtConflict.branchName,
        winnerCheckpointRef: cpConflict.refName,
        worktreePath: wtConflict.worktreePath,
        commitMessage: "Adopt conflicting winner",
      }),
    ).rejects.toThrow(/conflict/i);

    // winnerBranch must NOT have been mutated with an unmerged/re-indexed commit!
    expect(
      runGitSync(["-C", repoPath, "rev-parse", `refs/heads/${wtConflict.branchName}`]).trim(),
    ).toBe(winnerHeadBefore);

    // Reset main back to preConflictMain and retry with the EXACT SAME winnerCheckpointRef
    // Omit worktreePath so checkpoint resolution path is exercised directly.
    runGitSync(["-C", repoPath, "reset", "--hard", preConflictMain]);
    const conflictRetryOk = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3-c",
      baseBranch: "main",
      winnerBranch: wtConflict.branchName,
      winnerCheckpointRef: cpConflict.refName,
      commitMessage: "Adopt winner after conflict resolved",
    });
    expect(conflictRetryOk.mergedIntoBranch).toBe("main");
    expect(readFileSync(join(repoPath, "shared.txt"), "utf8")).toBe("worker-version\n");

    // 5. Repeating adoptWorktreeBranch after main already landed the adopted commit is a no-op (no duplicate merge commit)
    const revCountBeforeRepeat = runGitSync(["-C", repoPath, "rev-list", "--count", "main"]).trim();
    const repeatedAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-h3-c",
      baseBranch: "main",
      winnerBranch: wtConflict.branchName,
      winnerCheckpointRef: cpConflict.refName,
      worktreePath: wtConflict.worktreePath,
      commitMessage: "Adopt winner repeat should be idempotent",
    });
    expect(repeatedAdopt.adoptedCommit).toBe(conflictRetryOk.adoptedCommit);
    expect(runGitSync(["-C", repoPath, "rev-list", "--count", "main"]).trim()).toBe(
      revCountBeforeRepeat,
    );
  });

  it("distinguishes missing branches from failed branch deletions during removeWorktree", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-rem-branch-");
    const worktrees = new GitWorktreeService();

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-rb",
      worktreesRoot,
      projectId: "proj-rb",
      threadId: "th-rb-1",
      slug: "rb-1",
      baseBranch: "main",
    });

    // Missing branch is a benign deletedBranch: false
    const missingRes = await worktrees.removeWorktree({
      repoPath,
      repoId: "repo-rb",
      worktreePath: wt.worktreePath,
      branchName: "ap/nonexistent-branch",
      force: true,
    });
    expect(missingRes.deletedBranch).toBe(false);

    // Checked-out branch in repoPath cannot be deleted (`git branch -D` fails) -> removeWorktree throws
    runGitSync(["-C", repoPath, "checkout", "-q", wt.branchName]);
    await expect(
      worktrees.removeWorktree({
        repoPath,
        repoId: "repo-rb",
        worktreePath: join(worktreesRoot, "already-gone-path"),
        branchName: wt.branchName,
        force: true,
      }),
    ).rejects.toThrow(/Failed to delete worktree branch/);
  });

  it("rejects detached HEAD on non-detached worktree reuse and creates a two-parent merge when trees match a non-ancestor winner", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-two-parent-");
    const worktrees = new GitWorktreeService();

    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-tp",
      worktreesRoot,
      projectId: "proj-tp",
      threadId: "th-tp-1",
      slug: "tp-1",
      baseBranch: "main",
    });

    // Reusing a branch-mode worktree whose HEAD was manually detached MUST throw explicitly
    runGitSync(["-C", wt.worktreePath, "checkout", "--detach", "HEAD"]);
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-tp",
        worktreesRoot,
        projectId: "proj-tp",
        threadId: "th-tp-1",
        slug: "tp-1",
        baseBranch: "main",
      }),
    ).rejects.toThrow(/detached HEAD/i);

    // Advance main independently so adoptWorktreeBranch takes the non-fast-forward merge-tree path,
    // then reattach branch and create a commit + revert commit so mergedTreeSha === baseTreeSha!
    writeFileSync(join(repoPath, "other-main.txt"), "main progress\n", "utf8");
    runGitSync(["-C", repoPath, "add", "other-main.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "main progress"]);

    runGitSync(["-C", wt.worktreePath, "checkout", "-q", wt.branchName]);
    writeFileSync(join(wt.worktreePath, "temp.txt"), "changed\n", "utf8");
    runGitSync(["-C", wt.worktreePath, "add", "temp.txt"]);
    runGitSync(["-C", wt.worktreePath, "commit", "-m", "add temp"]);
    runGitSync(["-C", wt.worktreePath, "rm", "temp.txt"]);
    runGitSync(["-C", wt.worktreePath, "commit", "-m", "revert temp"]);
    const winnerTip = runGitSync(["-C", wt.worktreePath, "rev-parse", "HEAD"]).trim();

    const adoptRes = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-tp",
      baseBranch: "main",
      winnerBranch: wt.branchName,
      worktreePath: wt.worktreePath,
      commitMessage: "Adopt reverted non-ancestor winner",
    });
    const parents = runGitSync([
      "-C",
      repoPath,
      "rev-list",
      "--parents",
      "-n",
      "1",
      adoptRes.adoptedCommit,
    ])
      .trim()
      .split(/\s+/);
    // [commit, parent1, parent2] -> 2 parents and winnerTip is now an ancestor of main!
    expect(parents).toHaveLength(3);
    expect(parents[2]).toBe(winnerTip);
    const isAncestor = runGitSync([
      "-C",
      repoPath,
      "merge-base",
      "--is-ancestor",
      winnerTip,
      "refs/heads/main",
    ]);
    expect(isAncestor).toBe("");
  });

  it("refuses attached-branch reuse as detached read-only worktree and resolves local branch over same-named tag", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-branch-vs-tag-");
    const worktrees = new GitWorktreeService();

    // 1. Existing attached branch worktree pointing at fromCommit MUST still be rejected when reused as detached read-only
    const branchWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-bv",
      worktreesRoot,
      projectId: "proj-bv",
      threadId: "th-attached",
      slug: "attached",
      baseBranch: "main",
    });
    await expect(
      worktrees.createDetachedReadOnlyWorktree({
        repoPath,
        repoId: "repo-bv",
        worktreesRoot,
        projectId: "proj-bv",
        threadId: "th-attached-ro",
        baseBranch: "main",
        fromCommit: baseCommit,
        directoryName: "th-attached",
      }),
    ).rejects.toThrow(/attached to branch/i);
    expect(branchWt.branchName).toBeTruthy();

    // 2. Same-named branch vs tag: `refs/heads/release` MUST win over `refs/tags/release`
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "release"]);
    writeFileSync(join(repoPath, "branch-release.txt"), "from branch\n", "utf8");
    runGitSync(["-C", repoPath, "add", "branch-release.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "branch release"]);
    const releaseBranchCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();

    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    writeFileSync(join(repoPath, "tag-release.txt"), "from tag\n", "utf8");
    runGitSync(["-C", repoPath, "add", "tag-release.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "tag target"]);
    runGitSync(["-C", repoPath, "tag", "release"]);

    const spawnFromRelease = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-bv",
      worktreesRoot,
      projectId: "proj-bv",
      threadId: "th-rel-branch",
      slug: "rel-branch",
      baseBranch: "release",
    });
    expect(spawnFromRelease.baseCommit).toBe(releaseBranchCommit);
    expect(existsSync(join(spawnFromRelease.worktreePath, "branch-release.txt"))).toBe(true);
    expect(existsSync(join(spawnFromRelease.worktreePath, "tag-release.txt"))).toBe(false);

    // 3. Reusing an existing worktree checked out to a different branch MUST fail loudly
    runGitSync(["-C", branchWt.worktreePath, "checkout", "-q", "-b", "unexpected-branch"]);
    await expect(
      worktrees.createWorktree({
        repoPath,
        repoId: "repo-bv",
        worktreesRoot,
        projectId: "proj-bv",
        threadId: "th-attached",
        slug: "attached",
        baseBranch: "main",
      }),
    ).rejects.toThrow(/expected branch/);
    runGitSync(["-C", branchWt.worktreePath, "checkout", "-q", branchWt.branchName]);

    // 4. adoptWorktreeBranch normalizes refs/heads/ inputs + retries fast-forward of synthetic uncommitted commit idempotently
    writeFileSync(join(branchWt.worktreePath, "synthetic-ff.txt"), "synthetic ff\n", "utf8");
    const firstFfAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-bv",
      baseBranch: "refs/heads/main",
      winnerBranch: `refs/heads/${branchWt.branchName}`,
      worktreePath: branchWt.worktreePath,
      commitMessage: "Adopt synthetic ff",
    });
    const revCountAfterFirstFf = runGitSync([
      "-C",
      repoPath,
      "rev-list",
      "--count",
      "refs/heads/main",
    ]).trim();
    const secondFfAdopt = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-bv",
      baseBranch: "refs/heads/main",
      winnerBranch: `refs/heads/${branchWt.branchName}`,
      worktreePath: branchWt.worktreePath,
      commitMessage: "Retry synthetic ff",
    });
    expect(secondFfAdopt.adoptedCommit).toBe(firstFfAdopt.adoptedCommit);
    expect(runGitSync(["-C", repoPath, "rev-list", "--count", "refs/heads/main"]).trim()).toBe(
      revCountAfterFirstFf,
    );

    // 5. Setup-deleted tracked file MUST be restored from HEAD in checkpoint, while post-setup deletion
    //    of a tracked file that had a non-null setup fingerprint MUST be preserved as a worker deletion
    writeFileSync(join(repoPath, ".env.keep"), "KEEP=1\n", "utf8");
    writeFileSync(join(repoPath, "config.del.json"), '{"mode":"repo"}\n', "utf8");
    runGitSync(["-C", repoPath, "add", ".env.keep", "config.del.json"]);
    runGitSync(["-C", repoPath, "commit", "-m", "commit .env.keep and config.del.json"]);
    const trackedSetupWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-bv",
      worktreesRoot,
      projectId: "proj-bv",
      threadId: "th-del-setup",
      slug: "del-setup",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? 'del /q .env.keep && echo {"mode":"setup"}>config.del.json'
          : 'rm -f .env.keep && printf \'{"mode":"setup"}\\n\' > config.del.json',
    });
    unlinkSync(join(trackedSetupWt.worktreePath, "config.del.json"));
    writeFileSync(join(trackedSetupWt.worktreePath, "worker-code.txt"), "ok\n", "utf8");
    const checkpoints = new GitCheckpointService();
    const delCp = await checkpoints.createCheckpoint({
      repoId: "repo-bv",
      worktreePath: trackedSetupWt.worktreePath,
      threadId: "th-del-setup",
      turnId: "t-del-1",
    });
    const delCpFiles = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", delCp.refName]);
    expect(delCpFiles).toContain("worker-code.txt");
    expect(delCpFiles).toContain(".env.keep");
    expect(delCpFiles).not.toContain("config.del.json");
  });

  it("records gitignored setup artifacts and adopts remote-tracking origin/<branch> targets locally", async () => {
    const { repoPath, baseCommit } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-ignored-setup-");
    const remoteBare = makeTempDir("anyprojects-wt-remote-bare-");
    runGitSync(["init", "--bare", remoteBare]);

    // Pre-existing ignored file before setup + .gitignore
    writeFileSync(join(repoPath, ".gitignore"), ".env\npreignored.log\nignored-dir/\n", "utf8");
    runGitSync(["-C", repoPath, "add", ".gitignore"]);
    runGitSync(["-C", repoPath, "commit", "-m", "add gitignore"]);
    writeFileSync(join(repoPath, "preignored.log"), "keep-me\n", "utf8");

    // Push remote-only branch `origin/remote-target`
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "remote-target"]);
    writeFileSync(join(repoPath, "remote-base.txt"), "remote base\n", "utf8");
    runGitSync(["-C", repoPath, "add", "remote-base.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "remote-target base"]);
    const remoteTargetCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "remote", "add", "origin", remoteBare]);
    runGitSync(["-C", repoPath, "push", "origin", "remote-target"]);
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    runGitSync(["-C", repoPath, "branch", "-D", "remote-target"]);
    runGitSync(["-C", repoPath, "fetch", "origin"]);

    const worktrees = new GitWorktreeService();
    const checkpoints = new GitCheckpointService();

    // 1. Setup creates `.env` (currently gitignored) and `ignored-dir/tmp.txt` -> still recorded as setup artifacts!
    const wt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-ig",
      worktreesRoot,
      projectId: "proj-ig",
      threadId: "th-ig-1",
      slug: "ig-setup",
      baseBranch: "origin/remote-target",
      setupScript:
        process.platform === "win32"
          ? "echo SECRET=1>.env && mkdir ignored-dir && echo x>ignored-dir\\tmp.txt"
          : 'printf "SECRET=1\\n" > .env && mkdir -p ignored-dir && printf "x\\n" > ignored-dir/tmp.txt',
    });
    expect(wt.baseCommit).toBe(remoteTargetCommit);
    expect(wt.baseCommit).not.toBe(baseCommit);

    // Even if .gitignore is removed during work, `.env` and `ignored-dir` stay excluded from checkpoints!
    unlinkSync(join(wt.worktreePath, ".gitignore"));
    writeFileSync(join(wt.worktreePath, "winner-work.txt"), "winner code\n", "utf8");
    const cp = await checkpoints.createCheckpoint({
      repoId: "repo-ig",
      worktreePath: wt.worktreePath,
      threadId: "th-ig-1",
      turnId: "turn-ig-1",
    });
    const cpTree = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", cp.refName]);
    expect(cpTree).toContain("winner-work.txt");
    expect(cpTree).not.toContain(".env");
    expect(cpTree).not.toContain("ignored-dir/tmp.txt");

    // 2. resolveBranchStartTarget normalizes `origin/remote-target` -> baseBranch `remote-target`
    //    and adoptWorktreeBranch creates local `refs/heads/remote-target` seamlessly
    const target = await worktrees.resolveBranchStartTarget(repoPath, "origin/remote-target");
    expect(target.commit).toBe(remoteTargetCommit);
    expect(target.baseBranch).toBe("remote-target");
    expect(target.remoteTrackingRef).toBe("refs/remotes/origin/remote-target");

    const adopted = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-ig",
      baseBranch: target.baseBranch,
      winnerBranch: wt.branchName,
      winnerCheckpointRef: cp.refName,
      commitMessage: "Adopt into remote-tracking target",
    });
    expect(adopted.mergedIntoBranch).toBe("remote-target");
    expect(
      runGitSync(["-C", repoPath, "rev-parse", "--verify", "refs/heads/remote-target"]).trim(),
    ).toBe(adopted.adoptedCommit);
    const adoptedFiles = runGitSync([
      "-C",
      repoPath,
      "ls-tree",
      "-r",
      "--name-only",
      "refs/heads/remote-target",
    ]);
    expect(adoptedFiles).toContain("winner-work.txt");
    expect(adoptedFiles).not.toContain(".env");
  }, 15_000);

  it("rejects cross-repo worktree reuse, tracks tracked-file setup edits, retries failed setup, isolates explicit baseRemoteRef, and honors untracked detection with showUntrackedFiles=no", async () => {
    const worktrees = new GitWorktreeService();
    const checkpoints = new GitCheckpointService(worktrees.semaphores);

    // 1. Cross-repo worktree reuse rejection in both createWorktree and createDetachedReadOnlyWorktree
    const { repoPath: repoA } = createTempRepo();
    const repoB = makeTempDir("anyprojects-wt-cross-b-");
    runGitSync(["-C", repoB, "init", "--initial-branch=main"]);
    runGitSync(["-C", repoB, "config", "user.name", "Test"]);
    runGitSync(["-C", repoB, "config", "user.email", "test@example.com"]);
    writeFileSync(join(repoB, "b.txt"), "repo B\n", "utf8");
    runGitSync(["-C", repoB, "add", "b.txt"]);
    runGitSync(["-C", repoB, "commit", "-m", "init B"]);

    const crossRoot = makeTempDir("anyprojects-wt-cross-root-");
    const wtA = await worktrees.createWorktree({
      repoPath: repoA,
      repoId: "repo-a",
      worktreesRoot: crossRoot,
      projectId: "proj-cross",
      threadId: "th-cross-1",
      slug: "cross",
      baseBranch: "main",
    });
    expect(existsSync(wtA.worktreePath)).toBe(true);
    await expect(
      worktrees.createWorktree({
        repoPath: repoB,
        repoId: "repo-b",
        worktreesRoot: crossRoot,
        projectId: "proj-cross",
        threadId: "th-cross-1",
        slug: "cross",
        baseBranch: "main",
      }),
    ).rejects.toThrow(/belongs to repository/);

    const roA = await worktrees.createDetachedReadOnlyWorktree({
      repoPath: repoA,
      repoId: "repo-a",
      worktreesRoot: crossRoot,
      projectId: "proj-cross",
      threadId: "th-cross-ro",
      baseBranch: "main",
    });
    expect(existsSync(roA.worktreePath)).toBe(true);
    await expect(
      worktrees.createDetachedReadOnlyWorktree({
        repoPath: repoB,
        repoId: "repo-b",
        worktreesRoot: crossRoot,
        projectId: "proj-cross",
        threadId: "th-cross-ro",
        baseBranch: "main",
      }),
    ).rejects.toThrow(/belongs to repository/);

    // 2. Setup script modifying a tracked file + failing once then retrying cleanly on subsequent createWorktree
    const { repoPath: retryRepo } = createTempRepo();
    writeFileSync(join(retryRepo, "config.local"), "template=default\n", "utf8");
    runGitSync(["-C", retryRepo, "add", "config.local"]);
    runGitSync(["-C", retryRepo, "commit", "-m", "add config.local template"]);
    const retryRoot = makeTempDir("anyprojects-wt-retry-root-");
    const markerGate = join(retryRoot, "allow-pass");
    const retryScript =
      process.platform === "win32"
        ? `echo template=local-override>config.local & if not exist "${markerGate}" exit 1`
        : `printf "template=local-override\\n" > config.local && test -f "${markerGate}"`;

    const firstAttempt = await worktrees.createWorktree({
      repoPath: retryRepo,
      repoId: "repo-retry",
      worktreesRoot: retryRoot,
      projectId: "proj-retry",
      threadId: "th-retry-1",
      slug: "retry",
      baseBranch: "main",
      setupScript: retryScript,
    });
    expect(firstAttempt.setupExitCode).toBe(1);
    const statusJsonPath = join(
      runGitSync(["-C", firstAttempt.worktreePath, "rev-parse", "--git-dir"]).trim(),
      SETUP_STATUS_MARKER,
    );
    expect(JSON.parse(readFileSync(statusJsonPath, "utf8")).completed).toBe(false);

    // Enable pass and retry createWorktree -> script reruns and marks completed: true while config.local remains excluded
    writeFileSync(markerGate, "ok\n", "utf8");
    const secondAttempt = await worktrees.createWorktree({
      repoPath: retryRepo,
      repoId: "repo-retry",
      worktreesRoot: retryRoot,
      projectId: "proj-retry",
      threadId: "th-retry-1",
      slug: "retry",
      baseBranch: "main",
      setupScript: retryScript,
    });
    expect(secondAttempt.alreadyExisted).toBe(true);
    expect(secondAttempt.setupExitCode).toBe(0);
    expect(JSON.parse(readFileSync(statusJsonPath, "utf8")).completed).toBe(true);

    writeFileSync(join(secondAttempt.worktreePath, "feature.txt"), "real feature\n", "utf8");
    const retryCp = await checkpoints.createCheckpoint({
      repoId: "repo-retry",
      worktreePath: secondAttempt.worktreePath,
      threadId: "th-retry-1",
      turnId: "turn-retry-1",
    });
    expect(runGitSync(["-C", retryRepo, "show", `${retryCp.refName}:config.local`])).toBe(
      "template=default\n",
    );
    expect(runGitSync(["-C", retryRepo, "show", `${retryCp.refName}:feature.txt`])).toBe(
      "real feature\n",
    );

    // 3. Explicit upstream/release vs divergent origin/release: preserves baseRemoteRef & never falls back to origin
    const { repoPath: multiRemoteRepo, baseCommit: mainCommit } = createTempRepo();
    runGitSync(["-C", multiRemoteRepo, "checkout", "-q", "-b", "origin-release-tmp"]);
    writeFileSync(join(multiRemoteRepo, "origin-only.txt"), "origin\n", "utf8");
    runGitSync(["-C", multiRemoteRepo, "add", "origin-only.txt"]);
    runGitSync(["-C", multiRemoteRepo, "commit", "-m", "origin release"]);
    const originReleaseCommit = runGitSync(["-C", multiRemoteRepo, "rev-parse", "HEAD"]).trim();
    runGitSync([
      "-C",
      multiRemoteRepo,
      "update-ref",
      "refs/remotes/origin/release",
      originReleaseCommit,
    ]);

    runGitSync(["-C", multiRemoteRepo, "checkout", "-q", mainCommit]);
    runGitSync(["-C", multiRemoteRepo, "checkout", "-q", "-b", "upstream-release-tmp"]);
    writeFileSync(join(multiRemoteRepo, "upstream-only.txt"), "upstream\n", "utf8");
    runGitSync(["-C", multiRemoteRepo, "add", "upstream-only.txt"]);
    runGitSync(["-C", multiRemoteRepo, "commit", "-m", "upstream release"]);
    const upstreamReleaseCommit = runGitSync(["-C", multiRemoteRepo, "rev-parse", "HEAD"]).trim();
    runGitSync([
      "-C",
      multiRemoteRepo,
      "update-ref",
      "refs/remotes/upstream/release",
      upstreamReleaseCommit,
    ]);

    runGitSync(["-C", multiRemoteRepo, "checkout", "-q", "main"]);
    runGitSync([
      "-C",
      multiRemoteRepo,
      "branch",
      "-D",
      "origin-release-tmp",
      "upstream-release-tmp",
    ]);

    const multiRoot = makeTempDir("anyprojects-wt-multi-remote-");
    const wtUpstream = await worktrees.createWorktree({
      repoPath: multiRemoteRepo,
      repoId: "repo-multi",
      worktreesRoot: multiRoot,
      projectId: "proj-multi",
      threadId: "th-upstream",
      slug: "up-rel",
      baseBranch: "upstream/release",
    });
    expect(wtUpstream.baseBranch).toBe("release");
    expect(wtUpstream.baseRemoteRef).toBe("refs/remotes/upstream/release");
    expect(wtUpstream.baseCommit).toBe(upstreamReleaseCommit);

    // Winner adds an untracked file even when status.showUntrackedFiles=no
    runGitSync(["-C", wtUpstream.worktreePath, "config", "status.showUntrackedFiles", "no"]);
    writeFileSync(join(wtUpstream.worktreePath, "won.txt"), "winner\n", "utf8");

    // If stored baseRemoteRef is missing in git, adoptWorktreeBranch MUST fail rather than falling back to origin/release
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath: multiRemoteRepo,
        repoId: "repo-multi",
        baseBranch: wtUpstream.baseBranch,
        baseRemoteRef: "refs/remotes/upstream/deleted-branch",
        winnerBranch: wtUpstream.branchName,
        worktreePath: wtUpstream.worktreePath,
      }),
    ).rejects.toThrow(/Failed to resolve baseBranch/);

    const adoptedUpstream = await worktrees.adoptWorktreeBranch({
      repoPath: multiRemoteRepo,
      repoId: "repo-multi",
      baseBranch: wtUpstream.baseBranch,
      baseRemoteRef: wtUpstream.baseRemoteRef ?? null,
      winnerBranch: wtUpstream.branchName,
      worktreePath: wtUpstream.worktreePath,
      commitMessage: "Adopt into upstream/release target",
    });
    expect(adoptedUpstream.mergedIntoBranch).toBe("release");
    const adoptedFilesList = runGitSync([
      "-C",
      multiRemoteRepo,
      "ls-tree",
      "-r",
      "--name-only",
      "refs/heads/release",
    ]);
    expect(adoptedFilesList).toContain("upstream-only.txt");
    expect(adoptedFilesList).toContain("won.txt");
    expect(adoptedFilesList).not.toContain("origin-only.txt");

    // 4. Deleting base branch ref after initial creation MUST still allow reusing existing worktree & retrying setup,
    //    and retrying setup recomputes fresh baseline so files created between attempts stay preserved in checkpoints!
    const { repoPath: delBaseRepo } = createTempRepo();
    runGitSync(["-C", delBaseRepo, "checkout", "-q", "-b", "temp-feature"]);
    writeFileSync(join(delBaseRepo, "temp-base.txt"), "base\n", "utf8");
    runGitSync(["-C", delBaseRepo, "add", "temp-base.txt"]);
    runGitSync(["-C", delBaseRepo, "commit", "-m", "temp feature base"]);
    runGitSync(["-C", delBaseRepo, "checkout", "-q", "main"]);

    const delBaseRoot = makeTempDir("anyprojects-wt-del-base-");
    const retryGate = join(delBaseRoot, "gate-pass");
    const retryOnceScript =
      process.platform === "win32"
        ? `echo ARTIFACT=1>.setup-env & if exist "${retryGate}" (echo ARTIFACT=2>.setup-env-2) else (exit 1)`
        : `printf "ARTIFACT=1\\n" > .setup-env && test -f "${retryGate}" && printf "ARTIFACT=2\\n" > .setup-env-2`;

    const wtBeforeDelete = await worktrees.createWorktree({
      repoPath: delBaseRepo,
      repoId: "repo-del-base",
      worktreesRoot: delBaseRoot,
      projectId: "proj-del-base",
      threadId: "th-del-base",
      slug: "del-base",
      baseBranch: "temp-feature",
      setupScript: retryOnceScript,
    });
    expect(wtBeforeDelete.setupExitCode).toBe(1);

    // Delete `temp-feature` branch AND create a worker file between setup attempts
    runGitSync(["-C", delBaseRepo, "branch", "-D", "temp-feature"]);
    writeFileSync(join(wtBeforeDelete.worktreePath, "worker-between.txt"), "keep me!\n", "utf8");
    writeFileSync(retryGate, "ok\n", "utf8");

    const wtAfterDelete = await worktrees.createWorktree({
      repoPath: delBaseRepo,
      repoId: "repo-del-base",
      worktreesRoot: delBaseRoot,
      projectId: "proj-del-base",
      threadId: "th-del-base",
      slug: "del-base",
      baseBranch: "temp-feature",
      setupScript: retryOnceScript,
    });
    expect(wtAfterDelete.alreadyExisted).toBe(true);
    expect(wtAfterDelete.setupExitCode).toBe(0);

    const cpAfterRetry = await checkpoints.createCheckpoint({
      repoId: "repo-del-base",
      worktreePath: wtAfterDelete.worktreePath,
      threadId: "th-del-base",
      turnId: "turn-del-base-1",
    });
    const cpFilesAfterRetry = runGitSync([
      "-C",
      delBaseRepo,
      "ls-tree",
      "-r",
      "--name-only",
      cpAfterRetry.refName,
    ]);
    expect(cpFilesAfterRetry).toContain("worker-between.txt");
    expect(cpFilesAfterRetry).not.toContain(".setup-env");
    expect(cpFilesAfterRetry).not.toContain(".setup-env-2");

    // 5. Setup script renaming a tracked file (`config.example` -> `config.local`) must exclude BOTH
    //    the deletion of `config.example` and the new `config.local` from checkpoints!
    const { repoPath: renameRepo } = createTempRepo();
    writeFileSync(join(renameRepo, "config.example"), "DEFAULT=true\n", "utf8");
    runGitSync(["-C", renameRepo, "add", "config.example"]);
    runGitSync(["-C", renameRepo, "commit", "-m", "add config.example"]);
    const renameRoot = makeTempDir("anyprojects-wt-rename-setup-");
    const wtRename = await worktrees.createWorktree({
      repoPath: renameRepo,
      repoId: "repo-rename-setup",
      worktreesRoot: renameRoot,
      projectId: "proj-rename-setup",
      threadId: "th-rename-setup",
      slug: "rename-setup",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? "move /Y config.example config.local"
          : "mv config.example config.local",
    });
    expect(wtRename.setupExitCode).toBe(0);
    expect(existsSync(join(wtRename.worktreePath, "config.example"))).toBe(false);
    expect(existsSync(join(wtRename.worktreePath, "config.local"))).toBe(true);
    writeFileSync(join(wtRename.worktreePath, "feature.txt"), "feature change\n", "utf8");
    const cpRename = await checkpoints.createCheckpoint({
      repoId: "repo-rename-setup",
      worktreePath: wtRename.worktreePath,
      threadId: "th-rename-setup",
      turnId: "turn-rename-setup-1",
    });
    const cpRenameFiles = runGitSync([
      "-C",
      renameRepo,
      "ls-tree",
      "-r",
      "--name-only",
      cpRename.refName,
    ]);
    expect(cpRenameFiles).toContain("config.example");
    expect(cpRenameFiles).toContain("feature.txt");
    expect(cpRenameFiles).not.toContain("config.local");

    // 6. Restoring worktree from an existing worker branch preserves original baseCommit A
    //    even after baseBranch `main` advances to commit B!
    const { repoPath: restoreBaseRepo } = createTempRepo();
    const commitA = runGitSync(["-C", restoreBaseRepo, "rev-parse", "HEAD"]).trim();
    const restoreBaseRoot = makeTempDir("anyprojects-wt-restore-base-");
    const wtOrigBase = await worktrees.createWorktree({
      repoPath: restoreBaseRepo,
      repoId: "repo-restore-base",
      worktreesRoot: restoreBaseRoot,
      projectId: "proj-restore-base",
      threadId: "th-restore-base",
      slug: "restore-base",
      baseBranch: "main",
    });
    expect(wtOrigBase.baseCommit).toBe(commitA);

    runGitSync(["-C", restoreBaseRepo, "worktree", "remove", "--force", wtOrigBase.worktreePath]);
    runGitSync(["-C", restoreBaseRepo, "worktree", "prune"]);
    writeFileSync(join(restoreBaseRepo, "main-moved.txt"), "commit B\n", "utf8");
    runGitSync(["-C", restoreBaseRepo, "add", "main-moved.txt"]);
    runGitSync(["-C", restoreBaseRepo, "commit", "-m", "advance main to B"]);
    const commitB = runGitSync(["-C", restoreBaseRepo, "rev-parse", "HEAD"]).trim();
    expect(commitB).not.toBe(commitA);

    const wtRestoredBase = await worktrees.createWorktree({
      repoPath: restoreBaseRepo,
      repoId: "repo-restore-base",
      worktreesRoot: restoreBaseRoot,
      projectId: "proj-restore-base",
      threadId: "th-restore-base",
      slug: "restore-base",
      baseBranch: "main",
    });
    expect(wtRestoredBase.baseCommit).toBe(commitA);
    writeFileSync(join(wtRestoredBase.worktreePath, "worker-only.txt"), "worker work\n", "utf8");
    const cpRestoredBase = await checkpoints.createCheckpoint({
      repoId: "repo-restore-base",
      worktreePath: wtRestoredBase.worktreePath,
      threadId: "th-restore-base",
      turnId: "turn-restore-base-1",
    });
    const restoredDiff = await worktrees.extractDiff({
      repoPath: restoreBaseRepo,
      threadId: "th-restore-base",
      baseCommit: wtRestoredBase.baseCommit,
      headRef: cpRestoredBase.refName,
    });
    expect(restoredDiff.files.map((f) => f.path)).toEqual(["worker-only.txt"]);

    // 7. Run-11: initial creation and reuse with fromCommit + baseRemoteRef + remote/branch return identical baseBranch & baseRemoteRef,
    //    and unforced branch delete failure throws WorktreeBranchDeleteError with worktreeRemoved=true.
    const { repoPath: symRepo } = createTempRepo();
    const bareUpstream = makeTempDir("anyprojects-wt-upstream-bare-");
    runGitSync(["init", "--bare", bareUpstream]);
    runGitSync(["-C", symRepo, "remote", "add", "upstream", bareUpstream]);
    runGitSync(["-C", symRepo, "checkout", "-b", "release"]);
    writeFileSync(join(symRepo, "rel.txt"), "release base\n", "utf8");
    runGitSync(["-C", symRepo, "add", "rel.txt"]);
    runGitSync(["-C", symRepo, "commit", "-m", "release commit"]);
    const relSha = runGitSync(["-C", symRepo, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", symRepo, "push", "upstream", "release"]);
    runGitSync(["-C", symRepo, "fetch", "upstream"]);
    runGitSync(["-C", symRepo, "checkout", "main"]);
    runGitSync(["-C", symRepo, "branch", "-D", "release"]);

    const symWtRoot = makeTempDir("anyprojects-wt-sym-");
    const createdSym = await worktrees.createWorktree({
      repoPath: symRepo,
      repoId: "repo-sym",
      worktreesRoot: symWtRoot,
      projectId: "proj-sym",
      threadId: "th-sym-1",
      slug: "sym",
      baseBranch: "upstream/release",
      baseRemoteRef: "refs/remotes/upstream/release",
      fromCommit: relSha,
    });
    const reusedSym = await worktrees.createWorktree({
      repoPath: symRepo,
      repoId: "repo-sym",
      worktreesRoot: symWtRoot,
      projectId: "proj-sym",
      threadId: "th-sym-1",
      slug: "sym",
      baseBranch: "upstream/release",
      baseRemoteRef: "refs/remotes/upstream/release",
      fromCommit: relSha,
    });
    expect(createdSym.baseBranch).toBe("release");
    expect(reusedSym.baseBranch).toBe("release");
    expect(createdSym.baseRemoteRef).toBe("refs/remotes/upstream/release");
    expect(reusedSym.baseRemoteRef).toBe("refs/remotes/upstream/release");

    writeFileSync(join(createdSym.worktreePath, "unmerged.txt"), "unmerged\n", "utf8");
    runGitSync(["-C", createdSym.worktreePath, "add", "unmerged.txt"]);
    runGitSync(["-C", createdSym.worktreePath, "commit", "-m", "unmerged worker commit"]);
    let deleteErr: unknown;
    try {
      await worktrees.removeWorktree({
        repoPath: symRepo,
        repoId: "repo-sym",
        worktreePath: createdSym.worktreePath,
        branchName: createdSym.branchName,
        force: false,
      });
    } catch (err) {
      deleteErr = err;
    }
    expect(deleteErr).toBeInstanceOf(WorktreeBranchDeleteError);
    if (deleteErr instanceof WorktreeBranchDeleteError) {
      expect(deleteErr.worktreeRemoved).toBe(true);
    }
    expect(existsSync(createdSym.worktreePath)).toBe(false);

    // 8. Run-12: setup-modified tracked files keep worker edits when fingerprinted by content hash,
    //    while untouched setup artifacts stay excluded; aborted AbortSignal cancels adoptWorktreeBranch immediately.
    const { repoPath: fpRepo } = createTempRepo();
    writeFileSync(join(fpRepo, "config.json"), '{"mode":"repo"}\n', "utf8");
    runGitSync(["-C", fpRepo, "add", "config.json"]);
    runGitSync(["-C", fpRepo, "commit", "-m", "add config.json"]);
    const fpRoot = makeTempDir("anyprojects-wt-fp-");
    const wtFp = await worktrees.createWorktree({
      repoPath: fpRepo,
      repoId: "repo-fp",
      worktreesRoot: fpRoot,
      projectId: "proj-fp",
      threadId: "th-fp-1",
      slug: "fp",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? 'echo {"mode":"setup"} > config.json && echo SECRET=1 > .env'
          : "printf '{\"mode\":\"setup\"}\\n' > config.json && printf 'SECRET=1\\n' > .env",
    });
    expect(wtFp.setupExitCode).toBe(0);

    // Untouched setup edits remain excluded from checkpoint
    writeFileSync(join(wtFp.worktreePath, "feature.txt"), "step1\n", "utf8");
    const cpBeforeWorkerEdit = await checkpoints.createCheckpoint({
      repoId: "repo-fp",
      worktreePath: wtFp.worktreePath,
      threadId: "th-fp-1",
      turnId: "turn-fp-1",
    });
    const cpBeforeConfig = runGitSync([
      "-C",
      fpRepo,
      "show",
      `${cpBeforeWorkerEdit.refName}:config.json`,
    ]);
    expect(cpBeforeConfig).toContain('"repo"');

    // Now worker modifies config.json while .env remains untouched
    writeFileSync(join(wtFp.worktreePath, "config.json"), '{"mode":"worker"}\n', "utf8");
    const cpAfterWorkerEdit = await checkpoints.createCheckpoint({
      repoId: "repo-fp",
      worktreePath: wtFp.worktreePath,
      threadId: "th-fp-1",
      turnId: "turn-fp-2",
    });
    const cpAfterConfig = runGitSync([
      "-C",
      fpRepo,
      "show",
      `${cpAfterWorkerEdit.refName}:config.json`,
    ]);
    expect(cpAfterConfig).toContain('"worker"');
    const cpAfterFiles = runGitSync([
      "-C",
      fpRepo,
      "ls-tree",
      "-r",
      "--name-only",
      cpAfterWorkerEdit.refName,
    ]);
    expect(cpAfterFiles).not.toContain(".env");

    // Pre-aborted AbortSignal rejects adoptWorktreeBranch without hanging
    const abortCtrl = new AbortController();
    abortCtrl.abort(new Error("shutdown abort"));
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath: fpRepo,
        repoId: "repo-fp",
        baseBranch: "main",
        winnerBranch: wtFp.branchName,
        worktreePath: wtFp.worktreePath,
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow(/shutdown abort/i);

    // Normal adoption preserves worker's config.json edits while excluding untouched .env
    const fpAdopted = await worktrees.adoptWorktreeBranch({
      repoPath: fpRepo,
      repoId: "repo-fp",
      baseBranch: "main",
      winnerBranch: wtFp.branchName,
      winnerCheckpointRef: cpAfterWorkerEdit.refName,
      worktreePath: wtFp.worktreePath,
      commitMessage: "Adopt with worker config edits",
    });
    expect(readFileSync(join(fpRepo, "config.json"), "utf8")).toContain('"worker"');
    const adoptedFiles = runGitSync([
      "-C",
      fpRepo,
      "ls-tree",
      "-r",
      "--name-only",
      fpAdopted.adoptedCommit,
    ]);
    expect(adoptedFiles).not.toContain(".env");
  }, 15_000);

  it("handles setup-retry overwritten artifacts, ignored-dir files, explicit refs/remotes/ targets, and baseRemoteRef start commits", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-run13-");
    const worktrees = new GitWorktreeService();
    const checkpoints = new GitCheckpointService();

    // Finding #1: setup retry overwrites config.local (A -> B) while preserving worker edit to another artifact made before retry
    const retryScript =
      process.platform === "win32"
        ? "if exist .retry-ok (echo B>config.local & exit /b 0) else (echo A>config.local & echo S1>worker-edit.local & exit /b 1)"
        : "if [ -f .retry-ok ]; then printf 'B\\n' > config.local; exit 0; else printf 'A\\n' > config.local; printf 'S1\\n' > worker-edit.local; exit 1; fi";

    const firstAttempt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r13-retry",
      slug: "r13-retry",
      baseBranch: "main",
      setupScript: retryScript,
    });
    expect(firstAttempt.setupExitCode).toBe(1);
    expect(readFileSync(join(firstAttempt.worktreePath, "config.local"), "utf8").trim()).toBe("A");

    // Simulate worker modifying worker-edit.local between failed setup attempt 1 and retry, then trigger retry
    writeFileSync(join(firstAttempt.worktreePath, "worker-edit.local"), "WORKER\n", "utf8");
    writeFileSync(join(firstAttempt.worktreePath, ".retry-ok"), "1\n", "utf8");

    const retryAttempt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r13-retry",
      slug: "r13-retry",
      baseBranch: "main",
      setupScript: retryScript,
    });
    expect(retryAttempt.setupExitCode).toBe(0);
    expect(readFileSync(join(retryAttempt.worktreePath, "config.local"), "utf8").trim()).toBe("B");

    writeFileSync(join(retryAttempt.worktreePath, "app.ts"), "export const ok = true;\n", "utf8");
    const retryCp = await checkpoints.createCheckpoint({
      repoId: "repo-r13",
      worktreePath: retryAttempt.worktreePath,
      threadId: "th-r13-retry",
      turnId: "t-r13-1",
    });
    const retryCpFiles = runGitSync([
      "-C",
      repoPath,
      "ls-tree",
      "-r",
      "--name-only",
      retryCp.refName,
    ]);
    expect(retryCpFiles).toContain("app.ts");
    expect(retryCpFiles).toContain("worker-edit.local");
    expect(retryCpFiles).not.toContain("config.local");

    // Verify gitOid fingerprint is persisted in SETUP_ARTIFACTS_MARKER
    const retryGitDir = runGitSync([
      "-C",
      retryAttempt.worktreePath,
      "rev-parse",
      "--git-dir",
    ]).trim();
    const retryRecords = JSON.parse(
      readFileSync(join(retryGitDir, SETUP_ARTIFACTS_MARKER), "utf8"),
    ) as Array<{ path: string; gitOid?: string | null }>;
    const configRec = retryRecords.find((r) => r.path === "config.local");
    expect(typeof configRec?.gitOid).toBe("string");
    expect((configRec?.gitOid ?? "").length).toBeGreaterThanOrEqual(40);

    // Finding #4: ignored directory enumerates individual files rather than directory path
    writeFileSync(join(repoPath, ".gitignore"), "ignored-dir/*\n", "utf8");
    runGitSync(["-C", repoPath, "add", ".gitignore"]);
    runGitSync(["-C", repoPath, "commit", "-m", "ignore dir contents"]);
    const igWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r13-ig",
      slug: "r13-ig",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? "mkdir ignored-dir & echo tmp>ignored-dir\\tmp.txt"
          : "mkdir -p ignored-dir && printf 'tmp\\n' > ignored-dir/tmp.txt",
    });
    expect(igWt.setupExitCode).toBe(0);
    writeFileSync(
      join(igWt.worktreePath, ".gitignore"),
      "ignored-dir/*\n!ignored-dir/feature.ts\n",
    );
    writeFileSync(join(igWt.worktreePath, "ignored-dir", "feature.ts"), "export const f = 1;\n");
    const igCp = await checkpoints.createCheckpoint({
      repoId: "repo-r13",
      worktreePath: igWt.worktreePath,
      threadId: "th-r13-ig",
      turnId: "t-r13-ig-1",
    });
    const igCpFiles = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", igCp.refName]);
    expect(igCpFiles).toContain("ignored-dir/feature.ts");
    expect(igCpFiles).not.toContain("ignored-dir/tmp.txt");

    // Findings #3 & #7: explicit refs/remotes/... resolves directly without double prefix, and createWorktree honors baseRemoteRef without fromCommit
    const upstreamBare = makeTempDir("anyprojects-upstream-r13-");
    runGitSync(["init", "--bare", upstreamBare]);
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "release"]);
    writeFileSync(join(repoPath, "release.txt"), "release commit\n", "utf8");
    runGitSync(["-C", repoPath, "add", "release.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "release commit"]);
    const releaseCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "remote", "add", "upstream", upstreamBare]);
    runGitSync(["-C", repoPath, "push", "upstream", "release"]);
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    runGitSync(["-C", repoPath, "branch", "-D", "release"]);
    runGitSync(["-C", repoPath, "fetch", "upstream"]);

    const resolvedExplicitRemote = await worktrees.resolveBranchStartTarget(
      repoPath,
      "refs/remotes/upstream/release",
    );
    expect(resolvedExplicitRemote).toEqual({
      commit: releaseCommit,
      baseBranch: "release",
      remoteTrackingRef: "refs/remotes/upstream/release",
    });

    const remoteWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r13-remote",
      slug: "r13-remote",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/upstream/release",
    });
    expect(remoteWt.baseCommit).toBe(releaseCommit);
    expect(remoteWt.baseBranch).toBe("release");
    expect(remoteWt.baseRemoteRef).toBe("refs/remotes/upstream/release");
    expect(runGitSync(["-C", remoteWt.worktreePath, "rev-parse", "HEAD"]).trim()).toBe(
      releaseCommit,
    );

    // Run-14 Finding #16: replacing untracked setup file `config` with directory `config/feature.ts` preserves `config/feature.ts` across checkpoint & adopt
    const replaceDirWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r14-dir",
      slug: "r14-dir",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo setup-cfg>config" : "printf 'setup-cfg\\n' > config",
    });
    expect(replaceDirWt.setupExitCode).toBe(0);
    unlinkSync(join(replaceDirWt.worktreePath, "config"));
    mkdirSync(join(replaceDirWt.worktreePath, "config"), { recursive: true });
    writeFileSync(
      join(replaceDirWt.worktreePath, "config", "feature.ts"),
      "export const cfgDir = true;\n",
      "utf8",
    );
    const replaceDirCp = await checkpoints.createCheckpoint({
      repoId: "repo-r13",
      worktreePath: replaceDirWt.worktreePath,
      threadId: "th-r14-dir",
      turnId: "t-r14-dir-1",
    });
    expect(
      runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", replaceDirCp.refName]),
    ).toContain("config/feature.ts");
    const adoptedDirRes = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-r13",
      baseBranch: "main",
      winnerBranch: replaceDirWt.branchName,
      winnerCheckpointRef: replaceDirCp.refName,
      worktreePath: replaceDirWt.worktreePath,
      commitMessage: "Adopt config dir replacement",
    });
    expect(
      runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", adoptedDirRes.adoptedCommit]),
    ).toContain("config/feature.ts");

    // Run-14 Finding #2: record with `gitOid: null` falls back to `sha256` comparison and still excludes unchanged `.env`
    const nullOidWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r14-nulloid",
      slug: "r14-nulloid",
      baseBranch: "main",
      setupScript: process.platform === "win32" ? "echo KEEP=1>.env" : "printf 'KEEP=1\\n' > .env",
    });
    const nullOidGitDir = runGitSync([
      "-C",
      nullOidWt.worktreePath,
      "rev-parse",
      "--git-dir",
    ]).trim();
    const existingMarker = JSON.parse(
      readFileSync(join(nullOidGitDir, SETUP_ARTIFACTS_MARKER), "utf8"),
    ) as Array<{ path: string; sha256?: string | null; gitOid?: string | null }>;
    writeFileSync(
      join(nullOidGitDir, SETUP_ARTIFACTS_MARKER),
      JSON.stringify(existingMarker.map((r) => ({ path: r.path, sha256: r.sha256, gitOid: null }))),
      "utf8",
    );
    writeFileSync(join(nullOidWt.worktreePath, "real.ts"), "export const x = 1;\n", "utf8");
    const nullOidCp = await checkpoints.createCheckpoint({
      repoId: "repo-r13",
      worktreePath: nullOidWt.worktreePath,
      threadId: "th-r14-nulloid",
      turnId: "t-r14-nulloid-1",
    });
    const nullOidCpFiles = runGitSync([
      "-C",
      repoPath,
      "ls-tree",
      "-r",
      "--name-only",
      nullOidCp.refName,
    ]);
    expect(nullOidCpFiles).toContain("real.ts");
    expect(nullOidCpFiles).not.toContain(".env");

    // Run-15 Finding #9: baseBranch="HEAD" resolves cleanly for Coordinator read-only worktree
    const headResolved = await worktrees.resolveBranchStartTarget(repoPath, "HEAD");
    expect(headResolved.commit).toMatch(/^[0-9a-f]{40}$/);
    const roHeadWt = await worktrees.createCoordinatorReadOnlyWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "coord-head-test",
      baseBranch: "HEAD",
    });
    expect(roHeadWt.baseCommit).toBe(headResolved.commit);

    // Run-15 Finding #6: adoptWorktreeBranch honors explicit baseRemoteRef over local branch when behind, and rejects if diverged
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    const upstreamDivBare = makeTempDir("anyprojects-upstream-div-");
    runGitSync(["init", "--bare", upstreamDivBare]);
    runGitSync(["-C", repoPath, "remote", "add", "upstream-adopt", upstreamDivBare]);
    runGitSync(["-C", repoPath, "checkout", "-q", "-b", "topic-ahead"]);
    writeFileSync(join(repoPath, "ahead.txt"), "ahead on upstream\n", "utf8");
    runGitSync(["-C", repoPath, "add", "ahead.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "upstream ahead"]);
    const upstreamAheadCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    runGitSync(["-C", repoPath, "push", "upstream-adopt", "topic-ahead:refs/heads/main"]);
    runGitSync(["-C", repoPath, "checkout", "-q", "main"]);
    runGitSync(["-C", repoPath, "branch", "-D", "topic-ahead"]);
    runGitSync(["-C", repoPath, "fetch", "upstream-adopt"]);

    const adoptFromRemoteWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r15-adopt-rem",
      slug: "r15-adopt-rem",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/upstream-adopt/main",
    });
    expect(adoptFromRemoteWt.baseCommit).toBe(upstreamAheadCommit);
    writeFileSync(join(adoptFromRemoteWt.worktreePath, "rem-win.txt"), "winner\n", "utf8");
    const adoptedRemRes = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-r13",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/upstream-adopt/main",
      winnerBranch: adoptFromRemoteWt.branchName,
      worktreePath: adoptFromRemoteWt.worktreePath,
      commitMessage: "Adopt onto upstream-adopt/main",
    });
    expect(
      runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", adoptedRemRes.adoptedCommit]),
    ).toContain("rem-win.txt");

    // Now advance local main so it diverges from refs/remotes/upstream-adopt/main and expect clean rejection
    writeFileSync(join(repoPath, "local-diverge.txt"), "diverge\n", "utf8");
    runGitSync(["-C", repoPath, "add", "local-diverge.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "local diverged"]);
    const divWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r13",
      worktreesRoot,
      projectId: "proj-r13",
      threadId: "th-r15-adopt-div",
      slug: "r15-adopt-div",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/upstream-adopt/main",
    });
    writeFileSync(join(divWt.worktreePath, "div-win.txt"), "win\n", "utf8");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-r13",
        baseBranch: "main",
        baseRemoteRef: "refs/remotes/upstream-adopt/main",
        winnerBranch: divWt.branchName,
        worktreePath: divWt.worktreePath,
        commitMessage: "Must fail diverged",
      }),
    ).rejects.toThrow(/diverged from or is ahead of explicit baseRemoteRef/i);
  }, 15_000);

  it("handles Run-16 and Run-17 git mode, symbolic HEAD, and live diff regressions", async () => {
    const { repoPath } = createTempRepo();
    const worktreesRoot = makeTempDir("anyprojects-wt-r16r17-");
    const worktrees = new GitWorktreeService();
    const checkpoints = new GitCheckpointService();

    // Run-16 Finding #4: worker chmod +x on setup-created script is preserved in checkpoint & adoption
    if (process.platform !== "win32") {
      const modeWt = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-r16",
        worktreesRoot,
        projectId: "proj-r16",
        threadId: "th-r16-mode",
        slug: "r16-mode",
        baseBranch: "main",
        setupScript: "printf '#!/bin/sh\\necho ok\\n' > run-tool.sh && chmod 644 run-tool.sh",
      });
      chmodSync(join(modeWt.worktreePath, "run-tool.sh"), 0o755);
      const modeCp = await checkpoints.createCheckpoint({
        repoId: "repo-r16",
        worktreePath: modeWt.worktreePath,
        threadId: "th-r16-mode",
        turnId: "turn-r16-mode",
      });
      expect(modeCp.commitSha.length).toBeGreaterThan(0);
      const cpModeLine = runGitSync([
        "-C",
        repoPath,
        "ls-tree",
        modeCp.refName,
        "--",
        "run-tool.sh",
      ]).trim();
      expect(cpModeLine.startsWith("100755 blob ")).toBe(true);
    }

    // Run-17 Finding #1: resolveBranchStartTarget resolves symbolic refs/remotes/origin/HEAD -> main
    const originBare = makeTempDir("anyprojects-origin-sym-");
    runGitSync(["init", "--bare", originBare]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", originBare]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "main"]);
    runGitSync(["-C", repoPath, "fetch", "origin"]);
    runGitSync([
      "-C",
      repoPath,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    ]);
    const resolvedFullHead = await worktrees.resolveBranchStartTarget(
      repoPath,
      "refs/remotes/origin/HEAD",
    );
    expect(resolvedFullHead.baseBranch).toBe("main");
    expect(resolvedFullHead.remoteTrackingRef).toBe("refs/remotes/origin/main");
    const resolvedShortHead = await worktrees.resolveBranchStartTarget(repoPath, "origin/HEAD");
    expect(resolvedShortHead.baseBranch).toBe("main");
    expect(resolvedShortHead.remoteTrackingRef).toBe("refs/remotes/origin/main");

    // Run-17 Finding #4 & Unverified #1: extractDiff reflects live worktree additions (excluding setup artifacts) AND reverted checkpoints without resurrecting them on adopt
    const liveWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r16",
      worktreesRoot,
      projectId: "proj-r16",
      threadId: "th-r17-live-diff",
      slug: "r17-live-diff",
      baseBranch: "main",
      setupScript: "printf 'SECRET=1\\n' > .env.r17",
    });
    writeFileSync(join(liveWt.worktreePath, "reverted.txt"), "temporary work\n", "utf8");
    const cpWithReverted = await checkpoints.createCheckpoint({
      repoId: "repo-r16",
      worktreePath: liveWt.worktreePath,
      threadId: "th-r17-live-diff",
      turnId: "turn-r17-1",
    });
    // Revert reverted.txt in the live worktree and add a new uncommitted file post-cp.txt
    unlinkSync(join(liveWt.worktreePath, "reverted.txt"));
    writeFileSync(join(liveWt.worktreePath, "post-cp.txt"), "uncommitted new file\n", "utf8");

    const liveDiff = await worktrees.extractDiff({
      repoPath,
      repoId: "repo-r16",
      worktreePath: liveWt.worktreePath,
      threadId: "th-r17-live-diff",
      baseCommit: liveWt.baseCommit,
      headRef: cpWithReverted.refName,
    });
    const liveDiffPaths = liveDiff.files.map((f) => f.path);
    expect(liveDiffPaths).toContain("post-cp.txt");
    expect(liveDiffPaths).not.toContain("reverted.txt");
    expect(liveDiffPaths).not.toContain(".env.r17");

    // Now remove post-cp.txt so live worktree cleanly matches winnerBranchCommit (with reverted.txt reverted)
    unlinkSync(join(liveWt.worktreePath, "post-cp.txt"));
    const revertedDiff = await worktrees.extractDiff({
      repoPath,
      repoId: "repo-r16",
      worktreePath: liveWt.worktreePath,
      threadId: "th-r17-live-diff",
      baseCommit: liveWt.baseCommit,
      headRef: cpWithReverted.refName,
    });
    expect(revertedDiff.files).toHaveLength(0);

    const adoptedReverted = await worktrees.adoptWorktreeBranch({
      repoPath,
      repoId: "repo-r16",
      baseBranch: "main",
      winnerBranch: liveWt.branchName,
      winnerCheckpointRef: cpWithReverted.refName,
      worktreePath: liveWt.worktreePath,
      commitMessage: "Do not resurrect reverted checkpoint",
    });
    const adoptedRevertedTree = runGitSync([
      "-C",
      repoPath,
      "ls-tree",
      "-r",
      "--name-only",
      adoptedReverted.adoptedCommit,
    ]);
    expect(adoptedRevertedTree).not.toContain("reverted.txt");

    // Run-18 Finding #2: createWorktree (new + reuse) resolves symbolic baseRemoteRef refs/remotes/origin/HEAD -> refs/remotes/origin/main
    const symNewWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r16",
      worktreesRoot,
      projectId: "proj-r16",
      threadId: "th-r18-sym",
      slug: "r18-sym",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/HEAD",
    });
    expect(symNewWt.baseBranch).toBe("main");
    expect(symNewWt.baseRemoteRef).toBe("refs/remotes/origin/main");
    const symReuseWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r16",
      worktreesRoot,
      projectId: "proj-r16",
      threadId: "th-r18-sym",
      slug: "r18-sym",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/HEAD",
    });
    expect(symReuseWt.alreadyExisted).toBe(true);
    expect(symReuseWt.baseBranch).toBe("main");
    expect(symReuseWt.baseRemoteRef).toBe("refs/remotes/origin/main");

    // Run-18 Finding #4: setup deleting tracked config/default.json while worker creates regular file `config` keeps `config` in checkpoint
    mkdirSync(join(repoPath, "config"), { recursive: true });
    writeFileSync(join(repoPath, "config/default.json"), '{"env":"prod"}\n', "utf8");
    runGitSync(["-C", repoPath, "add", "config/default.json"]);
    runGitSync(["-C", repoPath, "commit", "-m", "track config/default.json"]);
    const ancWt = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-r16",
      worktreesRoot,
      projectId: "proj-r16",
      threadId: "th-r18-anc",
      slug: "r18-anc",
      baseBranch: "main",
      setupScript: process.platform === "win32" ? "rmdir /s /q config" : "rm -rf config",
    });
    expect(ancWt.setupExitCode).toBe(0);
    writeFileSync(join(ancWt.worktreePath, "config"), "worker-regular-file\n", "utf8");
    const ancCp = await checkpoints.createCheckpoint({
      repoId: "repo-r16",
      worktreePath: ancWt.worktreePath,
      threadId: "th-r18-anc",
      turnId: "turn-r18-anc",
    });
    const ancTree = runGitSync(["-C", repoPath, "ls-tree", ancCp.refName, "--", "config"]).trim();
    expect(ancTree.startsWith("100644 blob ")).toBe(true);

    // Run-18 Finding #5: setup artifacts with group exec 0o670 (no owner exec) and core.filemode=false remain excluded
    if (process.platform !== "win32") {
      const grpWt = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-r16",
        worktreesRoot,
        projectId: "proj-r16",
        threadId: "th-r18-grpexec",
        slug: "r18-grpexec",
        baseBranch: "main",
        setupScript: "printf 'KEY=1\\n' > .env.grpexec && chmod 0670 .env.grpexec",
      });
      writeFileSync(join(grpWt.worktreePath, "real-edit.txt"), "worker edit\n", "utf8");
      const grpCp = await checkpoints.createCheckpoint({
        repoId: "repo-r16",
        worktreePath: grpWt.worktreePath,
        threadId: "th-r18-grpexec",
        turnId: "turn-r18-grp",
      });
      const grpFiles = runGitSync(["-C", repoPath, "ls-tree", "-r", "--name-only", grpCp.refName]);
      expect(grpFiles).toContain("real-edit.txt");
      expect(grpFiles).not.toContain(".env.grpexec");

      const fmDir = createTempRepo().repoPath;
      runGitSync(["-C", fmDir, "config", "core.filemode", "false"]);
      const fmWtRoot = makeTempDir("anyprojects-wt-r18-fm-");
      const fmWt = await worktrees.createWorktree({
        repoPath: fmDir,
        repoId: "repo-r18-fm",
        worktreesRoot: fmWtRoot,
        projectId: "proj-r18-fm",
        threadId: "th-r18-fm",
        slug: "r18-fm",
        baseBranch: "main",
        setupScript: "printf '#!/bin/sh\\necho hi\\n' > setup-exec.sh && chmod 0755 setup-exec.sh",
      });
      writeFileSync(join(fmWt.worktreePath, "worker-fm.txt"), "ok\n", "utf8");
      const fmCp = await checkpoints.createCheckpoint({
        repoId: "repo-r18-fm",
        worktreePath: fmWt.worktreePath,
        threadId: "th-r18-fm",
        turnId: "turn-r18-fm",
      });
      const fmFiles = runGitSync(["-C", fmDir, "ls-tree", "-r", "--name-only", fmCp.refName]);
      expect(fmFiles).toContain("worker-fm.txt");
      expect(fmFiles).not.toContain("setup-exec.sh");
    }
  }, 15_000);

  it("protects main/attached worktrees in inspectAndRevertDirtyWorktree, persists adoptionId receipts, and restores tracked files replaced by setup dirs", async () => {
    const worktrees = new GitWorktreeService();
    const checkpoints = new GitCheckpointService();

    // Run-19 Finding #4: inspectAndRevertDirtyWorktree refuses main repo and attached branch worktree
    const { repoPath: mainRepo } = createTempRepo();
    writeFileSync(join(mainRepo, "README.md"), "user dirty edit\n", "utf8");
    writeFileSync(join(mainRepo, "user-untracked.txt"), "keep me\n", "utf8");
    await expect(worktrees.inspectAndRevertDirtyWorktree(mainRepo)).rejects.toThrow(
      /non-detached or main-repo worktree/i,
    );
    expect(readFileSync(join(mainRepo, "README.md"), "utf8")).toBe("user dirty edit\n");
    expect(readFileSync(join(mainRepo, "user-untracked.txt"), "utf8")).toBe("keep me\n");

    const { repoPath: coordRepo } = createTempRepo();
    const wtRoot = makeTempDir("anyprojects-wt-r19-");
    const workerWt = await worktrees.createWorktree({
      repoPath: coordRepo,
      repoId: "repo-r19-guard",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-guard",
      threadId: "th-r19-worker",
      slug: "attached-worker",
      baseBranch: "main",
    });
    writeFileSync(join(workerWt.worktreePath, "worker-draft.txt"), "keep worker work\n", "utf8");
    await expect(worktrees.inspectAndRevertDirtyWorktree(workerWt.worktreePath)).rejects.toThrow(
      /non-detached or main-repo worktree/i,
    );
    expect(existsSync(join(workerWt.worktreePath, "worker-draft.txt"))).toBe(true);

    const coordRo = await worktrees.createCoordinatorReadOnlyWorktree({
      repoPath: coordRepo,
      repoId: "repo-r19-guard",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-guard",
      threadId: "th-r19-coord",
      baseBranch: "main",
    });
    writeFileSync(join(coordRo.worktreePath, "coord-leak.txt"), "revert me\n", "utf8");
    const roCheck = await worktrees.inspectAndRevertDirtyWorktree(coordRo.worktreePath);
    expect(roCheck.dirty).toBe(true);
    expect(roCheck.reverted).toBe(true);
    expect(existsSync(join(coordRo.worktreePath, "coord-leak.txt"))).toBe(false);

    // Run-19 Finding #7: adoptionId receipt allows idempotent retry when local base is ahead of explicit baseRemoteRef
    const bareOrigin = makeTempDir("anyprojects-r19-origin-");
    runGitSync(["init", "--bare", bareOrigin]);
    const { repoPath: adoptRepo } = createTempRepo();
    runGitSync(["-C", adoptRepo, "remote", "add", "origin", bareOrigin]);
    runGitSync(["-C", adoptRepo, "push", "-u", "origin", "main"]);
    const adoptWtRoot = makeTempDir("anyprojects-wt-r19-adopt-");
    const winWt = await worktrees.createWorktree({
      repoPath: adoptRepo,
      repoId: "repo-r19-adopt",
      worktreesRoot: adoptWtRoot,
      projectId: "proj-r19-adopt",
      threadId: "th-r19-win",
      slug: "win-r19",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/main",
    });
    writeFileSync(join(winWt.worktreePath, "winner-r19.txt"), "winner change\n", "utf8");
    const firstAdopt = await worktrees.adoptWorktreeBranch({
      adoptionId: "cmd-r19-adopt-1",
      repoPath: adoptRepo,
      repoId: "repo-r19-adopt",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/main",
      winnerBranch: winWt.branchName,
      worktreePath: winWt.worktreePath,
      commitMessage: "Adopt r19 winner",
    });
    const retrySameId = await worktrees.adoptWorktreeBranch({
      adoptionId: "cmd-r19-adopt-1",
      repoPath: adoptRepo,
      repoId: "repo-r19-adopt",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/main",
      winnerBranch: winWt.branchName,
      worktreePath: winWt.worktreePath,
      commitMessage: "Adopt r19 winner",
    });
    expect(retrySameId.adoptedCommit).toBe(firstAdopt.adoptedCommit);
    await expect(
      worktrees.adoptWorktreeBranch({
        adoptionId: "cmd-r19-adopt-different",
        repoPath: adoptRepo,
        repoId: "repo-r19-adopt",
        baseBranch: "main",
        baseRemoteRef: "refs/remotes/origin/main",
        winnerBranch: winWt.branchName,
        worktreePath: winWt.worktreePath,
        commitMessage: "Should reject different adoptionId while main is ahead of origin/main",
      }),
    ).rejects.toThrow(/diverged from or is ahead of explicit baseRemoteRef/);

    // Run-20 Finding #3: write-ahead pending receipt reconciles after successful push AND unpushed pending never short-circuits
    const adoptDigest = createHash("sha256").update("cmd-r19-adopt-1").digest("hex");
    const adoptReceiptFile = join(
      adoptRepo,
      ".git",
      "anyprojects",
      "adoptions",
      `${adoptDigest}.json`,
    );
    const savedReceipt = JSON.parse(readFileSync(adoptReceiptFile, "utf8")) as Record<
      string,
      unknown
    >;
    expect(savedReceipt.status).toBe("committed");
    const preAdoptMain = runGitSync([
      "-C",
      adoptRepo,
      "rev-parse",
      "refs/remotes/origin/main",
    ]).trim();
    writeFileSync(
      adoptReceiptFile,
      JSON.stringify({
        ...savedReceipt,
        status: "pending",
        previousBaseCommit: preAdoptMain,
      }),
      "utf8",
    );
    const retryFromPending = await worktrees.adoptWorktreeBranch({
      adoptionId: "cmd-r19-adopt-1",
      repoPath: adoptRepo,
      repoId: "repo-r19-adopt",
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/origin/main",
      winnerBranch: winWt.branchName,
      worktreePath: winWt.worktreePath,
      commitMessage: "Retry from pending intent after push completed",
    });
    expect(retryFromPending.adoptedCommit).toBe(firstAdopt.adoptedCommit);
    expect(
      (JSON.parse(readFileSync(adoptReceiptFile, "utf8")) as Record<string, unknown>).status,
    ).toBe("committed");

    const { repoPath: unpushedRepo } = createTempRepo();
    const unpushedPreMain = runGitSync(["-C", unpushedRepo, "rev-parse", "refs/heads/main"]).trim();
    const unpushedWtRoot = makeTempDir("anyprojects-wt-r20-unpushed-");
    const unpushedWt = await worktrees.createWorktree({
      repoPath: unpushedRepo,
      repoId: "repo-r20-unpushed",
      worktreesRoot: unpushedWtRoot,
      projectId: "proj-r20-unpushed",
      threadId: "th-r20-unpushed",
      slug: "unpushed",
      baseBranch: "main",
    });
    writeFileSync(join(unpushedWt.worktreePath, "real-win.txt"), "winner\n", "utf8");
    const unpushedDigest = createHash("sha256").update("cmd-r20-unpushed").digest("hex");
    const unpushedReceiptFile = join(
      unpushedRepo,
      ".git",
      "anyprojects",
      "adoptions",
      `${unpushedDigest}.json`,
    );
    mkdirSync(join(unpushedRepo, ".git", "anyprojects", "adoptions"), { recursive: true });
    writeFileSync(
      unpushedReceiptFile,
      JSON.stringify({
        adoptionId: "cmd-r20-unpushed",
        baseBranch: "main",
        winnerBranch: unpushedWt.branchName,
        status: "pending",
        previousBaseCommit: unpushedPreMain,
        adoptedCommit: unpushedPreMain,
        mergedIntoBranch: "main",
        fastForward: false,
        committedWorktreeChanges: false,
      }),
      "utf8",
    );
    const unpushedAdopted = await worktrees.adoptWorktreeBranch({
      adoptionId: "cmd-r20-unpushed",
      repoPath: unpushedRepo,
      repoId: "repo-r20-unpushed",
      baseBranch: "main",
      winnerBranch: unpushedWt.branchName,
      worktreePath: unpushedWt.worktreePath,
      commitMessage: "Must not short-circuit on unpushed pending receipt",
    });
    expect(unpushedAdopted.adoptedCommit).not.toBe(unpushedPreMain);

    // Run-20 Finding #7: adoptWorktreeBranch rejects staged-vs-working-tree mismatch and D + ?? before git add -A
    const divWtRoot = makeTempDir("anyprojects-wt-r20-div-");
    const divWt = await worktrees.createWorktree({
      repoPath: adoptRepo,
      repoId: "repo-r19-adopt",
      worktreesRoot: divWtRoot,
      projectId: "proj-r19-adopt",
      threadId: "th-r20-div",
      slug: "div-adopt",
      baseBranch: "main",
    });
    const origShared = readFileSync(join(divWt.worktreePath, "shared.txt"), "utf8");
    writeFileSync(join(divWt.worktreePath, "shared.txt"), "staged B\n", "utf8");
    runGitSync(["-C", divWt.worktreePath, "add", "shared.txt"]);
    writeFileSync(join(divWt.worktreePath, "shared.txt"), origShared, "utf8");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath: adoptRepo,
        repoId: "repo-r19-adopt",
        baseBranch: "main",
        winnerBranch: divWt.branchName,
        worktreePath: divWt.worktreePath,
        commitMessage: "Should reject staged mismatch",
      }),
    ).rejects.toThrow(/staged index changes differ from the working tree/i);

    runGitSync(["-C", divWt.worktreePath, "reset", "--hard", "HEAD"]);
    runGitSync(["-C", divWt.worktreePath, "rm", "--cached", "shared.txt"]);
    writeFileSync(join(divWt.worktreePath, "shared.txt"), "recreated\n", "utf8");
    await expect(
      worktrees.adoptWorktreeBranch({
        repoPath: adoptRepo,
        repoId: "repo-r19-adopt",
        baseBranch: "main",
        winnerBranch: divWt.branchName,
        worktreePath: divWt.worktreePath,
        commitMessage: "Should reject D + ?? mismatch",
      }),
    ).rejects.toThrow(/staged index changes differ from the working tree/i);

    // Run-19 Finding #8: setup replacing tracked `config` file with `config/generated.json` restores `config` on checkpoint
    const { repoPath: dfRepo } = createTempRepo();
    writeFileSync(join(dfRepo, "config"), "tracked-config=1\n", "utf8");
    runGitSync(["-C", dfRepo, "add", "config"]);
    runGitSync(["-C", dfRepo, "commit", "-m", "add tracked config file"]);
    const dfWtRoot = makeTempDir("anyprojects-wt-r19-df-");
    const dfWt = await worktrees.createWorktree({
      repoPath: dfRepo,
      repoId: "repo-r19-df",
      worktreesRoot: dfWtRoot,
      projectId: "proj-r19-df",
      threadId: "th-r19-df",
      slug: "r19-df",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? "del /f /q config && mkdir config && echo {} > config\\generated.json"
          : 'rm -f config && mkdir -p config && printf "{}\\n" > config/generated.json',
    });
    expect(dfWt.setupExitCode).toBe(0);
    writeFileSync(join(dfWt.worktreePath, "feature.txt"), "real edit\n", "utf8");
    const dfCp = await checkpoints.createCheckpoint({
      repoId: "repo-r19-df",
      worktreePath: dfWt.worktreePath,
      threadId: "th-r19-df",
      turnId: "turn-r19-df",
    });
    const dfFiles = runGitSync(["-C", dfRepo, "ls-tree", "-r", "--name-only", dfCp.refName])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(dfFiles).toContain("feature.txt");
    expect(dfFiles).toContain("config");
    expect(dfFiles).not.toContain("config/generated.json");

    // Run-21 Finding #3: computeFileFingerprint streams large multi-chunk files identically to buffered SHA-256
    const largeFile = join(wtRoot, "multi-chunk-artifact.bin");
    const largePayload = Buffer.alloc(300 * 1024, 0x61);
    writeFileSync(largeFile, largePayload);
    const expectedDigest = createHash("sha256").update(largePayload).digest("hex");
    await expect(computeFileFingerprint(largeFile)).resolves.toBe(expectedDigest);
  }, 20_000);

  it("re-resolves overwritten checkpoint refs and does not cache transient git merge-tree execution errors", async () => {
    const { repoPath } = createTempRepo();
    const sharedBaseLines = Array.from({ length: 12 }, (_, idx) => `line-${idx + 1}`).join("\n");
    writeFileSync(join(repoPath, "shared.txt"), `${sharedBaseLines}\n`, "utf8");
    runGitSync(["-C", repoPath, "add", "shared.txt"]);
    runGitSync(["-C", repoPath, "commit", "-m", "add shared.txt"]);
    const baseCommit = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
    const worktreesRoot = makeTempDir("anyprojects-wt-cpref-");
    const checkpoints = new GitCheckpointService();
    const worktrees = new GitWorktreeService({ semaphores: checkpoints.semaphores });

    const wtA = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-cpref",
      worktreesRoot,
      projectId: "proj-cpref",
      threadId: "th-a",
      slug: "th-a",
      baseBranch: "main",
    });
    const wtB = await worktrees.createWorktree({
      repoPath,
      repoId: "repo-cpref",
      worktreesRoot,
      projectId: "proj-cpref",
      threadId: "th-b",
      slug: "th-b",
      baseBranch: "main",
    });

    // Initially disjoint files -> 0 conflicts
    writeFileSync(join(wtA.worktreePath, "a.txt"), "from A\n", "utf8");
    writeFileSync(join(wtB.worktreePath, "b.txt"), "from B\n", "utf8");
    const cpA1 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtA.worktreePath,
      threadId: "th-a",
      turnId: "turn-same",
    });
    const cpB1 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtB.worktreePath,
      threadId: "th-b",
      turnId: "turn-same",
    });
    const r1 = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-cpref",
      baseCommit,
      checkpoints: [
        { threadId: "th-a", checkpointRef: cpA1.refName },
        { threadId: "th-b", checkpointRef: cpB1.refName },
      ],
    });
    expect(r1.conflictsByThread["th-a"]).toHaveLength(0);

    // Overwrite the SAME checkpoint ref names with conflicting edits to README.md
    writeFileSync(join(wtA.worktreePath, "README.md"), "# Conflict from A\n", "utf8");
    writeFileSync(join(wtB.worktreePath, "README.md"), "# Conflict from B\n", "utf8");
    const cpA2 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtA.worktreePath,
      threadId: "th-a",
      turnId: "turn-same",
    });
    const cpB2 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtB.worktreePath,
      threadId: "th-b",
      turnId: "turn-same",
    });
    expect(cpA2.refName).toBe(cpA1.refName);
    const r2 = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-cpref",
      baseCommit,
      checkpoints: [
        { threadId: "th-a", checkpointRef: cpA2.refName },
        { threadId: "th-b", checkpointRef: cpB2.refName },
      ],
    });
    expect(r2.conflictsByThread["th-a"]?.[0]?.conflictingFiles).toContain("README.md");

    // Transient merge-tree exit 128 on a non-conflicting pair must NOT be cached
    // Remove untracked README.md and edit distant lines of shared.txt so 3-way merge succeeds cleanly
    unlinkSync(join(wtA.worktreePath, "README.md"));
    unlinkSync(join(wtB.worktreePath, "README.md"));
    const linesA = sharedBaseLines.split("\n");
    linesA[0] = "line-1-from-A";
    writeFileSync(join(wtA.worktreePath, "shared.txt"), `${linesA.join("\n")}\n`, "utf8");
    const linesB = sharedBaseLines.split("\n");
    linesB[linesB.length - 1] = "line-12-from-B";
    writeFileSync(join(wtB.worktreePath, "shared.txt"), `${linesB.join("\n")}\n`, "utf8");
    const cpA3 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtA.worktreePath,
      threadId: "th-a",
      turnId: "turn-clean",
    });
    const cpB3 = await checkpoints.createCheckpoint({
      repoId: "repo-cpref",
      worktreePath: wtB.worktreePath,
      threadId: "th-b",
      turnId: "turn-clean",
    });
    let injectedMergeTreeMode: "exit128" | "spawnFail" | "none" = "exit128";
    const origRunGit = (
      worktrees as unknown as {
        runGit: (
          cwd: string,
          args: readonly string[],
          allowNonZero?: boolean,
        ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
      }
    ).runGit.bind(worktrees);
    (
      worktrees as unknown as {
        runGit: (
          cwd: string,
          args: readonly string[],
          allowNonZero?: boolean,
          trimOutput?: boolean,
          env?: NodeJS.ProcessEnv,
          execOpts?: unknown,
        ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
      }
    ).runGit = async (cwd, args, allowNonZero, trimOutput, env, execOpts) => {
      if (args[0] === "merge-tree" && injectedMergeTreeMode !== "none") {
        const mode = injectedMergeTreeMode;
        injectedMergeTreeMode = "none";
        if (mode === "exit128") {
          return { stdout: "", stderr: "fatal: transient disk error", exitCode: 128 };
        }
        return { stdout: "", stderr: "", exitCode: 1, execFailed: true };
      }
      return (
        origRunGit as (
          cwd: string,
          args: readonly string[],
          allowNonZero?: boolean,
          trimOutput?: boolean,
          env?: NodeJS.ProcessEnv,
          execOpts?: unknown,
        ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>
      )(cwd, args, allowNonZero, trimOutput, env, execOpts);
    };
    const rErr = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-cpref",
      baseCommit,
      checkpoints: [
        { threadId: "th-a", checkpointRef: cpA3.refName },
        { threadId: "th-b", checkpointRef: cpB3.refName },
      ],
    });
    expect(rErr.mergeTreeCalls).toBe(1);
    // Simulated EAGAIN/spawn failure (exitCode: 1 with empty stdout / execFailed) must also NOT cache
    injectedMergeTreeMode = "spawnFail";
    const rSpawnErr = await worktrees.detectAllWorktreeConflicts({
      repoPath,
      repoId: "repo-cpref",
      baseCommit,
      checkpoints: [
        { threadId: "th-a", checkpointRef: cpA3.refName },
        { threadId: "th-b", checkpointRef: cpB3.refName },
      ],
    });
    expect(rSpawnErr.mergeTreeCalls).toBe(1);
    expect(rSpawnErr.conflictsByThread["th-a"]).toHaveLength(1);
    const prevGlobalCfg = process.env["GIT_CONFIG_GLOBAL"];
    const prevNoSys = process.env["GIT_CONFIG_NOSYSTEM"];
    process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
    process.env["GIT_CONFIG_NOSYSTEM"] = "1";
    try {
      // Next run retries merge-tree (neither error was cached!) and succeeds cleanly
      const rRecovered = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rRecovered.mergeTreeCalls).toBe(1);
      expect(rRecovered.conflictsByThread["th-a"]).toHaveLength(0);
      // Subsequent run uses cached deterministic exit-0 result (0 merge-tree calls)
      const rCached = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rCached.mergeTreeCalls).toBe(0);
      // Global config with external core.attributesFile bypasses cross-call cache fail-closed
      const extDir = makeTempDir("anyprojects-ext-gitcfg-");
      const extAttrPath = join(extDir, "global.attributes");
      const extCfgPath = join(extDir, "gitconfig");
      writeFileSync(extAttrPath, "", "utf8");
      writeFileSync(extCfgPath, `[core]\n\tattributesFile = ${extAttrPath}\n`, "utf8");
      process.env["GIT_CONFIG_GLOBAL"] = extCfgPath;
      const rExtFirst = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rExtFirst.mergeTreeCalls).toBe(1);
      writeFileSync(extAttrPath, "shared.txt -merge\n", "utf8");
      const rExtSecond = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rExtSecond.mergeTreeCalls).toBe(1);
      expect(rExtSecond.conflictsByThread["th-a"]).toHaveLength(1);
      process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
      // Updating .git/info/attributes invalidates mergeTreeResultCache immediately
      const infoDir = join(repoPath, ".git", "info");
      mkdirSync(infoDir, { recursive: true });
      writeFileSync(join(infoDir, "attributes"), "shared.txt -merge\n", "utf8");
      const rAfterAttrChange = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rAfterAttrChange.mergeTreeCalls).toBe(1);
      expect(rAfterAttrChange.conflictsByThread["th-a"]).toHaveLength(1);
      // Working-tree .gitattributes changes also invalidate mergeTreeResultCache
      unlinkSync(join(infoDir, "attributes"));
      const rCleanAgain = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rCleanAgain.conflictsByThread["th-a"]).toHaveLength(0);
      writeFileSync(join(repoPath, ".gitattributes"), "shared.txt -merge\n", "utf8");
      const rWorktreeAttr = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpA3.refName },
          { threadId: "th-b", checkpointRef: cpB3.refName },
        ],
      });
      expect(rWorktreeAttr.mergeTreeCalls).toBe(1);
      expect(rWorktreeAttr.conflictsByThread["th-a"]).toHaveLength(1);
      unlinkSync(join(repoPath, ".gitattributes"));

      // Rename/modify conflict: Worker A renames shared.txt -> moved.txt while Worker B edits shared.txt
      writeFileSync(
        join(wtA.worktreePath, "moved.txt"),
        "line-1-A-renamed\nline-2\nline-3\nline-4\nline-5\n",
      );
      unlinkSync(join(wtA.worktreePath, "shared.txt"));
      writeFileSync(
        join(wtB.worktreePath, "shared.txt"),
        "line-1-B-conflict\nline-2\nline-3\nline-4\nline-5\n",
      );
      const cpRenameA = await checkpoints.createCheckpoint({
        repoId: "repo-cpref",
        worktreePath: wtA.worktreePath,
        threadId: "th-a",
        turnId: "turn-rename",
      });
      const cpModifyB = await checkpoints.createCheckpoint({
        repoId: "repo-cpref",
        worktreePath: wtB.worktreePath,
        threadId: "th-b",
        turnId: "turn-modify",
      });
      const rRenameConflict = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit,
        checkpoints: [
          { threadId: "th-a", checkpointRef: cpRenameA.refName },
          { threadId: "th-b", checkpointRef: cpModifyB.refName },
        ],
      });
      expect(rRenameConflict.mergeTreeCalls).toBe(1);
      expect(rRenameConflict.conflictsByThread["th-a"]).toHaveLength(1);

      // Non-ASCII subdir path under core.quotePath=true still invalidates subdir .gitattributes,
      // and custom merge.<name>.driver config bypasses cross-call caching fail-closed.
      runGitSync(["-C", repoPath, "config", "core.quotePath", "true"]);
      mkdirSync(join(repoPath, "sub"), { recursive: true });
      writeFileSync(join(repoPath, "sub", "日本語.txt"), "1\n2\n3\n4\n5\n", "utf8");
      runGitSync(["-C", repoPath, "add", "sub/日本語.txt"]);
      runGitSync(["-C", repoPath, "commit", "-m", "add non-ascii"]);
      const nonAsciiBase = runGitSync(["-C", repoPath, "rev-parse", "HEAD"]).trim();
      const wtJaA = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-cpref",
        worktreesRoot,
        projectId: "proj-cpref",
        threadId: "th-ja-a",
        slug: "ja-a",
        baseBranch: "main",
        fromCommit: nonAsciiBase,
      });
      const wtJaB = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-cpref",
        worktreesRoot,
        projectId: "proj-cpref",
        threadId: "th-ja-b",
        slug: "ja-b",
        baseBranch: "main",
        fromCommit: nonAsciiBase,
      });
      writeFileSync(join(wtJaA.worktreePath, "sub", "日本語.txt"), "1-A\n2\n3\n4\n5\n", "utf8");
      writeFileSync(join(wtJaB.worktreePath, "sub", "日本語.txt"), "1\n2\n3\n4\n5-B\n", "utf8");
      const cpJaA = await checkpoints.createCheckpoint({
        repoId: "repo-cpref",
        worktreePath: wtJaA.worktreePath,
        threadId: "th-ja-a",
        turnId: "t1",
      });
      const cpJaB = await checkpoints.createCheckpoint({
        repoId: "repo-cpref",
        worktreePath: wtJaB.worktreePath,
        threadId: "th-ja-b",
        turnId: "t1",
      });
      const rJa1 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaA.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rJa1.mergeTreeCalls).toBe(1);
      expect(rJa1.conflictsByThread["th-ja-a"]).toHaveLength(0);
      writeFileSync(join(repoPath, "sub", ".gitattributes"), "日本語.txt -merge\n", "utf8");
      const rJa2 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaA.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rJa2.mergeTreeCalls).toBe(1);
      expect(rJa2.conflictsByThread["th-ja-a"]).toHaveLength(1);
      expect(rJa2.conflictsByThread["th-ja-a"]?.[0]?.conflictingFiles).toEqual(["sub/日本語.txt"]);
      unlinkSync(join(repoPath, "sub", ".gitattributes"));

      // Rename-destination `.gitattributes` (outside intersectingFiles) also invalidates mergeTreeResultCache
      mkdirSync(join(wtJaA.worktreePath, "dest"), { recursive: true });
      writeFileSync(join(wtJaA.worktreePath, "dest", "日本語.txt"), "1-A\n2\n3\n4\n5\n", "utf8");
      unlinkSync(join(wtJaA.worktreePath, "sub", "日本語.txt"));
      const cpJaARename = await checkpoints.createCheckpoint({
        repoId: "repo-cpref",
        worktreePath: wtJaA.worktreePath,
        threadId: "th-ja-a",
        turnId: "t2",
      });
      const rRen1 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaARename.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rRen1.mergeTreeCalls).toBe(1);
      expect(rRen1.conflictsByThread["th-ja-a"]).toHaveLength(0);
      const rRenCached = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaARename.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rRenCached.mergeTreeCalls).toBe(0);
      mkdirSync(join(repoPath, "dest"), { recursive: true });
      writeFileSync(join(repoPath, "dest", ".gitattributes"), "日本語.txt -merge\n", "utf8");
      const rRen2 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaARename.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rRen2.mergeTreeCalls).toBe(1);
      expect(rRen2.conflictsByThread["th-ja-a"]).toHaveLength(1);
      expect(rRen2.conflictsByThread["th-ja-a"]?.[0]?.conflictingFiles).toEqual([
        "dest/日本語.txt",
      ]);
      // Attribute & config stamps in mergeTreeResultCache keys are fixed-length SHA-256 digests
      const cacheKeys = Array.from(
        (
          worktrees as unknown as {
            mergeTreeResultCache: Map<string, readonly string[] | null>;
          }
        ).mergeTreeResultCache.keys(),
      );
      expect(cacheKeys.length).toBeGreaterThan(0);
      for (const k of cacheKeys) {
        expect(k.length).toBeLessThan(repoPath.length + 260);
      }
      // Toggling GIT_ATTR_NOSYSTEM invalidates mergeTreeResultCache because system gitattributes change
      const prevNoSysAttr = process.env["GIT_ATTR_NOSYSTEM"];
      try {
        process.env["GIT_ATTR_NOSYSTEM"] = "1";
        const rNoSysAttr = await worktrees.detectAllWorktreeConflicts({
          repoPath,
          repoId: "repo-cpref",
          baseCommit: nonAsciiBase,
          checkpoints: [
            { threadId: "th-ja-a", checkpointRef: cpJaARename.refName },
            { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
          ],
        });
        expect(rNoSysAttr.mergeTreeCalls).toBe(1);
      } finally {
        if (prevNoSysAttr === undefined) {
          delete process.env["GIT_ATTR_NOSYSTEM"];
        } else {
          process.env["GIT_ATTR_NOSYSTEM"] = prevNoSysAttr;
        }
      }
      unlinkSync(join(repoPath, "dest", ".gitattributes"));

      // Custom merge driver config bypasses mergeTreeResultCache fail-closed
      runGitSync(["-C", repoPath, "config", "merge.mycustom.driver", "true"]);
      const rDrv1 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaA.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      const rDrv2 = await worktrees.detectAllWorktreeConflicts({
        repoPath,
        repoId: "repo-cpref",
        baseCommit: nonAsciiBase,
        checkpoints: [
          { threadId: "th-ja-a", checkpointRef: cpJaA.refName },
          { threadId: "th-ja-b", checkpointRef: cpJaB.refName },
        ],
      });
      expect(rDrv1.mergeTreeCalls).toBe(1);
      expect(rDrv2.mergeTreeCalls).toBe(1);

      // Racy-git check: same-second, same-size edit on a committed file must appear in extractDiff & adoptWorktreeBranch
      const racyWt = await worktrees.createWorktree({
        repoPath,
        repoId: "repo-cpref",
        worktreesRoot,
        projectId: "proj-cpref",
        threadId: "th-racy",
        slug: "racy",
        baseBranch: "main",
        fromCommit: nonAsciiBase,
      });
      const verPath = join(racyWt.worktreePath, "version.txt");
      writeFileSync(verPath, "1.2.3\n", "utf8");
      runGitSync(["-C", racyWt.worktreePath, "add", "version.txt"]);
      runGitSync(["-C", racyWt.worktreePath, "commit", "-m", "v1.2.3"]);
      const wtIndexPath = runGitSync([
        "-C",
        racyWt.worktreePath,
        "rev-parse",
        "--git-path",
        "index",
      ]).trim();
      const absWtIndexPath = wtIndexPath.startsWith("/")
        ? wtIndexPath
        : join(racyWt.worktreePath, wtIndexPath);
      // Overwrite with exact same byte size ("1.2.3\n" -> "1.2.4\n") and align file + index mtime to the same past second
      writeFileSync(verPath, "1.2.4\n", "utf8");
      const racySec = Math.floor(Date.now() / 1000) - 5;
      utimesSync(verPath, racySec, racySec);
      utimesSync(absWtIndexPath, racySec, racySec);

      const racyDiff = await worktrees.extractDiff({
        repoPath,
        repoId: "repo-cpref",
        worktreePath: racyWt.worktreePath,
        baseCommit: nonAsciiBase,
        headRef: racyWt.branchName,
      });
      const verDiff = racyDiff.files.find((f) => f.path === "version.txt");
      expect(verDiff?.patch).toContain("+1.2.4");

      await worktrees.adoptWorktreeBranch({
        repoPath,
        repoId: "repo-cpref",
        baseBranch: "main",
        winnerBranch: racyWt.branchName,
        worktreePath: racyWt.worktreePath,
      });
      expect(readFileSync(join(repoPath, "version.txt"), "utf8")).toBe("1.2.4\n");

      // gc.auto cache invalidates on external config modification AND on repo recreation at the same path
      const gcRepo = makeTempDir("anyprojects-gc-recreate-");
      const gcWtRoot = makeTempDir("anyprojects-gc-wt-");
      const initGcRepo = () => {
        runGitSync(["init", "-b", "main", gcRepo]);
        runGitSync(["-C", gcRepo, "config", "user.name", "Test"]);
        runGitSync(["-C", gcRepo, "config", "user.email", "test@example.com"]);
        writeFileSync(join(gcRepo, "a.txt"), "init\n", "utf8");
        runGitSync(["-C", gcRepo, "add", "a.txt"]);
        runGitSync(["-C", gcRepo, "commit", "-m", "init"]);
      };
      initGcRepo();
      await worktrees.createWorktree({
        repoPath: gcRepo,
        repoId: "repo-gc-recreate",
        worktreesRoot: gcWtRoot,
        projectId: "proj-gc",
        threadId: "th-gc-1",
        slug: "gc-1",
        baseBranch: "main",
      });
      expect(runGitSync(["-C", gcRepo, "config", "--get", "gc.auto"]).trim()).toBe("0");

      runGitSync(["-C", gcRepo, "config", "gc.auto", "1"]);
      await worktrees.createWorktree({
        repoPath: gcRepo,
        repoId: "repo-gc-recreate",
        worktreesRoot: gcWtRoot,
        projectId: "proj-gc",
        threadId: "th-gc-2",
        slug: "gc-2",
        baseBranch: "main",
      });
      expect(runGitSync(["-C", gcRepo, "config", "--get", "gc.auto"]).trim()).toBe("0");

      rmSync(gcRepo, { recursive: true, force: true });
      mkdirSync(gcRepo, { recursive: true });
      initGcRepo();
      await worktrees.createWorktree({
        repoPath: gcRepo,
        repoId: "repo-gc-recreate",
        worktreesRoot: gcWtRoot,
        projectId: "proj-gc",
        threadId: "th-gc-3",
        slug: "gc-3",
        baseBranch: "main",
      });
      expect(runGitSync(["-C", gcRepo, "config", "--get", "gc.auto"]).trim()).toBe("0");
    } finally {
      if (prevGlobalCfg === undefined) {
        delete process.env["GIT_CONFIG_GLOBAL"];
      } else {
        process.env["GIT_CONFIG_GLOBAL"] = prevGlobalCfg;
      }
      if (prevNoSys === undefined) {
        delete process.env["GIT_CONFIG_NOSYSTEM"];
      } else {
        process.env["GIT_CONFIG_NOSYSTEM"] = prevNoSys;
      }
    }
  });

  it("handles reftable detached worktrees in inspectAndRevertDirtyWorktree and falls back to chunked ls-files on full-scan failure", async () => {
    // 1. Reftable detached worktree verification (HEAD is a `ref: refs/heads/.invalid` stub)
    const reftableRepo = makeTempDir("anyprojects-reftable-repo-");
    let reftableSupported = true;
    try {
      runGitSync(["init", "--ref-format=reftable", "-b", "main", reftableRepo]);
    } catch {
      reftableSupported = false;
    }
    if (reftableSupported) {
      runGitSync(["-C", reftableRepo, "config", "user.name", "Test"]);
      runGitSync(["-C", reftableRepo, "config", "user.email", "test@example.com"]);
      writeFileSync(join(reftableRepo, "a.txt"), "hello\n", "utf8");
      runGitSync(["-C", reftableRepo, "add", "a.txt"]);
      runGitSync(["-C", reftableRepo, "commit", "-m", "init"]);

      const wtDir = join(makeTempDir("anyprojects-reftable-wt-"), "detached");
      runGitSync(["-C", reftableRepo, "worktree", "add", "--detach", wtDir, "HEAD"]);
      writeFileSync(join(wtDir, "a.txt"), "dirty\n", "utf8");

      const worktrees = new GitWorktreeService();
      const reverted = await worktrees.inspectAndRevertDirtyWorktree(wtDir);
      expect(reverted.dirty).toBe(true);
      expect(reverted.reverted).toBe(true);
      expect(readFileSync(join(wtDir, "a.txt"), "utf8")).toBe("hello\n");

      // Non-detached reftable branch worktree must still be refused
      const branchWtDir = join(makeTempDir("anyprojects-reftable-branch-wt-"), "branch");
      runGitSync(["-C", reftableRepo, "worktree", "add", "-b", "feat-rt", branchWtDir, "HEAD"]);
      await expect(worktrees.inspectAndRevertDirtyWorktree(branchWtDir)).rejects.toThrow(
        /Refusing to revert non-detached/,
      );

      // Even if `symbolic-ref` fails with execFailed: true (spawn failure -> exitCode: 1),
      // inspectAndRevertDirtyWorktree MUST fail closed and never delete uncommitted files!
      writeFileSync(join(branchWtDir, "a.txt"), "keep-me-dirty\n", "utf8");
      const origSymRunGit = (
        worktrees as unknown as {
          runGit: (
            cwd: string,
            args: readonly string[],
            allowNonZero?: boolean,
            trimOutput?: boolean,
          ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
        }
      ).runGit.bind(worktrees);
      (
        worktrees as unknown as {
          runGit: (
            cwd: string,
            args: readonly string[],
            allowNonZero?: boolean,
            trimOutput?: boolean,
          ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
        }
      ).runGit = async (cwd, args, allowNonZero, trimOutput) => {
        if (args[0] === "symbolic-ref") {
          return { stdout: "", stderr: "spawn EAGAIN", exitCode: 1, execFailed: true };
        }
        return origSymRunGit(cwd, args, allowNonZero, trimOutput);
      };
      try {
        await expect(worktrees.inspectAndRevertDirtyWorktree(branchWtDir)).rejects.toThrow(
          /Refusing to revert non-detached/,
        );
        expect(readFileSync(join(branchWtDir, "a.txt"), "utf8")).toBe("keep-me-dirty\n");
      } finally {
        (worktrees as unknown as { runGit: typeof origSymRunGit }).runGit = origSymRunGit;
      }
    }

    // Legacy symlink HEAD pointing to refs/heads/<branch> (whose contents are a raw 40-char SHA)
    // MUST NOT be misclassified as detached HEAD by the zero-spawn fast path!
    const { repoPath: symRepo } = createTempRepo();
    const symWtDir = join(makeTempDir("anyprojects-symlink-head-wt-"), "wt");
    runGitSync(["-C", symRepo, "worktree", "add", "-b", "feat-sym", symWtDir, "HEAD"]);
    const symGitDir = runGitSync(["-C", symWtDir, "rev-parse", "--git-dir"]).trim();
    const symHeadPath = join(symGitDir, "HEAD");
    unlinkSync(symHeadPath);
    symlinkSync("../../refs/heads/feat-sym", symHeadPath);
    writeFileSync(join(symWtDir, "README.md"), "keep-symlink-head-edit\n", "utf8");
    writeFileSync(join(symWtDir, "untracked.txt"), "keep-untracked\n", "utf8");
    const symWorktrees = new GitWorktreeService();
    await expect(symWorktrees.inspectAndRevertDirtyWorktree(symWtDir)).rejects.toThrow(
      /Refusing to revert non-detached/,
    );
    expect(readFileSync(join(symWtDir, "README.md"), "utf8")).toBe("keep-symlink-head-edit\n");
    expect(readFileSync(join(symWtDir, "untracked.txt"), "utf8")).toBe("keep-untracked\n");

    // Staged modifications to tracked files AND staged newly created files in a detached
    // coordinator-ro worktree MUST both be reverted (`git reset --hard HEAD && git clean -fd`),
    // and failed reverts (e.g. non-zero reset) MUST report reverted: false!
    const detachedWtDir = join(makeTempDir("anyprojects-staged-revert-wt-"), "wt");
    runGitSync(["-C", symRepo, "worktree", "add", "--detach", detachedWtDir, "HEAD"]);
    const originalShared = readFileSync(join(detachedWtDir, "shared.txt"), "utf8");
    writeFileSync(join(detachedWtDir, "shared.txt"), "staged-tamper\n", "utf8");
    writeFileSync(join(detachedWtDir, "staged-new.txt"), "staged-new-file\n", "utf8");
    writeFileSync(join(detachedWtDir, "untracked-new.txt"), "untracked-file\n", "utf8");
    runGitSync(["-C", detachedWtDir, "add", "shared.txt", "staged-new.txt"]);
    const stagedRevert = await symWorktrees.inspectAndRevertDirtyWorktree(detachedWtDir);
    expect(stagedRevert.dirty).toBe(true);
    expect(stagedRevert.reverted).toBe(true);
    expect(readFileSync(join(detachedWtDir, "shared.txt"), "utf8")).toBe(originalShared);
    expect(existsSync(join(detachedWtDir, "staged-new.txt"))).toBe(false);
    expect(existsSync(join(detachedWtDir, "untracked-new.txt"))).toBe(false);
    expect(runGitSync(["-C", detachedWtDir, "status", "--porcelain"]).trim()).toBe("");

    // When git reset fails (e.g. index.lock contention), inspectAndRevertDirtyWorktree reports reverted: false
    writeFileSync(join(detachedWtDir, "shared.txt"), "locked-edit\n", "utf8");
    const origResetRunGit = (
      symWorktrees as unknown as {
        runGit: (
          cwd: string,
          args: readonly string[],
          allowNonZero?: boolean,
          trimOutput?: boolean,
        ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
      }
    ).runGit.bind(symWorktrees);
    (
      symWorktrees as unknown as {
        runGit: (
          cwd: string,
          args: readonly string[],
          allowNonZero?: boolean,
          trimOutput?: boolean,
        ) => Promise<{ stdout: string; stderr: string; exitCode: number; execFailed?: boolean }>;
      }
    ).runGit = async (cwd, args, allowNonZero, trimOutput) => {
      if (args[0] === "reset") {
        return { stdout: "", stderr: "Unable to create index.lock", exitCode: 128 };
      }
      return origResetRunGit(cwd, args, allowNonZero, trimOutput);
    };
    try {
      const failedRevert = await symWorktrees.inspectAndRevertDirtyWorktree(detachedWtDir);
      expect(failedRevert.dirty).toBe(true);
      expect(failedRevert.reverted).toBe(false);
    } finally {
      (symWorktrees as unknown as { runGit: typeof origResetRunGit }).runGit = origResetRunGit;
    }

    // inspectAndRevertDirtyWorktree serializes on the physical repo Semaphore(1) alongside other git ops
    const sharedPool = new RepoSemaphorePool();
    const serializedWorktrees = new GitWorktreeService({ semaphores: sharedPool });
    const repoLockKey = runGitSync([
      "-C",
      symRepo,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ]).trim();
    const order: string[] = [];
    let releaseRepoLock!: () => void;
    const holdLock = sharedPool.runExclusive(repoLockKey, async () => {
      order.push("lock-acquired");
      await new Promise<void>((resolve) => {
        releaseRepoLock = resolve;
      });
      order.push("lock-released");
    });
    const waitRevert = serializedWorktrees
      .inspectAndRevertDirtyWorktree(detachedWtDir)
      .then((r) => {
        order.push("revert-finished");
        return r;
      });
    await new Promise((r) => setTimeout(r, 25));
    expect(order).toEqual(["lock-acquired"]);
    releaseRepoLock();
    await holdLock;
    const serializedRes = await waitRevert;
    expect(serializedRes.reverted).toBe(true);
    expect(order).toEqual(["lock-acquired", "lock-released", "revert-finished"]);

    // 2. filterUnchangedStagedSetupArtifactPaths falls back to chunked ls-files when full scan fails
    const oid = "a".repeat(40);
    const records = Array.from({ length: 1_500 }, (_, idx) => ({
      path: `packages/very-long-setup-artifact-directory-name-${String(idx).padStart(4, "0")}/artifact-file-${idx}.js`,
      mode: "100644",
      gitOid: oid,
    }));
    const calls: string[][] = [];
    const unchanged = await filterUnchangedStagedSetupArtifactPaths(
      "/tmp/fake-wt",
      records,
      async (args) => {
        calls.push([...args]);
        if (args[0] === "ls-files") {
          throw new Error("stdout maxBuffer length exceeded");
        }
        const sepIdx = args.indexOf("--");
        const chunkPaths = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
        const stdout = chunkPaths.map((p) => `100644 ${oid} 0\t${p}`).join("\0");
        return { stdout: `${stdout}\0`, stderr: "", exitCode: 0 };
      },
      undefined,
      null,
      { preferSingleFullIndexScan: true },
    );
    expect(calls[0]).toEqual(["ls-files", "-s", "-z"]);
    expect(calls.length).toBeGreaterThan(2);
    expect(unchanged).toHaveLength(records.length);
  });
});

it("管理下の未登録残骸だけを撤去する", async () => {
  const { repoPath } = createTempRepo();
  const root = makeTempDir("ap-clean-");
  const project = join(root, "p");
  mkdirSync(project);
  const service = new GitWorktreeService();
  const remove = (worktreePath: string, idle = true, checkpointSafe = true) =>
    service.removeWorktree({
      repoPath,
      worktreePath,
      cleanup: { checkpointSafe, root, projectId: "p", isIdle: () => idle },
    });
  const target = join(project, "worker");
  mkdirSync(target);
  writeFileSync(join(target, "build"), "content");
  const link = join(project, "link");
  symlinkSync(target, link);
  const outside = makeTempDir("ap-outside-");
  for (const path of [link, outside, project, repoPath]) {
    await expect(remove(path)).rejects.toThrow();
    expect(existsSync(path)).toBe(true);
  }
  await expect(remove(target, true, false)).rejects.toThrow();
  await expect(remove(target, false)).rejects.toThrow();
  const nested = join(project, "nested");
  mkdirSync(join(nested, ".git"), { recursive: true });
  await expect(remove(nested)).rejects.toThrow();
  const live = join(project, "live");
  runGitSync(["-C", repoPath, "worktree", "add", "--detach", live]);
  runGitSync(["-C", repoPath, "worktree", "lock", live]);
  await expect(remove(live)).rejects.toThrow();
  expect(existsSync(live)).toBe(true);
  await remove(target);
  expect(existsSync(target)).toBe(false);
});

it("削除再試行先を再利用した別リポジトリの Worktree と所有元不明の .git を保護する", async () => {
  const { repoPath } = createTempRepo();
  const other = createTempRepo();
  const root = makeTempDir("ap-retry-");
  const worktreePath = join(root, "p", "worker");
  runGitSync(["-C", other.repoPath, "worktree", "add", "--detach", worktreePath]);
  const draft = join(worktreePath, "shared.txt");
  writeFileSync(draft, "uncommitted");
  const service = new GitWorktreeService();
  const retry = () =>
    service.removeWorktree({
      repoPath,
      worktreePath,
      force: true,
      cleanup: { root, projectId: "p", checkpointSafe: true, isIdle: () => true },
    });
  await expect(retry()).rejects.toThrow();
  expect(readFileSync(draft, "utf8")).toBe("uncommitted");
  writeFileSync(join(worktreePath, ".git"), "gitdir: missing");
  await expect(retry()).rejects.toThrow();
  expect(readFileSync(draft, "utf8")).toBe("uncommitted");
});
