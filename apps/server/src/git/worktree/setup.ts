import { constants } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  opendir,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { normalizeWorktreeCopyPaths } from "@anyprojects/contracts";
import { childEnv, systemTool } from "../../runtime/windows-tools.js";
import { isSecretRepositoryPath } from "../../security/secret-paths.js";
import {
  BASE_COMMIT_MARKER,
  computeFileFingerprint,
  createIsolatedGitEnv,
  inspectWorktreeArtifactEntries,
  readWorktreeSetupArtifactRecordsFromGitDir,
  runWithConcurrency,
  SETUP_ARTIFACTS_MARKER,
  SETUP_STATUS_MARKER,
  type SetupArtifactRecord,
} from "../checkpoint.js";
import { resolveWorktreeGitDir, type WorktreeContext } from "./context.js";
import { join, readFile, rename, rm, spawn, writeFile } from "./platform.js";
import type { CreateWorktreeOptions } from "./types.js";

async function inspectPath(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

const COPY_STAGE_PREFIX = ".anyprojects-cow-stage-";
const MAX_COPY_ENTRIES = 500_000;
const COPY_TIMEOUT_MS = 120_000;

// 再試行時は、親が追跡ディレクトリでも Git が全体を未追跡と判定した一時領域だけを消す。
export async function cleanCopyStages(ctx: WorktreeContext, worktreePath: string) {
  const root = await realpath(worktreePath);
  const pattern = `:(glob)**/${COPY_STAGE_PREFIX}*`;
  const result = await ctx.runGit(
    root,
    ["ls-files", "--others", "--directory", "-z", "--", pattern, `${pattern}/**`],
    false,
    false,
  );
  for (const entry of result.stdout.split("\0")) {
    if (!/(?:^|\/)\.anyprojects-cow-stage-\d+-[a-zA-Z0-9]{6}\/$/.test(entry)) continue;
    const stage = join(root, entry.slice(0, -1));
    if (
      !inside(root, stage) ||
      !(await lstat(stage)).isDirectory() ||
      (await realpath(stage)) !== stage
    )
      throw new Error("Unsafe worktree copy stage");
    await rm(stage, { recursive: true, force: true });
  }
}

export async function copyWorktreePaths(
  repoPath: string,
  worktreePath: string,
  input: readonly string[],
  options: Pick<CreateWorktreeOptions, "trustLevel" | "copyMaxEntries" | "copyTimeoutMs">,
  retryContext?: WorktreeContext,
) {
  const paths = normalizeWorktreeCopyPaths(input);
  if (!paths) throw new Error("Invalid worktree copy paths");
  const timeout = Math.min(options.copyTimeoutMs ?? COPY_TIMEOUT_MS, COPY_TIMEOUT_MS);
  const deadline = performance.now() + timeout;
  const limit = Math.min(options.copyMaxEntries ?? MAX_COPY_ENTRIES, MAX_COPY_ENTRIES);
  let remaining = limit;
  const [repo, wt] = await Promise.all([realpath(repoPath), realpath(worktreePath)]);
  if (repo === wt || inside(wt, repo)) throw new Error("Overlapping copy roots");
  const stages = new Map<string, string>();
  const moves = new Map<string, string>();
  const copied = new Map<string, string>();
  const links: { rel: string; target: string }[] = [];

  // 公開中に停止すると、別の項目から参照するリンク先だけが配置済みになり得る。
  // 再試行では未追跡領域のうち、今回も搬入検査を通った実体だけを再利用する。
  const untracked = new Set<string>();
  const published = new Set<string>();
  if (retryContext) {
    const result = await retryContext.runGit(
      wt,
      ["ls-files", "--others", "--directory", "-z"],
      false,
      false,
    );
    for (const entry of result.stdout.split("\0")) {
      if (entry) untracked.add(entry.replace(/\/$/, "").split("/").join(sep));
    }
  }

  function checkDeadline() {
    if (performance.now() >= deadline)
      throw new Error(`Worktree copy timed out after ${timeout} ms`);
  }

  // 既存の実ディレクトリごとに、その直下に公開前の領域を確保する。
  // 新規ディレクトリの子はすべて同じ領域に置き、親ごと一度で公開する。
  async function stagePath(rel: string) {
    const parent = copied.get(dirname(rel));
    if (parent) return join(parent, basename(rel));
    const dest = join(wt, rel);
    const dir = dirname(dest);
    let stage = stages.get(dir);
    if (!stage) {
      if ((await realpath(dir)) !== dir) throw new Error("Unsafe worktree copy destination");
      stage = await mkdtemp(join(dir, `${COPY_STAGE_PREFIX}${process.pid}-`));
      stages.set(dir, stage);
    }
    const path = join(stage, basename(rel));
    moves.set(dest, path);
    return path;
  }

  async function visit(rel: string, depth: number, parents: boolean): Promise<boolean> {
    checkDeadline();
    if (--remaining < 0) throw new Error(`Worktree copy entry limit exceeded (${limit})`);
    if (depth > 64) throw new Error("Worktree copy depth limit exceeded (64)");
    const name = basename(rel);
    if (
      name.startsWith(COPY_STAGE_PREFIX) ||
      name.trim() !== name ||
      !normalizeWorktreeCopyPaths([name])
    )
      return false;
    if (
      options.trustLevel === "untrusted" &&
      (isSecretRepositoryPath(rel.split(sep).join("/")) || /secret|credential/i.test(rel))
    )
      return false;
    const src = join(repo, rel);
    const dest = join(wt, rel);
    if (!inside(repo, src) || !inside(wt, dest) || src === wt || inside(wt, src)) return false;
    const source = await inspectPath(src);
    if (!source || (parents && !source.isDirectory())) return false;
    const existing = copied.has(dirname(rel)) ? undefined : await inspectPath(dest);
    if (existing) {
      const directory = source.isDirectory() && existing.isDirectory();
      if (
        (directory || (source.isFile() && existing.isFile())) &&
        (untracked.has(rel) || published.has(dirname(rel))) &&
        (await realpath(src)) === src &&
        (await realpath(dest)) === dest
      )
        published.add(rel);
      if (!directory) return false;
    }
    if (source.isSymbolicLink()) {
      const target = await readlink(src);
      if (
        !isAbsolute(target) &&
        !target.includes("\\") &&
        normalizeWorktreeCopyPaths([target.replace(/^(?:\.\.?\/)+/, "")])?.length
      ) {
        const resolved = resolve(dirname(src), target);
        if (inside(repo, resolved)) links.push({ rel, target: relative(repo, resolved) });
      }
      return false;
    }
    if (!source.isFile() && !source.isDirectory()) return false;
    if ((await realpath(src)) !== src) return false;
    if (source.isDirectory()) {
      let dirPath = dest;
      if (!existing) {
        dirPath = copied.get(rel) ?? (await stagePath(rel));
        if (!copied.has(rel)) {
          const mode = (source.mode & 0o777) | 0o700;
          await mkdir(dirPath, { mode });
          await chmod(dirPath, mode);
          copied.set(rel, dirPath);
        }
      }
      if ((await realpath(dirPath)) !== dirPath) throw new Error("Unsafe worktree copy directory");
      if (parents) return true;
      const dir = await opendir(src);
      for await (const entry of dir) await visit(join(rel, entry.name), depth + 1, false);
    } else {
      const staged = await stagePath(rel);
      await copyFile(src, staged, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
      copied.set(rel, staged);
    }
    return true;
  }

  try {
    const selected = new Set(paths);
    for (const path of paths) {
      const parts = path.split("/");
      let rel = "";
      for (const [index, part] of parts.entries()) {
        rel = join(rel, part);
        const parents = index < parts.length - 1;
        if (parents && selected.has(rel.split(sep).join("/"))) break;
        if (!(await visit(rel, index + 1, parents))) break;
      }
    }
    // リンクは検査済みの搬入対象だけを指すよう、公開後の相対位置で作る。
    for (const { rel, target } of links) {
      checkDeadline();
      const local = copied.get(target) ?? (published.has(target) ? join(wt, target) : undefined);
      if (!local || (await realpath(local)) !== local) continue;
      const staged = await stagePath(rel);
      await symlink(relative(dirname(join(wt, rel)), join(wt, target)), staged);
    }
    checkDeadline();
    for (const [dest, staged] of moves) {
      checkDeadline();
      if ((await realpath(dirname(dest))) !== dirname(dest) || (await inspectPath(dest)))
        throw new Error("Worktree copy destination changed");
      await rename(staged, dest);
    }
  } finally {
    await Promise.all(
      [...stages.values()].map((stage) => rm(stage, { recursive: true, force: true })),
    );
  }
}

const DEFAULT_SETUP_SCRIPT_TIMEOUT_MS = 30_000;
const MIN_SETUP_SCRIPT_TIMEOUT_MS = 100;
const MAX_SETUP_SCRIPT_TIMEOUT_MS = 300_000;
const SETUP_SCRIPT_MAX_BUFFER = 4 * 1024 * 1024;

function isProcessGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export async function runWorktreeSetupScript(
  worktreePath: string,
  repoPath: string,
  script: string,
  timeoutMs?: number,
): Promise<{ readonly setupOutput: string; readonly setupExitCode: number }> {
  const clampedTimeout = Math.min(
    MAX_SETUP_SCRIPT_TIMEOUT_MS,
    Math.max(MIN_SETUP_SCRIPT_TIMEOUT_MS, Math.floor(timeoutMs ?? DEFAULT_SETUP_SCRIPT_TIMEOUT_MS)),
  );
  const shell = process.platform === "win32" ? systemTool("cmd") : "/bin/sh";
  const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", script] : ["-c", script];
  const env: NodeJS.ProcessEnv = {
    ...createIsolatedGitEnv(),
    ANYPROJECTS_WORKTREE_PATH: worktreePath,
    ANYPROJECTS_REPO_ROOT: repoPath,
  };

  return new Promise((resolvePromise) => {
    const useDetachedGroup = process.platform !== "win32";
    const child = spawn(shell, shellArgs, {
      windowsHide: true,
      cwd: worktreePath,
      env,
      detached: useDetachedGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let bufferExceeded = false;
    let timedOut = false;
    let settled = false;
    let sigkillTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutHardCapTimer: ReturnType<typeof setTimeout> | null = null;
    let groupPollTimer: ReturnType<typeof setInterval> | null = null;
    let groupForceTimer: ReturnType<typeof setTimeout> | null = null;
    let win32KillPromise: Promise<void> | null = null;

    const clearAllTimers = () => {
      clearTimeout(timeoutTimer);
      if (sigkillTimer !== null) {
        clearTimeout(sigkillTimer);
        sigkillTimer = null;
      }
      if (timeoutHardCapTimer !== null) {
        clearTimeout(timeoutHardCapTimer);
        timeoutHardCapTimer = null;
      }
      if (groupPollTimer !== null) {
        clearInterval(groupPollTimer);
        groupPollTimer = null;
      }
      if (groupForceTimer !== null) {
        clearTimeout(groupForceTimer);
        groupForceTimer = null;
      }
    };

    const finish = (result: { readonly setupOutput: string; readonly setupExitCode: number }) => {
      if (settled) {
        return;
      }
      settled = true;
      clearAllTimers();
      resolvePromise(result);
    };

    const buildTimeoutOutput = () => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trimEnd();
      const parts = [stdout, stderr].filter(Boolean);
      parts.push(`worktree setup script timed out after ${clampedTimeout}ms`);
      return { setupOutput: parts.join("\n"), setupExitCode: 124 };
    };

    const runWin32Taskkill = (): Promise<void> => {
      if (win32KillPromise) {
        return win32KillPromise;
      }
      if (child.pid === undefined) {
        return Promise.resolve();
      }
      const pid = child.pid;
      win32KillPromise = new Promise<void>((resolveKill) => {
        try {
          const killer = spawn(systemTool("taskkill"), ["/pid", String(pid), "/T", "/F"], {
            env: childEnv(process.env),
            stdio: "ignore",
            windowsHide: true,
          });
          killer.on("close", () => resolveKill());
          killer.on("error", () => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolveKill();
          });
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolveKill();
        }
      });
      return win32KillPromise;
    };

    const killProcessGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) {
        return;
      }
      if (useDetachedGroup) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // process group already exited
        }
        return;
      }
      if (process.platform === "win32") {
        void runWin32Taskkill();
        return;
      }
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    };

    const terminateProcessTree = () => {
      if (child.pid === undefined) {
        return;
      }
      if (process.platform === "win32") {
        void runWin32Taskkill();
        timeoutHardCapTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(buildTimeoutOutput());
        }, 2_500);
        timeoutHardCapTimer.unref();
        return;
      }
      killProcessGroup("SIGTERM");
      const sigkillGraceMs = Math.min(500, Math.max(150, clampedTimeout));
      sigkillTimer = setTimeout(() => {
        killProcessGroup("SIGKILL");
      }, sigkillGraceMs);
      sigkillTimer.unref();

      // Hard cap independent of stdio close (protects pipe-holding descendants)
      timeoutHardCapTimer = setTimeout(() => {
        killProcessGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(buildTimeoutOutput());
      }, sigkillGraceMs + 2_000);
      timeoutHardCapTimer.unref();
    };

    const appendChunk = (target: Buffer[], chunk: Buffer) => {
      if (totalBytes >= SETUP_SCRIPT_MAX_BUFFER) {
        bufferExceeded = true;
        return;
      }
      const remaining = SETUP_SCRIPT_MAX_BUFFER - totalBytes;
      const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining);
      target.push(slice);
      totalBytes += slice.length;
      if (chunk.length > remaining) {
        bufferExceeded = true;
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => appendChunk(stdoutChunks, chunk));
    child.stderr?.on("data", (chunk: Buffer) => appendChunk(stderrChunks, chunk));

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree();
    }, clampedTimeout);
    timeoutTimer.unref();

    let spawnErrorMessage: string | null = null;
    child.on("error", (err) => {
      if (child.pid === undefined) {
        child.off("close", onClose);
        child.stdout?.removeAllListeners("data").destroy();
        child.stderr?.removeAllListeners("data").destroy();
        finish({ setupOutput: err.message, setupExitCode: 1 });
        return;
      }
      spawnErrorMessage = err.message;
    });

    const onClose = (code: number | null) => {
      clearTimeout(timeoutTimer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trimEnd();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trimEnd();
      const parts = [stdout, stderr].filter(Boolean);
      if (timedOut) {
        parts.push(`worktree setup script timed out after ${clampedTimeout}ms`);
        const timeoutResult = { setupOutput: parts.join("\n"), setupExitCode: 124 };
        if (process.platform === "win32") {
          const pendingKill = win32KillPromise ?? runWin32Taskkill();
          void pendingKill.then(() => {
            finish(timeoutResult);
          });
          return;
        }
        if (!useDetachedGroup || child.pid === undefined || !isProcessGroupAlive(child.pid)) {
          finish(timeoutResult);
          return;
        }
        const pid = child.pid;
        // Do NOT cancel sigkillTimer while descendants remain alive in the process group
        groupPollTimer = setInterval(() => {
          if (!isProcessGroupAlive(pid)) {
            finish(timeoutResult);
          }
        }, 20);
        groupPollTimer.unref();
        groupForceTimer = setTimeout(() => {
          killProcessGroup("SIGKILL");
          finish(timeoutResult);
        }, 2_000);
        groupForceTimer.unref();
        return;
      }
      if (bufferExceeded) {
        parts.push(`worktree setup script output exceeded ${SETUP_SCRIPT_MAX_BUFFER} bytes`);
      }
      if (parts.length === 0 && spawnErrorMessage) {
        parts.push(spawnErrorMessage);
      }
      finish({
        setupOutput: parts.join("\n"),
        setupExitCode: typeof code === "number" ? code : 1,
      });
    };
    child.once("close", onClose);
  });
}

