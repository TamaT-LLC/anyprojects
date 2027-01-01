import { fileURLToPath } from "node:url";
import {
  extractMcpServerName,
  isStructuredMcpTool,
  matchesMcpServerToolPrefix,
} from "@anyprojects/acp-adapters";
import {
  ANYPROJECTS_MCP_SERVER_NAME,
  isToolAllowedForRole,
  type McpCatalogRole,
} from "@anyprojects/mcp-bridge";
import { isCurrentLocalFolder } from "../../git/worktree.js";
import { isControlKeyName, isWithinDirectory } from "../../security/secret-paths.js";
import {
  CHAT_SCOPE,
  type EngineId,
  type ExtraAllowedCommandRule,
  explicitCommandPaths,
  htmlToolDisplay,
  inspectCommandForAutoWorktree,
  matchesExtraAllowedCommands,
  type PermissionEscalationCode,
  type PermissionEscalationReason,
  type PermissionMode,
  type ProjectRepository,
  pathDisplayName,
  requestsPrivilegeEscalation,
  type Thread,
  type ThreadRole,
  type TrustLevel,
  tokenizeSingleShellFreeCommand,
} from "./contracts.js";
import {
  basename,
  dirname,
  homedir,
  isAbsolute,
  join,
  lstatSync,
  realpathSync,
  relative,
  resolve,
  sep,
  statSync,
} from "./filesystem.js";

export const COORDINATOR_ALLOWED_TOOL_KINDS = new Set(["read", "search", "think"]);

export const WORKER_FILE_WRITE_TOOL_KINDS = new Set(["write", "edit", "delete", "move"]);

export function resolvePermissionMcpServer(params: {
  readonly toolName: string;
  readonly rawInput?: unknown;
  readonly mcpServer?: string;
  readonly hasExplicitToolName?: boolean;
}): string | undefined {
  const explicit = params.mcpServer?.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  return extractMcpServerName({
    toolName: params.toolName,
    rawInput: params.rawInput,
    ...(params.hasExplicitToolName !== undefined
      ? { hasExplicitToolName: params.hasExplicitToolName }
      : {}),
  });
}

function isAnyProjectsMcpToolName(
  toolName: string,
  mcpServer: string | undefined,
  hasExplicitToolName: boolean,
): boolean {
  return (
    mcpServer === ANYPROJECTS_MCP_SERVER_NAME ||
    (mcpServer === undefined &&
      hasExplicitToolName &&
      matchesMcpServerToolPrefix(toolName, ANYPROJECTS_MCP_SERVER_NAME))
  );
}

const CANDIDATE_PATH_KEYS: readonly string[] = [
  "path",
  "filePath",
  "file_path",
  "targetPath",
  "target_path",
  "target",
  "filename",
  "file",
  "sourcePath",
  "destPath",
];

const PROTECTED_PATH_KEYS = [...CANDIDATE_PATH_KEYS, "TargetFile", "AbsolutePath", "SearchPath"];

function extractCandidatePathsFromRawInput(
  rawInput: unknown,
  keys = CANDIDATE_PATH_KEYS,
): string[] {
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return [];
  }
  const rec = rawInput as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) {
        paths.push(trimmed);
      }
    }
  }
  if (Array.isArray(rec["paths"])) {
    for (const item of rec["paths"]) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) {
          paths.push(trimmed);
        }
      }
    }
  }
  return paths;
}

export function canonicalizeForBoundaryCheck(
  targetPath: string,
  cache?: Map<string, string>,
): string {
  const abs = resolve(targetPath);
  const cached = cache?.get(abs);
  if (cached !== undefined) {
    return cached;
  }
  let canonical: string;
  try {
    canonical = realpathSync(abs);
  } catch {
    // Target file may not exist yet; canonicalize nearest existing ancestor directory
    const parent = dirname(abs);
    if (parent === abs) {
      canonical = abs;
    } else {
      canonical = join(canonicalizeForBoundaryCheck(parent, cache), basename(abs));
    }
  }
  cache?.set(abs, canonical);
  return canonical;
}

