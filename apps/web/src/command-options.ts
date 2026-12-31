import {
  ALL_ENGINE_IDS,
  type CommandCatalog,
  type EngineCommandOption,
  type EngineId,
  type SlashCommandKind,
  type SlashCommandSource,
} from "@anyprojects/contracts";
import {
  matchLeadingSlashCommand,
  SLASH_COMMAND_HINTS,
  type SlashCommandHint,
  stripLeadingSlashCommandBody,
} from "./slash-commands.js";

export type LoadCommands = (engine: EngineId, threadId?: string) => Promise<CommandCatalog>;

export interface CommandCatalogSource {
  readonly connected: boolean;
  readonly load: LoadCommands;
}

export type ComposerCommandCategory = "workspace" | "skill" | "command";

export interface ComposerCommandOption {
  readonly id: string;
  readonly trigger: string;
  readonly template: string;
  readonly name: string;
  readonly category: ComposerCommandCategory;
  readonly source: "workspace" | SlashCommandSource;
  readonly description: string;
  readonly syntax?: string;
  readonly argumentHint?: string;
  readonly hint?: SlashCommandHint;
}

export interface LeadingTriggerQuery {
  readonly prefix: "/" | "$";
  readonly token: string;
  readonly query: string;
  readonly start: number;
  readonly end: number;
}

const VALID_ENGINE_IDS = new Set<string>(ALL_ENGINE_IDS);
const VALID_KINDS = new Set<SlashCommandKind>(["command", "skill"]);
const VALID_SOURCES = new Set<SlashCommandSource>(["session", "project", "user", "builtin"]);
const WS_RE = /\s/;
const CONTROL_CHAR_RE = /\p{C}/u;
const BOUNDARY_SPLIT_RE = /[-_:.$]/;

function isWhitespaceChar(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  if (code <= 32) {
    return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
  }
  return code >= 160 && WS_RE.test(text[index] ?? "");
}

export function isCommandCatalog(value: unknown): value is CommandCatalog {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (!VALID_ENGINE_IDS.has(key)) return false;
    const group = record[key] as { commands?: unknown } | null | undefined;
    if (!group || typeof group !== "object" || !Array.isArray(group.commands)) {
      return false;
    }
    if (group.commands.length > 256) {
      return false;
    }
    for (let i = 0; i < group.commands.length; i += 1) {
      const cmd = group.commands[i] as Partial<EngineCommandOption> | null | undefined;
      if (
        !cmd ||
        typeof cmd !== "object" ||
        typeof cmd.name !== "string" ||
        cmd.name.length === 0 ||
        cmd.name.length > 128 ||
        WS_RE.test(cmd.name) ||
        CONTROL_CHAR_RE.test(cmd.name) ||
        !VALID_KINDS.has(cmd.kind as SlashCommandKind) ||
        !VALID_SOURCES.has(cmd.source as SlashCommandSource) ||
        typeof cmd.description !== "string" ||
        cmd.description.length > 240
      ) {
        return false;
      }
      if (
        cmd.trigger !== undefined &&
        (typeof cmd.trigger !== "string" ||
          cmd.trigger.length === 0 ||
          cmd.trigger.length > 130 ||
          WS_RE.test(cmd.trigger) ||
          CONTROL_CHAR_RE.test(cmd.trigger))
      ) {
        return false;
      }
      if (
        cmd.argumentHint !== undefined &&
        (typeof cmd.argumentHint !== "string" ||
          cmd.argumentHint.length > 120 ||
          CONTROL_CHAR_RE.test(cmd.argumentHint))
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Extracts an active `/` or `$` trigger token when the user is typing a command
 * or skill name at the beginning of the composer (before entering arguments).
 */
export function extractLeadingTriggerQuery(
  draft: string,
  allowDollar: boolean,
): LeadingTriggerQuery | null {
  let start = 0;
  const len = draft.length;
  while (start < len && isWhitespaceChar(draft, start)) {
    start += 1;
  }
  if (start >= len) {
    return null;
  }
  const ch = draft[start];
  if (ch !== "/" && !(allowDollar && ch === "$")) {
    return null;
  }
  let end = start + 1;
  while (end < len && !isWhitespaceChar(draft, end)) {
    end += 1;
  }
  // Once whitespace follows the trigger token, the user is entering arguments.
  if (end < len) {
    return null;
  }
  const token = draft.slice(start, end);
  if (token.slice(1).includes("/")) {
    return null;
  }
  return {
    prefix: ch,
    token,
    query: token.slice(1),
    start,
    end,
  };
}

function sortPriority(cmd: EngineCommandOption): number {
  const kindWeight = cmd.kind === "skill" ? 0 : 10;
  const sourceWeight =
    cmd.source === "project" ? 0 : cmd.source === "user" ? 1 : cmd.source === "session" ? 2 : 3;
  return kindWeight + sourceWeight;
}

export function buildComposerCommandOptions(params: {
  readonly diagramLabel?: string;
  readonly includeWorkspaceCommands: boolean;
  readonly engineCommands: readonly EngineCommandOption[];
}): readonly ComposerCommandOption[] {
  const result: ComposerCommandOption[] = [];
  const seenTriggers = new Set<string>();

  if (params.includeWorkspaceCommands) {
    for (const hint of SLASH_COMMAND_HINTS) {
      const triggerLower = hint.command.toLowerCase();
      seenTriggers.add(triggerLower);
      result.push({
        id: `workspace:${hint.command}`,
        trigger: hint.command,
        template: hint.template,
        name: hint.command.slice(1),
        category: "workspace",
        source: "workspace",
        description: hint.description,
        syntax: hint.syntax,
        hint,
      });
    }
  }

  const sortedEngine = [...params.engineCommands].sort((a, b) => {
    const diff = sortPriority(a) - sortPriority(b);
    return diff !== 0 ? diff : a.name.localeCompare(b.name);
  });

  for (const cmd of sortedEngine) {
    const trigger =
      cmd.trigger ??
      (cmd.name.startsWith("$") || cmd.name.startsWith("/") ? cmd.name : `/${cmd.name}`);
    const triggerLower = trigger.toLowerCase();
    if (seenTriggers.has(triggerLower)) {
      continue;
    }
    seenTriggers.add(triggerLower);
    const bareName =
      cmd.name.startsWith("$") || cmd.name.startsWith("/") ? cmd.name.slice(1) : cmd.name;
    result.push({
      id: `${cmd.kind}:${cmd.source}:${triggerLower}`,
      trigger,
      template: `${trigger} `,
      name: bareName,
      category: cmd.kind === "skill" ? "skill" : "command",
      source: cmd.source,
      description: cmd.description,
      ...(cmd.argumentHint ? { argumentHint: cmd.argumentHint } : {}),
    });
  }

  if (!params.includeWorkspaceCommands && params.diagramLabel) {
    const diagram: ComposerCommandOption = {
      id: "builtin-diagram",
      trigger: "/diagram",
      template: "/diagram",
      name: "diagram",
      category: "command",
      source: "builtin",
      description: params.diagramLabel,
    };
    // 同名の外部コマンドは先頭に残し、明示選択用の AnyProjects 項目と区別する。
    if (seenTriggers.has(diagram.trigger)) result.push(diagram);
    else result.unshift(diagram);
  }
  return result;
}

function scoreCommandOption(
  option: ComposerCommandOption,
  lowerQuery: string,
  prefix: "/" | "$" | null,
): number | null {
  const lowerName = option.name.toLowerCase();
  const lowerTrigger = option.trigger.toLowerCase();
  const exactPrefixedQuery = prefix !== null ? `${prefix}${lowerQuery}` : null;

  if (
    lowerTrigger === lowerQuery ||
    (exactPrefixedQuery !== null && lowerTrigger === exactPrefixedQuery)
  ) {
    return 0;
  }
  if (lowerName === lowerQuery) {
    return 1;
  }
  if (
    lowerTrigger.startsWith(lowerQuery) ||
    (exactPrefixedQuery !== null && lowerTrigger.startsWith(exactPrefixedQuery))
  ) {
    return 2;
  }
  if (lowerName.startsWith(lowerQuery)) {
    return 3;
  }
  const segments = lowerName.split(BOUNDARY_SPLIT_RE);
  if (segments.some((seg) => seg.startsWith(lowerQuery))) {
    return 4;
  }
  if (lowerName.includes(lowerQuery)) {
    return 5;
  }
  if (option.description.toLowerCase().includes(lowerQuery)) {
    return 6;
  }
  return null;
}

export function filterComposerCommandOptions(
  options: readonly ComposerCommandOption[],
  query: string,
  prefix: "/" | "$" | null,
): readonly ComposerCommandOption[] {
  const scoped = prefix === "$" ? options.filter((opt) => opt.trigger.startsWith("$")) : options;
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) {
    return scoped;
  }

  const scored: Array<{ option: ComposerCommandOption; score: number; index: number }> = [];
  for (let i = 0; i < scoped.length; i += 1) {
    const option = scoped[i] as ComposerCommandOption;
    const score = scoreCommandOption(option, trimmed, prefix);
    if (score !== null) {
      scored.push({ option, score, index: i });
    }
  }
  scored.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index));
  return scored.map((entry) => entry.option);
}

