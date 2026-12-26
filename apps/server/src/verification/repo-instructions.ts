import type { BigIntStats } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join, posix, relative, resolve } from "node:path";
import {
  INSTRUCTION_FILE_PATHS,
  type InstructionFile,
  type InstructionSkillGroup,
  isHidden,
  isReservedScope,
  MAX_INSTRUCTION_SKILL_NAME_LENGTH,
  MAX_INSTRUCTION_SKILLS_PER_REPOSITORY,
  type ProjectRepository,
  type RepositoryInstructions,
  SKILL_ROOT_PATHS,
} from "@anyprojects/contracts";
import { runWithConcurrency } from "../git/checkpoint.js";
import { localFolderIdentity } from "../git/worktree.js";
import { protectedSegment } from "../media/preview-path.js";
import { openVerifiedFile, resolveCanonicalRoot } from "../media/verified-open.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { isControlKeyName, overlapsDaemonSecrets } from "../security/secret-paths.js";

const MAX_SKILL_DIR_ENTRIES = 500;
const REPOSITORY_SCAN_CONCURRENCY = 4;
/** 1 回の要求全体の上限。クライアントの待ち時間（15 秒）より短くする。 */
const SCAN_TIMEOUT_MS = 4000;
const SAFE_SKILL_NAME_RE = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u;

type ScanTarget = Pick<ProjectRepository, "id" | "rootPath" | "kind" | "checkoutIdentity">;

const unavailable = (repoId: string): RepositoryInstructions => ({
  repoId,
  available: false,
  files: [],
  skills: [],
  skillsTruncated: false,
});

const sameEntry = (a: BigIntStats, b: BigIntStats | null) =>
  b !== null && a.dev === b.dev && a.ino === b.ino;

/** 公開中の Project に接続されたリポジトリだけを返す。`@chats` と `@global` は Project ではない。 */
export function instructionRepositories(
  state: Pick<OrchestratorState, "projects" | "repositories">,
  projectId: string,
): readonly ProjectRepository[] | null {
  if (isReservedScope(projectId)) return null;
  const project = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  if (!project || isHidden(project)) return null;
  return Object.values(state.repositories).filter((repo) => repo.projectId === projectId);
}

/** ルートから 1 階層ずつ、リンクではない実ディレクトリであることを確認する。 */
async function verifiedDirectory(root: string, path: string): Promise<BigIntStats | null> {
  let current = root;
  let info: BigIntStats | null = null;
  for (const segment of path === "." ? [""] : path.split("/")) {
    current = join(current, segment);
    info = await lstat(current, { bigint: true }).catch(() => null);
    if (!info?.isDirectory()) return null;
  }
  return (await realpath(current).catch(() => null)) === current ? info : null;
}

/**
 * 登録時に確定した実体のパスだけを受け付ける。ルートやその親がリンクに置き換わった場合と、
 * フォルダが別のものに差し替わった場合は、範囲外を見せないため開かない。
 */
async function verifiedRoot(repo: ScanTarget) {
  const path = resolve(repo.rootPath);
  const root = await resolveCanonicalRoot(path, { rejectSymlinkRoot: true });
  if (!root || relative(root, path) !== "") return null;
  const info = await verifiedDirectory(root, ".");
  if (!info) return null;
  if (
    repo.kind === "folder" &&
    repo.checkoutIdentity &&
    repo.checkoutIdentity !== localFolderIdentity(info)
  )
    return null;
  return { root, info };
}

/** 存在とサイズだけを確認する。開いたハンドルから本文は読まない。 */
async function inspectFile(
  root: string,
  path: string,
): Promise<{ byteSize: number | null } | null> {
  const parentPath = posix.dirname(path);
  const parent = await verifiedDirectory(root, parentPath);
  if (!parent) return null;
  const opened = await openVerifiedFile({
    rootDir: root,
    relativePath: path,
    maxBytes: Number.MAX_SAFE_INTEGER,
    minBytes: 0,
    requireCanonicalRoot: true,
  });
  if (opened.ok) await opened.handle.close().catch(() => undefined);
  else if (opened.reason !== "symlink" && opened.reason !== "hardlink") return null;
  // 確認中に親が差し替わった場合は、範囲外のファイルを見た可能性がある。
  if (!sameEntry(parent, await verifiedDirectory(root, parentPath))) return null;
  // リンクはリポジトリ内に名前があることだけを伝え、リンク先の有無やサイズは返さない。
  return { byteSize: opened.ok ? opened.stat.size : null };
}

