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

type WorktreeInspection =
  | { readonly safe: true; readonly candidatePaths: readonly string[]; readonly cwd?: string }
  | { readonly safe: false; readonly reason: string };

interface Segment {
  operator?: string;
  words: string[];
  redirects: string[];
}

// シェル展開・置換は引用の有無を問わず承認に回す。
function hasExpansion(s: string): boolean {
  return /[$\x60\n\r\0]|[<>]\(|<</.test(s);
}

function parseSegments(input: string): Segment[] | null {
  if (input.length > 16384 || hasExpansion(input)) return null;
  const segments: Segment[] = [];
  let segment: Segment = { words: [], redirects: [] };
  let redirect = false;
  let hasOutput = false;
  let word: string | null = null;
  let quote = "";
  function flush() {
    if (word === null) return;
    (redirect ? segment.redirects : segment.words).push(word);
    redirect = false;
    word = null;
  }
  for (let i = 0; i < input.length; i++) {
    const ch = input.charAt(i);
    const next = input.charAt(i + 1);
    if (ch === "\\" && quote !== "'") {
      if (!next) return null;
      if (quote && next !== '"' && next !== "\\") return null;
      word = (word ?? "") + next;
      i++;
    } else if (quote) {
      if (ch === quote) quote = "";
      else word = (word ?? "") + ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      word ??= "";
    } else if (isAsciiWhitespace(ch)) {
      flush();
    } else if (ch === ">" || ch === "<") {
      // 直前の引用されていない数字は FD 番号。通常の引数に残すと -C 等の解釈がずれる。
      if (word !== null && /^\d+$/.test(word)) {
        const start = i - word.length;
        if (
          redirect ||
          input.slice(start, i) !== word ||
          (start > 0 &&
            !isAsciiWhitespace(input.charAt(start - 1)) &&
            !";|&".includes(input.charAt(start - 1)))
        )
          return null;
        if (
          ch === ">" &&
          next === "&" &&
          ((word === "1" && input.charAt(i + 2) === "2") ||
            (word === "2" && input.charAt(i + 2) === "1")) &&
          (i + 3 === input.length || /[ \t;|&]/.test(input.charAt(i + 3)))
        ) {
          word = null;
          i += 2;
          continue;
        }
        word = null;
      }
      flush();
      if (redirect || next === "&") return null;
      if (ch === ">") hasOutput = true;
      if (ch === ">" && next === ">") i++;
      redirect = true;
    } else if (ch === "&" || ch === "|" || ch === ";") {
      flush();
      if (hasOutput || redirect || !segment.words.length || (ch === "&" && next !== "&"))
        return null;
      segment.operator = ch !== ";" && next === ch ? ch + next : ch;
      if (segment.operator.length === 2) i++;
      if (segments.length >= 63) return null;
      segments.push(segment);
      segment = { words: [], redirects: [] };
    } else {
      if ("(){}*?[#".includes(ch)) return null;
      word = (word ?? "") + ch;
    }
  }
  flush();
  if (quote || redirect || !segment.words.length) return null;
  return [...segments, segment];
}

const WORKTREE_COMMAND_KEYS = ["command", "CommandLine", "cmd", "argv", "executable"];
const WORKTREE_CWD_KEYS = [
  "cwd",
  "Cwd",
  "workdir",
  "workDir",
  "WorkDir",
  "workingDirectory",
  "WorkingDirectory",
  "working_directory",
  "dir",
  "Dir",
];

/** 担当外フォルダへの明示的な操作を探す。auto_worktree の安全判定には使わない。 */
export function explicitCommandPaths(input: unknown) {
  const record =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : undefined;
  const cwds = WORKTREE_CWD_KEYS.map((key) => record?.[key]).filter(
    (cwd): cwd is string => typeof cwd === "string" && cwd.length > 0,
  );
  const fields = record ? WORKTREE_COMMAND_KEYS.map((key) => record[key]) : [input];
  if (Array.isArray(record?.["args"])) {
    // executable + args も argv と同様に扱い、シェルの -c とスクリプトを分離しない。
    fields.push([record["executable"] ?? record["command"] ?? record["cmd"], ...record["args"]]);
  }
  const segments: Segment[] = [];
  for (const value of fields) {
    if (Array.isArray(value)) {
      segments.push({
        words: value.filter((arg): arg is string => typeof arg === "string"),
        redirects: [],
      });
    } else if (typeof value === "string") {
      segments.push(...commandPathSegments(value));
    }
  }
  // ACP はシェルへの引数としてコマンド全体を渡す場合もある。
  for (const { words } of [...segments]) {
    const flag = words.findIndex((word) => /^-[a-z]*c$/.test(word));
    const script = words[flag + 1];
    if (
      flag >= 0 &&
      script &&
      words.slice(0, flag).some((word) => /(?:^|\/)(?:ba|z|da)?sh$/.test(word))
    ) {
      segments.push(...commandPathSegments(script));
    }
  }
  return { cwds, segments };
}

function commandPathSegments(value: string): Segment[] {
  const parsed = parseSegments(value);
  if (parsed) return parsed;
  // 展開などを含む場合も、空白を含む引用済みのパスは一つの引数として扱う。
  const tokens = value.match(/(?:[^\s;&|<>"'\\]|\\.|"[^"]*"|'[^']*')+/g) ?? [];
  return [{ words: tokens.map((word) => word.replace(/\\(.)|["']/g, "$1")), redirects: [] }];
}

// 未知の実行設定を無視すると、検査した環境と実際の実行環境が異なるおそれがある。
const WORKTREE_INPUT_KEYS = new Set([
  ...WORKTREE_COMMAND_KEYS,
  ...WORKTREE_CWD_KEYS,
  "args",
  "description",
  "timeout",
  "run_in_background",
  "timeout_ms",
  "timeoutMs",
  "justification",
  "prefix_rule",
  "WaitMsBeforeAsync",
  "NotificationTimeoutSeconds",
  "IsDaemon",
  "Blocking",
  "SafeToAutoRun",
  "toolSummary",
]);

function parseWorktreeInput(raw: unknown): Segment[] | null {
  if (typeof raw === "string") return parseSegments(raw);
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  let argv: unknown = raw;
  if (!Array.isArray(raw)) {
    if (Object.keys(rec).some((key) => !WORKTREE_INPUT_KEYS.has(key))) return null;
    if (rec["Blocking"] !== undefined && rec["Blocking"] !== true) return null;
    for (const key of ["IsDaemon", "run_in_background"]) {
      if (rec[key] !== undefined && rec[key] !== false) return null;
    }
    const keys = WORKTREE_COMMAND_KEYS.filter((k) => rec[k] !== undefined);
    if (keys.length !== 1) return null;
    const key = keys[0] ?? "";
    const value = rec[key];
    const args = rec["args"];
    if (key === "CommandLine")
      return typeof value === "string" && args === undefined ? parseSegments(value) : null;
    if ((key === "command" || key === "cmd") && typeof value === "string" && args === undefined)
      return parseSegments(value);
    if (Array.isArray(value) && args === undefined && key !== "executable") argv = value;
    else if (
      key !== "argv" &&
      typeof value === "string" &&
      (args === undefined || Array.isArray(args))
    )
      argv = [value, ...(args ?? [])];
    else return null;
  }
  if (!Array.isArray(argv) || !argv.length || argv.length > 512) return null;
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.length > 4096 || hasExpansion(arg) || /[;&|<>\\]/.test(arg))
      return null;
  }
  return [{ words: argv, redirects: [] }];
}

// 未知の実行ファイルやラッパーは承認対象。引数から別のコマンドを起動できるものは個別に制限する。
const LOCAL_COMMANDS = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "sort",
  "uniq",
  "cut",
  "tr",
  "diff",
  "cmp",
  "file",
  "stat",
  "du",
  "date",
  "which",
  "whoami",
  "uname",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "tree",
  "test",
  "grep",
  "rg",
  "find",
  "sed",
  "mkdir",
  "touch",
  "cp",
  "mv",
  "rm",
  "cd",
  "git",
  "npm",
  "pnpm",
  "yarn",
  "cargo",
  "node",
  "python",
  "python3",
  "go",
  "rustc",
  "tsc",
  "vitest",
  "biome",
  "eslint",
  "prettier",
  "make",
]);

function localArgumentsAllowed(name: string, args: string[]): boolean {
  switch (name) {
    case "printf":
      // bash の -v は後続コマンドの環境変数を書き換えられる。
      return !args[0]?.startsWith("-");
    case "rm":
      return (
        args.length > 0 &&
        args.every(
          (arg) =>
            !/^-[^-]*[rR]|^--r/.test(arg) &&
            !/[*?[]/.test(arg) &&
            ![".", "..", "/", "~"].includes(arg) &&
            !arg.endsWith("/."),
        )
      );
    case "cp":
      return !args.some((a) => /^-[^-]*[arRLP]|^--(archive|recursive|symbolic-link)/.test(a));
    case "find":
      return !args.some((a) => /^-(exec|ok|delete|fprint|fprintf|fls|L|follow)/.test(a));
    case "rg":
      return !args.some((a) => /^--(pre|hostname-bin|follow)|^-[^-]*L/.test(a));
    case "grep":
      return !args.some((a) => /^--dereference|^-[^-]*R/.test(a));
    case "sed":
      return (
        args[0] === "-n" &&
        /^[0-9]+(,[0-9]+)?p$/.test(args[1] ?? "") &&
        args.slice(2).every((a) => !a.startsWith("-"))
      );
    case "sort":
      return !args.some((a) => /^--co/.test(a));
    case "node":
    case "python":
    case "python3":
    case "rustc":
      return args.length === 1 && ["-v", "-V", "--version"].includes(args[0] ?? "");
    case "go":
      return (
        ["test", "build", "vet", "fmt", "version"].includes(args[0] ?? "") &&
        !args.some((a) => /^-exec|^-toolexec/.test(a))
      );
    case "make":
      return args.every((a) => /^[\w.-]+$/.test(a) && !a.startsWith("-"));
    case "cargo":
      return (
        ["build", "check", "test", "fmt", "clippy", "bench", "--version"].includes(args[0] ?? "") &&
        !args.some((arg) => arg.startsWith("--config"))
      );
    case "npm":
    case "pnpm":
    case "yarn":
      return isLocalPackageTask(args);
    default:
      return true;
  }
}

// パッケージ管理 CLI はサブコマンドの省略形や別名が多いため、ローカルタスクだけを認める。
function packageTaskIndex(args: string[]): number {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (
      ["-s", "--silent", "-r", "--recursive", "-w", "--workspace-root", "--offline"].includes(arg)
    )
      i++;
    else if (arg === "--filter" || arg === "-F" || arg === "--workspace") i += 2;
    else if (arg.startsWith("--filter=") || arg.startsWith("--workspace=")) i++;
    else break;
  }
  return i;
}

function isLocalPackageTask(args: string[]): boolean {
  const task = args[packageTaskIndex(args)];
  if (
    !task ||
    !/^(?:run|test|t|build|check|typecheck|lint|format|verify|vitest|tsc|biome|eslint|prettier|dev|start|ls|list|--version|-v)(?::[\w.-]+)*$/.test(
      task,
    )
  )
    return false;
  return !args.some(
    (a) =>
      /^(?:publish|global|exec|dlx|deploy|unpublish|push)$/i.test(a) ||
      /^--(?:global|location=global|prefix|registry|script-shell|config|userconfig|use-yarnrc|dir|cwd)|^-[^-]*[gC]/.test(
        a,
      ),
  );
}

function relativeTo(base: string, path: string): string {
  return !base || path.startsWith("/") ? path : `${base}/${path}`;
}

// Git は長いオプションの一部だけでも受理する。値を取るもの以外は完全一致で照合する。
const DIFF_FLAGS = [
  "--stat",
  "--shortstat",
  "--numstat",
  "--name-only",
  "--name-status",
  "--summary",
  "-p",
  "--patch",
  "--no-patch",
  "--no-color",
  "--color",
  "--no-ext-diff",
  "--no-textconv",
];
const HISTORY_FLAGS = [
  "--oneline",
  "--graph",
  "--decorate",
  "--no-decorate",
  "--all",
  "--reverse",
  "--first-parent",
  "--no-merges",
  "--merges",
];
const GIT_FLAGS: Readonly<Record<string, readonly string[]>> = {
  status: [
    "-s",
    "--short",
    "-b",
    "--branch",
    "-sb",
    "--porcelain",
    "--porcelain=v1",
    "--porcelain=v2",
    "--ignored",
    "-z",
    "-uno",
    "--untracked-files=no",
    "--untracked-files=all",
  ],
  diff: [
    ...DIFF_FLAGS,
    "--cached",
    "--staged",
    "--check",
    "--exit-code",
    "--quiet",
    "--color-words",
    "--word-diff",
    "-w",
    "--ignore-all-space",
  ],
  log: [...DIFF_FLAGS, ...HISTORY_FLAGS],
  show: [...DIFF_FLAGS, "--oneline", "-s"],
  "rev-parse": [
    "--abbrev-ref",
    "--show-toplevel",
    "--show-prefix",
    "--is-inside-work-tree",
    "--git-dir",
    "--short",
    "--verify",
    "--quiet",
    "-q",
  ],
  "ls-files": [
    "-z",
    "-s",
    "--stage",
    "-m",
    "--modified",
    "-d",
    "--deleted",
    "-o",
    "--others",
    "--exclude-standard",
    "--cached",
    "--unmerged",
    "--full-name",
  ],
  "check-ignore": ["-v", "--verbose", "-q", "--quiet", "--no-index"],
  grep: [
    "-n",
    "--line-number",
    "-i",
    "--ignore-case",
    "-l",
    "--files-with-matches",
    "-F",
    "--fixed-strings",
    "-E",
    "--extended-regexp",
    "-w",
    "--word-regexp",
    "--cached",
    "--no-color",
    "--color",
  ],
  blame: ["-s", "--porcelain", "--line-porcelain", "--show-email", "-e", "-w"],
  "merge-base": ["-a", "--all", "--is-ancestor", "--fork-point", "--octopus", "--independent"],
  shortlog: ["-n", "--numbered", "-s", "--summary", "-sn", "-e", "--email", "--all"],
  describe: ["--tags", "--all", "--always", "--dirty", "--long", "--exact-match"],
  "rev-list": [
    "--count",
    "--all",
    "--reverse",
    "--first-parent",
    "--left-right",
    "--no-merges",
    "--objects",
    "--oneline",
  ],
  "cat-file": ["-t", "-s", "-e", "-p"],
  "ls-tree": [
    "-r",
    "-d",
    "-t",
    "-l",
    "-z",
    "--name-only",
    "--name-status",
    "--full-tree",
    "--full-name",
  ],
  branch: [
    "--show-current",
    "--list",
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "-vv",
    "--verbose",
    "--no-color",
    "--color",
  ],
  tag: ["-l", "--list"],
  add: [
    "-A",
    "--all",
    "-u",
    "--update",
    "-N",
    "--intent-to-add",
    "-n",
    "--dry-run",
    "-v",
    "--verbose",
  ],
  commit: ["-a", "--all", "--allow-empty", "-q", "--quiet", "-v", "--verbose", "-s", "--signoff"],
};

function inspectGit(args: string[], dir: string, paths: string[], hasNext: boolean): boolean {
  let i = 0;
  while (args[i]?.startsWith("-")) {
    const option = args[i++];
    if (option === "--no-pager" || option === "--no-optional-locks") continue;
    if (option !== "-C") return false;
    const path = args[i++];
    if (!path || path.startsWith("~") || path.startsWith("-")) return false;
    dir = relativeTo(dir, path);
    paths.push(dir);
  }
  const sub = args[i++];
  if (!sub || !Object.hasOwn(GIT_FLAGS, sub)) return false;
  const flags = GIT_FLAGS[sub];
  if (!flags || (hasNext && (sub === "add" || sub === "commit"))) return false;
  const operands: string[] = [];
  let pathsOnly = false;
  while (i < args.length) {
    const arg = args[i++] ?? "";
    if (!arg) return false;
    if (!pathsOnly && flags.includes(arg)) continue;
    if (sub === "branch" || sub === "tag") {
      // 位置引数は共有 ref の作成になるため、一覧表示でも受理しない。
      if (sub === "branch" && arg.startsWith("--format=") && arg.length > "--format=".length)
        continue;
      return false;
    }
    if (!pathsOnly && arg === "--") {
      pathsOnly = true;
      continue;
    }
    if (!pathsOnly && sub === "commit") {
      if (arg === "-F" || arg.startsWith("--file=")) {
        const file = arg === "-F" ? args[i++] : arg.slice("--file=".length);
        if (!file || /^[-~]/.test(file)) return false;
        operands.push(file);
        continue;
      }
      if (arg.startsWith("--message=") && arg.length > "--message=".length) continue;
      if (arg === "--message" || /^-[a-z]+$/.test(arg)) {
        if (arg !== "--message") {
          const letters = arg.slice(1).replace(/m$/, "");
          if (![...letters].every((letter) => flags.includes(`-${letter}`))) return false;
          if (!arg.endsWith("m")) continue;
        }
        if (!args[i++]) return false;
        continue;
      }
    }
    if (!pathsOnly && (sub === "log" || sub === "show") && /^-[SG]/.test(arg)) {
      const pattern = arg.length === 2 ? args[i++] : arg.slice(2);
      if (!pattern || pattern.startsWith("-")) return false;
      continue;
    }
    if (!pathsOnly && (sub === "log" || sub === "rev-list" || sub === "show")) {
      if (arg === "-n") {
        if (!/^\d+$/.test(args[i++] ?? "")) return false;
        continue;
      }
      if (/^-\d+$/.test(arg) || /^--max-count=\d+$/.test(arg)) continue;
    }
    if (arg.startsWith("-")) return false;
    operands.push(arg);
  }
  return collectArguments(operands, dir, paths);
}

const LOCAL_ENV_KEYS = new Set([
  "CI",
  "NODE_ENV",
  "TZ",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NO_COLOR",
  "FORCE_COLOR",
  "TERM",
  "DEBUG",
  "VITEST",
  "JEST_WORKER_ID",
  "RUST_LOG",
  "RUST_BACKTRACE",
  "COLUMNS",
  "LINES",
]);

// 後続コマンドの実パス検査を無効にしない操作だけを先行区間に許可する。
const READ_ONLY_PREFIXES = new Set([
  "echo",
  "printf",
  "true",
  "false",
  "pwd",
  "ls",
  "cat",
  "head",
  "tail",
  "wc",
  "cut",
  "tr",
  "cmp",
  "stat",
  "du",
  "which",
  "whoami",
  "uname",
  "basename",
  "dirname",
  "realpath",
  "readlink",
  "test",
  "grep",
  "rg",
  "sed",
  "find",
  "sort",
  "uniq",
]);

function collectArguments(args: string[], dir: string, paths: string[]): boolean {
  for (const arg of args) {
    if (!arg) continue;
    const value = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : arg;
    if (value.startsWith("~") || /(^|\/)\.\.(\/|$)|:\/\/|[\\]/.test(value)) return false;
    if (arg.startsWith("-") && !arg.includes("=")) {
      if (arg.includes("/")) return false;
      // 短いオプションに連結したファイル名や -- 後のハイフン付きファイルも検査する。
      // -ft.git や -uo.git のような複合オプションに続く出力先も検査する。
      if (/^-[a-z]+[to]\.git$/i.test(arg)) return false;
      if (/^-[a-zA-Z].+/.test(arg)) paths.push(relativeTo(dir, arg.slice(2)));
      paths.push(relativeTo(dir, arg));
      continue;
    }
    paths.push(relativeTo(dir, value));
    if (arg !== value && !arg.startsWith("-")) paths.push(relativeTo(dir, arg));
  }
  return true;
}

// 各区間の引数とパスは inspectSegment で別途検証する。
function isCheckTask(command: string, args: string[]): boolean {
  if (args.some((arg) => /^--watch(?:All)?(?:=|$)/.test(arg) || arg === "watch")) return false;
  if (command === "vitest" && args.includes("dev")) return false;
  if ((command === "tsc" || command === "vitest") && args.includes("-w")) return false;
  if (command === "cargo")
    return ["check", "test", "build", "fmt", "clippy"].includes(args[0] ?? "");
  if (["tsc", "vitest", "biome", "eslint", "prettier"].includes(command)) return true;
  if (!["pnpm", "npm", "yarn"].includes(command)) return false;
  const i = packageTaskIndex(args);
  // タスク名より前の -w はワークスペース指定として扱う。
  if (args.includes("-w", i + 1)) return false;
  if (args[i] === "vitest" && args.includes("dev", i + 1)) return false;
  if (args[i] === "run" && /[:-]watch/i.test(args[i + 1] ?? "")) return false;
  if (args[i] === "run")
    return /^(?:test|build|check|typecheck|lint|format|verify)(?::[\w.-]+)*$/.test(
      args[i + 1] ?? "",
    );
  return /^(?:test|t|build|check|typecheck|lint|format|verify|vitest|tsc|biome|eslint|prettier|--version|-v)$/.test(
    args[i] ?? "",
  );
}

function isOutputFilter(segment: Segment): boolean {
  const [command, option, count] = segment.words;
  return (
    !segment.operator &&
    (command === "head" || command === "tail") &&
    (segment.words.length === 1 ||
      (segment.words.length === 2 && /^(?:-|-n|--lines=)\d+$/.test(option ?? "")) ||
      (segment.words.length === 3 && option === "-n" && /^\d+$/.test(count ?? "")))
  );
}

function touchesGitMetadata(path: string): boolean {
  return /(?:^|\/)\.git(?:\/|$)/i.test(path);
}

function inspectSegment(
  segment: Segment,
  dir: string,
  paths: string[],
  next: Segment | undefined,
): string | null {
  const { words, redirects } = segment;
  for (const path of redirects) {
    if (!path || path.startsWith("~")) return null;
    if (path !== "/dev/null") paths.push(relativeTo(dir, path));
  }
  let i = 0;
  while (i < words.length) {
    const word = words[i++] ?? "";
    if (/^[a-zA-Z_]\w*=/.test(word)) {
      if (
        !LOCAL_ENV_KEYS.has(word.slice(0, word.indexOf("="))) ||
        !collectArguments([word], dir, paths)
      )
        return null;
      continue;
    }
    if (word === "env") {
      while (i < words.length) {
        const opt = words[i] ?? "";
        if (["-i", "--ignore-environment", "--"].includes(opt)) i++;
        else if (opt === "-u" || opt === "--unset") {
          if (!LOCAL_ENV_KEYS.has(words[i + 1] ?? "")) return null;
          i += 2;
        } else if (opt.startsWith("--unset=") && LOCAL_ENV_KEYS.has(opt.slice("--unset=".length)))
          i++;
        else break;
      }
      continue;
    }
    if (!LOCAL_COMMANDS.has(word)) return null;
    const args = words.slice(i);
    if (word === "cd") {
      const path = args[0];
      if (!path || args.length !== 1 || /^[-~]/.test(path) || path.split("/").includes(".."))
        return null;
      const destination = relativeTo(dir, path);
      paths.push(destination);
      return destination;
    }
    if (word === "git") return inspectGit(args, dir, paths, !!next) ? dir : null;
    // sort の出力指定（短縮・複合指定を含む）と uniq の第2オペランドはファイルを書き換える。
    if (next && word === "sort" && args.some((a) => /^-(?!-).*o|^--o/.test(a))) return null;
    if (next && word === "uniq") {
      let first = 0;
      while (/^-[cdiuzD]+$/.test(args[first] ?? "")) first++;
      if (args[first] === "--") first++;
      if (args.length - first > 1) return null;
    }
    if (next && !READ_ONLY_PREFIXES.has(word)) {
      // 検証タスクの連結と、パイプ末尾で標準入力だけを読む head / tail に限定する。
      if (
        !isCheckTask(word, args) ||
        next.redirects.length ||
        (!isCheckTask(next.words[0] ?? "", next.words.slice(1)) &&
          !(segment.operator === "|" && isOutputFilter(next)))
      )
        return null;
    }
    return localArgumentsAllowed(word, args) && collectArguments(args, dir, paths) ? dir : null;
  }
  return null;
}

/** 各区間の構文とコマンドを調べる。実パス境界の検証はサーバーで行う。 */
export function inspectCommandForAutoWorktree(rawInput: unknown): WorktreeInspection {
  const segments = parseWorktreeInput(rawInput);
  if (!segments) return { safe: false, reason: "Unsupported command syntax" };
  let cwd: string | undefined;
  if (rawInput && typeof rawInput === "object") {
    const rec = rawInput as Record<string, unknown>;
    for (const key of WORKTREE_CWD_KEYS) {
      const path = rec[key];
      if (path === undefined) continue;
      if (
        cwd !== undefined ||
        typeof path !== "string" ||
        !path.trim() ||
        path.startsWith("~") ||
        hasExpansion(path) ||
        touchesGitMetadata(path) ||
        path.split("/").includes("..")
      )
        return { safe: false, reason: "Invalid cwd" };
      cwd = path;
    }
  }
  const paths: string[] = [];
  // cd は条件分岐・失敗・パイプ内実行で反映されない場合もある。到達しうる全ディレクトリを検査する。
  const dirs = new Set([""]);
  for (const [index, segment] of segments.entries()) {
    for (const dir of [...dirs]) {
      const next = inspectSegment(segment, dir, paths, segments[index + 1]);
      if (next === null) return { safe: false, reason: "Unsupported local command" };
      dirs.add(next);
      if (dirs.size > 16 || paths.length > 512)
        return { safe: false, reason: "Too many path candidates" };
    }
  }
  if (
    paths.some(
      (p) =>
        touchesGitMetadata(p) ||
        p.startsWith("~") ||
        p.split("/").includes("..") ||
        p.includes("\\"),
    )
  )
    return { safe: false, reason: "Invalid path" };
  return { safe: true, candidatePaths: [...new Set(paths)], ...(cwd ? { cwd } : {}) };
}

// 自動許可用の構文解析とは独立。認識できた特権実行を個別確認に回すためだけに使う。
const PRIVILEGED_PROGRAMS = new Set(["sudo", "sudoedit", "doas", "su", "pkexec"]);
const COMMAND_SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const CONTROL_WORDS = new Set([
  "!",
  "if",
  "then",
  "else",
  "elif",
  "while",
  "until",
  "do",
  "coproc",
]);
const WRAPPER_ARGUMENTS = new Map<string, readonly string[]>([
  ["env", ["-u", "--unset", "-C", "--chdir", "-a", "--argv0"]],
  ["command", []],
  ["exec", ["-a"]],
  ["builtin", []],
  ["nohup", []],
  ["nice", ["-n", "--adjustment"]],
  ["ionice", ["-c", "-n", "--class", "--classdata"]],
  ["time", ["-f", "-o", "--format", "--output"]],
  ["timeout", ["-s", "-k", "--signal", "--kill-after"]],
  ["stdbuf", ["-i", "-o", "-e", "--input", "--output", "--error"]],
  ["setsid", []],
  ["caffeinate", ["-t", "-w"]],
  ["xargs", ["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s", "--max-args", "--max-procs"]],
  ["watch", ["-n", "--interval"]],
  ["unbuffer", []],
  ["script", ["-T", "-I", "-O", "--log-out", "--log-in"]],
]);
const COMMAND_ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;
const MAX_COMMAND_DEPTH = 4;
const MAX_COMMAND_BYTES = 16 * 1024;

function exceedsCommandLimit(source: string): boolean {
  return (
    source.length > MAX_COMMAND_BYTES || new TextEncoder().encode(source).length > MAX_COMMAND_BYTES
  );
}

function programName(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

function mayContainPrivilege(source: string): boolean {
  return /\b(?:sudoedit|sudo|doas|su|pkexec)\b/.test(source.replace(/\\\n|['"\\]/g, ""));
}

// argv は引数の境界を保持し、シェルへ渡す箇所だけを再解析する。
function privilegedWords(
  words: readonly string[],
  depth: number,
  onShellInput?: () => boolean,
): boolean {
  const nested = (source: string) => scanPrivilege(source, depth + 1);
  let i = 0;
  while (i < words.length) {
    const word = words[i++] ?? "";
    if (COMMAND_ASSIGNMENT.test(word) || CONTROL_WORDS.has(word)) continue;
    const name = programName(word);
    if (PRIVILEGED_PROGRAMS.has(name)) return true;
    if (name === "eval") return nested(words.slice(i).join(" "));
    if (name === "find") {
      for (; i < words.length; i++) {
        if (!/^-((exec|ok)(dir)?)$/.test(words[i] ?? "")) continue;
        const start = ++i;
        while (i < words.length && words[i] !== ";" && words[i] !== "+") i++;
        const args = words.slice(start, i);
        if (
          depth >= MAX_COMMAND_DEPTH
            ? mayContainPrivilege(args.join(" "))
            : privilegedWords(args, depth + 1)
        )
          return true;
      }
      return false;
    }
    const shell = COMMAND_SHELLS.has(name);
    const values = WRAPPER_ARGUMENTS.get(name);
    if (!shell && !values) return false;
    let shellCommand = false;
    let scriptFileSeen = false;
    while (i < words.length) {
      const flag = words[i] ?? "";
      if (name === "env" && (flag === "-" || COMMAND_ASSIGNMENT.test(flag))) {
        i++;
        continue;
      }
      if (shell && /^[-+][A-Za-z]+$/.test(flag)) {
        // -euo や -oc でも o/O ごとに次の語を消費してからコマンドを読む。
        i++;
        for (const option of flag) if (option === "o" || option === "O") i++;
        // -c の後にも -o pipefail や -- が続くため、オプションの末尾まで待つ。
        if (flag.includes("c")) shellCommand = true;
        continue;
      }
      if (shell && flag === "-") {
        i++;
        break;
      }
      if (!flag.startsWith("-") || flag === "-") {
        // GNU ではファイル名の後にもオプションを置ける。BSD では次の語が実行位置。
        if (name !== "script" || scriptFileSeen) break;
        scriptFileSeen = true;
        i++;
        continue;
      }
      i++;
      if (flag === "--") break;
      if (name === "command" && /^-[pVv]*[Vv]/.test(flag)) return false;
      if (shell || name === "script") {
        if (flag === "--command") return nested(words[i] ?? "");
        if (flag.startsWith("--command=")) return nested(flag.slice("--command=".length));
      }
      if (name === "script" && /^-[a-zA-Z]*c$/.test(flag)) return nested(words[i] ?? "");
      if (name === "script" && flag === "-t") {
        // BSD の秒数だけを別引数として読み、GNU の省略可能な値とは区別する。
        if (/^\d+(?:\.\d+)?$/.test(words[i] ?? "")) i++;
        continue;
      }
      if (
        name === "env" &&
        (flag.startsWith("-S") || flag.startsWith("--split-string=") || flag === "--split-string")
      ) {
        const split =
          flag === "-S" || flag === "--split-string"
            ? words[i++]
            : flag.replace(/^(?:-S|--split-string=)/, "");
        return nested(["env", split, ...words.slice(i)].join(" "));
      }
      if (values?.includes(flag) || (shell && ["--init-file", "--rcfile"].includes(flag))) {
        i++;
        continue;
      }
      if (
        /^-(?:\d+|[A-Za-z]+[0-9]+)$/.test(flag) ||
        /^--?(?:ignore-environment|foreground|preserve-status|verbose)$/.test(flag)
      )
        continue;
      if (
        (name === "env" && /^-[iv0]+$/.test(flag)) ||
        (name === "time" && /^-[apv]+$/.test(flag)) ||
        (name === "unbuffer" && flag === "-p") ||
        (name === "setsid" && /^-[cfw]+$/.test(flag)) ||
        (name === "exec" && /^-[cl]+$/.test(flag)) ||
        (name === "command" && flag === "-p") ||
        (name === "caffeinate" && /^-[dimsu]+$/.test(flag)) ||
        // xargs の任意引数は同じ語に連結される。次の語はコマンド候補のまま残す。
        (name === "xargs" &&
          (/^-[0rtpx]*[iel]/.test(flag) ||
            /^--(?:replace|eof|max-lines)(?:=|$)/.test(flag) ||
            /^-[0rtpx]+$/.test(flag))) ||
        (name === "script" && /^-[qae]+$/.test(flag)) ||
        (name === "stdbuf" && /^-[ioe].+/.test(flag))
      )
        continue;
      // 未知のオプションで実行位置が曖昧なときは残りを保守的に扱う。
      return words
        .slice(i - 1)
        .some(
          (arg) =>
            PRIVILEGED_PROGRAMS.has(programName(arg)) ||
            (/\s|=/.test(arg) && mayContainPrivilege(arg)),
        );
    }
    if (shellCommand) return nested(words[i] ?? "");
    if (shell) return onShellInput?.() ?? false;
    if (name === "timeout" || (name === "script" && !scriptFileSeen)) i++;
    if (name === "watch") return nested(words.slice(i).join(" "));
  }
  return false;
}

function scanPrivilege(source: string, depth: number): boolean {
  if (depth > MAX_COMMAND_DEPTH || exceedsCommandLimit(source)) return mayContainPrivilege(source);

  // 入れ子の置換は同じカーソルで走査する。引用中の区切りは外側のコマンドを分割しない。
  let pos = 0;
  type Heredoc = { delimiter: string; quoted: boolean; shell: boolean };
  function scan(level: number, end = "", hereInput?: string, heredoc?: Heredoc): boolean {
    if (level > MAX_COMMAND_DEPTH) {
      const rest = source.slice(pos);
      pos = source.length;
      return mayContainPrivilege(rest);
    }
    let words: string[] = [];
    let word = "";
    let quoted = "";
    let started = false;
    let redirect = "";
    let useInput = true;
    // 上書きされた heredoc も本文は宣言順に読み、標準入力には最後の指定だけを使う。
    const pending: Heredoc[] = [];
    let quotedDelimiter = false;
    let piped = hereInput !== undefined || heredoc !== undefined;
    const onShellInput = () => {
      if (hereInput !== undefined) {
        const input = hereInput;
        hereInput = undefined;
        if (scanPrivilege(input, level + 1)) return true;
      }
      if (heredoc) heredoc.shell = true;
      return false;
    };
    const flush = () => {
      if (!started) return;
      if (redirect === "<<") {
        const doc = { delimiter: word, quoted: quotedDelimiter, shell: false };
        pending.push(doc);
        if (useInput) {
          hereInput = undefined;
          heredoc = doc;
        }
        quotedDelimiter = false;
      } else if (redirect === "<<<" && useInput) {
        heredoc = undefined;
        hereInput = word;
      } else if (!redirect) words.push(word);
      redirect = "";
      word = "";
      started = false;
    };
    while (pos < source.length) {
      const ch = source.charAt(pos++);
      const next = source.charAt(pos);
      if (!quoted && ch === end) break;
      if (redirect === "<<" && (ch === "'" || ch === '"' || ch === "\\")) quotedDelimiter = true;
      if (ch === "\\" && quoted !== "'" && next) {
        pos++;
        if (next !== "\n") {
          if (quoted && !'$`"\\'.includes(next)) word += "\\";
          word += next;
          started = true;
        }
        continue;
      }
      if (ch === quoted) {
        quoted = "";
        continue;
      }
      if (!quoted && (ch === "'" || ch === '"')) {
        quoted = ch;
        started = true;
        continue;
      }
      if (
        quoted !== "'" &&
        (ch === "`" || (next === "(" && (ch === "$" || (!quoted && "<>".includes(ch)))))
      ) {
        if (ch !== "`") pos++;
        if (scan(level + 1, ch === "`" ? "`" : ")")) return true;
        word += "$()";
        started = true;
        continue;
      }
      if (quoted) {
        word += ch;
        continue;
      }
      if (!started && ch === "#") {
        while (pos < source.length && source[pos] !== "\n") pos++;
        continue;
      }
      if (ch === "<" || ch === ">") {
        const numbered = /^\d+$/.test(word);
        const stdin = !numbered || /^0+$/.test(word);
        if (numbered) {
          started = false;
          word = "";
        }
        flush();
        redirect = ch;
        // 別 FD は標準入力を上書きしない。入力が未確定なら <&3 等に備え従来どおり検査する。
        useInput = stdin || (hereInput === undefined && !heredoc);
        if (next === ch || next === "&" || next === "|") redirect += source.charAt(pos++);
        if (redirect === "<<" && source[pos] === "<") {
          pos++;
          redirect = "<<<";
        }
        if (redirect === "<<" && source[pos] === "-") pos++;
        continue;
      }
      const groupBrace = (ch === "{" || ch === "}") && !started && (!next || /[\s;&|]/.test(next));
      if (";&|\n()".includes(ch) || groupBrace) {
        flush();
        if (privilegedWords(words, level, onShellInput)) return true;
        // パイプ先の先頭コマンドまで改行とグループ開始をまたぐ。サブシェルには入力を渡し切る。
        const awaitingCommand = piped && words.length === 0;
        if (
          ch === "(" &&
          scan(
            level + 1,
            ")",
            awaitingCommand ? hereInput : undefined,
            awaitingCommand ? heredoc : undefined,
          )
        )
          return true;
        piped = (ch === "|" && next !== "|") || (awaitingCommand && (ch === "\n" || ch === "{"));
        if (!piped) {
          hereInput = undefined;
          heredoc = undefined;
        }
        if (ch === "|" && (next === "|" || next === "&")) pos++;
        words = [];
        if (ch !== "\n") continue;
        for (const doc of pending) {
          const start = pos;
          let body: string | undefined;
          while (pos < source.length) {
            const newline = source.indexOf("\n", pos);
            const stop = newline < 0 ? source.length : newline;
            if (source.slice(pos, stop).replace(/^\t+/, "") === doc.delimiter) {
              body = source.slice(start, pos);
              pos = stop + 1;
              break;
            }
            pos = stop + 1;
          }
          body ??= source.slice(start);
          // 引用されていない終端語なら、データ用 heredoc でも置換は実行される。
          if (
            !doc.quoted &&
            /\$\(|`/.test(body) &&
            scanPrivilege(`"${body.replaceAll('"', '\\"')}"`, level + 1)
          )
            return true;
          if (doc.shell && scanPrivilege(body, level + 1)) return true;
          if (doc === heredoc) {
            hereInput = body;
            heredoc = undefined;
          }
        }
        pending.length = 0;
        continue;
      }
      if (/\s/.test(ch)) {
        flush();
        continue;
      }
      word += ch;
      started = true;
    }
    flush();
    return privilegedWords(words, level, onShellInput);
  }
  return scan(depth);
}

/** title は呼び出し側が execute の場合だけ渡す。説明やファイルの本文は検索しない。 */
export function requestsPrivilegeEscalation(rawInput: unknown, title?: string): boolean {
  let found = false;
  function inspect(value: unknown, args?: unknown): boolean {
    const argv = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
    const strings = argv.filter((s): s is string => typeof s === "string");
    if (!strings.some((s) => s.trim())) return false;
    found = true;
    if (typeof value === "string" && args === undefined) return scanPrivilege(value, 0);
    if (Array.isArray(args)) {
      for (const arg of args) if (typeof arg === "string") strings.push(arg);
    } else if (typeof args === "string") strings.push(args);
    const source = strings.join(" ");
    if (exceedsCommandLimit(source)) return mayContainPrivilege(source);
    if (typeof value === "string") {
      // 文字列のコマンドに別添の引数を結合する場合も、引数内の区切りを実行位置にしない。
      const suffix =
        typeof args === "string"
          ? args
          : strings
              .slice(1)
              .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
              .join(" ");
      return scanPrivilege(`${value} ${suffix}`, 0);
    }
    return strings.length === 1 ? scanPrivilege(source, 0) : privilegedWords(strings, 0);
  }
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const record = rawInput as Record<string, unknown>;
    if (WORKTREE_COMMAND_KEYS.some((key) => inspect(record[key], record.args))) return true;
  } else if (inspect(rawInput)) return true;
  return !found && !!title && scanPrivilege(title, 0);
}
