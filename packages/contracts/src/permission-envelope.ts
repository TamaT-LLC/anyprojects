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
