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
/** ルートから対象までの各階層。途中のフォルダだけが差し替わった場合も検出する。 */
type DirectoryChain = readonly [BigIntStats, ...BigIntStats[]];

interface RootScan {
  readonly identity: string;
  readonly found: Omit<RepositoryInstructions, "repoId">;
}

const UNAVAILABLE: RootScan["found"] = {
  available: false,
  files: [],
  skills: [],
  skillsTruncated: false,
};

const sameChain = (a: DirectoryChain, b: DirectoryChain | null) =>
  b !== null &&
  a.length === b.length &&
  a.every((info, index) => info.dev === b[index]?.dev && info.ino === b[index]?.ino);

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
async function verifiedDirectory(root: string, path: string): Promise<DirectoryChain | null> {
  const inspect = async (dir: string) => {
    const info = await lstat(dir, { bigint: true }).catch(() => null);
    return info?.isDirectory() ? info : null;
  };
  const first = await inspect(root);
  if (!first) return null;
  const chain: [BigIntStats, ...BigIntStats[]] = [first];
  let current = root;
  for (const segment of path === "." ? [] : path.split("/")) {
    current = join(current, segment);
    const info = await inspect(current);
    if (!info) return null;
    chain.push(info);
  }
  return (await realpath(current).catch(() => null)) === current ? chain : null;
}

/** 登録時に確定した実体のパスだけを受け付ける。ルートやその親がリンクに置き換わったら開かない。 */
async function verifiedRoot(path: string) {
  const root = await resolveCanonicalRoot(path, { rejectSymlinkRoot: true });
  if (!root || relative(root, path) !== "") return null;
  const chain = await verifiedDirectory(root, ".");
  return chain && { root, chain };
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
  if (!sameChain(parent, await verifiedDirectory(root, parentPath))) return null;
  // リンクはリポジトリ内に名前があることだけを伝え、リンク先の有無やサイズは返さない。
  return { byteSize: opened.ok ? opened.stat.size : null };
}

async function skillFolders(root: string, path: string) {
  const chain = await verifiedDirectory(root, path);
  if (!chain) return null;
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
    return null;
  }
  return { chain, names: names.sort(), truncated };
}

async function scanRoot(
  { root, chain }: NonNullable<Awaited<ReturnType<typeof verifiedRoot>>>,
  dataDir: string | undefined,
  signal: AbortSignal,
): Promise<RootScan | null> {
  if (dataDir) {
    const realDataDir = await realpath(dataDir).catch(() => dataDir);
    if (overlapsDaemonSecrets(root, realDataDir)) return null;
  }

  const files: InstructionFile[] = [];
  for (const path of INSTRUCTION_FILE_PATHS) {
    signal.throwIfAborted();
    const found = await inspectFile(root, path);
    if (found) files.push({ path, byteSize: found.byteSize });
  }

  const skills: InstructionSkillGroup[] = [];
  let remaining = MAX_INSTRUCTION_SKILLS_PER_REPOSITORY;
  let skillsTruncated = false;
  for (const skillRoot of SKILL_ROOT_PATHS) {
    signal.throwIfAborted();
    const folders = await skillFolders(root, skillRoot);
    if (!folders) continue;
    const names: string[] = [];
    let truncated = folders.truncated;
    for (const name of folders.names) {
      signal.throwIfAborted();
      const found = await inspectFile(root, `${skillRoot}/${name}/SKILL.md`);
      // 一覧では「未確認」と示せないため、リンクの SKILL.md は数えない。
      if (!found || found.byteSize === null) continue;
      if (names.length === remaining) {
        truncated = true;
        break;
      }
      names.push(name);
    }
    // 一覧の取得から SKILL.md の確認までに差し替わったものは、別のフォルダの結果が混ざる。
    if (!sameChain(folders.chain, await verifiedDirectory(root, skillRoot))) continue;
    skillsTruncated ||= truncated;
    remaining -= names.length;
    if (names.length > 0) skills.push({ root: skillRoot, names });
  }
  const current = await verifiedRoot(root);
  if (!sameChain(chain, current?.chain ?? null)) return null;
  return {
    identity: localFolderIdentity(chain[0]),
    found: { available: true, files, skills, skillsTruncated },
  };
}

const whenAborted = (signal: AbortSignal) =>
  new Promise<null>((done) => {
    signal.addEventListener("abort", () => done(null), { once: true });
  });

interface ActiveScan {
  /** OS の呼び出しがすべて戻ると決まる。 */
  readonly running: Promise<RootScan | null>;
  /** 走査を始めた要求の期限を過ぎると `null` に決まり、後の要求を待たせない。 */
  readonly outcome: Promise<RootScan | null>;
}

/**
 * 走査中のルート。ファイル操作は取り消せず、応答しないフォルダへの走査を重ねると libuv の
 * スレッドを使い切る。そのため接続や登録が違っても共有し、期限後も OS の呼び出しが戻るまで残す。
 */
const activeScans = new Map<string, ActiveScan>();

function sharedRootScan(
  rootPath: string,
  dataDir: string | undefined,
  signal: AbortSignal,
  deadline: Promise<null>,
): Promise<RootScan | null> {
  const path = resolve(rootPath);
  const keyOf = (root: string) => JSON.stringify([root, dataDir]);
  const active = activeScans.get(keyOf(path));
  if (active) return active.outcome;

  const keys = new Set([keyOf(path)]);
  let join: (outcome: Promise<RootScan | null>) => void = () => {};
  const joined = new Promise<RootScan | null>((done) => {
    join = done;
  });
  const run = async () => {
    const verified = await verifiedRoot(path);
    if (!verified) return null;
    signal.throwIfAborted();
    // Windows では表記の違うパスが同じルートを指すため、実体のパスでも照合する。
    const key = keyOf(verified.root);
    const other = activeScans.get(key);
    if (other && other !== entry) {
      // 合流先がすでに期限切れなら、こちらも待たずに終える。
      join(other.outcome);
      return other.running;
    }
    activeScans.set(key, entry);
    keys.add(key);
    return scanRoot(verified, dataDir, signal);
  };
  const running = run()
    .catch(() => null)
    .finally(() => {
      for (const key of keys) activeScans.delete(key);
    });
  const entry: ActiveScan = { running, outcome: Promise.race([running, joined, deadline]) };
  activeScans.set(keyOf(path), entry);
  return entry.outcome;
}

/** 共有した結果でも、接続時と別のフォルダに差し替わったかは登録ごとに確認する。 */
function describeRepository(repo: ScanTarget, scan: RootScan | null): RepositoryInstructions {
  const replaced =
    repo.kind === "folder" && repo.checkoutIdentity && repo.checkoutIdentity !== scan?.identity;
  return { repoId: repo.id, ...(scan && !replaced ? scan.found : UNAVAILABLE) };
}

export async function scanProjectInstructions(
  repositories: readonly ScanTarget[],
  dataDir?: string,
  timeoutMs = SCAN_TIMEOUT_MS,
): Promise<readonly RepositoryInstructions[]> {
  const signal = AbortSignal.timeout(timeoutMs);
  const deadline = whenAborted(signal);
  const results = new Map<string, RepositoryInstructions>();
  await runWithConcurrency(repositories, REPOSITORY_SCAN_CONCURRENCY, async (repo) => {
    const scan = signal.aborted
      ? null
      : await Promise.race([sharedRootScan(repo.rootPath, dataDir, signal, deadline), deadline]);
    results.set(repo.id, describeRepository(repo, scan));
  });
  return repositories.flatMap((repo) => results.get(repo.id) ?? []);
}
