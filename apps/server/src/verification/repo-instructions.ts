import { opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import {
  INSTRUCTION_FILE_PATHS,
  type InstructionFile,
  type InstructionSkillGroup,
  isHidden,
  MAX_INSTRUCTION_SKILL_NAME_LENGTH,
  MAX_INSTRUCTION_SKILLS_PER_REPOSITORY,
  type ProjectRepository,
  type RepositoryInstructions,
  SKILL_ROOT_PATHS,
} from "@anyprojects/contracts";
import { runWithConcurrency } from "../git/checkpoint.js";
import { checkWindowsParents, protectedSegment } from "../media/preview-path.js";
import { openVerifiedFile, resolveCanonicalRoot } from "../media/verified-open.js";
import type { OrchestratorState } from "../orchestrator/state-machine.js";
import { isControlKeyName, overlapsDaemonSecrets } from "../security/secret-paths.js";

const MAX_SKILL_DIR_ENTRIES = 500;
const REPOSITORY_SCAN_CONCURRENCY = 4;
const SAFE_SKILL_NAME_RE = /^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*$/u;

/** 公開中の Project に接続されたリポジトリだけを返す。`@chats` と `@global` は Project ではない。 */
export function instructionRepositories(
  state: Pick<OrchestratorState, "projects" | "repositories">,
  projectId: string,
): readonly ProjectRepository[] | null {
  const project = Object.hasOwn(state.projects, projectId) ? state.projects[projectId] : undefined;
  if (!project || isHidden(project)) return null;
  return Object.values(state.repositories).filter((repo) => repo.projectId === projectId);
}

/** 存在とサイズだけを確認する。開いたハンドルから本文は読まない。 */
async function inspectFile(
  root: string,
  path: string,
): Promise<{ byteSize: number | null } | null> {
  const opened = await openVerifiedFile({
    rootDir: root,
    relativePath: path,
    maxBytes: Number.MAX_SAFE_INTEGER,
    minBytes: 0,
  });
  if (opened.ok) {
    await opened.handle.close().catch(() => undefined);
    return { byteSize: opened.stat.size };
  }
  // リンク先は確認しない。エンジン側はリンクを辿るため、存在だけは伝える。
  return opened.reason === "symlink" || opened.reason === "hardlink" ? { byteSize: null } : null;
}

async function skillFolders(root: string, path: string) {
  const names: string[] = [];
  const dir = join(root, path);
  try {
    await checkWindowsParents(dir, root);
    if ((await realpath(dir)) !== dir) return { names, truncated: false };
    let visited = 0;
    for await (const entry of await opendir(dir)) {
      if (++visited > MAX_SKILL_DIR_ENTRIES) return { names: names.sort(), truncated: true };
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
    // ディレクトリがない場合と読めない場合は、どちらも検出なしとする。
  }
  return { names: names.sort(), truncated: false };
}

export async function scanRepositoryInstructions(
  repo: Pick<ProjectRepository, "id" | "rootPath">,
  dataDir?: string,
): Promise<RepositoryInstructions> {
  const unavailable = {
    repoId: repo.id,
    available: false,
    files: [],
    skills: [],
    skillsTruncated: false,
  };
  const root = await resolveCanonicalRoot(repo.rootPath);
  if (!root) return unavailable;
  if (dataDir) {
    const realDataDir = await realpath(dataDir).catch(() => dataDir);
    if (overlapsDaemonSecrets(root, realDataDir)) return unavailable;
  }

  const files: InstructionFile[] = [];
  for (const path of INSTRUCTION_FILE_PATHS) {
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
      if (!(await inspectFile(root, `${skillRoot}/${name}/SKILL.md`))) continue;
      if (remaining === 0) {
        skillsTruncated = true;
        break;
      }
      remaining -= 1;
      names.push(name);
    }
    if (names.length > 0) skills.push({ root: skillRoot, names });
  }
  return { repoId: repo.id, available: true, files, skills, skillsTruncated };
}

export async function scanProjectInstructions(
  repositories: readonly ProjectRepository[],
  dataDir?: string,
): Promise<readonly RepositoryInstructions[]> {
  const results = new Map<string, RepositoryInstructions>();
  await runWithConcurrency(repositories, REPOSITORY_SCAN_CONCURRENCY, async (repo) => {
    results.set(repo.id, await scanRepositoryInstructions(repo, dataDir));
  });
  return repositories.flatMap((repo) => results.get(repo.id) ?? []);
}
