import type { EngineId } from "./engines.js";
import type { REMOTE_SCOPE_FORBIDDEN_ERROR_CODE } from "./remote.js";

/** リポジトリのルートから見た指示ファイル。これ以外のパスは検出も送信もしない。 */
export const INSTRUCTION_FILE_PATHS = [
  "AGENTS.md",
  "CLAUDE.md",
  ".claude/CLAUDE.md",
  "GEMINI.md",
  ".gemini/GEMINI.md",
] as const;
export type InstructionFilePath = (typeof INSTRUCTION_FILE_PATHS)[number];

export const SKILL_ROOT_PATHS = [".agents/skills", ".claude/skills", ".gemini/skills"] as const;
export type SkillRootPath = (typeof SKILL_ROOT_PATHS)[number];

export const MAX_INSTRUCTION_SKILLS_PER_REPOSITORY = 50;
export const MAX_INSTRUCTION_SKILL_NAME_LENGTH = 64;

export interface InstructionFile {
  readonly path: InstructionFilePath;
  /** `null` はシンボリックリンクなど、安全に開けず中身を確認していないもの。 */
  readonly byteSize: number | null;
}

export interface InstructionSkillGroup {
  readonly root: SkillRootPath;
  readonly names: readonly string[];
}

export interface RepositoryInstructions {
  readonly repoId: string;
  /** `false` はフォルダを開けなかったことを示す。ファイルがないこととは区別する。 */
  readonly available: boolean;
  readonly files: readonly InstructionFile[];
  readonly skills: readonly InstructionSkillGroup[];
  readonly skillsTruncated: boolean;
}

export interface ProjectInstructionsRequest {
  readonly t: "requestProjectInstructions";
  readonly requestId: string;
  readonly projectId: string;
}

export type ProjectInstructionsReply = {
  readonly t: "projectInstructions";
  readonly requestId: string;
} & (
  | {
      readonly ok: true;
      readonly projectId: string;
      readonly repositories: readonly RepositoryInstructions[];
    }
  | {
      readonly ok: false;
      readonly code: typeof REMOTE_SCOPE_FORBIDDEN_ERROR_CODE | "NOT_FOUND" | "BUSY";
    }
);

/** `conditional` は、同じリポジトリの他のファイルや、未確認のリンク先によっては読み込まれないもの。 */
export type InstructionSupport = "native" | "conditional" | "none";
export type InstructionSource = "sharedContext" | InstructionFilePath | SkillRootPath;

/**
 * 各エンジンの既定設定で、リポジトリ内のファイルが自動で読まれるかどうか。
 * 2026-12 時点の公式ドキュメントに記載があるものだけを `native` とする。
 * - Claude: https://code.claude.com/docs/en/memory.md#agents-md
 *   （`CLAUDE.md` のリンクは、リンク先がネットワーク上のパスのときなどに読まれない）
 *   （`CLAUDE.local.md` があるときも `AGENTS.md` を読まないが、個人用のため検出しない）
 * - Codex: https://developers.openai.com/codex/guides/agents-md, https://developers.openai.com/codex/skills
 * - Antigravity: https://antigravity.google/docs/customization-discovery/
 *   （`.gemini/` 以下はホームディレクトリ側だけを読む）
 * - Grok: https://docs.grok.com/build/features/project-rules.md,
 *   https://docs.grok.com/build/features/skills-plugins-marketplaces.md
 */
export const INSTRUCTION_ENGINE_SUPPORT: Readonly<
  Record<InstructionSource, Readonly<Record<EngineId, InstructionSupport>>>
> = {
  // AnyProjects が全エンジンのターンへ注入する。
  sharedContext: { claude: "native", codex: "native", antigravity: "native", grok: "native" },
  "AGENTS.md": { claude: "conditional", codex: "native", antigravity: "native", grok: "native" },
  "CLAUDE.md": { claude: "native", codex: "none", antigravity: "none", grok: "native" },
  ".claude/CLAUDE.md": { claude: "native", codex: "none", antigravity: "none", grok: "none" },
  "GEMINI.md": { claude: "none", codex: "none", antigravity: "native", grok: "none" },
  ".gemini/GEMINI.md": { claude: "none", codex: "none", antigravity: "none", grok: "none" },
  ".agents/skills": { claude: "none", codex: "native", antigravity: "native", grok: "none" },
  ".claude/skills": { claude: "native", codex: "none", antigravity: "none", grok: "native" },
  ".gemini/skills": { claude: "none", codex: "none", antigravity: "none", grok: "none" },
};

/**
 * Claude が `AGENTS.md` の代わりに読むファイル。実ファイルを優先する。
 * `byteSize` が `null` ならリンク先を確認していないため、`AGENTS.md` を読まないとは断定できない。
 */
export function findClaudeOverride(files: readonly InstructionFile[]): InstructionFile | null {
  const found = files.filter(({ path }) => path === "CLAUDE.md" || path === ".claude/CLAUDE.md");
  return found.find((file) => file.byteSize !== null) ?? found[0] ?? null;
}

/** 検出結果から、読み込みを確定できないものを `conditional` とする。 */
export function resolveInstructionSupport(
  source: InstructionSource,
  engine: EngineId,
  files: readonly InstructionFile[],
): InstructionSupport {
  const support = INSTRUCTION_ENGINE_SUPPORT[source][engine];
  if (support === "none") return "none";
  if (files.some((file) => file.path === source && file.byteSize === null)) return "conditional";
  return support === "conditional" && !findClaudeOverride(files) ? "native" : support;
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isRepositoryInstructions(value: unknown): value is RepositoryInstructions {
  if (!isRecord(value)) return false;
  const { repoId, available, files, skills, skillsTruncated } = value;
  return (
    typeof repoId === "string" &&
    typeof available === "boolean" &&
    typeof skillsTruncated === "boolean" &&
    Array.isArray(files) &&
    files.every(
      (file) =>
        isRecord(file) &&
        INSTRUCTION_FILE_PATHS.some((path) => path === file.path) &&
        (file.byteSize === null ||
          (typeof file.byteSize === "number" &&
            Number.isSafeInteger(file.byteSize) &&
            file.byteSize >= 0)),
    ) &&
    Array.isArray(skills) &&
    skills.every(
      (group) =>
        isRecord(group) &&
        SKILL_ROOT_PATHS.some((root) => root === group.root) &&
        Array.isArray(group.names) &&
        group.names.length <= MAX_INSTRUCTION_SKILLS_PER_REPOSITORY &&
        group.names.every(
          (name) => typeof name === "string" && name.length <= MAX_INSTRUCTION_SKILL_NAME_LENGTH,
        ),
    )
  );
}

/** リモートのデーモンから届く値を画面に渡す前に確認する。 */
export function isProjectInstructionsReply(value: unknown): value is ProjectInstructionsReply {
  if (!isRecord(value) || value.t !== "projectInstructions" || typeof value.requestId !== "string")
    return false;
  return value.ok === true
    ? typeof value.projectId === "string" &&
        Array.isArray(value.repositories) &&
        value.repositories.every(isRepositoryInstructions)
    : value.ok === false && typeof value.code === "string";
}