function areAllPathsInsideDirectory(paths: readonly string[], baseDir: string): boolean {
  const realpathCache = new Map<string, string>();
  const resolvedBase = canonicalizeForBoundaryCheck(baseDir, realpathCache);
  for (const candidatePath of paths) {
    const rawTarget = isAbsolute(candidatePath)
      ? resolve(candidatePath)
      : resolve(resolvedBase, candidatePath);
    const resolvedTarget = canonicalizeForBoundaryCheck(rawTarget, realpathCache);
    const rel = relative(resolvedBase, resolvedTarget);
    if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) {
      return false;
    }
  }
  return true;
}

function areCommandRawInputPathsWithinWorktree(rawInput: unknown, worktreePath: string): boolean {
  const candidatePaths = extractCandidatePathsFromRawInput(rawInput);
  if (candidatePaths.length > 0 && !areAllPathsInsideDirectory(candidatePaths, worktreePath)) {
    return false;
  }
  let effectiveCwd = worktreePath;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const cwdKey of ["cwd", "workdir", "workingDirectory", "dir"]) {
      const val = rec[cwdKey];
      if (typeof val === "string" && val.trim().length > 0) {
        const trimmedCwd = val.trim();
        if (!areAllPathsInsideDirectory([trimmedCwd], worktreePath)) {
          return false;
        }
        effectiveCwd = isAbsolute(trimmedCwd)
          ? trimmedCwd
          : resolve(canonicalizeForBoundaryCheck(worktreePath), trimmedCwd);
      }
    }
  }
  const tokens = tokenizeSingleShellFreeCommand(rawInput);
  if (!tokens) {
    return false;
  }
  const pathTokens: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const hasAssignment = token.includes("=");
    const value = hasAssignment ? token.slice(token.indexOf("=") + 1) : token;
    if (value.startsWith("~/") || value === "~") {
      return false;
    }
    if (i === 0) {
      if (
        value.startsWith("/") ||
        value.startsWith(".") ||
        value.includes("/") ||
        value.includes("\\")
      ) {
        pathTokens.push(isAbsolute(value) ? value : resolve(effectiveCwd, value));
      }
      continue;
    }
    if (value.length > 0 && (!value.startsWith("-") || hasAssignment)) {
      pathTokens.push(isAbsolute(value) ? value : resolve(effectiveCwd, value));
    }
  }
  if (pathTokens.length > 0 && !areAllPathsInsideDirectory(pathTokens, worktreePath)) {
    return false;
  }
  return true;
}

export type PermissionPolicyOutcome =
  | "deny_secret"
  | "auto_allow"
  | "deny_coordinator"
  | "escalate";

export function writableFolders(thread: Thread, repos: readonly ProjectRepository[]) {
  if (thread.readOnly || thread.role === "coordinator" || thread.projectId === CHAT_SCOPE)
    return [];
  return repos.filter(
    (repo) =>
      repo.projectId === thread.projectId &&
      repo.kind === "folder" &&
      (repo.id === thread.repoId ||
        repo.sharedWrite ||
        thread.additionalWriteRepoIds?.includes(repo.id)) &&
      isCurrentLocalFolder(repo),
  );
}

export function describeWriteScope(thread: Thread, repos: readonly ProjectRepository[]) {
  const writable = new Set(writableFolders(thread, repos));
  return repos.map((repo) =>
    repo.kind === "folder" ? { ...repo, writable: writable.has(repo) } : repo,
  );
}

function insideWritableRoots(target: string, roots: readonly string[]) {
  return roots.some(
    (root) =>
      areAllPathsInsideDirectory([target], root) &&
      !relative(root, canonicalizeForBoundaryCheck(target))
        .split(/[\\/]/)
        .some((part) => part.toLowerCase() === ".git"),
  );
}

function isLocalWorktreeCommand(
  rawInput: unknown,
  worktree: string,
  additional: readonly string[] = [],
): boolean {
  const inspection = inspectCommandForAutoWorktree(rawInput);
  if (!inspection.safe) return false;
  try {
    const root = realpathSync(worktree);
    const roots = [root, ...additional];
    const cwd = resolve(root, inspection.cwd ?? ".");
    // 作業領域の外にあるリンク自体の削除・移動も禁止する。
    const inside = (target: string) =>
      [...roots, resolve(worktree)].some((base) => {
        const rel = relative(base, target);
        return !isAbsolute(rel) && !rel.startsWith("..");
      });
    if (!inside(cwd)) return false;
    if (!statSync(cwd).isDirectory() || !insideWritableRoots(cwd, roots)) return false;
    const paths = [...inspection.candidatePaths, ...extractCandidatePathsFromRawInput(rawInput)];
    const targets: string[] = [];
    for (const path of paths) {
      if (path.startsWith("~") || path.split("/").includes("..")) return false;
      const target = resolve(cwd, path);
      if (!inside(target)) return false;
      // 新規ファイルは許可するが、リンク切れや権限エラーを未作成扱いしない。
      let ancestor = target;
      while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
        const parent = dirname(ancestor);
        if (parent === ancestor) return false;
        ancestor = parent;
      }
      realpathSync(ancestor);
      targets.push(target);
    }
    return targets.every((target) => insideWritableRoots(target, roots));
  } catch {
    return false;
  }
}

