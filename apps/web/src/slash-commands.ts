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

function readNextToken(text: string, startIndex: number): TokenScanResult | null {
  let i = startIndex;
  while (i < text.length && /\s/.test(text[i] ?? "")) {
    i += 1;
  }
  if (i >= text.length) {
    return null;
  }
  let j = i;
  while (j < text.length && !/\s/.test(text[j] ?? "")) {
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
  const hasExplicitSeparator = trimmedAfter === "--" || /^--\s/.test(trimmedAfter);
  const prompt = hasExplicitSeparator ? trimmedAfter.replace(/^--\s*/, "").trim() : trimmedAfter;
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
