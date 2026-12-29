import { realpathSync, statSync } from "node:fs";
import {
  isUnsafeWindowsPath,
  type ProjectRepository,
  projectRootConflict,
} from "@anyprojects/contracts";
import { createIsolatedGitEnv } from "../checkpoint.js";
import { execGit } from "../git-command.js";
import { createHash, dirname, isAbsolute, join, lstat, realpath, sep, stat } from "./platform.js";
import { assertSafeGitRefArg, HEX_COMMIT_SHA_RE, normalizeBranchName } from "./refs-and-paths.js";
import { GitWorktreeService } from "./service.js";

export function localFolderIdentity(info: { dev: bigint; ino: bigint }) {
  return createHash("sha256").update(`folder:${info.dev}:${info.ino}`).digest("hex");
}

/** 接続後のルート差し替えで、別のディレクトリに読み書きの許可を引き継がない。 */
export function isCurrentLocalFolder(
  folder: Pick<ProjectRepository, "rootPath" | "checkoutIdentity">,
) {
  try {
    if (realpathSync(folder.rootPath) !== folder.rootPath) return false;
    const info = statSync(folder.rootPath, { bigint: true });
    return (
      info.isDirectory() &&
      (!folder.checkoutIdentity || folder.checkoutIdentity === localFolderIdentity(info))
    );
  } catch {
    return false;
  }
}

export async function resolveLocalFolderRoot(
  rawPath: string,
  connectedRoots: readonly string[] = [],
  disallowedRoots: readonly string[] = [],
) {
  if (!isAbsolute(rawPath) || (process.platform === "win32" && isUnsafeWindowsPath(rawPath)))
    throw new Error("Enter the absolute path to a local folder");
  const rootPath = await realpath(rawPath);
  const info = await stat(rootPath, { bigint: true });
  if (!info.isDirectory() || dirname(rootPath) === rootPath)
    throw new Error("Choose a folder other than the filesystem root");
  for (const path of disallowedRoots) {
    const reserved = await realpath(path);
    if (
      rootPath === reserved ||
      rootPath.startsWith(`${reserved}${sep}`) ||
      reserved.startsWith(`${rootPath}${sep}`)
    )
      throw new Error("Local folders cannot overlap AnyProjects internal storage");
  }
  for (const path of connectedRoots) {
    const existing = await realpath(path).catch(() => path);
    const conflict = projectRootConflict({ kind: "folder", rootPath }, { rootPath: existing });
    if (conflict) throw new Error(conflict);
  }
  return {
    kind: "folder",
    rootPath,
    checkoutIdentity: localFolderIdentity(info),
    defaultBaseBranch: "",
  } as const;
}

export async function resolveProjectFolderOrRepository(
  rawPath: string,
  baseBranch: string,
  connectedRoots: readonly string[],
  options: { disallowedRoots?: readonly string[] } = {},
) {
  if (!isAbsolute(rawPath) || (process.platform === "win32" && isUnsafeWindowsPath(rawPath)))
    throw new Error("Enter the absolute path to a local Git repository or folder");

  const root = await realpath(rawPath).catch(() => {
    throw new Error(
      "The local Git repository or folder is unavailable. Check the path and permissions.",
    );
  });
  // Git 管理下ならブランチ検証の失敗をローカルフォルダに読み替えない。
  const git = await lstat(join(root, ".git")).then(
    () => true,
    async () =>
      execGit(["rev-parse", "--show-toplevel"], {
        cwd: root,
        env: { ...createIsolatedGitEnv(), LC_ALL: "C" },
        timeout: 5000,
      }).then(
        () => true,
        (error) => {
          if (error.code === 128 && /not a git repository/i.test(error.stderr)) return false;
          throw error;
        },
      ),
  );
  if (git)
    return {
      kind: "git",
      ...(await resolveRepositoryRoot(root, baseBranch, connectedRoots)),
      defaultBaseBranch: baseBranch,
    } as const;
  return resolveLocalFolderRoot(root, connectedRoots, options.disallowedRoots);
}

