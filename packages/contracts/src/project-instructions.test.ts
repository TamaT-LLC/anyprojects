import { describe, expect, it } from "vitest";
import { CHAT_SCOPE, GLOBAL_SCOPE, isReservedScope } from "./domain.js";
import {
  findClaudeOverride,
  INSTRUCTION_FILE_PATHS,
  isProjectInstructionsReply,
  resolveInstructionSupport,
  SKILL_ROOT_PATHS,
} from "./project-instructions.js";
import { isClientFrameAllowedForAuthContext, LOCAL_AUTH_CONTEXT } from "./remote.js";

const engines = ["claude", "codex", "antigravity", "grok"] as const;
const readers = (
  source: Parameters<typeof resolveInstructionSupport>[0],
  files: Parameters<typeof resolveInstructionSupport>[2] = [],
) => engines.filter((engine) => resolveInstructionSupport(source, engine, files) === "native");

describe("ルールファイルの対応表", () => {
  it("Shared Context は全エンジン、各ファイルは公式に対応するエンジンだけを示す", () => {
    expect(readers("sharedContext")).toEqual(engines);
    expect(readers("CLAUDE.md")).toEqual(["claude", "grok"]);
    expect(readers(".claude/CLAUDE.md")).toEqual(["claude"]);
    expect(readers("GEMINI.md")).toEqual(["antigravity"]);
    expect(readers(".agents/skills")).toEqual(["codex", "antigravity"]);
    expect(readers(".claude/skills")).toEqual(["claude", "grok"]);
    expect(readers(".gemini/GEMINI.md")).toEqual([]);
    expect(readers(".gemini/skills")).toEqual([]);
  });

  it("Claude は CLAUDE.md がないときだけ AGENTS.md を読む", () => {
    const agents = { path: "AGENTS.md", byteSize: 1 } as const;
    expect(readers("AGENTS.md", [agents])).toEqual(engines);
    expect(findClaudeOverride([agents, { path: "GEMINI.md", byteSize: 1 }])).toBeNull();
    for (const path of ["CLAUDE.md", ".claude/CLAUDE.md"] as const)
      for (const byteSize of [0, 1, null]) {
        const files = [agents, { path, byteSize }];
        expect(resolveInstructionSupport("AGENTS.md", "claude", files)).toBe("conditional");
        expect(resolveInstructionSupport("AGENTS.md", "codex", files)).toBe("native");
        expect(findClaudeOverride(files)).toEqual({ path, byteSize });
      }
  });

  it("CLAUDE.md がリンクでも、.claude/CLAUDE.md の実ファイルがあればそちらを根拠にする", () => {
    const link = { path: "CLAUDE.md", byteSize: null } as const;
    const file = { path: ".claude/CLAUDE.md", byteSize: 1 } as const;
    expect(findClaudeOverride([link, file])).toBe(file);
    expect(findClaudeOverride([link, { ...file, byteSize: null }])).toBe(link);
  });

  it("リンク先を確認していないファイルは、読み込むと断定しない", () => {
    const files = [{ path: "CLAUDE.md", byteSize: null }] as const;
    expect(engines.map((engine) => resolveInstructionSupport("CLAUDE.md", engine, files))).toEqual([
      "conditional",
      "none",
      "none",
      "conditional",
    ]);
  });
});

it("Project ID に使えない予約名を区別する", () => {
  expect([CHAT_SCOPE, GLOBAL_SCOPE].map(isReservedScope)).toEqual([true, true]);
  expect(["p", "", "chats", "@other"].some(isReservedScope)).toBe(false);
});

it("local と full だけに走査を許可する", () => {
  const frame = { t: "requestProjectInstructions", requestId: "r", projectId: "p" } as const;
  const remote = { mode: "remote", deviceId: "d", deviceName: "d" } as const;
  expect(isClientFrameAllowedForAuthContext(frame, LOCAL_AUTH_CONTEXT)).toBe(true);
  expect(isClientFrameAllowedForAuthContext(frame, { ...remote, scope: "full" })).toBe(true);
  expect(isClientFrameAllowedForAuthContext(frame, { ...remote, scope: "supervisor" })).toBe(false);
});

it("応答の形とパスを検証する", () => {
  const repo = {
    repoId: "r",
    available: true,
    files: INSTRUCTION_FILE_PATHS.map((path) => ({ path, byteSize: 1 })),
    skills: SKILL_ROOT_PATHS.map((root) => ({ root, names: ["review"] })),
    skillsTruncated: false,
  };
  const reply = (item: object) => ({
    t: "projectInstructions",
    requestId: "1",
    ok: true,
    projectId: "p",
    repositories: [item],
  });
  expect(isProjectInstructionsReply(reply(repo))).toBe(true);
  expect(
    isProjectInstructionsReply(reply({ ...repo, files: [{ path: "CLAUDE.md", byteSize: null }] })),
  ).toBe(true);
  for (const bad of [
    { ...repo, files: [{ path: "../.env", byteSize: 1 }] },
    { ...repo, files: [{ path: "AGENTS.md", byteSize: -1 }] },
    { ...repo, skills: [{ root: ".agents/skills", names: Array(51).fill("a") }] },
    { ...repo, skills: [{ root: ".agents/skills", names: ["a".repeat(65)] }] },
    { ...repo, repoId: 1 },
  ])
    expect(isProjectInstructionsReply(reply(bad))).toBe(false);
  expect(
    isProjectInstructionsReply({
      t: "projectInstructions",
      requestId: "1",
      ok: false,
      code: "NOT_FOUND",
    }),
  ).toBe(true);
  expect(isProjectInstructionsReply(null)).toBe(false);
});
