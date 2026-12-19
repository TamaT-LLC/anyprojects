import { describe, expect, it } from "vitest";
import {
  formatCompactPermissionCommand,
  isPlaceholderToolSummary,
  normalizeRelativeDotDotNoise,
  normalizeToolCallDisplay,
  stripRedundantWorktreePrefix,
} from "./tool-display.js";

describe("tool-display normalization", () => {
  it("detects empty placeholder tool summaries", () => {
    expect(isPlaceholderToolSummary("Bash", "")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "Terminal: {}")).toBe(true);
    expect(isPlaceholderToolSummary("Agent", "Task: {}")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "{}")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "Bash")).toBe(true);
    expect(isPlaceholderToolSummary("Bash", "git status --short")).toBe(false);
  });

  it("strips exact and generic worktree cd prefixes and mise PATH exports", () => {
    const wt = "/Users/dev/Library/Application Support/anyprojects/worktrees/proj1/th1";
    const exact = stripRedundantWorktreePrefix(`cd "${wt}" && git status --short`, wt);
    expect(exact).toEqual({ command: "git status --short", strippedPrefix: true });

    const generic = stripRedundantWorktreePrefix(
      'cd "/Users/dev/Library/Application Support/anyprojects/worktrees/projA/threadB" && export PATH=$HOME/.local/share/mise/installs/node/24/bin:$PATH; pnpm test',
    );
    expect(generic).toEqual({ command: "pnpm test", strippedPrefix: true });

    const untouched = stripRedundantWorktreePrefix("git diff --stat");
    expect(untouched).toEqual({ command: "git diff --stat", strippedPrefix: false });
  });

  it("compacts excessive relative dot-dot path noise", () => {
    expect(normalizeRelativeDotDotNoise("File ../../../../../../.gemini/cli/mcp/foo.json")).toBe(
      "File …/.gemini/cli/mcp/foo.json",
    );
    expect(normalizeRelativeDotDotNoise("../../src/index.ts")).toBe("../../src/index.ts");
  });

  it("normalizes Codex raw shell command toolName and prefers rawInput.command over Terminal placeholder", () => {
    const longCmd =
      "export PATH=$HOME/.local/share/mise/installs/node/24/bin:$PATH; git status --short && pnpm check";
    const codex = normalizeToolCallDisplay({
      toolName: longCmd,
      title: "",
      toolKind: "execute",
    });
    expect(codex.toolName).toBe("exec_command");
    expect(codex.inputSummary).toBe("git status --short && pnpm check");

    const claudeUpdated = normalizeToolCallDisplay({
      toolName: "Bash",
      title: "Terminal",
      toolKind: "execute",
      rawInput: {
        command:
          'cd "/Users/dev/Library/Application Support/anyprojects/worktrees/p1/t1" && git log -n 5',
      },
    });
    expect(claudeUpdated.toolName).toBe("Bash");
    expect(claudeUpdated.inputSummary).toBe("git log -n 5");
  });

  it("formats compact permission commands with display-only category badges", () => {
    const wt = "/Users/dev/Library/Application Support/anyprojects/worktrees/p1/t1";
    const ro = formatCompactPermissionCommand(
      `cd "${wt}" && git status --short && ls docs: {"command":"cd \\"${wt}\\" && git status --short && ls docs"}`,
      wt,
    );
    expect(ro.primaryCommand).toBe("git status --short && ls docs");
    expect(ro.category).toBe("read_only");
    expect(ro.hadPrefixStripped).toBe(true);

    expect(formatCompactPermissionCommand("git push origin main").category).toBe("network");
    expect(formatCompactPermissionCommand("Write /tmp/foo.ts").category).toBe("edit");
    expect(formatCompactPermissionCommand("[MCP: freee-mcp] freee_api_get").category).toBe("mcp");
    expect(formatCompactPermissionCommand("pnpm test").category).toBe("execute");

    // Never hide actual command behind a generic title like "Bash"
    const hiddenCmd = formatCompactPermissionCommand('Bash: {"command":"git reset --hard"}');
    expect(hiddenCmd.primaryCommand).toBe("git reset --hard");
    expect(hiddenCmd.category).toBe("execute");

    // Never mark mutating git branch / find / sed / awk flags as Read-only
    expect(formatCompactPermissionCommand("git branch -D feature").category).toBe("execute");
    expect(formatCompactPermissionCommand("git branch -m old new").category).toBe("execute");
    expect(formatCompactPermissionCommand("find . -delete").category).toBe("execute");
    expect(formatCompactPermissionCommand("find . -exec rm {} +").category).toBe("execute");
    expect(formatCompactPermissionCommand("git tag -d v1.0").category).toBe("execute");
    expect(formatCompactPermissionCommand("git branch --show-current").category).toBe("read_only");
    expect(formatCompactPermissionCommand("find src -name '*.ts'").category).toBe("read_only");
  });
});