export async function resolveRepositoryRoot(
  path: string,
  baseBranch: string,
  connectedRoots: readonly string[] = [],
): Promise<{ rootPath: string; checkoutIdentity: string }> {
  if (!isAbsolute(path) || (process.platform === "win32" && isUnsafeWindowsPath(path)))
    throw new Error("Enter the absolute path to a local Git repository");
  assertSafeGitRefArg("baseBranch", baseBranch);
  let root: string;
  try {
    root = await realpath(path);
  } catch {
    throw new Error("The local Git repository is unavailable. Check the path and permissions.");
  }

  const trimmedBranch = baseBranch.trim();
  const isPlainBranchArg = !/[~^:?*[\]\\]|\.\.|@\{/.test(trimmedBranch);
  const directCommitSpec =
    trimmedBranch === "HEAD"
      ? "HEAD^{commit}"
      : isPlainBranchArg && !trimmedBranch.startsWith("refs/remotes/")
        ? `refs/heads/${normalizeBranchName(baseBranch)}^{commit}`
        : null;

  const gitEnv = createIsolatedGitEnv();
  const connectedChecksPromise =
    connectedRoots.length > 0
      ? Promise.all(
          connectedRoots.map((previous) =>
            previous === root
              ? Promise.resolve(true)
              : realpath(previous).then(
                  (resolved) => resolved === root,
                  () => false,
                ),
          ),
        )
      : null;
  const rootStatPromise = stat(root, { bigint: true });
  // Prevent an unhandled rejection if stat(root) fails while git rev-parse is still running.
  void rootStatPromise.catch(() => undefined);

  let topLevel: string | undefined;
  let gitDir: string | undefined;
  let branchVerified = false;

  // Fast path: resolve top-level, git-dir, and local/HEAD commit in one git invocation.
  if (directCommitSpec !== null && !root.includes("\n") && !root.includes("\r")) {
    try {
      const { stdout } = await execGit(
        ["rev-parse", "--show-toplevel", "--absolute-git-dir", directCommitSpec, "--"],
        { cwd: root, env: gitEnv, timeout: 5000 },
      );
      if (!stdout.includes("\r")) {
        const lines = stdout.replace(/\n$/, "").split("\n");
        if (
          lines.length === 4 &&
          lines[3] === "--" &&
          lines[0] !== undefined &&
          lines[1] !== undefined &&
          lines[2] !== undefined &&
          HEX_COMMIT_SHA_RE.test(lines[2])
        ) {
          const [resolvedTop, resolvedGitDir] = await Promise.all([
            lines[0] === root ? Promise.resolve(root) : realpath(lines[0]),
            realpath(lines[1]),
          ]);
          topLevel = resolvedTop;
          gitDir = resolvedGitDir;
          branchVerified = true;
        }
      }
    } catch {
      // Fall through to detailed checks so remote refs and canonical error precedence match identically.
    }
  }

  if (topLevel === undefined || gitDir === undefined) {
    try {
      const gitPath = async (flag: string) => {
        const { stdout } = await execGit(["rev-parse", flag], {
          cwd: root,
          env: gitEnv,
          timeout: 5000,
        });
        // Git が付ける LF だけを取り除く。末尾の空白や改行もパスの一部。
        const raw = stdout.replace(/\n$/, "");
        return raw === root ? root : realpath(raw);
      };
      [topLevel, gitDir] = await Promise.all([
        gitPath("--show-toplevel"),
        gitPath("--absolute-git-dir"),
      ]);
    } catch {
      void connectedChecksPromise?.catch(() => undefined);
      void rootStatPromise.catch(() => undefined);
      throw new Error("The local Git repository is unavailable. Check the path and permissions.");
    }
  }

  if (topLevel !== root) {
    void connectedChecksPromise?.catch(() => undefined);
    void rootStatPromise.catch(() => undefined);
    throw new Error("Choose the root folder of the Git repository");
  }

  if (!branchVerified) {
    try {
      await new GitWorktreeService().resolveBranchStartTarget(root, baseBranch);
    } catch {
      void connectedChecksPromise?.catch(() => undefined);
      void rootStatPromise.catch(() => undefined);
      throw new Error(
        `Base branch "${baseBranch}" has no commit here. Choose an existing branch or HEAD.`,
      );
    }
  }

  // 旧版の別名は二重接続の検出にだけ使い、保存先や再接続先には採用しない。
  if (connectedChecksPromise !== null) {
    const matches = await connectedChecksPromise;
    if (matches.some(Boolean)) {
      void rootStatPromise.catch(() => undefined);
      throw new Error("This repository is already connected");
    }
  }

  const [rootInfo, gitDirInfo] = await Promise.all([
    rootStatPromise,
    stat(gitDir, { bigint: true }),
  ]);
  const identity = createHash("sha256");
  identity.update(`${root}\0${rootInfo.dev}:${rootInfo.ino}:${rootInfo.birthtimeNs}\0`);
  identity.update(`${gitDir}\0${gitDirInfo.dev}:${gitDirInfo.ino}:${gitDirInfo.birthtimeNs}\0`);
  return { rootPath: root, checkoutIdentity: identity.digest("hex") };
}