// grep/rg の検索式はファイル名と同じ文字列でもパスではない。-f の引数はファイル。
function commandPathOperands(words: readonly string[]): readonly string[] {
  const [command, ...args] = words;
  if (!command) return words;
  const name = basename(command);
  if (name === "echo" || name === "printf") return [command];
  if (name === "git" && args[0] === "grep") return [command, ...commandPathOperands(args)];
  if (!["grep", "egrep", "fgrep", "rg"].includes(name)) return words;
  let needsPattern = true;
  let options = true;
  const paths: string[] = [command];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (options && arg === "--files") {
      needsPattern = false;
      continue;
    }
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (
      options &&
      /^(?:-[ABCm]|--(?:before-context|after-context|context|max-count|include|exclude|exclude-dir))$/.test(
        arg,
      )
    ) {
      i++;
      continue;
    }
    if (options && name === "rg" && /^(?:-[gtT]|--(?:glob|iglob|type|type-not))$/.test(arg)) {
      i++;
      continue;
    }
    if (options && (arg === "-e" || arg === "--regexp")) {
      needsPattern = false;
      i++;
      continue;
    }
    if (options && (arg.startsWith("--regexp=") || arg.startsWith("-e"))) {
      needsPattern = false;
      continue;
    }
    if (options && (arg === "-f" || arg === "--file")) {
      needsPattern = false;
      const file = args[++i];
      if (file) paths.push(file);
      continue;
    }
    if (options && (arg.startsWith("--file=") || arg.startsWith("-f"))) {
      needsPattern = false;
      paths.push(arg.slice(arg.startsWith("--file=") ? 7 : 2));
      continue;
    }
    if (options && arg.startsWith("-")) {
      paths.push(arg);
      continue;
    }
    if (needsPattern) {
      needsPattern = false;
      continue;
    }
    paths.push(arg);
  }
  return paths;
}

function localFileUrlPath(value: string): string | null {
  try {
    const url = new URL(value);
    // リモートホストや UNC を realpath で問い合わせない。
    if (url.hostname) return null;
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      // Windows の file:///data/... など、ホストと異なる形式も検査する。
      path = decodeURIComponent(url.pathname);
      if (process.platform === "win32" && /^\/[a-z]:[\\/]/i.test(path)) path = path.slice(1);
    }
    return /^[\\/]{2}/.test(path) || path.includes("\0") ? null : path;
  } catch {
    return null;
  }
}

const EAGER_PREFIX = "mcp_anyprojects_";

export function isEagerBuiltin(
  engine: EngineId | undefined,
  role: McpCatalogRole,
  name: string,
  explicit: boolean | undefined,
) {
  return (
    engine === "antigravity" &&
    explicit === true &&
    name.startsWith(EAGER_PREFIX) &&
    isToolAllowedForRole(role, name.slice(EAGER_PREFIX.length))
  );
}

