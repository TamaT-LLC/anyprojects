import type { Dirent } from "node:fs";
import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { AcpAvailableCommand } from "@anyprojects/acp-adapters";
import type {
  CommandCatalog,
  EngineCommandOption,
  EngineId,
  SlashCommandKind,
  SlashCommandSource,
} from "@anyprojects/contracts";

const MAX_COMMANDS = 256;
const MAX_READ_BYTES = 16 * 1024;
const MAX_COMMAND_DEPTH = 3;
const CACHE_TTL_MS = 15_000;
const MAX_CACHE_ENTRIES = 64;

const SAFE_COMMAND_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/;
const CONTROL_CHAR_G_RE = /\p{C}+/gu;
const COLLAPSE_WS_RE = /\s+/g;
const BLOCK_SCALAR_RE = /^([>|])([-+])?$/;
const KEY_VAL_RE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;

export interface ParsedMarkdownFrontmatter {
  readonly name?: string;
  readonly description?: string;
  readonly argumentHint?: string;
}

function clampUtf16Safe(text: string, maxUnits: number): string {
  if (text.length <= maxUnits) {
    return text;
  }
  let end = maxUnits;
  if (end > 0) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sanitizeInlineText(raw: string, maxLength: number): string {
  const cleaned = raw.replace(CONTROL_CHAR_G_RE, " ").replace(COLLAPSE_WS_RE, " ").trim();
  return clampUtf16Safe(cleaned, maxLength);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractBodyFallbackDescription(body: string): string | undefined {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (
      !trimmed ||
      trimmed === "---" ||
      trimmed === "***" ||
      trimmed.startsWith("<!--") ||
      trimmed.startsWith("```")
    ) {
      continue;
    }
    const headingMatch = /^#{1,6}\s+(.+)$/.exec(trimmed);
    const candidate = headingMatch ? (headingMatch[1] ?? "") : trimmed;
    const sanitized = sanitizeInlineText(candidate, 240);
    if (sanitized.length > 0) {
      return sanitized;
    }
  }
  return undefined;
}

/**
 * Parses YAML frontmatter (`name`, `description`, `argument-hint` / `argumentHint`),
 * including multiline block scalars (`>-`, `>`, `|-`, `|`), falling back to the
 * first meaningful heading or line in the markdown body if no description is set.
 */
export function parseMarkdownFrontmatter(markdown: string): ParsedMarkdownFrontmatter {
  const text = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const lines = text.split(/\r?\n/);

  let name: string | undefined;
  let description: string | undefined;
  let argumentHint: string | undefined;
  let bodyStartLine = 0;

  if ((lines[0] ?? "").trim() === "---") {
    let closingLine = -1;
    for (let i = 1; i < lines.length; i += 1) {
      const trimmed = (lines[i] ?? "").trim();
      if (trimmed === "---" || trimmed === "...") {
        closingLine = i;
        break;
      }
    }

    if (closingLine > 0) {
      bodyStartLine = closingLine + 1;
      const fmLines = lines.slice(1, closingLine);
      let idx = 0;
      while (idx < fmLines.length) {
        const line = fmLines[idx] ?? "";
        const match = KEY_VAL_RE.exec(line);
        if (!match) {
          idx += 1;
          continue;
        }
        const rawKey = (match[1] ?? "").toLowerCase();
        const rawValue = (match[2] ?? "").trim();
        let resolvedValue = rawValue;

        if (BLOCK_SCALAR_RE.test(rawValue)) {
          const collected: string[] = [];
          let blockIndent = -1;
          idx += 1;
          while (idx < fmLines.length) {
            const subLine = fmLines[idx] ?? "";
            if (subLine.trim().length === 0) {
              collected.push("");
              idx += 1;
              continue;
            }
            const indent = subLine.length - subLine.trimStart().length;
            if (indent === 0) {
              break;
            }
            if (blockIndent === -1) {
              blockIndent = indent;
            } else if (indent < blockIndent && KEY_VAL_RE.test(subLine.trimStart())) {
              break;
            }
            collected.push(subLine.slice(Math.min(indent, blockIndent)));
            idx += 1;
          }
          resolvedValue = collected.join(" ");
        } else {
          resolvedValue = unquoteYamlScalar(rawValue);
          idx += 1;
        }

        if (rawKey === "name") {
          const sanitized = sanitizeInlineText(resolvedValue, 128);
          if (sanitized.length > 0) {
            name = sanitized;
          }
        } else if (rawKey === "description") {
          const sanitized = sanitizeInlineText(resolvedValue, 240);
          if (sanitized.length > 0) {
            description = sanitized;
          }
        } else if (rawKey === "argument-hint" || rawKey === "argumenthint") {
          const sanitized = sanitizeInlineText(resolvedValue, 120);
          if (sanitized.length > 0) {
            argumentHint = sanitized;
          }
        }
      }
    }
  }

  if (!description) {
    const body = lines.slice(bodyStartLine).join("\n");
    description = extractBodyFallbackDescription(body);
  }

  return {
    ...(name !== undefined ? { name } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(argumentHint !== undefined ? { argumentHint } : {}),
  };
}

async function readBoundedText(filePath: string): Promise<string | null> {
  try {
    const handle = await open(filePath, "r");
    try {
      const buf = Buffer.allocUnsafe(MAX_READ_BYTES);
      const { bytesRead } = await handle.read(buf, 0, MAX_READ_BYTES, 0);
      return buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

interface CommandCollector {
  readonly seenKeys: Set<string>;
  readonly list: EngineCommandOption[];
}

function normalizeLookupKey(nameOrTrigger: string): string {
  const lower = nameOrTrigger.trim().toLowerCase();
  if (!lower) {
    return "";
  }
  if (lower.startsWith("/") || lower.startsWith("$")) {
    return lower;
  }
  return `/${lower}`;
}

function pushUniqueCommand(collector: CommandCollector, option: EngineCommandOption): void {
  if (collector.list.length >= MAX_COMMANDS) {
    return;
  }
  const key = normalizeLookupKey(option.name);
  if (!key || collector.seenKeys.has(key)) {
    return;
  }
  collector.seenKeys.add(key);
  collector.list.push(option);
}

async function scanSkillsRoot(
  skillsDir: string,
  source: Exclude<SlashCommandSource, "session" | "builtin">,
  useDollarPrefix: boolean,
  collector: CommandCollector,
): Promise<void> {
  if (collector.list.length >= MAX_COMMANDS) {
    return;
  }
  let entries: Dirent[];
  try {
    entries = await readdir(skillsDir, { encoding: "utf8", withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (collector.list.length >= MAX_COMMANDS) {
      break;
    }
    if (entry.name.startsWith(".")) {
      continue;
    }
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const skillMdPath = join(skillsDir, entry.name, "SKILL.md");
    const content = await readBoundedText(skillMdPath);
    if (content === null) {
      continue;
    }
    const parsed = parseMarkdownFrontmatter(content);
    const candidateName =
      parsed.name && SAFE_COMMAND_NAME_RE.test(parsed.name) ? parsed.name : entry.name;
    if (!SAFE_COMMAND_NAME_RE.test(candidateName)) {
      continue;
    }
    const name = useDollarPrefix ? `$${candidateName}` : candidateName;
    if (name.length > 128) {
      continue;
    }
    const trigger = useDollarPrefix ? `$${candidateName}` : `/${candidateName}`;
    pushUniqueCommand(collector, {
      name,
      trigger,
      kind: "skill",
      source,
      description: parsed.description ?? candidateName,
      ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
    });
  }
}

async function scanMarkdownCommandsRoot(
  commandsDir: string,
  source: Exclude<SlashCommandSource, "session" | "builtin">,
  namePrefix: string,
  collector: CommandCollector,
): Promise<void> {
  if (collector.list.length >= MAX_COMMANDS) {
    return;
  }
  const visitedDirs = new Set<string>();

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth >= MAX_COMMAND_DEPTH || collector.list.length >= MAX_COMMANDS) {
      return;
    }
    try {
      const real = await realpath(dir);
      if (visitedDirs.has(real)) {
        return;
      }
      visitedDirs.add(real);
    } catch {
      return;
    }

    let entries: Dirent[];
    try {
      entries = await readdir(dir, { encoding: "utf8", withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (collector.list.length >= MAX_COMMANDS) {
        break;
      }
      if (entry.name.startsWith(".")) {
        continue;
      }
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory() || entry.isSymbolicLink()) {
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
          continue;
        }
        // Symlink: could be a directory or a .md file.
        if (entry.name.toLowerCase().endsWith(".md")) {
          // Treat as markdown file below if readable.
        } else {
          await walk(fullPath, depth + 1);
          continue;
        }
      }
      if (!entry.name.toLowerCase().endsWith(".md")) {
        continue;
      }
      if (entry.name.toLowerCase() === "readme.md") {
        continue;
      }
      const rel = relative(commandsDir, fullPath).replace(/\.md$/i, "");
      const segments = rel.split(/[\\/]+/).filter(Boolean);
      if (segments.length === 0) {
        continue;
      }
      const stem = segments.join(":");
      const fullName = `${namePrefix}${stem}`;
      if (!SAFE_COMMAND_NAME_RE.test(fullName)) {
        continue;
      }
      const content = await readBoundedText(fullPath);
      if (content === null) {
        continue;
      }
      const parsed = parseMarkdownFrontmatter(content);
      pushUniqueCommand(collector, {
        name: fullName,
        trigger: `/${fullName}`,
        kind: "command",
        source,
        description: parsed.description ?? fullName,
        ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
      });
    }
  };

  await walk(commandsDir, 0);
}

const CLAUDE_BUILTIN_COMMANDS: readonly EngineCommandOption[] = [
  {
    name: "compact",
    trigger: "/compact",
    kind: "command",
    source: "builtin",
    description: "Compact conversation history to free context window",
    argumentHint: "[focus instructions]",
  },
  {
    name: "review",
    trigger: "/review",
    kind: "command",
    source: "builtin",
    description: "Review changes in the current branch or pull request",
  },
  {
    name: "mcp",
    trigger: "/mcp",
    kind: "command",
    source: "builtin",
    description: "Inspect or manage connected MCP servers",
  },
  {
    name: "context",
    trigger: "/context",
    kind: "command",
    source: "builtin",
    description: "Visualize current context window usage",
  },
  {
    name: "cost",
    trigger: "/cost",
    kind: "command",
    source: "builtin",
    description: "Show token usage and session cost",
  },
  {
    name: "init",
    trigger: "/init",
    kind: "command",
    source: "builtin",
    description: "Initialize CLAUDE.md project instructions",
  },
  {
    name: "pr-comments",
    trigger: "/pr-comments",
    kind: "command",
    source: "builtin",
    description: "View pull request comments",
  },
  {
    name: "security-review",
    trigger: "/security-review",
    kind: "command",
    source: "builtin",
    description: "Run a security review of pending changes",
  },
];

const CODEX_BUILTIN_COMMANDS: readonly EngineCommandOption[] = [
  {
    name: "plan",
    trigger: "/plan",
    kind: "command",
    source: "builtin",
    description: "Turn plan mode on or off",
  },
  {
    name: "review",
    trigger: "/review",
    kind: "command",
    source: "builtin",
    description: "Review uncommitted changes, or review with custom instructions",
    argumentHint: "[optional review instructions]",
  },
  {
    name: "review-branch",
    trigger: "/review-branch",
    kind: "command",
    source: "builtin",
    description: "Review changes relative to a base branch",
    argumentHint: "<branch name>",
  },
  {
    name: "review-commit",
    trigger: "/review-commit",
    kind: "command",
    source: "builtin",
    description: "Review a specific commit",
    argumentHint: "<commit sha>",
  },
  {
    name: "compact",
    trigger: "/compact",
    kind: "command",
    source: "builtin",
    description: "Summarize conversation to avoid hitting the context limit",
  },
  {
    name: "status",
    trigger: "/status",
    kind: "command",
    source: "builtin",
    description: "Display session configuration and token usage",
  },
  {
    name: "skills",
    trigger: "/skills",
    kind: "command",
    source: "builtin",
    description: "List available skills",
  },
  {
    name: "mcp",
    trigger: "/mcp",
    kind: "command",
    source: "builtin",
    description: "Show the status of the MCP servers, or reconnect them",
  },
  {
    name: "goal",
    trigger: "/goal",
    kind: "command",
    source: "builtin",
    description: "Set a goal to keep pursuing",
    argumentHint: "[<objective>|clear|pause|resume]",
  },
  {
    name: "rename",
    trigger: "/rename",
    kind: "command",
    source: "builtin",
    description: "Rename the current session",
    argumentHint: "<new name>",
  },
];

const ANTIGRAVITY_BUILTIN_COMMANDS: readonly EngineCommandOption[] = [
  {
    name: "plan",
    trigger: "/plan",
    kind: "command",
    source: "builtin",
    description: "Switch to planning mode before executing complex changes",
  },
  {
    name: "compact",
    trigger: "/compact",
    kind: "command",
    source: "builtin",
    description: "Summarize conversation history to free context window",
  },
  {
    name: "goal",
    trigger: "/goal",
    kind: "command",
    source: "builtin",
    description: "Run an autonomous goal loop until completion",
  },
];

export interface ScanEngineCommandsOptions {
  readonly repoRoots?: readonly string[];
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Scans project-local and user-level slash commands/skills for the given engine
 * without leaking filesystem paths or raw file bodies.
 */
export async function scanEngineCommands(
  engine: EngineId,
  options: ScanEngineCommandsOptions = {},
): Promise<EngineCommandOption[]> {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const repoRoots: string[] = [];
  const seenRoots = new Set<string>();
  for (const root of options.repoRoots ?? []) {
    const trimmed = root.trim();
    if (!trimmed) continue;
    const normalized = resolve(trimmed);
    if (!seenRoots.has(normalized)) {
      seenRoots.add(normalized);
      repoRoots.push(normalized);
    }
  }

  const collector: CommandCollector = {
    seenKeys: new Set<string>(),
    list: [],
  };

  switch (engine) {
    case "claude": {
      const claudeHome = env["CLAUDE_CONFIG_DIR"]?.trim() || join(homeDir, ".claude");
      for (const repo of repoRoots) {
        await scanMarkdownCommandsRoot(join(repo, ".claude", "commands"), "project", "", collector);
        await scanSkillsRoot(join(repo, ".claude", "skills"), "project", false, collector);
      }
      await scanMarkdownCommandsRoot(join(claudeHome, "commands"), "user", "", collector);
      await scanSkillsRoot(join(claudeHome, "skills"), "user", false, collector);
      for (const builtin of CLAUDE_BUILTIN_COMMANDS) {
        pushUniqueCommand(collector, builtin);
      }
      break;
    }

    case "codex": {
      const codexHome = env["CODEX_HOME"]?.trim() || join(homeDir, ".codex");
      for (const repo of repoRoots) {
        await scanSkillsRoot(join(repo, ".codex", "skills"), "project", true, collector);
        await scanSkillsRoot(join(repo, ".agents", "skills"), "project", true, collector);
      }
      await scanSkillsRoot(join(codexHome, "skills"), "user", true, collector);
      await scanSkillsRoot(join(homeDir, ".agents", "skills"), "user", true, collector);
      for (const builtin of CODEX_BUILTIN_COMMANDS) {
        pushUniqueCommand(collector, builtin);
      }
      break;
    }

    case "antigravity": {
      for (const repo of repoRoots) {
        await scanMarkdownCommandsRoot(join(repo, ".agent", "workflows"), "project", "", collector);
        await scanMarkdownCommandsRoot(
          join(repo, ".agents", "workflows"),
          "project",
          "",
          collector,
        );
        await scanMarkdownCommandsRoot(
          join(repo, ".gemini", "workflows"),
          "project",
          "",
          collector,
        );
        await scanSkillsRoot(join(repo, ".agent", "skills"), "project", false, collector);
        await scanSkillsRoot(join(repo, ".agents", "skills"), "project", false, collector);
        await scanSkillsRoot(join(repo, ".gemini", "skills"), "project", false, collector);
      }
      await scanMarkdownCommandsRoot(
        join(homeDir, ".gemini", "antigravity", "global_workflows"),
        "user",
        "",
        collector,
      );
      await scanSkillsRoot(
        join(homeDir, ".gemini", "antigravity", "skills"),
        "user",
        false,
        collector,
      );
      await scanSkillsRoot(join(homeDir, ".gemini", "config", "skills"), "user", false, collector);
      await scanSkillsRoot(join(homeDir, ".agents", "skills"), "user", false, collector);
      for (const builtin of ANTIGRAVITY_BUILTIN_COMMANDS) {
        pushUniqueCommand(collector, builtin);
      }
      break;
    }

    case "grok": {
      for (const repo of repoRoots) {
        await scanMarkdownCommandsRoot(join(repo, ".grok", "commands"), "project", "", collector);
        await scanSkillsRoot(join(repo, ".grok", "skills"), "project", false, collector);
        await scanSkillsRoot(join(repo, ".agents", "skills"), "project", false, collector);
      }
      await scanMarkdownCommandsRoot(join(homeDir, ".grok", "commands"), "user", "", collector);
      await scanSkillsRoot(join(homeDir, ".grok", "skills"), "user", false, collector);
      await scanSkillsRoot(join(homeDir, ".grok", "managed-skills"), "user", false, collector);
      await scanSkillsRoot(join(homeDir, ".agents", "skills"), "user", false, collector);
      break;
    }
  }

  return collector.list;
}

/**
 * Merges live ACP `available_commands_update` entries with disk-scanned commands/skills.
 * Preserves project/user source attribution from disk when matched and drops static
 * `builtin` fallbacks once live session commands are available.
 */
export function withSessionCommands(
  base: CommandCatalog,
  session?: {
    readonly engine: EngineId;
    readonly commands: readonly AcpAvailableCommand[];
  },
): CommandCatalog {
  if (!session || session.commands.length === 0) {
    return base;
  }
  const { engine, commands: liveCommands } = session;
  const baseCommands = base[engine]?.commands ?? [];
  const diskByKey = new Map<string, EngineCommandOption>();
  for (const item of baseCommands) {
    if (item.source === "builtin") {
      continue;
    }
    const key = normalizeLookupKey(item.name);
    if (key && !diskByKey.has(key)) {
      diskByKey.set(key, item);
    }
  }

  const merged: EngineCommandOption[] = [];
  const seenKeys = new Set<string>();

  for (const cmd of liveCommands) {
    if (merged.length >= MAX_COMMANDS) {
      break;
    }
    const key = normalizeLookupKey(cmd.name);
    if (!key || seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);

    const diskMatch = diskByKey.get(key);
    const isSkill = cmd.isSkill === true || cmd.name.startsWith("$") || diskMatch?.kind === "skill";
    const kind: SlashCommandKind = isSkill ? "skill" : "command";
    const trigger = cmd.name.startsWith("$")
      ? cmd.name
      : cmd.name.startsWith("/")
        ? cmd.name
        : `/${cmd.name}`;
    const source: SlashCommandSource = diskMatch?.source ?? "session";
    const description = cmd.description || diskMatch?.description || "";
    const argumentHint = cmd.inputHint ?? diskMatch?.argumentHint;

    merged.push({
      name: cmd.name,
      trigger,
      kind,
      source,
      description,
      ...(argumentHint ? { argumentHint } : {}),
    });
  }

  for (const item of baseCommands) {
    if (merged.length >= MAX_COMMANDS) {
      break;
    }
    if (item.source === "builtin") {
      continue;
    }
    const key = normalizeLookupKey(item.name);
    if (!key || seenKeys.has(key)) {
      continue;
    }
    seenKeys.add(key);
    merged.push(item);
  }

  return {
    ...base,
    [engine]: { commands: merged },
  };
}

/**
 * Creates a TTL-cached, request-deduplicating command & skill catalog loader
 * keyed by `(engine, normalizedRepoRoots)`.
 */
export function createCommandCatalog(load = scanEngineCommands) {
  const cache = new Map<string, { expires: number; pending: Promise<CommandCatalog> }>();

  return (engine: EngineId, repoRoots: readonly string[] = []): Promise<CommandCatalog> => {
    const normalizedRoots: string[] = [];
    const seen = new Set<string>();
    for (const root of repoRoots) {
      const trimmed = root.trim();
      if (!trimmed) continue;
      const abs = resolve(trimmed);
      if (!seen.has(abs)) {
        seen.add(abs);
        normalizedRoots.push(abs);
      }
    }
    const cacheKey = `${engine}\0${normalizedRoots.join("\0")}`;
    const now = Date.now();
    const cached = cache.get(cacheKey);
    if (cached && cached.expires > now) {
      return cached.pending;
    }
    if (cached) {
      cache.delete(cacheKey);
    }

    const pending = load(engine, { repoRoots: normalizedRoots }).then(
      (commands) => ({ [engine]: { commands } }),
      (err) => {
        if (cache.get(cacheKey)?.pending === pending) {
          cache.delete(cacheKey);
        }
        throw err;
      },
    );

    if (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) {
        cache.delete(oldestKey);
      }
    }
    cache.set(cacheKey, { expires: now + CACHE_TTL_MS, pending });
    return pending;
  };
}
