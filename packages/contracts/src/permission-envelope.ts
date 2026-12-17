import type { ExtraAllowedCommandRule } from "./evidence.js";

/**
 * Pure, browser-safe PermissionEnvelope command tokenizer and matcher (docs/05 §5.3).
 *
 * Strictly rejects any shell metacharacter, chaining, redirection, variable/subshell
 * expansion, glob wildcard, newline, NUL byte, or unclosed quote on raw untruncated input.
 */

const FORBIDDEN_SHELL_CHARS = new Set([
  ";",
  "&",
  "|",
  "`",
  "$",
  ">",
  "<",
  "\n",
  "\r",
  "*",
  "?",
  "[",
  "\0",
]);

function containsForbiddenShellChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (FORBIDDEN_SHELL_CHARS.has(value.charAt(i))) {
      return true;
    }
  }
  return false;
}

function isAsciiWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

function tokenizeCommandString(input: string): readonly string[] | null {
  if (input.length === 0 || containsForbiddenShellChar(input)) {
    return null;
  }

  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charAt(i);

    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (isAsciiWhitespace(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }

    if (ch === "\\") {
      escaped = true;
      inToken = true;
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null || escaped) {
    return null;
  }

  if (inToken) {
    tokens.push(current);
  }

  if (tokens.length === 0 || tokens[0] === "") {
    return null;
  }

  return tokens;
}

function validateTokenArray(rawTokens: readonly unknown[]): readonly string[] | null {
  if (rawTokens.length === 0) {
    return null;
  }
  const tokens: string[] = [];
  for (let i = 0; i < rawTokens.length; i += 1) {
    const item = rawTokens[i];
    if (typeof item !== "string" || containsForbiddenShellChar(item)) {
      return null;
    }
    if (i === 0 && (item.length === 0 || /[\s"'\\]/.test(item))) {
      return null;
    }
    tokens.push(item);
  }
  return tokens;
}

/**
 * Tokenizes a raw untruncated ACP `rawInput` command if and only if it represents a single
 * shell-free command invocation with balanced quotes and no shell metacharacters.
 */
export function tokenizeSingleShellFreeCommand(rawInput: unknown): readonly string[] | null {
  if (typeof rawInput === "string") {
    return tokenizeCommandString(rawInput);
  }

  if (Array.isArray(rawInput)) {
    return validateTokenArray(rawInput);
  }

  if (!rawInput || typeof rawInput !== "object") {
    return null;
  }

  const record = rawInput as Readonly<Record<string, unknown>>;
  if (record["shell"] === true) {
    return null;
  }

  if (Array.isArray(record["argv"])) {
    return validateTokenArray(record["argv"]);
  }

  if (typeof record["executable"] === "string") {
    if (record["args"] === undefined) {
      return validateTokenArray([record["executable"]]);
    }
    if (Array.isArray(record["args"])) {
      return validateTokenArray([record["executable"], ...record["args"]]);
    }
    return null;
  }

  const cmdField = record["command"] !== undefined ? record["command"] : record["cmd"];
  if (Array.isArray(cmdField)) {
    return validateTokenArray(cmdField);
  }
  if (typeof cmdField === "string") {
    if (Array.isArray(record["args"])) {
      return validateTokenArray([cmdField, ...record["args"]]);
    }
    if (record["args"] === undefined) {
      return tokenizeCommandString(cmdField);
    }
    return null;
  }

  return null;
}

/**
 * Matches raw untruncated ACP `rawInput` against approved `PermissionEnvelope.extraAllowedCommands`
 * rules token-for-token (`executable === tokens[0]` and `argsPrefix` matching `tokens.slice(1)`).
 */
export function matchesExtraAllowedCommands(
  rawInput: unknown,
  rules: readonly ExtraAllowedCommandRule[],
): boolean {
  if (!Array.isArray(rules) || rules.length === 0) {
    return false;
  }
  const tokens = tokenizeSingleShellFreeCommand(rawInput);
  if (!tokens || tokens.length === 0) {
    return false;
  }

  const executable = tokens[0];
  if (!executable) {
    return false;
  }
  const args = tokens.slice(1);

  for (const rule of rules) {
    if (!rule || typeof rule.executable !== "string" || rule.executable.length === 0) {
      continue;
    }
    if (containsForbiddenShellChar(rule.executable) || /[\s"'\\]/.test(rule.executable)) {
      continue;
    }
    if (executable !== rule.executable) {
      continue;
    }
    if (args.length < rule.argsPrefix.length) {
      continue;
    }
    let matched = true;
    for (let i = 0; i < rule.argsPrefix.length; i += 1) {
      if (args[i] !== rule.argsPrefix[i]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return true;
    }
  }

  return false;
}