// 内蔵 MCP だけ本文のシェル解釈を省く。外部ラッパーは元のコマンド検査も維持する。
export function boundaryInput(
  input: unknown,
  kind: string,
  name: string,
  eagerAllowed = true,
  server = extractMcpServerName({ toolName: name, rawInput: input }),
) {
  if (!isStructuredMcpTool(name)) return { input, kind };
  const builtin = name.startsWith(EAGER_PREFIX)
    ? eagerAllowed && (server === undefined || server === ANYPROJECTS_MCP_SERVER_NAME)
    : isAnyProjectsMcpToolName(name, server, true);
  const paths: string[] = [];
  const pending = [input];
  let invalidArguments = false;
  if (name === "call_mcp_tool" && input && typeof input === "object") {
    for (const key of ["Arguments", "arguments"]) {
      const raw = (input as Record<string, unknown>)[key];
      if (typeof raw !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          pending.push(parsed);
          continue;
        }
      } catch {
        // 不正な引数も元の入力で検査し、自動許可しない。
      }
      invalidArguments = true;
    }
  }
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object") continue;
    paths.push(...extractCandidatePathsFromRawInput(value, PROTECTED_PATH_KEYS));
    for (const child of Object.values(value))
      if (child && typeof child === "object") pending.push(child);
  }
  if (!builtin || invalidArguments) {
    return {
      input:
        input && typeof input === "object" && !Array.isArray(input) ? { ...input, paths } : input,
      kind,
      invalidArguments,
    };
  }
  return { input: { paths }, kind: "other" };
}

export function attachmentTargetPaths(
  input: unknown,
  kind: string,
  cwd: string,
  root: string | undefined,
  originalInput: unknown,
) {
  if (!root) return null;
  const paths = extractCandidatePathsFromRawInput(input).map((p) =>
    canonicalizeForBoundaryCheck(resolve(cwd, p)),
  );
  const canonicalRoot = canonicalizeForBoundaryCheck(root);
  const command = kind === "execute" ? JSON.stringify(originalInput) : undefined;
  return paths.some((p) => p === canonicalRoot || p.startsWith(canonicalRoot + sep)) ||
    command?.includes(root) ||
    command?.includes(canonicalRoot)
    ? paths
    : null;
}

export function allowsStagedAttachmentAccess(
  paths: readonly string[],
  stagedPaths: ReadonlySet<string> | null,
) {
  return stagedPaths !== null && paths.length > 0 && paths.every((path) => stagedPaths.has(path));
}

export function allowsImmediateMcpInput(
  input: unknown,
  kind: string,
  cwd: string,
  secretsDir: string,
  attachmentRoot?: string,
  name = "",
) {
  const target = boundaryInput(input, kind, name);
  return (
    !targetsProtectedFolder(target.input, target.kind === "execute", cwd, [secretsDir], true) &&
    attachmentTargetPaths(target.input, target.kind, cwd, attachmentRoot, input) === null &&
    !target.invalidArguments
  );
}

