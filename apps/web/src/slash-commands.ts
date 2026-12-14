import { ALL_ENGINE_IDS, type EngineId } from "@anyprojects/contracts";

export interface SlashCommandHint {
  readonly command: string;
  readonly syntax: string;
  readonly description: string;
  readonly template: string;
}

export const SLASH_COMMAND_HINTS: readonly SlashCommandHint[] = [
  {
    command: "/btw",
    syntax: "/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>",
    description: "Launch a non-blocking side-task worker without waking Coordinator",
    template: "/btw ",
  },
  {
    command: "/ask",
    syntax: "/ask [--engine <id>] <question>",
    description: "Read-only instant question (alias for /btw --read-only)",
    template: "/ask ",
  },
  {
    command: "/fork",
    syntax: "/fork [--engine <id>] [title]",
    description: "Fork current thread & checkpoint into a new worker",
    template: "/fork ",
  },
  {
    command: "/arena",
    syntax: "/arena <engine1,engine2,...> <prompt>",
    description: "Run 2–4 engines side-by-side from the same snapshot",
    template: "/arena claude,codex ",
  },
];

export type ParsedSlashCommand =
  | { readonly kind: "prompt"; readonly text: string }
  | {
      readonly kind: "btw";
      readonly commandName: "btw" | "ask";
      readonly prompt: string;
      readonly readOnly: boolean;
      readonly engine?: EngineId;
      readonly fromThreadId?: string;
    }
  | {
      readonly kind: "fork";
      readonly engine?: EngineId;
      readonly title?: string;
    }
  | {
      readonly kind: "arena";
      readonly engines: readonly EngineId[];
      readonly prompt: string;
    }
  | {
      readonly kind: "error";
      readonly command: string;
      readonly message: string;
    };

const ENGINE_ALIASES: ReadonlyMap<string, EngineId> = new Map<string, EngineId>([
  ["claude", "claude"],
  ["codex", "codex"],
  ["antigravity", "antigravity"],
  ["agy", "antigravity"],
  ["grok", "grok"],
]);

const VALID_ENGINE_LIST = ALL_ENGINE_IDS.join(", ");

export function normalizeEngineToken(raw: string): EngineId | null {
  const key = raw.trim().toLowerCase();
  return ENGINE_ALIASES.get(key) ?? null;
}

interface TokenScanResult {
  readonly token: string;
  readonly nextIndex: number;
}

const WS_RE = /\s/;
const EXPLICIT_SEP_RE = /^--\s/;
const STRIP_SEP_RE = /^--\s*/;
const USAGE_ERR_RE = /^Usage:/i;

function isWhitespaceAt(text: string, index: number): boolean {
  const c = text.charCodeAt(index);
  if (c <= 32) {
    return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11;
  }
  return c >= 160 && WS_RE.test(text[index] ?? "");
}

function skipWhitespace(text: string, startIndex: number): number {
  let i = startIndex;
  const len = text.length;
  while (i < len && isWhitespaceAt(text, i)) {
    i += 1;
  }
  return i;
}

function readNextToken(text: string, startIndex: number): TokenScanResult | null {
  const i = skipWhitespace(text, startIndex);
  const len = text.length;
  if (i >= len) {
    return null;
  }
  let j = i + 1;
  while (j < len && !isWhitespaceAt(text, j)) {
    j += 1;
  }
  return {
    token: text.slice(i, j),
    nextIndex: j,
  };
}