async function skillFolders(root: string, path: string) {
  const none = { names: [], truncated: false };
  const before = await verifiedDirectory(root, path);
  if (!before) return none;
  const names: string[] = [];
  let truncated = false;
  try {
    let visited = 0;
    for await (const entry of await opendir(join(root, path))) {
      if (++visited > MAX_SKILL_DIR_ENTRIES) {
        truncated = true;
        break;
      }
      const { name } = entry;
      if (
        entry.isDirectory() &&
        name.length <= MAX_INSTRUCTION_SKILL_NAME_LENGTH &&
        SAFE_SKILL_NAME_RE.test(name) &&
        !name.includes("..") &&
        !isControlKeyName(name) &&
        !protectedSegment(name)
      )
        names.push(name);
    }
  } catch {
    // 読めないディレクトリは検出なしとする。
    return none;
  }
  if (!sameEntry(before, await verifiedDirectory(root, path))) return none;
  return { names: names.sort(), truncated };
}

async function scan(
  repo: ScanTarget,
  dataDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<RepositoryInstructions> {
  const verified = await verifiedRoot(repo);
  if (!verified) return unavailable(repo.id);
  const { root, info } = verified;
  if (dataDir) {
    const realDataDir = await realpath(dataDir).catch(() => dataDir);
    if (overlapsDaemonSecrets(root, realDataDir)) return unavailable(repo.id);
  }

  const files: InstructionFile[] = [];
  for (const path of INSTRUCTION_FILE_PATHS) {
    signal?.throwIfAborted();
    const found = await inspectFile(root, path);
    if (found) files.push({ path, byteSize: found.byteSize });
  }

  const skills: InstructionSkillGroup[] = [];
  let skillsTruncated = false;
  let remaining = MAX_INSTRUCTION_SKILLS_PER_REPOSITORY;
  for (const skillRoot of SKILL_ROOT_PATHS) {
    const folders = await skillFolders(root, skillRoot);
    skillsTruncated ||= folders.truncated;
    const names: string[] = [];
    for (const name of folders.names) {
      signal?.throwIfAborted();
      const found = await inspectFile(root, `${skillRoot}/${name}/SKILL.md`);
      // 一覧では「未確認」と示せないため、リンクの SKILL.md は数えない。
      if (!found || found.byteSize === null) continue;
      if (remaining === 0) {
        skillsTruncated = true;
        break;
      }
      remaining -= 1;
      names.push(name);
    }
    if (names.length > 0) skills.push({ root: skillRoot, names });
  }
  const current = await verifiedRoot(repo);
  if (current?.root !== root || !sameEntry(info, current.info)) return unavailable(repo.id);
  return { repoId: repo.id, available: true, files, skills, skillsTruncated };
}

export async function scanRepositoryInstructions(
  repo: ScanTarget,
  dataDir?: string,
  signal?: AbortSignal,
): Promise<RepositoryInstructions> {
  try {
    return await scan(repo, dataDir, signal);
  } catch {
    return unavailable(repo.id);
  }
}

/**
 * 期限後も OS の呼び出しが戻らないルート。ファイル操作は取り消せず、再走査を重ねると
 * libuv のスレッドを使い切るため、戻るまで新しい走査を始めない。
 */
const stalledRoots = new Set<string>();

function scanBeforeDeadline(
  repo: ScanTarget,
  dataDir: string | undefined,
  signal: AbortSignal,
): Promise<RepositoryInstructions> {
  const { id, rootPath } = repo;
  if (signal.aborted || stalledRoots.has(rootPath)) return Promise.resolve(unavailable(id));
  const running = scanRepositoryInstructions(repo, dataDir, signal);
  return new Promise((done) => {
    const expire = () => {
      stalledRoots.add(rootPath);
      void running.finally(() => stalledRoots.delete(rootPath));
      done(unavailable(id));
    };
    signal.addEventListener("abort", expire, { once: true });
    void running.then((result) => {
      signal.removeEventListener("abort", expire);
      done(result);
    });
  });
}

export async function scanProjectInstructions(
  repositories: readonly ScanTarget[],
  dataDir?: string,
  timeoutMs = SCAN_TIMEOUT_MS,
): Promise<readonly RepositoryInstructions[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const results = new Map<string, RepositoryInstructions>();
  await runWithConcurrency(repositories, REPOSITORY_SCAN_CONCURRENCY, async (repo) => {
    results.set(repo.id, await scanBeforeDeadline(repo, dataDir, signal));
  });
  return repositories.flatMap((repo) => results.get(repo.id) ?? []);
}
