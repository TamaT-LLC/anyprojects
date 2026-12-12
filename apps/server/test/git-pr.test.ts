import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type CommandRunner,
  defaultExecFileRunner,
  GitHubPrService,
  GitWorktreeService,
  parsePullRequestUrl,
} from "../src/git/index.js";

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
        return { stdout: " M src/app.ts\n?? src/new.ts", stderr: "", exitCode: 0 };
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
      ["git", "rev-parse", "--is-inside-work-tree"],
      ["git", "rev-parse", "--abbrev-ref", "HEAD"],
      ["git", "status", "--porcelain"],
      ["git", "add", "-A"],
      ["git", "commit", "-m", "wip: worker checkpoint commit"],
      ["git", "push", "-u", "origin", "ap/diff-viewer-abcd1234"],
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

    execFileSync("git", ["init", "--bare", bareRemote]);
    execFileSync("git", ["init", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# test\n");
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);
    execFileSync("git", ["-C", repoPath, "remote", "add", "origin", bareRemote]);
    execFileSync("git", ["-C", repoPath, "push", "-u", "origin", "main"]);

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
    const remoteRef = execFileSync(
      "git",
      ["-C", bareRemote, "rev-parse", `refs/heads/${wt.branchName}`],
      {
        encoding: "utf8",
      },
    ).trim();
    expect(remoteRef.length).toBeGreaterThanOrEqual(40);
  });

  it("excludes setup artifacts from PR commits and validates head repository + errors in findOpenPullRequest", async () => {
    // 1. Setup artifact exclusion (F3)
    const bareRemote = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-remote-"));
    const repoPath = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-repo-"));
    const worktreesRoot = mkdtempSync(join(tmpdir(), "anyprojects-pr-sec-wt-"));
    tempDirs.push(bareRemote, repoPath, worktreesRoot);

    execFileSync("git", ["init", "--bare", bareRemote]);
    execFileSync("git", ["init", "-b", "main", repoPath]);
    execFileSync("git", ["-C", repoPath, "config", "user.name", "AnyProjects Test"]);
    execFileSync("git", ["-C", repoPath, "config", "user.email", "test@anyprojects.local"]);
    writeFileSync(join(repoPath, "README.md"), "# test\n");
    writeFileSync(join(repoPath, ".env.example"), "SECRET=placeholder\n");
    execFileSync("git", ["-C", repoPath, "add", "."]);
    execFileSync("git", ["-C", repoPath, "commit", "-m", "initial"]);
    execFileSync("git", ["-C", repoPath, "remote", "add", "origin", bareRemote]);
    execFileSync("git", ["-C", repoPath, "push", "-u", "origin", "main"]);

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
    const pushedTree = execFileSync(
      "git",
      ["-C", bareRemote, "ls-tree", "-r", "--name-only", `refs/heads/${wt.branchName}`],
      { encoding: "utf8" },
    );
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
});
