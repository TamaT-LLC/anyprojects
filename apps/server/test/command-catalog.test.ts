import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isClientFrameAllowedForAuthContext, LOCAL_AUTH_CONTEXT } from "@anyprojects/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createCommandCatalog,
  parseMarkdownFrontmatter,
  scanEngineCommands,
  withSessionCommands,
} from "../src/runtime/command-catalog.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Command & Skill Catalog", () => {
  it("parses single-line, multiline YAML frontmatter, argument-hint, and body fallback", () => {
    const multiline = `---
name: cross-review
description: >-
  Run local cross-model review
  with zero extra cost.
argument-hint: "[--base main]"
---

# Cross Review
`;
    expect(parseMarkdownFrontmatter(multiline)).toEqual({
      name: "cross-review",
      description: "Run local cross-model review with zero extra cost.",
      argumentHint: "[--base main]",
    });

    const literalBlock = `---
name: deploy-check
description: |
  Verify build
  and tests
argumentHint: <env>
---
Body line`;
    expect(parseMarkdownFrontmatter(literalBlock)).toEqual({
      name: "deploy-check",
      description: "Verify build and tests",
      argumentHint: "<env>",
    });

    const noFrontmatter = `## Create Pull Request

Check git status and run tests before opening a PR.
`;
    expect(parseMarkdownFrontmatter(noFrontmatter)).toEqual({
      description: "Create Pull Request",
    });
  });

  it("scans project and user commands/skills for claude, codex, antigravity, and grok without leaking paths", async () => {
    const root = makeTempDir("cmd-catalog-");
    const home = join(root, "home");
    const repo = join(root, "repo");
    const sharedSkillTarget = join(root, "shared-skills", "shared-audit");

    mkdirSync(sharedSkillTarget, { recursive: true });
    writeFileSync(
      join(sharedSkillTarget, "SKILL.md"),
      "---\nname: shared-audit\ndescription: Shared security audit\n---\n",
    );

    // Claude project + user
    mkdirSync(join(repo, ".claude", "commands", "git"), { recursive: true });
    writeFileSync(join(repo, ".claude", "commands", "README.md"), "# Ignore me\n");
    writeFileSync(
      join(repo, ".claude", "commands", "git", "commit.md"),
      "---\ndescription: Commit staged files\nargument-hint: <message>\n---\n",
    );
    mkdirSync(join(repo, ".claude", "commands", "bad name"), { recursive: true });
    writeFileSync(join(repo, ".claude", "commands", "bad name", "x.md"), "# Ignored\n");
    mkdirSync(join(repo, ".claude", "skills", "deploy"), { recursive: true });
    writeFileSync(
      join(repo, ".claude", "skills", "deploy", "SKILL.md"),
      "---\nname: deploy\ndescription: Project deploy workflow\n---\n",
    );
    mkdirSync(join(home, ".claude", "commands"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "commands", "create-pr.md"),
      "## Create PR\nCreate pull request\n",
    );
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(sharedSkillTarget, join(home, ".claude", "skills", "shared-audit"), "dir");

    const claudeCommands = await scanEngineCommands("claude", {
      repoRoots: [repo],
      homeDir: home,
      env: {},
    });
    expect(claudeCommands.find((c) => c.name === "git:commit")).toEqual({
      name: "git:commit",
      trigger: "/git:commit",
      kind: "command",
      source: "project",
      description: "Commit staged files",
      argumentHint: "<message>",
    });
    expect(claudeCommands.find((c) => c.name === "deploy")).toMatchObject({
      trigger: "/deploy",
      kind: "skill",
      source: "project",
      description: "Project deploy workflow",
    });
    expect(claudeCommands.find((c) => c.name === "create-pr")).toMatchObject({
      trigger: "/create-pr",
      kind: "command",
      source: "user",
      description: "Create PR",
    });
    expect(claudeCommands.find((c) => c.name === "shared-audit")).toMatchObject({
      trigger: "/shared-audit",
      kind: "skill",
      source: "user",
    });
    expect(claudeCommands.some((c) => c.name.toLowerCase() === "readme")).toBe(false);
    expect(claudeCommands.some((c) => c.name === "compact" && c.source === "builtin")).toBe(true);
    expect(JSON.stringify(claudeCommands)).not.toContain(root);

    // Codex project + user skills & prompts
    mkdirSync(join(repo, ".agents", "skills", "repo-lint"), { recursive: true });
    writeFileSync(
      join(repo, ".agents", "skills", "repo-lint", "SKILL.md"),
      "---\nname: repo-lint\ndescription: Run repo lint\n---\n",
    );
    mkdirSync(join(home, ".codex", "prompts"), { recursive: true });
    writeFileSync(join(home, ".codex", "prompts", "create-pr.md"), "## Custom PR prompt\n");
    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    symlinkSync(sharedSkillTarget, join(home, ".agents", "skills", "shared-audit"), "dir");

    const codexCommands = await scanEngineCommands("codex", {
      repoRoots: [repo],
      homeDir: home,
      env: {},
    });
    expect(codexCommands.find((c) => c.trigger === "$repo-lint")).toMatchObject({
      name: "$repo-lint",
      kind: "skill",
      source: "project",
    });
    expect(codexCommands.find((c) => c.trigger === "$shared-audit")).toMatchObject({
      name: "$shared-audit",
      kind: "skill",
      source: "user",
    });
    // Unsupported ~/.codex/prompts/*.md are not surfaced because codex-acp does not expand /prompts:*
    expect(codexCommands.some((c) => c.trigger === "/prompts:create-pr")).toBe(false);
    expect(codexCommands.some((c) => c.name === "logout")).toBe(false);

    // Antigravity workflows + skills
    mkdirSync(join(repo, ".agent", "workflows"), { recursive: true });
    writeFileSync(
      join(repo, ".agent", "workflows", "release.md"),
      "---\ndescription: Release workflow\n---\n",
    );
    mkdirSync(join(home, ".gemini", "antigravity", "global_workflows"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity", "global_workflows", "check-review.md"),
      "---\ndescription: Check PR review\n---\n",
    );
    const agyCommands = await scanEngineCommands("antigravity", {
      repoRoots: [repo],
      homeDir: home,
      env: {},
    });
    expect(agyCommands.find((c) => c.name === "release")).toMatchObject({
      trigger: "/release",
      kind: "command",
      source: "project",
      description: "Release workflow",
    });
    expect(agyCommands.find((c) => c.name === "check-review")).toMatchObject({
      trigger: "/check-review",
      kind: "command",
      source: "user",
      description: "Check PR review",
    });

    // Grok commands + skills
    mkdirSync(join(home, ".grok", "managed-skills", "loop"), { recursive: true });
    writeFileSync(
      join(home, ".grok", "managed-skills", "loop", "SKILL.md"),
      "---\nname: loop\ndescription: Loop task\n---\n",
    );
    const grokCommands = await scanEngineCommands("grok", {
      repoRoots: [repo],
      homeDir: home,
      env: {},
    });
    expect(grokCommands.find((c) => c.name === "loop")).toMatchObject({
      trigger: "/loop",
      kind: "skill",
      source: "user",
    });
  });

  it("merges live ACP session commands while keeping disk project/user sources and dropping builtins", () => {
    const base = {
      claude: {
        commands: [
          {
            name: "deploy",
            trigger: "/deploy",
            kind: "skill" as const,
            source: "project" as const,
            description: "Project deploy",
          },
          {
            name: "extra-local",
            trigger: "/extra-local",
            kind: "command" as const,
            source: "user" as const,
            description: "Local user cmd",
          },
          {
            name: "compact",
            trigger: "/compact",
            kind: "command" as const,
            source: "builtin" as const,
            description: "Static compact",
          },
        ],
      },
    };

    const merged = withSessionCommands(base, {
      engine: "claude",
      commands: [
        { name: "deploy", description: "Live deploy desc", inputHint: "<env>", isSkill: true },
        { name: "mcp", description: "Manage MCP" },
      ],
    });

    expect(merged.claude?.commands).toEqual([
      {
        name: "deploy",
        trigger: "/deploy",
        kind: "skill",
        source: "project",
        description: "Live deploy desc",
        argumentHint: "<env>",
      },
      {
        name: "mcp",
        trigger: "/mcp",
        kind: "command",
        source: "session",
        description: "Manage MCP",
      },
      {
        name: "extra-local",
        trigger: "/extra-local",
        kind: "command",
        source: "user",
        description: "Local user cmd",
      },
    ]);
    // Unchanged when session has no live commands
    expect(withSessionCommands(base, { engine: "claude", commands: [] })).toBe(base);
  });

  it("caches and deduplicates concurrent command catalog requests per (engine, repoRoots) and enforces remote auth scope", async () => {
    const load = vi.fn(async () => [
      {
        name: "compact",
        trigger: "/compact",
        kind: "command" as const,
        source: "builtin" as const,
        description: "Compact",
      },
    ]);
    const catalog = createCommandCatalog(load);

    const a = catalog("claude", ["/tmp/repo-a"]);
    const b = catalog("claude", ["/tmp/repo-a"]);
    expect(a).toBe(b);
    expect(await a).toHaveProperty("claude");
    expect(load).toHaveBeenCalledTimes(1);

    await catalog("claude", ["/tmp/repo-b"]);
    expect(load).toHaveBeenCalledTimes(2);

    const request = { t: "requestCommandCatalog", engine: "claude", requestId: "1" } as const;
    const device = { mode: "remote", deviceName: "phone", deviceId: "dev-1" } as const;
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "supervisor" })).toBe(
      false,
    );
    expect(isClientFrameAllowedForAuthContext(request, { ...device, scope: "full" })).toBe(true);
    expect(isClientFrameAllowedForAuthContext(request, LOCAL_AUTH_CONTEXT)).toBe(true);
  });

  it("enforces prefix-inclusive max length and surrogate-safe truncation", async () => {
    const root = makeTempDir("cmd-boundary-");
    const home = join(root, "home");
    const long128Name = "a".repeat(128);
    const max127Name = "b".repeat(127);
    mkdirSync(join(home, ".codex", "skills", long128Name), { recursive: true });
    writeFileSync(
      join(home, ".codex", "skills", long128Name, "SKILL.md"),
      "---\ndescription: Too long with dollar prefix\n---\n",
    );
    mkdirSync(join(home, ".codex", "skills", max127Name), { recursive: true });
    const emojiHint = `${"x".repeat(119)}🚀tail`;
    writeFileSync(
      join(home, ".codex", "skills", max127Name, "SKILL.md"),
      `---\ndescription: Safe emoji ${"🔥".repeat(130)}\nargument-hint: "${emojiHint}"\n---\n`,
    );

    const commands = await scanEngineCommands("codex", { homeDir: home, env: {} });
    expect(commands.some((c) => c.name === `$${long128Name}`)).toBe(false);
    const valid = commands.find((c) => c.name === `$${max127Name}`);
    expect(valid).toBeDefined();
    expect(valid?.name.length).toBe(128);
    expect(valid?.description.length).toBeLessThanOrEqual(240);
    expect(valid?.argumentHint?.length).toBeLessThanOrEqual(120);
    expect(/\p{C}/u.test(valid?.description ?? "")).toBe(false);
    expect(/\p{C}/u.test(valid?.argumentHint ?? "")).toBe(false);
  });

  it("keeps Codex $review skill distinct from builtin /review command", async () => {
    const root = makeTempDir("cmd-codex-collision-");
    const home = join(root, "home");
    mkdirSync(join(home, ".codex", "skills", "review"), { recursive: true });
    writeFileSync(
      join(home, ".codex", "skills", "review", "SKILL.md"),
      "---\nname: review\ndescription: Custom review skill\n---\n",
    );

    const diskCommands = await scanEngineCommands("codex", { homeDir: home, env: {} });
    expect(diskCommands.find((c) => c.trigger === "$review")).toMatchObject({
      kind: "skill",
      source: "user",
      description: "Custom review skill",
    });
    expect(diskCommands.find((c) => c.trigger === "/review")).toMatchObject({
      kind: "command",
      source: "builtin",
    });

    const merged = withSessionCommands(
      { codex: { commands: diskCommands } },
      {
        engine: "codex",
        commands: [
          { name: "$review", description: "Live custom review skill", isSkill: true },
          { name: "review", description: "Live builtin review" },
        ],
      },
    );
    expect(merged.codex?.commands.find((c) => c.trigger === "$review")).toMatchObject({
      kind: "skill",
      source: "user",
    });
    expect(merged.codex?.commands.find((c) => c.trigger === "/review")).toMatchObject({
      kind: "command",
      source: "session",
    });
  });
});
