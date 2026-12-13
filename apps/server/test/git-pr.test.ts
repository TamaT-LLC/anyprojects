import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CommandRunner,
  createIsolatedGitEnv,
  defaultExecFileRunner,
  GitHubPrService,
  GitWorktreeService,
  parseGitHubRepoTarget,
  parsePullRequestUrl,
  RepoSemaphorePool,
  resolvePhysicalRepoLockKey,
  SETUP_ARTIFACTS_MARKER,
} from "../src/git/index.js";

function runGitSync(args: readonly string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    env: createIsolatedGitEnv(),
  });
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface RecordedCall {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
}

describe("GitHubPrService", () => {
  it("parses PR URLs cleanly from gh output and rejects malformed output", () => {
    expect(parsePullRequestUrl("https://github.com/TamaT-LLC/anyprojects/pull/42\n")).toBe(
      "https://github.com/TamaT-LLC/anyprojects/pull/42",
    );
    expect(
      parsePullRequestUrl(
        "Creating pull request for ap/feat-1 into main in TamaT-LLC/anyprojects\n\nhttps://github.com/TamaT-LLC/anyprojects/pull/108",
      ),
    ).toBe("https://github.com/TamaT-LLC/anyprojects/pull/108");
    expect(() => parsePullRequestUrl("no url here")).toThrow(/Failed to parse PR URL/);
  });

  it("commits dirty changes, pushes branch, and invokes gh pr create strictly via execFile argv with draft flag", async () => {
    const calls: RecordedCall[] = [];
    const runner: CommandRunner = async (file, args, options) => {
      calls.push({ file, args: [...args], cwd: options.cwd });
      if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
        return { stdout: "true", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
        return { stdout: "ap/diff-viewer-abcd1234", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "status") {
        return { stdout: " M src/app.ts\0?? src/new.ts\0", stderr: "", exitCode: 0 };
      }
      if (file === "git" && (args[0] === "add" || args[0] === "commit" || args[0] === "push")) {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (file === "gh" && args[0] === "pr" && args[1] === "create") {
        return {
          stdout: "https://github.com/TamaT-LLC/anyprojects/pull/99",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    };

    const service = new GitHubPrService({ runner, now: () => 1_700_000_000_000 });
    const titleWithShellChars = 'feat: add $(whoami) & "diff" `viewer`';
    const bodyWithShellChars = "Summary:\n- handles `backticks` and $VARS safely";

    const result = await service.createPullRequest({
      threadId: "thread-1",
      repoId: "repo-1",
      worktreePath: "/tmp/wt-1",
      baseBranch: "main",
      title: titleWithShellChars,
      body: bodyWithShellChars,
      draft: true,
      autoCommitMessage: "wip: worker checkpoint commit",
    });

    expect(result).toEqual({
      threadId: "thread-1",
      repoId: "repo-1",
      prUrl: "https://github.com/TamaT-LLC/anyprojects/pull/99",
      branchName: "ap/diff-viewer-abcd1234",
      baseBranch: "main",
      title: titleWithShellChars,
      committed: true,
      createdAt: 1_700_000_000_000,
    });

    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ["git", "config", "--get", "branch.main.remote"],
      ["git", "remote", "get-url", "origin"],
      ["git", "rev-parse", "--is-inside-work-tree"],
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      [
        "git",
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignore-submodules=none",
      ],
      ["git", "add", "-A"],
      ["git", "commit", "-m", "wip: worker checkpoint commit"],
      ["git", "config", "--get", "branch.ap/diff-viewer-abcd1234.remote"],
      [
        "git",
        "push",
        "-u",
        "origin",
        "refs/heads/ap/diff-viewer-abcd1234:refs/heads/ap/diff-viewer-abcd1234",
      ],
      [
        "gh",
        "pr",
        "create",
        "--base",
        "main",
        "--head",
        "ap/diff-viewer-abcd1234",
        "--title",
        titleWithShellChars,
        "--body",
        bodyWithShellChars,
        "--draft",
      ],
    ]);
  });

  it("skips git add/commit when worktree is clean and omits --draft when draft is false", async () => {
    const calls: RecordedCall[] = [];
    const runner: CommandRunner = async (file, args, options) => {
      calls.push({ file, args: [...args], cwd: options.cwd });
      if (file === "git" && args[1] === "--is-inside-work-tree") {
        return { stdout: "true", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[1] === "--abbrev-ref") {
        return { stdout: "ap/clean-branch-1122", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "status") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (file === "git" && args[0] === "push") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (file === "gh" && args[0] === "pr") {
        return {
          stdout: "https://github.com/TamaT-LLC/anyprojects/pull/100",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };

    const service = new GitHubPrService({ runner, now: () => 42 });
    const res = await service.createPullRequest({
      threadId: "thread-2",
      repoId: "repo-1",
      worktreePath: "/tmp/wt-2",
      baseBranch: "main",
      title: "Clean PR",
      body: "Ready for review",
    });

    expect(res.committed).toBe(false);
    expect(res.prUrl).toBe("https://github.com/TamaT-LLC/anyprojects/pull/100");
    expect(calls.some((c) => c.args[0] === "commit")).toBe(false);
    const ghCall = calls.find((c) => c.file === "gh");
    expect(ghCall?.args).not.toContain("--draft");
  });

  it("rejects detached HEAD, same base/head branch, flag-like branch names, dirty tree with requireClean, and gh failures", async () => {
    const makeService = (overrides: {
      branch?: string;
      status?: string;
      ghExit?: number;
      ghStderr?: string;
    }) => {
      const runner: CommandRunner = async (file, args) => {
        if (file === "git" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[1] === "--abbrev-ref") {
          return { stdout: overrides.branch ?? "ap/task-1", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: overrides.status ?? "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh") {
          return {
            stdout: "",
            stderr: overrides.ghStderr ?? "gh auth required",
            exitCode: overrides.ghExit ?? 1,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      };
      return new GitHubPrService({ runner });
    };

    // Detached HEAD
    await expect(
      makeService({ branch: "HEAD" }).createPullRequest({
        threadId: "t1",
        repoId: "r1",
        worktreePath: "/tmp/wt",
        baseBranch: "main",
        title: "Test",
        body: "",
      }),
    ).rejects.toThrow(/detached HEAD/);

    // Head branch equals baseBranch
    await expect(
      makeService({ branch: "main" }).createPullRequest({
        threadId: "t1",
        repoId: "r1",
        worktreePath: "/tmp/wt",
        baseBranch: "main",
        title: "Test",
        body: "",
      }),
    ).rejects.toThrow(/must differ from base branch/);

    // Flag-like baseBranch rejected
    await expect(
      makeService({}).createPullRequest({
        threadId: "t1",
        repoId: "r1",
        worktreePath: "/tmp/wt",
        baseBranch: "--exec=evil",
        title: "Test",
        body: "",
      }),
    ).rejects.toThrow(/must not start with "-"/);

    // Dirty tree with requireClean
    await expect(
      makeService({ status: " M dirty.ts" }).createPullRequest({
        threadId: "t1",
        repoId: "r1",
        worktreePath: "/tmp/wt",
        baseBranch: "main",
        title: "Test",
        body: "",
        requireClean: true,
      }),
    ).rejects.toThrow(/uncommitted changes/);

    // gh failure propagates error detail
    await expect(
      makeService({ ghExit: 1, ghStderr: "not logged into any GitHub hosts" }).createPullRequest({
        threadId: "t1",
        repoId: "r1",
        worktreePath: "/tmp/wt",
        baseBranch: "main",
        title: "Test",
        body: "",
      }),
    ).rejects.toThrow(/not logged into any GitHub hosts/);
  });

  it("commits and pushes a real worker worktree to a local bare remote before invoking gh", async () => {
    const bareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-remote-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-repo-"));
    const worktreesRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-wt-"));
    tempDirs.push(bareRemote, repoPath, worktreesRoot);

    runGitSync(["init", "--bare", bareRemote]);
    runGitSync(["init", "-b", "main", repoPath]);
    const emptyExcludesDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-empty-excludes-"));
    tempDirs.push(emptyExcludesDir);
    const emptyExcludesFile = join(emptyExcludesDir, "excludes");
    writeFileSync(emptyExcludesFile, "", "utf8");
    runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);
    runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# test\n");
    runGitSync(["-C", repoPath, "add", "."]);
    runGitSync(["-C", repoPath, "commit", "-m", "initial"]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", bareRemote]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "main"]);

    const wtService = new GitWorktreeService();
    const wt = await wtService.createWorktree({
      repoPath,
      repoId: "repo-1",
      worktreesRoot,
      projectId: "proj-1",
      threadId: "thread-pr-real",
      slug: "real-push",
      baseBranch: "main",
    });

    writeFileSync(join(wt.worktreePath, "feature.txt"), "new feature content\n");

    const ghInvocations: string[][] = [];
    const hybridRunner: CommandRunner = async (file, args, options) => {
      if (file === "gh") {
        ghInvocations.push([...args]);
        return {
          stdout: "https://github.com/TamaT-LLC/anyprojects/pull/777\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return defaultExecFileRunner(file, args, options);
    };

    const prService = new GitHubPrService({ runner: hybridRunner, now: () => 12345 });
    const pr = await prService.createPullRequest({
      threadId: "thread-pr-real",
      repoId: "repo-1",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      title: "Add real feature",
      body: "Body text",
    });

    expect(pr.committed).toBe(true);
    expect(pr.prUrl).toBe("https://github.com/TamaT-LLC/anyprojects/pull/777");
    expect(pr.branchName).toBe(wt.branchName);
    expect(ghInvocations).toEqual([
      [
        "pr",
        "create",
        "--base",
        "main",
        "--head",
        wt.branchName,
        "--title",
        "Add real feature",
        "--body",
        "Body text",
      ],
    ]);

    // Confirm branch was actually pushed to bare remote
    const remoteRef = runGitSync([
      "-C",
      bareRemote,
      "rev-parse",
      `refs/heads/${wt.branchName}`,
    ]).trim();
    expect(remoteRef.length).toBeGreaterThanOrEqual(40);
  });

  it("excludes setup artifacts from PR commits and validates head repository + errors in findOpenPullRequest", async () => {
    // 1. Setup artifact exclusion (F3)
    const bareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-remote-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-repo-"));
    const worktreesRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-wt-"));
    tempDirs.push(bareRemote, repoPath, worktreesRoot);

    runGitSync(["init", "--bare", bareRemote]);
    runGitSync(["init", "-b", "main", repoPath]);
    runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# test\n");
    writeFileSync(join(repoPath, ".env.example"), "SECRET=placeholder\n");
    runGitSync(["-C", repoPath, "add", "."]);
    runGitSync(["-C", repoPath, "commit", "-m", "initial"]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", bareRemote]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "main"]);
    const emptyExcludesDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-empty-excludes-"));
    tempDirs.push(emptyExcludesDir);
    const emptyExcludesFile = join(emptyExcludesDir, "excludes");
    writeFileSync(emptyExcludesFile, "", "utf8");
    runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);

    const wtService = new GitWorktreeService();
    const wt = await wtService.createWorktree({
      repoPath,
      repoId: "repo-sec",
      worktreesRoot,
      projectId: "proj-sec",
      threadId: "th-pr-sec",
      slug: "sec-push",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? 'copy "%ANYPROJECTS_REPO_ROOT%\\.env.example" "%ANYPROJECTS_WORKTREE_PATH%\\.env"'
          : 'cp "$ANYPROJECTS_REPO_ROOT/.env.example" "$ANYPROJECTS_WORKTREE_PATH/.env"',
    });
    expect(wt.setupExitCode).toBe(0);
    expect(existsSync(join(wt.worktreePath, ".env"))).toBe(true);
    writeFileSync(join(wt.worktreePath, "real-change.ts"), "export const ok = true;\n");

    const prService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "gh" && args[0] === "pr" && args[1] === "create") {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects/pull/888",
            stderr: "",
            exitCode: 0,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
      now: () => 5000,
    });
    const pr = await prService.createPullRequest({
      threadId: "th-pr-sec",
      repoId: "repo-sec",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      title: "Secure PR",
      body: "No env",
    });
    expect(pr.committed).toBe(true);
    const pushedTree = runGitSync([
      "-C",
      bareRemote,
      "ls-tree",
      "-r",
      "--name-only",
      `refs/heads/${wt.branchName}`,
    ]);
    const pushedFiles = pushedTree.trim().split(/\r?\n/);
    expect(pushedFiles).toContain("real-change.ts");
    expect(pushedFiles).not.toContain(".env");

    // 2. findOpenPullRequest (F4 & F5)
    let mode: "fork-plus-origin" | "empty" | "gh-error" | "bad-json" = "fork-plus-origin";
    const lookupService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:TamaT-LLC/anyprojects.git", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          if (mode === "gh-error") {
            return { stdout: "", stderr: "network failure", exitCode: 1 };
          }
          if (mode === "bad-json") {
            return { stdout: "{not-json", stderr: "", exitCode: 0 };
          }
          if (mode === "empty") {
            return { stdout: "[]", stderr: "", exitCode: 0 };
          }
          return {
            stdout: JSON.stringify([
              {
                url: "https://github.com/TamaT-LLC/anyprojects/pull/991",
                headRepository: { name: "anyprojects" },
                headRepositoryOwner: { login: "someone-else-fork" },
              },
              {
                url: "https://github.com/TamaT-LLC/anyprojects/pull/992",
                headRepository: { name: "anyprojects" },
                headRepositoryOwner: { login: "tamat-llc" },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      lookupService.findOpenPullRequest({
        repoId: "repo-lookup",
        worktreePath: "/tmp/wt-lookup",
        baseBranch: "main",
        branchName: "ap/feat-1",
      }),
    ).resolves.toBe("https://github.com/TamaT-LLC/anyprojects/pull/992");

    mode = "empty";
    await expect(
      lookupService.findOpenPullRequest({
        repoId: "repo-lookup",
        worktreePath: "/tmp/wt-lookup",
        baseBranch: "main",
        branchName: "ap/feat-1",
      }),
    ).resolves.toBeNull();

    mode = "gh-error";
    await expect(
      lookupService.findOpenPullRequest({
        repoId: "repo-lookup",
        worktreePath: "/tmp/wt-lookup",
        baseBranch: "main",
        branchName: "ap/feat-1",
      }),
    ).rejects.toThrow(/gh pr list failed/);

    mode = "bad-json";
    await expect(
      lookupService.findOpenPullRequest({
        repoId: "repo-lookup",
        worktreePath: "/tmp/wt-lookup",
        baseBranch: "main",
        branchName: "ap/feat-1",
      }),
    ).rejects.toThrow(/JSON/);
  });

  it("prefers push remote URL, requires resolvable repo slug, and supports syncAndPushBranch with AbortSignal", async () => {
    const pushUrlCalls: string[][] = [];
    const pushPrService = new GitHubPrService({
      runner: async (file, args) => {
        pushUrlCalls.push([file, ...args]);
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "git@github.com:PushOrg/PushRepo.git", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:FetchOrg/FetchRepo.git", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          const repoIdx = args.indexOf("--repo");
          expect(repoIdx).toBeGreaterThan(-1);
          expect(args[repoIdx + 1]).toBe("github.com/fetchorg/fetchrepo");
          return {
            stdout: JSON.stringify([
              {
                url: "https://github.com/FetchOrg/FetchRepo/pull/10",
                headRepository: { name: "FetchRepo" },
                headRepositoryOwner: { login: "FetchOrg" },
              },
              {
                url: "https://github.com/FetchOrg/FetchRepo/pull/20",
                headRepository: { name: "PushRepo" },
                headRepositoryOwner: { login: "pushorg" },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      pushUrlCalls
        ? pushPrService.findOpenPullRequest({
            repoId: "repo-push-url",
            worktreePath: "/tmp/wt-push-url",
            baseBranch: "main",
            branchName: "ap/feat-push",
          })
        : Promise.resolve(null),
    ).resolves.toBe("https://github.com/FetchOrg/FetchRepo/pull/20");
    expect(pushUrlCalls.some((c) => c.includes("--push"))).toBe(true);

    const noSlugService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "/local/bare/repo.git", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "gh should not be called", exitCode: 1 };
      },
    });
    await expect(
      noSlugService.findOpenPullRequest({
        repoId: "repo-no-slug",
        worktreePath: "/tmp/wt-no-slug",
        baseBranch: "main",
        branchName: "ap/feat-no-slug",
      }),
    ).rejects.toThrow(/Cannot determine GitHub repository slug/);

    const abortController = new AbortController();
    abortController.abort();
    await expect(
      pushPrService.syncAndPushBranch({
        repoId: "repo-abort",
        worktreePath: "/tmp/wt-abort",
        baseBranch: "main",
        signal: abortController.signal,
      }),
    ).rejects.toThrow(/aborted/);

    const bareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-sync-remote-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-sync-repo-"));
    const worktreesRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-sync-wt-"));
    tempDirs.push(bareRemote, repoPath, worktreesRoot);
    runGitSync(["init", "--bare", bareRemote]);
    runGitSync(["init", "-b", "main", repoPath]);
    runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# sync\n");
    runGitSync(["-C", repoPath, "add", "."]);
    runGitSync(["-C", repoPath, "commit", "-m", "init"]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", bareRemote]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "main"]);
    const emptyExcludesDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-empty-excludes-"));
    tempDirs.push(emptyExcludesDir);
    const emptyExcludesFile = join(emptyExcludesDir, "excludes");
    writeFileSync(emptyExcludesFile, "", "utf8");
    runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);

    const wtService = new GitWorktreeService();
    const wtSync = await wtService.createWorktree({
      repoPath,
      repoId: "repo-sync",
      worktreesRoot,
      projectId: "proj-sync",
      threadId: "th-sync",
      slug: "sync-branch",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo SECRET=1>.env" : 'printf "SECRET=1\\n" > .env',
    });
    expect(existsSync(join(wtSync.worktreePath, ".env"))).toBe(true);
    // Corrupt setup artifacts marker -> syncAndPushBranch MUST throw instead of committing `.env`
    const dotGitLine = readFileSync(join(wtSync.worktreePath, ".git"), "utf8").trim();
    const rawGitDir = dotGitLine.slice("gitdir:".length).trim();
    const resolvedGitDir = isAbsolute(rawGitDir)
      ? rawGitDir
      : resolve(wtSync.worktreePath, rawGitDir);
    const validMarker = readFileSync(join(resolvedGitDir, SETUP_ARTIFACTS_MARKER), "utf8");
    writeFileSync(join(resolvedGitDir, SETUP_ARTIFACTS_MARKER), "{corrupt-json", "utf8");
    const realPrService = new GitHubPrService();
    await expect(
      realPrService.syncAndPushBranch({
        repoId: "repo-sync",
        worktreePath: wtSync.worktreePath,
        baseBranch: "main",
        branchName: wtSync.branchName,
        autoCommitMessage: "Should abort on corrupt marker",
      }),
    ).rejects.toThrow(/Failed to parse setup artifacts marker/);
    expect(runGitSync(["-C", wtSync.worktreePath, "diff", "--cached", "--name-only"]).trim()).toBe(
      "",
    );

    // Restore valid marker and commit real follow-up change cleanly without `.env`
    writeFileSync(join(resolvedGitDir, SETUP_ARTIFACTS_MARKER), validMarker, "utf8");
    writeFileSync(join(wtSync.worktreePath, "follow-up.txt"), "winner refinement\n");
    const synced = await realPrService.syncAndPushBranch({
      repoId: "repo-sync",
      worktreePath: wtSync.worktreePath,
      baseBranch: "main",
      branchName: wtSync.branchName,
      autoCommitMessage: "Sync winner refinements",
    });
    expect(synced.committed).toBe(true);
    const syncedFiles = runGitSync([
      "-C",
      bareRemote,
      "ls-tree",
      "-r",
      "--name-only",
      `refs/heads/${wtSync.branchName}`,
    ]);
    expect(syncedFiles).toContain("follow-up.txt");
    expect(syncedFiles).not.toContain(".env");
  });

  it("distinguishes timeout executionError from diff exit code 1, cleans setup artifacts on abort, and aligns create/find --repo slug", async () => {
    // 1. createIsolatedGitEnv strips GIT_CONFIG* overrides while preserving identity/auth vars
    const isolated = createIsolatedGitEnv({
      PATH: process.env.PATH,
      GIT_CONFIG: "/tmp/malicious-gitconfig",
      GIT_CONFIG_PARAMETERS: "'core.worktree=/tmp/wrong'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.worktree",
      GIT_CONFIG_VALUE_0: "/tmp/wrong",
      GIT_AUTHOR_NAME: "Keep Author",
      GH_TOKEN: "keep-token",
    });
    expect(isolated.GIT_CONFIG).toBeUndefined();
    expect(isolated.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(isolated.GIT_CONFIG_COUNT).toBeUndefined();
    expect(isolated.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(isolated.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(isolated.GIT_AUTHOR_NAME).toBe("Keep Author");
    expect(isolated.GH_TOKEN).toBe("keep-token");

    // 2. Execution timeout on `git diff --cached --quiet` must NOT be treated as exitCode 1 (staged diff present)
    const bareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-timeout-remote-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-timeout-repo-"));
    const worktreesRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-timeout-wt-"));
    tempDirs.push(bareRemote, repoPath, worktreesRoot);
    runGitSync(["init", "--bare", bareRemote]);
    runGitSync(["init", "-b", "main", repoPath]);
    runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# base\n");
    runGitSync(["-C", repoPath, "add", "."]);
    runGitSync(["-C", repoPath, "commit", "-m", "init"]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", bareRemote]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "main"]);
    const emptyExcludesDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-empty-excludes-"));
    tempDirs.push(emptyExcludesDir);
    const emptyExcludesFile = join(emptyExcludesDir, "excludes");
    writeFileSync(emptyExcludesFile, "", "utf8");
    runGitSync(["-C", repoPath, "config", "core.excludesFile", emptyExcludesFile]);

    const wtService = new GitWorktreeService();
    const wt = await wtService.createWorktree({
      repoPath,
      repoId: "repo-timeout-diff",
      worktreesRoot,
      projectId: "proj-timeout-diff",
      threadId: "th-timeout-diff",
      slug: "timeout-diff",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo SECRET=1>.env" : 'printf "SECRET=1\\n" > .env',
    });
    writeFileSync(join(wt.worktreePath, "real-change.txt"), "changed\n");

    const timeoutDiffService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "diff" && args[1] === "--cached") {
          return {
            stdout: "",
            stderr: "git timed out after 100ms",
            exitCode: 124,
            executionError: true,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    await expect(
      timeoutDiffService.syncAndPushBranch({
        repoId: "repo-timeout-diff",
        worktreePath: wt.worktreePath,
        baseBranch: "main",
        branchName: wt.branchName,
        autoCommitMessage: "Should not commit on diff execution error",
      }),
    ).rejects.toThrow(/git diff --cached --quiet failed/);

    // Exit code 1 WITH executionError: true MUST reject (proving executionError check triggers rather than exitCode 124),
    // while exit code 1 WITHOUT executionError MUST commit cleanly.
    const exitOneExecErrService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "diff" && args[1] === "--cached") {
          return {
            stdout: "",
            stderr: "spawned git errored with code 1",
            exitCode: 1,
            executionError: true,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    await expect(
      exitOneExecErrService.syncAndPushBranch({
        repoId: "repo-timeout-diff",
        worktreePath: wt.worktreePath,
        baseBranch: "main",
        branchName: wt.branchName,
        autoCommitMessage: "Should reject exit 1 with executionError",
      }),
    ).rejects.toThrow(/git diff --cached --quiet failed/);

    const exitOneDiffService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "diff" && args[1] === "--cached") {
          return {
            stdout: "",
            stderr: "",
            exitCode: 1,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    const committedOnExitOne = await exitOneDiffService.syncAndPushBranch({
      repoId: "repo-timeout-diff",
      worktreePath: wt.worktreePath,
      baseBranch: "main",
      branchName: wt.branchName,
      autoCommitMessage: "Commit real-change on exit code 1 without executionError",
    });
    expect(committedOnExitOne.committed).toBe(true);

    // 3. Aborting right after `git add -A` unstages `.env` without leaving setup artifacts in the real index,
    //    while preserving user-pre-staged changes
    writeFileSync(join(wt.worktreePath, "user-staged.txt"), "pre-staged\n");
    runGitSync(["-C", wt.worktreePath, "add", "user-staged.txt"]);
    const abortCtrl = new AbortController();
    let stagedBeforeAbort: string[] = [];
    const abortAfterAddService = new GitHubPrService({
      runner: async (file, args, options) => {
        const res = await defaultExecFileRunner(file, args, options);
        if (file === "git" && args[0] === "add" && args[1] === "-A") {
          stagedBeforeAbort = runGitSync(["-C", wt.worktreePath, "diff", "--cached", "--name-only"])
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          abortCtrl.abort();
        }
        return res;
      },
    });
    await expect(
      abortAfterAddService.syncAndPushBranch({
        repoId: "repo-timeout-diff",
        worktreePath: wt.worktreePath,
        baseBranch: "main",
        branchName: wt.branchName,
        autoCommitMessage: "Abort mid-stage",
        signal: abortCtrl.signal,
      }),
    ).rejects.toThrow(/abort/i);
    expect(stagedBeforeAbort).toContain(".env");
    const cachedAfterAbort = runGitSync(["-C", wt.worktreePath, "diff", "--cached", "--name-only"])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(cachedAfterAbort).not.toContain(".env");
    expect(cachedAfterAbort).toContain("user-staged.txt");

    // 4. Both `createPullRequest` and `findOpenPullRequest` target identical `--repo` base repository
    const recordedGhArgs: string[][] = [];
    const forkAwareService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "upstream", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "git@github.com:Contributor/anyprojects.git", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return { stdout: "git@github.com:TamaT-LLC/anyprojects.git", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/fork-pr-1", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "api") {
          recordedGhArgs.push([...args]);
          return {
            stdout: JSON.stringify({
              html_url: "https://github.com/TamaT-LLC/anyprojects/pull/501",
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          recordedGhArgs.push([...args]);
          return {
            stdout: JSON.stringify([
              {
                url: "https://github.com/TamaT-LLC/anyprojects/pull/501",
                headRepository: { name: "anyprojects" },
                headRepositoryOwner: { login: "contributor" },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await forkAwareService.createPullRequest({
      threadId: "th-fork-pr",
      repoId: "repo-fork-pr",
      worktreePath: "/tmp/wt-fork-pr",
      baseBranch: "main",
      title: "Fork PR",
      body: "Body",
    });
    await expect(
      forkAwareService.findOpenPullRequest({
        repoId: "repo-fork-pr",
        worktreePath: "/tmp/wt-fork-pr",
        baseBranch: "main",
        branchName: "ap/fork-pr-1",
      }),
    ).resolves.toBe("https://github.com/TamaT-LLC/anyprojects/pull/501");
    expect(recordedGhArgs[0]).toContain("api");
    expect(recordedGhArgs[0]).toContain("--hostname");
    expect(recordedGhArgs[0]?.[recordedGhArgs[0].indexOf("--hostname") + 1]).toBe("github.com");
    expect(recordedGhArgs[0]).toContain("repos/tamat-llc/anyprojects/pulls");
    expect(recordedGhArgs[0]).toContain("head=contributor:ap/fork-pr-1");
    expect(recordedGhArgs[0]).toContain("head_repo=anyprojects");
    expect(recordedGhArgs[1]).toContain("--repo");
    expect(recordedGhArgs[1]?.[recordedGhArgs[1].indexOf("--repo") + 1]).toBe(
      "github.com/tamat-llc/anyprojects",
    );
    expect(recordedGhArgs[1]?.[recordedGhArgs[1].indexOf("--head") + 1]).toBe("ap/fork-pr-1");

    // 5. pushUrl executionError must propagate instead of falling back to fetch URL
    const pushErrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return {
            stdout: "",
            stderr: "git remote get-url timed out",
            exitCode: 124,
            executionError: true,
          };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:UpstreamOrg/Repo.git", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      pushErrService.findOpenPullRequest({
        repoId: "repo-push-err",
        worktreePath: "/tmp/wt-push-err",
        baseBranch: "main",
        branchName: "ap/feat-err",
      }),
    ).rejects.toThrow(/git remote get-url --push/);

    // 6. GitHub Enterprise host uses HOST/OWNER/REPO, base remote executionError propagates instead of falling back to origin,
    //    and status.showUntrackedFiles=no does not suppress auto-commit of untracked winner files.
    const enterpriseGhArgs: string[][] = [];
    const enterpriseService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "upstream", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "https://git.example.com/team/repo.git", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return { stdout: "https://git.example.com/upstream/repo.git", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          enterpriseGhArgs.push([...args]);
          return {
            stdout: JSON.stringify([
              {
                url: "https://git.example.com/upstream/repo/pull/42",
                headRepository: { name: "repo" },
                headRepositoryOwner: { login: "team" },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      enterpriseService.findOpenPullRequest({
        repoId: "repo-ghe",
        worktreePath: "/tmp/wt-ghe",
        baseBranch: "main",
        branchName: "ap/ghe-1",
      }),
    ).resolves.toBe("https://git.example.com/upstream/repo/pull/42");
    expect(enterpriseGhArgs[0]?.[enterpriseGhArgs[0].indexOf("--repo") + 1]).toBe(
      "git.example.com/upstream/repo",
    );

    const baseErrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "upstream", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "https://github.com/fork/repo.git", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return {
            stdout: "",
            stderr: "upstream lookup timed out",
            exitCode: 124,
            executionError: true,
          };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "origin"
        ) {
          return { stdout: "https://github.com/fork/repo.git", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      baseErrService.findOpenPullRequest({
        repoId: "repo-base-err",
        worktreePath: "/tmp/wt-base-err",
        baseBranch: "main",
        branchName: "ap/base-err",
      }),
    ).rejects.toThrow(/git remote get-url upstream/);

    // Real git test for status.showUntrackedFiles=no
    const untrackedBareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-untracked-remote-"));
    const untrackedRepoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-untracked-repo-"));
    const untrackedWtRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-untracked-wt-"));
    tempDirs.push(untrackedBareRemote, untrackedRepoPath, untrackedWtRoot);
    runGitSync(["init", "--bare", untrackedBareRemote]);
    runGitSync(["init", "-b", "main", untrackedRepoPath]);
    runGitSync(["-C", untrackedRepoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", untrackedRepoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(untrackedRepoPath, "README.md"), "# base\n");
    runGitSync(["-C", untrackedRepoPath, "add", "."]);
    runGitSync(["-C", untrackedRepoPath, "commit", "-m", "init"]);
    runGitSync(["-C", untrackedRepoPath, "remote", "add", "origin", untrackedBareRemote]);
    runGitSync(["-C", untrackedRepoPath, "push", "-u", "origin", "main"]);
    const untrackedWt = await new GitWorktreeService().createWorktree({
      repoPath: untrackedRepoPath,
      repoId: "repo-untracked-no",
      worktreesRoot: untrackedWtRoot,
      projectId: "proj-untracked-no",
      threadId: "th-untracked-no",
      slug: "show-untracked-no",
      baseBranch: "main",
    });
    runGitSync(["-C", untrackedWt.worktreePath, "config", "status.showUntrackedFiles", "no"]);
    writeFileSync(
      join(untrackedWt.worktreePath, "new-only.txt"),
      "untracked winner file\n",
      "utf8",
    );
    const untrackedPrService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "create") {
          return {
            stdout: "https://github.com/tamat-llc/anyprojects/pull/999",
            stderr: "",
            exitCode: 0,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    const untrackedSyncRes = await untrackedPrService.syncAndPushBranch({
      repoId: "repo-untracked-no",
      worktreePath: untrackedWt.worktreePath,
      baseBranch: "main",
      branchName: untrackedWt.branchName,
      autoCommitMessage: "Include untracked files even with status.showUntrackedFiles=no",
    });
    expect(untrackedSyncRes.committed).toBe(true);

    // 7. Pre-aborted signal rejects BEFORE lock resolution, explicit baseRemoteRef resolves upstream over origin,
    //    and findOpenPullRequest paginates via gh api when gh pr list hits 100 entries.
    const preAbortedCtrl = new AbortController();
    preAbortedCtrl.abort(new Error("already aborted"));
    let preAbortedRunnerCalled = false;
    const abortCheckService = new GitHubPrService({
      runner: async () => {
        preAbortedRunnerCalled = true;
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(
      abortCheckService.findOpenPullRequest({
        repoId: "repo-abort-early",
        worktreePath: untrackedWt.worktreePath,
        baseBranch: "main",
        branchName: "ap/aborted",
        signal: preAbortedCtrl.signal,
      }),
    ).rejects.toThrow(/already aborted/);
    expect(preAbortedRunnerCalled).toBe(false);

    const upstreamGhCalls: string[][] = [];
    const baseRemoteRefPrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "remote" && args.length === 1) {
          return { stdout: "origin\nupstream\n", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "https://github.com/fork/repo.git", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return { stdout: "https://github.com/upstream-org/repo.git", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/release-fix", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          upstreamGhCalls.push([...args]);
          const nonMatching = Array.from({ length: 100 }, (_, i) => ({
            url: `https://github.com/upstream-org/repo/pull/${i + 1}`,
            headRepository: { name: "repo" },
            headRepositoryOwner: { login: `other-${i}` },
          }));
          return { stdout: JSON.stringify(nonMatching), stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "api") {
          upstreamGhCalls.push([...args]);
          return {
            stdout: JSON.stringify([
              {
                html_url: "https://github.com/upstream-org/repo/pull/777",
                head: { repo: { full_name: "fork/repo" } },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      baseRemoteRefPrService.findOpenPullRequest({
        repoId: "repo-upstream-pr",
        worktreePath: "/tmp/wt-upstream-pr",
        baseBranch: "release",
        baseRemoteRef: "refs/remotes/upstream/release",
        branchName: "ap/release-fix",
      }),
    ).resolves.toBe("https://github.com/upstream-org/repo/pull/777");
    expect(upstreamGhCalls[0]?.[upstreamGhCalls[0].indexOf("--repo") + 1]).toBe(
      "github.com/upstream-org/repo",
    );
    expect(upstreamGhCalls[1]?.[0]).toBe("api");
    expect(upstreamGhCalls[1]?.[1]).toBe("--hostname");
    expect(upstreamGhCalls[1]?.[2]).toBe("github.com");
    expect(upstreamGhCalls[1]?.[3]).toContain("repos/upstream-org/repo/pulls");

    // 8. Org-owned fork creates PR via gh api with head_repo, and unparseable push URL (local mirror)
    //    does NOT fall back to fetch URL.
    const orgGhCalls: string[][] = [];
    const orgForkService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "upstream", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "https://github.com/acme-org/anyprojects.git", stderr: "", exitCode: 0 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/org-fork-1", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "api") {
          orgGhCalls.push([...args]);
          return {
            stdout: JSON.stringify({
              html_url: "https://github.com/TamaT-LLC/anyprojects/pull/888",
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    const orgPr = await orgForkService.createPullRequest({
      threadId: "th-org-fork",
      repoId: "repo-org-fork",
      worktreePath: "/tmp/wt-org-fork",
      baseBranch: "main",
      title: "Org Fork PR",
      body: "Body",
      draft: true,
    });
    expect(orgPr.prUrl).toBe("https://github.com/TamaT-LLC/anyprojects/pull/888");
    expect(orgGhCalls[0]).toContain("repos/tamat-llc/anyprojects/pulls");
    expect(orgGhCalls[0]).toContain("head=acme-org:ap/org-fork-1");
    expect(orgGhCalls[0]).toContain("head_repo=anyprojects");
    expect(orgGhCalls[0]).toContain("draft=true");

    const mirrorPushService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "/tmp/local-mirror.git", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      mirrorPushService.findOpenPullRequest({
        repoId: "repo-mirror-push",
        worktreePath: "/tmp/wt-mirror",
        baseBranch: "main",
        branchName: "ap/mirror-push",
      }),
    ).rejects.toThrow(/Cannot determine GitHub repository slug/);

    // 9. Credentialed unparseable explicit baseRemoteRef MUST NOT leak raw URL in error,
    //    and cross-host findOpenPullRequest MUST reject before calling `gh pr list`.
    const credErrService = new GitHubPrService({
      runner: async (file, args) => {
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "secret-remote"
        ) {
          return {
            stdout: "https://x-access-token:super-secret-token@github.com/legacy.git",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    try {
      await credErrService.findOpenPullRequest({
        repoId: "repo-cred",
        worktreePath: "/tmp/wt-cred",
        baseBranch: "main",
        branchName: "ap/cred-1",
        baseRemoteRef: "refs/remotes/secret-remote/main",
      });
      throw new Error("Expected unparseable remote error");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toContain("secret-remote");
      expect(msg).not.toContain("super-secret-token");
      expect(msg).not.toContain("legacy.git");
    }

    let ghPrListCalledForCrossHost = false;
    const crossHostFindService = new GitHubPrService({
      runner: async (file, args) => {
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return {
            stdout: "https://ghe.example.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          ghPrListCalledForCrossHost = true;
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      crossHostFindService.findOpenPullRequest({
        repoId: "repo-cross-find",
        worktreePath: "/tmp/wt-cross-find",
        baseBranch: "main",
        branchName: "ap/cross-find-1",
        baseRemoteRef: "refs/remotes/upstream/main",
      }),
    ).rejects.toThrow(/Cross-host pull requests are not supported/);
    expect(ghPrListCalledForCrossHost).toBe(false);

    // 10. Cross-host createPullRequest MUST reject BEFORE running git add/commit/push,
    //     and AbortSignal MUST cancel semaphore wait cleanly without blocking on stalled holder.
    const crossCreateCalls: string[] = [];
    const crossCreateService = new GitHubPrService({
      runner: async (file, args) => {
        crossCreateCalls.push(`${file} ${args.join(" ")}`);
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return {
            stdout: "https://ghe.example.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "upstream"
        ) {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected mutation after cross-host error", exitCode: 1 };
      },
    });
    await expect(
      crossCreateService.createPullRequest({
        threadId: "th-cross-create",
        repoId: "repo-cross-create",
        worktreePath: "/tmp/wt-cross-create",
        baseBranch: "main",
        baseRemoteRef: "refs/remotes/upstream/main",
        title: "Cross host create",
        body: "Should fail before commit/push",
        autoCommitMessage: "Should not commit",
      }),
    ).rejects.toThrow(/Cross-host pull requests are not supported/);
    expect(
      crossCreateCalls.some(
        (c) => c.startsWith("git add") || c.startsWith("git commit") || c.startsWith("git push"),
      ),
    ).toBe(false);

    let signalHolderEntered!: () => void;
    const holderEntered = new Promise<void>((resolve) => {
      signalHolderEntered = resolve;
    });
    let releaseHolder!: () => void;
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    const semDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-sem-"));
    tempDirs.push(semDir);
    runGitSync(["init", "-b", "main", semDir]);
    const sharedSemaphores = new RepoSemaphorePool();
    const semKey = await resolvePhysicalRepoLockKey(semDir, "repo-sem-abort");
    const sem = sharedSemaphores.get(semKey);
    const origAcquire = sem.acquire.bind(sem);
    let acquireCalls = 0;
    let signalSecondQueued!: () => void;
    const secondQueued = new Promise<void>((resolve) => {
      signalSecondQueued = resolve;
    });
    sem.acquire = (signal) => {
      acquireCalls += 1;
      const p = origAcquire(signal);
      if (acquireCalls === 2) {
        signalSecondQueued();
      }
      return p;
    };

    const semService = new GitHubPrService({
      semaphores: sharedSemaphores,
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          signalHolderEntered();
          await holderGate;
          return { stdout: "true", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/sem-1", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    const holderPromise = semService.syncAndPushBranch({
      repoId: "repo-sem-abort",
      worktreePath: semDir,
      baseBranch: "main",
    });
    await holderEntered;

    const ac = new AbortController();
    const abortedWaitPromise = semService.syncAndPushBranch({
      repoId: "repo-sem-abort",
      worktreePath: semDir,
      baseBranch: "main",
      signal: ac.signal,
    });
    await secondQueued;
    ac.abort(new Error("caller timed out waiting for repo lock"));
    await expect(abortedWaitPromise).rejects.toThrow(/caller timed out waiting for repo lock/);

    releaseHolder();
    await expect(holderPromise).resolves.toMatchObject({ branchName: "ap/sem-1" });
    await expect(
      semService.syncAndPushBranch({
        repoId: "repo-sem-abort",
        worktreePath: semDir,
        baseBranch: "main",
      }),
    ).resolves.toMatchObject({ branchName: "ap/sem-1" });

    // 11. Run-10 regressions:
    //     - GitHub base + unparseable mirror push rejects createPullRequest BEFORE commit/push
    //     - ssh.github.com:443 normalizes to github.com while distinct GHE hosts remain separate
    //     - Inherited GIT_LITERAL_PATHSPECS=1 cannot defeat setup artifact unstaging on commit
    const sshTarget = parseGitHubRepoTarget(
      "ssh://git@ssh.github.com:443/TamaT-LLC/anyprojects.git",
    );
    expect(sshTarget).toEqual({
      host: "github.com",
      ownerRepo: "tamat-llc/anyprojects",
      repoSpecifier: "github.com/tamat-llc/anyprojects",
    });

    const mirrorCreateCalls: string[] = [];
    const mirrorCreateService = new GitHubPrService({
      runner: async (file, args) => {
        mirrorCreateCalls.push(`${file} ${args.join(" ")}`);
        if (file === "git" && args[0] === "config" && args[1] === "--get") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "/tmp/local-mirror.git", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return {
            stdout: "https://github.com/TamaT-LLC/anyprojects.git",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected mutation after mirror error", exitCode: 1 };
      },
    });
    await expect(
      mirrorCreateService.createPullRequest({
        threadId: "th-mirror-create",
        repoId: "repo-mirror-create",
        worktreePath: "/tmp/wt-mirror-create",
        baseBranch: "main",
        title: "Mirror head create",
        body: "Must stop before commit/push",
        autoCommitMessage: "Should not commit",
      }),
    ).rejects.toThrow(/Cannot determine GitHub repository slug/);
    expect(
      mirrorCreateCalls.some(
        (c) => c.startsWith("git add") || c.startsWith("git commit") || c.startsWith("git push"),
      ),
    ).toBe(false);

    const litDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-lit-env-"));
    tempDirs.push(litDir);
    const litBareRemote = join(litDir, "remote.git");
    const workRepo = join(litDir, "repo");
    runGitSync(["init", "--bare", litBareRemote]);
    runGitSync(["init", "-b", "main", workRepo]);
    runGitSync(["-C", workRepo, "config", "user.name", "PR Test"]);
    runGitSync(["-C", workRepo, "config", "user.email", "pr@test.local"]);
    writeFileSync(join(workRepo, "README.md"), "init\n", "utf8");
    runGitSync(["-C", workRepo, "add", "README.md"]);
    runGitSync(["-C", workRepo, "commit", "-m", "init"]);
    runGitSync(["-C", workRepo, "remote", "add", "origin", litBareRemote]);
    runGitSync(["-C", workRepo, "push", "-u", "origin", "main"]);
    runGitSync(["-C", workRepo, "checkout", "-b", "ap/lit-env-branch"]);
    writeFileSync(join(workRepo, ".env"), "SECRET=exclude\n", "utf8");
    writeFileSync(join(workRepo, "real-change.txt"), "keep me\n", "utf8");
    const dotEnvOid = runGitSync(["-C", workRepo, "hash-object", ".env"]).trim();
    writeFileSync(
      join(workRepo, ".git", SETUP_ARTIFACTS_MARKER),
      JSON.stringify([{ path: ".env", gitOid: dotEnvOid }]),
      "utf8",
    );
    const prevLitEnv = process.env.GIT_LITERAL_PATHSPECS;
    process.env.GIT_LITERAL_PATHSPECS = "1";
    try {
      const realPrSvc = new GitHubPrService();
      const pushed = await realPrSvc.syncAndPushBranch({
        repoId: "repo-lit-env",
        worktreePath: workRepo,
        baseBranch: "main",
        autoCommitMessage: "Commit without .env",
      });
      expect(pushed.committed).toBe(true);
      const treeFiles = runGitSync(["-C", workRepo, "ls-tree", "-r", "--name-only", "HEAD"]);
      expect(treeFiles).toContain("real-change.txt");
      expect(treeFiles).not.toContain(".env");
    } finally {
      if (prevLitEnv === undefined) {
        delete process.env.GIT_LITERAL_PATHSPECS;
      } else {
        process.env.GIT_LITERAL_PATHSPECS = prevLitEnv;
      }
    }

    // 12. Run-11: unstaging large setupArtifacts sets chunks paths by byte/item budget
    const chunkDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-chunk-"));
    tempDirs.push(chunkDir);
    const chunkGitDir = join(chunkDir, ".git");
    runGitSync(["init", "-b", "main", chunkDir]);
    const bigArtifacts = Array.from(
      { length: 220 },
      (_, idx) => `generated/nested/artifact-directory-${idx}/subfile-${"x".repeat(160)}.tmp`,
    );
    writeFileSync(
      join(chunkGitDir, SETUP_ARTIFACTS_MARKER),
      JSON.stringify(
        bigArtifacts.map((p) => ({
          path: p,
          gitOid: "0000000000000000000000000000000000000000",
        })),
      ),
      "utf8",
    );
    const resetChunkCalls: string[][] = [];
    const chunkService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/chunk-branch\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:org/repo.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote") {
          return { stdout: "origin\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: " M changed.ts\0", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "--literal-pathspecs" && args[1] === "ls-files") {
          const dashDashIdx = args.indexOf("--");
          const requestedPaths = dashDashIdx >= 0 ? args.slice(dashDashIdx + 1) : [];
          const stdout = requestedPaths
            .map((p) => `100644 0000000000000000000000000000000000000000 0\t${p}\0`)
            .join("");
          return { stdout, stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "--literal-pathspecs" && args[1] === "reset") {
          resetChunkCalls.push([...args]);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "diff" && args[1] === "--cached") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    const chunkRes = await chunkService.syncAndPushBranch({
      repoId: "repo-chunk",
      worktreePath: chunkDir,
      baseBranch: "main",
      autoCommitMessage: "Chunked unstage test",
    });
    expect(chunkRes.committed).toBe(true);
    expect(resetChunkCalls.length).toBeGreaterThanOrEqual(3);
    const flattenedResetPaths: string[] = [];
    for (const callArgs of resetChunkCalls) {
      const dashDashIdx = callArgs.indexOf("--");
      const chunkPaths = dashDashIdx >= 0 ? callArgs.slice(dashDashIdx + 1) : [];
      flattenedResetPaths.push(...chunkPaths);
      const totalBytes = chunkPaths.reduce((acc, p) => acc + Buffer.byteLength(p, "utf8") + 1, 0);
      expect(totalBytes).toBeLessThanOrEqual(32 * 1024);
      expect(chunkPaths.length).toBeLessThanOrEqual(100);
    }
    expect(flattenedResetPaths).toEqual(bigArtifacts);

    // Byte-budget chunking with < 100 items exceeding 32 KiB must still split into >= 2 chunks
    const longPaths = Array.from(
      { length: 45 },
      (_, idx) => `generated/long-${idx}-${"y".repeat(880)}.tmp`,
    );
    writeFileSync(
      join(chunkGitDir, SETUP_ARTIFACTS_MARKER),
      JSON.stringify(
        longPaths.map((p) => ({
          path: p,
          gitOid: "0000000000000000000000000000000000000000",
        })),
      ),
      "utf8",
    );
    resetChunkCalls.length = 0;
    const byteChunkRes = await chunkService.syncAndPushBranch({
      repoId: "repo-chunk",
      worktreePath: chunkDir,
      baseBranch: "main",
      autoCommitMessage: "Byte budget chunking test",
    });
    expect(byteChunkRes.committed).toBe(true);
    expect(resetChunkCalls.length).toBeGreaterThanOrEqual(2);
    const flattenedLongPaths: string[] = [];
    for (const callArgs of resetChunkCalls) {
      const dashDashIdx = callArgs.indexOf("--");
      const chunkPaths = dashDashIdx >= 0 ? callArgs.slice(dashDashIdx + 1) : [];
      flattenedLongPaths.push(...chunkPaths);
      const totalBytes = chunkPaths.reduce((acc, p) => acc + Buffer.byteLength(p, "utf8") + 1, 0);
      expect(totalBytes).toBeLessThanOrEqual(32 * 1024);
      expect(chunkPaths.length).toBeLessThanOrEqual(100);
    }
    expect(flattenedLongPaths).toEqual(longPaths);

    // 13. Run-12: syncAndPushBranch preserves worker edits to setup-modified tracked files while excluding untouched setup artifacts
    const fpPrDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-fp-"));
    tempDirs.push(fpPrDir);
    const fpPrRemote = join(fpPrDir, "remote.git");
    const fpPrRepo = join(fpPrDir, "repo");
    const fpPrWtRoot = join(fpPrDir, "worktrees");
    runGitSync(["init", "--bare", fpPrRemote]);
    runGitSync(["init", "-b", "main", fpPrRepo]);
    runGitSync(["-C", fpPrRepo, "config", "user.name", "PR Test"]);
    runGitSync(["-C", fpPrRepo, "config", "user.email", "pr@test.local"]);
    writeFileSync(join(fpPrRepo, "config.json"), '{"mode":"repo"}\n', "utf8");
    runGitSync(["-C", fpPrRepo, "add", "config.json"]);
    runGitSync(["-C", fpPrRepo, "commit", "-m", "init config"]);
    runGitSync(["-C", fpPrRepo, "remote", "add", "origin", fpPrRemote]);
    runGitSync(["-C", fpPrRepo, "push", "-u", "origin", "main"]);

    const wtSvcForPr = new GitWorktreeService();
    const createdPrWt = await wtSvcForPr.createWorktree({
      repoPath: fpPrRepo,
      repoId: "repo-fp-pr",
      worktreesRoot: fpPrWtRoot,
      projectId: "proj-fp-pr",
      threadId: "th-fp-pr",
      slug: "fp-pr",
      baseBranch: "main",
      setupScript:
        process.platform === "win32"
          ? 'echo {"mode":"setup"} > config.json && echo SECRET=1 > .env'
          : "printf '{\"mode\":\"setup\"}\\n' > config.json && printf 'SECRET=1\\n' > .env",
    });
    expect(createdPrWt.setupExitCode).toBe(0);
    writeFileSync(join(createdPrWt.worktreePath, "config.json"), '{"mode":"worker-pr"}\n', "utf8");

    const prSvcFp = new GitHubPrService();
    const fpPush = await prSvcFp.syncAndPushBranch({
      repoId: "repo-fp-pr",
      worktreePath: createdPrWt.worktreePath,
      baseBranch: "main",
      autoCommitMessage: "Preserve worker config edits in PR",
    });
    expect(fpPush.committed).toBe(true);
    expect(runGitSync(["-C", createdPrWt.worktreePath, "show", "HEAD:config.json"])).toContain(
      '"worker-pr"',
    );
    expect(
      runGitSync(["-C", createdPrWt.worktreePath, "ls-tree", "-r", "--name-only", "HEAD"]),
    ).not.toContain(".env");

    // 14. Run-13: user-less SSH SCP remote parses cleanly and rejects single-letter Windows drive prefixes
    expect(parseGitHubRepoTarget("github.com:alice/app.git")).toEqual({
      host: "github.com",
      ownerRepo: "alice/app",
      repoSpecifier: "github.com/alice/app",
    });
    expect(parseGitHubRepoTarget("ssh.github.com:Alice/App.git")).toEqual({
      host: "github.com",
      ownerRepo: "alice/app",
      repoSpecifier: "github.com/alice/app",
    });
    expect(parseGitHubRepoTarget("C:foo/bar")).toBeNull();

    // 15. Run-13: cross-repo fork PR allows head branch name equal to base branch (e.g. main -> upstream main), while same-repo rejects
    const forkMainDir = mkdtempSync(join(tmpdir(), "anyprojects-pr-fork-same-branch-"));
    tempDirs.push(forkMainDir);
    const ghCallsForkMain: string[][] = [];
    const forkMainPrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[2] === "branch.main.remote") {
          return { stdout: "upstream\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          const remoteName = args[args.length - 1];
          if (remoteName === "upstream") {
            return { stdout: "github.com:upstream/app.git\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "git@github.com:alice/app.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "main\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh") {
          ghCallsForkMain.push([...args]);
          return {
            stdout: JSON.stringify({ html_url: "https://github.com/upstream/app/pull/77" }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: `unexpected ${file} ${args.join(" ")}`, exitCode: 1 };
      },
    });
    const crossForkMainResult = await forkMainPrService.createPullRequest({
      threadId: "th-fork-main",
      repoId: "repo-fork-main",
      worktreePath: forkMainDir,
      baseBranch: "main",
      branchName: "main",
      title: "Cross-repo main to main",
      body: "Body",
    });
    expect(crossForkMainResult.prUrl).toBe("https://github.com/upstream/app/pull/77");
    expect(ghCallsForkMain[0]).toEqual(
      expect.arrayContaining([
        "api",
        "--hostname",
        "github.com",
        "--method",
        "POST",
        "repos/upstream/app/pulls",
        "base=main",
        "head=alice:main",
        "head_repo=app",
      ]),
    );

    const sameRepoPrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:upstream/app.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "main\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      sameRepoPrService.createPullRequest({
        threadId: "th-same-main",
        repoId: "repo-same-main",
        worktreePath: forkMainDir,
        baseBranch: "main",
        branchName: "main",
        title: "Must fail same repo",
        body: "Body",
      }),
    ).rejects.toThrow(/must differ from base branch/i);

    // 16. Run-14 Finding #11: rejects remote configured with multiple distinct --push URLs
    const multiPushPrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push" &&
          args[3] === "--all"
        ) {
          return {
            stdout: "git@github.com:alice/app.git\ngit@github.com:mirror/app.git\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "https://github.com/upstream/app.git\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      multiPushPrService.createPullRequest({
        threadId: "th-multi-push",
        repoId: "repo-multi-push",
        worktreePath: forkMainDir,
        baseBranch: "main",
        title: "Multi push",
        body: "Body",
      }),
    ).rejects.toThrow(/multiple push URLs/i);

    // 17. Run-14 Finding #12: resolves SSH Host aliases via `ssh -G` to canonical GitHub host for cross-host comparison & API calls
    const sshAliasGhCalls: string[][] = [];
    const sshAliasPrService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[2] === "branch.main.remote") {
          return { stdout: "upstream\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return { stdout: "git@github.com-repo-0:alice/app.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "https://github.com/upstream/app.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "ssh" && args[0] === "-G" && args[2] === "github.com-repo-0") {
          return { stdout: "user git\nhostname github.com\nport 22\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") {
          return { stdout: "true\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "rev-parse" && args[1] === "--abbrev-ref") {
          return { stdout: "ap/ssh-alias-1", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "status") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "push") {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "api") {
          sshAliasGhCalls.push([...args]);
          return {
            stdout: JSON.stringify({ html_url: "https://github.com/upstream/app/pull/88" }),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: `unexpected ${file} ${args.join(" ")}`, exitCode: 1 };
      },
    });
    const sshAliasPr = await sshAliasPrService.createPullRequest({
      threadId: "th-ssh-alias",
      repoId: "repo-ssh-alias",
      worktreePath: forkMainDir,
      baseBranch: "main",
      title: "SSH alias PR",
      body: "Body",
    });
    expect(sshAliasPr.prUrl).toBe("https://github.com/upstream/app/pull/88");
    expect(sshAliasGhCalls[0]).toContain("github.com");

    // 18. Run-14 Finding #13: findOpenPullRequest falls back to merged PR when open returns empty
    const mergedLookupService = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:TamaT-LLC/anyprojects.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          const stateIdx = args.indexOf("--state");
          const stateVal = stateIdx >= 0 ? args[stateIdx + 1] : "";
          if (stateVal === "open") {
            return { stdout: "[]", stderr: "", exitCode: 0 };
          }
          if (stateVal === "merged") {
            return {
              stdout: JSON.stringify([
                {
                  url: "https://github.com/TamaT-LLC/anyprojects/pull/999",
                  headRepository: { name: "anyprojects" },
                  headRepositoryOwner: { login: "TamaT-LLC" },
                },
              ]),
              stderr: "",
              exitCode: 0,
            };
          }
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await expect(
      mergedLookupService.findOpenPullRequest({
        repoId: "repo-merged-pr",
        worktreePath: forkMainDir,
        baseBranch: "main",
        branchName: "ap/already-merged",
      }),
    ).resolves.toBe("https://github.com/TamaT-LLC/anyprojects/pull/999");

    // 19. Run-14 Finding #16 (PR): worker replacing untracked setup file `config` with `config/feature.ts` commits `config/feature.ts`
    const dirReplaceWt = await wtSvcForPr.createWorktree({
      repoPath: fpPrRepo,
      repoId: "repo-fp-pr",
      worktreesRoot: fpPrWtRoot,
      projectId: "proj-fp-pr",
      threadId: "th-r14-pr-dir",
      slug: "r14-pr-dir",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo setup-cfg>config" : "printf 'setup-cfg\\n' > config",
    });
    unlinkSync(join(dirReplaceWt.worktreePath, "config"));
    mkdirSync(join(dirReplaceWt.worktreePath, "config"), { recursive: true });
    writeFileSync(
      join(dirReplaceWt.worktreePath, "config", "feature.ts"),
      "export const prDir = true;\n",
      "utf8",
    );
    const dirReplacePush = await prSvcFp.syncAndPushBranch({
      repoId: "repo-fp-pr",
      worktreePath: dirReplaceWt.worktreePath,
      baseBranch: "main",
      autoCommitMessage: "Commit directory replacement over untracked setup file",
    });
    expect(dirReplacePush.committed).toBe(true);
    expect(
      runGitSync(["-C", dirReplaceWt.worktreePath, "ls-tree", "-r", "--name-only", "HEAD"]),
    ).toContain("config/feature.ts");

    // 20. Run-15 Finding #4: transient `git reset` failure MUST fail hard without falling back to `git rm --cached` on tracked files
    const rmFallbackCalled: boolean[] = [];
    const trackedResetFailSvc = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args.includes("reset")) {
          return {
            stdout: "",
            stderr: "fatal: Unable to create 'index.lock': File exists.",
            exitCode: 128,
          };
        }
        if (file === "git" && args.includes("rm") && args.includes("--cached")) {
          rmFallbackCalled.push(true);
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    writeFileSync(join(createdPrWt.worktreePath, "reset-fail.txt"), "x\n", "utf8");
    await expect(
      trackedResetFailSvc.syncAndPushBranch({
        repoId: "repo-fp-pr",
        worktreePath: createdPrWt.worktreePath,
        baseBranch: "main",
        autoCommitMessage: "Should abort when reset fails",
      }),
    ).rejects.toThrow(/index\.lock|reset/i);
    expect(rmFallbackCalled).toHaveLength(0);

    // 21. Run-15 Findings #3 & #5: findExistingPullRequest distinguishes open/merged & crossRepo,
    //     and isWorktreeCoveredByMergedPr rejects worktree with newer commits or uncommitted worker changes
    const prLookupDetailSvc = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config" && args[2] === "branch.main.remote") {
          return { stdout: "upstream\n", stderr: "", exitCode: 0 };
        }
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          const remoteName = args[args.length - 1];
          if (remoteName === "upstream") {
            return { stdout: "git@github.com:upstream/app.git\n", stderr: "", exitCode: 0 };
          }
          return { stdout: "git@github.com:alice/app.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          const stateIdx = args.indexOf("--state");
          const stateVal = stateIdx >= 0 ? args[stateIdx + 1] : "";
          if (stateVal === "open") {
            return { stdout: "[]", stderr: "", exitCode: 0 };
          }
          return {
            stdout: JSON.stringify([
              {
                url: "https://github.com/upstream/app/pull/55",
                headRefOid: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
                headRepository: { name: "app" },
                headRepositoryOwner: { login: "alice" },
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    const matchedMerged = await prLookupDetailSvc.findExistingPullRequest({
      repoId: "repo-detail",
      worktreePath: forkMainDir,
      baseBranch: "main",
      branchName: "main",
    });
    expect(matchedMerged).toEqual({
      prUrl: "https://github.com/upstream/app/pull/55",
      state: "merged",
      isCrossRepo: true,
      headRefOid: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      pushUrl: "git@github.com:alice/app.git",
    });

    const headSha = runGitSync(["-C", dirReplaceWt.worktreePath, "rev-parse", "HEAD"]).trim();
    await expect(
      prSvcFp.isWorktreeCoveredByMergedPr({
        repoId: "repo-fp-pr",
        worktreePath: dirReplaceWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: headSha,
      }),
    ).resolves.toBe(true);

    writeFileSync(join(dirReplaceWt.worktreePath, "after-merge.ts"), "export const m = 1;\n");
    await expect(
      prSvcFp.isWorktreeCoveredByMergedPr({
        repoId: "repo-fp-pr",
        worktreePath: dirReplaceWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: headSha,
      }),
    ).resolves.toBe(false);

    // 20. Run-16 Findings #10 & #18: multi-push-URL errors redact raw URLs and findExistingPullRequest passes --repo consistently
    const multiPushSvc = new GitHubPrService({
      runner: async (file, args) => {
        if (
          file === "git" &&
          args[0] === "remote" &&
          args[1] === "get-url" &&
          args[2] === "--push"
        ) {
          return {
            stdout:
              "https://x-access-token:ghp_secretA@github.com/org/a.git\n" +
              "https://x-access-token:ghp_secretB@github.com/org/b.git\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:org/a.git\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    let multiPushErr = "";
    try {
      await multiPushSvc.findExistingPullRequest({
        repoId: "repo-multi-push",
        worktreePath: forkMainDir,
        baseBranch: "main",
        branchName: "ap/multi-push",
      });
    } catch (err) {
      multiPushErr = err instanceof Error ? err.message : String(err);
    }
    expect(multiPushErr).toContain("(2 URLs)");
    expect(multiPushErr).not.toContain("ghp_secret");

    const listRepoArgs: string[][] = [];
    const sameTargetPrSvc = new GitHubPrService({
      runner: async (file, args) => {
        if (file === "git" && args[0] === "config") {
          return { stdout: "", stderr: "", exitCode: 1 };
        }
        if (file === "git" && args[0] === "remote" && args[1] === "get-url") {
          return { stdout: "git@github.com:TamaT-LLC/anyprojects.git\n", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "pr" && args[1] === "list") {
          listRepoArgs.push([...args]);
          return { stdout: "[]", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "unexpected", exitCode: 1 };
      },
    });
    await sameTargetPrSvc.findExistingPullRequest({
      repoId: "repo-repo-flag",
      worktreePath: forkMainDir,
      baseBranch: "main",
      branchName: "ap/repo-flag",
    });
    expect(listRepoArgs.length).toBe(2);
    for (const callArgs of listRepoArgs) {
      const idx = callArgs.indexOf("--repo");
      expect(idx).toBeGreaterThan(-1);
      expect(callArgs[idx + 1]).toBe("github.com/tamat-llc/anyprojects");
    }

    // 21. Run-17 Finding #3: isWorktreeCoveredByMergedPr returns false when real index has staged non-setup edits
    //     even if working tree file was restored back to HEAD content
    const stagedOnlyWt = await wtSvcForPr.createWorktree({
      repoPath: fpPrRepo,
      repoId: "repo-fp-pr",
      worktreesRoot: fpPrWtRoot,
      projectId: "proj-fp-pr",
      threadId: "th-r17-staged-only",
      slug: "r17-staged-only",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo S=1>setup.r17.env" : "printf 'S=1\\n' > setup.r17.env",
    });
    const stagedWtHead = runGitSync(["-C", stagedOnlyWt.worktreePath, "rev-parse", "HEAD"]).trim();
    // Staged setup artifact alone still counts as covered
    runGitSync(["-C", stagedOnlyWt.worktreePath, "add", "setup.r17.env"]);
    await expect(
      prSvcFp.isWorktreeCoveredByMergedPr({
        repoId: "repo-fp-pr",
        worktreePath: stagedOnlyWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: stagedWtHead,
      }),
    ).resolves.toBe(true);
    // Stage edit B on config.json into real index, then restore working tree back to HEAD A
    const origConfig = readFileSync(join(stagedOnlyWt.worktreePath, "config.json"), "utf8");
    writeFileSync(join(stagedOnlyWt.worktreePath, "config.json"), '{"mode":"staged-B"}\n', "utf8");
    runGitSync(["-C", stagedOnlyWt.worktreePath, "add", "config.json"]);
    writeFileSync(join(stagedOnlyWt.worktreePath, "config.json"), origConfig, "utf8");
    await expect(
      prSvcFp.isWorktreeCoveredByMergedPr({
        repoId: "repo-fp-pr",
        worktreePath: stagedOnlyWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: stagedWtHead,
      }),
    ).resolves.toBe(false);

    // Run-18 Finding #6: syncAndPushBranch rejects partially-staged edits (MM) BEFORE git add -A, preserving real index B
    await expect(
      prSvcFp.syncAndPushBranch({
        repoId: "repo-fp-pr",
        worktreePath: stagedOnlyWt.worktreePath,
        baseBranch: "main",
        autoCommitMessage: "Should not overwrite staged index B",
      }),
    ).rejects.toThrow(/staged index changes that differ from the working tree/i);
    expect(runGitSync(["-C", stagedOnlyWt.worktreePath, "show", ":config.json"])).toBe(
      '{"mode":"staged-B"}\n',
    );
  }, 30_000);

  it("omits -u on cross-repo/foreign push, rejects merged PR check without remote ref/Oid, and preserves child files under legacy setup markers", async () => {
    // Run-19 #10: cross-repo createPullRequest & foreign-remote syncAndPushBranch omit -u and keep original branch.*.remote
    const originBare = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-origin-"));
    const upstreamBare = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-upstream-"));
    const forkBare = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-fork-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-repo-"));
    tempDirs.push(originBare, upstreamBare, forkBare, repoPath);

    runGitSync(["init", "--bare", originBare]);
    runGitSync(["init", "--bare", upstreamBare]);
    runGitSync(["init", "--bare", forkBare]);
    runGitSync(["init", "-b", "main", repoPath]);
    runGitSync(["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# base\n", "utf8");
    runGitSync(["-C", repoPath, "add", "README.md"]);
    runGitSync(["-C", repoPath, "commit", "-m", "init"]);
    runGitSync(["-C", repoPath, "remote", "add", "origin", "https://github.com/ForkUser/app.git"]);
    runGitSync([
      "-C",
      repoPath,
      "remote",
      "add",
      "upstream",
      "https://github.com/UpstreamOrg/app.git",
    ]);
    runGitSync(["-C", repoPath, "config", "branch.main.remote", "upstream"]);
    runGitSync(["-C", repoPath, "config", "branch.main.merge", "refs/heads/main"]);

    const pushInvocations: string[][] = [];
    const crossRepoPrService = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "push") {
          pushInvocations.push([...args]);
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (file === "gh" && args[0] === "api") {
          return {
            stdout: JSON.stringify({ html_url: "https://github.com/UpstreamOrg/app/pull/88" }),
            stderr: "",
            exitCode: 0,
          };
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    const crossRes = await crossRepoPrService.createPullRequest({
      threadId: "th-r19-cross",
      repoId: "repo-r19-cross",
      worktreePath: repoPath,
      baseBranch: "main",
      baseRemoteRef: "refs/remotes/upstream/main",
      remote: "origin",
      title: "Cross-repo main sync",
      body: "Sync main",
    });
    expect(crossRes.prUrl).toBe("https://github.com/UpstreamOrg/app/pull/88");
    expect(pushInvocations[0]).not.toContain("-u");
    expect(runGitSync(["-C", repoPath, "config", "--get", "branch.main.remote"]).trim()).toBe(
      "upstream",
    );

    // Foreign remote push on tracked feature branch preserves upstream
    runGitSync(["-C", repoPath, "remote", "set-url", "origin", originBare]);
    runGitSync(["-C", repoPath, "remote", "add", "fork", forkBare]);
    runGitSync(["-C", repoPath, "checkout", "-b", "feat-tracked"]);
    runGitSync(["-C", repoPath, "push", "-u", "origin", "feat-tracked"]);
    writeFileSync(join(repoPath, "feat.txt"), "feature\n", "utf8");
    const foreignPushArgs: string[][] = [];
    const foreignPrSvc = new GitHubPrService({
      runner: async (file, args, options) => {
        if (file === "git" && args[0] === "push") {
          foreignPushArgs.push([...args]);
        }
        return defaultExecFileRunner(file, args, options);
      },
    });
    await foreignPrSvc.syncAndPushBranch({
      repoId: "repo-r19-cross",
      worktreePath: repoPath,
      baseBranch: "main",
      remote: "fork",
      autoCommitMessage: "Push to fork without overwriting upstream",
    });
    expect(foreignPushArgs[0]).not.toContain("-u");
    expect(
      runGitSync(["-C", repoPath, "config", "--get", "branch.feat-tracked.remote"]).trim(),
    ).toBe("origin");

    // Run-19 #11: isWorktreeCoveredByMergedPr returns false when both mergedHeadRefOid and refs/remotes/... baseRemoteRef are absent
    const wtRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-wt-"));
    const mainLocalRepo = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-cov-"));
    const covOrigin = mkdtempSync(join(tmpdir(), "anyprojects-pr-r19-cov-origin-"));
    tempDirs.push(wtRoot, mainLocalRepo, covOrigin);
    runGitSync(["init", "--bare", covOrigin]);
    runGitSync(["init", "-b", "main", mainLocalRepo]);
    runGitSync(["-C", mainLocalRepo, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", mainLocalRepo, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(mainLocalRepo, "README.md"), "# cov\n", "utf8");
    runGitSync(["-C", mainLocalRepo, "add", "README.md"]);
    runGitSync(["-C", mainLocalRepo, "commit", "-m", "init"]);
    runGitSync(["-C", mainLocalRepo, "remote", "add", "origin", covOrigin]);
    runGitSync(["-C", mainLocalRepo, "push", "-u", "origin", "main"]);
    const wtSvc = new GitWorktreeService();
    const covWt = await wtSvc.createWorktree({
      repoPath: mainLocalRepo,
      repoId: "repo-r19-cov",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-cov",
      threadId: "th-r19-cov",
      slug: "cov-r19",
      baseBranch: "main",
    });
    const covPrSvc = new GitHubPrService();
    await expect(
      covPrSvc.isWorktreeCoveredByMergedPr({
        repoId: "repo-r19-cov",
        worktreePath: covWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: null,
      }),
    ).resolves.toBe(false);
    await expect(
      covPrSvc.isWorktreeCoveredByMergedPr({
        repoId: "repo-r19-cov",
        worktreePath: covWt.worktreePath,
        baseBranch: "main",
        baseRemoteRef: "refs/heads/main",
        mergedHeadRefOid: null,
      }),
    ).resolves.toBe(false);
    await expect(
      covPrSvc.isWorktreeCoveredByMergedPr({
        repoId: "repo-r19-cov",
        worktreePath: covWt.worktreePath,
        baseBranch: "main",
        baseRemoteRef: "refs/remotes/origin/main",
        mergedHeadRefOid: null,
      }),
    ).resolves.toBe(true);

    // Run-19 #12: legacy `["config"]` marker preserves staged child `config/feature.ts`
    const legacyWt = await wtSvc.createWorktree({
      repoPath: mainLocalRepo,
      repoId: "repo-r19-cov",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-cov",
      threadId: "th-r19-legacy",
      slug: "legacy-marker",
      baseBranch: "main",
    });
    const legacyGitDir = resolve(
      legacyWt.worktreePath,
      runGitSync(["-C", legacyWt.worktreePath, "rev-parse", "--git-dir"]).trim(),
    );
    writeFileSync(join(legacyGitDir, SETUP_ARTIFACTS_MARKER), JSON.stringify(["config"]), "utf8");
    mkdirSync(join(legacyWt.worktreePath, "config"), { recursive: true });
    writeFileSync(join(legacyWt.worktreePath, "config", "feature.ts"), "export const v = 1;\n");
    await covPrSvc.syncAndPushBranch({
      repoId: "repo-r19-cov",
      worktreePath: legacyWt.worktreePath,
      baseBranch: "main",
      autoCommitMessage: "Keep config/feature.ts under legacy config marker",
    });
    const pushedFiles = runGitSync([
      "-C",
      mainLocalRepo,
      "ls-tree",
      "-r",
      "--name-only",
      `refs/heads/${legacyWt.branchName}`,
    ])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(pushedFiles).toContain("config/feature.ts");

    // Run-20 #10: staged deletion (D ) + untracked recreation (??) on same path is rejected BEFORE git add -A
    const rmCacheWt = await wtSvc.createWorktree({
      repoPath: mainLocalRepo,
      repoId: "repo-r19-cov",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-cov",
      threadId: "th-r20-rmcache",
      slug: "rmcache",
      baseBranch: "main",
    });
    runGitSync(["-C", rmCacheWt.worktreePath, "rm", "--cached", "README.md"]);
    writeFileSync(join(rmCacheWt.worktreePath, "README.md"), "# recreated untracked\n", "utf8");
    await expect(
      covPrSvc.syncAndPushBranch({
        repoId: "repo-r19-cov",
        worktreePath: rmCacheWt.worktreePath,
        baseBranch: "main",
        autoCommitMessage: "Should reject D + ?? before git add -A",
      }),
    ).rejects.toThrow(/staged index changes that differ from the working tree/i);
    expect(
      runGitSync(["-C", rmCacheWt.worktreePath, "diff", "--cached", "--name-status"]).trim(),
    ).toBe("D\tREADME.md");

    // Run-20 #11: unfingerprinted legacy ["setup.txt"] marker preserves user edits to setup.txt
    const legacySetupWt = await wtSvc.createWorktree({
      repoPath: mainLocalRepo,
      repoId: "repo-r19-cov",
      worktreesRoot: wtRoot,
      projectId: "proj-r19-cov",
      threadId: "th-r20-legsetup",
      slug: "legsetup",
      baseBranch: "main",
    });
    const legacySetupGitDir = resolve(
      legacySetupWt.worktreePath,
      runGitSync(["-C", legacySetupWt.worktreePath, "rev-parse", "--git-dir"]).trim(),
    );
    writeFileSync(
      join(legacySetupGitDir, SETUP_ARTIFACTS_MARKER),
      JSON.stringify(["setup.txt"]),
      "utf8",
    );
    writeFileSync(join(legacySetupWt.worktreePath, "setup.txt"), "user-edited-setup\n", "utf8");
    await covPrSvc.syncAndPushBranch({
      repoId: "repo-r19-cov",
      worktreePath: legacySetupWt.worktreePath,
      baseBranch: "main",
      autoCommitMessage: "Preserve unfingerprinted setup.txt",
    });
    const legacySetupFiles = runGitSync([
      "-C",
      mainLocalRepo,
      "ls-tree",
      "-r",
      "--name-only",
      `refs/heads/${legacySetupWt.branchName}`,
    ])
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    expect(legacySetupFiles).toContain("setup.txt");
  }, 15_000);

  it("rejects dirty submodules in isWorktreeCoveredByMergedPr even when parent HEAD matches merged PR and setup artifacts exist", async () => {
    const subRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-r21-subremote-"));
    const parentRepo = mkdtempSync(join(tmpdir(), "anyprojects-pr-r21-parent-"));
    const parentOrigin = mkdtempSync(join(tmpdir(), "anyprojects-pr-r21-origin-"));
    const subWtRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-r21-wt-"));
    tempDirs.push(subRemote, parentRepo, parentOrigin, subWtRoot);

    runGitSync(["init", "-b", "main", subRemote]);
    runGitSync(["-C", subRemote, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", subRemote, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(subRemote, "lib.txt"), "v1\n", "utf8");
    runGitSync(["-C", subRemote, "add", "lib.txt"]);
    runGitSync(["-C", subRemote, "commit", "-m", "init sub"]);

    runGitSync(["init", "--bare", parentOrigin]);
    runGitSync(["init", "-b", "main", parentRepo]);
    runGitSync(["-C", parentRepo, "config", "user.name", "AnyProjects Test"]);
    runGitSync(["-C", parentRepo, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(parentRepo, "README.md"), "# parent\n", "utf8");
    runGitSync(["-C", parentRepo, "add", "README.md"]);
    runGitSync(["-C", parentRepo, "commit", "-m", "init parent"]);
    runGitSync([
      "-C",
      parentRepo,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      subRemote,
      "deps/sub",
    ]);
    runGitSync(["-C", parentRepo, "commit", "-m", "add submodule"]);
    runGitSync(["-C", parentRepo, "remote", "add", "origin", parentOrigin]);
    runGitSync(["-C", parentRepo, "push", "-u", "origin", "main"]);

    const wtSvc = new GitWorktreeService();
    const subWt = await wtSvc.createWorktree({
      repoPath: parentRepo,
      repoId: "repo-r21-sub",
      worktreesRoot: subWtRoot,
      projectId: "proj-r21-sub",
      threadId: "th-r21-sub",
      slug: "sub-check",
      baseBranch: "main",
      setupScript:
        process.platform === "win32" ? "echo SETUP=1>.env" : 'printf "SETUP=1\\n" > .env',
    });
    runGitSync([
      "-C",
      subWt.worktreePath,
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "update",
      "--init",
    ]);
    const headSha = runGitSync(["-C", subWt.worktreePath, "rev-parse", "HEAD"]).trim();
    const prSvc = new GitHubPrService();

    // Uncommitted tracked edit inside submodule must return false even though parent temp index diff matches HEAD
    writeFileSync(join(subWt.worktreePath, "deps", "sub", "lib.txt"), "dirty submodule\n", "utf8");
    await expect(
      prSvc.isWorktreeCoveredByMergedPr({
        repoId: "repo-r21-sub",
        worktreePath: subWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: headSha,
      }),
    ).resolves.toBe(false);

    // Reverting submodule edit restores true while parent setup artifact .env stays ignored
    writeFileSync(join(subWt.worktreePath, "deps", "sub", "lib.txt"), "v1\n", "utf8");
    await expect(
      prSvc.isWorktreeCoveredByMergedPr({
        repoId: "repo-r21-sub",
        worktreePath: subWt.worktreePath,
        baseBranch: "main",
        mergedHeadRefOid: headSha,
      }),
    ).resolves.toBe(true);
  }, 15_000);
});