export async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function writeWorktreeBaseCommitMarker(
  ctx: WorktreeContext,
  worktreePath: string,
  baseCommit: string,
): Promise<void> {
  const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
  await atomicWriteFile(join(gitDir, BASE_COMMIT_MARKER), `${baseCommit}\n`);
}

export async function readWorktreeBaseCommitMarker(
  ctx: WorktreeContext,
  worktreePath: string,
): Promise<string | null> {
  const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
  try {
    const content = await readFile(join(gitDir, BASE_COMMIT_MARKER), "utf8");
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export async function verifyExistingWorktreeBaseCommit(
  ctx: WorktreeContext,
  worktreePath: string,
  expectedBaseCommit: string,
): Promise<void> {
  const recordedBase = await readWorktreeBaseCommitMarker(ctx, worktreePath);
  if (recordedBase !== null) {
    if (recordedBase !== expectedBaseCommit) {
      throw new Error(
        `Existing worktree at ${worktreePath} was created from ${recordedBase}, which does not match requested fromCommit ${expectedBaseCommit}`,
      );
    }
    return;
  }

  const headRes = await ctx.runGit(worktreePath, ["rev-parse", "--verify", "HEAD^{commit}"], true);
  const currentHead = headRes.stdout.trim();
  if (headRes.exitCode !== 0 || currentHead !== expectedBaseCommit) {
    throw new Error(
      `Existing worktree at ${worktreePath} points to ${currentHead || "unknown"}, which does not match requested fromCommit ${expectedBaseCommit}`,
    );
  }
}

async function collectCandidateArtifactPaths(
  ctx: WorktreeContext,
  worktreePath: string,
): Promise<Set<string>> {
  const paths = new Set<string>();
  const [othersRes, ignoredRes, headRes] = await Promise.all([
    ctx.runGit(worktreePath, ["ls-files", "--others", "--exclude-standard", "-z"], true, false),
    ctx.runGit(
      worktreePath,
      ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"],
      true,
      false,
    ),
    ctx.runGit(worktreePath, ["rev-parse", "--verify", "HEAD"], true),
  ]);
  if (othersRes.exitCode !== 0) {
    throw new Error(
      `Failed to enumerate untracked files in ${worktreePath}: ${othersRes.stderr || othersRes.stdout}`,
    );
  }
  if (othersRes.stdout.length > 0) {
    for (const entry of othersRes.stdout.split("\0")) {
      if (entry.length > 0) {
        paths.add(entry);
      }
    }
  }

  if (ignoredRes.exitCode !== 0) {
    throw new Error(
      `Failed to enumerate ignored files in ${worktreePath}: ${ignoredRes.stderr || ignoredRes.stdout}`,
    );
  }
  if (ignoredRes.stdout.length > 0) {
    for (const entry of ignoredRes.stdout.split("\0")) {
      const normalized = entry.replace(/\/+$/, "");
      if (normalized.length > 0) {
        paths.add(normalized);
      }
    }
  }

  const hasHead = headRes.exitCode === 0;
  const [stagedRes, trackedRes] = await Promise.all([
    hasHead
      ? ctx.runGit(
          worktreePath,
          ["diff", "--cached", "--no-renames", "--name-only", "--diff-filter=A", "-z"],
          true,
          false,
        )
      : ctx.runGit(worktreePath, ["ls-files", "--cached", "-z"], true, false),
    hasHead
      ? ctx.runGit(worktreePath, ["diff", "--no-renames", "--name-only", "-z", "HEAD"], true, false)
      : ctx.runGit(worktreePath, ["ls-files", "--modified", "-z"], true, false),
  ]);
  if (stagedRes.exitCode !== 0) {
    throw new Error(
      `Failed to enumerate staged files in ${worktreePath}: ${stagedRes.stderr || stagedRes.stdout}`,
    );
  }
  if (stagedRes.stdout.length > 0) {
    for (const entry of stagedRes.stdout.split("\0")) {
      if (entry.length > 0) {
        paths.add(entry);
      }
    }
  }

  if (trackedRes.exitCode !== 0) {
    throw new Error(
      `Failed to enumerate modified tracked files in ${worktreePath}: ${trackedRes.stderr || trackedRes.stdout}`,
    );
  }
  if (trackedRes.stdout.length > 0) {
    for (const entry of trackedRes.stdout.split("\0")) {
      if (entry.length > 0) {
        paths.add(entry);
      }
    }
  }
  return paths;
}

export async function collectBaselineFingerprints(
  ctx: WorktreeContext,
  worktreePath: string,
): Promise<Record<string, string | null>> {
  const paths = [...(await collectCandidateArtifactPaths(ctx, worktreePath))];
  const entries = await inspectWorktreeArtifactEntries(worktreePath, paths);
  const out = Object.create(null) as Record<string, string | null>;
  for (const p of paths) {
    const entry = entries.get(p);
    out[p] = entry?.gitOid ? `${entry.gitOid}:${entry.mode ?? ""}` : null;
  }
  return out;
}

export async function recordSetupArtifacts(
  ctx: WorktreeContext,
  worktreePath: string,
  preExistingFingerprints?: ReadonlyMap<string, string | null | undefined>,
): Promise<void> {
  const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
  const existing = await readWorktreeSetupArtifactRecordsFromGitDir(gitDir);
  const existingMap = new Map<string, SetupArtifactRecord>();
  const merged = new Map<string, SetupArtifactRecord>();
  for (const record of existing) {
    existingMap.set(record.path, record);
    merged.set(record.path, record);
  }
  const currentPaths = [...(await collectCandidateArtifactPaths(ctx, worktreePath))];
  const currentEntries = await inspectWorktreeArtifactEntries(worktreePath, currentPaths);
  const pathsToRecord: string[] = [];
  for (const p of currentPaths) {
    const hadPreExisting = preExistingFingerprints?.has(p) === true;
    if (!hadPreExisting) {
      pathsToRecord.push(p);
      continue;
    }
    const prevRecord = existingMap.get(p);
    if (prevRecord) {
      const preAttemptFp = preExistingFingerprints?.get(p);
      const ownedUnmodifiedBySetup =
        prevRecord.gitOid !== undefined
          ? prevRecord.mode !== undefined
            ? preAttemptFp ===
              (prevRecord.gitOid ? `${prevRecord.gitOid}:${prevRecord.mode ?? ""}` : null)
            : (typeof preAttemptFp === "string"
                ? (preAttemptFp.split(":")[0] ?? null)
                : preAttemptFp) === prevRecord.gitOid
          : prevRecord.sha256 === undefined;
      if (ownedUnmodifiedBySetup) {
        pathsToRecord.push(p);
      }
    }
  }
  const fingerprints = new Array<string | null>(pathsToRecord.length);
  await runWithConcurrency(pathsToRecord, 8, async (p, index) => {
    fingerprints[index] = await computeFileFingerprint(join(worktreePath, p));
  });
  for (let index = 0; index < pathsToRecord.length; index += 1) {
    const p = pathsToRecord[index] as string;
    const sha256 = fingerprints[index] ?? null;
    const inspected = currentEntries.get(p);
    const gitOid = inspected?.gitOid ?? null;
    const mode = inspected?.mode ?? null;
    merged.set(p, { path: p, gitOid, mode, sha256 });
  }
  if (merged.size === 0) {
    return;
  }
  await atomicWriteFile(join(gitDir, SETUP_ARTIFACTS_MARKER), JSON.stringify([...merged.values()]));
}

export async function readWorktreeSetupStatus(
  ctx: WorktreeContext,
  worktreePath: string,
): Promise<{
  readonly completed: boolean;
  readonly artifactsRecorded: boolean;
  readonly baselinePaths: readonly string[];
  readonly baselineFingerprints?: Readonly<Record<string, string | null>>;
} | null> {
  const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
  try {
    const raw = await readFile(join(gitDir, SETUP_STATUS_MARKER), "utf8");
    const parsed = JSON.parse(raw) as {
      completed?: unknown;
      artifactsRecorded?: unknown;
      baselinePaths?: unknown;
      baselineFingerprints?: unknown;
    };
    if (parsed && typeof parsed.completed === "boolean") {
      const baselinePaths = Array.isArray(parsed.baselinePaths)
        ? parsed.baselinePaths.filter((p): p is string => typeof p === "string" && p.length > 0)
        : [];
      let baselineFingerprints: Record<string, string | null> | undefined;
      if (
        parsed.baselineFingerprints !== null &&
        typeof parsed.baselineFingerprints === "object" &&
        !Array.isArray(parsed.baselineFingerprints)
      ) {
        baselineFingerprints = Object.create(null) as Record<string, string | null>;
        for (const [k, v] of Object.entries(parsed.baselineFingerprints)) {
          if (k.length > 0 && (v === null || typeof v === "string")) {
            baselineFingerprints[k] = v;
          }
        }
      }
      return {
        completed: parsed.completed,
        artifactsRecorded: parsed.artifactsRecorded === true,
        baselinePaths,
        ...(baselineFingerprints ? { baselineFingerprints } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function writeWorktreeSetupStatus(
  ctx: WorktreeContext,
  worktreePath: string,
  status: {
    readonly completed: boolean;
    readonly artifactsRecorded?: boolean;
    readonly baselinePaths?: readonly string[];
    readonly baselineFingerprints?: Readonly<Record<string, string | null>>;
  },
): Promise<void> {
  const gitDir = await resolveWorktreeGitDir(ctx, worktreePath);
  await atomicWriteFile(join(gitDir, SETUP_STATUS_MARKER), JSON.stringify(status));
}