function parseBtwOrAsk(
  commandName: "btw" | "ask",
  rest: string,
  startCursor: number,
): ParsedSlashCommand {
  const cmdLabel = `/${commandName}`;
  let cursor = startCursor;
  let engine: EngineId | undefined;
  let readOnly = commandName === "ask";
  let fromThreadId: string | undefined;

  while (cursor < rest.length) {
    const next = readNextToken(rest, cursor);
    if (!next) {
      break;
    }
    const { token, nextIndex } = next;

    if (token === "--") {
      cursor = nextIndex;
      break;
    }

    if (token === "--read-only" || token === "--readonly") {
      readOnly = true;
      cursor = nextIndex;
      continue;
    }

    if (token === "--engine") {
      const valueTok = readNextToken(rest, nextIndex);
      if (!valueTok) {
        return {
          kind: "error",
          command: cmdLabel,
          message: `Missing value for --engine. Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      const parsedEngine = normalizeEngineToken(valueTok.token);
      if (!parsedEngine) {
        return {
          kind: "error",
          command: cmdLabel,
          message: `Unknown engine "${valueTok.token}". Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      engine = parsedEngine;
      cursor = valueTok.nextIndex;
      continue;
    }

    if (token.startsWith("--engine=")) {
      const rawVal = token.slice("--engine=".length);
      const parsedEngine = normalizeEngineToken(rawVal);
      if (!parsedEngine) {
        return {
          kind: "error",
          command: cmdLabel,
          message: `Unknown engine "${rawVal}". Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      engine = parsedEngine;
      cursor = nextIndex;
      continue;
    }

    if (commandName === "btw" && token === "--from") {
      const valueTok = readNextToken(rest, nextIndex);
      if (!valueTok || valueTok.token.startsWith("-")) {
        return {
          kind: "error",
          command: cmdLabel,
          message: "Missing thread ID after --from.",
        };
      }
      fromThreadId = valueTok.token;
      cursor = valueTok.nextIndex;
      continue;
    }

    if (commandName === "btw" && token.startsWith("--from=")) {
      const rawVal = token.slice("--from=".length).trim();
      if (rawVal.length === 0 || rawVal.startsWith("-")) {
        return {
          kind: "error",
          command: cmdLabel,
          message: "Missing thread ID in --from=<threadId>.",
        };
      }
      fromThreadId = rawVal;
      cursor = nextIndex;
      continue;
    }

    if (token.startsWith("--")) {
      return {
        kind: "error",
        command: cmdLabel,
        message: `Unknown option "${token}" for ${cmdLabel}.`,
      };
    }

    break;
  }

  const prompt = rest.slice(cursor).trim();
  if (prompt.length === 0) {
    return {
      kind: "error",
      command: cmdLabel,
      message:
        commandName === "ask"
          ? "Usage: /ask [--engine <id>] <question>"
          : "Usage: /btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>",
    };
  }

  return {
    kind: "btw",
    commandName,
    prompt,
    readOnly,
    ...(engine !== undefined ? { engine } : {}),
    ...(fromThreadId !== undefined ? { fromThreadId } : {}),
  };
}

function parseFork(rest: string, startCursor: number): ParsedSlashCommand {
  let cursor = startCursor;
  let engine: EngineId | undefined;

  while (cursor < rest.length) {
    const next = readNextToken(rest, cursor);
    if (!next) {
      break;
    }
    const { token, nextIndex } = next;

    if (token === "--") {
      cursor = nextIndex;
      break;
    }

    if (token === "--engine") {
      const valueTok = readNextToken(rest, nextIndex);
      if (!valueTok) {
        return {
          kind: "error",
          command: "/fork",
          message: `Missing value for --engine. Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      const parsedEngine = normalizeEngineToken(valueTok.token);
      if (!parsedEngine) {
        return {
          kind: "error",
          command: "/fork",
          message: `Unknown engine "${valueTok.token}". Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      engine = parsedEngine;
      cursor = valueTok.nextIndex;
      continue;
    }

    if (token.startsWith("--engine=")) {
      const rawVal = token.slice("--engine=".length);
      const parsedEngine = normalizeEngineToken(rawVal);
      if (!parsedEngine) {
        return {
          kind: "error",
          command: "/fork",
          message: `Unknown engine "${rawVal}". Expected one of: ${VALID_ENGINE_LIST}.`,
        };
      }
      engine = parsedEngine;
      cursor = nextIndex;
      continue;
    }

    if (token.startsWith("--")) {
      return {
        kind: "error",
        command: "/fork",
        message: `Unknown option "${token}" for /fork.`,
      };
    }

    break;
  }

  const title = rest.slice(cursor).trim();
  return {
    kind: "fork",
    ...(engine !== undefined ? { engine } : {}),
    ...(title.length > 0 ? { title } : {}),
  };
}

function parseArena(rest: string, startCursor: number): ParsedSlashCommand {
  const enginesTok = readNextToken(rest, startCursor);
  if (!enginesTok) {
    return {
      kind: "error",
      command: "/arena",
      message: "Usage: /arena <engine1,engine2,...> <prompt>",
    };
  }

  const rawParts = enginesTok.token.split(",").map((part) => part.trim());
  if (rawParts.some((part) => part.length === 0)) {
    return {
      kind: "error",
      command: "/arena",
      message:
        "Invalid empty engine in /arena list. Separate engines with commas and no spaces (e.g. /arena claude,codex <prompt>).",
    };
  }
  const rawEngines = rawParts;

  const uniqueEngines: EngineId[] = [];
  for (const raw of rawEngines) {
    const parsed = normalizeEngineToken(raw);
    if (!parsed) {
      return {
        kind: "error",
        command: "/arena",
        message: `Unknown engine "${raw}" in /arena list. Expected one of: ${VALID_ENGINE_LIST}.`,
      };
    }
    if (!uniqueEngines.includes(parsed)) {
      uniqueEngines.push(parsed);
    }
  }

  if (uniqueEngines.length < 2 || uniqueEngines.length > 4) {
    return {
      kind: "error",
      command: "/arena",
      message:
        "Arena requires between 2 and 4 distinct engines (e.g. /arena claude,codex <prompt>).",
    };
  }

  const trimmedAfter = rest.slice(enginesTok.nextIndex).trim();
  const hasExplicitSeparator = trimmedAfter === "--" || EXPLICIT_SEP_RE.test(trimmedAfter);
  const prompt = hasExplicitSeparator
    ? trimmedAfter.replace(STRIP_SEP_RE, "").trim()
    : trimmedAfter;
  if (!hasExplicitSeparator && prompt.startsWith(",")) {
    return {
      kind: "error",
      command: "/arena",
      message:
        "Invalid whitespace before comma in /arena engine list. Separate engines with commas and no spaces (e.g. /arena claude,codex,grok <prompt>).",
    };
  }
  if (prompt.length === 0) {
    return {
      kind: "error",
      command: "/arena",
      message: "Usage: /arena <engine1,engine2,...> <prompt>",
    };
  }

  return {
    kind: "arena",
    engines: uniqueEngines,
    prompt,
  };
}

/**
 * Pure parser for composer slash commands:
 * - `/btw [--engine <id>] [--read-only] [--from <threadId>] <prompt>`
 * - `/ask [--engine <id>] <question>` (read-only alias)
 * - `/fork [--engine <id>] [title]`
 * - `/arena <engine1,engine2,...> <prompt>`
 *
 * Non-matching inputs (including plain text and file paths) return `{ kind: "prompt", text }`.
 */
export function parseSlashCommand(input: string): ParsedSlashCommand {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return { kind: "prompt", text: trimmed };
  }

  const first = readNextToken(trimmed, 0);
  if (!first) {
    return { kind: "prompt", text: trimmed };
  }

  switch (first.token.toLowerCase()) {
    case "/btw":
      return parseBtwOrAsk("btw", trimmed, first.nextIndex);
    case "/ask":
      return parseBtwOrAsk("ask", trimmed, first.nextIndex);
    case "/fork":
      return parseFork(trimmed, first.nextIndex);
    case "/arena":
      return parseArena(trimmed, first.nextIndex);
    default:
      return { kind: "prompt", text: trimmed };
  }
}

export interface LeadingSlashMatch {
  readonly token: string;
  readonly hint: SlashCommandHint;
  readonly isExact: boolean;
}

/**
 * Matches a leading slash token against `SLASH_COMMAND_HINTS`, distinguishing
 * exact executable commands (e.g. `/ask`) from incomplete prefixes (e.g. `/as`).
 */
export function matchLeadingSlashCommand(input: string): LeadingSlashMatch | null {
  const start = skipWhitespace(input, 0);
  if (start >= input.length || input.charCodeAt(start) !== 47 /* '/' */) {
    return null;
  }
  let end = start + 1;
  const len = input.length;
  while (end < len && !isWhitespaceAt(input, end)) {
    end += 1;
  }
  const token = input.slice(start, end).toLowerCase();
  const hint = SLASH_COMMAND_HINTS.find((entry) => entry.command.startsWith(token));
  if (!hint) {
    return null;
  }
  return {
    token,
    hint,
    isExact: token === hint.command,
  };
}

function advanceSlashOptionsCursor(
  commandName: "btw" | "ask" | "fork",
  text: string,
  startCursor: number,
): number {
  let cursor = startCursor;
  while (cursor < text.length) {
    const next = readNextToken(text, cursor);
    if (!next) {
      break;
    }
    const { token, nextIndex } = next;
    if (token === "--") {
      return nextIndex;
    }
    if (
      (commandName === "btw" || commandName === "ask") &&
      (token === "--read-only" || token === "--readonly")
    ) {
      cursor = nextIndex;
      continue;
    }
    if (token === "--engine") {
      const valueTok = readNextToken(text, nextIndex);
      if (valueTok && normalizeEngineToken(valueTok.token) !== null) {
        cursor = valueTok.nextIndex;
        continue;
      }
      break;
    }
    if (token.startsWith("--engine=")) {
      const rawVal = token.slice("--engine=".length);
      if (normalizeEngineToken(rawVal) !== null) {
        cursor = nextIndex;
        continue;
      }
      break;
    }
    if (commandName === "btw" && token === "--from") {
      const valueTok = readNextToken(text, nextIndex);
      if (valueTok && !valueTok.token.startsWith("-")) {
        cursor = valueTok.nextIndex;
        continue;
      }
      break;
    }
    if (commandName === "btw" && token.startsWith("--from=")) {
      const rawVal = token.slice("--from=".length).trim();
      if (rawVal.length > 0 && !rawVal.startsWith("-")) {
        cursor = nextIndex;
        continue;
      }
      break;
    }
    break;
  }
  return cursor;
}

/**
 * Strips a leading slash command (exact or partial) and any parser-recognized
 * leading command arguments (valid `/arena` engine list or valid `--engine` /
 * `--read-only` / `--from` options), preserving all unrecognized text and body.
 */
export function stripLeadingSlashCommandBody(input: string): string {
  const trimmedStart = input.trimStart();
  const matched = matchLeadingSlashCommand(trimmedStart);
  if (!matched) {
    return input;
  }
  let cursor = matched.token.length;
  if (!matched.isExact) {
    return trimmedStart.slice(cursor).trimStart();
  }

  switch (matched.hint.command) {
    case "/btw":
      cursor = advanceSlashOptionsCursor("btw", trimmedStart, cursor);
      break;
    case "/ask":
      cursor = advanceSlashOptionsCursor("ask", trimmedStart, cursor);
      break;
    case "/fork":
      cursor = advanceSlashOptionsCursor("fork", trimmedStart, cursor);
      break;
    case "/arena": {
      const enginesTok = readNextToken(trimmedStart, cursor);
      if (enginesTok?.token.includes(",")) {
        const parts = enginesTok.token.split(",").map((part) => part.trim());
        const uniqueEngines = new Set<EngineId>();
        let allValidEngines = parts.length > 0;
        for (const part of parts) {
          const normalized = part.length > 0 ? normalizeEngineToken(part) : null;
          if (!normalized) {
            allValidEngines = false;
            break;
          }
          uniqueEngines.add(normalized);
        }
        if (allValidEngines && uniqueEngines.size >= 2 && uniqueEngines.size <= 4) {
          cursor = enginesTok.nextIndex;
          const afterEngines = readNextToken(trimmedStart, cursor);
          if (afterEngines?.token === "--") {
            cursor = afterEngines.nextIndex;
          }
        }
      }
      break;
    }
  }
  return trimmedStart.slice(cursor).trimStart();
}

/**
 * Returns a live argument validation error for an exact slash command once the user
 * has entered non-empty arguments (ignoring incomplete "Usage: ..." states while typing).
 */
export function getLiveSlashValidationError(input: string): string | null {
  const start = skipWhitespace(input, 0);
  if (start >= input.length || input.charCodeAt(start) !== 47 /* '/' */) {
    return null;
  }
  const trimmed = input.trim();
  const matched = matchLeadingSlashCommand(trimmed);
  if (!matched?.isExact) {
    return null;
  }
  const rest = trimmed.slice(matched.token.length).trim();
  if (rest.length === 0) {
    return null;
  }
  const parsed = parseSlashCommand(trimmed);
  if (parsed.kind === "error" && !USAGE_ERR_RE.test(parsed.message)) {
    return parsed.message;
  }
  if (matched.hint.command === "/arena") {
    const enginesTok = readNextToken(trimmed, matched.token.length);
    if (enginesTok) {
      const seen = new Set<EngineId>();
      for (const rawPart of enginesTok.token.split(",")) {
        const normalized = normalizeEngineToken(rawPart);
        if (normalized) {
          if (seen.has(normalized)) {
            return `Duplicate engine "${normalized}" in /arena list. Use distinct engines (e.g. /arena claude,codex <prompt>).`;
          }
          seen.add(normalized);
        }
      }
    }
  }
  return null;
}
