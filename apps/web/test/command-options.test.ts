import { describe, expect, it } from "vitest";
import {
  applyComposerCommandToDraft,
  buildComposerCommandOptions,
  extractLeadingTriggerQuery,
  filterComposerCommandOptions,
  isCommandCatalog,
  prioritizeRecentCommands,
} from "../src/command-options.js";

describe("Composer Command & Skill Options", () => {
  it("validates commandCatalog payloads strictly", () => {
    expect(
      isCommandCatalog({
        claude: {
          commands: [
            {
              name: "create-pr",
              trigger: "/create-pr",
              kind: "skill",
              source: "user",
              description: "Create pull request",
              argumentHint: "[base]",
            },
          ],
        },
      }),
    ).toBe(true);

    expect(isCommandCatalog(null)).toBe(false);
    expect(isCommandCatalog({ unknown: { commands: [] } })).toBe(false);
    expect(
      isCommandCatalog({
        claude: {
          commands: [
            {
              name: "bad name",
              kind: "command",
              source: "builtin",
              description: "has space",
            },
          ],
        },
      }),
    ).toBe(false);
    expect(
      isCommandCatalog({
        codex: {
          commands: [
            {
              name: "compact",
              kind: "other",
              source: "builtin",
              description: "bad kind",
            },
          ],
        },
      }),
    ).toBe(false);
  });

  it("extracts leading / and Codex $ trigger queries while ignoring paths and arguments", () => {
    expect(extractLeadingTriggerQuery("/", false)).toEqual({
      prefix: "/",
      token: "/",
      query: "",
      start: 0,
      end: 1,
    });
    expect(extractLeadingTriggerQuery("  /cr", false)).toEqual({
      prefix: "/",
      token: "/cr",
      query: "cr",
      start: 2,
      end: 5,
    });
    expect(extractLeadingTriggerQuery("$cross", true)).toEqual({
      prefix: "$",
      token: "$cross",
      query: "cross",
      start: 0,
      end: 6,
    });
    expect(extractLeadingTriggerQuery("$cross", false)).toBeNull();
    expect(extractLeadingTriggerQuery("/etc/hosts", false)).toBeNull();
    expect(extractLeadingTriggerQuery("/compact ", false)).toBeNull();
    expect(extractLeadingTriggerQuery("hello /compact", false)).toBeNull();
  });

  it("builds options scoped by chat vs workspace and deduplicates triggers", () => {
    const engineCommands = [
      {
        name: "compact",
        trigger: "/compact",
        kind: "command" as const,
        source: "builtin" as const,
        description: "Compact context",
      },
      {
        name: "create-pr",
        trigger: "/create-pr",
        kind: "skill" as const,
        source: "user" as const,
        description: "Create PR",
      },
      {
        name: "local-check",
        trigger: "/local-check",
        kind: "skill" as const,
        source: "project" as const,
        description: "Local check",
      },
      {
        name: "btw",
        trigger: "/btw",
        kind: "command" as const,
        source: "session" as const,
        description: "Shadowed in project",
      },
    ];

    const chatOptions = buildComposerCommandOptions({
      includeWorkspaceCommands: false,
      engineCommands,
    });
    expect(chatOptions.some((o) => o.category === "workspace")).toBe(false);
    expect(chatOptions.map((o) => o.trigger)).toEqual([
      "/local-check",
      "/create-pr",
      "/btw",
      "/compact",
    ]);

    const projectOptions = buildComposerCommandOptions({
      includeWorkspaceCommands: true,
      engineCommands,
    });
    expect(projectOptions.slice(0, 4).map((o) => o.trigger)).toEqual([
      "/btw",
      "/ask",
      "/fork",
      "/arena",
    ]);
    expect(projectOptions.filter((o) => o.trigger === "/btw")).toHaveLength(1);
  });

  it("filters and ranks commands/skills including Japanese descriptions and Codex $skills", () => {
    const options = buildComposerCommandOptions({
      includeWorkspaceCommands: true,
      engineCommands: [
        {
          name: "$cross-review",
          trigger: "$cross-review",
          kind: "skill",
          source: "user",
          description: "クロスモデル・コードレビューを実行",
        },
        {
          name: "create-pr",
          trigger: "/create-pr",
          kind: "skill",
          source: "project",
          description: "Create a GitHub pull request",
        },
        {
          name: "compact",
          trigger: "/compact",
          kind: "command",
          source: "builtin",
          description: "Summarize conversation",
        },
      ],
    });

    // Searching with `/` in Codex still finds `$cross-review`
    const crossMatches = filterComposerCommandOptions(options, "cross", "/");
    expect(crossMatches.map((o) => o.trigger)).toEqual(["$cross-review"]);

    // Searching with `$` restricts to `$` skills
    const dollarMatches = filterComposerCommandOptions(options, "", "$");
    expect(dollarMatches.map((o) => o.trigger)).toEqual(["$cross-review"]);

    // Japanese description search
    const jpMatches = filterComposerCommandOptions(options, "レビュー", "/");
    expect(jpMatches.map((o) => o.trigger)).toEqual(["$cross-review"]);

    // Boundary match ranks `create-pr` first for `pr`
    const prMatches = filterComposerCommandOptions(options, "pr", "/");
    expect(prMatches[0]?.trigger).toBe("/create-pr");
  });

  it("ranks prefix-matching built-in /review above same-named Codex $review skill", () => {
    const options = buildComposerCommandOptions({
      includeWorkspaceCommands: false,
      engineCommands: [
        {
          name: "$review",
          trigger: "$review",
          kind: "skill",
          source: "user",
          description: "Custom user review skill",
        },
        {
          name: "review",
          trigger: "/review",
          kind: "command",
          source: "builtin",
          description: "Built-in Codex review",
        },
      ],
    });

    // Exact `/review` input must place `/review` first so Enter dispatches `/review` instead of `$review`
    const exactSlashMatches = filterComposerCommandOptions(options, "review", "/");
    expect(exactSlashMatches.map((o) => o.trigger)).toEqual(["/review", "$review"]);

    // Partial `/re` prefix input also prefers `/review` ahead of `$review`
    const partialSlashMatches = filterComposerCommandOptions(options, "re", "/");
    expect(partialSlashMatches.map((o) => o.trigger)).toEqual(["/review", "$review"]);

    // `$review` input stays scoped to `$` skill
    const dollarMatches = filterComposerCommandOptions(options, "review", "$");
    expect(dollarMatches.map((o) => o.trigger)).toEqual(["$review"]);
  });

  it("applies selected command/skill to draft while preserving arguments", () => {
    const built = buildComposerCommandOptions({
      includeWorkspaceCommands: true,
      engineCommands: [
        {
          name: "create-pr",
          trigger: "/create-pr",
          kind: "skill",
          source: "user",
          description: "Create PR",
        },
        {
          name: "$cross-review",
          trigger: "$cross-review",
          kind: "skill",
          source: "user",
          description: "Cross review",
        },
      ],
    });
    const workspaceAsk = built.find((o) => o.trigger === "/ask");
    const skillCreatePr = built.find((o) => o.trigger === "/create-pr");
    const codexSkill = built.find((o) => o.trigger === "$cross-review");

    expect(workspaceAsk && skillCreatePr && codexSkill).toBeTruthy();
    if (!workspaceAsk || !skillCreatePr || !codexSkill) return;

    expect(applyComposerCommandToDraft("/as Check auth", workspaceAsk)).toBe("/ask Check auth");
    expect(applyComposerCommandToDraft("/cr", skillCreatePr)).toBe("/create-pr ");
    expect(applyComposerCommandToDraft("/cr fix auth", skillCreatePr)).toBe("/create-pr fix auth");
    expect(applyComposerCommandToDraft("$cro check diff", codexSkill)).toBe(
      "$cross-review check diff",
    );
    expect(applyComposerCommandToDraft("check diff", codexSkill)).toBe("$cross-review check diff");

    const workspaceFork = built.find((o) => o.trigger === "/fork");
    expect(workspaceFork).toBeTruthy();
    if (workspaceFork) {
      expect(applyComposerCommandToDraft("/new", workspaceFork)).toBe("/fork ");
      expect(applyComposerCommandToDraft("/new Fix login", workspaceFork)).toBe("/fork Fix login");
      expect(applyComposerCommandToDraft("/etc/hosts check", workspaceFork)).toBe(
        "/fork /etc/hosts check",
      );
    }
  });
});

it("promotes recent commands without reintroducing unavailable or duplicate entries", () => {
  const options = buildComposerCommandOptions({
    includeWorkspaceCommands: true,
    engineCommands: [],
  });
  const ranked = prioritizeRecentCommands(options, [
    "stale",
    "workspace:/arena",
    "workspace:/ask",
    "workspace:/arena",
  ]);
  expect(ranked.map((option) => option.trigger)).toEqual(["/arena", "/ask", "/btw", "/fork"]);
  expect(options[0]?.trigger).toBe("/btw");
});