export function applySlashHintToDraft(currentDraft: string, hint: SlashCommandHint): string {
  const trimmedStart = currentDraft.trimStart();
  if (trimmedStart.length === 0) {
    return hint.template;
  }
  const matched = matchLeadingSlashCommand(trimmedStart);
  if (!matched) {
    return `${hint.template}${trimmedStart}`;
  }
  if (matched.isExact && matched.hint.command === hint.command) {
    return currentDraft;
  }
  const remainder = stripLeadingSlashCommandBody(trimmedStart);
  return remainder.length > 0 ? `${hint.template}${remainder}` : hint.template;
}

export function applyComposerCommandToDraft(
  currentDraft: string,
  option: ComposerCommandOption,
): string {
  const trimmedStart = currentDraft.trimStart();
  if (option.hint) {
    if (trimmedStart.length === 0 || matchLeadingSlashCommand(trimmedStart)) {
      return applySlashHintToDraft(currentDraft, option.hint);
    }
  } else if (trimmedStart.length === 0) {
    return option.template;
  }
  const firstChar = trimmedStart[0];
  if (firstChar === "/" || firstChar === "$") {
    let end = 1;
    while (end < trimmedStart.length && !isWhitespaceChar(trimmedStart, end)) {
      end += 1;
    }
    const token = trimmedStart.slice(0, end);
    if (!token.slice(1).includes("/")) {
      const remainder = trimmedStart.slice(end).trimStart();
      return remainder.length > 0 ? `${option.template}${remainder}` : option.template;
    }
  }
  return `${option.template}${trimmedStart}`;
}

// Only reorder entries already visible in this catalog. Never revive stale commands.
export function prioritizeRecentCommands(
  options: readonly ComposerCommandOption[],
  ids: readonly string[],
): readonly ComposerCommandOption[] {
  const remaining = new Map(options.map((option) => [option.id, option]));
  const recent: ComposerCommandOption[] = [];
  for (const id of ids) {
    const option = remaining.get(id);
    if (option) {
      recent.push(option);
      remaining.delete(id);
    }
  }
  return [...recent, ...remaining.values()];
}