/** 明示されたファイル・コマンドのパスだけを調べ、編集本文や検索語には触れない。 */
function targetsProtectedFolder(
  rawInput: unknown,
  execute: boolean,
  worktreePath: string | null,
  roots: readonly string[],
  protectControlKey = false,
): boolean {
  const cache = new Map<string, string>();
  const windows = process.platform === "win32";
  const protectedPaths = new Set(roots.map((root) => canonicalizeForBoundaryCheck(root, cache)));
  const driveLessRoots = windows ? roots.filter((root) => /^[\\/](?![\\/])/.test(root)) : [];
  const targetPath = (path: string, base: string | null) => {
    if (path === "~" || path.startsWith("~/") || (windows && path.startsWith("~\\")))
      return join(homedir(), path.slice(1));
    return base
      ? resolve(base, path)
      : isAbsolute(path) || (protectControlKey && isControlKeyName(basename(path)))
        ? resolve(path)
        : null;
  };
  const protectedTarget = (path: string | null) => {
    if (!path) return false;
    // シンボリックリンクそのものの移動・削除と、リンク経由の書き込みの両方を検査する。
    const entry = join(canonicalizeForBoundaryCheck(dirname(path), cache), basename(path));
    const canonical = canonicalizeForBoundaryCheck(path, cache);
    if (
      protectControlKey &&
      (isControlKeyName(basename(entry)) || isControlKeyName(basename(canonical)))
    )
      return true;
    // cd でドライブが切り替わった後も、そのドライブ上の保護パスを照合する。
    for (const root of driveLessRoots) {
      protectedPaths.add(canonicalizeForBoundaryCheck(resolve(path, root), cache));
    }
    for (const root of protectedPaths) {
      if (isWithinDirectory(entry, root) || isWithinDirectory(canonical, root)) return true;
    }
    return false;
  };
  const resolveTargetCandidates = (rawPath: string, bases: readonly (string | null)[]) => {
    const path = /^file:\/\//i.test(rawPath) ? localFileUrlPath(rawPath) : rawPath;
    if (path === null) return [];
    const candidates = new Set(bases.map((base) => targetPath(path, base)));
    // 通常のルート相対パスと MSYS のドライブ指定を、後続の相対パスにも引き継ぐ。
    const msys = windows ? /^[\\/]([a-zA-Z])(?:[\\/](.*))?$/.exec(path) : null;
    if (msys?.[1]) {
      candidates.add(
        resolve(`${msys[1].toUpperCase()}:\\${(msys[2] ?? "").replace(/[\\/]+/g, "\\")}`),
      );
    }
    // 解釈を切り捨てて許可しない。候補が多すぎる場合は URL 変換失敗と同様に拒否する。
    return candidates.size > 4 ? [] : [...candidates];
  };
  const blocked = (paths: readonly (string | null)[]) =>
    !paths.length || paths.some(protectedTarget);
  const { cwds, segments } = execute ? explicitCommandPaths(rawInput) : { cwds: [], segments: [] };
  let currentCwds = worktreePath ? resolveTargetCandidates(worktreePath, [resolve(".")]) : [null];
  if (blocked(currentCwds)) return true;
  for (const dir of cwds) {
    currentCwds = resolveTargetCandidates(dir, currentCwds);
    if (blocked(currentCwds)) return true;
  }
  if (
    extractCandidatePathsFromRawInput(rawInput, PROTECTED_PATH_KEYS).some((path) =>
      blocked(resolveTargetCandidates(path, currentCwds)),
    )
  )
    return true;
  const commands = [segments];
  if (windows && execute) {
    // POSIX の字句解析では \ がエスケープとして消えるため、Windows の区切りとしても調べる。
    const input = typeof rawInput === "string" ? { command: rawInput } : rawInput;
    if (input && typeof input === "object") {
      const normalized: Record<string, string> = {};
      for (const [key, value] of Object.entries(input)) {
        if (typeof value === "string" && value.includes("\\"))
          normalized[key] = value.replaceAll("\\", "/");
      }
      if (Object.keys(normalized).length) commands.push(explicitCommandPaths(normalized).segments);
    }
  }
  for (const group of commands) {
    let commandCwds = currentCwds;
    for (const { words, redirects } of group) {
      const operands = protectControlKey ? commandPathOperands(words) : words;
      for (const arg of [...operands, ...redirects]) {
        const path = arg.replace(/^(?:--?[\w-]+|\w+)=|^-[a-zA-Z](?=\/)/, "");
        if (!path || (/^[a-z][a-z0-9+.-]+:\/\//i.test(path) && !/^file:\/\//i.test(path))) continue;
        if (blocked(resolveTargetCandidates(path, commandCwds))) return true;
      }
      if (words[0] === "cd" && words[1]) {
        commandCwds = resolveTargetCandidates(words.at(-1) ?? words[1], commandCwds);
        if (blocked(commandCwds)) return true;
      }
    }
  }
  return false;
}

export interface PermissionPolicyParams {
  readonly mcpServerConflict?: boolean;
  readonly invalidWrapperArguments?: boolean;
  readonly engine?: EngineId;
  readonly catalogRole?: McpCatalogRole;
  readonly privileged?: boolean;
  readonly title?: string;
  readonly permissionMode?: PermissionMode;
  readonly role: ThreadRole;
  readonly toolName: string;
  readonly toolKind: string;
  readonly rawInput?: unknown;
  readonly mcpServer?: string;
  readonly hasExplicitToolName?: boolean;
  readonly worktreePath: string | null;
  readonly additionalReadableRoots?: readonly string[];
  readonly additionalWritableRoots?: readonly string[];
  readonly matchedFolders?: readonly ProjectRepository[];
  readonly protectedFolderRoots?: readonly string[];
  /** 承認理由に付ける、`protectedFolderRoots` の各フォルダの ID。 */
  readonly protectedFolderRepoIds?: ReadonlyMap<string, string>;
  readonly secretsDir?: string;
  readonly toolCwd?: string;
  readonly readOnly?: boolean;
  /** Trust of the active turn; `untrusted` never auto-allows mutating/external tools. */
  readonly trustLevel?: TrustLevel;
  /** Extra shell-free commands approved on a running `ExecutionPlan.permissionEnvelope`. */
  readonly extraAllowedCommands?: readonly ExtraAllowedCommandRule[];
}

export type PermissionPolicyResult =
  | { readonly outcome: Exclude<PermissionPolicyOutcome, "escalate"> }
  | { readonly outcome: "escalate"; readonly escalationReason: PermissionEscalationReason };

export function evaluatePermissionPolicy(params: PermissionPolicyParams): PermissionPolicyOutcome {
  return evaluatePermissionPolicyDetailed(params).outcome;
}

const AUTO_ALLOW: PermissionPolicyResult = { outcome: "auto_allow" };

export const DENY_COORDINATOR: PermissionPolicyResult = { outcome: "deny_coordinator" };

export function escalate(code: PermissionEscalationCode): PermissionPolicyResult {
  return { outcome: "escalate", escalationReason: { code } };
}

function matchingFolderRoots(
  input: unknown,
  kind: string,
  cwd: string | null,
  roots: readonly string[],
) {
  if (!roots.length || (!WORKER_FILE_WRITE_TOOL_KINDS.has(kind) && kind !== "execute")) return [];
  const touches = (paths: readonly string[]) =>
    targetsProtectedFolder(input, kind === "execute", cwd, paths);
  // 空集合でも一致する場合は解決不能。自動許可は止めるが、特定のフォルダには帰属させない。
  return touches([]) ? null : roots.filter((root) => touches([root]));
}

export function resolveFolderTargets(
  input: unknown,
  kind: string,
  cwd: string,
  folders: readonly ProjectRepository[],
) {
  const protectedFolderRoots = folders.map((folder) => folder.rootPath);
  const matches = matchingFolderRoots(input, kind, cwd, protectedFolderRoots);
  const roots = new Set(matches);
  const matchedFolders = folders.filter(
    (folder) => roots.has(folder.rootPath) && isCurrentLocalFolder(folder),
  );
  // 明示された対象は承認理由に使う。スクリプト等、入力から全対象を特定できない
  // 操作はロック範囲だけを広げ、特定のフォルダを指したとは扱わない。
  const hasUnresolvableTarget =
    matches === null ||
    (kind === "execute" && !inspectCommandForAutoWorktree(input).safe) ||
    (WORKER_FILE_WRITE_TOOL_KINDS.has(kind) &&
      !extractCandidatePathsFromRawInput(input, PROTECTED_PATH_KEYS).length);
  return { protectedFolderRoots, matchedFolders, hasUnresolvableTarget };
}

/** 保護フォルダに触れた要求について、どのフォルダかを特定する。 */
function describeProtectedFolderEscalation(
  params: PermissionPolicyParams,
  roots: readonly string[],
): PermissionPolicyResult {
  const matched = params.matchedFolders;
  const root = matched
    ? matched[0]?.rootPath
    : matchingFolderRoots(
        params.rawInput,
        params.toolKind,
        params.toolCwd ?? params.worktreePath,
        roots,
      )?.[0];
  if (root === undefined) return escalate("outside_worktree");
  const folderRepoId = matched?.[0]?.id ?? params.protectedFolderRepoIds?.get(root);
  const folderName = pathDisplayName(root);
  return {
    outcome: "escalate",
    escalationReason: {
      code: "unassigned_local_folder",
      ...(folderRepoId !== undefined ? { folderRepoId } : {}),
      ...(folderName !== undefined ? { folderName } : {}),
    },
  };
}

export function evaluatePermissionPolicyDetailed(
  params: PermissionPolicyParams,
): PermissionPolicyResult {
  const hasExplicitToolName = params.hasExplicitToolName !== false;
  const mcpServer = resolvePermissionMcpServer({
    toolName: params.toolName,
    rawInput: params.rawInput,
    ...(params.mcpServer !== undefined ? { mcpServer: params.mcpServer } : {}),
    hasExplicitToolName,
  });

  const eagerBuiltin = isEagerBuiltin(
    params.engine,
    params.catalogRole ?? params.role,
    params.toolName,
    params.hasExplicitToolName,
  );
  const target = boundaryInput(
    params.rawInput,
    params.toolKind,
    hasExplicitToolName ? params.toolName : "",
    eagerBuiltin,
    mcpServer,
  );
  if (
    targetsProtectedFolder(
      target.input,
      target.kind === "execute",
      params.toolCwd ?? params.worktreePath,
      params.secretsDir ? [params.secretsDir] : [],
      true,
    )
  )
    return { outcome: "deny_secret" };

  const eager = params.engine === "antigravity" && params.toolName.startsWith(EAGER_PREFIX);
  if (
    target.invalidArguments ||
    params.invalidWrapperArguments ||
    params.mcpServerConflict ||
    (hasExplicitToolName &&
      (eager || matchesMcpServerToolPrefix(params.toolName, ANYPROJECTS_MCP_SERVER_NAME)) &&
      mcpServer !== undefined &&
      mcpServer !== ANYPROJECTS_MCP_SERVER_NAME)
  )
    return params.role === "coordinator" || params.readOnly
      ? DENY_COORDINATOR
      : escalate("mcp_validation_required");
  const builtin = eager
    ? eagerBuiltin && (mcpServer === undefined || mcpServer === ANYPROJECTS_MCP_SERVER_NAME)
    : isAnyProjectsMcpToolName(params.toolName, mcpServer, hasExplicitToolName);
  // グループの会話にはホスト操作や外部 MCP を許可しない。内蔵ツール名は UDS でも照合する。
  if (params.catalogRole === "group_coordinator")
    return builtin && !params.privileged ? AUTO_ALLOW : DENY_COORDINATOR;
  if (builtin) {
    // AnyProjects MCP tools enforce the untrusted spawn/arena approval gate server-side.
    return AUTO_ALLOW;
  }

  // カタログ外の名前を信頼済み外部 MCP として再許可しない。
  if (eager && mcpServer === ANYPROJECTS_MCP_SERVER_NAME)
    return params.role === "coordinator" || params.readOnly
      ? DENY_COORDINATOR
      : escalate("mcp_validation_required");

  const privileged =
    params.privileged ??
    requestsPrivilegeEscalation(
      params.rawInput,
      params.toolKind === "execute" ? params.title : undefined,
    );
  if (privileged)
    return params.role === "coordinator" || params.readOnly
      ? DENY_COORDINATOR
      : escalate("privileged_command");

  if (params.role === "coordinator") {
    if (mcpServer !== undefined) {
      // Only explicitly trusted turns auto-allow external MCP tools (fail-closed when omitted or untrusted),
      // matching Lean `untrusted_external_mcp_requires_approval` and docs §3.1(3).
      return params.trustLevel === "trusted" ? AUTO_ALLOW : escalate("untrusted_turn");
    }
    return COORDINATOR_ALLOWED_TOOL_KINDS.has(params.toolKind) ? AUTO_ALLOW : DENY_COORDINATOR;
  }

  if (params.readOnly === true && !COORDINATOR_ALLOWED_TOOL_KINDS.has(params.toolKind)) {
    return DENY_COORDINATOR;
  }

  if (
    params.protectedFolderRoots?.length &&
    (WORKER_FILE_WRITE_TOOL_KINDS.has(params.toolKind) || params.toolKind === "execute") &&
    targetsProtectedFolder(
      params.rawInput,
      params.toolKind === "execute",
      params.toolCwd ?? params.worktreePath,
      params.protectedFolderRoots,
    )
  )
    return describeProtectedFolderEscalation(params, params.protectedFolderRoots);

  if (mcpServer !== undefined) {
    // External MCP tools for workers/chat also fail closed unless explicitly trusted.
    return params.trustLevel === "trusted" ? AUTO_ALLOW : escalate("untrusted_turn");
  }

  if (
    params.trustLevel === "trusted" &&
    !params.readOnly &&
    (params.role === "worker" || params.role === "chat")
  ) {
    if (params.permissionMode === "auto_trusted") return AUTO_ALLOW;
    if (
      params.permissionMode === "auto_worktree" &&
      params.toolKind === "execute" &&
      params.worktreePath &&
      isLocalWorktreeCommand(params.rawInput, params.worktreePath, params.additionalWritableRoots)
    )
      return AUTO_ALLOW;
  }

  // Worker policy (docs/03 §3.2):
  // - 書き込みの自動許可は自身の作業ツリー内に限定する
  // - Escalate writes outside worktreePath, execute (git push / destructive cmds), fetch, or unknown
  if (WORKER_FILE_WRITE_TOOL_KINDS.has(params.toolKind)) {
    // Untrusted turns (Lean `evaluateToolPolicy .worker .untrusted .write`) require a human.
    if (params.trustLevel !== "trusted") return escalate("untrusted_turn");
    if (!params.worktreePath) return escalate("outside_worktree");
    const paths = extractCandidatePathsFromRawInput(params.rawInput);
    const base = params.worktreePath;
    const roots = [base, ...(params.additionalWritableRoots ?? [])];
    if (
      paths.length > 0 &&
      paths.every((path) => insideWritableRoots(resolve(base, path), roots))
    ) {
      return AUTO_ALLOW;
    }
    return escalate("outside_worktree");
  }

  if (COORDINATOR_ALLOWED_TOOL_KINDS.has(params.toolKind)) {
    const paths = extractCandidatePathsFromRawInput(params.rawInput);
    if (paths.length === 0) {
      return AUTO_ALLOW;
    }
    if (params.worktreePath && areAllPathsInsideDirectory(paths, params.worktreePath)) {
      return AUTO_ALLOW;
    }
    if (
      (params.role === "worker" || params.role === "chat") &&
      params.trustLevel === "trusted" &&
      params.additionalReadableRoots?.length &&
      params.toolKind !== "think"
    ) {
      const own = params.worktreePath;
      const roots = own ? [own, ...params.additionalReadableRoots] : params.additionalReadableRoots;
      if (
        paths.every((path) => {
          if (!own && !isAbsolute(path)) return false;
          const target = own ? resolve(own, path) : path;
          return roots.some((root) => areAllPathsInsideDirectory([target], root));
        })
      )
        return AUTO_ALLOW;
    }
    return escalate("outside_worktree");
  }

  if (
    params.toolKind === "execute" &&
    params.trustLevel === "trusted" &&
    params.worktreePath &&
    params.extraAllowedCommands &&
    params.extraAllowedCommands.length > 0 &&
    matchesExtraAllowedCommands(params.rawInput, params.extraAllowedCommands) &&
    areCommandRawInputPathsWithinWorktree(params.rawInput, params.worktreePath)
  ) {
    return AUTO_ALLOW;
  }

  if (params.trustLevel !== "trusted") return escalate("untrusted_turn");
  return escalate(
    params.permissionMode === "auto_worktree" && params.toolKind === "execute"
      ? "auto_worktree_rejected"
      : "standard_mode",
  );
}

// 確認画面では切り詰めず、方向制御文字や不可視の空白を明示する。
export function privilegedInputSummary(
  title: string,
  rawInput: unknown,
  server?: string,
): string | null {
  const input = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
  const includesTitle =
    title === input ||
    (rawInput !== null && typeof rawInput === "object" && Object.values(rawInput).includes(title));
  const text = [server ? `[MCP: ${server}]` : "", includesTitle ? "" : title, input]
    .filter(Boolean)
    .join(": ");
  if (text.length > 4000) return null;
  const visible = text.replace(/[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]/gu, (char) =>
    char === " "
      ? char
      : `\\u{${char.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}}`,
  );
  return visible.length <= 4000 ? visible : null;
}

export function formatPermissionInputSummary(
  title: string,
  rawInput: unknown,
  mcpServer?: string,
  html = htmlToolDisplay("", title, rawInput, { mcpServer, hasExplicitToolName: false }),
): string {
  const base = summarizeInput(title, rawInput, html);
  const server = mcpServer?.trim();
  // "Send mail" のようなタイトルや宛先の部分一致では、解決済みの MCP 接続先を省かない。
  if (
    !server ||
    base.startsWith(`[MCP: ${server}]`) ||
    (/^MCP Tool\b/i.test(base) && base.includes(server))
  ) {
    return base;
  }
  return base ? `[MCP: ${server}] ${base}` : `[MCP: ${server}]`;
}

export function summarizeInput(
  title: string,
  rawInput: unknown,
  html: ReturnType<typeof htmlToolDisplay>,
): string {
  if (html) return html.inputSummary;
  if (rawInput === undefined || rawInput === null) {
    return title;
  }
  try {
    const json = typeof rawInput === "string" ? rawInput : JSON.stringify(rawInput);
    const trimmed = json.length > 500 ? `${json.slice(0, 500)}…` : json;
    return title ? `${title}: ${trimmed}` : trimmed;
  } catch {
    return title || "tool_call";
  }
}
